import { sql } from 'drizzle-orm';
import { withCapacityLocksAcross, withDogLocks } from '../db/locks.js';
import { bookingsRepository, type BookingRow } from '../db/repositories/bookingsRepository.js';
import { creditLedgerRepository } from '../db/repositories/creditLedgerRepository.js';
import { dayCapacityRepository } from '../db/repositories/dayCapacityRepository.js';
import { dogsRepository } from '../db/repositories/dogsRepository.js';
import { ordersRepository, type OrderRow } from '../db/repositories/ordersRepository.js';
import { settingsRepository } from '../db/repositories/settingsRepository.js';
import type { Tx } from '../db/tx.js';
import {
  BOOKING_MODES,
  CREDIT_TIERS,
  LOCATIONS,
  type DayProgramCampusSettingsWire,
  type DogCreditPlanWire,
  type LocationKey,
  type PoolDrawWire,
} from '../contracts/wire.js';
import { dayProgramConflictsWith } from './bookingConflicts.js';
import {
  afterSchoolFullError,
  alreadyBookedError,
  alumniNoDaySchoolError,
  insufficientCapacityError,
  type AlreadyBookedConflict,
} from './bookingErrors.js';
import { checkBookingGates } from './bookingGatePreCheck.js';
import { assertDatesBookable } from './bookingHorizon.js';
import { computeDayProgramScheduledAt } from './bookingSchedule.js';
import type { BookingWire } from './bookingWire.js';
import { assertBeforeSameDayCutoff, assertProgramOffered } from './createDayProgramBookings.js';
import type { ValidatedBookingOrder } from './dayBookingBody.js';
import { assertDayNotEnded } from './dayCancel.js';
import { enqueueBookingReminders } from './enqueueBookingReminders.js';
import { ApiError } from './errors.js';
import { insertBookingWithGateMapping } from './insertBookingWithGateMapping.js';
import { planOrderCredits, type OrderPaidSlot } from './orderCreditPlan.js';
import { sortBookingsByScheduledAt, wireManyBookings } from './wireManyBookings.js';

/**
 * The whole-order day-program core (wire 9.1.0, `POST /booking-orders` and its check;
 * designs/credits-joint-booking.md §3.2; the brief's "The credit plan"). One transaction books
 * every part of one Confirm, every dog, campus and date of it, or nothing. The caller owns
 * the parse and the body's own checks (`validateBookingOrderBody`), the idempotency claim
 * (`withMutation`) or the check's rollback, and post-commit cache invalidation.
 *
 * The transaction protocol — DEADLOCK ORDER MATTERS, do not reorder (`db/locks.ts`):
 *   0. (The caller's claim.) The dog ceiling (`day.max_dogs_per_booking_count`, 422), then
 *      ownership of every dog in the order's dog order (404), as `POST /bookings` does.
 *   1. `withDogLocks` once over every dog of the order, ascending.
 *   2. `withCapacityLocksAcross` over every `(campus, date)`, by key string.
 *   3. The settings, read once under the locks: the global row and each campus of the
 *      order. The dog flags, read once: `alumniAmong`, `FOR SHARE`, ascending id.
 *   4. Each part in body order: `program_not_offered`, the past date and
 *      `beyond_booking_horizon`, `same_day_cutoff_passed` (campus before clock, DECISIONS
 *      128(b)); then the gates; then `alumni_no_day_school`.
 *   5. Overlap: each dog against his live sessions (`already_booked`). A dog on one date in
 *      two parts is the body's own bound, so it never reaches here.
 *   6. The capacity pre-pass, every `(campus, date)` with the order's dogs there summed:
 *      `insufficient_capacity`, then `after_school_full` (named by campus). This route has
 *      no `top_up`, so D22's reason for credits first does not apply.
 *   7. The credit plan (`orderCreditPlan.ts`), which takes the pools of both tiers of every
 *      campus and program first.
 *   8. The writes: one order row, then each part's dates ascending, the capacity and
 *      after-school asserts again as the floor, INSERT, each dog's debit from the lot and
 *      tier the plan gave it, the reminders.
 *   9. The `plan`, read from the debits just written. `draws` (9.2.0-pre.1) is the credit
 *      plan's, read in step 7 before any write; the check answers it beside the `plan`.
 * Every refusal is a throw, so the transaction writes nothing: no booking, debit, order,
 * reminder or stored answer.
 *
 * **Who books** (`bookedBy`; O-STAFF-BOOK, items 85 and 60; designs/o-staff-book.md §2.4, §2.6,
 * §13 AM6). Her route passes `{kind: 'owner'}` and runs exactly the protocol above. The staff
 * routes pass `{kind: 'staff', …}`, and five things differ, nothing else:
 *   - Step 4: the same-day cutoff does not bind staff (DAY-08); a date that is today at or past
 *     the campus's pickup close is 409 `session_ended` instead (`assertDayNotEnded`).
 *   - Steps 6 and 8, the seats: a cell the staffer LISTED (`overrideCells`, an owner's or
 *     manager's; the route checks the role) or the rebook's SAME cell (`sameCell`) is read, not
 *     asserted (`readCapacityWithinLock`): a cap of 0 still refuses `insufficient_capacity`,
 *     and otherwise it books, past the cap if it must. Every other cell asserts as above, and
 *     `after_school_full` is never passed.
 *   - The stamps on each session: `booked_by_staff_id` is the staffer on a create, and on a
 *     rebook the old session's own value carried forward (`rebookOf`); `made_by_staff_id`
 *     (M5.95) is the caller on both, so on a rebook the changer. `over_capacity` and
 *     `over_capacity_by_staff_id` (the caller) are stamped when a LISTED cell's floor read goes
 *     over (`used + n > capacity`, read before this insert's own dogs count); a same cell never
 *     stamps anew: it keeps the old session's two stamps while the day is still over, and
 *     drops both once it is back under.
 *   - Each debit names the caller (`created_by_staff_id`).
 *   - The sessions are wired for the staff reader.
 */

