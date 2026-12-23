import { db } from '../db/client.js';
import {
  bookingsRepository,
  type BookingRow,
  type BookingShareRow,
} from '../db/repositories/bookingsRepository.js';
import { checkinEventsRepository } from '../db/repositories/checkinEventsRepository.js';
import { classMeetingsRepository } from '../db/repositories/classMeetingsRepository.js';
import {
  creditLedgerRepository,
  planReturns,
} from '../db/repositories/creditLedgerRepository.js';
import { cohortsRepository } from '../db/repositories/cohortsRepository.js';
import { requestsRepository } from '../db/repositories/requestsRepository.js';
import { settingsRepository } from '../db/repositories/settingsRepository.js';
import { staffRepository } from '../db/repositories/staffRepository.js';
import type { Tx } from '../db/tx.js';
import { isInView, type PickupCloseByCampus } from './bookingBucket.js';
import {
  SERVICE_CATEGORIES,
  groupBookingDogs,
  serviceStart,
  toBookingWire,
  type BookingWire,
  type CancelFacts,
} from './bookingWire.js';
import {
  afterSchoolRemovable,
  cancelFacts,
  dayHasEnded,
  isDayProgram,
  statesByDog,
} from './dayCancel.js';
import { bookingAddressForReader } from './lessonAddress.js';
import { pgTimestampToDate, pgTimestampToIso } from './pgTimestamp.js';
import { trainerServes } from './requestServices.js';

/**
 * Who is reading, and when. `viewer` decides `dog_shares[].can_cancel`'s switch (an owner's
 * read folds in `cxl.per_dog_cancel_enabled`, a staff read ignores it, D14); `now` is the
 * route's clock, the one its cancels refuse on. `runner` is the caller's transaction when
 * the rows were written in it (a cancel's answer), so the read sees its own writes.
 */
export interface WireReadContext {
  now: Date;
  viewer: 'owner' | 'staff';
  runner?: Tx | typeof db;
}

/**
 * Batched denormalization of N booking rows into `BookingWire` shapes.
 * A fixed number of lookups (booking_dogs, trainer names, class names and places, and for day
 * rows the check-in log and the day's settings) regardless of row count. Takes
 * already-sorted, already-bucketed rows; returns the JSON the FE consumes.
 *
 * Extracted at the rule-of-three: the owner bookings reads
 * (`routes/bookings.ts`), the Day-19 staff queue (`GET /staff/bookings`),
 * and the shared cancel service (`lib/cancelBookingService.ts`) all need
 * the same batched resolve. Mirrors `wireManyRequests` — a wire helper
 * that deliberately couples to repo calls because every call site needs
 * the live join-row resolve.
 *
 * Every share is read, the ones cancelled alone included (`dog_shares`, D3), and a
 * day-school or day-care row carries `can_cancel` and `dog_shares` from the same fold and
 * clock the cancels refuse on (`lib/dayCancel.ts`).
 *
 * Throws if a booking has no live `booking_dogs` row — a schema-level
 * invariant violation, so a loud throw beats emitting a malformed wire.
 */
