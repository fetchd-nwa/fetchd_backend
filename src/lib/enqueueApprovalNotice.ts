import { scheduledNotificationsRepository } from '../db/repositories/scheduledNotificationsRepository.js';
import type { Tx } from '../db/tx.js';
import type { NotificationDeepLinkKind } from './notificationWire.js';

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
    /** The lead dog: the queue carries one dog per notice, as the booking's reminders do. */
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
    trigger: 'staff-approve',
    dedupeKey: `staff-approve:${args.requestId}`,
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
