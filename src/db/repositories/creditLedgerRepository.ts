import { and, eq, gt, isNull, sql, type SQL } from 'drizzle-orm';
import type { CreditTier } from '../../contracts/wire.js';
import { bucketChicagoToday } from '../../lib/chicagoDate.js';
import { addChicagoMonths } from '../../lib/creditExpiry.js';
import { pgTimestampToDate } from '../../lib/pgTimestamp.js';
import { db } from '../client.js';
import {
  creditLedger,
  creditLotExpiryEdits,
  ownerCreditBalance,
  type LocationKey,
} from '../schema/schema.js';
import type { BookingMode } from '../../lib/bookingMode.js';
import { settingsRepository } from './settingsRepository.js';
import type { Tx } from '../tx.js';

/**
 * Data-access seam for `credit_ledger`. Append-only by design: corrections are
 * reversing entries, never edits.
 *
 * Credits are the owner's, one **pool** per (owner, location, mode, tier), modeled as
 * lots:
 *   - A grant (delta>0, lot_id NULL) is a lot, and `expires_at` is when it stops
 *     counting. Stamped once, at grant.
 *   - A `booking-debit` (delta=-1) names the lot that paid it, and `dog_id` on it is the
 *     dog served. M4.10's composite FK ties a row to its lot's pool, so a debit cannot
 *     spend another owner's lot.
 *   - A `settlement-return` (+1) reverses one debit, which it names (`reverses_entry_id`,
 *     M5.10), and goes back to the lot that debit drew from while that lot can pay a later
 *     date, and is otherwise a fresh lot (§2.4:2957-2973). It is the one return label from
 *     LG5 (M5.03); `cancel-refund` is no longer written.
 *   - Balance counts only live lots: `owner_credit_balance`, which is `lot_is_live`.
 *     A lot pays a date only where `lot_pays_date` holds.
 *
 * Concurrency: the pool's advisory lock (`db/locks.ts`) serialises everything that reads
 * a pool to spend from it, so what the picker reads holds until its debits commit.
 */

/** One pool: the unit a booking spends from and a purchase lands in. */
export interface CreditPool {
  ownerId: string;
  location: LocationKey;
  mode: BookingMode;
  tier: CreditTier;
}

/** A live lot with credits left. */
export interface LiveLot {
  id: string;
  mode: BookingMode;
  tier: CreditTier;
  /** Postgres's timestamptz text, as the raw read returns it. */
  expiresAt: string;
  remaining: number;
}

/**
 * Every live lot of one owner at one campus with credits left, soonest-expiring first,
 * `remaining` being the grant plus every allocation tagged to it. Polymorphic runner:
 * pass the booking `Tx` under the pool lock to see its own debits; pass the pool `db`
 * for the public read.
 */
export async function findLiveLots(
  runner: Tx | typeof db,
  args: { ownerId: string; location: LocationKey; mode?: BookingMode; tier?: CreditTier },
): Promise<LiveLot[]> {
  const modeClause = args.mode ? sql`AND lot.mode = ${args.mode}` : sql``;
  const tierClause = args.tier ? sql`AND lot.tier = ${args.tier}` : sql``;
  const result = await runner.execute(sql`
    SELECT lot.id, lot.mode, lot.tier, lot.expires_at AS "expiresAt",
           (lot.delta + COALESCE(a.alloc, 0))::int AS remaining
    FROM credit_ledger lot
    LEFT JOIN (
      SELECT lot_id, SUM(delta) AS alloc
      FROM credit_ledger
      WHERE lot_id IS NOT NULL AND owner_id = ${args.ownerId}
      GROUP BY lot_id
    ) a ON a.lot_id = lot.id
    WHERE lot.owner_id = ${args.ownerId}
      AND lot.location = ${args.location}
      ${modeClause}
      ${tierClause}
      AND lot.delta > 0
      AND lot.lot_id IS NULL
      AND lot_is_live(lot.expires_at)
      AND (lot.delta + COALESCE(a.alloc, 0)) > 0
    ORDER BY lot.expires_at ASC, lot.created_at ASC
  `);
  // Raw SQL boundary: the SELECT projects exactly these five. (The `Tx | db` union
  // widens `.rows` to Record<string, unknown>, so the cast routes through `unknown`.)
  return result.rows as unknown as LiveLot[];
}