/** A cell's key in `overrideCells` and `sameCell`: `${location}|${date}`. */
export function capacityCellKey(location: LocationKey, date: string): string {
  return `${location}|${date}`;
}

/** Who is booking: the family herself, or a staffer on her behalf. */
export type BookedBy =
  | { kind: 'owner' }
  | {
      kind: 'staff';
      /** The caller: written on every debit, and as the overrider when a listed cell goes over. */
      staffId: string;
      /** The cells an owner or manager listed in `override_capacity` ({@link capacityCellKey}). */
      overrideCells: ReadonlySet<string>;
      /** A rebook that keeps its day and campus: that one cell ({@link capacityCellKey}). */
      sameCell?: string;
      /** A rebook: the old session's three stamps, read under its row lock. */
      rebookOf?: {
        bookedByStaffId: string | null;
        overCapacity: boolean;
        overCapacityByStaffId: string | null;
      };
    };

export interface DayProgramOrderResult {
  order: OrderRow;
  /** Every session, ascending by `scheduled_at`, ties in part order. */
  sessions: BookingWire[];
  plan: DogCreditPlanWire[];
  /** Each pool's draw (`PoolDrawWire`), from the credit plan before any write. Its `draw` is
   *  its pool's `plan` counts summed. The check answers it; the POST's 201 does not. */
  draws: PoolDrawWire[];
}

/** The after-school assert, naming its campus as this route's `after_school_full` does. */
async function assertAfterSchoolAt(
  tx: Tx,
  args: { location: LocationKey; date: string; capacity: number; requestedCount: number },
): Promise<void> {
  try {
    await dayCapacityRepository.assertAfterSchoolWithinLock(tx, args);
  } catch (err) {
    if (err instanceof ApiError && err.details?.kind === 'after_school_full') {
      throw afterSchoolFullError({
        date: err.details.date,
        capacity: err.details.capacity,
        booked: err.details.booked,
        location: args.location,
      });
    }
    throw err;
  }
}

