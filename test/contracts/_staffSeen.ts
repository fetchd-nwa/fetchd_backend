import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { inArray, sql } from 'drizzle-orm';
import type { Principal } from '../../src/auth/principal.js';
import {
  LOCATIONS,
  STAFF_SEEN_SCREENS,
  type LocationKey,
  type PostStaffSeenResponse,
  type StaffBellCountsWire,
  type StaffBellWire,
  type StaffSeenScreen,
} from '../../src/contracts/wire.js';
import { db } from '../../src/db/client.js';
import { bookingDogs, bookings, idempotencyKeys, orders } from '../../src/db/schema/schema.js';
import { registerStaffSeenRoute } from '../../src/routes/staffSeen.js';
import { FIXTURE_IDS, FIXTURE_NOW } from './_fixture.js';
import {
  FIXTURE_MANAGER_PRINCIPAL,
  FIXTURE_OWNER_ROLE_PRINCIPAL,
  FIXTURE_STAFF_PRINCIPAL,
  makeContractApp,
} from './_harness.js';
import { getJson, staffApp } from './_messaging.js';

/**
 * What the O-PORTAL-BADGES suites share (her #132; designs/o-portal-badges.md §3, §5, §6): the
 * bell as each staffer reads it, a look at a screen (`POST /staff/seen`), the stored marks, and
 * bookings planted as a road leaves them. `created_at` and the marks are the database's clock, so
 * `lookedJustNow` before a test makes every booking already on file old for every staffer, and
 * what the test books after it is counted exactly.
 */

export const AMBER = FIXTURE_MANAGER_PRINCIPAL as Extract<Principal, { kind: 'staff' }>;
export const SHANTHI = FIXTURE_OWNER_ROLE_PRINCIPAL as Extract<Principal, { kind: 'staff' }>;
export const DONAVAN = FIXTURE_STAFF_PRINCIPAL as Extract<Principal, { kind: 'staff' }>;

/** Every key a look in these suites sends starts so; `clearSeen` takes them (staff keys hold no owner). */
const KEY_PREFIX = 'seen-';
export const seenKey = (): string => `${KEY_PREFIX}${randomUUID()}`;

export async function bellOf(principal: Principal): Promise<StaffBellWire> {
  return getJson<StaffBellWire>(staffApp(principal), '/staff/notifications/summary');
}

/** The three `new_*` counts as `[bookings, lodging, lessons]`. */
export function newOf(counts: StaffBellCountsWire | undefined): (number | undefined)[] {
  return [counts?.new_bookings, counts?.new_lodging, counts?.new_lessons];
}

/** A staffer's `new_*` counts at each campus and over both, each `[bookings, lodging, lessons]`. */
export async function newFor(
  principal: Principal,
): Promise<Record<'fayetteville' | 'bentonville' | 'all', (number | undefined)[]>> {
  const bell = await bellOf(principal);
  return {
    fayetteville: newOf(bell.by_location.fayetteville),
    bentonville: newOf(bell.by_location.bentonville),
    all: newOf(bell.all),
  };
}

/** `POST /staff/seen`; `key: null` sends none, `now` is the app's clock (never the marks'). */
export function postSeen(
  principal: Principal,
  body: unknown,
  opts: { key?: string | null; now?: () => Date } = {},
) {
  const { app, authenticate } = makeContractApp(principal);
  registerStaffSeenRoute(app, { authenticate, now: opts.now ?? FIXTURE_NOW });
  const key = opts.key === undefined ? seenKey() : opts.key;
  return app.inject({
    method: 'POST',
    url: '/staff/seen',
    headers: key === null ? {} : { 'idempotency-key': key },
    payload: body as Record<string, unknown>,
  });
}

/** One look, answered 200. */
export async function look(
  principal: Principal,
  screen: StaffSeenScreen,
  locations: readonly LocationKey[],
  opts: { key?: string; now?: () => Date } = {},
): Promise<PostStaffSeenResponse> {
  const res = await postSeen(principal, { screen, locations }, opts);
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body) as PostStaffSeenResponse;
}

/** A staffer's marks, `screen/location` → the stored instant to the microsecond. */
export async function marksOf(staffId: string): Promise<Record<string, string>> {
  const { rows } = await db.execute<{ slot: string; at: string }>(sql`
    SELECT screen || '/' || location AS slot, seen_at::text AS at
      FROM staff_seen WHERE staff_id = ${staffId} ORDER BY 1`);
  return Object.fromEntries(rows.map((r) => [r.slot, r.at]));
}