/** A live lot of one pool, and the dates of a request it can pay. */
export interface PayableLot extends LiveLot {
  paysDates: string[];
}

/**
 * One pool's live lots for the picker, soonest-expiring first, each with the dates
 * `lot_pays_date` holds on. Under the pool lock, in the booking's transaction. The dates
 * cross as one comma-joined parameter because a Drizzle template expands an array into a
 * list; they are the route's validated `YYYY-MM-DD`.
 */
export async function findPayableLots(
  tx: Tx,
  pool: CreditPool,
  dates: readonly string[],
): Promise<PayableLot[]> {
  const lots = await findLiveLots(tx, pool);
  if (lots.length === 0) return [];
  const result = await tx.execute(sql`
    SELECT lot.id, d::text AS date
      FROM credit_ledger lot
     CROSS JOIN unnest(string_to_array(${dates.join(',')}, ',')::date[]) AS d
     WHERE lot.owner_id = ${pool.ownerId}
       AND lot.location = ${pool.location}
       AND lot.mode = ${pool.mode}
       AND lot.tier = ${pool.tier}
       AND lot.delta > 0
       AND lot.lot_id IS NULL
       AND lot_pays_date(lot.expires_at, d)
  `);
  const pays = new Map<string, string[]>();
  for (const row of result.rows as { id: string; date: string }[]) {
    pays.set(row.id, [...(pays.get(row.id) ?? []), row.date]);
  }
  return lots.map((lot) => ({ ...lot, paysDates: pays.get(lot.id) ?? [] }));
}

/**
 * THE live debit, as SQL on a ledger row aliased `d`: a `booking-debit` no
 * `settlement-return` names yet (design §2.3:2486-2488), so its credit has not come back.
 * The one rule: the return writer reads the debit it reverses by it, the wire's
 * `dog_shares[].return_expires_at` reads it (both through {@link liveDebitsWhere}), and
 * a lot's `booked_dates` counts only the debits it holds ({@link findLotDetails}).
 */
const LIVE_DEBIT_SQL = sql`(d.reason = 'booking-debit'
  AND NOT EXISTS (
    SELECT 1 FROM credit_ledger r
     WHERE r.reverses_entry_id = d.id AND r.reason = 'settlement-return'))`;

