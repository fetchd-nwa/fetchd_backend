import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import { db } from '../client.js';
import {
  bookings,
  pendingRequestDogs,
  pendingRequestPreferredDates,
  pendingRequests,
} from '../schema/schema.js';
import { live } from '../softExpire.js';
import type { LocationKey } from '../schema/schema.js';
import type { Tx } from '../tx.js';
import type {
  PendingRequestDogRow,
  PendingRequestRowForWire,
  RequestStatus,
} from '../../lib/requestWire.js';
import type { ServiceCategory } from '../../lib/bookingBucket.js';
import type { LessonAddressColumns } from '../../lib/lessonAddress.js';
import { cancelApprovalNotice } from '../../lib/enqueueApprovalNotice.js';
import { OPEN_CLOCK_STATUSES, standingSql } from '../../lib/requestClock.js';

/**
 * Data-access seam for `pending_requests` + the two child tables
 * (`pending_request_dogs`, `pending_request_preferred_dates`). Mirrors
 * `bookingsRepository`'s shape — the route layer parses query/params,
 * calls into here, then passes the rows to the wire helper
 * (`lib/requestWire.ts`) for response shaping.
 *
 * Day 6a shipped the read methods (`findLiveByOwner`,
 * `findByIdForOwner`, child-row resolvers). Day 12 extends with the
 * mutation primitives composing inside `withMutation`:
 *
 *   - `findFullByIdInTx` — full row read with `ownerId` / `expiredAt` (the
 *     wire helper doesn't need these, the route's owner-scope assertion and
 *     state-machine guard do). `approvedByStaffId` moved DOWN into the base
 *     projection at wire 1.13.0 — it is on the wire now
 *     (`PendingRequestWire.approved_by_staff_id`). `paymentMethodId` left with
 *     its column at M2.17, along with the row's other day-program fields.
 *   - `lockById(tx, id)` — `SELECT ... FOR UPDATE` on the request row.
 *     Concurrent approve attempts on the same request serialize here.
 *   - `create(tx, values)` — INSERT a new pending_requests row at
 *     status='submitted'.
 *   - `addDogs(tx, requestId, { lead, additional })` — INSERT the
 *     pending_request_dogs join rows.
 *   - `addPreferredDates(tx, requestId, dates)` — INSERT the
 *     pending_request_preferred_dates rows in ordinal order.
 *   - `update(tx, id, set)` — partial UPDATE of editable scalar
 *     columns (notes/focus/length_weeks).
 *   - `replacePreferredDates(tx, requestId, dates)` — soft-expire the
 *     existing preferred-date rows and re-INSERT in the new order.
 *   - `markConverted(tx, id, ...)`, `markApprovedAwaitingPayment`,
 *     `markCountered`, `clearCounter`, `markCancelled` — state-machine
 *     transitions. `closed_by` says who cancelled (9.3.0-pre.3).
 */

export type PendingRequestRow = PendingRequestRowForWire;

/**
 * Full row projection — the columns the ROUTES need and the wire helper does
 * not: `ownerId` for the cross-owner defense (404, the same response as
 * not-found), `leadDogId`, `expiredAt` for the live check, and `noticeSeq`, how many answers
 * the school has given.
 * `approvedByStaffId` used to live here; wire 1.13.0 promoted it into the base
 * projection because it is emitted now, so it arrives through
 * `PendingRequestRow` and is deliberately NOT re-declared.
 */
export interface PendingRequestFullRow extends PendingRequestRow {
  ownerId: string;
  leadDogId: string;
  expiredAt: string | null;
  noticeSeq: number;
}

