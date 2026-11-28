import { and, eq, sql } from 'drizzle-orm';
import type { db } from '../db/client.js';
import { lockCharge, lockPools } from '../db/locks.js';
import { bookingsRepository, type BookingFullRow } from '../db/repositories/bookingsRepository.js';
import { chargesRepository } from '../db/repositories/chargesRepository.js';
import { checkinEventsRepository } from '../db/repositories/checkinEventsRepository.js';
import { creditLedgerRepository } from '../db/repositories/creditLedgerRepository.js';
import { dogs } from '../db/schema/schema.js';
import { live } from '../db/softExpire.js';
import type { Tx } from '../db/tx.js';
import type { LocationKey } from './bookingWire.js';
import { cancelOneDogInTx } from './cancelBookingService.js';
import { bucketChicagoToday } from './chicagoDate.js';
import type { EngineLog } from './confirmCharge.js';
import { dayHasEnded, pickupCloseByCampus, sessionDate, statesByDog } from './dayCancel.js';
import { ApiError } from './errors.js';

/**
 * Her #43 (wire 9.3.0-pre.2; designs/alumni-leftover-days.md §2; build DECISIONS 788, 789,
 * 1061): the save that records a dog's fifth course is the became-alumni moment, and at that
 * moment her leftover day-school days cancel, each through the ordinary staff one-dog cancel
 * (`cancelOneDogInTx`), inside the record's own transaction. Each credit comes back as on any
 * cancel, into the lot it drew from, in the family's pool. No money moves: "Refund unused" is
 * the desk's existing refund road, offered where `daySchoolUnusable` says no dog can use them.
 *
 * **The lock order** (`db/locks.ts`): the caller holds the claim and the advisory `dog:` key
 * (`withDogLocks`), which serialises the record against every booking creation for her and
 * against a second record. This then takes the engine charges of her candidate days' orders,
 * ascending; then their booking rows, ascending; then the caller's step takes the dog row
 * (`lockForAlumniUpdate`, `FOR NO KEY UPDATE`); then the pools, once, sorted. The board's verbs
 * take booking row → dog row, so a check-in of her today day and the record queue on the
 * booking row and never cross (`checkin-lock-order.test.ts`, B10). Every lock the one-dog
 * cancel then asks for is already held, and row locks and advisory transaction locks are
 * re-entrant, so any refusal it raises here is a defect: it is a 500, never a 4xx.
 *
 * Any later road that makes a dog alumni (ALUM-U04's hand grant, LG9's rewrite) calls this.
 */

export interface AlumniLeftoverResult {
  /** The days it cancelled: internal, never wire (the record's 201 keeps its shape). */
  cancelled: { bookingId: string; date: string; location: LocationKey | null }[];
  /** The campuses whose availability the cancels freed, for the caller's cache wipe. */
  locations: LocationKey[];
}

const NOTHING: AlumniLeftoverResult = { cancelled: [], locations: [] };

/** The 409 a day waiting on a card payment answers (§2.4 step 3, §9 D8). Nothing is written. */
export function paymentPendingMessage(dogName: string): string {
  return `${dogName} has a day-school day waiting on a card payment. Save this again in a few minutes.`;
}

/** Her days' quote, in its two forms (§2.3; no closing period: `cancellationBody` adds it). */
export function alumniCancelReason(dogName: string, anotherDogCanUseThem: boolean): string {
  return anotherDogCanUseThem
    ? `${dogName} is alumni now`
    : `${dogName} is alumni now. Message us about your unused days`;
}

/**
 * §2.4 steps 3 and 6 around the caller's step 4-5 (`recordAndFlip`: the dog row lock, the
 * level, and `markAlumni`'s flip). `willFlip` is the caller's plain read under `dog:`: she is
 * not alumni and this save completes her five courses.
 *
 * `ownerId` is `null` for a staff-owned dog (fix 1, DECISIONS 1182). She has no family, so no
 * pool a credit could go back to, and no booking road books her (both booking routes require
 * an owner): her level is recorded and she flips like any dog, nothing of hers is read for a
 * cancel, and nothing is cancelled.
 */
