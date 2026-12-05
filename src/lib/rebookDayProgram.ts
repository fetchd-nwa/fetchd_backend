import { sql } from 'drizzle-orm';
import {
  BOOKING_MODES,
  CREDIT_TIERS,
  LOCATIONS,
  type BookingWire,
  type CreditMoveWire,
  type DogCreditPlanWire,
  type LocationKey,
} from '../contracts/wire.js';
import {
  lockCharge,
  lockPools,
  withCapacityLocksAcross,
  withDogLocks,
} from '../db/locks.js';
import { bookingsRepository, type BookingFullRow } from '../db/repositories/bookingsRepository.js';
import { chargesRepository } from '../db/repositories/chargesRepository.js';
import { creditLedgerRepository } from '../db/repositories/creditLedgerRepository.js';
import { dogsRepository } from '../db/repositories/dogsRepository.js';
import { ownersRepository } from '../db/repositories/ownersRepository.js';
import type { Tx } from '../db/tx.js';
import { cancelUpcomingInTx } from './cancelUpcomingDay.js';
import type { EngineLog } from './confirmCharge.js';
import {
  capacityCellKey,
  createDayProgramOrder,
  type DayProgramOrderResult,
} from './createDayProgramOrder.js';
import type { ValidatedBookingOrder, ValidatedOrderPart } from './dayBookingBody.js';
import { isDayProgram, refuseDayCancel, sessionDate } from './dayCancel.js';
import { ApiError } from './errors.js';
import { orderPlanPools } from './orderCreditPlan.js';
import { noticeStaffRebooked, rebookReason, type RebookChange } from './staffBookingNotices.js';
import { wireManyBookings } from './wireManyBookings.js';

/**
 * `POST /staff/bookings/:id/rebook` and its check (O-STAFF-BOOK, items 85 and 60;
 * designs/o-staff-book.md §2.8, adopting staff-booking-on-behalf.md §9.3): change ONE upcoming
 * day-school or day-care session as cancel plus book, in ONE transaction. Every credit goes back
 * through the one return writer and the new day is paid by her plan, so the credits are exactly
 * her own cancel then rebook (CXL-41). Any refusal rolls everything back: the old session, its
 * debits and its reminders stand. The family is the old row's `owner_id`, never the body or the
 * caller.
 *
 * DEADLOCK ORDER MATTERS (`db/locks.ts`). Every lock before every write:
 *   1. A plain read of the old row and its live shares: 404, 422 not a day row, 422 a body dog
 *      not live on it. It names the lock sets (shares only shrink; no route moves a session).
 *   2. `withDogLocks` over the old live dogs (the body's are a subset).
 *   3. `withCapacityLocksAcross` over the old cell and the new cell.
 *   4. The old order's engine charge, if it has one (`lockCharge`), as the cancel does.
 *   5. The old booking row `FOR UPDATE` (`lockById`); then, before any write: 404 (expired, or
 *      the family's account expired since), 409 `conflict` (cancelled), 409 `payment_pending`,
 *      `refuseDayCancel` (409 `session_ended`, 409 `session_checked_in`), 422 the body's dogs
 *      are not the live dogs, 422 nothing changed.
 *   6. The new part's dog rows `FOR SHARE`, ascending (`alumniAmong`).
 *   7. ONE `lockPools` over the old debits' pools and both tiers of the new part's campus and
 *      program (`orderPlanPools`, the plan's own set).
 * Then the writes: `cancelUpcomingInTx` (no `booking-cancelled` row: her one notice is the
 * change's), then her order core with `bookedBy` staff (the old session's stamps carried in
 * `rebookOf`; its same cell, if it keeps day and campus), whose every lock this transaction
 * already holds; then `credit_moves`, read after both writes; then her notice in a savepoint.
 */