const PENDING_REQUEST_PROJECTION = {
  id: pendingRequests.id,
  category: pendingRequests.category,
  status: pendingRequests.status,
  submittedAt: pendingRequests.submittedAt,
  notesPerDog: pendingRequests.notesPerDog,
  notesJoint: pendingRequests.notesJoint,
  staffPreference: pendingRequests.staffPreference,
  descriptorKeys: pendingRequests.descriptorKeys,
  lengthWeeks: pendingRequests.lengthWeeks,
  lessonSetting: pendingRequests.lessonSetting,
  // 9.3.0-pre.2 (her #45): where the lesson happens. Every read carries it; the wire's staff
  // read rule decides who sees it (`lib/lessonAddress.ts`). No status change writes it.
  lessonAddressLine1: pendingRequests.lessonAddressLine1,
  lessonAddressLine2: pendingRequests.lessonAddressLine2,
  lessonAddressCity: pendingRequests.lessonAddressCity,
  lessonAddressState: pendingRequests.lessonAddressState,
  lessonAddressZip: pendingRequests.lessonAddressZip,
  approvedAt: pendingRequests.approvedAt,
  // Wire 1.13.0: on the wire now — the deny-vs-owner-cancel discriminator.
  approvedByStaffId: pendingRequests.approvedByStaffId,
  convertedBookingId: pendingRequests.convertedBookingId,
  // M5.21 (wire 9.0.0, A6): a Board & Train's approved trainer, stay and price.
  approvedTrainerStaffId: pendingRequests.approvedTrainerStaffId,
  approvedDropoffAt: pendingRequests.approvedDropoffAt,
  approvedPickupAt: pendingRequests.approvedPickupAt,
  approvedPriceCents: pendingRequests.approvedPriceCents,
  // M5.37 (wire 9.3.0-pre.3): the school's suggestion, its note, and who closed the request.
  counteredAt: pendingRequests.counteredAt,
  approvedScheduledAt: pendingRequests.approvedScheduledAt,
  approvedDurationMinutes: pendingRequests.approvedDurationMinutes,
  approvedLocation: pendingRequests.approvedLocation,
  approvedLessonAddressLine1: pendingRequests.approvedLessonAddressLine1,
  approvedLessonAddressLine2: pendingRequests.approvedLessonAddressLine2,
  approvedLessonAddressCity: pendingRequests.approvedLessonAddressCity,
  approvedLessonAddressState: pendingRequests.approvedLessonAddressState,
  approvedLessonAddressZip: pendingRequests.approvedLessonAddressZip,
  staffNote: pendingRequests.staffNote,
  closedBy: pendingRequests.closedBy,
  // M5.47 (item 103 Slice 2): the clock and the move. `waitingSince` is server-only: the staff
  // read's `overdue` is computed from it, and no wire field carries it.
  replyBy: pendingRequests.replyBy,
  waitingSince: pendingRequests.waitingSince,
  lapsedAt: pendingRequests.lapsedAt,
  reschedulesBookingId: pendingRequests.reschedulesBookingId,
  movePriceCents: pendingRequests.movePriceCents,
  // M5.84 (O-REQ-EDIT-ORDER): the request's version, on every read.
  revision: pendingRequests.revision,
} as const;

/**
 * What a write of a request sets `revision` to (O-REQ-EDIT-ORDER; wire 9.3.0-pre.82). **The rule:
 * `revision` moves when what a person decides on moves: what she asked, the school's answer, or the
 * status; bookkeeping no reader decides on does not.** So every writer below spreads this but
 * `create` (0, the column's default) and `bumpNoticeSeq` (when she is told). A new writer follows it.
 */
const MOVED = { revision: sql`${pendingRequests.revision} + 1` };

const PENDING_REQUEST_FULL_PROJECTION = {
  ...PENDING_REQUEST_PROJECTION,
  ownerId: pendingRequests.ownerId,
  leadDogId: pendingRequests.leadDogId,
  expiredAt: pendingRequests.expiredAt,
  noticeSeq: pendingRequests.noticeSeq,
} as const;

// A request is "open" (still in flight) in these states — the Day-19d
// duplicate guard counts only these. `converted` + `cancelled` are resolved,
// so a dog can submit a fresh same-category request once a prior one closes.
const OPEN_REQUEST_STATUSES = ['submitted', 'approved', 'approved-awaiting-payment'] as const;

