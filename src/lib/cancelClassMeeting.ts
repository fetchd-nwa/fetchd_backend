import { lockCohort } from '../db/locks.js';
import { bookingsRepository, type BookingFullRow } from '../db/repositories/bookingsRepository.js';
import { cohortsRepository } from '../db/repositories/cohortsRepository.js';
import type { Tx } from '../db/tx.js';
import type { BookingWire } from './bookingWire.js';
import type { EngineLog } from './confirmCharge.js';
import { ApiError } from './errors.js';
import { liveDogsLeadFirst, noticeBookingCancelled, tearDownBookingReminders } from './orderRows.js';
import { pgTimestampToDate } from './pgTimestamp.js';
import { wireManyBookings } from './wireManyBookings.js';

/**
 * The staff cancel of one class meeting (item 85 part 2; designs/o-staff-book-2.md §2.5): "this
 * dog misses this week". `POST /staff/bookings/:id/cancel` on a `'group-class'` row reaches it
 * from `cancelBookingInTx`, after the plain read's 404; her own cancel of a class row keeps its
 * 422. The dog stays enrolled and keeps her seat.
 *
 * **Nothing moves** (s26 (a) and (b), her "correct"): no charge, invoice, refund or ledger row,
 * no Stripe call, no `bumpFilled`, no identity write. The notice names no money.
 *
 * **The first meeting is refused.** A class's charge (and a pay-later invoice) is filed under the
 * dog's earliest-scheduled live row (`lib/enrollmentIdentity.ts`), and belongs to the enrolment
 * only while that row is live. Cancelling it alone would release a hold for a dog still in the
 * class, hide the charge from her withdraw, and move her `first_session_at`. Only a withdraw,
 * which takes every row, cancels it.
 *
 * **Locks** (`db/locks.ts`): claim → the cohort `FOR NO KEY UPDATE` (the enrolment's and the
 * withdraw's first lock, so a cancel and a withdraw of one run serialise) → the row `FOR NO KEY
 * UPDATE` (which a charge's or invoice's foreign-key `KEY SHARE` never waits on) → the notice's
 * savepoint and the queue rows. No charge, invoice or pool.
 */
export async function cancelClassMeetingInTx(
  tx: Tx,
  args: {
    /** The plain read, live: the caller answered its 404. */
    row: BookingFullRow;
    /** Staff's reason, quoted in her notice; optional. */
    cancelReason?: string;
    /** The cancel instant: the route's clock. */
    now: Date;
    log: EngineLog;
  },
): Promise<BookingWire> {
  const { now, log } = args;
  const id = args.row.id;

  // 2. The run, locked first: a row with none (no road writes one) and a run gone are 404s.
  const cohortId = args.row.cohortId;
  if (cohortId === null) throw new ApiError('not_found', `booking ${id} not found`);
  const cohort = await lockCohort(tx, cohortId);
  if (cohort === undefined || cohort.expiredAt !== null) {
    throw new ApiError('not_found', `booking ${id} not found`);
  }

  // 3. The row, under its lock: expired since, already cancelled, not upcoming, started.
  const row = await bookingsRepository.lockByIdNoKey(tx, id);
  if (row === undefined || row.expiredAt !== null) {
    throw new ApiError('not_found', `booking ${id} not found`);
  }
  if (row.status === 'cancelled') {
    throw new ApiError('conflict', `booking ${id} is already cancelled`);
  }
  if (row.status !== 'upcoming') {
    throw new ApiError('conflict', `booking ${id} is not an upcoming class meeting`);
  }
  if (now.getTime() >= pgTimestampToDate(row.scheduledAt).getTime()) {
    throw new ApiError(
      'conflict',
      `booking ${id} is a class meeting that has already started, so it cannot be cancelled`,
    );
  }

  // 4. The row the class's payment is filed under: never cancelled on its own.
  const [first] = await bookingsRepository.findLiveBookingsForCohortDog(tx, cohortId, row.leadDogId);
  if (first?.id === id) {
    throw new ApiError(
      'conflict',
      `booking ${id} is the dog's first meeting of this class, which the class's payment is filed under, so it cannot be cancelled on its own`,
    );
  }

  // 5. Soft-cancel, with who and why.
  await bookingsRepository.markCancelled(tx, {
    id,
    cancelledBy: 'staff',
    ...(args.cancelReason !== undefined ? { cancelReason: args.cancelReason } : {}),
    now,
  });

  // 6. Her notice, naming the class, in its own savepoint; nothing came back.
  const className = (await cohortsRepository.resolveClassNamesByIds([cohortId], tx)).get(cohortId);
  await noticeBookingCancelled(tx, {
    bookingId: id,
    ownerId: row.ownerId,
    category: row.category,
    scheduledAt: row.scheduledAt,
    who: {
      by: 'staff',
      ...(args.cancelReason !== undefined ? { reason: args.cancelReason } : {}),
    },
    dogIds: (await liveDogsLeadFirst(tx, [id])).get(id) ?? [row.leadDogId],
    returnIds: [],
    ...(className !== undefined ? { className } : {}),
    log,
  });

  // 7. Her reminder for this meeting goes.
  await tearDownBookingReminders(tx, id);

  // 8. The row, on the staff reader.
  const updated = await bookingsRepository.findFullByIdInTx(tx, id);
  if (updated === undefined) throw new Error(`class meeting ${id}: row vanished after cancel`);
  const [wire] = await wireManyBookings([updated], { now, viewer: 'staff', runner: tx });
  if (wire === undefined) throw new Error(`class meeting ${id}: wire assembly returned no row`);
  return wire;
}