export interface RebookResult {
  ownerId: string;
  /** The old session, cancelled, for the staff reader. */
  cancelled: BookingWire;
  /** The old and new campuses: the route drops both `avail:` caches. */
  locations: LocationKey[];
  core: DayProgramOrderResult;
  returned: DogCreditPlanWire[];
  creditMoves: CreditMoveWire[];
  familyTold: boolean;
}

/** `credit_moves` (designs/o-staff-book.md §2.8, r3 L3, N2): read after both writes. */
async function readCreditMoves(
  tx: Tx,
  args: { returnIds: readonly string[]; newSessionId: string },
): Promise<CreditMoveWire[]> {
  const result = await tx.execute(sql`
    SELECT m.location, m.mode::text AS mode, m.tier,
           to_char(lot.expires_at AT TIME ZONE 'America/Chicago', 'YYYY-MM-DD') AS expires_on,
           lot_is_live(lot.expires_at) AS live, sum(m.sign)::int AS count
      FROM (SELECT r.id, r.location, r.mode, r.tier, COALESCE(r.lot_id, r.id) AS lot_id, 1 AS sign
              FROM credit_ledger r
             WHERE r.id IN (SELECT unnest(string_to_array(${args.returnIds.join(',')}, ',')::uuid[]))
            UNION ALL
            SELECT d.id, d.location, d.mode, d.tier, d.lot_id, -1
              FROM credit_ledger d
             WHERE d.booking_id = ${args.newSessionId} AND d.reason = 'booking-debit') m
      JOIN credit_ledger lot ON lot.id = m.lot_id
     GROUP BY 1, 2, 3, 4, 5
    HAVING sum(m.sign) <> 0`);
  const rows = result.rows as unknown as CreditMoveWire[];
  const rank = <T>(list: readonly T[], value: T): number => list.indexOf(value);
  return [...rows]
    .map((row) => ({
      location: row.location,
      mode: row.mode,
      tier: row.tier,
      count: row.count,
      expires_on: row.expires_on,
      live: row.live,
    }))
    .sort(
      (a, b) =>
        Number(b.count > 0) - Number(a.count > 0) ||
        rank(LOCATIONS, a.location) - rank(LOCATIONS, b.location) ||
        rank(BOOKING_MODES, a.mode) - rank(BOOKING_MODES, b.mode) ||
        rank(CREDIT_TIERS, a.tier) - rank(CREDIT_TIERS, b.tier) ||
        a.expires_on.localeCompare(b.expires_on),
    );
}

/** What the old session gave back, per dog and pool, in the old session's dog order. */
async function readReturned(
  tx: Tx,
  returnIds: readonly string[],
  dogOrder: readonly string[],
): Promise<DogCreditPlanWire[]> {
  if (returnIds.length === 0) return [];
  const result = await tx.execute(sql`
    SELECT dog_id::text AS dog_id, location, mode::text AS mode, tier, count(*)::int AS count
      FROM credit_ledger
     WHERE id IN (SELECT unnest(string_to_array(${returnIds.join(',')}, ',')::uuid[]))
     GROUP BY dog_id, location, mode, tier`);
  const rows = result.rows as unknown as DogCreditPlanWire[];
  const rank = <T>(list: readonly T[], value: T): number => list.indexOf(value);
  return [...rows].sort(
    (a, b) =>
      rank(dogOrder, a.dog_id) - rank(dogOrder, b.dog_id) ||
      rank(LOCATIONS, a.location) - rank(LOCATIONS, b.location) ||
      rank(BOOKING_MODES, a.mode) - rank(BOOKING_MODES, b.mode) ||
      rank(CREDIT_TIERS, a.tier) - rank(CREDIT_TIERS, b.tier),
  );
}

function notFound(id: string): ApiError {
  return new ApiError('not_found', `booking ${id} not found`);
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  return left.size === new Set(b).size && b.every((id) => left.has(id));
}

