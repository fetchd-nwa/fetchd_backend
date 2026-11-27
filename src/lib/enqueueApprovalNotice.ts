import { requestsRepository } from '../db/repositories/requestsRepository.js';
import { scheduledNotificationsRepository } from '../db/repositories/scheduledNotificationsRepository.js';
import type { Tx } from '../db/tx.js';
import type { NotificationDeepLinkKind } from './notificationWire.js';

/** The queue's trigger for her approval notice; the tick reads it to name every dog. */
export const APPROVAL_NOTICE_TRIGGER = 'staff-approve';

/** The approval notice's one key per request: `staff-approve:<requestId>`. */
export function approvalNoticeKey(requestId: string): string {
  return `${APPROVAL_NOTICE_TRIGGER}:${requestId}`;
}

/**
 * Her notice that staff approved her request (her #50; PLAYGROUND-BUGS row 50, DECISIONS
 * 834 (2), default 713): `request-approved` for a Board & Train waiting on her yes,
 * `booking-confirmed` for the lesson or boarding stay the approve booked. Queued on
 * `scheduled_notifications`, due now, the road the credit receipt takes
 * (`confirmCharge.ts`, `receipt:<chargeId>`): the next minute tick writes her feed row and
 * pushes it to her phone under her push settings (`scheduler.ts` `deliverOne`,
 * `pushPreferences.ts`). Before #50 the approve wrote the feed row directly, so her phone
 * never buzzed. The tick writes the feed row, so the approve no longer does: one notice,
 * not two.
 *
 * **One per request.** The key names the request (`staff-approve:<requestId>`), not the
 * booking: a request is approved once (the approve's row lock and its `submitted` guard,
 * the Idempotency-Key replay), and the queue's UNIQUE `dedupe_key` holds that even if the
 * enqueue runs twice. Inside the approve's transaction, like the booking's reminders: an
 * approve that rolls back queues nothing.
 *
 * **Every dog** (fix 1, F2 / Opus M1): the queue row carries the lead dog, but the tick's feed
 * row names every dog, as the approve's own feed row did before #50 (`scheduler.ts`
 * `feedRowDogIds`, keyed on {@link APPROVAL_NOTICE_TRIGGER}).
 */
export async function enqueueApprovalNotice(
  tx: Tx,
  args: {
    requestId: string;
    ownerId: string;
    type: 'request-approved' | 'booking-confirmed';
    title: string;
    body: string;
    deepLinkPath: string;
    deepLinkKind: NotificationDeepLinkKind;
    deepLinkId: string;
    /**
     * The lead dog: the queue carries one dog per notice, as the booking's reminders do. The
     * tick names every dog on the booking (or, for a Board & Train, on the request).
     */
    dogId: string;
    /** The booking a lesson's or a boarding stay's approve made; none for a Board & Train. */
    bookingId?: string | null;
    /** The approve's clock: due at once, so the next tick carries it. */
    now: Date;
  },
): Promise<void> {
  await scheduledNotificationsRepository.enqueueIdempotent(tx, {
    ownerId: args.ownerId,
    type: args.type,
    trigger: APPROVAL_NOTICE_TRIGGER,
    dedupeKey: approvalNoticeKey(args.requestId),
    scheduledFor: args.now,
    title: args.title,
    body: args.body,
    deepLinkPath: args.deepLinkPath,
    deepLinkKind: args.deepLinkKind,
    deepLinkId: args.deepLinkId,
    bookingId: args.bookingId ?? null,
    dogId: args.dogId,
  });
}

/**
 * An approval undone before the tick must not buzz her phone (fix 1, F1 / Opus M2): cancel her
 * still-pending approval notice, in the caller's transaction, through the queue's own
 * supersession verb. A notice already sent is history and stays; the cancelled row stays too
 * (the queue is append-only). Staff deny / take back, her withdraw and her yes to a Board &
 * Train (which answers the approval: no "Tap to confirm" after it) call this with the request;
 * every booking cancel calls {@link cancelApprovalNoticeOfBooking}.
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
 * "Tap to confirm" had not gone out yet. Called by `tearDownBookingReminders`, which every
 * cancel of a row runs.
 */
export async function cancelApprovalNoticeOfBooking(tx: Tx, bookingId: string): Promise<void> {
  for (const requestId of await requestsRepository.findIdsConvertedTo(tx, bookingId)) {
    await cancelApprovalNotice(tx, requestId);
  }
}
