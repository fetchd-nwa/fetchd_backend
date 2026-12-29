import { lockTrainer } from '../db/locks.js';
import type { TrainerRow } from '../db/repositories/staffRepository.js';
import type { Tx } from '../db/tx.js';
import { checkBookingGates } from './bookingGatePreCheck.js';
import type { LocationKey } from './bookingWire.js';
import { enqueueBookingReminders } from './enqueueBookingReminders.js';
import { insertBookingWithGateMapping } from './insertBookingWithGateMapping.js';
import type { LessonAddressColumns } from './lessonAddress.js';
import { assertTrainerFree } from './trainerSchedule.js';

/**
 * THE core that books a private lesson (item 85 part 2; designs/o-staff-book-2.md §2.3 step 5).
 * Two roads run it: her yes to the school's suggestion (`routes/requestConfirm.ts`, reader
 * `'family'`) and the staff lesson book (`lib/staffServiceBookings.ts`, reader `'staff'`, with the
 * booker stamped). Each runs its own checks before it; this is what a booked lesson is, in order:
 *
 *   1. the trainer's lock (`lockTrainer`), then her calendar (`assertTrainerFree`): 409
 *      `trainer_unavailable`, told to staff with the lesson in the way and to her without it;
 *   2. the booking gates for a lesson (`checkBookingGates`): a card on file, the vaccines, the
 *      agreements, no evaluation gate (A12); after the clash, so a clashing lesson with no card
 *      answers the clash;
 *   3. the insert, through the gate triggers' mapping (`insertBookingWithGateMapping`), so a gate
 *      that changes between the check and the insert is her 422, never a 500;
 *   4. the reminders (`enqueueBookingReminders`).
 *
 * Item 103 Slice 2: her yes to a suggested move runs it inside `moveBookingInTx` with
 * `excludeBookingId`, so her own old lesson never holds the new hour; `now` reaches the reminders,
 * which skip a row whose time has passed.
 *
 * It moves no money: no Stripe client, no order, no charge. The quote is the caller's, read under
 * the trainer's staff row `FOR SHARE`; the length is the caller's, defaulted by the caller (§13 N1).
 * The staff approve keeps its own road (`staffRequests.ts` `bookOnApproval`), which books over a
 * clash on purpose until item 103's Slice 3.
 */
export async function bookLessonInTx(
  tx: Tx,
  a: {
    ownerId: string;
    dogs: { lead: string; additional: readonly string[] };
    trainer: Pick<TrainerRow, 'id' | 'name'>;
    scheduledAt: Date;
    durationMinutes: number;
    location: LocationKey;
    place: { lessonSetting: 'home' | 'public' | null; lessonAddress: LessonAddressColumns };
    notes: string | null;
    quotedPriceCents: number;
    reader: 'staff' | 'family';
    /** The staffer who booked it (`bookings.booked_by_staff_id`, and `made_by_staff_id`: the act
     *  is theirs); absent on her yes, whose act is hers. */
    bookedByStaffId?: string;
    /** Item 103 Slice 2: a move's own old lesson, which never counts as a clash. */
    excludeBookingId?: string;
    /** The booking's clock, for the reminders. */
    now: Date;
  },
): Promise<{ bookingId: string }> {
  const dogIds = [a.dogs.lead, ...a.dogs.additional];
  await lockTrainer(tx, a.trainer.id);
  await assertTrainerFree(tx, {
    trainer: a.trainer,
    start: a.scheduledAt,
    durationMinutes: a.durationMinutes,
    reader: a.reader,
    ...(a.excludeBookingId !== undefined ? { excludeBookingId: a.excludeBookingId } : {}),
  });
  await checkBookingGates(tx, { ownerId: a.ownerId, dogIds, category: 'private-lesson' });

  const inserted = await insertBookingWithGateMapping(tx, {
    ownerId: a.ownerId,
    leadDogId: a.dogs.lead,
    category: 'private-lesson',
    scheduledAt: a.scheduledAt,
    location: a.location,
    notes: a.notes,
    additionalDogIds: a.dogs.additional,
    lessonSetting: a.place.lessonSetting,
    lessonAddress: a.place.lessonAddress,
    trainerStaffId: a.trainer.id,
    durationMinutes: a.durationMinutes,
    quotedPriceCents: a.quotedPriceCents,
    ...(a.bookedByStaffId !== undefined
      ? { bookedByStaffId: a.bookedByStaffId, madeByStaffId: a.bookedByStaffId }
      : {}),
  });
  await enqueueBookingReminders(tx, {
    bookingId: inserted.id,
    ownerId: a.ownerId,
    leadDogId: a.dogs.lead,
    category: 'private-lesson',
    scheduledAt: a.scheduledAt,
    dropoffAt: null,
    now: a.now,
  });
  return { bookingId: inserted.id };
}