export const creditLedgerRepository = {
  /**
   * INSERT one `booking-debit` for the dog served, from the lot the picker chose. M4.10's
   * composite FK refuses a lot of any other pool. Under the pool lock.
   *
   * `checkinEventId` is required so the compiler lists every writer: the re-check-in's
   * re-debit names its own check-in event (M5.10's link), and every booking-time debit
   * passes `null`. `null` type-checks at a verb too, so the tests that each verb's row
   * names its event are what hold the value (designs/p20-event-ledger-link.md §9 (d)).
   *
   * `createdByStaffId` (M5.40, items 85 and 60): the staffer who booked on the family's behalf,
   * written to `created_by_staff_id`; her own booking and every other writer omit it (NULL).
   */
  async debitLot(
    tx: Tx,
    args: CreditPool & {
      lotId: string;
      dogId: string;
      bookingId: string;
      checkinEventId: string | null;
      createdByStaffId?: string;
    },
  ): Promise<void> {
    await tx.insert(creditLedger).values({
      ownerId: args.ownerId,
      dogId: args.dogId,
      mode: args.mode,
      location: args.location,
      tier: args.tier,
      delta: -1,
      reason: 'booking-debit',
      bookingId: args.bookingId,
      lotId: args.lotId,
      checkinEventId: args.checkinEventId,
      ...(args.createdByStaffId !== undefined ? { createdByStaffId: args.createdByStaffId } : {}),
    });
  },

  /** One pool's live balance, read in the open transaction so it sees its own debits. */
  async poolBalanceInTx(tx: Tx, pool: CreditPool): Promise<number> {
    const [row] = await tx
      .select({ balance: ownerCreditBalance.balance })
      .from(ownerCreditBalance)
      .where(
        and(
          eq(ownerCreditBalance.ownerId, pool.ownerId),
          eq(ownerCreditBalance.location, pool.location),
          eq(ownerCreditBalance.mode, pool.mode),
          eq(ownerCreditBalance.tier, pool.tier),
        ),
      );
    return row?.balance ?? 0;
  },

  /**
   * The LIVE debits of one booking, or of one dog on it: each `booking-debit` no
   * `settlement-return` names yet (design §2.3:2486-2488), newest first, with the lot it
   * drew from. A share holds at most one: a return reverses its live debit, and only a
   * re-check-in after a ticked check-out debits it again. Append-only: no `live()` filter.
   */
  async findLiveDebits(
    tx: Tx,
    args: { bookingId: string; dogId?: string },
  ): Promise<BookingDebitForRefund[]> {
    const dogClause = args.dogId !== undefined ? sql`AND d.dog_id = ${args.dogId}` : sql``;
    return liveDebitsWhere(tx, sql`d.booking_id = ${args.bookingId} ${dogClause}`);
  },

  /**
   * {@link findLiveDebits} for a batch of bookings in one read, newest first within each
   * share: what a list read names `dog_shares[].return_expires_at` from (D1), so a staff
   * list of every owner's sessions costs one query, not one per share.
   */
  async findLiveDebitsOfBookings(
    runner: Tx | typeof db,
    bookingIds: readonly string[],
  ): Promise<BookingDebitForRefund[]> {
    if (bookingIds.length === 0) return [];
    return liveDebitsWhere(
      runner,
      sql`d.booking_id IN (SELECT unnest(string_to_array(${bookingIds.join(',')}, ',')::uuid[]))`,
    );
  },

  /**
   * THE ONE RETURN WRITER (CRED-U16; design §2.4:2955-2973): one +1 `settlement-return`
   * reversing one `booking-debit`, which it names in `reverses_entry_id` (M5.10's CHECK).
   * Every return goes through here: a cancel of the session or of one dog, a ticked
   * check-out, and the settling verbs. It goes back to the debit's lot, keeping that lot's
   * date, while the lot can still pay a date after today. A lot that cannot, already past
   * its date or passing it before midnight since a lot pays its own last day and dies that
   * day, takes it instead as a fresh one-credit lot, `cred.returned_credit_expiry_months`
   * from the return. At 0 it goes into the old lot, its date passed, and §2.9's copy says
   * so. Append-only: the debit stays, and this row counterbalances it. Under the pool
   * lock. Answers the return's id: where it landed is {@link findReturnLanding}'s.
   *
   * `checkinEventId` names the board verb whose transaction writes the return (a ticked
   * check-out, a settling verb: M5.10's link); every cancel passes `null`. Required, like
   * {@link debitLot}'s, so the compiler lists every caller.
   */
  async refundForBooking(
    tx: Tx,
    args: BookingDebitForRefund & { now: Date; checkinEventId: string | null },
  ): Promise<{ id: string }> {
    // Where it lands is {@link planReturns}', the one rule the cancel sheet reads too.
    const plan = (await planReturns(tx, [args.lotId], args.now)).get(args.lotId);
    if (plan === undefined) {
      throw new Error(`debit ${args.id} names lot ${args.lotId}, which has no row`);
    }
    const back = plan.intoLot;
    const [row] = await tx
      .insert(creditLedger)
      .values({
        ownerId: args.ownerId,
        dogId: args.dogId,
        mode: args.mode,
        location: args.location,
        tier: args.tier,
        delta: 1,
        reason: 'settlement-return',
        bookingId: args.bookingId,
        lotId: back ? args.lotId : null,
        expiresAt: back ? null : plan.expiresAt.toISOString(),
        reversesEntryId: args.id,
        checkinEventId: args.checkinEventId,
      })
      .returning({ id: creditLedger.id });
    if (row === undefined) throw new Error(`the return of debit ${args.id} wrote no row`);
    return row;
  },

  /**
   * The grant, the one statement every settle shares: one lot of the charge's own frozen
   * purchase, in the pool of the row it bought, written only while the charge reads
   * `succeeded`, so a late success on a `failed` charge grants nothing. It reads the charge's
   * lot back, or answers `undefined` when there is none.
   *
   * The settle reaches this only for a charge it moved from `requires_payment`, under the
   * charge lock, so no settler writes a second lot. M4.09's partial index is what holds if
   * anything else ever does, and `ON CONFLICT` repeats its predicate because Postgres infers
   * a partial index only then: without it this answers 42P10 after Stripe has the money. A
   * lot already on the charge stands, with its own date, and is the one read back.
   */
  async grantChargeLot(
    tx: Tx,
    args: { chargeId: string; expiresAt: Date },
  ): Promise<GrantedLot | undefined> {
    await tx.execute(sql`
      INSERT INTO credit_ledger
        (owner_id, location, mode, tier, delta, reason, package_id, charge_id, expires_at)
      SELECT c.owner_id, p.location, p.mode, p.tier, c.credits_count, 'purchase', c.package_id,
             c.id, ${args.expiresAt.toISOString()}::timestamptz
        FROM charges c
        JOIN credit_packages p ON p.id = c.package_id
       WHERE c.id = ${args.chargeId} AND c.status = 'succeeded'
      ON CONFLICT (charge_id) WHERE reason = 'purchase' DO NOTHING
    `);
    const result = await tx.execute(sql`
      SELECT lot.id, lot.owner_id AS "ownerId", lot.location, lot.mode, lot.tier,
             lot.delta AS credits, lot.expires_at AS "expiresAt"
        FROM credit_ledger lot
       WHERE lot.charge_id = ${args.chargeId} AND lot.reason = 'purchase'
    `);
    return result.rows[0] as GrantedLot | undefined;
  },

  /** One owner's live balance in each pool. A pool whose lots are all dead has no row. */
  async ownerBalances(
    runner: Tx | typeof db,
    ownerId: string,
  ): Promise<(Omit<CreditPool, 'ownerId'> & { balance: number })[]> {
    const rows = await runner
      .select({
        location: ownerCreditBalance.location,
        mode: ownerCreditBalance.mode,
        tier: ownerCreditBalance.tier,
        balance: ownerCreditBalance.balance,
      })
      .from(ownerCreditBalance)
      .where(eq(ownerCreditBalance.ownerId, ownerId));
    // A view's columns read nullable, and these group by NOT NULL columns.
    return rows as (Omit<CreditPool, 'ownerId'> & { balance: number })[];
  },

  /** A lot's unspent, under its pool lock: the grant plus every allocation, live or not. */
  async lotUnspentInTx(tx: Tx, lotId: string): Promise<number> {
    const result = await tx.execute(sql`
      SELECT SUM(delta)::int AS unspent FROM credit_ledger WHERE id = ${lotId} OR lot_id = ${lotId}
    `);
    return (result.rows[0] as { unspent: number }).unspent;
  },

  /** A hand add: a grant lot of the pool, with the staffer and the reason (CRED-U14). */
  async addHandLot(
    tx: Tx,
    args: CreditPool & { credits: number; expiresAt: Date; note: string; staffId: string },
  ): Promise<void> {
    await tx.insert(creditLedger).values({
      ownerId: args.ownerId,
      location: args.location,
      mode: args.mode,
      tier: args.tier,
      delta: args.credits,
      reason: 'adjustment',
      expiresAt: args.expiresAt.toISOString(),
      note: args.note,
      createdByStaffId: args.staffId,
    });
  },

  /**
   * A removal: one `adjustment` row against the lot. The caller holds the pool and checked
   * the unspent. THE one removal writer: a hand remove (CRED-U14) and, since P22, a staff
   * refund's removal at its mint, which names the refund (`refund_id`, M5.10). Never a
   * `checkin_event_id`: no refund path writes beside a board verb (P20's link, DECISIONS
   * 253(a)), so the row is the CHECK's NULL case.
   */
  async removeFromLot(
    tx: Tx,
    args: { lot: GrantLot; credits: number; note: string; staffId: string; refundId?: string },
  ): Promise<void> {
    const { lot } = args;
    await tx.insert(creditLedger).values({
      ownerId: lot.ownerId,
      location: lot.location,
      mode: lot.mode,
      tier: lot.tier,
      delta: -args.credits,
      reason: 'adjustment',
      lotId: lot.id,
      note: args.note,
      createdByStaffId: args.staffId,
      ...(args.refundId !== undefined ? { refundId: args.refundId } : {}),
    });
  },

  /**
   * Move a lot's date, and record the move from the locked read, so a lot's dates chain
   * (CRED-U15). The caller holds the pool. `no key update`, not the design's `FOR UPDATE`:
   * a lot is a parent every debit's FK check reaches with `KEY SHARE`, and two moves still
   * serialise, since that strength conflicts with itself (DECISIONS 155(a)).
   */
  async moveLotExpiry(
    tx: Tx,
    args: { lotId: string; to: Date; note: string; staffId: string },
  ): Promise<void> {
    const [locked] = await tx
      .select({ expiresAt: creditLedger.expiresAt })
      .from(creditLedger)
      .where(eq(creditLedger.id, args.lotId))
      .limit(1)
      .for('no key update');
    if (locked?.expiresAt == null) {
      throw new Error(`lot ${args.lotId} lost its date under its own pool lock`);
    }
    const to = args.to.toISOString();
    await tx.update(creditLedger).set({ expiresAt: to }).where(eq(creditLedger.id, args.lotId));
    // Stamped with the clock at the write, after the pool lock, never `now()`: that is the
    // transaction's start, so of two racing edits the one that began first and committed
    // last would read as the older (P18 Opus r1 N1; P20 B1-9). `last_expiry_edit` orders
    // by this stamp.
    await tx.insert(creditLotExpiryEdits).values({
      lotId: args.lotId,
      fromExpiresAt: locked.expiresAt,
      toExpiresAt: to,
      staffId: args.staffId,
      note: args.note,
      createdAt: sql`clock_timestamp()`,
    });
  },

  /**
   * Every slot of one order nothing has paid yet: what the settle's bought lot spends,
   * dates ascending. A slot is one dog on one row; a slot tx1 debited has a debit naming
   * that dog on that row.
   */
  async findUnpaidSlots(
    tx: Tx,
    orderId: string,
  ): Promise<{ bookingId: string; dogId: string; date: string }[]> {
    const result = await tx.execute(sql`
      SELECT b.id AS "bookingId", bd.dog_id AS "dogId",
             (b.scheduled_at AT TIME ZONE 'America/Chicago')::date::text AS date
        FROM bookings b
        JOIN booking_dogs bd ON bd.booking_id = b.id
       WHERE b.order_id = ${orderId}
         AND NOT EXISTS (
           SELECT 1 FROM credit_ledger l
            WHERE l.booking_id = b.id AND l.dog_id = bd.dog_id AND l.reason = 'booking-debit')
       ORDER BY b.scheduled_at, bd.dog_id
    `);
    return result.rows as { bookingId: string; dogId: string; date: string }[];
  },
};

