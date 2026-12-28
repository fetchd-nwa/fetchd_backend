import type { BookingWire, PendingRequestWire } from '../contracts/wire.js';
import { bookingsRepository } from '../db/repositories/bookingsRepository.js';
import { dogsRepository } from '../db/repositories/dogsRepository.js';
import { ownersRepository } from '../db/repositories/ownersRepository.js';
import { requestsRepository } from '../db/repositories/requestsRepository.js';
import { staffRepository, type TrainerRow } from '../db/repositories/staffRepository.js';
import type { Tx } from '../db/tx.js';
import { alreadyRequestedError } from './bookingErrors.js';
import type { LocationKey } from './bookingWire.js';
import { boardTrainPriceCentsForLengthWeeks } from './boardTrainPricing.js';
import { enqueueApprovalNotice, enqueueStaffLessonNotice } from './enqueueApprovalNotice.js';
import { ApiError } from './errors.js';
import type { LessonAddressColumns } from './lessonAddress.js';
import { bookLessonInTx } from './lessonBooking.js';
import { assertPriceShown } from './lessonPrice.js';
import { boardTrainOfferedNotice, staffLessonBookedNotice } from './requestNotices.js';
import {
  BOARD_TRAIN_WEEKS,
  assertHandBackLaterDay,
  assertNoStayOverlap,
  lockRequestDogs,
  trainerServes,
} from './requestServices.js';
import { assertDatesWithinWindow } from './requestWindow.js';
import { assertDogsFree } from './trainerSchedule.js';
import { wireManyBookings } from './wireManyBookings.js';
import { wireOneRequest } from './wireOneRequest.js';

/**
 * Staff book a private lesson, and staff enter a Board & Train, for a family (item 85 part 2;
 * wire 9.3.0-pre.9; designs/o-staff-book-2.md §2.3, §2.4). The two transactions behind
 * `POST /staff/owners/:id/lessons` and `POST /staff/owners/:id/board-and-train`
 * (`routes/staffBookingOrders.ts`), each run inside its route's `withMutation`, so every clock
 * and row is read after the claim.
 *
 * **No money.** Neither takes a Stripe client nor reaches one. The lesson's quote is the
 * trainer's price read under the staff row's `FOR SHARE`, billed after the lesson (plan unit
 * P51); the entry's price is the two-week program's, and it books nothing until her yes.
 *
 * **Locks** (`db/locks.ts`): claim → the trainer's staff row `FOR SHARE` → `dog:` for each dog,
 * ascending → (the lesson) `trainer:`, then the insert; (the entry) the new request's rows.
 */

/** The lesson as the route checked it: its bounds and its place, before the transaction. */
export interface StaffLessonOrder {
  dogs: { lead: string; additional: readonly string[] };
  /** As sent, an ISO instant with offset. */
  scheduledAt: string;
  /** As sent, or 60 when omitted (§13 N1). */
  durationMinutes: number;
  location: LocationKey;
  trainerStaffId: string;
  place: { lessonSetting: 'home' | 'public'; lessonAddress: LessonAddressColumns };
  notes: string | null;
  /** The lesson price the desk showed; none: no check (9.3.0-pre.17). */
  shownPriceCents: number | undefined;
}

/** The entry as the route checked it. */
export interface StaffBoardTrainEntry {
  dogId: string;
  /** As sent, ISO instants with offset. */
  dropoffAt: string;
  pickupAt: string;
  trainerStaffId: string;
  notes: string | null;
}

/** 404 for a family with no live account. */
async function assertFamily(tx: Tx, ownerId: string): Promise<void> {
  if (!(await ownersRepository.existsLive(tx, ownerId))) {
    throw new ApiError('not_found', `family ${ownerId} not found`);
  }
}

/** 404 for a dog that is not this family's live dog: run before the dogs' locks, and again under them. */
async function assertFamilyDogs(tx: Tx, ownerId: string, dogIds: readonly string[]): Promise<void> {
  for (const dogId of dogIds) {
    if (!(await dogsRepository.findOwnedExists(dogId, ownerId, tx))) {
      throw new ApiError('not_found', `dog ${dogId} not found`);
    }
  }
}

/** The trainer, read `FOR SHARE`, who serves this service now; else 422 in the approve's words. */
async function trainerFor(
  tx: Tx,
  trainerStaffId: string,
  category: 'private-lesson' | 'board-and-train',
): Promise<TrainerRow> {
  const trainer = await staffRepository.findTrainer(tx, trainerStaffId, { lock: true });
  if (trainer === undefined || !trainerServes(trainer, category)) {
    throw new ApiError(
      'invalid_payload',
      category === 'private-lesson'
        ? 'trainer_staff_id must be a live staffer with a lesson price'
        : 'trainer_staff_id must be a live staffer who takes Board & Train',
    );
  }
  return trainer;
}

/** Every dog by name, in the order given. */
async function namesInOrder(tx: Tx, dogIds: readonly string[]): Promise<string[]> {
  const names = await dogsRepository.findNamesByIds(dogIds, tx);
  return dogIds.map((id) => names.get(id)).filter((name): name is string => name !== undefined);
}

/**
 * The staff lesson book (§2.3): the family and its dogs, the time, the trainer and the quote,
 * then under the dogs' locks the dogs again and their own lessons, then her yes's core with the
 * booker stamped, then her notice, due now, in this transaction.
 */
