import { lockTrainer } from '../db/locks.js';
import { bookingsRepository, type BookingFullRow } from '../db/repositories/bookingsRepository.js';
import type { PendingRequestFullRow } from '../db/repositories/requestsRepository.js';
import type { Tx } from '../db/tx.js';
import { cancelUpcomingInTx } from './cancelUpcomingDay.js';
import type { EngineLog } from './confirmCharge.js';
import { ApiError } from './errors.js';

/**
 * Who meets a move's lesson gone, and in whose words (R5.1.1): her yes, or the staff accept and
 * suggest. Her send has its own sentence (it also refuses a started lesson), in `routes/requests.ts`.
 */
const GONE_WORDS = {
  family: "This lesson was cancelled, so it can't be moved.",
  staff: 'The lesson this would move was cancelled.',
} as const;

/** 409 `conflict` + `RequestMoveGoneDetails`: the lesson a move would move is cancelled or removed. */
export function moveGone(bookingId: string, words: string): ApiError {
  return new ApiError('conflict', words, {
    kind: 'conflict',
    reason: 'moved_booking_gone',
    booking_id: bookingId,
  });
}

/** A lesson a move can no longer move: cancelled, removed, or no row at all. */
export function isGone(lesson: BookingFullRow | undefined): boolean {
  return lesson === undefined || lesson.status === 'cancelled' || lesson.expiredAt !== null;
}

/**
 * THE move (item 103 Slice 2; designs/approval-system-103.md Revision 5 §5.0 rows 2-4, R4.1 C5,
 * R5.1.4): book the lesson's new time and cancel the old one as moved, in the caller's
 * transaction. Two roads run it, each keeping its own booking road (`book`): the staff accept
 * (`bookOnApproval`, which books over a clash, converts and tells her) and her yes to a suggested
 * move (`bookLessonInTx` with `excludeBookingId`, which refuses a clash but never her own old
 * lesson; her route converts after, and tells nobody). **It converts nothing** (Fable L2).
 *
 * Order, under the request's row lock the caller holds:
 *   1. `lockTrainer` (the pair's trainer), then the old lesson `FOR UPDATE` (`lockById`);
 *   2. gone (cancelled, removed): 409 `RequestMoveGoneDetails`, in the reader's words;
 *   3. C5: the lesson's trainer and quote still equal the pair the send stored, else 409;
 *   4. `book(old)`: the new lesson, with `trainerStaffId` from the locked row and the move's price;
 *   5. the old lesson cancelled as moved (`cancelUpcomingInTx`, `cancelledBy: 'moved'`,
 *      `movedToBookingId`, `notify: false`): no *Booking cancelled* row, its reminders torn down,
 *      and a lesson debited nothing, so nothing comes back.
 * It moves no money: no Stripe client, no order, no charge.
 */
export async function moveBookingInTx(
  tx: Tx,
  args: {
    request: Pick<PendingRequestFullRow, 'id' | 'reschedulesBookingId' | 'staffPreference' | 'movePriceCents'>;
    now: Date;
    log: EngineLog;
    reader: 'staff' | 'family';
    book: (old: BookingFullRow) => Promise<{ bookingId: string }>;
  },
): Promise<{ bookingId: string }> {
  const { request, now, log } = args;
  const oldId = request.reschedulesBookingId;
  const trainerId = request.staffPreference;
  if (oldId === null || trainerId === null || request.movePriceCents === null) {
    throw new Error(`moveBookingInTx: pending_request ${request.id} is not a move`);
  }
  await lockTrainer(tx, trainerId);
  const old = await bookingsRepository.lockById(tx, oldId);
  if (old === undefined || isGone(old)) throw moveGone(oldId, GONE_WORDS[args.reader]);
  // C5: the pair is read under the lock. No code rewrites a lesson's trainer or quote today; this
  // holds the day one does.
  if (
    old.trainerStaffId?.toLowerCase() !== trainerId.toLowerCase() ||
    old.quotedPriceCents !== request.movePriceCents
  ) {
    throw new ApiError(
      'conflict',
      'This lesson changed after the move was asked. Decline this move: the lesson stays as booked.',
    );
  }
  const { bookingId } = await args.book(old);
  await cancelUpcomingInTx(tx, {
    row: old,
    liveDogIds: [],
    cancelledBy: 'moved',
    movedToBookingId: bookingId,
    notify: false,
    now,
    log,
  });
  return { bookingId };
}