/** One grant row, live or dead: what a hand edit names, and the pool it locks. */
export interface GrantLot extends CreditPool {
  id: string;
}

/**
 * The grant row a staffer named, or nothing for an id that is no grant: a debit, a return
 * to a lot, an unknown id.
 */
export async function findGrantLot(tx: Tx, lotId: string): Promise<GrantLot | undefined> {
  const [row] = await tx
    .select({
      id: creditLedger.id,
      ownerId: creditLedger.ownerId,
      location: creditLedger.location,
      mode: creditLedger.mode,
      tier: creditLedger.tier,
    })
    .from(creditLedger)
    .where(and(eq(creditLedger.id, lotId), gt(creditLedger.delta, 0), isNull(creditLedger.lotId)))
    .limit(1);
  return row;
}

/**
 * The one purchase lot a charge granted (`credit_ledger_purchase_charge_uidx`), or nothing
 * for a charge that granted none: a class or board-and-train charge, or a pack charge that
 * never settled. What a refund's removal and its proposal read (P22).
 */
export async function findPurchaseLotOfCharge(
  runner: Tx | typeof db,
  chargeId: string,
): Promise<GrantLot | undefined> {
  const [row] = await runner
    .select({
      id: creditLedger.id,
      ownerId: creditLedger.ownerId,
      location: creditLedger.location,
      mode: creditLedger.mode,
      tier: creditLedger.tier,
    })
    .from(creditLedger)
    .where(and(eq(creditLedger.chargeId, chargeId), eq(creditLedger.reason, 'purchase')))
    .limit(1);
  return row;
}