export async function wireManyBookings(
  rows: BookingRow[],
  context: WireReadContext,
): Promise<BookingWire[]> {
  if (rows.length === 0) return [];
  const runner = context.runner ?? db;
  const ids = rows.map((r) => r.id);
  // Cohort ids on group-class bookings → resolve the class name so the FE can
  // title the booking with its class ("Manners 1") instead of "Group Class".
  const cohortIds = rows.map((r) => r.cohortId).filter((id): id is string => id !== null);
  // 9.0.0 (A8): a lesson's or a Board & Train's trainer is a fact of the booking and stays after she leaves.
  const serviceTrainerIds = rows
    .filter((r) => SERVICE_CATEGORIES.has(r.category) && r.trainerStaffId !== null)
    .map((r) => r.trainerStaffId as string);
  const classBookingIds = rows.filter((r) => r.cohortId !== null).map((r) => r.id);
  // Item 85 part 2 (designs/o-staff-book-2.md §2.5): on a staff read, each class row's
  // `can_cancel`, which needs the first live row of each (cohort, dog). Her read never asks, and a
  // page with no class row reads nothing.
  const staffClassRowIds =
    context.viewer === 'staff'
      ? rows.filter((r) => r.category === 'group-class').map((r) => r.id)
      : [];
  // 9.3.0-pre.6 (items 85 and 60; AM1, AM6): who booked a session for the family and who booked
  // it over the cap, named for the staff reader only. Her read never asks.
  const stampStaffIds =
    context.viewer === 'staff'
      ? rows.flatMap((r) =>
          [r.bookedByStaffId, r.overCapacity ? r.overCapacityByStaffId : null].filter(
            (id): id is string => typeof id === 'string',
          ),
        )
      : [];
  const [
    shareRows,
    trainerName,
    classNamesByCohort,
    placeLabelByBooking,
    serviceTrainerNames,
    stampStaffNames,
    firstClassRowIds,
  ] = await Promise.all([
    bookingsRepository.findSharesByBookingIds(runner, ids),
    staffRepository.resolveTrainerNames(rows, runner),
    cohortsRepository.resolveClassNamesByIds(cohortIds, runner),
    classMeetingsRepository.findPlaceLabels(classBookingIds, runner),
    staffRepository.findAnyNamesByIds(serviceTrainerIds, runner),
    staffRepository.findAnyNamesByIds(stampStaffIds, runner),
    staffClassRowIds.length === 0
      ? Promise.resolve(new Set<string>())
      : bookingsRepository.findFirstLiveClassRowIds(runner, staffClassRowIds),
  ]);
  const dogsByBooking = groupBookingDogs(shareRows);
  const lessons = await lessonMoveFacts(rows, context, runner);
  const factsByBooking = await dayCancelFacts(
    rows.filter((row) => isDayProgram(row.category)),
    dogsByBooking,
    shareRows,
    context,
    runner,
  );
  const returnDates = await returnExpiries(
    rows.filter((row) => isDayProgram(row.category) && row.status === 'upcoming'),
    dogsByBooking,
    context,
    runner,
  );
  return rows.map((row) => {
    const dogIds = dogsByBooking.get(row.id);
    if (dogIds === undefined) {
      throw new Error(`booking ${row.id}: no booking_dogs rows found`);
    }
    const groupClassName = row.cohortId !== null ? classNamesByCohort.get(row.cohortId) : undefined;
    const wire = toBookingWire(
      row,
      dogIds,
      SERVICE_CATEGORIES.has(row.category) && row.trainerStaffId !== null
        ? (serviceTrainerNames.get(row.trainerStaffId) ?? null)
        : trainerName(row.trainerStaffId),
      groupClassName,
      factsByBooking.get(row.id),
      {
        afterSchool: new Map(
          shareRows.filter((s) => s.bookingId === row.id).map((s) => [s.dogId, s.afterSchool]),
        ),
        returnExpiresAt: returnDates.get(row.id) ?? new Map(),
      },
      serviceCanCancel(row, context.now) ??
        (context.viewer === 'staff'
          ? classMeetingCanCancel(row, context.now, firstClassRowIds)
          : undefined),
    );
    // 9.3.0-pre.2 (her #45): a lesson's place, through THE staff read rule on this read's
    // viewer and clock. Only here: `toBookingWire` never emits it, so a booking wired any
    // other way carries none (the rule fails closed).
    const lessonAddress = bookingAddressForReader(row, context.viewer, context.now);
    if (lessonAddress !== undefined) wire.lesson_address = lessonAddress;
    // 9.3.0-pre.4 (her #110): this week's own place, when staff gave the class one.
    const placeLabel = placeLabelByBooking.get(row.id);
    if (placeLabel !== undefined) wire.place_label = placeLabel;
    if (context.viewer === 'staff') addStaffStamps(wire, row, stampStaffNames);
    if (row.category === 'private-lesson') addLessonFacts(wire, row, lessons, context.now);
    return wire;
  });
}

/** A lesson's end never reads the campus closes (they are a day program's and a stay's). */
const NO_CLOSES: PickupCloseByCampus = new Map();

interface LessonMoveFacts {
  /** The lesson each moved row became, and its start. */
  movedTo: ReadonlyMap<string, string>;
  /** Each lesson's open move. */
  openMoves: ReadonlyMap<string, { requestId: string; waitingOn: 'school' | 'family' }>;
  /** Each lesson trainer's row, live or not. */
  trainers: ReadonlyMap<string, Parameters<typeof trainerServes>[0]>;
}

/** Item 103 Slice 2: the move's reads for a page of rows, three batched reads whatever its size. */
async function lessonMoveFacts(
  rows: readonly BookingRow[],
  context: WireReadContext,
  runner: Tx | typeof db,
): Promise<LessonMoveFacts> {
  const lessons = rows.filter((r) => r.category === 'private-lesson');
  if (lessons.length === 0) return { movedTo: new Map(), openMoves: new Map(), trainers: new Map() };
  const movedToIds = lessons
    .map((r) => (r.cancelledBy === 'moved' ? r.movedToBookingId : null))
    .filter((id): id is string => id !== null);
  const trainerIds = lessons.map((r) => r.trainerStaffId).filter((id): id is string => id !== null);
  const [sources, openMoves, trainers] = await Promise.all([
    bookingsRepository.findMoveSources(movedToIds, runner),
    requestsRepository.findOpenMoveIds(
      lessons.map((r) => r.id),
      context.now,
      runner,
    ),
    staffRepository.findTrainersByIds(trainerIds, runner),
  ]);
  const movedTo = new Map<string, string>();
  for (const [id, source] of sources) movedTo.set(id, source.scheduledAt);
  return { movedTo, openMoves, trainers };
}