export const requestsRepository = {
  /**
   * Every live pending request for one owner, newest-submitted first.
   * Optionally filtered by `status` — the route validates the enum
   * before passing it in.
   */
  async findLiveByOwner(
    ownerId: string,
    statusFilter: RequestStatus | undefined,
    now: Date,
  ): Promise<PendingRequestRow[]> {
    // Item 103 Slice 2: `?status=` filters on the standing, so a request past its `reply_by`
    // reads as cancelled before the tick closes it.
    const conditions =
      statusFilter !== undefined
        ? and(
            eq(pendingRequests.ownerId, ownerId),
            sql`${standingSql(now)} = ${statusFilter}`,
            live(pendingRequests),
          )
        : and(eq(pendingRequests.ownerId, ownerId), live(pendingRequests));
    return db.select(PENDING_REQUEST_PROJECTION).from(pendingRequests).where(conditions);
  },

  /**
   * Every live pending request across ALL owners, optionally filtered by
   * `status` — the Day-19 staff-portal queue read. Cross-owner by design
   * (`requireStaff` gates the route); the owner-scoped sibling is
   * `findLiveByOwner`. The route sorts by submitted_at.
   */
  async findLive(
    statusFilter: RequestStatus | undefined,
    now: Date,
  ): Promise<(PendingRequestRow & { ownerId: string })[]> {
    // Item 103 Slice 2 (R5.1a.2, R5.1b.3; Fable N3, N2): through the standing, so the bell and
    // `?status=submitted` drop a request past its `reply_by` before the tick closes it. `now` is
    // required, so a third caller cannot read past the standing.
    const conditions =
      statusFilter !== undefined
        ? and(sql`${standingSql(now)} = ${statusFilter}`, live(pendingRequests))
        : live(pendingRequests);
    return db
      .select({ ...PENDING_REQUEST_PROJECTION, ownerId: pendingRequests.ownerId })
      .from(pendingRequests)
      .where(conditions);
  },

  /**
   * Single request by id, owner-scoped. Same response for not-found vs
   * not-yours so attackers can't enumerate request ids.
   */
  async findByIdForOwner(id: string, ownerId: string): Promise<PendingRequestRow | undefined> {
    const rows = await db
      .select(PENDING_REQUEST_PROJECTION)
      .from(pendingRequests)
      .where(
        and(
          eq(pendingRequests.id, id),
          eq(pendingRequests.ownerId, ownerId),
          live(pendingRequests),
        ),
      )
      .limit(1);
    return rows[0];
  },

  /**
   * Resolve dog membership for a batch of request ids — lead +
   * additional per request. Caller groups via
   * `lib/requestWire.groupRequestDogs` for snapshot-stable ordering.
   *
   * Polymorphic runner: defaults to the pool `db`; pass a Tx to read
   * back rows written earlier in the same transaction (Day-12 mutation
   * routes need this — uncommitted INSERTs aren't visible to a fresh
   * pool connection at READ COMMITTED isolation).
   */
  async findDogsByRequestIds(
    requestIds: string[],
    runner: Tx | typeof db = db,
  ): Promise<PendingRequestDogRow[]> {
    if (requestIds.length === 0) return [];
    return runner
      .select({
        requestId: pendingRequestDogs.requestId,
        dogId: pendingRequestDogs.dogId,
        isLead: pendingRequestDogs.isLead,
      })
      .from(pendingRequestDogs)
      .where(and(inArray(pendingRequestDogs.requestId, requestIds), live(pendingRequestDogs)));
  },

  /**
   * Resolve preferred-date arrays for a batch of request ids, ordered by
   * ordinal ASC. Returns one row per (request_id, ordinal) — the caller
   * groups + ISO-encodes upstream of the wire helper.
   *
   * Polymorphic runner — see `findDogsByRequestIds`.
   */
  async findPreferredDatesByRequestIds(
    requestIds: string[],
    runner: Tx | typeof db = db,
  ): Promise<{ requestId: string; ordinal: number; preferredAt: string }[]> {
    if (requestIds.length === 0) return [];
    return runner
      .select({
        requestId: pendingRequestPreferredDates.requestId,
        ordinal: pendingRequestPreferredDates.ordinal,
        preferredAt: pendingRequestPreferredDates.preferredAt,
      })
      .from(pendingRequestPreferredDates)
      .where(
        and(
          inArray(pendingRequestPreferredDates.requestId, requestIds),
          live(pendingRequestPreferredDates),
        ),
      )
      .orderBy(asc(pendingRequestPreferredDates.ordinal));
  },

  // -------------------------------------------------------------------
  // Day 12 — write path. Tx-only methods compose inside `withMutation`.
  // The route's request hash + idempotency check happen one level up
  // (`db/mutation.ts`); this layer trusts its inputs (the route is the
  // validation boundary) and returns the affected rows.
  // -------------------------------------------------------------------

  /**
   * Read the full row by id, in-transaction. Includes the columns the
   * route needs for cross-owner defense (`ownerId`) and state-machine
   * guards (`approvedByStaffId`, `expiredAt`). Owner scope is enforced
   * by the route's `ownerId` check on the returned row, not in SQL —
   * mirrors `dogsRepository.findById`'s polymorphic-runner shape.
   */
  async findFullByIdInTx(tx: Tx, id: string): Promise<PendingRequestFullRow | undefined> {
    const rows = await tx
      .select(PENDING_REQUEST_FULL_PROJECTION)
      .from(pendingRequests)
      .where(and(eq(pendingRequests.id, id), live(pendingRequests)))
      .limit(1);
    return rows[0];
  },

  /**
   * Row-lock a pending request for the duration of the transaction.
   * Concurrent approve attempts on the same request serialize here.
   * Returns the locked row (full projection) so the caller can read
   * status / approvedByStaffId / expiredAt without a second read.
   * `undefined` if the id doesn't exist.
   *
   * Soft-expire is NOT filtered here — the lock acquires on
   * existence-by-id; the caller decides the semantic for a row whose
   * `expiredAt` is set (Day-11's `lockCohort` follows the same
   * convention).
   */
  async lockById(tx: Tx, id: string): Promise<PendingRequestFullRow | undefined> {
    const [row] = await tx
      .select(PENDING_REQUEST_FULL_PROJECTION)
      .from(pendingRequests)
      .where(eq(pendingRequests.id, id))
      .for('update');
    return row;
  },

  /**
   * The request(s) converted into this booking (`converted_booking_id`): a lesson's or a
   * stay's approve, or her yes to a Board & Train. Expired rows included: the caller cancels
   * what they queued (#50 fix 1, `cancelApprovalNoticeOfBooking`). Through the caller's tx.
   */
  async findIdsConvertedTo(tx: Tx, bookingId: string): Promise<string[]> {
    const rows = await tx
      .select({ id: pendingRequests.id })
      .from(pendingRequests)
      .where(eq(pendingRequests.convertedBookingId, bookingId));
    return rows.map((r) => r.id);
  },

  /**
   * INSERT a new pending_requests row at status='submitted'. Returns
   * the new id (the caller assembles the wire shape by re-reading
   * via `findFullByIdInTx` once the child rows are inserted).
   *
   * `category`, `leadDogId`, `ownerId` are required. Optional scalars
   * (notes/focus/length_weeks) come through with null when absent —
   * the route normalizes empty strings to null upstream.
   */
  /**
   * Day-19d duplicate guard. Of the given dogs, which already appear on a
   * LIVE, still-OPEN request of this category — `status` ∈ submitted /
   * approved / approved-awaiting-payment. `converted` + `cancelled` don't
   * count, so a dog can re-request once a prior request resolves. Matched on
   * the `pending_request_dogs` roster (lead or additional). Run inside the
   * submit txn.
   */
  async findOpenByDogsAndCategory(
    tx: Tx,
    dogIds: string[],
    category: ServiceCategory,
  ): Promise<string[]> {
    if (dogIds.length === 0) return [];
    const rows = await tx
      .selectDistinct({ dogId: pendingRequestDogs.dogId })
      .from(pendingRequests)
      .innerJoin(pendingRequestDogs, eq(pendingRequestDogs.requestId, pendingRequests.id))
      .where(
        and(
          inArray(pendingRequestDogs.dogId, dogIds),
          live(pendingRequestDogs),
          eq(pendingRequests.category, category),
          inArray(pendingRequests.status, [...OPEN_REQUEST_STATUSES]),
          live(pendingRequests),
        ),
      );
    return rows.map((r) => r.dogId);
  },

  async create(
    tx: Tx,
    values: {
      ownerId: string;
      leadDogId: string;
      category: ServiceCategory;
      notesPerDog: string | null;
      notesJoint: string | null;
      staffPreference: string | null;
      descriptorKeys: string[];
      lengthWeeks: number | null;
      // Δ 2026-07-14: private-lesson only — where the lesson happens.
      lessonSetting?: 'home' | 'public' | null;
      /** 9.3.0-pre.2 (her #45): its place, all five columns or none. */
      lessonAddress?: LessonAddressColumns;
      /** Item 103 Slice 2: the clock as stamped (`lib/requestClock.ts`); every caller names both. */
      replyBy: Date | null;
      waitingSince: Date | null;
      /** Item 103 Slice 2: a move of this booked lesson, at its price; both or neither. */
      move?: { bookingId: string; priceCents: number };
    },
  ): Promise<{ id: string }> {
    const [row] = await tx
      .insert(pendingRequests)
      .values({
        ownerId: values.ownerId,
        leadDogId: values.leadDogId,
        category: values.category,
        notesPerDog: values.notesPerDog,
        notesJoint: values.notesJoint,
        staffPreference: values.staffPreference,
        descriptorKeys: values.descriptorKeys,
        lengthWeeks: values.lengthWeeks,
        lessonSetting: values.lessonSetting ?? null,
        ...values.lessonAddress,
        replyBy: values.replyBy?.toISOString() ?? null,
        waitingSince: values.waitingSince?.toISOString() ?? null,
        reschedulesBookingId: values.move?.bookingId ?? null,
        movePriceCents: values.move?.priceCents ?? null,
        // status defaults to 'submitted' (schema); submittedAt /
        // createdAt / updatedAt default to now(); source defaults to
        // 'app'; expiredAt remains NULL (live).
      })
      .returning({ id: pendingRequests.id });
    if (!row) {
      throw new Error('requestsRepository.create: pending_requests INSERT returned no row');
    }
    return row;
  },

  /**
   * INSERT the pending_request_dogs join rows for one request: one
   * `is_lead=true` row + N `is_lead=false` rows. The route is
   * responsible for ensuring `lead` is distinct from every `additional`
   * — this method trusts its inputs.
   */
  async addDogs(
    tx: Tx,
    requestId: string,
    dogs: { lead: string; additional: readonly string[] },
  ): Promise<void> {
    const rows = [
      { requestId, dogId: dogs.lead, isLead: true },
      ...dogs.additional.map((dogId) => ({ requestId, dogId, isLead: false })),
    ];
    await tx.insert(pendingRequestDogs).values(rows);
  },

  /**
   * INSERT the pending_request_preferred_dates rows in ordinal order.
   * Caller passes ISO datetimes in the order the owner ranked them
   * (slot 1 first). The ordinal is the 1-based index.
   */
  async addPreferredDates(tx: Tx, requestId: string, dates: readonly string[]): Promise<void> {
    if (dates.length === 0) return;
    const rows = dates.map((preferredAt, idx) => ({
      requestId,
      ordinal: idx + 1,
      preferredAt,
    }));
    await tx.insert(pendingRequestPreferredDates).values(rows);
  },

  /**
   * Partial UPDATE of editable scalar columns. `live()` filter so
   * an expired row stays expired (mirrors `dogsRepository.update`).
   * Caller ensures the row's status allows edits (only 'submitted'
   * is editable per the state-machine).
   *
   * Values explicitly typed `null | undefined` per field: `undefined`
   * = leave unchanged; `null` = set to null. Mirrors the Day-9c PATCH
   * convention so the route can pass `body.X ?? undefined` for skips.
   */
  async update(
    tx: Tx,
    id: string,
    set: {
      notesPerDog?: string | null;
      notesJoint?: string | null;
      staffPreference?: string | null;
      descriptorKeys?: string[];
      lengthWeeks?: number | null;
      lessonSetting?: 'home' | 'public' | null;
      /** 9.3.0-pre.2 (her #45): all five columns or none; `NO_LESSON_ADDRESS` clears it. */
      lessonAddress?: LessonAddressColumns;
      /** Item 103 Slice 2: her edit that names anything restamps the clock (R5.1.5 row 3). */
      clock?: { replyBy: Date | null; waitingSince: Date };
    },
  ): Promise<void> {
    // Drop undefined keys so they don't appear in the SET clause as
    // null overrides. Required because Drizzle's `.set({k: undefined})`
    // emits `k = NULL` in some adapter versions. The address is spread whole, so its five
    // columns are written together, NULLs included.
    const { lessonAddress, clock, ...scalars } = set;
    const cleaned = {
      ...Object.fromEntries(Object.entries(scalars).filter(([, v]) => v !== undefined)),
      ...lessonAddress,
      ...(clock === undefined
        ? {}
        : {
            replyBy: clock.replyBy?.toISOString() ?? null,
            waitingSince: clock.waitingSince.toISOString(),
          }),
    } as Partial<
      Omit<typeof set, 'lessonAddress' | 'clock'> &
        LessonAddressColumns & { replyBy: string | null; waitingSince: string }
    >;
    if (Object.keys(cleaned).length === 0) return;
    await tx
      .update(pendingRequests)
      .set({ ...cleaned, ...MOVED })
      .where(and(eq(pendingRequests.id, id), live(pendingRequests)));
  },

  /**
   * Replace the preferred-date set for a request. The schema's
   * `(request_id, ordinal)` PK is NOT partial-on-expired (unlike the
   * other natural-key uniques fixed in the §A 2026-05-19 hardening
   * bake), so a naive soft-expire-then-INSERT at the same ordinal
   * would PK-collide.
   *
   * Strategy: UPSERT each new date at its ordinal — UPDATE in place
   * if the row exists, INSERT if it doesn't — then soft-expire any
   * leftover live rows whose ordinal exceeds the new length.
   * `audit_capture` (AFTER UPDATE) records the prior `preferred_at`
   * value, so the audit trail still holds the old dates for recovery.
   *
   * The route guards "edits only when status='submitted'"; this
   * method itself trusts that.
   */
  async replacePreferredDates(tx: Tx, requestId: string, dates: readonly string[]): Promise<void> {
    // UPSERT each new date at ordinal i+1. `expiredAt: null` covers
    // the case of re-linking a row that was previously soft-expired
    // for being beyond the prior length.
    for (let i = 0; i < dates.length; i++) {
      await tx
        .insert(pendingRequestPreferredDates)
        .values({
          requestId,
          ordinal: i + 1,
          preferredAt: dates[i]!,
        })
        .onConflictDoUpdate({
          target: [pendingRequestPreferredDates.requestId, pendingRequestPreferredDates.ordinal],
          set: { preferredAt: dates[i]!, expiredAt: null },
        });
    }
    // Soft-expire any leftover live rows whose ordinal is past the
    // new length (the request used to have more preferred-dates than
    // it does now).
    await tx
      .update(pendingRequestPreferredDates)
      .set({ expiredAt: sql`now()` })
      .where(
        and(
          eq(pendingRequestPreferredDates.requestId, requestId),
          gt(pendingRequestPreferredDates.ordinal, dates.length),
          live(pendingRequestPreferredDates),
        ),
      );
    // Her times are what the school decides on, and they live in the child rows, so this writer
    // moves the parent itself: no route has to remember to.
    await tx.update(pendingRequests).set(MOVED).where(eq(pendingRequests.id, requestId));
  },

  /**
   * State-machine transition to 'converted', with `convertedBookingId` (the route created
   * the booking row earlier in the txn and threads its id in here) and the staff actor.
   *   - The staff approve of a lesson or a boarding stay: `approvedAt = now()` and the
   *     approver's id.
   *   - The family's yes to a Board & Train (`POST /requests/:id/confirm`, 9.0.0): the
   *     STORED approver's id, never `''` (NOTE-7), and `keepApprovedAt` leaves the
   *     approval instant as staff stamped it, since nothing was approved at her yes.
   */
  async markConverted(
    tx: Tx,
    id: string,
    args: { approvedByStaffId: string; convertedBookingId: string; keepApprovedAt?: boolean },
  ): Promise<void> {
    await tx
      .update(pendingRequests)
      .set({
        ...MOVED,
        status: 'converted',
        ...(args.keepApprovedAt === true ? {} : { approvedAt: sql`now()` }),
        approvedByStaffId: args.approvedByStaffId,
        convertedBookingId: args.convertedBookingId,
      })
      .where(eq(pendingRequests.id, id));
  },

  /**
   * State-machine transition for B&T approval: 'submitted' → 'approved-awaiting-payment'
   * (from 9.0.0 "waiting for the family's yes"; nothing is paid there). It stores what
   * staff approved (M5.21): the trainer, the stay and the flat price, which is exactly what
   * her yes books. NO booking is created at this step; her yes
   * (`routes/requestConfirm.ts`) inserts it and flips the state to 'converted'. `counteredAt` is
   * set only on a request the school has answered before: her yes must then name this approval.
   */
  async markApprovedAwaitingPayment(
    tx: Tx,
    id: string,
    args: {
      approvedByStaffId: string;
      trainerStaffId: string;
      dropoffAt: Date;
      pickupAt: Date;
      priceCents: number;
      staffNote: string | null;
      counteredAt: Date | null;
    },
  ): Promise<void> {
    await tx
      .update(pendingRequests)
      .set({
        ...MOVED,
        status: 'approved-awaiting-payment',
        counteredAt: args.counteredAt?.toISOString() ?? null,
        approvedAt: sql`now()`,
        approvedByStaffId: args.approvedByStaffId,
        approvedTrainerStaffId: args.trainerStaffId,
        approvedDropoffAt: args.dropoffAt.toISOString(),
        approvedPickupAt: args.pickupAt.toISOString(),
        approvedPriceCents: args.priceCents,
        staffNote: args.staffNote,
      })
      .where(eq(pendingRequests.id, id));
  },

  /**
   * The school suggests its own terms (9.3.0-pre.3; her #55 and #98): the request waits for her
   * answer to them. Every term is written, the absent ones as NULL, so a new suggestion leaves
   * nothing of the one before, or of an approval it replaces. `counteredAt` is the caller's:
   * strictly later than the last one, which is what makes a stale yes detectable.
   */
  async markCountered(
    tx: Tx,
    id: string,
    args: {
      counteredAt: Date;
      approvedByStaffId: string;
      trainerStaffId: string;
      priceCents: number;
      staffNote: string | null;
      /**
       * Item 103 Slice 2 (R5.1.5 rows 6, 7): a suggestion on an ordinary lesson or a stay has no
       * clock (NULL); one on a move closes at the earlier of the lesson's and the suggested start.
       * No staff verb writes `waiting_since`.
       */
      replyBy: Date | null;
      terms:
        | {
            kind: 'lesson';
            scheduledAt: Date;
            durationMinutes: number;
            location: LocationKey;
            address: LessonAddressColumns;
          }
        | { kind: 'stay'; dropoffAt: Date; pickupAt: Date };
    },
  ): Promise<void> {
    const { terms } = args;
    const lesson = terms.kind === 'lesson' ? terms : undefined;
    const stay = terms.kind === 'stay' ? terms : undefined;
    await tx
      .update(pendingRequests)
      .set({
        ...MOVED,
        status: 'approved-awaiting-payment',
        counteredAt: args.counteredAt.toISOString(),
        replyBy: args.replyBy?.toISOString() ?? null,
        approvedAt: sql`now()`,
        approvedByStaffId: args.approvedByStaffId,
        approvedTrainerStaffId: args.trainerStaffId,
        approvedPriceCents: args.priceCents,
        staffNote: args.staffNote,
        approvedScheduledAt: lesson?.scheduledAt.toISOString() ?? null,
        approvedDurationMinutes: lesson?.durationMinutes ?? null,
        approvedLocation: lesson?.location ?? null,
        approvedLessonAddressLine1: lesson?.address.lessonAddressLine1 ?? null,
        approvedLessonAddressLine2: lesson?.address.lessonAddressLine2 ?? null,
        approvedLessonAddressCity: lesson?.address.lessonAddressCity ?? null,
        approvedLessonAddressState: lesson?.address.lessonAddressState ?? null,
        approvedLessonAddressZip: lesson?.address.lessonAddressZip ?? null,
        approvedDropoffAt: stay?.dropoffAt.toISOString() ?? null,
        approvedPickupAt: stay?.pickupAt.toISOString() ?? null,
      })
      .where(eq(pendingRequests.id, id));
  },

  /**
   * Her edit of a suggestion (9.3.0-pre.3, #55 B7): the request waits for the school again, with
   * nothing of the suggestion left on it. The audit row keeps it.
   */
  async clearCounter(tx: Tx, id: string): Promise<void> {
    await tx
      .update(pendingRequests)
      .set({
        ...MOVED,
        status: 'submitted',
        counteredAt: null,
        approvedAt: null,
        approvedByStaffId: null,
        approvedTrainerStaffId: null,
        approvedPriceCents: null,
        staffNote: null,
        approvedScheduledAt: null,
        approvedDurationMinutes: null,
        approvedLocation: null,
        approvedLessonAddressLine1: null,
        approvedLessonAddressLine2: null,
        approvedLessonAddressCity: null,
        approvedLessonAddressState: null,
        approvedLessonAddressZip: null,
        approvedDropoffAt: null,
        approvedPickupAt: null,
      })
      .where(eq(pendingRequests.id, id));
  },

  /**
   * The number of the answer she is told next on this request: 1, 2, 3 (`notice_seq`). Only
   * `lib/enqueueApprovalNotice.ts` calls this, under the caller's row lock.
   */
  async bumpNoticeSeq(tx: Tx, id: string): Promise<number> {
    const [row] = await tx
      .update(pendingRequests)
      .set({ noticeSeq: sql`${pendingRequests.noticeSeq} + 1` })
      .where(eq(pendingRequests.id, id))
      .returning({ n: pendingRequests.noticeSeq });
    if (row === undefined) throw new Error(`pending_request ${id}: no row to number an answer on`);
    return row.n;
  },

  /**
   * State-machine transition: → 'cancelled', naming who closed it (`closed_by`, 9.3.0-pre.3):
   * the school (a decline, or an answer taken back) or the family (she withdrew it). The enum has
   * no 'denied' state. The school's close also stamps `approved_by_staff_id`, which an older app
   * infers "declined" from, and writes its reason over the note of the answer it takes back. The
   * other approved columns are never touched here: they stay on the row as what was offered (A13).
   */
  async markCancelled(
    tx: Tx,
    id: string,
    args:
      | { closedBy: 'school'; approvedByStaffId: string; staffNote: string | null }
      | { closedBy: 'family' },
  ): Promise<void> {
    await tx
      .update(pendingRequests)
      .set({
        ...MOVED,
        status: 'cancelled',
        closedBy: args.closedBy,
        ...(args.closedBy === 'school'
          ? {
              approvedAt: sql`now()`,
              approvedByStaffId: args.approvedByStaffId,
              staffNote: args.staffNote,
            }
          : {}),
      })
      .where(eq(pendingRequests.id, id));
  },

  // ---- item 103 Slice 2: the clock's closes and the move's reads ------------------------------

  /**
   * The tick's lapse (R5.1.5): cancelled, closed by the clock, `lapsed_at` = the `reply_by` it
   * passed, never the tick's own now. Under the caller's `FOR UPDATE SKIP LOCKED` claim.
   */
  async markLapsed(tx: Tx, id: string): Promise<void> {
    await tx
      .update(pendingRequests)
      .set({ ...MOVED, status: 'cancelled', closedBy: 'clock', lapsedAt: sql`${pendingRequests.replyBy}` })
      .where(eq(pendingRequests.id, id));
  },

  /**
   * A move whose old lesson is cancelled, removed or missing closes without a word (R5.1.5): who
   * closed it is the lesson's canceller (`owner` -> `family`, anyone else -> `school`). Its
   * still-pending notice is cancelled with it, so a row 12 queued for it never arrives.
   */
  async closeOrphanMove(tx: Tx, id: string, args: { closedBy: 'family' | 'school' }): Promise<void> {
    await tx
      .update(pendingRequests)
      .set({ ...MOVED, status: 'cancelled', closedBy: args.closedBy })
      .where(eq(pendingRequests.id, id));
    await cancelApprovalNotice(tx, id);
  },

  /**
   * Her new send of a move (R5.1a.2, Fable N5): an open move of the same lesson whose `reply_by` has
   * passed, but which the tick has not closed, is closed here as the tick would (`closed_by 'clock'`,
   * `lapsed_at = reply_by`), with no notice and its pending notice cancelled, so the one-open-move
   * index admits the new one. A move still live is left for the index's 23505.
   */
  async closeExpiredMoveOf(tx: Tx, bookingId: string, now: Date): Promise<void> {
    // `FOR UPDATE SKIP LOCKED` (R4.6 r4 L2): an accept holds the request and then waits for the
    // booking this send holds, so a plain lock here could deadlock. A skipped row is the index's
    // 23505, which is true at that instant.
    const expired = await tx
      .select({ id: pendingRequests.id })
      .from(pendingRequests)
      .where(
        and(
          eq(pendingRequests.reschedulesBookingId, bookingId),
          inArray(pendingRequests.status, [...OPEN_CLOCK_STATUSES]),
          isNotNull(pendingRequests.replyBy),
          lte(pendingRequests.replyBy, now.toISOString()),
          live(pendingRequests),
        ),
      )
      .for('update', { skipLocked: true });
    for (const { id } of expired) {
      await tx
        .update(pendingRequests)
        .set({ ...MOVED, status: 'cancelled', closedBy: 'clock', lapsedAt: sql`${pendingRequests.replyBy}` })
        .where(eq(pendingRequests.id, id));
      await cancelApprovalNotice(tx, id);
    }
  },

  /**
   * A staff decline or take-back of a move whose lesson is gone (R5.1.4, W1): it closes with
   * `closed_by` from the lesson (`owner` -> `family`, anyone else -> `school`), the staffer and
   * the reason kept, no notice, and its pending one cancelled.
   */
  async closeGoneMove(
    tx: Tx,
    id: string,
    args: { closedBy: 'family' | 'school'; approvedByStaffId: string; staffNote: string | null },
  ): Promise<void> {
    await tx
      .update(pendingRequests)
      .set({
        ...MOVED,
        status: 'cancelled',
        closedBy: args.closedBy,
        approvedAt: sql`now()`,
        approvedByStaffId: args.approvedByStaffId,
        staffNote: args.staffNote,
      })
      .where(eq(pendingRequests.id, id));
    await cancelApprovalNotice(tx, id);
  },

  /**
   * A cancel of a booked private lesson closes its open move (5.5, L2): `SKIP LOCKED`, so a cancel
   * never waits on a move another transaction holds; the tick's orphan pass closes that one.
   * `family` when she cancelled, `school` when staff did. No notice; its pending one is cancelled.
   */
  async closeOpenMoveOf(
    tx: Tx,
    bookingId: string,
    args: { closedBy: 'family' | 'school' },
  ): Promise<void> {
    const rows = await tx
      .select({ id: pendingRequests.id })
      .from(pendingRequests)
      .where(
        and(
          eq(pendingRequests.reschedulesBookingId, bookingId),
          inArray(pendingRequests.status, [...OPEN_CLOCK_STATUSES]),
          live(pendingRequests),
        ),
      )
      .for('update', { skipLocked: true });
    for (const { id } of rows) await requestsRepository.closeOrphanMove(tx, id, args);
  },

  /**
   * The tick's second pass (R5.1a.2): open rows past their `reply_by`, oldest first, claimed
   * `FOR UPDATE SKIP LOCKED` so two ticks never take one row.
   */
  async findDueLapses(tx: Tx, now: Date, limit: number): Promise<PendingRequestFullRow[]> {
    return tx
      .select(PENDING_REQUEST_FULL_PROJECTION)
      .from(pendingRequests)
      .where(
        and(
          inArray(pendingRequests.status, [...OPEN_CLOCK_STATUSES]),
          isNotNull(pendingRequests.replyBy),
          lte(pendingRequests.replyBy, now.toISOString()),
          live(pendingRequests),
        ),
      )
      .orderBy(asc(pendingRequests.replyBy), asc(pendingRequests.id))
      .limit(limit)
      .for('update', { skipLocked: true });
  },

  /**
   * The tick's first pass (R5.1a.2): open moves whose old lesson is cancelled, removed or missing,
   * the request row claimed `FOR UPDATE OF pending_requests SKIP LOCKED`. Each carries who
   * cancelled the lesson (NULL when removed or missing).
   */
  async findOrphanMoves(
    tx: Tx,
    limit: number,
  ): Promise<{ id: string; bookingCancelledBy: string | null }[]> {
    return tx
      .select({ id: pendingRequests.id, bookingCancelledBy: bookings.cancelledBy })
      .from(pendingRequests)
      .leftJoin(bookings, eq(bookings.id, pendingRequests.reschedulesBookingId))
      .where(
        and(
          isNotNull(pendingRequests.reschedulesBookingId),
          inArray(pendingRequests.status, [...OPEN_CLOCK_STATUSES]),
          live(pendingRequests),
          sql`(${bookings.id} IS NULL OR ${bookings.status} = 'cancelled' OR ${bookings.expiredAt} IS NOT NULL)`,
        ),
      )
      .orderBy(asc(pendingRequests.submittedAt), asc(pendingRequests.id))
      .limit(limit)
      .for('update', { of: pendingRequests, skipLocked: true });
  },

  /**
   * The open move of each booking, for `BookingWire.move_request_id` and `move_waiting_on`: one
   * batched read. A move past its `reply_by` is not open (its standing is closed).
   */
  async findOpenMoveIds(
    bookingIds: readonly string[],
    now: Date,
    runner: Tx | typeof db = db,
  ): Promise<Map<string, { requestId: string; waitingOn: 'school' | 'family' }>> {
    const result = new Map<string, { requestId: string; waitingOn: 'school' | 'family' }>();
    if (bookingIds.length === 0) return result;
    const rows = await runner
      .select({
        id: pendingRequests.id,
        bookingId: pendingRequests.reschedulesBookingId,
        status: pendingRequests.status,
      })
      .from(pendingRequests)
      .where(
        and(
          inArray(pendingRequests.reschedulesBookingId, [...bookingIds]),
          inArray(pendingRequests.status, [...OPEN_CLOCK_STATUSES]),
          sql`(${pendingRequests.replyBy} IS NULL OR ${pendingRequests.replyBy} > ${now.toISOString()}::timestamptz)`,
          live(pendingRequests),
        ),
      );
    for (const row of rows) {
      if (row.bookingId === null) continue;
      result.set(row.bookingId, {
        requestId: row.id,
        waitingOn: row.status === 'submitted' ? 'school' : 'family',
      });
    }
    return result;
  },

  /**
   * L4 (b), Opus L3: has she sent a newer lesson request, **not a move**, sharing a dog with this
   * one, after `since` (the lapsed one's `reply_by`)? Then row 10 is not sent: she already chose
   * new times. A move never silences row 10, and nothing silences rows 14 and 15 (no `hasNewerMove`).
   */
  async hasNewerLessonRequest(
    tx: Tx,
    args: { ownerId: string; dogIds: readonly string[]; since: string; excludeId: string },
  ): Promise<boolean> {
    if (args.dogIds.length === 0) return false;
    const rows = await tx
      .select({ id: pendingRequests.id })
      .from(pendingRequests)
      .innerJoin(pendingRequestDogs, eq(pendingRequestDogs.requestId, pendingRequests.id))
      .where(
        and(
          eq(pendingRequests.ownerId, args.ownerId),
          eq(pendingRequests.category, 'private-lesson'),
          isNull(pendingRequests.reschedulesBookingId),
          sql`${pendingRequests.id} <> ${args.excludeId}`,
          sql`${pendingRequests.submittedAt} > ${args.since}::timestamptz`,
          inArray(pendingRequestDogs.dogId, [...args.dogIds]),
          live(pendingRequestDogs),
          live(pendingRequests),
        ),
      )
      .limit(1);
    return rows.length > 0;
  },
};