/**
 * One cell's seats, under its capacity lock. `assert`: exactly `assertCapacityWithinLock`.
 * `listed` or `same` (staff only, designs/o-staff-book.md §2.6): the cap and the seats held are
 * read; a cap of 0 (a closed day) refuses as the assert does, and otherwise the dogs book, past
 * the cap if they must. Answers whether this insert goes over (`used + n > capacity`, read
 * before its own dogs count); `false` on an asserted cell, which never goes over.
 */
async function assertSeats(
  tx: Tx,
  args: {
    location: LocationKey;
    date: string;
    rule: DayProgramCampusSettingsWire;
    requestedCount: number;
    seatRule: 'assert' | 'listed' | 'same';
  },
): Promise<boolean> {
  if (args.seatRule === 'assert') {
    await dayCapacityRepository.assertCapacityWithinLock(tx, args);
    return false;
  }
  const { capacity, used } = await dayCapacityRepository.readCapacityWithinLock(tx, args);
  if (capacity === 0) {
    throw insufficientCapacityError({
      location: args.location,
      date: args.date,
      openings_remaining: 0,
      requested: args.requestedCount,
    });
  }
  return used + args.requestedCount > capacity;
}

/**
 * A session's four stamps (designs/o-staff-book.md §2.4 item 3, §2.6; §13 AM6;
 * designs/o-portal-badges.md §3.2). Hers: none (the columns default). Every staff session: the
 * caller as its maker, on a rebook too, which never carries the old maker forward. A staff
 * create: the staffer as booker; on a LISTED cell that went
 * over, `over_capacity` and the caller as overrider. A rebook: the old session's booker carried
 * forward; a listed cell stamps as a create does; the same cell keeps the old stamps only while
 * still over, and never stamps a session that was not stamped.
 */
function stampsOf(
  staff: Extract<BookedBy, { kind: 'staff' }> | undefined,
  seatRule: 'assert' | 'listed' | 'same',
  over: boolean,
): {
  bookedByStaffId?: string | null;
  madeByStaffId?: string;
  overCapacity?: boolean;
  overCapacityByStaffId?: string | null;
} {
  if (staff === undefined) return {};
  const who = {
    bookedByStaffId: staff.rebookOf !== undefined ? staff.rebookOf.bookedByStaffId : staff.staffId,
    madeByStaffId: staff.staffId,
  };
  if (seatRule === 'listed' && over) {
    return { ...who, overCapacity: true, overCapacityByStaffId: staff.staffId };
  }
  if (seatRule === 'same' && over && staff.rebookOf?.overCapacity === true) {
    return {
      ...who,
      overCapacity: true,
      overCapacityByStaffId: staff.rebookOf.overCapacityByStaffId,
    };
  }
  return who;
}

/** The plan the debits of these bookings spell, in the wire's order (mechanic 8). */
async function planFromDebits(
  tx: Tx,
  bookingIds: readonly string[],
  dogOrder: readonly string[],
): Promise<DogCreditPlanWire[]> {
  if (bookingIds.length === 0) return [];
  const result = await tx.execute(sql`
    SELECT dog_id::text AS dog_id, location, mode::text AS mode, tier, count(*)::int AS count
      FROM credit_ledger
     WHERE booking_id IN (SELECT unnest(string_to_array(${bookingIds.join(',')}, ',')::uuid[]))
       AND reason = 'booking-debit'
     GROUP BY dog_id, location, mode, tier`);
  const rows = result.rows as unknown as DogCreditPlanWire[];
  const index = <T>(list: readonly T[], value: T): number => list.indexOf(value);
  return [...rows].sort(
    (a, b) =>
      index(dogOrder, a.dog_id) - index(dogOrder, b.dog_id) ||
      index(LOCATIONS, a.location) - index(LOCATIONS, b.location) ||
      index(BOOKING_MODES, a.mode) - index(BOOKING_MODES, b.mode) ||
      index(CREDIT_TIERS, a.tier) - index(CREDIT_TIERS, b.tier),
  );
}

