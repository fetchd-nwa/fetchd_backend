import { bookingsRepository } from '../db/repositories/bookingsRepository.js';
import { dogsRepository } from '../db/repositories/dogsRepository.js';
import { staffRepository, type TrainerRow } from '../db/repositories/staffRepository.js';
import type { Tx } from '../db/tx.js';
import { ApiError } from './errors.js';
import { pgTimestampToDate } from './pgTimestamp.js';
import { chicagoDayTime } from './requestServices.js';

/** A lesson's length when staff give none (design request-services-v1 §4.1). */
export const DEFAULT_LESSON_MINUTES = 60;

/**
 * The trainer teaches no other lesson over this one, or 409 `trainer_unavailable` (9.3.0-pre.3;
 * her #55; design request-approve-check-and-counter §9.3). Two roads ask: the staff suggestion,
 * which is told the clashing lesson, and the family's yes to one, which is told nothing of it:
 * another family's booking is never hers to read. The staff approve does not ask: it refuses
 * nothing new. Run under `lockTrainer`.
 */
export async function assertTrainerFree(
  tx: Tx,
  args: {
    trainer: Pick<TrainerRow, 'id' | 'name'>;
    start: Date;
    durationMinutes: number;
    reader: 'staff' | 'family';
    excludeBookingId?: string;
  },
): Promise<void> {
  const { trainer, start, durationMinutes } = args;
  const clash = await bookingsRepository.findTrainerLessonOverlap(tx, {
    trainerStaffId: trainer.id,
    start,
    end: lessonEnd(start, durationMinutes),
    excludeBookingId: args.excludeBookingId,
  });
  if (clash === undefined) return;
  if (args.reader === 'family') {
    throw new ApiError(
      'trainer_unavailable',
      `${trainer.name} is no longer free then, so nothing was booked. Ask for other times, or withdraw.`,
    );
  }
  const startsAt = pgTimestampToDate(clash.scheduledAt);
  const endsAt = lessonEnd(startsAt, clash.durationMinutes ?? DEFAULT_LESSON_MINUTES);
  // "Fri 5 Jun 15:30–16:30": the day once.
  const until = chicagoDayTime(endsAt).split(' ').at(-1);
  throw new ApiError(
    'trainer_unavailable',
    `${trainer.name} has a private lesson ${chicagoDayTime(startsAt)}–${until}, so nothing was booked.`,
    {
      kind: 'trainer_unavailable',
      booking_id: clash.id,
      starts_at: startsAt.toISOString(),
      ends_at: endsAt.toISOString(),
    },
  );
}

/**
 * One dog, one lesson hour (item 85 part 2; designs/o-staff-book-2.md §2.3 step 4, r1 L6): none of
 * these dogs, lead or additional, is on another live private lesson, with any trainer, over
 * `[start, start + length)`, or 409 `conflict` with no `details`, naming the dog and that lesson:
 * "Dog A already has a private lesson Sat 13 Jun 10:00–11:00 with Rachel, so nothing was booked."
 * ("with ‹name›" only while that lesson's trainer has a name on file). A lesson with no length
 * reads as an hour; half-open, so one ending at 10:00 does not block 10:00. A stay is not a lesson
 * and blocks nothing here (D17). The staff lesson book runs it under the dogs' locks
 * (`lockRequestDogs`), so two staff booking one dog queue there and the second reads the first.
 */
export async function assertDogsFree(
  tx: Tx,
  args: { dogIds: readonly string[]; start: Date; durationMinutes: number },
): Promise<void> {
  const clash = await bookingsRepository.findDogLessonOverlap(tx, {
    dogIds: args.dogIds,
    start: args.start,
    end: lessonEnd(args.start, args.durationMinutes),
  });
  if (clash === undefined) return;
  const startsAt = pgTimestampToDate(clash.scheduledAt);
  const endsAt = lessonEnd(startsAt, clash.durationMinutes ?? DEFAULT_LESSON_MINUTES);
  const until = chicagoDayTime(endsAt).split(' ').at(-1);
  const dogName = (await dogsRepository.findNamesByIds([clash.dogId], tx)).get(clash.dogId) ?? 'This dog';
  const trainerName =
    clash.trainerStaffId === null
      ? undefined
      : (await staffRepository.findAnyNamesByIds([clash.trainerStaffId], tx)).get(clash.trainerStaffId);
  throw new ApiError(
    'conflict',
    `${dogName} already has a private lesson ${chicagoDayTime(startsAt)}–${until}` +
      `${trainerName === undefined || trainerName === '' ? '' : ` with ${trainerName}`}, so nothing was booked.`,
  );
}

function lessonEnd(start: Date, minutes: number): Date {
  return new Date(start.getTime() + minutes * 60_000);
}