export async function cancelAlumniLeftoverDaysInTx(
  tx: Tx,
  args: {
    dogId: string;
    dogName: string;
    ownerId: string | null;
    willFlip: boolean;
    now: Date;
    log: EngineLog;
  },
  recordAndFlip: () => Promise<boolean>,
): Promise<AlumniLeftoverResult> {
  const { dogId, dogName, ownerId, willFlip, now, log } = args;
  const today = bucketChicagoToday(now);
  // Her days cancel only when she will flip and has a family to return their credits to.
  const sweep = willFlip && ownerId !== null;

  // Step 3: her candidate days' charges, then their rows, each family ascending.
  const locked: BookingFullRow[] = [];
  if (sweep) {
    const candidates = await bookingsRepository.findDaySchoolSharesFrom(tx, {
      dogId,
      fromDate: today,
    });
    const chargeIds = new Set<string>();
    for (const orderId of new Set(candidates.map((c) => c.orderId))) {
      if (orderId === null) continue;
      const charge = await chargesRepository.findEngineByOrderId(tx, orderId);
      if (charge !== undefined) chargeIds.add(charge.id);
    }
    for (const chargeId of [...chargeIds].sort()) await lockCharge(tx, chargeId);
    for (const { bookingId } of candidates) {
      const row = await bookingsRepository.lockById(tx, bookingId);
      if (row !== undefined) locked.push(row);
    }
    // A pending row cancels only as its whole order, after asking Stripe with no transaction
    // open (`cancelBookingService.ts`, R5): the record cannot, so it refuses and writes nothing.
    if (locked.some((row) => row.status === 'payment-pending')) {
      throw new ApiError('conflict', paymentPendingMessage(dogName));
    }
  }

  // Steps 4-5: the caller's.
  const flipped = await recordAndFlip();
  if (flipped && !willFlip) {
    // Only a POST adds a level, and POSTs serialise on `dog:`: the plain read cannot miss one.
    throw new Error(`alumni record: dog ${dogId} became alumni on a save that read she would not`);
  }
  // A concurrent un-record won the race: nothing flipped, nothing cancels. A staff-owned dog
  // flipped, and nothing of hers cancels.
  if (!flipped || !sweep) return NOTHING;

  // Step 6: §2.2's filter, on reads made under the locks.
  const ids = locked.map((row) => row.id);
  const [pickupClose, events, shares] = await Promise.all([
    pickupCloseByCampus(tx),
    checkinEventsRepository.findForBookings(tx, ids),
    bookingsRepository.findSharesByBookingIds(tx, ids),
  ]);
  const eligible = locked.filter(
    (row) =>
      row.status === 'upcoming' &&
      row.expiredAt === null &&
      sessionDate(row.scheduledAt) >= today &&
      !dayHasEnded(row, pickupClose, now) &&
      shares.some((s) => s.bookingId === row.id && s.dogId === dogId && s.expiredAt === null) &&
      (statesByDog(events.filter((e) => e.bookingId === row.id)).get(dogId) ?? 'expected') ===
        'expected',
  );
  if (eligible.length === 0) return NOTHING;

  // The pools once, over every eligible debit's pool (two `lockPools` calls are two orders).
  const debits = [];
  for (const row of eligible) {
    debits.push(...(await creditLedgerRepository.findLiveDebits(tx, { bookingId: row.id, dogId })));
  }
  await lockPools(tx, debits);

  // Read after the flip: a concurrent change to another dog can only pick the other sentence,
  // which moves no credit and no money.
  const reason = alumniCancelReason(dogName, await anotherDogCanUseDaySchool(tx, ownerId));
  const cancelled: AlumniLeftoverResult['cancelled'] = [];
  for (const row of eligible) {
    try {
      await cancelOneDogInTx(tx, {
        id: row.id,
        dogId,
        requireOwnerId: null,
        who: { by: 'staff', reason },
        now,
        log,
      });
    } catch (error) {
      if (error instanceof ApiError) {
        throw new Error(
          `alumni record: the one-dog cancel of booking ${row.id} refused (${error.code}) a share the filter read under the same locks`,
          { cause: error },
        );
      }
      throw error;
    }
    cancelled.push({
      bookingId: row.id,
      date: sessionDate(row.scheduledAt),
      location: row.location,
    });
  }
  const locations = [
    ...new Set(cancelled.map((c) => c.location).filter((l): l is LocationKey => l !== null)),
  ];
  return { cancelled, locations };
}

/** Does the account hold a live dog that is not alumni (one who could book day school)? */
async function anotherDogCanUseDaySchool(tx: Tx, ownerId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: dogs.id })
    .from(dogs)
    .where(and(eq(dogs.ownerId, ownerId), eq(dogs.isAlumni, false), live(dogs)))
    .limit(1);
  return row !== undefined;
}

/**
 * THE one read of `StaffOwnerCreditsWire.day_school_unusable` (§1.1 item 2, §2.5): day-school
 * credits no dog of the family can spend. Present when no live dog of the account is not
 * alumni (every live dog is alumni, or none is live) AND a live lot of an
 * `(owner, *, 'school', 'regular')` pool has credits left; then it names the live alumni dogs,
 * sorted by name. Read live each time, never stored (§6 alt 6). The legacy alumni-tier
 * day-school lots are not counted: no one books from them. One query.
 */
export async function daySchoolUnusable(
  runner: Tx | typeof db,
  args: { ownerId: string },
): Promise<{ alumni_dogs: { id: string; name: string }[] } | undefined> {
  const { ownerId } = args;
  const result = await runner.execute(sql`
    SELECT
      NOT EXISTS (
        SELECT 1 FROM dogs d
         WHERE d.owner_id = ${ownerId} AND d.expired_at IS NULL AND NOT d.is_alumni
      ) AS no_school_dog,
      EXISTS (
        SELECT 1 FROM credit_ledger lot
         WHERE lot.owner_id = ${ownerId} AND lot.delta > 0 AND lot.lot_id IS NULL
           AND lot.mode = 'school' AND lot.tier = 'regular'
           AND lot_is_live(lot.expires_at)
           AND lot.delta + COALESCE(
                 (SELECT SUM(a.delta) FROM credit_ledger a WHERE a.lot_id = lot.id), 0) > 0
      ) AS school_left,
      COALESCE(
        (SELECT json_agg(json_build_object('id', d.id, 'name', d.name) ORDER BY d.name, d.id)
           FROM dogs d
          WHERE d.owner_id = ${ownerId} AND d.expired_at IS NULL AND d.is_alumni),
        '[]'::json
      ) AS alumni_dogs
  `);
  const row = result.rows[0] as
    | { no_school_dog: boolean; school_left: boolean; alumni_dogs: { id: string; name: string }[] }
    | undefined;
  if (row === undefined || !row.no_school_dog || !row.school_left) return undefined;
  return { alumni_dogs: row.alumni_dogs };
}
