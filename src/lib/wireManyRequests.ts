import type { PendingRequestMoveWire } from '../contracts/wire.js';
import { db } from '../db/client.js';
import { bookingsRepository } from '../db/repositories/bookingsRepository.js';
import {
  requestsRepository,
  type PendingRequestRow,
} from '../db/repositories/requestsRepository.js';
import { staffRepository } from '../db/repositories/staffRepository.js';
import type { Tx } from '../db/tx.js';
import { pgTimestampToDate, pgTimestampToIso } from './pgTimestamp.js';
import type { LessonAddressViewer } from './lessonAddress.js';
import { groupRequestDogs, toRequestWire, type PendingRequestWire } from './requestWire.js';

/**
 * Batched denormalization of N pending-request rows to `PendingRequestWire`
 * shapes. Two join lookups (dogs + preferred-dates) regardless of row count.
 *
 * Polymorphic runner (`db` default; pass a Tx to read uncommitted writes
 * back inside a mutation). This is the list sibling of `wireOneRequest` —
 * extracted at the rule-of-two when the Day-19 staff queue
 * (`GET /staff/requests`) became the second consumer of the owner read's
 * batched denormalizer. Same deliberate repo coupling as `wireOneRequest`:
 * both call sites need the live join-row resolve, and a pure wire function
 * would punt the same two queries into each route.
 *
 * Throws if any request has no `pending_request_dogs` rows — a structural
 * invariant (every request has at least a lead dog), so a loud throw beats
 * a silently dropped row.
 */
export async function wireManyRequests(
  rows: PendingRequestRow[],
  viewer: LessonAddressViewer,
  /** Item 103 Slice 2: the read's clock; every row is wired at its standing (`toRequestWire`). */
  now: Date,
  runner: Tx | typeof db = db,
): Promise<PendingRequestWire[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const trainerIds = rows
    .map((r) => r.approvedTrainerStaffId)
    .filter((id): id is string => id !== null);
  const [dogRows, dateRows, trainerNames, moves] = await Promise.all([
    requestsRepository.findDogsByRequestIds(ids, runner),
    requestsRepository.findPreferredDatesByRequestIds(ids, runner),
    staffRepository.findAnyNamesByIds(trainerIds, runner),
    readMoves(rows, runner),
  ]);
  const dogsByRequest = groupRequestDogs(dogRows);
  const datesByRequest = groupPreferredDates(dateRows);
  return rows.map((row) => {
    const dogIds = dogsByRequest.get(row.id);
    if (dogIds === undefined) {
      throw new Error(`pending_request ${row.id}: no pending_request_dogs rows found`);
    }
    const dates = datesByRequest.get(row.id) ?? [];
    const trainer =
      row.approvedTrainerStaffId === null ? undefined : trainerNames.get(row.approvedTrainerStaffId);
    return toRequestWire(row, dogIds, dates, viewer, now, trainer, moves.get(row.id));
  });
}

/**
 * Item 103 Slice 2 (`PendingRequestMoveWire`; R5.1a.2, Fable N7): each move's lesson, read at the
 * read: its start, length and campus, and its trainer with her name. Two batched reads, whatever
 * the row count. The price is the one copied at the send, never re-read. The trainer is the
 * lesson's; a lesson with none (never, by C1) falls back to the pair's `staff_preference`.
 */
export async function readMoves(
  rows: readonly PendingRequestRow[],
  runner: Tx | typeof db = db,
): Promise<Map<string, PendingRequestMoveWire>> {
  const result = new Map<string, PendingRequestMoveWire>();
  const moving = rows.filter(
    (r): r is PendingRequestRow & { reschedulesBookingId: string; movePriceCents: number } =>
      r.reschedulesBookingId !== null && r.movePriceCents !== null,
  );
  if (moving.length === 0) return result;
  const lessons = await bookingsRepository.findMoveSources(
    moving.map((r) => r.reschedulesBookingId),
    runner,
  );
  const trainerOf = (r: (typeof moving)[number]): string | null =>
    lessons.get(r.reschedulesBookingId)?.trainerStaffId ?? r.staffPreference;
  const names = await staffRepository.findAnyNamesByIds(
    moving.map(trainerOf).filter((id): id is string => id !== null),
    runner,
  );
  for (const r of moving) {
    const lesson = lessons.get(r.reschedulesBookingId);
    const trainerId = trainerOf(r);
    if (lesson === undefined || trainerId === null) continue;
    result.set(r.id, {
      booking_id: r.reschedulesBookingId,
      from_at: pgTimestampToIso(lesson.scheduledAt),
      price_cents: r.movePriceCents,
      trainer: { staff_id: trainerId, name: names.get(trainerId) ?? '' },
      ...(lesson.durationMinutes !== null ? { duration_minutes: lesson.durationMinutes } : {}),
      ...(lesson.location !== null ? { location: lesson.location } : {}),
    });
  }
  return result;
}

/**
 * Sort pending-request rows by `submitted_at`. Uses `pgTimestampToDate`
 * (not `new Date`) so PG's default timestamptz format (single-pair `+TZ`,
 * V8-incompatible) round-trips correctly — same parser as
 * `routes/bookings.ts:sortByScheduledAt`.
 */
export function sortRequestsBySubmittedAt<Row extends PendingRequestRow>(
  rows: Row[],
  direction: 'asc' | 'desc',
): Row[] {
  const sorted = [...rows].sort(
    (a, b) =>
      pgTimestampToDate(a.submittedAt).getTime() - pgTimestampToDate(b.submittedAt).getTime(),
  );
  return direction === 'desc' ? sorted.reverse() : sorted;
}

/**
 * Group preferred-date rows into a per-request ISO array. Repo sorts by
 * `ordinal` ASC; this preserves that order and converts timestamptz to
 * ISO 8601 for emit.
 */
function groupPreferredDates(
  rows: { requestId: string; ordinal: number; preferredAt: string }[],
): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const row of rows) {
    const existing = result.get(row.requestId) ?? [];
    existing.push(pgTimestampToIso(row.preferredAt));
    result.set(row.requestId, existing);
  }
  return result;
}