/** Every live staffer has just looked at every screen, both campuses: nothing on file is new. */
export async function lookedJustNow(): Promise<void> {
  await db.execute(sql`DELETE FROM staff_seen`);
  await db.execute(sql`
    INSERT INTO staff_seen (staff_id, screen, location)
    SELECT s.id, screen, location
      FROM staff s
     CROSS JOIN unnest(string_to_array(${STAFF_SEEN_SCREENS.join(',')}, ',')) AS screen
     CROSS JOIN unnest(string_to_array(${LOCATIONS.join(',')}, ',')) AS location
     WHERE s.expired_at IS NULL AND NOT s.is_system_account`);
}

const planted: { bookings: string[]; orders: string[] } = { bookings: [], orders: [] };

/** An `orders` row for the fixture family. */
export async function plantOrder(id: string = randomUUID()): Promise<string> {
  await db.insert(orders).values({ id, ownerId: FIXTURE_IDS.ownerId });
  planted.orders.push(id);
  return id;
}

/** A booking of the fixture family's as a road leaves it: made by the family unless `madeBy`. */
export async function plant(args: {
  category:
    | 'day-school'
    | 'day-care'
    | 'boarding'
    | 'private-lesson'
    | 'board-and-train'
    | 'group-class';
  location: LocationKey | null;
  orderId?: string;
  scheduledAt?: string;
  status?: 'cancelled' | 'payment-pending';
  source?: 'gingr' | 'seed';
  expired?: boolean;
  madeBy?: string;
  /** Its `created_at`, else the database's `now()`. */
  createdAt?: string;
}): Promise<string> {
  const id = randomUUID();
  const scheduledAt = args.scheduledAt ?? '2026-06-02T12:30:00.000Z';
  const stay = args.category === 'boarding' || args.category === 'board-and-train';
  await db.insert(bookings).values({
    id,
    ownerId: FIXTURE_IDS.ownerId,
    leadDogId: FIXTURE_IDS.dog1Id,
    category: args.category,
    scheduledAt,
    location: args.location,
    ...(stay ? { dropoffAt: scheduledAt, pickupAt: '2026-08-01T20:00:00.000Z' } : {}),
    ...(args.category === 'group-class' ? { cohortId: FIXTURE_IDS.cohortPuppyId } : {}),
    ...(args.orderId !== undefined ? { orderId: args.orderId } : {}),
    ...(args.status !== undefined ? { status: args.status } : {}),
    ...(args.source !== undefined ? { source: args.source } : {}),
    ...(args.expired === true ? { expiredAt: sql`now()` } : {}),
    ...(args.madeBy !== undefined ? { madeByStaffId: args.madeBy } : {}),
    ...(args.createdAt !== undefined ? { createdAt: args.createdAt } : {}),
  });
  await db.insert(bookingDogs).values({ bookingId: id, dogId: FIXTURE_IDS.dog1Id, isLead: true });
  planted.bookings.push(id);
  return id;
}

/** What these suites planted and every key they sent, gone. */
export async function clearSeen(): Promise<void> {
  const rows = planted.bookings.splice(0);
  if (rows.length > 0) await db.delete(bookings).where(inArray(bookings.id, rows));
  const theirs = planted.orders.splice(0);
  if (theirs.length > 0) await db.delete(orders).where(inArray(orders.id, theirs));
  await db.delete(idempotencyKeys).where(sql`${idempotencyKeys.key} LIKE ${`${KEY_PREFIX}%`}`);
}

/** The staffer whose act made a booking, as stored (`bookings.made_by_staff_id`), and its booker. */
export async function madeBy(
  bookingId: string,
): Promise<{ madeBy: string | null; bookedBy: string | null }> {
  const { rows } = await db.execute<{ madeBy: string | null; bookedBy: string | null }>(sql`
    SELECT made_by_staff_id AS "madeBy", booked_by_staff_id AS "bookedBy"
      FROM bookings WHERE id = ${bookingId}`);
  const row = rows[0];
  assert.ok(row !== undefined, `no booking ${bookingId}`);
  return row;
}