export async function rebookDayProgram(
  tx: Tx,
  args: {
    bookingId: string;
    /** The caller: the changer, written on the new debits and as an overrider. */
    staffId: string;
    /** The validated body: exactly one part of exactly one date (the route's 422s). */
    order: ValidatedBookingOrder;
    /** The cells an owner or manager listed (`capacityCellKey`); at most the part's own. */
    overrideCells: ReadonlySet<string>;
    reason?: string;
    now: Date;
    log: EngineLog;
  },
): Promise<RebookResult> {
  const id = args.bookingId;
  const part: ValidatedOrderPart | undefined = args.order.parts[0];
  const newDate = part?.sortedDates[0];
  if (part === undefined || newDate === undefined || args.order.parts.length !== 1) {
    throw new Error('rebookDayProgram: the route passes exactly one part of one date');
  }

  // 1. The plain read: the lock sets, and the refusals that need no lock.
  const seen = await bookingsRepository.findFullByIdInTx(tx, id);
  if (seen === undefined || seen.expiredAt !== null) throw notFound(id);
  if (!isDayProgram(seen.category) || seen.location === null) {
    throw new ApiError(
      'invalid_payload',
      `booking ${id} is a ${seen.category}: only a day-school or day-care session can be changed here`,
    );
  }
  const seenLive = (await bookingsRepository.findSharesByBookingIds(tx, [id]))
    .filter((share) => share.expiredAt === null)
    .map((share) => share.dogId);
  const stranger = part.allDogIds.find((dogId) => !seenLive.includes(dogId));
  if (stranger !== undefined) {
    throw new ApiError('invalid_payload', `dog ${stranger} is not on booking ${id}`);
  }
  const oldCell = { location: seen.location, date: sessionDate(seen.scheduledAt) };
  const newCell = { location: part.location, date: newDate };

  // 2-3. The dog locks, then both cells' capacity locks.
  return withDogLocks(tx, [...new Set([...seenLive, ...part.allDogIds])], () =>
    withCapacityLocksAcross(tx, [oldCell, newCell], async () => {
      // 4. The old order's engine charge, as the cancel takes it.
      if (seen.orderId !== null) {
        const charge = await chargesRepository.findEngineByOrderId(tx, seen.orderId);
        if (charge !== undefined) await lockCharge(tx, charge.id);
      }

      // 5. The old row, and every refusal before any write.
      const row = await bookingsRepository.lockById(tx, id);
      if (row === undefined || row.expiredAt !== null) throw notFound(id);
      if (!(await ownersRepository.existsLive(tx, row.ownerId))) throw notFound(id);
      if (row.status === 'cancelled') {
        throw new ApiError('conflict', `booking ${id} is already cancelled`);
      }
      if (row.status === 'payment-pending') {
        throw new ApiError(
          'payment_pending',
          `booking ${id} waits on its top-up's charge: cancel the whole order from Pending payments`,
        );
      }
      const liveDogIds = await refuseDayCancel(tx, row, args.now);
      if (!sameSet(liveDogIds, part.allDogIds)) {
        throw new ApiError(
          'invalid_payload',
          `the part's dogs must be exactly the dogs on booking ${id}: change one dog by cancelling it`,
        );
      }
      const change = await changeOf(tx, row, part, newDate);
      if (change === undefined) {
        throw new ApiError(
          'invalid_payload',
          `nothing changed: pick a new day, campus, program or after-school for booking ${id}`,
        );
      }

      // 6. The new part's dog rows, FOR SHARE (the core re-reads them under this lock).
      await dogsRepository.alumniAmong(tx, args.order.dogOrder);

      // 7. ONE pool call: the old debits' pools and the new part's, before any write.
      const oldDebits = await creditLedgerRepository.findLiveDebits(tx, { bookingId: id });
      await lockPools(tx, [...oldDebits, ...orderPlanPools(row.ownerId, args.order.parts)]);

      // The writes: the cancel, then her core for the new part.
      if (!isDayProgram(row.category)) throw new Error(`booking ${id} changed category under its lock`);
      const from: RebookChange['from'] = {
        category: row.category,
        location: oldCell.location,
        date: oldCell.date,
      };
      const to: RebookChange['to'] = { category: part.category, location: part.location, date: newDate };
      const returned = await cancelUpcomingInTx(tx, {
        row,
        liveDogIds,
        cancelledBy: 'staff',
        cancelReason: rebookReason({ dogNames: [], from, to, ticks: [] }, args.reason),
        notify: false,
        now: args.now,
        log: args.log,
      });
      const sameCell =
        capacityCellKey(oldCell.location, oldCell.date) ===
        capacityCellKey(newCell.location, newCell.date)
          ? capacityCellKey(newCell.location, newCell.date)
          : undefined;
      const core = await createDayProgramOrder(tx, {
        ownerId: row.ownerId,
        order: args.order,
        now: args.now,
        bookedBy: {
          kind: 'staff',
          staffId: args.staffId,
          overrideCells: args.overrideCells,
          ...(sameCell !== undefined ? { sameCell } : {}),
          rebookOf: {
            bookedByStaffId: row.bookedByStaffId,
            overCapacity: row.overCapacity,
            overCapacityByStaffId: row.overCapacityByStaffId,
          },
        },
      });
      const newSession = core.sessions[0];
      if (newSession === undefined) throw new Error('rebookDayProgram: the core booked no session');

      const returnIds = returned.map((r) => r.returnId);
      const creditMoves = await readCreditMoves(tx, { returnIds, newSessionId: newSession.id });
      const notice = await noticeStaffRebooked(tx, {
        oldBookingId: id,
        ownerId: row.ownerId,
        newSessionId: newSession.id,
        dogIds: change.dogIds,
        from,
        to,
        ticks: change.ticks,
        moves: creditMoves,
        ...(args.reason !== undefined ? { reason: args.reason } : {}),
        log: args.log,
      });

      const cancelledRow = await bookingsRepository.findFullByIdInTx(tx, id);
      if (cancelledRow === undefined) throw new Error(`booking ${id} vanished inside its rebook`);
      const [cancelled] = await wireManyBookings([cancelledRow], {
        now: args.now,
        viewer: 'staff',
        runner: tx,
      });
      if (cancelled === undefined) throw new Error(`booking ${id} wired to nothing`);
      return {
        ownerId: row.ownerId,
        cancelled,
        locations: [...new Set([oldCell.location, newCell.location])],
        core,
        returned: await readReturned(tx, returnIds, change.dogIds),
        creditMoves,
        familyTold: notice.queued,
      };
    }),
  );
}