/** One lot as staff read it: the row behind `CreditLotDetailWire`, and its pool. A
 *  `cancel-refund` lot is one written before P20 (M5.03); the route reads it as the one
 *  return label (D2). */
export interface LotDetailRow extends CreditPool {
  id: string;
  reason: 'purchase' | 'adjustment' | 'cancel-refund' | 'settlement-return';
  granted: number;
  remaining: number;
  created_at: string;
  expires_at: string;
  live: boolean;
  package_id: string | null;
  charge_id: string | null;
  note: string | null;
  created_by_staff_id: string | null;
  edit_from: string | null;
  edit_to: string | null;
  edit_staff_id: string | null;
  edit_note: string | null;
  edit_at: string | null;
  booked_dates: string[];
}

/**
 * Every lot of one owner, newest first, spent and expired included, narrowed to one pool or
 * one lot when the write asks. `remaining` is the grant plus every allocation, whether or
 * not the lot is live, and `live` is `lot_is_live`, at read. `booked_dates` is one Chicago
 * date per LIVE debit ({@link LIVE_DEBIT_SQL}) on a row still to come: a debit whose credit
 * came back is not a day the lot pays, so a cancelled day is not in it, nor a dog cancelled
 * alone, nor a turn-away, *Didn't come*, unfinished send-home or re-issued check-out on a
 * session that still reads `upcoming` (no board verb writes the row's status).
 */
