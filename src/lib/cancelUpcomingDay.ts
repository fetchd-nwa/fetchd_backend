import { lockPools } from '../db/locks.js';
import { bookingsRepository, type BookingFullRow } from '../db/repositories/bookingsRepository.js';
import { creditLedgerRepository } from '../db/repositories/creditLedgerRepository.js';
import type { Tx } from '../db/tx.js';
import type { EngineLog } from './confirmCharge.js';
import { isDayProgram } from './dayCancel.js';
import {
  liveDogsLeadFirst,
  noLiveDebit,
  noticeBookingCancelled,
  returnDebitsToLots,
  tearDownBookingReminders,
  type ReturnedCredit,
} from './orderRows.js';

/**
 * The upcoming arm of the whole-session cancel (O-STAFF-BOOK, items 85 and 60;
 * designs/o-staff-book.md §2.8, adopting staff-booking-on-behalf.md §9.3 and §9.4), cut out of
 * `cancelBookingInTx` unchanged so the staff rebook cancels its old session exactly as a staff
 * cancel does. Less the day's refusals: every caller makes `refuseDayCancel` itself first, under
 * the row's lock, and passes the live dog ids it answered.
 *
 * The caller holds the row (`lockById`) and, for the rebook, every pool too; the return
 * writer's own `lockPools` then re-takes keys this transaction already holds. Steps, as they
 * always ran:
 *   - Soft-cancel, nothing forfeited (P21), with WHO and WHY (R5).
 *   - Every credit back, and no money (CXL-U04, D14). A day session returns one credit per dog
 *     still on it, each to the lot its live debit drew from (or a fresh lot when that lot can pay
 *     no later date), and a live share with no live debit is a 500 and one alarm. Any other row
 *     returns what it debited. `now` is the caller's cancel instant.
 *   - `notify`: the `booking-cancelled` feed row, in its own savepoint. The rebook passes false:
 *     her one notice is the change's (`noticeStaffRebooked`).
 *   - The row's reminders torn down.
 *   - Item 103 Slice 2: a move cancels its old lesson here too, `cancelledBy: 'moved'` with the
 *     lesson it became (`movedToBookingId`) and `notify: false` (`lib/moveBooking.ts`).
 *
 * Answers every return written, empty when the row spent no credit.
 */
export async function cancelUpcomingInTx(
  tx: Tx,
  args: {
    row: BookingFullRow;
    /** `refuseDayCancel`'s answer on a day row; empty on any other. */
    liveDogIds: readonly string[];
    cancelReason?: string;
    now: Date;
    log: EngineLog;
  } & (
    | { cancelledBy: 'owner' | 'staff'; notify: boolean }
    | { cancelledBy: 'moved'; movedToBookingId: string; notify: false }
  ),
): Promise<ReturnedCredit[]> {
  const { row, liveDogIds, cancelledBy, cancelReason, now, log } = args;
  const id = row.id;

  // 4. Soft-cancel, nothing forfeited (P21: no cancel window exists, so a deadline
  //    stamped before P21 is read by nothing). `cancelledBy` + `cancelReason` (R5)
  //    record WHO/WHY for the banner.
  await bookingsRepository.markCancelled(tx, {
    id,
    cancelledBy,
    cancelReason,
    now,
    ...(args.cancelledBy === 'moved' ? { movedToBookingId: args.movedToBookingId } : {}),
  });

  // 5. Every credit back, and no money (CXL-U04, D14; design.md:4151-4154). A day
  //    session returns one credit per dog still on it, each to the lot its live debit
  //    drew from (or a fresh lot when that lot can pay no later date), and a live share
  //    with no live debit is a 500 and one alarm (design §2.3:2502-2505). Any other row
  //    returns what it debited, which for a private lesson or an evaluation is nothing.
  //    `now` is the caller's cancel instant, so a fresh lot is dated by the same clock.
  const returned = isDayProgram(row.category)
    ? await returnDayShares(tx, { bookingId: id, liveDogIds, now, log })
    : await returnDebitsToLots(tx, { bookingIds: [id], now });

  // 7. booking-cancelled notification to the booking's owner (dog chips
  //    resolved from booking_dogs), in its own savepoint: a notice never un-records
  //    the credits returned above.
  // A move passes `notify: false` (the union above): her one notice is the move's (row 11).
  if (args.notify) {
    await noticeBookingCancelled(tx, {
      bookingId: id,
      ownerId: row.ownerId,
      category: row.category,
      scheduledAt: row.scheduledAt,
      who:
        cancelledBy === 'owner'
          ? { by: 'owner' }
          : { by: 'staff', ...(cancelReason !== undefined ? { reason: cancelReason } : {}) },
      dogIds: (await liveDogsLeadFirst(tx, [id])).get(id) ?? [],
      returnIds: returned.map((r) => r.returnId),
      log,
    });
  }

  await tearDownBookingReminders(tx, id);
  return returned;
}

/**
 * A day session's credits back, one per dog still on it, each through the one return
 * writer to the lot its live debit drew from. A live share with no live debit is the
 * alarm (design §2.3:2502-2505), never "moves nothing". Answers each return written.
 */
async function returnDayShares(
  tx: Tx,
  args: { bookingId: string; liveDogIds: readonly string[]; now: Date; log: EngineLog },
): Promise<ReturnedCredit[]> {
  const debits = await creditLedgerRepository.findLiveDebits(tx, { bookingId: args.bookingId });
  const owed = args.liveDogIds.map((dogId) => {
    const debit = debits.find((d) => d.dogId === dogId);
    if (debit === undefined) throw noLiveDebit(args.log, { bookingId: args.bookingId, dogId });
    return debit;
  });
  await lockPools(tx, owed);
  const returned: ReturnedCredit[] = [];
  for (const debit of owed) {
    // A cancel's return names no check-in event (M5.10's link is the board verbs').
    const { id } = await creditLedgerRepository.refundForBooking(tx, {
      ...debit,
      now: args.now,
      checkinEventId: null,
    });
    returned.push({ bookingId: debit.bookingId, dogId: debit.dogId, ownerId: debit.ownerId, returnId: id });
  }
  return returned;
}
