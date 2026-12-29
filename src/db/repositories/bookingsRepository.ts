import { and, asc, desc, eq, inArray, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import {
  LOCATIONS,
  STAFF_SEEN_SCREENS,
  type ClassAttendanceMark,
  type StaffSeenScreen,
} from '../../contracts/wire.js';
import { db } from '../client.js';
import { bookingDogs, bookings } from '../schema/schema.js';
import { live } from '../softExpire.js';
import type { ServiceCategory } from '../../lib/bookingBucket.js';
import type { BookingStatus, LocationKey } from '../../lib/bookingWire.js';
import type { LessonAddressColumns } from '../../lib/lessonAddress.js';
import type { Tx } from '../tx.js';
import type { SeenThresholds } from './staffSeenRepository.js';

/**
 * Data-access seam for `bookings` + the tightly-coupled `booking_dogs`
 * join table. The route layer parses query/params, calls into here, then
 * passes the rows to the wire helper (`lib/bookingWire.ts`) for response
 * shaping. The dependency rule: routes → repos → drizzle; the wire helper
 * is pure (takes structural rows in, emits wire shapes out — no DB).
 *
 * Why a repo at all (Day-5a extraction): the four bookings endpoints share
 * the same projection + the same wire assembly. Without the repo seam the
 * queries get re-written inline four times and the route file does data
 * access + bucketing + denormalization + sorting + response shaping —
 * five concerns in one place. The repo carves off "data access" cleanly.
 * Day 8 (Redis read-through) wraps these methods with a cache decorator.
 */

/**
 * The shape every booking read returns. Matches DATA-CONTRACT §B Booking
 * columns the wire helper consumes, plus `pickupAt` (needed by `isInView`
 * for stays) and `trainerStaffId` (resolved separately by the route via
 * `staffRepository`). Drizzle's pg `mode: 'string'` is why timestamptz
 * comes back as `string` not `Date` — the wire helper converts on emit.
 */
export interface BookingRow extends LessonAddressColumns {
  id: string;
  category: ServiceCategory;
  status: BookingStatus;
  scheduledAt: string;
  durationMinutes: number | null;
  notes: string | null;
  sessionReportId: string | null;
  location: LocationKey | null;
  lessonSetting: 'home' | 'public' | null;
  cancelledAt: string | null;
  cancelForfeited: boolean;
  cancelDeadlineAt: string | null;
  /** Item 103 Slice 2: `'moved'` when her move cancelled it; then `movedToBookingId` names the new one. */
  cancelledBy: 'owner' | 'staff' | 'moved' | null;
  cancelReason: string | null;
  /** Item 103 Slice 2 (M5.48): the lesson a move made of this one; only with `cancelledBy: 'moved'`. */
  movedToBookingId: string | null;
  /** A stay's drop-off (boarding and board-and-train only; NULL elsewhere). */
  dropoffAt: string | null;
  pickupAt: string | null;
  trainerStaffId: string | null;
  cohortId: string | null;
  /** The order this session belongs to (M3.02). NULL on a row made any other way. */
  orderId: string | null;
  /** A lesson's or a Board & Train's price fixed at booking (M5.21, wire 9.0.0). */
  quotedPriceCents: number | null;
  /**
   * M5.40 (O-STAFF-BOOK, items 85 and 60): the staffer who booked this day session for the
   * family, carried forward by a staff change; NULL on her own. Read by `wireManyBookings` for
   * the staff reader only (AM1).
   */
  bookedByStaffId: string | null;
  /** M5.40: an owner or manager booked it over its date's cap (item 60). */
  overCapacity: boolean;
  /** M5.40 (AM6): the owner or manager who booked it over the cap; only with `overCapacity`. */
  overCapacityByStaffId: string | null;
  /**
   * Item 110 Slice 2: a group-class row's attendance mark, or NULL when not taken (a CHECK keeps
   * it NULL on every other category). Read by `wireManyBookings` for the staff reader only.
   */
  classAttendance: ClassAttendanceMark | null;
}

/**
 * Full row with `ownerId` — a field the route layer needs for cross-owner
 * defense, but the public wire shape doesn't carry. Day-13 cancel txn reads
 * this projection. (`cancelDeadlineAt` graduated to the base `BookingRow`
 * Δ 2026-07-08 for the overlap-cancel forfeit warning; since P21, wire 6.0.0-lg5.2,
 * no cancel forfeits and nothing stamps it, so it is only a pre-P21 row's instant.)
 */
export interface BookingFullRow extends BookingRow {
  ownerId: string;
  leadDogId: string;
  expiredAt: string | null;
}

/**
 * The `GET /staff/bookings` server-side filters (`GetStaffBookingsQuery`,
 * wire 1.13.0). Every key optional; all-omitted reproduces the pre-1.13.0
 * unfiltered queue exactly. The date fields are named `*ChicagoDate` rather
 * than `from`/`to` so a caller cannot pass a UTC ISO instant by accident —
 * they are `YYYY-MM-DD` America/Chicago calendar days, INCLUSIVE both ends.
 */
export interface StaffBookingFilters {
  fromChicagoDate?: string;
  toChicagoDate?: string;
  category?: ServiceCategory;
  location?: LocationKey;
}

/** A `booking_dogs` join row — lead + additional per booking. */
export interface BookingDogJoinRow {
  bookingId: string;
  dogId: string;
  isLead: boolean;
}

/** A share, live or cancelled alone: `expiredAt` is the one-dog cancel's stamp. */
export interface BookingShareRow extends BookingDogJoinRow {
  expiredAt: string | null;
  /** Her after-school opt-in on this session (M5.04, DAY-U43). */
  afterSchool: boolean;
}

/**
 * Column projection every read shares. Centralized so adding a new column
 * (Day-6+) only touches one constant. Kept private to the repo — the route
 * layer never selects directly off `bookings.*`.
 */
const BOOKING_PROJECTION = {
  id: bookings.id,
  category: bookings.category,
  status: bookings.status,
  scheduledAt: bookings.scheduledAt,
  durationMinutes: bookings.durationMinutes,
  notes: bookings.notes,
  sessionReportId: bookings.sessionReportId,
  location: bookings.location,
  lessonSetting: bookings.lessonSetting,
  // 9.3.0-pre.2 (her #45): a lesson's place, copied from its request at the staff approve.
  // Read by `wireManyBookings` alone, through the staff read rule; no cancel writes it.
  lessonAddressLine1: bookings.lessonAddressLine1,
  lessonAddressLine2: bookings.lessonAddressLine2,
  lessonAddressCity: bookings.lessonAddressCity,
  lessonAddressState: bookings.lessonAddressState,
  lessonAddressZip: bookings.lessonAddressZip,
  cancelledAt: bookings.cancelledAt,
  cancelForfeited: bookings.cancelForfeited,
  cancelDeadlineAt: bookings.cancelDeadlineAt,
  cancelledBy: bookings.cancelledBy,
  cancelReason: bookings.cancelReason,
  movedToBookingId: bookings.movedToBookingId,
  dropoffAt: bookings.dropoffAt,
  pickupAt: bookings.pickupAt,
  trainerStaffId: bookings.trainerStaffId,
  cohortId: bookings.cohortId,
  orderId: bookings.orderId,
  quotedPriceCents: bookings.quotedPriceCents,
  // M5.40 (items 85 and 60; AM1, AM6): on every read, `lockById` and the create's RETURNING, so
  // a rebook reads the old session's stamps under its lock. Only the staff reader emits them.
  bookedByStaffId: bookings.bookedByStaffId,
  overCapacity: bookings.overCapacity,
  overCapacityByStaffId: bookings.overCapacityByStaffId,
  // Item 110 Slice 2: the staff reader's attendance stamp; the family's read never emits it.
  classAttendance: bookings.classAttendance,
} as const;

const BOOKING_FULL_PROJECTION = {
  ...BOOKING_PROJECTION,
  ownerId: bookings.ownerId,
  leadDogId: bookings.leadDogId,
  expiredAt: bookings.expiredAt,
} as const;

/**
 * The portal screens each booking category shows on (designs/o-portal-badges.md §3.3). One look at
 * any of them covers it, so a Board & Train is off Lodging and Lessons at once. A category not
 * here (a class, an evaluation) has no badge (§8).
 */
const SHOWN_ON = [
  { category: 'day-school', screens: ['bookings'] },
  { category: 'day-care', screens: ['bookings'] },
  { category: 'boarding', screens: ['lodging'] },
  { category: 'private-lesson', screens: ['lessons'] },
  { category: 'board-and-train', screens: ['lodging', 'lessons'] },
] as const satisfies readonly {
  category: ServiceCategory;
  screens: readonly StaffSeenScreen[];
}[];

/** One per order; a row with no order (a lesson, a stay) is its own (§3.1). */
const ORDER_KEY = sql<string>`COALESCE(${bookings.orderId}, ${bookings.id})`;

function shownOn(screen: StaffSeenScreen): SQL {
  const shown = SHOWN_ON.filter(({ screens }) =>
    (screens as readonly StaffSeenScreen[]).includes(screen),
  );
  return inArray(
    bookings.category,
    shown.map(({ category }) => category),
  );
}

/** At any of these campuses; a row with no campus is at every one. */
function atCampuses(locations: readonly LocationKey[]): SQL | undefined {
  return or(inArray(bookings.location, [...locations]), isNull(bookings.location));
}

/**
 * New to this staffer (§3.3): live, not cancelled, app-made, not made by them, and created after
 * the latest of the marks that cover it, which are its screens' at its campus, or at both campuses
 * when it has none.
 */
function newForStaff(args: { staffId: string; seen: SeenThresholds }): SQL | undefined {
  const marks = (screens: readonly StaffSeenScreen[], locations: readonly LocationKey[]): SQL =>
    sql.join(
      screens.flatMap((s) => locations.map((l) => sql`${args.seen[s][l]}::timestamptz`)),
      sql`, `,
    );
  const unseen = SHOWN_ON.flatMap(({ category, screens }) => [
    ...LOCATIONS.map((location) =>
      and(
        eq(bookings.category, category),
        eq(bookings.location, location),
        sql`${bookings.createdAt} > GREATEST(${marks(screens, [location])})`,
      ),
    ),
    and(
      eq(bookings.category, category),
      isNull(bookings.location),
      sql`${bookings.createdAt} > GREATEST(${marks(screens, LOCATIONS)})`,
    ),
  ]);
  return and(
    live(bookings),
    ne(bookings.status, 'cancelled'),
    eq(bookings.source, 'app'),
    sql`${bookings.madeByStaffId} IS DISTINCT FROM ${args.staffId}`,
    // Implied by the arms below: the one range `bookings_created_at_idx` serves.
    sql`${bookings.createdAt} > LEAST(${marks(STAFF_SEEN_SCREENS, LOCATIONS)})`,
    or(...unseen),
  );
}

/**
 * The residential half of the booking conflict read, written once: a live, uncancelled
 * boarding or Board & Train stay of `dogId` (on its `booking_dogs` roster, lead or
 * additional) whose whole-day window can reach the Chicago dates [`minDate`, `maxDate`]:
 * its `scheduled_at` Chicago date on or before `maxDate`, and its `pickup_at` NULL (no
 * pick-up yet) or on or after `minDate`. Inclusive on both ends: a stay covers its drop-off
 * day through its pick-up day (`lib/bookingConflicts.ts`). Read by the day-program guard
 * (`findConflictCandidatesForDog`) and by the Board & Train guard (`findStaysOverlapping`,
 * design request-services-v1 § 14 A1.1).
 */
function residentialStayWhere(dogId: string, minDate: string, maxDate: string) {
  return and(
    eq(bookingDogs.dogId, dogId),
    live(bookingDogs),
    inArray(bookings.category, ['boarding', 'board-and-train']),
    ne(bookings.status, 'cancelled'),
    live(bookings),
    sql`(${bookings.scheduledAt} AT TIME ZONE 'America/Chicago')::date <= ${maxDate}`,
    sql`(${bookings.pickupAt} IS NULL OR (${bookings.pickupAt} AT TIME ZONE 'America/Chicago')::date >= ${minDate})`,
  );
}

export const bookingsRepository = {
  /**
   * Every live, non-cancelled booking for one owner. The base query for
   * the bookings list endpoints. Runtime bucketing (`isInView`) and
   * sort happen in the route over this result.
   */
  async findLiveActiveByOwner(ownerId: string): Promise<BookingRow[]> {
    return db
      .select(BOOKING_PROJECTION)
      .from(bookings)
      .where(and(eq(bookings.ownerId, ownerId), ne(bookings.status, 'cancelled'), live(bookings)));
  },

  /**
   * Every live, non-cancelled booking across ALL owners — the Day-19
   * staff-portal queue read (`GET /staff/bookings`). Cross-owner by
   * design (`requireStaff` gates the route); the owner-scoped sibling is
   * `findLiveActiveByOwner`. The route sorts by scheduled_at.
   *
   * Δ wire 1.13.0 (`GetStaffBookingsQuery`, built in 2.3b): the four optional
   * filters. They only ever NARROW — the base predicate pair
   * (`status <> 'cancelled'` AND live) is unconditional, so no filter can
   * surface a cancelled or soft-expired row. `findLiveActive()` with no
   * argument is byte-for-byte the pre-1.13.0 query.
   */
  async findLiveActive(filters: StaffBookingFilters = {}): Promise<BookingRow[]> {
    const conditions = [ne(bookings.status, 'cancelled'), live(bookings)];
    // `from`/`to` are America/Chicago CALENDAR DAYS, inclusive on both ends,
    // compared against the Chicago day `scheduled_at` falls on — never the UTC
    // day, which would file a 7pm booking under tomorrow. Same
    // `(col AT TIME ZONE 'America/Chicago')::date` expression the conflict
    // scan and `dayCapacityRepository.assertCapacityWithinLock` use
    // (`dayCapacityRepository.ts:296`). NOTE: the sibling read-side count,
    // `findBookedCountsInRange`, expresses the SAME Chicago-day window as a
    // half-open `scheduled_at` range instead — equivalent rows, but sargable
    // (2.6 adversary, fix round 2). This filter is a candidate for the same
    // treatment; it is not done here because that is a `GET /staff/bookings`
    // change and this round is scoped to availability.
    if (filters.fromChicagoDate !== undefined) {
      conditions.push(
        sql`(${bookings.scheduledAt} AT TIME ZONE 'America/Chicago')::date >= ${filters.fromChicagoDate}::date`,
      );
    }
    if (filters.toChicagoDate !== undefined) {
      conditions.push(
        sql`(${bookings.scheduledAt} AT TIME ZONE 'America/Chicago')::date <= ${filters.toChicagoDate}::date`,
      );
    }
    if (filters.category !== undefined) conditions.push(eq(bookings.category, filters.category));
    // Exact match on a nullable column: a booking with no location (private
    // lessons at home) is correctly excluded by a location filter.
    if (filters.location !== undefined) conditions.push(eq(bookings.location, filters.location));
    return db
      .select(BOOKING_PROJECTION)
      .from(bookings)
      .where(and(...conditions));
  },

  /**
   * The profile's *Bookings* (6.0.0-lg5.2; CXL-U04, D8, s17): one family's live day-school
   * and day-care sessions on Chicago calendar day `fromChicagoDate` or later, not
   * cancelled (a `payment-pending` row included: its cancel cancels its order), soonest
   * first. The same Chicago-day expression as {@link findLiveActive}'s `from`.
   */
  async findOwnerDaySessionsFrom(ownerId: string, fromChicagoDate: string): Promise<BookingRow[]> {
    return db
      .select(BOOKING_PROJECTION)
      .from(bookings)
      .where(
        and(
          eq(bookings.ownerId, ownerId),
          inArray(bookings.category, ['day-school', 'day-care']),
          ne(bookings.status, 'cancelled'),
          live(bookings),
          sql`(${bookings.scheduledAt} AT TIME ZONE 'America/Chicago')::date >= ${fromChicagoDate}::date`,
        ),
      )
      .orderBy(asc(bookings.scheduledAt), asc(bookings.id));
  },

  /**
   * Single booking by id, owner-scoped. INCLUDES cancelled rows — the
   * `/bookings/:id` endpoint surfaces cancellations for the detail
   * view; list endpoints exclude them via `findLiveActiveByOwner`.
   */
  async findByIdForOwner(id: string, ownerId: string): Promise<BookingRow | undefined> {
    const rows = await db
      .select(BOOKING_PROJECTION)
      .from(bookings)
      .where(and(eq(bookings.id, id), eq(bookings.ownerId, ownerId), live(bookings)))
      .limit(1);
    return rows[0];
  },

  /**
   * Bookings where the given dog is on the `booking_dogs` roster as
   * EITHER lead OR additional. Owner-scoped (defense in depth — the
   * booking flow refuses to add a dog the booker doesn't own, but the
   * filter guards against a future drift). Non-cancelled. Live.
   */
  async findLiveActiveForDog(dogId: string, ownerId: string): Promise<BookingRow[]> {
    const idRows = await db
      .select({ bookingId: bookingDogs.bookingId })
      .from(bookingDogs)
      .where(and(eq(bookingDogs.dogId, dogId), live(bookingDogs)));
    const bookingIds = idRows.map((r) => r.bookingId);
    if (bookingIds.length === 0) return [];
    return db
      .select(BOOKING_PROJECTION)
      .from(bookings)
      .where(
        and(
          inArray(bookings.id, bookingIds),
          eq(bookings.ownerId, ownerId),
          ne(bookings.status, 'cancelled'),
          live(bookings),
        ),
      );
  },

  /**
   * Count the dog's PAST (completed, non-cancelled) sessions in a category —
   * dog on the `booking_dogs` roster (lead or additional). Cross-owner (staff
   * context, no owner filter). Drives the report author's auto visit number:
   * the report being written is visit `count + 1`.
   */
  async countPastSessionsForDog(dogId: string, category: ServiceCategory): Promise<number> {
    const [row] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(bookings)
      .innerJoin(bookingDogs, eq(bookingDogs.bookingId, bookings.id))
      .where(
        and(
          eq(bookingDogs.dogId, dogId),
          live(bookingDogs),
          eq(bookings.category, category),
          eq(bookings.status, 'past'),
          live(bookings),
        ),
      );
    return row?.count ?? 0;
  },

  /**
   * Candidate live (non-cancelled) bookings a new day program on `chicagoDates`
   * could conflict with, matched on the `booking_dogs` roster (lead OR
   * additional). Feeds the `POST /bookings` time-overlap guard
   * (`lib/bookingConflicts.dayProgramConflictsWith`), which applies the exact
   * FE rules to each candidate. Two shapes:
   *   • sessional — day-school / day-care / private-lesson / evaluation whose
   *     Chicago day is one of `chicagoDates` (a day program only occupies its
   *     own day, so only same-day sessions can overlap). Group classes are
   *     excluded — they never conflict.
   *   • residential — boarding / board-and-train stays whose [drop-off, pick-up]
   *     day range can cover a target day. Kept when the stay hasn't ended before
   *     the earliest target (unbounded stays — no pick-up yet — always kept);
   *     the JS coverage check narrows to exact days.
   *
   * Run inside the booking txn under `withDogLocks`, keyed on the dog alone, so
   * a concurrent create for this dog, in any mode at either campus, can't slip
   * an overlap past the check. The capacity lock alone would not: it is per
   * (location, date), and a dog is in one place on a day at either campus.
   */
  async findConflictCandidatesForDog(
    tx: Tx,
    dogId: string,
    chicagoDates: string[],
  ): Promise<
    {
      category: ServiceCategory;
      scheduledAt: string;
      durationMinutes: number | null;
      pickupAt: string | null;
    }[]
  > {
    if (chicagoDates.length === 0) return [];
    const minDate = chicagoDates[0]!;
    const maxDate = chicagoDates[chicagoDates.length - 1]!;
    const projection = {
      category: bookings.category,
      scheduledAt: bookings.scheduledAt,
      durationMinutes: bookings.durationMinutes,
      pickupAt: bookings.pickupAt,
    } as const;

    const sessional = await tx
      .select(projection)
      .from(bookings)
      .innerJoin(bookingDogs, eq(bookingDogs.bookingId, bookings.id))
      .where(
        and(
          eq(bookingDogs.dogId, dogId),
          live(bookingDogs),
          inArray(bookings.category, ['day-school', 'day-care', 'private-lesson', 'evaluation']),
          ne(bookings.status, 'cancelled'),
          live(bookings),
          inArray(
            sql`(${bookings.scheduledAt} AT TIME ZONE 'America/Chicago')::date`,
            chicagoDates,
          ),
        ),
      );

    const residential = await tx
      .select(projection)
      .from(bookings)
      .innerJoin(bookingDogs, eq(bookingDogs.bookingId, bookings.id))
      .where(residentialStayWhere(dogId, minDate, maxDate));

    return [...sessional, ...residential];
  },

  /**
   * The stays a Board & Train from Chicago date `fromDate` (its drop-off) to `toDate` (its
   * hand-back) would be booked over, for one dog (design request-services-v1 § 14 A1.1):
   * the residential predicate above and nothing else, so a lesson or a day at school on
   * those dates never refuses a stay. Earliest first (`scheduled_at`, ties by id). Run
   * under `withDogLocks` (the approve and the yes take the dog's lock before it).
   */
  async findStaysOverlapping(
    tx: Tx,
    dogId: string,
    fromDate: string,
    toDate: string,
  ): Promise<{ id: string; scheduledAt: string; pickupAt: string | null }[]> {
    return tx
      .select({ id: bookings.id, scheduledAt: bookings.scheduledAt, pickupAt: bookings.pickupAt })
      .from(bookings)
      .innerJoin(bookingDogs, eq(bookingDogs.bookingId, bookings.id))
      .where(residentialStayWhere(dogId, fromDate, toDate))
      .orderBy(asc(bookings.scheduledAt), asc(bookings.id));
  },

  /**
   * The earliest live private lesson this trainer teaches that overlaps `[start, end)`, of any
   * family (9.3.0-pre.3; her #55). A lesson with no length reads as an hour. Half-open: one ending
   * at 10:00 does not block 10:00. `excludeBookingId` leaves one lesson out (a moved lesson does
   * not clash with itself; #103 Slice 2). Read under `lockTrainer`.
   */
  async findTrainerLessonOverlap(
    tx: Tx,
    args: { trainerStaffId: string; start: Date; end: Date; excludeBookingId?: string },
  ): Promise<{ id: string; scheduledAt: string; durationMinutes: number | null } | undefined> {
    const endsAt = sql`${bookings.scheduledAt} + make_interval(mins => coalesce(${bookings.durationMinutes}, 60))`;
    const [row] = await tx
      .select({
        id: bookings.id,
        scheduledAt: bookings.scheduledAt,
        durationMinutes: bookings.durationMinutes,
      })
      .from(bookings)
      .where(
        and(
          eq(bookings.trainerStaffId, args.trainerStaffId),
          eq(bookings.category, 'private-lesson'),
          ne(bookings.status, 'cancelled'),
          live(bookings),
          sql`${bookings.scheduledAt} < ${args.end.toISOString()}::timestamptz`,
          sql`${endsAt} > ${args.start.toISOString()}::timestamptz`,
          args.excludeBookingId === undefined ? undefined : ne(bookings.id, args.excludeBookingId),
        ),
      )
      .orderBy(asc(bookings.scheduledAt), asc(bookings.id))
      .limit(1);
    return row;
  },

  /**
   * The earliest live private lesson any of these dogs is on, lead or additional (through live
   * `booking_dogs`), with any trainer, that overlaps `[start, end)` (item 85 part 2;
   * designs/o-staff-book-2.md §2.3 step 4): {@link findTrainerLessonOverlap}'s predicate on the
   * dogs' roster instead of the trainer. A lesson with no length reads as an hour; half-open.
   * Earliest by `scheduled_at`, then `id`, then the caller's dog order; `dogId` is the dog that
   * clashes. Read under the dogs' locks (`lockRequestDogs`).
   */
  async findDogLessonOverlap(
    tx: Tx,
    args: { dogIds: readonly string[]; start: Date; end: Date },
  ): Promise<
    | {
        id: string;
        scheduledAt: string;
        durationMinutes: number | null;
        trainerStaffId: string | null;
        dogId: string;
      }
    | undefined
  > {
    if (args.dogIds.length === 0) return undefined;
    const dogIds = [...args.dogIds];
    const endsAt = sql`${bookings.scheduledAt} + make_interval(mins => coalesce(${bookings.durationMinutes}, 60))`;
    const [row] = await tx
      .select({
        id: bookings.id,
        scheduledAt: bookings.scheduledAt,
        durationMinutes: bookings.durationMinutes,
        trainerStaffId: bookings.trainerStaffId,
        dogId: bookingDogs.dogId,
      })
      .from(bookings)
      .innerJoin(bookingDogs, eq(bookingDogs.bookingId, bookings.id))
      .where(
        and(
          inArray(bookingDogs.dogId, dogIds),
          live(bookingDogs),
          eq(bookings.category, 'private-lesson'),
          ne(bookings.status, 'cancelled'),
          live(bookings),
          sql`${bookings.scheduledAt} < ${args.end.toISOString()}::timestamptz`,
          sql`${endsAt} > ${args.start.toISOString()}::timestamptz`,
        ),
      )
      .orderBy(
        asc(bookings.scheduledAt),
        asc(bookings.id),
        sql`array_position(${sql.param(dogIds)}::uuid[], ${bookingDogs.dogId})`,
      )
      .limit(1);
    return row;
  },

  /**
   * Of the class rows given, the id of each (cohort, lead dog)'s earliest-scheduled live row
   * (item 85 part 2; designs/o-staff-book-2.md §2.5): the row a class's charge is filed under
   * (`lib/enrollmentIdentity.ts`), which the staff meeting cancel never takes. Live and not
   * cancelled; ties by id (weekly rows never tie). Taken by the class rows' ids, whose pairs it
   * reads itself, because a page's rows carry no lead dog. One read for the page; the staff
   * reader of `wireManyBookings` asks it only when the page holds a class row.
   */
  async findFirstLiveClassRowIds(
    runner: Tx | typeof db,
    classBookingIds: readonly string[],
  ): Promise<Set<string>> {
    if (classBookingIds.length === 0) return new Set();
    const { rows } = await runner.execute(sql`
      SELECT DISTINCT ON (b.cohort_id, b.lead_dog_id) b.id::text AS id
        FROM bookings b
       WHERE (b.cohort_id, b.lead_dog_id) IN (
               SELECT p.cohort_id, p.lead_dog_id
                 FROM bookings p
                WHERE p.id = ANY(${sql.param([...classBookingIds])}::uuid[])
                  AND p.cohort_id IS NOT NULL)
         AND b.status <> 'cancelled'
         AND b.expired_at IS NULL
       ORDER BY b.cohort_id, b.lead_dog_id, b.scheduled_at, b.id`);
    return new Set((rows as { id: string }[]).map((r) => r.id));
  },

  /**
   * Day-19d duplicate guard (cohort enrollment). Of the given dogs, which
   * already have a live (non-cancelled) booking in this cohort. Run inside the
   * enrollment txn under the cohort lock so a concurrent enroll can't slip a
   * duplicate past the check.
   */
  async findEnrolledDogsInCohort(tx: Tx, cohortId: string, dogIds: string[]): Promise<string[]> {
    if (dogIds.length === 0) return [];
    const rows = await tx
      .selectDistinct({ leadDogId: bookings.leadDogId })
      .from(bookings)
      .where(
        and(
          eq(bookings.cohortId, cohortId),
          inArray(bookings.leadDogId, dogIds),
          ne(bookings.status, 'cancelled'),
          live(bookings),
        ),
      );
    return rows.map((r) => r.leadDogId);
  },

  /**
   * The live (non-cancelled) booking ids for one dog in one cohort, oldest
   * session first (Δ 2026-06-09 group-class withdraw). An enrollment is
   * `weeks` weekly rows for the (cohort, dog); the withdraw verb cancels all of
   * them. The earliest `scheduled_at` doubles as the cohort's first-session
   * instant for the "class hasn't started" guard. Empty = not enrolled.
   *
   * **This set IS the enrollment's identity** (ADDENDUM 3 §A3.17): its ids are
   * the anchors a group-class charge may be stamped with, and `min(created_at)`
   * over it is the enrollment's BIRTH — the only input the legacy (NULL-anchor)
   * membership rule has. `lib/enrollmentIdentity.ts` is what turns these rows
   * into the identity every money read takes.
   *
   * **The birth is projected in MICROSECONDS (§A3.18 D3), not as a timestamp
   * string.** `Date` truncates Postgres's microseconds to milliseconds, and
   * that truncation made JS and SQL disagree about whether a sub-millisecond
   * legacy charge predated its enrollment — which released a live hold for an
   * enrolled dog. `::text` because node-postgres hands `int8` back as a string
   * rather than risking a lossy parse; `enrollmentIdentity` normalizes it once.
   */
  async findLiveBookingsForCohortDog(
    tx: Tx,
    cohortId: string,
    dogId: string,
  ): Promise<{ id: string; scheduledAt: string; createdAtUs: string }[]> {
    return tx
      .select({
        id: bookings.id,
        scheduledAt: bookings.scheduledAt,
        createdAtUs: sql<string>`((EXTRACT(EPOCH FROM ${bookings.createdAt})::numeric * 1000000)::bigint)::text`,
      })
      .from(bookings)
      .where(
        and(
          eq(bookings.cohortId, cohortId),
          eq(bookings.leadDogId, dogId),
          ne(bookings.status, 'cancelled'),
          live(bookings),
        ),
      )
      .orderBy(asc(bookings.scheduledAt));
  },

  /**
   * **The same-transaction identity witness** (ADDENDUM 3 §A3.19 F2): the
   * earliest-scheduled booking of this (cohort, dog) whose `created_at` EQUALS
   * the invoice's `issued_at`, over rows of ANY status.
   *
   * A group-class invoice and its enrollment's `weeks` booking rows are written
   * by ONE transaction, and Postgres `now()` is transaction-start-stable — so
   * `bookings.created_at = invoices.issued_at` is not a heuristic, it is proof
   * that these rows were minted together. (`issued_at` IS the invoice's
   * transaction stamp; `invoices` has no `created_at` column.)
   *
   * It exists for invoices carrying a NULL anchor, which §A3.18 believed could
   * no longer arise and which two doors kept producing: rows minted BEFORE the
   * anchor stamp existed (draining on `due_at` horizons measured in weeks), and
   * rows silently orphaned by `invoices.booking_id`'s `ON DELETE SET NULL` when
   * an ops script hard-deletes an anchor. One mechanism covers both: a legacy
   * invoice resolves its own — possibly CANCELLED — rows exactly, and an
   * orphaned one resolves the surviving siblings of the same enroll tx.
   *
   * ANY status, deliberately: the whole point is to name a DEAD enrollment's
   * first session, so that a late settle files its money where it belongs
   * instead of being claimed by whatever enrollment is live now.
   *
   * The comparison is done in SQL against the invoice row itself, so no
   * timestamp ever round-trips through a JS `Date` — the §A3.18 D3 rule.
   */
  async findAnchorByInvoiceIssuedAt(
    tx: Tx,
    args: { invoiceId: string; cohortId: string; dogId: string },
  ): Promise<string | undefined> {
    const [row] = await tx
      .select({ id: bookings.id })
      .from(bookings)
      .where(
        and(
          eq(bookings.cohortId, args.cohortId),
          eq(bookings.leadDogId, args.dogId),
          sql`${bookings.createdAt} = (SELECT i.issued_at FROM invoices i WHERE i.id = ${args.invoiceId})`,
        ),
      )
      .orderBy(asc(bookings.scheduledAt))
      .limit(1);
    return row?.id;
  },

  /**
   * Every share of a batch of bookings, the ones cancelled alone included (their
   * `expiredAt` set): what `BookingWire.dog_shares` lists and what
   * `lib/bookingWire.groupBookingDogs` groups (P20 D3). Through the caller's transaction
   * when it wrote them.
   */
  async findSharesByBookingIds(
    runner: Tx | typeof db,
    bookingIds: string[],
  ): Promise<BookingShareRow[]> {
    if (bookingIds.length === 0) return [];
    return runner
      .select({
        bookingId: bookingDogs.bookingId,
        dogId: bookingDogs.dogId,
        isLead: bookingDogs.isLead,
        expiredAt: bookingDogs.expiredAt,
        afterSchool: bookingDogs.afterSchool,
      })
      .from(bookingDogs)
      .where(inArray(bookingDogs.bookingId, bookingIds));
  },

  /** One share, live or cancelled alone, in the transaction. `undefined`: never on it. */
  async findShareInTx(
    tx: Tx,
    bookingId: string,
    dogId: string,
  ): Promise<BookingShareRow | undefined> {
    const [row] = await tx
      .select({
        bookingId: bookingDogs.bookingId,
        dogId: bookingDogs.dogId,
        isLead: bookingDogs.isLead,
        expiredAt: bookingDogs.expiredAt,
        afterSchool: bookingDogs.afterSchool,
      })
      .from(bookingDogs)
      .where(and(eq(bookingDogs.bookingId, bookingId), eq(bookingDogs.dogId, dogId)));
    return row;
  },

  /**
   * The one-dog cancel's soft unlink (s11; the existing `expired_at`, which the seat count
   * and the overlap guard already read as `live`): her share leaves the session, so her
   * seat is free. Under the booking row lock.
   */
  async stampShareCancelled(
    tx: Tx,
    args: { bookingId: string; dogId: string; now: Date },
  ): Promise<void> {
    await tx
      .update(bookingDogs)
      .set({ expiredAt: args.now.toISOString() })
      .where(and(eq(bookingDogs.bookingId, args.bookingId), eq(bookingDogs.dogId, args.dogId)));
  },

  /**
   * The owner's after-school removal (6.2.0, P48): her share's opt-in off, so her place in
   * that date's after-school session is free; her share and her seat stay. Under the
   * booking row lock. No route turns it back on.
   */
  async clearAfterSchool(tx: Tx, args: { bookingId: string; dogId: string }): Promise<void> {
    await tx
      .update(bookingDogs)
      .set({ afterSchool: false })
      .where(and(eq(bookingDogs.bookingId, args.bookingId), eq(bookingDogs.dogId, args.dogId)));
  },

  /**
   * The session goes with its last live dog (s11): cancelled, nothing forfeited (a one-dog
   * cancel always returns the credit, D21), by whoever cancelled her. No reason: a share's
   * reason is not stored (`PostStaffBookingsDogsCancelRequest`).
   */
  async markCancelledWithLastDog(
    tx: Tx,
    args: { id: string; cancelledBy: 'owner' | 'staff'; now: Date },
  ): Promise<void> {
    await tx
      .update(bookings)
      .set({
        status: 'cancelled',
        cancelledAt: args.now.toISOString(),
        cancelForfeited: false,
        cancelledBy: args.cancelledBy,
        cancelReason: null,
      })
      .where(eq(bookings.id, args.id));
  },

  /**
   * The board's rows (DAY-U29): every live day-school and day-care session at one campus
   * on one Chicago date that is not cancelled, `upcoming` or a top-up's
   * `payment-pending` (P20 D18). Its live shares are the board's rows.
   */
  async findBoardSessions(location: LocationKey, chicagoDate: string): Promise<BookingFullRow[]> {
    return db
      .select(BOOKING_FULL_PROJECTION)
      .from(bookings)
      .where(
        and(
          eq(bookings.location, location),
          inArray(bookings.category, ['day-school', 'day-care']),
          inArray(bookings.status, ['upcoming', 'payment-pending']),
          live(bookings),
          sql`(${bookings.scheduledAt} AT TIME ZONE 'America/Chicago')::date = ${chicagoDate}::date`,
        ),
      );
  },

  /**
   * Resolve booking_dogs rows for a batch of booking ids — lead +
   * additional per booking, LIVE shares only: the dogs still coming, what a notice's
   * dog chips and a reminder name. The wire reads every share
   * ({@link findSharesByBookingIds}).
   */
  async findDogsByBookingIds(bookingIds: string[]): Promise<BookingDogJoinRow[]> {
    if (bookingIds.length === 0) return [];
    return db
      .select({
        bookingId: bookingDogs.bookingId,
        dogId: bookingDogs.dogId,
        isLead: bookingDogs.isLead,
      })
      .from(bookingDogs)
      .where(and(inArray(bookingDogs.bookingId, bookingIds), live(bookingDogs)));
  },

  // -------------------------------------------------------------------
  // Day 10 — write path. Tx-only methods compose inside `withMutation`'s
  // body. The route's request hash + idempotency check happen one level
  // up (`db/mutation.ts`); this layer trusts its inputs (the route is
  // the validation boundary) and returns the inserted rows for the wire
  // assembly step.
  // -------------------------------------------------------------------

  /**
   * INSERT one bookings row + the `booking_dogs` rows for lead +
   * additionals. Single repo call so the route doesn't have to interleave
   * two writes (the failure modes — partial insert, FK violation between
   * the two — are contained here, not exposed to the route).
   *
   * Returns the full `BookingRow` projection — the same shape every read
   * endpoint uses (`BOOKING_PROJECTION`). The route consumes this
   * directly via `toBookingWire` and skips a second round-trip through
   * `findByIdInTx`. This is the same projection because the wire-shape
   * helper is structurally typed on it; the create operation's
   * return-value IS its read-by-id projection, no drift between the two.
   *
   * Lead-dog invariant: exactly one `is_lead=true` row, matching
   * `bookings.lead_dog_id`. Schema enforces this implicitly via the
   * BEFORE-INSERT triggers reading `NEW.lead_dog_id` (the gate triggers
   * check the lead dog's vaccines/owner's signatures/payment-methods).
   *
   * Day 11 additions:
   *  - `cohortId` — required when `category === 'group-class'` (schema
   *    CHECK `(category = 'group-class') = (cohort_id IS NOT NULL)`),
   *    must be undefined / null for all other categories.
   *  - `sessionReportId` — the shared per-(cohort, dog) report a future
   *    Day-19 staff "author report" verb will link back. NULL at
   *    enrollment time (no report exists yet).
   *
   * One primitive serves both paths because the only INSERT difference
   * is the cohort/session_report columns — extracting a sibling
   * `createForCohort` would duplicate the gate-trigger surface and the
   * booking_dogs interleave for no real benefit.
   */
  async create(
    tx: Tx,
    values: {
      ownerId: string;
      leadDogId: string;
      category: ServiceCategory;
      scheduledAt: Date;
      /** NULL only for a Board & Train whose family has no home campus (wire 9.0.0, A2). */
      location: LocationKey | null;
      notes: string | null;
      additionalDogIds: readonly string[];
      /** A lesson's or a Board & Train's trainer, length and quote (wire 9.0.0, A3, A8). */
      trainerStaffId?: string | null;
      durationMinutes?: number | null;
      quotedPriceCents?: number | null;
      /** A stay's window: boarding and board-and-train only (the schema CHECK). */
      dropoffAt?: Date | null;
      pickupAt?: Date | null;
      cohortId?: string | null;
      sessionReportId?: string | null;
      // Δ 2026-07-14: private-lesson only — copied from the request at approve.
      lessonSetting?: 'home' | 'public' | null;
      /** 9.3.0-pre.2 (her #45): a lesson's place, copied from the request at approve. */
      lessonAddress?: LessonAddressColumns;
      // M3.02: only `createDayProgramBookings` passes it. A walk-in opens no order.
      orderId?: string | null;
      // A top-up's rows wait for Stripe. Every other row is born `upcoming`.
      status?: 'payment-pending';
      /** The dogs of this row opted in to its after-school session (M5.04; only
       *  `createDayProgramBookings` passes it, for a day-school row). */
      afterSchoolDogIds?: readonly string[];
      /** M5.40 (items 85 and 60): only the staff path of `createDayProgramOrder` passes these;
       *  absent, the columns default (NULL, false, NULL). */
      bookedByStaffId?: string | null;
      overCapacity?: boolean;
      overCapacityByStaffId?: string | null;
      /** M5.95 (her #132): the staffer whose act this INSERT is, on every staff road; absent on a
       *  family's act (NULL). A staff change passes the changer, never the first booker. */
      madeByStaffId?: string | null;
    },
  ): Promise<BookingRow> {
    const [bookingRow] = await tx
      .insert(bookings)
      .values({
        ownerId: values.ownerId,
        leadDogId: values.leadDogId,
        category: values.category,
        scheduledAt: values.scheduledAt.toISOString(),
        location: values.location,
        notes: values.notes,
        // No cancel_deadline_at: no cancel has a window (6.0.0-lg5.2, P21; M5.08 dropped
        // cancel_window_settings, and §3.8 stores every cxl.* key only). It stays NULL.
        cohortId: values.cohortId ?? null,
        sessionReportId: values.sessionReportId ?? null,
        lessonSetting: values.lessonSetting ?? null,
        ...values.lessonAddress,
        orderId: values.orderId ?? null,
        trainerStaffId: values.trainerStaffId ?? null,
        durationMinutes: values.durationMinutes ?? null,
        quotedPriceCents: values.quotedPriceCents ?? null,
        dropoffAt: values.dropoffAt?.toISOString() ?? null,
        pickupAt: values.pickupAt?.toISOString() ?? null,
        ...(values.status !== undefined ? { status: values.status } : {}),
        ...(values.bookedByStaffId != null ? { bookedByStaffId: values.bookedByStaffId } : {}),
        ...(values.overCapacity === true ? { overCapacity: true } : {}),
        ...(values.overCapacityByStaffId != null
          ? { overCapacityByStaffId: values.overCapacityByStaffId }
          : {}),
        madeByStaffId: values.madeByStaffId ?? null,
        // status defaults to 'upcoming' (schema); report_id/confirmed*/cancelled*/source
        // remain at their schema defaults (NULL / 'app' / false). The trainer, length,
        // quote and stay window are set only by the callers that pass them (9.0.0).
      })
      .returning(BOOKING_PROJECTION);
    if (!bookingRow) {
      throw new Error('bookingsRepository.create: bookings INSERT returned no row');
    }
    const afterSchool = new Set(values.afterSchoolDogIds ?? []);
    const dogRows = [
      {
        bookingId: bookingRow.id,
        dogId: values.leadDogId,
        isLead: true,
        afterSchool: afterSchool.has(values.leadDogId),
      },
      ...values.additionalDogIds.map((dogId) => ({
        bookingId: bookingRow.id,
        dogId,
        isLead: false,
        afterSchool: afterSchool.has(dogId),
      })),
    ];
    await tx.insert(bookingDogs).values(dogRows);
    return bookingRow;
  },

  // -------------------------------------------------------------------
  // O-PORTAL-BADGES (her #132; designs/o-portal-badges.md §3): what is new to a staffer. The
  // bell's counts and a look's list are one predicate, {@link newForStaff}.
  // -------------------------------------------------------------------

  /**
   * How many orders are new to the staffer on each portal screen, at each campus and over both.
   * An order is one, however many days it booked; a row with no order (a lesson, a stay) is one.
   * A row with no campus is at both, and `all` counts it, and a two-campus order, once.
   */
  async countNewForStaff(
    runner: Tx | typeof db,
    args: { staffId: string; seen: SeenThresholds },
  ): Promise<Record<LocationKey | 'all', Record<StaffSeenScreen, number>>> {
    const on = (screen: StaffSeenScreen, campus: SQL | undefined): SQL<number> =>
      sql<number>`count(DISTINCT ${ORDER_KEY}) FILTER (WHERE ${and(shownOn(screen), campus)})`.mapWith(
        Number,
      );
    const screens = (campus?: SQL) => ({
      bookings: on('bookings', campus),
      lodging: on('lodging', campus),
      lessons: on('lessons', campus),
    });
    const [counts] = await runner
      .select({
        fayetteville: screens(atCampuses(['fayetteville'])),
        bentonville: screens(atCampuses(['bentonville'])),
        all: screens(),
      })
      .from(bookings)
      .where(newForStaff(args));
    if (counts === undefined) throw new Error('countNewForStaff: the aggregate returned no row');
    return counts;
  },

  /**
   * What a look at `screen` for `locations` stops counting: the rows, there, of the newest `limit`
   * orders, newest booked first (`created_at`, then the order's key, so orders of one instant keep
   * one order), each order's rows by date; and how many `orders` there are in all.
   */
  async listNewForStaff(
    tx: Tx,
    args: {
      staffId: string;
      seen: SeenThresholds;
      screen: StaffSeenScreen;
      locations: readonly LocationKey[];
      limit: number;
    },
  ): Promise<{ rows: BookingRow[]; orders: number }> {
    const fresh = tx.$with('fresh').as(
      tx
        .select({
          id: bookings.id,
          orderKey: ORDER_KEY.as('row_order_key'),
          createdAt: bookings.createdAt,
        })
        .from(bookings)
        .where(and(newForStaff(args), shownOn(args.screen), atCampuses(args.locations))),
    );
    const newest = tx.$with('newest').as(
      tx
        .select({
          orderKey: sql<string>`${fresh.orderKey}`.as('order_key'),
          bookedAt: sql<string>`max(${fresh.createdAt})`.as('booked_at'),
          orders: sql<number>`(count(*) OVER ())::int`.as('orders'),
        })
        .from(fresh)
        .groupBy(fresh.orderKey)
        .orderBy(desc(sql`max(${fresh.createdAt})`), asc(fresh.orderKey))
        .limit(args.limit),
    );
    const listed = await tx
      .with(fresh, newest)
      .select({ booking: BOOKING_PROJECTION, orders: newest.orders })
      .from(newest)
      .innerJoin(fresh, eq(fresh.orderKey, newest.orderKey))
      .innerJoin(bookings, eq(bookings.id, fresh.id))
      .orderBy(
        desc(newest.bookedAt),
        asc(newest.orderKey),
        asc(bookings.scheduledAt),
        asc(bookings.id),
      );
    return { rows: listed.map((row) => row.booking), orders: listed[0]?.orders ?? 0 };
  },

  // -------------------------------------------------------------------
  // Day 13 — cancel path. `lockById` + `findFullByIdInTx` give the
  // cancel route the row-lock + ownership/state checks it needs;
  // `markCancelled` performs the soft-cancel write (no row delete).
  // -------------------------------------------------------------------

  /**
   * Her #43 (designs/alumni-leftover-days.md §2.2, §2.4 step 3): one dog's live shares on live
   * `day-school` rows still `upcoming` or `payment-pending` whose Chicago session date is
   * `fromDate` or later, at either campus, ordered by booking id (the order they lock in), with
   * the row's order. A plain read: the alumni record locks what it returns, then filters.
   */
  async findDaySchoolSharesFrom(
    tx: Tx,
    args: { dogId: string; fromDate: string },
  ): Promise<{ bookingId: string; orderId: string | null }[]> {
    return tx
      .select({ bookingId: bookings.id, orderId: bookings.orderId })
      .from(bookings)
      .innerJoin(bookingDogs, eq(bookingDogs.bookingId, bookings.id))
      .where(
        and(
          eq(bookingDogs.dogId, args.dogId),
          live(bookingDogs),
          eq(bookings.category, 'day-school'),
          inArray(bookings.status, ['upcoming', 'payment-pending']),
          live(bookings),
          sql`(${bookings.scheduledAt} AT TIME ZONE 'America/Chicago')::date >= ${args.fromDate}::date`,
        ),
      )
      .orderBy(asc(bookings.id));
  },

  /**
   * `GET /staff/service-bookings` (wire 9.0.0, A10): every live, uncancelled private
   * lesson and Board & Train of every family at both campuses, past ones included (no age
   * bound), ordered by `scheduled_at`, ties by id. Read only.
   */
  async findServiceBookings(runner: Tx | typeof db = db): Promise<BookingFullRow[]> {
    return runner
      .select(BOOKING_FULL_PROJECTION)
      .from(bookings)
      .where(
        and(
          inArray(bookings.category, ['private-lesson', 'board-and-train']),
          ne(bookings.status, 'cancelled'),
          live(bookings),
        ),
      )
      .orderBy(asc(bookings.scheduledAt), asc(bookings.id));
  },

  /**
   * Row-lock a booking for the duration of the transaction. Concurrent
   * cancel attempts on the same booking serialize here. Returns the
   * locked row (full projection: includes `ownerId`, `cancelDeadlineAt`,
   * `cohortId` — the cancel txn needs all three for owner/state checks
   * and the capacity-release branch).
   *
   * `undefined` if the id doesn't exist. Mirrors
   * `requestsRepository.lockById` — soft-expire is NOT filtered here;
   * the caller decides the semantic for an expired row (the cancel
   * route treats `expiredAt IS NOT NULL` as 404, same as not-found).
   */
  async lockById(tx: Tx, id: string): Promise<BookingFullRow | undefined> {
    const [row] = await tx
      .select(BOOKING_FULL_PROJECTION)
      .from(bookings)
      .where(eq(bookings.id, id))
      .for('update');
    return row;
  },

  /**
   * {@link lockById} with `FOR NO KEY UPDATE` (item 85 part 2; designs/o-staff-book-2.md §2.5
   * step 3): the staff cancel of one class meeting, after its cohort. It does not wait on the
   * `KEY SHARE` an insert naming this row takes (a class charge's or invoice's foreign key,
   * `db/locks.ts`), and it conflicts with itself and with `lockById`.
   */
  /**
   * Item 110 Slice 2: write one class row's attendance mark (`null` clears it) on a row the
   * caller locked (`lockByIdNoKey`). The mark is the only column it moves: no status, no check-in,
   * no `last_seen_on`, no credit and no money (R20; B10).
   */
  async setClassAttendance(tx: Tx, id: string, mark: ClassAttendanceMark | null): Promise<void> {
    await tx.update(bookings).set({ classAttendance: mark }).where(eq(bookings.id, id));
  },

  /**
   * Item 103 Slice 2 (R5.1a.2, R5.1b.3): the row `FOR SHARE`: a move's old lesson read by the
   * send, a suggestion, a decline and the tick, which may not change it. With `skipLocked`, a row
   * another transaction holds answers `'held'`, never `undefined`: the tick reads held as held,
   * never as gone. `undefined` only when no row has the id.
   */
  async lockByIdForShare(
    tx: Tx,
    id: string,
    opts: { skipLocked?: boolean } = {},
  ): Promise<BookingFullRow | 'held' | undefined> {
    const read = tx.select(BOOKING_FULL_PROJECTION).from(bookings).where(eq(bookings.id, id));
    if (opts.skipLocked !== true) {
      const [row] = await read.for('share');
      return row;
    }
    const [row] = await read.for('share', { skipLocked: true });
    if (row !== undefined) return row;
    const [exists] = await tx.select({ id: bookings.id }).from(bookings).where(eq(bookings.id, id));
    return exists === undefined ? undefined : 'held';
  },

  /**
   * Item 103 Slice 2: each move's lesson as `PendingRequestMoveWire` reads it, at the read: its
   * start, length, campus and trainer. One batched read, whatever the row count; removed rows too.
   */
  async findMoveSources(
    ids: readonly string[],
    runner: Tx | typeof db = db,
  ): Promise<
    Map<
      string,
      {
        scheduledAt: string;
        durationMinutes: number | null;
        location: LocationKey | null;
        trainerStaffId: string | null;
      }
    >
  > {
    const result = new Map<
      string,
      { scheduledAt: string; durationMinutes: number | null; location: LocationKey | null; trainerStaffId: string | null }
    >();
    if (ids.length === 0) return result;
    const rows = await runner
      .select({
        id: bookings.id,
        scheduledAt: bookings.scheduledAt,
        durationMinutes: bookings.durationMinutes,
        location: bookings.location,
        trainerStaffId: bookings.trainerStaffId,
      })
      .from(bookings)
      .where(inArray(bookings.id, [...ids]));
    for (const { id, ...rest } of rows) result.set(id, rest);
    return result;
  },

  async lockByIdNoKey(tx: Tx, id: string): Promise<BookingFullRow | undefined> {
    const [row] = await tx
      .select(BOOKING_FULL_PROJECTION)
      .from(bookings)
      .where(eq(bookings.id, id))
      .for('no key update');
    return row;
  },

  /**
   * Re-read the full row inside the tx after a mutation, so the route
   * can wire back the post-cancel shape (status='cancelled',
   * cancelledAt set, cancelForfeited resolved). No `live()` filter —
   * mirrors `lockById`'s "existence-by-id" semantic; the route already
   * decided liveness when it locked the row.
   */
  async findFullByIdInTx(tx: Tx | typeof db, id: string): Promise<BookingFullRow | undefined> {
    const [row] = await tx
      .select(BOOKING_FULL_PROJECTION)
      .from(bookings)
      .where(eq(bookings.id, id))
      .limit(1);
    return row;
  },

  /**
   * The drop-off / scheduled anchor + lead dog for one booking. Backs the
   * pay-in-person payment-due reminder (R3): it schedules 24h before the
   * stay's drop-off (`dropoffAt`), falling back to `scheduledAt` for the
   * non-stay categories that carry no drop-off. Deliberately narrow — no
   * `live()` filter, no ownership scope (the caller already validated the
   * invoice that references this booking).
   */
  async findScheduleAnchorById(
    runner: Tx | typeof db,
    id: string,
  ): Promise<{ dropoffAt: string | null; scheduledAt: string; leadDogId: string } | undefined> {
    const [row] = await runner
      .select({
        dropoffAt: bookings.dropoffAt,
        scheduledAt: bookings.scheduledAt,
        leadDogId: bookings.leadDogId,
      })
      .from(bookings)
      .where(eq(bookings.id, id))
      .limit(1);
    return row;
  },

  /**
   * Soft-cancel one booking. Sets `status='cancelled'`, `cancelledAt` to
   * the caller's `now`, `cancelForfeited` false (below),
   * and — R5 (Allison sim-QA 2026-07-27) — `cancelledBy` ('owner' |
   * 'staff') plus the optional `cancelReason` staff supplies. These drive
   * the owner app's cancelled-booking banner ("You cancelled this…" vs
   * "The school cancelled this…" + the reason line). (The older
   * `cancellation_reason` column stays unused — `cancel_reason` supersedes it.)
   *
   * `cancelForfeited` is false on every cancel from 6.0.0-lg5.2 (P21; CXL-U04): no
   * cancel window exists, so no deadline is stamped and one stamped before P21 is
   * read by nothing. Only a row cancelled before P21 can read true.
   *
   * `now` is required, not defaulted (Δ 2026-08-12). The route already
   * owns an injectable clock (`registerXxxRoute(app, { now })`); reading
   * a SECOND clock here — Postgres's — put the cancel on a different
   * time axis from the creation it reverses, which is what froze the
   * Day-13 contract tests to the real calendar. One `now` per request,
   * chosen by the caller, visible at the call site.
   *
   * No `expired_at` write — DATA-CONTRACT §A2 "never DELETE" applies:
   * cancellation is a status flip, not a row-expire. Audit row captures
   * the prior status.
   */
  async markCancelled(
    tx: Tx,
    args: {
      id: string;
      /** Item 103 Slice 2: `'moved'` names the lesson the move made (`bookings_moved_to_check`). */
      cancelledBy: 'owner' | 'staff' | 'moved';
      movedToBookingId?: string;
      cancelReason?: string | null;
      /** The cancel instant — the route's clock, never Postgres's. */
      now: Date;
    },
  ): Promise<void> {
    const nowIso = args.now.toISOString();
    await tx
      .update(bookings)
      .set({
        status: 'cancelled',
        cancelledAt: nowIso,
        // Nothing is forfeited (6.0.0-lg5.2, P21; CXL-U04): no cancel window exists, so a
        // deadline stamped on a row before P21 is read by nothing.
        cancelForfeited: false,
        cancelledBy: args.cancelledBy,
        cancelReason: args.cancelReason ?? null,
        movedToBookingId: args.cancelledBy === 'moved' ? (args.movedToBookingId ?? null) : null,
      })
      .where(eq(bookings.id, args.id));
  },

  /**
   * Soft-cancel one row of an order (P15). As {@link markCancelled}, with two
   * differences that are the point: nothing is forfeited, whatever the deadline says,
   * since a pending row was never confirmed and a settled top-up's rows go back as
   * credits; and `cancelledBy` is NULL for a failure no person chose.
   */
  async markOrderRowCancelled(
    tx: Tx,
    args: {
      id: string;
      cancelledBy: 'owner' | 'staff' | null;
      cancelReason?: string | null;
      now: Date;
    },
  ): Promise<void> {
    await tx
      .update(bookings)
      .set({
        status: 'cancelled',
        cancelledAt: args.now.toISOString(),
        cancelForfeited: false,
        cancelledBy: args.cancelledBy,
        cancelReason: args.cancelReason ?? null,
      })
      .where(eq(bookings.id, args.id));
  },

  /**
   * Row-lock every row of one order a cancel can still take down, in id order, under
   * the order's charge lock (`db/locks.ts`). Only `upcoming` and `payment-pending`: a
   * `past` row is a day the dog attended, and no cancel of the order undoes it.
   */
  async lockCancellableByOrderId(tx: Tx, orderId: string): Promise<BookingFullRow[]> {
    return tx
      .select(BOOKING_FULL_PROJECTION)
      .from(bookings)
      .where(
        and(
          eq(bookings.orderId, orderId),
          inArray(bookings.status, ['upcoming', 'payment-pending']),
          live(bookings),
        ),
      )
      .orderBy(asc(bookings.id))
      .for('update');
  },

  /** The settle's flip: a booking reads `upcoming` only once Stripe says the money moved. */
  async markOrderRowsUpcoming(tx: Tx, orderId: string): Promise<void> {
    await tx
      .update(bookings)
      .set({ status: 'upcoming' })
      .where(and(eq(bookings.orderId, orderId), eq(bookings.status, 'payment-pending')));
  },

  /** One order's sessions, ascending by date. */
  async findByOrderId(runner: Tx | typeof db, orderId: string): Promise<BookingRow[]> {
    return runner
      .select(BOOKING_PROJECTION)
      .from(bookings)
      .where(and(eq(bookings.orderId, orderId), live(bookings)))
      .orderBy(asc(bookings.scheduledAt));
  },

  // -------------------------------------------------------------------
  // Day 19 — staff portal verb 4 (confirm). The shared cancel txn lives in
  // `lib/cancelBookingService.ts`; the board's verbs write `checkin_events`
  // (`checkinEventsRepository`), never this table (M5.12).
  // -------------------------------------------------------------------

  /**
   * Staff confirm. Stamps `confirmed_at = now()` ONLY when currently
   * NULL, so a re-confirm with a fresh Idempotency-Key is a no-op that
   * preserves the FIRST confirm time (the value drives reminder
   * scheduling). The route re-reads + wires; this returns nothing.
   */
  async setConfirmed(tx: Tx, id: string): Promise<void> {
    await tx
      .update(bookings)
      .set({ confirmedAt: sql`now()`, updatedAt: sql`now()` })
      .where(and(eq(bookings.id, id), isNull(bookings.confirmedAt)));
  },

  /**
   * Back-link a booking to a freshly-authored report (Day-19 verb 2).
   * Sets `session_report_id` on a live booking whose `lead_dog_id`
   * matches the report's dog; returns the matched id (or `undefined` for
   * no live booking / dog mismatch, which the route maps to 422). The
   * `lead_dog_id` predicate is the coherence guard — a report can only
   * link a booking for the same dog.
   *
   * Group-class multi-week back-link (Day-19b, DATA-CONTRACT group-class
   * enrollment): a group-class report covers the whole cohort run, so when
   * the picked booking is a group-class booking it propagates the link to
   * EVERY live weekly booking for that (cohort, dog) — not just the one. The
   * `lead_dog_id = dog` predicate holds for all weekly rows (enrollment
   * stamps `lead_dog_id = $dog` per row). Non-group-class is unchanged
   * (single booking). `report_id` (the other bookings→reports FK) is left
   * untouched — its role is documented-open, not part of this linkage.
   */
  async setSessionReportId(
    tx: Tx,
    args: { bookingId: string; reportId: string; dogId: string },
  ): Promise<string | undefined> {
    const [row] = await tx
      .update(bookings)
      .set({ sessionReportId: args.reportId, updatedAt: sql`now()` })
      .where(
        and(eq(bookings.id, args.bookingId), eq(bookings.leadDogId, args.dogId), live(bookings)),
      )
      .returning({ id: bookings.id, category: bookings.category, cohortId: bookings.cohortId });
    if (row === undefined) return undefined;

    if (row.category === 'group-class' && row.cohortId !== null) {
      await tx
        .update(bookings)
        .set({ sessionReportId: args.reportId, updatedAt: sql`now()` })
        .where(
          and(
            eq(bookings.cohortId, row.cohortId),
            eq(bookings.leadDogId, args.dogId),
            live(bookings),
          ),
        );
    }
    return row.id;
  },
};