export async function bookStaffLesson(
  tx: Tx,
  args: { ownerId: string; staffId: string; lesson: StaffLessonOrder; now: Date },
): Promise<BookingWire> {
  const { ownerId, lesson, now } = args;
  const dogIds = [lesson.dogs.lead, ...lesson.dogs.additional];

  // 1-3. The family, the dogs, the time, the trainer (whose price is the quote).
  await assertFamily(tx, ownerId);
  await assertFamilyDogs(tx, ownerId, dogIds);
  await assertDatesWithinWindow(tx, 'scheduled_at', [lesson.scheduledAt], now);
  const trainer = await trainerFor(tx, lesson.trainerStaffId, 'private-lesson');
  const quotedPriceCents = trainer.lessonPriceCents as number;
  assertPriceShown(trainer.id, quotedPriceCents, lesson.shownPriceCents);
  const scheduledAt = new Date(lesson.scheduledAt);

  // 4. Under the dogs' locks: removed since (404), and one dog, one lesson hour (409).
  await lockRequestDogs(tx, dogIds);
  await assertFamilyDogs(tx, ownerId, dogIds);
  await assertDogsFree(tx, { dogIds, start: scheduledAt, durationMinutes: lesson.durationMinutes });

  // 5. Her yes's core: the trainer's lock and calendar, the gates, the insert, the reminders.
  const { bookingId } = await bookLessonInTx(tx, {
    ownerId,
    dogs: lesson.dogs,
    trainer,
    scheduledAt,
    durationMinutes: lesson.durationMinutes,
    location: lesson.location,
    place: lesson.place,
    notes: lesson.notes,
    quotedPriceCents,
    reader: 'staff',
    bookedByStaffId: args.staffId,
    now,
  });

  // 6. She is told as the staff confirm tells her, in AM3's words, queued to her phone.
  await enqueueStaffLessonNotice(tx, {
    notice: staffLessonBookedNotice({
      bookingId,
      dogNames: await namesInOrder(tx, dogIds),
      at: scheduledAt,
      trainer: trainer.name,
      priceCents: quotedPriceCents,
    }),
    ownerId,
    dogId: lesson.dogs.lead,
    bookingId,
    now,
  });

  const row = await bookingsRepository.findFullByIdInTx(tx, bookingId);
  if (row === undefined) throw new Error(`staff lesson ${bookingId}: row vanished before re-fetch`);
  const [wire] = await wireManyBookings([row], { now, viewer: 'staff', runner: tx });
  if (wire === undefined) throw new Error(`staff lesson ${bookingId}: wire assembly returned no row`);
  return wire;
}

/**
 * The staff Board & Train entry (§2.4): a request shaped as the school's suggestion, waiting for
 * her yes. It books nothing and runs no booking gate (they run at her yes). The duplicate guard
 * and the stay overlap are read under the dog's lock, so two entries for one dog serialise.
 */
export async function enterStaffBoardTrain(
  tx: Tx,
  args: { ownerId: string; staffId: string; entry: StaffBoardTrainEntry; now: Date },
): Promise<PendingRequestWire> {
  const { ownerId, entry, now } = args;
  const dogIds = [entry.dogId];
  const dropoffAt = new Date(entry.dropoffAt);
  const pickupAt = new Date(entry.pickupAt);

  // 1-4. The family and the dog, the drop-off, the hand-back's later day, the trainer.
  await assertFamily(tx, ownerId);
  await assertFamilyDogs(tx, ownerId, dogIds);
  await assertDatesWithinWindow(tx, 'dropoff_at', [entry.dropoffAt], now);
  assertHandBackLaterDay(dropoffAt, pickupAt);
  const trainer = await trainerFor(tx, entry.trainerStaffId, 'board-and-train');

  // 5. Under the dog's lock: removed since (404), an open Board & Train (422), a stay (422).
  await lockRequestDogs(tx, dogIds);
  await assertFamilyDogs(tx, ownerId, dogIds);
  const open = await requestsRepository.findOpenByDogsAndCategory(tx, dogIds, 'board-and-train');
  if (open.length > 0) throw alreadyRequestedError({ category: 'board-and-train', dog_ids: open });
  await assertNoStayOverlap(tx, { dogIds, dropoffAt, pickupAt, at: 'suggest' });

  // 6. The request: nothing of hers invented; the school's terms as a suggestion.
  const priceCents = boardTrainPriceCentsForLengthWeeks(BOARD_TRAIN_WEEKS);
  const { id } = await requestsRepository.create(tx, {
    ownerId,
    leadDogId: entry.dogId,
    category: 'board-and-train',
    notesPerDog: null,
    notesJoint: null,
    staffPreference: null,
    descriptorKeys: [],
    lengthWeeks: BOARD_TRAIN_WEEKS,
    // Item 103 Slice 2 (R5.1a.4, Fable N3): the school's own write stamps no clock; the row waits
    // on her, never on the school, until her first non-empty edit stamps `waiting_since`.
    replyBy: null,
    waitingSince: null,
  });
  await requestsRepository.addDogs(tx, id, { lead: entry.dogId, additional: [] });
  await requestsRepository.markCountered(tx, id, {
    counteredAt: now,
    approvedByStaffId: args.staffId,
    trainerStaffId: trainer.id,
    priceCents,
    staffNote: entry.notes,
    replyBy: null,
    terms: { kind: 'stay', dropoffAt, pickupAt },
  });

  // 7. She is told on the counter's own queue, in §8 N-2's words.
  await enqueueApprovalNotice(tx, {
    ...boardTrainOfferedNotice({
      requestId: id,
      trainer: trainer.name,
      dogNames: await namesInOrder(tx, dogIds),
      dropoffAt,
      pickupAt,
      priceCents,
    }),
    requestId: id,
    ownerId,
    dogId: entry.dogId,
    now,
  });

  const row = await requestsRepository.findFullByIdInTx(tx, id);
  if (row === undefined) throw new Error(`staff entry ${id}: row vanished before re-fetch`);
  return wireOneRequest(tx, row, 'staff', now);
}