export async function findLotDetails(
  runner: Tx | typeof db,
  args: { ownerId: string; today: string; pool?: CreditPool; lotId?: string },
): Promise<LotDetailRow[]> {
  const { ownerId, today, pool, lotId } = args;
  const poolClause = pool
    ? sql`AND lot.location = ${pool.location} AND lot.mode = ${pool.mode} AND lot.tier = ${pool.tier}`
    : sql``;
  const lotClause = lotId ? sql`AND lot.id = ${lotId}` : sql``;
  const result = await runner.execute(sql`
    SELECT lot.id, lot.owner_id AS "ownerId", lot.location, lot.mode, lot.tier, lot.reason,
           lot.delta AS granted, (lot.delta + COALESCE(spent.total, 0))::int AS remaining,
           lot.created_at, lot.expires_at, lot_is_live(lot.expires_at) AS live,
           lot.package_id, lot.charge_id, lot.note, lot.created_by_staff_id,
           edit.from_expires_at AS edit_from, edit.to_expires_at AS edit_to,
           edit.staff_id AS edit_staff_id, edit.note AS edit_note, edit.created_at AS edit_at,
           COALESCE(ahead.dates, ARRAY[]::text[]) AS booked_dates
      FROM credit_ledger lot
      LEFT JOIN LATERAL (
        SELECT SUM(a.delta) AS total FROM credit_ledger a WHERE a.lot_id = lot.id
      ) spent ON true
      LEFT JOIN LATERAL (
        SELECT e.from_expires_at, e.to_expires_at, e.staff_id, e.note, e.created_at
          FROM credit_lot_expiry_edits e
         WHERE e.lot_id = lot.id
         ORDER BY e.created_at DESC, e.id DESC
         LIMIT 1
      ) edit ON true
      LEFT JOIN LATERAL (
        SELECT array_agg(day.date ORDER BY day.date) AS dates
          FROM (
            SELECT to_char(b.scheduled_at AT TIME ZONE 'America/Chicago', 'YYYY-MM-DD') AS date
              FROM credit_ledger d
              JOIN bookings b ON b.id = d.booking_id
             WHERE d.lot_id = lot.id
               AND ${LIVE_DEBIT_SQL}
               AND b.status IN ('upcoming', 'payment-pending')
               AND (b.scheduled_at AT TIME ZONE 'America/Chicago')::date >= ${today}::date
          ) day
      ) ahead ON true
     WHERE lot.owner_id = ${ownerId}
       AND lot.delta > 0
       AND lot.lot_id IS NULL
       ${poolClause}
       ${lotClause}
     ORDER BY lot.created_at DESC, lot.id DESC
  `);
  return result.rows as unknown as LotDetailRow[];
}