/**
 * Item 103 Slice 2 (wire 9.3.0-pre.15; designs/approval-system-103.md R5.1b.1-R5.1b.3), on every
 * private-lesson row, on her read and the staff read alike:
 *   - `ended`: the Past bucket's rule (`isInView(row, 'past', now)`), never `status`: not cancelled,
 *     and its start plus its length (60 when absent) at or before this read's now;
 *   - `moved_to`: on a row her move cancelled, the lesson it became and its start;
 *   - `move_request_id`, `move_waiting_on`: its open move, while one is open;
 *   - `can_reschedule`: `can_cancel`, a price and a trainer, that trainer still teaches lessons at a
 *     price, and no open move. It reads no service switch (Opus L6).
 */
function addLessonFacts(wire: BookingWire, row: BookingRow, facts: LessonMoveFacts, now: Date): void {
  wire.ended = row.status !== 'cancelled' && isInView(row, 'past', now, NO_CLOSES);
  if (row.cancelledBy === 'moved' && row.movedToBookingId !== null) {
    const at = facts.movedTo.get(row.movedToBookingId);
    if (at !== undefined) wire.moved_to = { booking_id: row.movedToBookingId, at: pgTimestampToIso(at) };
  }
  const open = facts.openMoves.get(row.id);
  if (open !== undefined) {
    wire.move_request_id = open.requestId;
    wire.move_waiting_on = open.waitingOn;
  }
  const trainer = row.trainerStaffId === null ? undefined : facts.trainers.get(row.trainerStaffId.toLowerCase());
  wire.can_reschedule =
    wire.can_cancel === true &&
    row.quotedPriceCents !== null &&
    trainer !== undefined &&
    trainerServes(trainer, 'private-lesson') &&
    open === undefined;
}

/**
 * The staff reader's stamps (9.3.0-pre.6, items 85 and 60; designs/o-staff-book.md §13
 * AM1, AM6): `booked_by_staff` while the booker's row and name are on file, `over_capacity:
 * true` on a session booked over its date's cap, and `over_capacity_by_staff` beside it while
 * the overrider's name is on file; and (item 110 Slice 2) a class row's `class_attendance`
 * when a mark was taken. Never called for the family's read.
 */
function addStaffStamps(
  wire: BookingWire,
  row: BookingRow,
  names: ReadonlyMap<string, string>,
): void {
  const bookerName =
    typeof row.bookedByStaffId === 'string' ? names.get(row.bookedByStaffId) : undefined;
  if (typeof row.bookedByStaffId === 'string' && bookerName !== undefined) {
    wire.booked_by_staff = { staff_id: row.bookedByStaffId, name: bookerName };
  }
  // Before the over-capacity return below: a class row is never over its cap, and keeps its mark.
  if (row.classAttendance !== null) wire.class_attendance = row.classAttendance;
  if (row.overCapacity !== true) return;
  wire.over_capacity = true;
  const overriderName =
    typeof row.overCapacityByStaffId === 'string'
      ? names.get(row.overCapacityByStaffId)
      : undefined;
  if (typeof row.overCapacityByStaffId === 'string' && overriderName !== undefined) {
    wire.over_capacity_by_staff = { staff_id: row.overCapacityByStaffId, name: overriderName };
  }
}

/**
 * `can_cancel` on a private-lesson or board-and-train row (9.0.0; design
 * request-services-v1 §2.2 A5): `false` once cancelled or once its start (`dropoff_at`,
 * else `scheduled_at`) has passed, `true` before, on the clock the cancels refuse on
 * (`cancelBookingService`). `undefined` on every other category.
 */
function serviceCanCancel(row: BookingRow, now: Date): boolean | undefined {
  if (!SERVICE_CATEGORIES.has(row.category)) return undefined;
  if (row.status === 'cancelled') return false;
  return now.getTime() < serviceStart(row).getTime();
}

/**
 * `can_cancel` on a class row, for the staff reader only (item 85 part 2;
 * designs/o-staff-book-2.md §2.5): the staff cancel of one meeting takes it while it is
 * `'upcoming'`, before it starts, and not the dog's first live row of the run, which the class's
 * payment is filed under (`lib/cancelClassMeeting.ts`). `undefined` on every other category.
 */
function classMeetingCanCancel(
  row: BookingRow,
  now: Date,
  firstClassRowIds: ReadonlySet<string>,
): boolean | undefined {
  if (row.category !== 'group-class') return undefined;
  return (
    row.status === 'upcoming' &&
    now.getTime() < pgTimestampToDate(row.scheduledAt).getTime() &&
    !firstClassRowIds.has(row.id)
  );
}