export async function createDayProgramOrder(
  tx: Tx,
  args: { ownerId: string; order: ValidatedBookingOrder; now: Date; bookedBy: BookedBy },
): Promise<DayProgramOrderResult> {
  const { parts, dogOrder, consent } = args.order;
  const staff = args.bookedBy.kind === 'staff' ? args.bookedBy : undefined;
  /** How a cell's seats are judged: asserted (hers, and every unlisted staff cell), or read. */
  const seatRule = (location: LocationKey, date: string): 'assert' | 'listed' | 'same' => {
    if (staff === undefined) return 'assert';
    const key = capacityCellKey(location, date);
    if (staff.sameCell === key) return 'same';
    return staff.overrideCells.has(key) ? 'listed' : 'assert';
  };

  // 0. The ceiling, then ownership (the protocol above).
  const { max_dogs_per_booking_count: maxDogs } = await settingsRepository.dayGlobal(tx);
  if (dogOrder.length > maxDogs) {
    throw new ApiError(
      'invalid_payload',
      `at most ${maxDogs} dogs per order (got ${dogOrder.length})`,
    );
  }
  for (const dogId of dogOrder) {
    if (!(await dogsRepository.findOwnedExists(dogId, args.ownerId, tx))) {
      throw new ApiError('not_found', `dog ${dogId} not found`);
    }
  }

  const cells = parts.flatMap((part) =>
    part.sortedDates.map((date) => ({ location: part.location, date })),
  );

  return withDogLocks(tx, dogOrder, () =>
    withCapacityLocksAcross(tx, cells, async () => {
      // 3. Once, under the locks.
      const global = await settingsRepository.dayGlobal(tx);
      const campuses = new Map<LocationKey, DayProgramCampusSettingsWire>();
      for (const location of LOCATIONS) {
        if (parts.some((part) => part.location === location)) {
          campuses.set(location, await settingsRepository.dayCampus(location, tx));
        }
      }
      const campusOf = (location: LocationKey): DayProgramCampusSettingsWire => {
        const campus = campuses.get(location);
        if (campus === undefined) throw new Error(`no settings read for ${location}`);
        return campus;
      };
      const alumni = await dogsRepository.alumniAmong(tx, dogOrder);

      // 4. Each part, in body order.
      for (const part of parts) {
        const campus = campusOf(part.location);
        assertProgramOffered(campus, part.category);
        assertDatesBookable(part.sortedDates, args.now, global.booking_horizon_months);
        if (staff === undefined) {
          assertBeforeSameDayCutoff(part.sortedDates, args.now, campus.same_day_cutoff_time);
        } else {
          assertDayNotEnded(part.sortedDates, args.now, campus.pickup_close_time);
        }
        await checkBookingGates(tx, {
          ownerId: args.ownerId,
          dogIds: part.allDogIds,
          category: part.category,
        });
        if (part.category === 'day-school') {
          const refused = part.allDogIds.filter((dogId) => alumni.has(dogId));
          if (refused.length > 0) throw alumniNoDaySchoolError(refused);
        }
      }

      // 5. Overlap, each dog against his live sessions, in the order's dog order.
      const conflicts: AlreadyBookedConflict[] = [];
      for (const dogId of dogOrder) {
        const dates = parts
          .filter((part) => part.allDogIds.includes(dogId))
          .flatMap((part) => part.sortedDates)
          .sort();
        const candidates = await bookingsRepository.findConflictCandidatesForDog(tx, dogId, dates);
        for (const date of dates) {
          for (const candidate of candidates) {
            if (dayProgramConflictsWith(date, candidate)) {
              conflicts.push({ dog_id: dogId, category: candidate.category, date });
            }
          }
        }
      }
      if (conflicts.length > 0) throw alreadyBookedError(conflicts);

      // 6. The capacity pre-pass: every (campus, date) with the order's dogs there summed.
      const census: { location: LocationKey; date: string; dogs: number; staying: number }[] = [];
      for (const location of LOCATIONS) {
        const here = parts.filter((part) => part.location === location);
        const dates = [...new Set(here.flatMap((part) => part.sortedDates))].sort();
        for (const date of dates) {
          const on = here.filter((part) => part.sortedDates.includes(date));
          census.push({
            location,
            date,
            dogs: on.reduce((sum, part) => sum + part.allDogIds.length, 0),
            staying: on.reduce(
              (sum, part) =>
                sum +
                part.allDogIds.filter((dogId) => part.afterSchool.get(dogId)?.has(date)).length,
              0,
            ),
          });
        }
      }
      for (const cell of census) {
        await assertSeats(tx, {
          location: cell.location,
          date: cell.date,
          rule: campusOf(cell.location),
          requestedCount: cell.dogs,
          seatRule: seatRule(cell.location, cell.date),
        });
      }
      for (const cell of census) {
        await assertAfterSchoolAt(tx, {
          location: cell.location,
          date: cell.date,
          capacity: campusOf(cell.location).after_school_capacity_count,
          requestedCount: cell.staying,
        });
      }

      // 7. The credit plan, under the pools of both tiers it touches.
      const { paid, draws } = await planOrderCredits(tx, {
        ownerId: args.ownerId,
        parts: parts.map((part) => ({
          location: part.location,
          mode: part.mode,
          sortedDates: part.sortedDates,
          allDogIds: part.allDogIds,
        })),
        dogOrder,
        alumni,
        consent,
        now: args.now,
      });
      const paidAt = new Map<string, OrderPaidSlot>();
      for (const slot of paid) paidAt.set(`${slot.partIndex}:${slot.date}:${slot.dogId}`, slot);

      // 8. The writes: one order, then each part's sessions.
      const order = await ordersRepository.create(tx, { ownerId: args.ownerId });
      const created: BookingRow[] = [];
      for (const [partIndex, part] of parts.entries()) {
        const campus = campusOf(part.location);
        for (const date of part.sortedDates) {
          const over = await assertSeats(tx, {
            location: part.location,
            date,
            rule: campus,
            requestedCount: part.allDogIds.length,
            seatRule: seatRule(part.location, date),
          });
          const staying = part.allDogIds.filter((dogId) => part.afterSchool.get(dogId)?.has(date));
          await assertAfterSchoolAt(tx, {
            location: part.location,
            date,
            capacity: campus.after_school_capacity_count,
            requestedCount: staying.length,
          });
          const scheduledAt = computeDayProgramScheduledAt(date, campus.dropoff_open_time);
          const inserted = await insertBookingWithGateMapping(tx, {
            ownerId: args.ownerId,
            leadDogId: part.leadDogId,
            category: part.category,
            scheduledAt,
            location: part.location,
            notes: part.notes,
            additionalDogIds: part.additionalDogIds,
            orderId: order.id,
            afterSchoolDogIds: staying,
            ...stampsOf(staff, seatRule(part.location, date), over),
          });
          for (const dogId of part.allDogIds) {
            const slot = paidAt.get(`${partIndex}:${date}:${dogId}`);
            if (slot === undefined) {
              throw new Error(`the plan paid no lot for ${dogId} on ${date} (part ${partIndex})`);
            }
            await creditLedgerRepository.debitLot(tx, {
              ownerId: args.ownerId,
              location: part.location,
              mode: part.mode,
              tier: slot.tier,
              lotId: slot.lotId,
              dogId,
              bookingId: inserted.id,
              // A creation debit names no check-in event (designs/p20-event-ledger-link.md §9 (d)).
              checkinEventId: null,
              ...(staff !== undefined ? { createdByStaffId: staff.staffId } : {}),
            });
          }
          await enqueueBookingReminders(tx, {
            bookingId: inserted.id,
            ownerId: args.ownerId,
            leadDogId: part.leadDogId,
            category: part.category,
            scheduledAt,
          });
          created.push(inserted);
        }
      }

      // 9. The plan, from the debits just written; the sessions through the one wire.
      const plan = await planFromDebits(
        tx,
        created.map((row) => row.id),
        dogOrder,
      );
      const sessions = await wireManyBookings(sortBookingsByScheduledAt(created, 'asc'), {
        now: args.now,
        viewer: staff === undefined ? 'owner' : 'staff',
        runner: tx,
      });
      return { order, sessions, plan, draws };
    }),
  );
}
