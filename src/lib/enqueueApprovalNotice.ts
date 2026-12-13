import { requestsRepository } from '../db/repositories/requestsRepository.js';
import { scheduledNotificationsRepository } from '../db/repositories/scheduledNotificationsRepository.js';
import type { Tx } from '../db/tx.js';
import type { RequestNotice } from './requestNotices.js';

/** The queue's trigger for every answer on a request; the tick reads it to name every dog. */
export const APPROVAL_NOTICE_TRIGGER = 'staff-approve';

/** The prefix every answer on one request is keyed under: `staff-approve:<requestId>`. */
export function approvalNoticeKey(requestId: string): string {
  return `${APPROVAL_NOTICE_TRIGGER}:${requestId}`;
}

/** The request a key names: its text up to the next `:` (a row queued before 9.3.0-pre.3 has none). */
export function requestIdOfNoticeKey(dedupeKey: string | null): string | undefined {
  const prefix = approvalNoticeKey('');
  if (dedupeKey === null || !dedupeKey.startsWith(prefix)) return undefined;
  return dedupeKey.slice(prefix.length).split(':', 1)[0];
}

/**
 * Tell her one answer the school gave on her request (her #50 and #103;
 * designs/approval-system-103.md R3.1): an accept, an approval, a suggestion, a decline or a
 * take-back, in `requestNotices.ts`' words. Queued on `scheduled_notifications`, due now: the next
 * minute tick writes her feed row and pushes it to her phone under her push settings
 * (`scheduler.ts` `deliverOne`, `pushPreferences.ts`). Inside the answer's transaction, so an
 * answer that rolls back tells nothing.
 *
 * **One per answer.** The key is `staff-approve:<requestId>:<n>`, `n` the answer's number on that
 * request (`pending_requests.notice_seq`; this function is its one writer, under the caller's row
 * lock). One key per request would drop the second answer: a suggestion, her edit, then an accept.
 * An answer still waiting for the tick is cancelled first, so she is told the latest one only.
 * One answer runs this once: the row lock, the state guard and the Idempotency-Key replay hold it.
 *
 * **Every dog:** the queue row carries the lead dog, as the booking's reminders do; the tick's feed
 * row names every dog on the booking, or on the request when there is none (`feedRowDogIds`).
 */
export async function enqueueApprovalNotice(
  tx: Tx,
  args: RequestNotice & {
    requestId: string;
    ownerId: string;
    /** The lead dog. */
    dogId: string;
    /** The booking the answer made, if it made one. */
    bookingId?: string | null;
    /** The answer's clock: due at once, so the next tick carries it. */
    now: Date;
  },
): Promise<void> {
  const n = await requestsRepository.bumpNoticeSeq(tx, args.requestId);
  await cancelApprovalNotice(tx, args.requestId);
  await scheduledNotificationsRepository.enqueueIdempotent(tx, {
    ownerId: args.ownerId,
    type: args.type,
    trigger: APPROVAL_NOTICE_TRIGGER,
    dedupeKey: `${approvalNoticeKey(args.requestId)}:${n}`,
    scheduledFor: args.now,
    title: args.title,
    body: args.body,
    deepLinkPath: args.deepLinkPath ?? null,
    deepLinkKind: args.deepLinkKind ?? null,
    deepLinkId: args.deepLinkId ?? null,
    bookingId: args.bookingId ?? null,
    dogId: args.dogId,
  });
}

/**
 * The key of the one notice a staff-booked lesson queues (item 85 part 2;
 * designs/o-staff-book-2.md §2.3 step 8): `staff-booked-lesson:<bookingId>`. Not a
 * `staff-approve:` key, so {@link requestIdOfNoticeKey} reads no request from it.
 */
export function staffLessonNoticeKey(bookingId: string): string {
  return `staff-booked-lesson:${bookingId}`;
}

/**
 * Tell her the school booked her a private lesson (item 85 part 2; designs/o-staff-book-2.md
 * §2.3 step 8): queued on `scheduled_notifications`, due now, in the booking's transaction, as
 * {@link enqueueApprovalNotice} queues an answer. There is no request, so no answer number: one
 * booking, one key. The trigger is the approvals' own, so the tick's feed row names every dog on
 * the booking (`feedRowDogIds`). A cancel of the booking before the tick cancels it
 * ({@link cancelApprovalNoticeOfBooking}).
 */
export async function enqueueStaffLessonNotice(
  tx: Tx,
  args: {
    notice: RequestNotice;
    ownerId: string;
    /** The lead dog. */
    dogId: string;
    bookingId: string;
    /** The booking's clock: due at once, so the next tick carries it. */
    now: Date;
  },
): Promise<void> {
  await scheduledNotificationsRepository.enqueueIdempotent(tx, {
    ownerId: args.ownerId,
    type: args.notice.type,
    trigger: APPROVAL_NOTICE_TRIGGER,
    dedupeKey: staffLessonNoticeKey(args.bookingId),
    scheduledFor: args.now,
    title: args.notice.title,
    body: args.notice.body,
    deepLinkPath: args.notice.deepLinkPath ?? null,
    deepLinkKind: args.notice.deepLinkKind ?? null,
    deepLinkId: args.notice.deepLinkId ?? null,
    bookingId: args.bookingId,
    dogId: args.dogId,
  });
}

/**
 * An answer undone before the tick must not buzz her phone (#50 fix 1, F1 / Opus M2): cancel the
 * request's still-pending notice, in the caller's transaction, through the queue's own
 * supersession verb. A notice already sent is history and stays; the cancelled row stays too
 * (the queue is append-only). Her yes, her withdraw and her edit of a suggestion call this: each
 * answers the school, and none tells her anything. Every booking cancel calls
 * {@link cancelApprovalNoticeOfBooking}.
 */
export async function cancelApprovalNotice(tx: Tx, requestId: string): Promise<void> {
  await scheduledNotificationsRepository.cancelPendingByDedupePrefix(
    tx,
    approvalNoticeKey(requestId),
  );
}

/**
 * The same, for a booking being cancelled: the notice of each request that became this booking
 * (`converted_booking_id`): a lesson's or a stay's approve, or her yes to a Board & Train whose
 * notice had not gone out yet; and a staff-booked lesson's own notice (item 85 part 2,
 * {@link staffLessonNoticeKey}). Called by `tearDownBookingReminders`, which every
 * cancel of a row runs.
 */
export async function cancelApprovalNoticeOfBooking(tx: Tx, bookingId: string): Promise<void> {
  for (const requestId of await requestsRepository.findIdsConvertedTo(tx, bookingId)) {
    await cancelApprovalNotice(tx, requestId);
  }
  await scheduledNotificationsRepository.cancelPendingByDedupePrefix(
    tx,
    staffLessonNoticeKey(bookingId),
  );
}