/**
 * `dog_shares[].return_expires_at` (6.0.0-lg5.2; D1; CXL-U05's server half): for each dog
 * still on an `'upcoming'` day session whose credit has not come back, the date that credit
 * would carry if it came back now, on `can_cancel`'s clock (`context.now`). Read from her
 * live debit, the newest one no return names yet (after a re-check-in, the re-debit, never
 * the first), through `planReturns`, the rule the return writer itself writes by. A share
 * cancelled alone, a cancelled or pending session and a share with no live debit get none.
 */
async function returnExpiries(
  upcomingDayRows: BookingRow[],
  dogsByBooking: ReturnType<typeof groupBookingDogs>,
  context: WireReadContext,
  runner: Tx | typeof db,
): Promise<Map<string, Map<string, string>>> {
  if (upcomingDayRows.length === 0) return new Map();
  const debits = await creditLedgerRepository.findLiveDebitsOfBookings(
    runner,
    upcomingDayRows.map((row) => row.id),
  );
  const liveDebitOf = new Map<string, string>();
  for (const debit of debits) {
    // Newest first, so the first a share meets is her live one.
    const key = `${debit.bookingId}:${debit.dogId}`;
    if (!liveDebitOf.has(key)) liveDebitOf.set(key, debit.lotId);
  }
  const plans = await planReturns(runner, [...new Set(liveDebitOf.values())], context.now);
  const byBooking = new Map<string, Map<string, string>>();
  for (const row of upcomingDayRows) {
    const dogIds = dogsByBooking.get(row.id);
    if (dogIds === undefined) continue;
    const dates = new Map<string, string>();
    for (const dogId of [dogIds.lead, ...dogIds.additional]) {
      const lotId = liveDebitOf.get(`${row.id}:${dogId}`);
      const plan = lotId === undefined ? undefined : plans.get(lotId);
      if (plan !== undefined) dates.set(dogId, plan.expiresAt.toISOString());
    }
    byBooking.set(row.id, dates);
  }
  return byBooking;
}

/**
 * `can_cancel` and each share's, for the day rows, from one read of the log and the day;
 * and on a day-school row each share's `can_remove_after_school` (6.2.0), from the same
 * fold and the same clock.
 */
async function dayCancelFacts(
  dayRows: BookingRow[],
  dogsByBooking: ReturnType<typeof groupBookingDogs>,
  shareRows: readonly BookingShareRow[],
  context: WireReadContext,
  runner: Tx | typeof db,
): Promise<Map<string, CancelFacts>> {
  if (dayRows.length === 0) return new Map();
  const [events, campuses, perDogCancelEnabled] = await Promise.all([
    checkinEventsRepository.findForBookings(
      runner,
      dayRows.map((row) => row.id),
    ),
    settingsRepository.dayCampuses(runner),
    context.viewer === 'owner' ? settingsRepository.perDogCancelEnabled(runner) : true,
  ]);
  const pickupClose: PickupCloseByCampus = new Map(
    campuses.map((campus) => [campus.location, campus.pickup_close_time]),
  );
  const facts = new Map<string, CancelFacts>();
  for (const row of dayRows) {
    const dogIds = dogsByBooking.get(row.id);
    if (dogIds === undefined) continue;
    const ended = dayHasEnded(row, pickupClose, context.now);
    const liveDogIds = [dogIds.lead, ...dogIds.additional];
    const states = statesByDog(events.filter((e) => e.bookingId === row.id));
    const cancel = cancelFacts({
      status: row.status,
      ended,
      liveDogIds,
      states,
      viewer: context.viewer,
      perDogCancelEnabled,
    });
    if (row.category !== 'day-school') {
      facts.set(row.id, cancel);
      continue;
    }
    const staying = new Set(
      shareRows.filter((s) => s.bookingId === row.id && s.afterSchool).map((s) => s.dogId),
    );
    facts.set(row.id, {
      ...cancel,
      shareCanRemoveAfterSchool: afterSchoolRemovable({
        status: row.status,
        ended,
        liveDogIds,
        states,
        viewer: context.viewer,
        staying,
      }),
    });
  }
  return facts;
}

/**
 * Pure sort by scheduled_at. Owner list views use ASC (upcoming, soonest
 * first) / DESC (past, most recent first); the Day-19 staff queue uses
 * ASC. Uses `pgTimestampToDate` (not `new Date`) so PG's default
 * timestamptz format round-trips correctly.
 */
export function sortBookingsByScheduledAt(
  rows: BookingRow[],
  direction: 'asc' | 'desc',
): BookingRow[] {
  const sorted = [...rows].sort(
    (a, b) =>
      pgTimestampToDate(a.scheduledAt).getTime() - pgTimestampToDate(b.scheduledAt).getTime(),
  );
  return direction === 'desc' ? sorted.reverse() : sorted;
}