/** The lot {@link creditLedgerRepository.grantChargeLot} read back. */
export interface GrantedLot extends CreditPool {
  id: string;
  credits: number;
  /** Postgres's timestamptz text, as the raw read returns it. */
  expiresAt: string;
}

/**
 * Where a return of a credit drawn from one of these lots would land at `now` (CRED-U16;
 * design §2.4:2955-2973; contract notes D1): back into that lot, keeping its date, while it
 * can still pay a date after today, which is while it expires after the next Chicago
 * midnight; always at `cred.returned_credit_expiry_months` 0; and always with
 * `cred.expiry_enforced_enabled` off, when no lot's date binds. Otherwise as a fresh lot
 * dated `now` plus that key. The one rule: the return writer
 * (`creditLedgerRepository.refundForBooking`) writes by it under the pool lock, and the
 * cancel sheet's `dog_shares[].return_expires_at` reads by it on `can_cancel`'s clock, so
 * the date she is shown is the date the credit takes (the write reads the lot again).
 *
 * Not `lot_pays_date`: that is the booking's rule, and with
 * `cred.booking_outlives_lot_expiry_enabled` on it lets a lot still alive now pay any
 * later date, because a booked day keeps its credit when the lot dies. A returned credit is
 * unbooked, so a lot dying tonight would take it with it (P21 fix 1, Opus r1 M1): the
 * switch plays no part here.
 */
export interface ReturnPlan {
  /** Back into the lot it drew from (else a fresh one-credit lot). */
  intoLot: boolean;
  /** The date the returned credit carries: the lot's, or the fresh lot's. */
  expiresAt: Date;
}

export async function planReturns(
  runner: Tx | typeof db,
  lotIds: readonly string[],
  now: Date,
): Promise<Map<string, ReturnPlan>> {
  if (lotIds.length === 0) return new Map();
  const { returned_credit_expiry_months: months, expiry_enforced_enabled: enforced } =
    await settingsRepository.credit(runner);
  const result = await runner.execute(sql`
    SELECT lot.id, lot.expires_at AS "expiresAt",
           lot.expires_at > ((${bucketChicagoToday(now)}::date + 1)::timestamp
                             AT TIME ZONE 'America/Chicago') AS "paysAfterToday"
      FROM credit_ledger lot
     WHERE lot.id IN (SELECT unnest(string_to_array(${lotIds.join(',')}, ',')::uuid[]))
  `);
  const plans = new Map<string, ReturnPlan>();
  for (const row of result.rows as {
    id: string;
    expiresAt: string | null;
    paysAfterToday: boolean | null;
  }[]) {
    if (row.expiresAt === null) throw new Error(`lot ${row.id} has no date for a return to keep`);
    const intoLot = months === 0 || !enforced || row.paysAfterToday === true;
    plans.set(row.id, {
      intoLot,
      expiresAt: intoLot ? pgTimestampToDate(row.expiresAt) : addChicagoMonths(now, months),
    });
  }
  return plans;
}

/** Every live `booking-debit` ({@link LIVE_DEBIT_SQL}) matching `where` (alias `d`), newest
 *  first. */