/**
 * What the part changes against the old session, or `undefined` when it changes none of the day,
 * the campus, the program or a dog's after-school tick. `dogIds` are the session's live dogs,
 * lead first; `ticks` each dog whose tick changed (a day-care session stays for none).
 */
async function changeOf(
  tx: Tx,
  row: BookingFullRow,
  part: ValidatedOrderPart,
  newDate: string,
): Promise<{ dogIds: string[]; ticks: { dogId: string; stays: boolean }[] } | undefined> {
  const shares = (await bookingsRepository.findSharesByBookingIds(tx, [row.id])).filter(
    (share) => share.expiredAt === null,
  );
  const dogIds = [
    ...shares.filter((share) => share.isLead).map((share) => share.dogId),
    ...shares.filter((share) => !share.isLead).map((share) => share.dogId),
  ];
  const ticks = shares
    .map((share) => ({
      dogId: share.dogId,
      was: share.afterSchool,
      stays: part.afterSchool.get(share.dogId)?.has(newDate) ?? false,
    }))
    .filter((tick) => tick.was !== tick.stays)
    .sort((a, b) => dogIds.indexOf(a.dogId) - dogIds.indexOf(b.dogId))
    .map(({ dogId, stays }) => ({ dogId, stays }));
  const unchanged =
    row.category === part.category &&
    row.location === part.location &&
    sessionDate(row.scheduledAt) === newDate &&
    ticks.length === 0;
  return unchanged ? undefined : { dogIds, ticks };
}
