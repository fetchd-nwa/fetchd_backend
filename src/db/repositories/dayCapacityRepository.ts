import { and, between, eq, inArray, ne, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { readThrough } from '../../lib/cache.js';
import { dayCapacityFor, type DayCapacityRule } from '../../lib/availability.js';
import { afterSchoolFullError, insufficientCapacityError } from '../../lib/bookingErrors.js';
import type { DayProgramCategory } from '../../lib/bookingSchedule.js';
import { db } from '../client.js';
import { bookingDogs, bookings, dayCapacity, dogs, type LocationKey } from '../schema/schema.js';
import { live } from '../softExpire.js';
import type { Tx } from '../tx.js';

/** Polymorphic runner: the pool for the advisory read, the Tx under a lock. */
type Runner = Tx | typeof db;

/**
 * Sparse override rows for day-program capacity (`schema.sql`, `day_capacity`).
 * Only rows that DIFFER from the campus's rule are stored — most calls return
 * 0-few rows for a multi-week window. `lib/availability.dayCapacityFor` applies the
 * rule over the top of whatever this repo returns.
 *
 * Date column comes back as a `YYYY-MM-DD` string (Drizzle `date()` default
 * mode); the route uses it as a Map key against `datesInRange` output.
 */
export interface DayCapacityOverrideRow {
  date: string;
  capacity_dogs: number;
}

/**
 * Booked seats per calendar date for one location, day school and daycare
 * together — the subtrahend behind `DayCapacityWire.remaining_dogs`.
 *
 * A date with no day-program bookings is ABSENT from the result, not present
 * as a zero — the caller defaults a miss to 0.
 */
export interface DayBookedCountRow {
  date: string;
  booked: number;
}

/**
 * The two day-program categories, typed as `DayProgramCategory` so renaming a
 * `service_category` member is a compile error here rather than a count that
 * silently returns zero. Both queries below filter on this list: the seat count is
 * one number across the two programs (DAY-U05). Evaluations join it with P10 and
 * P11; payment-pending and turn-away arrive with their units.
 */
const DAY_PROGRAM_CATEGORIES: DayProgramCategory[] = ['day-school', 'day-care'];

/**
 * Day-8 cache: availability is the hottest read in the system — every
 * booking screen renders it, multiple ranges (week / month) per session.
 * The whole rendered range is the cache unit (`avail:{location}:{from}:
 * {to}`) because the route fetches a contiguous range. A single
 * `day_capacity` write touches every range cache that spans the affected
 * date, so invalidation is via pattern (`avail:{location}:*`) from the
 * Day-9+ override-write mutation.
 *
 * 5 minutes TTL: staff edits are sparse but not rare; combined with the
 * pattern wipe on write, the user-visible staleness window is bounded.
 */
const DAY_CAPACITY_TTL_SEC = 300;

const DAY_CAPACITY_ROW_SCHEMA: z.ZodType<DayCapacityOverrideRow> = z.object({
  date: z.string(),
  capacity_dogs: z.number(),
});
const DAY_CAPACITY_ROWS_SCHEMA = DAY_CAPACITY_ROW_SCHEMA.array();

/**
 * Cache key for one location-anchored range read. The shape matches
 * `findOverridesInRange`'s args — `from`/`to` are already YYYY-MM-DD
 * strings, no formatting drift. Day-9+ `day_capacity` writes drop
 * everything under `avail:{location}:*` via `invalidatePattern`.
 */
export function dayCapacityCacheKey(location: LocationKey, from: string, to: string): string {
  return `avail:${location}:${from}:${to}`;
}

/**
 * A share turned away at the door holds no seat for the rest of her day (design
 * §2.3:2312-2313; P20 B2-4): both counts below drop a share whose log holds a `turn-away`.
 * A turn-away cannot be undone, so its presence is the whole test. A share cancelled alone
 * is already out of both (`live(bookingDogs)`); every other settled share (sent home, a
 * *Didn't come*) keeps its seat, since the dog was in the building or the day is over.
 */
function notTurnedAway(): SQL {
  return sql`NOT EXISTS (
    SELECT 1 FROM checkin_events turned
     WHERE turned.booking_id = ${bookingDogs.bookingId}
       AND turned.dog_id = ${bookingDogs.dogId}
       AND turned.kind = 'turn-away')`;
}

/**
 * The shares that hold a seat at `location`, on any date: live, non-cancelled day-school
 * and day-care rows, live shares, not turned away, staff dogs exempt. The one population
 * every count here reads (the seats one date at a time in `assertCapacityWithinLock`, the
 * seats over a range in `findBookedCountsInRange`, and the after-school places in
 * {@link countStayingByDate}), so the after-school count is in dogs "the way the seats are
 * counted for insufficient_capacity" (`AfterSchoolFullDetails`; D9) and cannot drift from
 * it. Only the date axis is spelled two ways: {@link holdsASeat}'s cast and
 * {@link onChicagoDates}' sargable range, proven to select the same rows
 * (`findBookedCountsInRange`'s doc).
 */
function seatHolders(location: LocationKey): SQL[] {
  return [
    eq(bookings.location, location),
    inArray(bookings.category, DAY_PROGRAM_CATEGORIES),
    ne(bookings.status, 'cancelled'),
    live(bookings),
    live(bookingDogs),
    notTurnedAway(),
    // Staff dogs are capacity-exempt — see `dogs.capacity_exempt`
    // generated column + the three booking-gate triggers' parallel
    // exemption (schema.sql lines 1192-1198).
    sql`${dogs.staffOwnerId} IS NULL`,
  ];
}

/** The seat holders on one Chicago `date`, the column cast to its Chicago day. */
function holdsASeat(location: LocationKey, date: string): SQL[] {
  return [
    ...seatHolders(location),
    sql`(${bookings.scheduledAt} AT TIME ZONE 'America/Chicago')::date = ${date}::date`,
  ];
}

/**
 * Sessions on a Chicago date in `[from, to]`: the half-open instant range
 * `[midnight(from), midnight(to+1))` in Chicago wall time, bare column on the left so
 * `bookings_location_time_idx` bounds it. `findBookedCountsInRange`'s doc holds the
 * EXPLAIN before/after and the proof that it selects what the cast selects.
 */
function onChicagoDates(from: string, to: string): SQL[] {
  return [
    sql`${bookings.scheduledAt} >= (${from}::date::timestamp AT TIME ZONE 'America/Chicago')`,
    sql`${bookings.scheduledAt} < ((${to}::date + 1)::timestamp AT TIME ZONE 'America/Chicago')`,
  ];
}

/**
 * A row's Chicago date as the `YYYY-MM-DD` string the routes' date lists are made of: the
 * grouping LABEL only, never what selects the rows (`findBookedCountsInRange`'s doc).
 */
function chicagoDateLabel(): SQL<string> {
  return sql<string>`to_char((${bookings.scheduledAt} AT TIME ZONE 'America/Chicago')::date, 'YYYY-MM-DD')`;
}

/**
 * THE after-school count (6.0.0-lg5.2, DAY-U43; 6.2.0, P48): per Chicago date in
 * `[from, to]`, the seat holders at `location` opted in to that date's after-school
 * session. A date nobody stays for is absent, not zero. The booking's 422
 * (`assertAfterSchoolWithinLock`, one date, through its `tx` under the date's lock) and
 * `DayCapacityWire.after_school_remaining` (a range, through the pool, advisory) both call
 * this function and nothing else, so the number an owner reads is the number she is
 * refused by.
 */
async function countStayingByDate(
  runner: Runner,
  location: LocationKey,
  from: string,
  to: string,
): Promise<DayBookedCountRow[]> {
  const label = chicagoDateLabel();
  return runner
    .select({ date: label, booked: sql<number>`count(*)::int` })
    .from(bookingDogs)
    .innerJoin(bookings, eq(bookings.id, bookingDogs.bookingId))
    .innerJoin(dogs, eq(dogs.id, bookingDogs.dogId))
    .where(
      and(...seatHolders(location), ...onChicagoDates(from, to), eq(bookingDogs.afterSchool, true)),
    )
    .groupBy(label);
}

export const dayCapacityRepository = {
  /**
   * Live overrides for one location between `from` and `to` inclusive.
   * Both bounds are YYYY-MM-DD; Postgres `BETWEEN` on a `date` column is
   * inclusive on both ends. Caller is responsible for the range cap (see
   * `lib/availability.availabilityMaxDates`).
   *
   * Day-8 read-through cached under `avail:{location}:{from}:{to}` for
   * 5 min. Invalidated by `day_capacity` writes via
   * `invalidatePattern('avail:{location}:*')`.
   */
  async findOverridesInRange(
    location: LocationKey,
    from: string,
    to: string,
  ): Promise<DayCapacityOverrideRow[]> {
    return readThrough(
      dayCapacityCacheKey(location, from, to),
      DAY_CAPACITY_TTL_SEC,
      DAY_CAPACITY_ROWS_SCHEMA,
      () =>
        db
          .select({ date: dayCapacity.date, capacity_dogs: dayCapacity.capacityDogs })
          .from(dayCapacity)
          .where(
            and(
              eq(dayCapacity.location, location),
              between(dayCapacity.date, from, to),
              live(dayCapacity),
            ),
          ),
    );
  },

  /**
   * The same rows, read in the caller's transaction and never from the cache.
   * What a cap edit or a booking reads under its `(location, date)` locks: the
   * cached read above is 5 minutes old by design, and a decision to refuse a dog
   * cannot be.
   */
  async findLiveOverridesInTx(
    tx: Tx,
    location: LocationKey,
    from: string,
    to: string,
  ): Promise<DayCapacityOverrideRow[]> {
    return tx
      .select({ date: dayCapacity.date, capacity_dogs: dayCapacity.capacityDogs })
      .from(dayCapacity)
      .where(
        and(
          eq(dayCapacity.location, location),
          between(dayCapacity.date, from, to),
          live(dayCapacity),
        ),
      );
  },

  /**
   * Set one date's seats (`PUT /staff/day-capacity/:location/:date`). An upsert
   * that also clears `expired_at`, so a withdrawn date can be re-opened: a row
   * survives its withdrawal and the primary key would refuse a plain INSERT.
   *
   * Stamps who and when (STAFF-74). A date's first write is an INSERT, which the
   * audit trigger does not see, so this row is the only record of who opened it.
   */
  async upsertOverride(
    tx: Tx,
    args: { location: LocationKey; date: string; capacityDogs: number; staffId: string },
  ): Promise<void> {
    await tx
      .insert(dayCapacity)
      .values({
        location: args.location,
        date: args.date,
        capacityDogs: args.capacityDogs,
        updatedByStaffId: args.staffId,
      })
      .onConflictDoUpdate({
        target: [dayCapacity.location, dayCapacity.date],
        set: {
          capacityDogs: args.capacityDogs,
          expiredAt: null,
          updatedAt: sql`now()`,
          updatedByStaffId: args.staffId,
        },
      });
  },

  /**
   * Withdraw one date's override: a soft expire, so the date falls back to the
   * campus's rule and the row keeps its history. Stamps who and when, as the upsert
   * does. Touches nothing when no live row exists, so a repeat stamps nothing.
   */
  async withdrawOverride(
    tx: Tx,
    args: { location: LocationKey; date: string; staffId: string },
  ): Promise<void> {
    await tx
      .update(dayCapacity)
      .set({ expiredAt: sql`now()`, updatedAt: sql`now()`, updatedByStaffId: args.staffId })
      .where(
        and(
          eq(dayCapacity.location, args.location),
          eq(dayCapacity.date, args.date),
          live(dayCapacity),
        ),
      );
  },

  /**
   * Live booked seats per date for one location across `[from, to]` inclusive,
   * day school and daycare together — the read-side half of the capacity
   * arithmetic, feeding `DayCapacityWire.remaining_dogs`, and the count the
   * cap-lowering check reads under its locks (pass the `tx`).
   *
   * **The population is `assertCapacityWithinLock`'s, exactly**, just grouped
   * instead of filtered to one date: live, non-cancelled `booking_dogs` on live
   * day-program bookings at this location whose `scheduled_at`
   * bucket-to-Chicago-date falls in the range, excluding staff-owned
   * (capacity-exempt) dogs. Both read it from {@link seatHolders} (P48), so the
   * population cannot diverge. They are spelled DIFFERENTLY on the date axis —
   * that one asserts a single Chicago day by casting the column
   * ({@link holdsASeat}), this one an equivalent half-open instant range
   * ({@link onChicagoDates}) — so a reader diffing them should compare the row
   * SETS, which are proven identical, not the SQL text.
   *
   * `to_char(...)` rather than a bare `::date` cast so the grouping key comes
   * back as the same `YYYY-MM-DD` string the route's date list is made of;
   * a raw `date` column has no per-column Drizzle mode here to force it.
   * That expression is the row's LABEL only — it is deliberately not what
   * selects the rows (see next paragraph).
   *
   * **The window is a half-open `scheduled_at` range, not a date cast on the
   * column** (2.6 adversary, fix round 2). Writing it the obvious way —
   * `(scheduled_at AT TIME ZONE 'America/Chicago')::date BETWEEN from AND to`
   * — wraps the indexed column in an expression, so `bookings_location_time_idx
   * (location, scheduled_at)` could supply only the location equality and every
   * matching-location row was then re-checked by a Filter. An earlier version
   * of THIS comment claimed the index served the window; `EXPLAIN` said
   * otherwise, which is the whole reason the claim is now written as one that
   * can be checked:
   *
   *   before → `Index Cond: (location = …)`
   *            `Filter: ((scheduled_at AT TIME ZONE …)::date >= … AND <= …)`
   *   after  → `Index Cond: (location = … AND scheduled_at >= … AND < …)` —
   *            the DATE WINDOW moved from the Filter into the Index Cond
   *            (verified with bound parameters, not just literals). The full
   *            query's node still carries a residual Filter for its
   *            non-indexed predicates (status, live, category) — that part
   *            is inherent, not the finding this rewrite fixed.
   *
   * **Why the two forms select exactly the same rows.** An instant falls on
   * Chicago calendar date D iff it is in `[midnight(D), midnight(D+1))`, so
   * the union over `D ∈ [from, to]` is `[midnight(from), midnight(to+1))`.
   * That holds only because Chicago midnight always exists and is unique —
   * US transitions fire at 02:00 local, never at 00:00. Proven, not assumed:
   * every Chicago midnight 2015-2035 round-trips to 00:00 (0 failures; day
   * lengths are only 23/24/25h), and a 15-minute sweep across both 2026
   * transitions, the fixture window and a year boundary found 0 disagreements
   * between the old predicate and this one.
   *
   * The bounds are computed **in SQL** (`$n::date::timestamp AT TIME ZONE
   * 'America/Chicago'`) rather than from `lib/chicagoDate`'s
   * `chicagoWallTimeToUtc`, though the two agree to the millisecond on every
   * date probed including both transition days. One timezone authority: the
   * label expression and `assertCapacityWithinLock`'s bucket are Postgres-
   * side, so keeping the bounds Postgres-side means a Node-ICU-vs-Postgres
   * tzdata skew cannot desynchronize the window from the buckets it is
   * supposed to cover. Still a constant-folded expression on the PARAMETER
   * side of the comparison, so sargability is unaffected.
   *
   * **NOT cached, on purpose** (§6-batch #3's load note): the `avail:*` range
   * cache is invalidated by `day_capacity` writes only, so a cached booked
   * count would resurrect the very lie this field exists to kill — as
   * staleness, which is harder to see. One aggregate over one window per
   * request, now genuinely served by `bookings_location_time_idx`.
   *
   * Advisory by construction when read through the pool: no lock is held, so a
   * booking committing between this read and the client's POST makes it stale.
   * The authority is still `assertCapacityWithinLock` inside the booking
   * transaction. Read through a `tx` that holds the dates' capacity locks, it is
   * authoritative: no booking can land on those dates until that tx ends.
   */
  async findBookedCountsInRange(
    location: LocationKey,
    from: string,
    to: string,
    runner: Runner = db,
  ): Promise<DayBookedCountRow[]> {
    const chicagoDate = chicagoDateLabel();
    return runner
      .select({ date: chicagoDate, booked: sql<number>`count(*)::int` })
      .from(bookingDogs)
      .innerJoin(bookings, eq(bookings.id, bookingDogs.bookingId))
      .innerJoin(dogs, eq(dogs.id, bookingDogs.dogId))
      .where(and(...seatHolders(location), ...onChicagoDates(from, to)))
      .groupBy(chicagoDate);
  },

  /**
   * The after-school places taken per date for one location across `[from, to]`
   * inclusive (6.2.0, P48): {@link countStayingByDate}, the count the booking's 422
   * `after_school_full` is decided by, behind `DayCapacityWire.after_school_remaining`.
   * A date nobody stays for is ABSENT, not zero. Through the pool it is ADVISORY, as
   * `findBookedCountsInRange` is: a booking can commit after the read. Read through a
   * `tx` that holds the dates' capacity locks, no place can be TAKEN until it ends (every
   * writer that adds a place holds that lock; the writers that free one need not).
   * Uncached, for the same reason the booked count is.
   */
  async findAfterSchoolCountsInRange(
    location: LocationKey,
    from: string,
    to: string,
    runner: Runner = db,
  ): Promise<DayBookedCountRow[]> {
    return countStayingByDate(runner, location, from, to);
  },

  /**
   * Day 10 — Tx-only capacity assertion for the day-program booking path.
   * MUST be called inside a `withCapacityLocks(tx, location, dates, ...)`
   * scope; the advisory lock serializes concurrent writers on the same
   * calendar bucket so the count below is a consistent snapshot.
   *
   * The capacity rule:
   *   capacity  = dayCapacityFor(date, rule, live day_capacity row at
   *               (location, date))
   *   used      = count of live, non-cancelled booking_dogs for non-staff
   *               dogs on day-school and day-care bookings whose scheduled_at
   *               bucket-to-Chicago-date equals `date` at the same location,
   *               less any share turned away at the door (6.0.0-lg5.1, B2-4;
   *               `notTurnedAway`, in BOTH counts)
   *   remaining = capacity − used
   *   if remaining < requestedCount → insufficient_capacity 422
   *
   * `rule` is the campus row the caller read under its locks, once for the whole
   * request, so a cap edit and a booking serialise on the same keys.
   *
   * Staff-owned dogs (`dogs.staff_owner_id IS NOT NULL`) are excluded
   * from the count — `dogs.capacity_exempt` is the generated boolean
   * equivalent and is what we filter on for clarity. Same exemption the
   * three gate triggers apply (locked 2026-05-19; staff aren't billed
   * and don't take a seat from owner customers).
   *
   * The `bucketToChicagoDate` semantic is encoded in SQL via
   * `(scheduled_at AT TIME ZONE 'America/Chicago')::date = $date::date`.
   * This MUST match the route-side `computeDayProgramScheduledAt`
   * encoding so the calendar bucket the route stamps equals the calendar
   * bucket the capacity check counts against — both are
   * `bucketToChicagoDate(bookings.scheduled_at)`.
   *
   * COUPLING (bidirectional): `findBookedCountsInRange` above counts THIS
   * predicate's exact population through a sargable instant-range spelling —
   * if you edit either WHERE clause, re-prove the row sets equal and update
   * BOTH doc blocks (the calendar starts lying in a new direction the day
   * they diverge; 2.6 final pass).
   *
   * Throws `insufficient_capacity` 422 with structured details on the
   * failing path; returns normally on success. Idempotent within a tx —
   * call twice and you get the same answer (the lock isn't reacquired
   * but pg_advisory_xact_lock is reentrant per-session per-key).
   */
  async assertCapacityWithinLock(
    tx: Tx,
    args: {
      location: LocationKey;
      date: string;
      rule: DayCapacityRule;
      requestedCount: number;
    },
  ): Promise<void> {
    if (args.requestedCount <= 0) return;
    const { capacity, used } = await dayCapacityRepository.readCapacityWithinLock(tx, args);
    const remaining = capacity - used;
    if (remaining < args.requestedCount) {
      throw insufficientCapacityError({
        location: args.location,
        date: args.date,
        openings_remaining: Math.max(0, remaining),
        requested: args.requestedCount,
      });
    }
  },

  /**
   * The two reads of {@link assertCapacityWithinLock}, moved out unchanged (O-STAFF-BOOK,
   * items 85 and 60; designs/o-staff-book.md §2.6): the date's cap (`dayCapacityFor`, the
   * per-date row over the weekday rule) and the seats held on it, under the caller's capacity
   * lock. The staff order core reads a listed cell (an owner's or manager's override) and a
   * rebook's same cell here and decides itself; every other caller asserts.
   */
  async readCapacityWithinLock(
    tx: Tx,
    args: { location: LocationKey; date: string; rule: DayCapacityRule },
  ): Promise<{ capacity: number; used: number }> {
    const [override] = await tx
      .select({ capacity_dogs: dayCapacity.capacityDogs })
      .from(dayCapacity)
      .where(
        and(
          eq(dayCapacity.location, args.location),
          eq(dayCapacity.date, args.date),
          live(dayCapacity),
        ),
      )
      .limit(1);
    const capacity = dayCapacityFor(args.date, args.rule, override);

    const [usage] = await tx
      .select({ used: sql<number>`count(*)::int`.as('used') })
      .from(bookingDogs)
      .innerJoin(bookings, eq(bookings.id, bookingDogs.bookingId))
      .innerJoin(dogs, eq(dogs.id, bookingDogs.dogId))
      .where(and(...holdsASeat(args.location, args.date)));
    return { capacity, used: usage?.used ?? 0 };
  },

  /**
   * The after-school count (6.0.0-lg5.2; DAY-U43; D9, D10): the dogs already opted in to
   * `date`'s after-school session at `location`, counted exactly as the seats are
   * ({@link seatHolders}: a share cancelled alone, a cancelled session and a turned-away
   * share each free their place), against the campus's `day.after_school_capacity_count`,
   * by {@link countStayingByDate}, the one count `GET /availability` reads too (P48).
   * MUST run inside `withCapacityLocks(tx, location, dates, ...)`, right after that date's
   * seat check: the same `(location, date)` lock serialises two bookings ticking the last
   * place, so no new lock is taken. 422 `after_school_full` when the ticks do not fit.
   */
  async assertAfterSchoolWithinLock(
    tx: Tx,
    args: { location: LocationKey; date: string; capacity: number; requestedCount: number },
  ): Promise<void> {
    if (args.requestedCount <= 0) return;
    const [usage] = await countStayingByDate(tx, args.location, args.date, args.date);
    const booked = usage?.booked ?? 0;
    if (booked + args.requestedCount > args.capacity) {
      throw afterSchoolFullError({ date: args.date, capacity: args.capacity, booked });
    }
  },
};