async function liveDebitsWhere(
  runner: Tx | typeof db,
  where: SQL,
): Promise<BookingDebitForRefund[]> {
  const result = await runner.execute(sql`
    SELECT d.id, d.booking_id, d.owner_id, d.dog_id, d.mode, d.location, d.tier, d.lot_id
      FROM credit_ledger d
     WHERE ${where} AND ${LIVE_DEBIT_SQL}
     ORDER BY d.created_at DESC, d.id DESC
  `);
  return (
    result.rows as {
      id: string;
      booking_id: string;
      owner_id: string;
      dog_id: string | null;
      mode: BookingMode;
      location: LocationKey;
      tier: CreditTier;
      lot_id: string;
    }[]
  ).map((r) => ({
    id: r.id,
    bookingId: r.booking_id,
    ownerId: r.owner_id,
    dogId: r.dog_id,
    mode: r.mode,
    location: r.location,
    tier: r.tier,
    lotId: r.lot_id,
  }));
}

/** The ledger row one check-in event's transaction wrote for its share. */
export interface EventLedgerRow {
  id: string;
  reason: 'booking-debit' | 'settlement-return';
  lotId: string | null;
  ownerId: string;
  location: LocationKey;
  mode: BookingMode;
  tier: CreditTier;
}

/**
 * What one check-in event's transaction wrote to the ledger: the row that names it in
 * `checkin_event_id` (M5.10's link; a re-check-in's re-debit, a ticked check-out's or a
 * settling verb's return). At most one, by `credit_ledger_checkin_event_uidx`. Never
 * inferred from `created_at`, which is the transaction's start and display only
 * (designs/p20-event-ledger-link.md §1, Fable L1).
 */
export async function findWrittenByEvent(tx: Tx, eventId: string): Promise<EventLedgerRow[]> {
  const result = await tx.execute(sql`
    SELECT id, reason::text AS reason, lot_id AS "lotId", owner_id AS "ownerId", location,
           mode, tier
      FROM credit_ledger
     WHERE checkin_event_id = ${eventId}
  `);
  return result.rows as unknown as EventLedgerRow[];
}

/**
 * The credits each event's own transaction returned, on these bookings: every return
 * that names its event, summed by that event. What `CheckinEventWire.settlement
 * .returned_credits` reports (D15), never a recomputation from today's fractions.
 */
export async function findReturnsByEvent(
  runner: Tx | typeof db,
  bookingIds: readonly string[],
): Promise<{ eventId: string; credits: number }[]> {
  if (bookingIds.length === 0) return [];
  const result = await runner.execute(sql`
    SELECT checkin_event_id AS "eventId", sum(delta)::int AS credits
      FROM credit_ledger
     WHERE booking_id IN (SELECT unnest(string_to_array(${bookingIds.join(',')}, ',')::uuid[]))
       AND reason = 'settlement-return' AND checkin_event_id IS NOT NULL
     GROUP BY checkin_event_id
  `);
  return result.rows as { eventId: string; credits: number }[];
}

/**
 * Where a return landed, read after the write, for the owner's notice (§2.9's credit
 * line): its own lot (the debit's, or the fresh one-credit lot it is), that lot's date,
 * and whether that lot counts now. `live` false is the one case a credit lands dead:
 * `cred.returned_credit_expiry_months` 0 and a lot already past its date.
 */
export interface ReturnLanding {
  lotId: string;
  location: LocationKey;
  mode: BookingMode;
  expiresAt: string;
  live: boolean;
}

export async function findReturnLanding(
  runner: Tx | typeof db,
  returnId: string,
): Promise<ReturnLanding> {
  const result = await runner.execute(sql`
    SELECT lot.id AS "lotId", lot.location, lot.mode, lot.expires_at AS "expiresAt",
           lot_is_live(lot.expires_at) AS live
      FROM credit_ledger r
      JOIN credit_ledger lot ON lot.id = COALESCE(r.lot_id, r.id)
     WHERE r.id = ${returnId}
  `);
  const row = result.rows[0] as ReturnLanding | undefined;
  if (row === undefined) throw new Error(`return ${returnId} has no lot to land in`);
  return row;
}

/** One live `booking-debit` and the lot it drew from, for the return. */
export interface BookingDebitForRefund {
  /** The debit's own id: what the return names in `reverses_entry_id`. */
  id: string;
  bookingId: string;
  ownerId: string;
  /** The dog served. */
  dogId: string | null;
  mode: BookingMode;
  location: LocationKey;
  tier: CreditTier;
  lotId: string;
}
