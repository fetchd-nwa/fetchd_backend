import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { eq, inArray, like, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Principal } from '../../src/auth/principal.js';
import type {
  ApiErrorEnvelope,
  BookingOrderPart,
  PostStaffBookingsRebookRequest,
  PostStaffOwnerBookingOrdersRequest,
} from '../../src/contracts/wire.js';
import { db } from '../../src/db/client.js';
import {
  agreementSignatures,
  bookingDogs,
  bookings,
  dogVaccines,
  dogs,
  idempotencyKeys,
  notifications,
  orders,
  owners,
  paymentMethods,
  scheduledNotifications,
} from '../../src/db/schema/schema.js';
import type { CheckThrottleStore } from '../../src/lib/orderCheckThrottle.js';
import type { StripeClient } from '../../src/lib/stripe.js';
import { registerAvailabilityRoute } from '../../src/routes/availability.js';
import { registerBookingOrdersRoute } from '../../src/routes/bookingOrders.js';
import { registerBookingsRoute } from '../../src/routes/bookings.js';
import { registerStaffBookingOrdersRoute } from '../../src/routes/staffBookingOrders.js';
import { registerStaffBookingsRoute } from '../../src/routes/staffBookings.js';
import { registerStaffCheckinRoute } from '../../src/routes/staffCheckin.js';
import { registerStaffCreditsRoute } from '../../src/routes/staffCredits.js';
import { registerStaffOwnersRoute } from '../../src/routes/staffOwners.js';
import { memoryThrottle } from './_bookingOrderFixture.js';
import { at, makeClock, type Clock } from './_checkinFixture.js';
import { FIXTURE_IDS } from './_fixture.js';
import { makeContractApp, type LogCapture } from './_harness.js';

/**
 * What the O-STAFF-BOOK part 1 suites share (items 85 and 60; designs/o-staff-book.md §4). The
 * clock is December 2037, whose calendar is 2026's (1 Jan both a Thursday, neither a leap year),
 * so the design's worked example holds as written: Fri 4 Dec is the clock, Tue 8, Wed 9 and Mon
 * 14 Dec the days. `lot_is_live` and `lot_pays_date` read Postgres's own clock, which no injected
 * clock reaches, so every lot here ends in 2037 or 2038 unless a test means it dead.
 *
 * Families are fakes made here, each removed whole by `remove()`: the repo is public, so no
 * real name, email or phone number is ever test data.
 */

export const DAY = {
  FRI_4: '2037-12-04',
  MON_7: '2037-12-07',
  TUE_8: '2037-12-08',
  WED_9: '2037-12-09',
  THU_10: '2037-12-10',
  FRI_11: '2037-12-11',
  SAT_12: '2037-12-12',
  MON_14: '2037-12-14',
  TUE_15: '2037-12-15',
  THU_31: '2037-12-31',
  MON_4_JAN: '2038-01-04',
  TUE_5_JAN: '2038-01-05',
} as const;

/** The worked example's lots: L1 dies at its own instant on Thu 10 Dec, L2 on Thu 31 Dec. */
export const L1_ENDS = at(DAY.THU_10, '18:00').toISOString();
export const L2_ENDS = at(DAY.THU_31, '18:00').toISOString();

/** Fri 4 Dec 10:02, the worked example's first row. */
export const FRI_4_MORNING = at(DAY.FRI_4, '10:02');

/** Every idempotency key these suites send starts so, and `clearStaffKeys` takes them. */
export const KEY_PREFIX = 'sb-';
export const newKey = (label = 'k'): string => `${KEY_PREFIX}${label}-${randomUUID()}`;

/** A Stripe client whose every method throws (SB12): nothing here may reach a card. */
export function throwingStripe(): StripeClient {
  const fail = (): never => {
    throw new Error('O-STAFF-BOOK: a staff booking route reached Stripe');
  };
  const handler: ProxyHandler<object> = {
    get: () => new Proxy(fail, handler),
    apply: fail,
  };
  return new Proxy(fail, handler) as unknown as StripeClient;
}

export interface StaffBookApp {
  app: FastifyInstance;
  clock: Clock;
  throttle: CheckThrottleStore;
}

/**
 * The four staff routes, the staff reads and cancel, the board, her order routes and reads, and
 * availability, on one clock and one principal. Every route that takes a Stripe client gets the
 * throwing one.
 */
export function staffBookApp(
  principal: Principal,
  args: { clock?: Clock; throttle?: CheckThrottleStore; capture?: LogCapture } = {},
): StaffBookApp {
  const clock = args.clock ?? makeClock(FRI_4_MORNING);
  const throttle = args.throttle ?? memoryThrottle();
  const { app, authenticate } = makeContractApp(principal, args.capture);
  const stripe = throwingStripe();
  registerStaffBookingOrdersRoute(app, { authenticate, now: clock.now, throttle });
  registerStaffBookingsRoute(app, { authenticate, now: clock.now, stripe });
  registerStaffCheckinRoute(app, { authenticate, now: clock.now });
  registerStaffOwnersRoute(app, { authenticate, now: clock.now });
  registerStaffCreditsRoute(app, { authenticate, now: clock.now });
  registerBookingOrdersRoute(app, { authenticate, now: clock.now, throttle: memoryThrottle() });
  registerBookingsRoute(app, { authenticate, now: clock.now, stripe });
  registerAvailabilityRoute(app, { authenticate });
  return { app, clock, throttle };
}

export function dayPart(args: {
  dogs: readonly string[];
  dates: readonly string[];
  category?: 'day-school' | 'day-care';
  location?: 'bentonville' | 'fayetteville';
  after_school?: Record<string, string[]>;
}): BookingOrderPart {
  const [lead, ...additional] = args.dogs;
  if (lead === undefined) throw new Error('dayPart: no dog');
  return {
    category: args.category ?? 'day-care',
    location: args.location ?? 'bentonville',
    lead_dog_id: lead,
    ...(additional.length > 0 ? { additional_dog_ids: [...additional] } : {}),
    dates: [...args.dates],
    ...(args.after_school !== undefined ? { after_school: args.after_school } : {}),
  };
}

export function staffCreate(
  app: FastifyInstance,
  ownerId: string,
  body: PostStaffOwnerBookingOrdersRequest | Record<string, unknown>,
  key: string | null = newKey('create'),
) {
  return app.inject({
    method: 'POST',
    url: `/staff/owners/${ownerId}/booking-orders`,
    headers: key === null ? {} : { 'idempotency-key': key },
    payload: body as Record<string, unknown>,
  });
}

export function staffCreateCheck(
  app: FastifyInstance,
  ownerId: string,
  body: PostStaffOwnerBookingOrdersRequest | Record<string, unknown>,
) {
  return app.inject({
    method: 'POST',
    url: `/staff/owners/${ownerId}/booking-orders/check`,
    payload: body as Record<string, unknown>,
  });
}

export function rebook(
  app: FastifyInstance,
  bookingId: string,
  body: PostStaffBookingsRebookRequest | Record<string, unknown>,
  key: string | null = newKey('rebook'),
) {
  return app.inject({
    method: 'POST',
    url: `/staff/bookings/${bookingId}/rebook`,
    headers: key === null ? {} : { 'idempotency-key': key },
    payload: body as Record<string, unknown>,
  });
}

export function rebookCheck(
  app: FastifyInstance,
  bookingId: string,
  body: PostStaffBookingsRebookRequest | Record<string, unknown>,
) {
  return app.inject({
    method: 'POST',
    url: `/staff/bookings/${bookingId}/rebook/check`,
    payload: body as Record<string, unknown>,
  });
}

/** Her own order on her own route (the twin's arm of SB1, SB8, SB14). */
export function herOrder(app: FastifyInstance, body: unknown, key = newKey('hers')) {
  return app.inject({
    method: 'POST',
    url: '/booking-orders',
    headers: { 'idempotency-key': key },
    payload: body as Record<string, unknown>,
  });
}

export function herCheck(app: FastifyInstance, body: unknown) {
  return app.inject({
    method: 'POST',
    url: '/booking-orders/check',
    payload: body as Record<string, unknown>,
  });
}

/** A refusal's details, with its status and code asserted. */
export function refusedWith<T = Record<string, unknown>>(
  res: { statusCode: number; body: string },
  status: number,
  code: string,
): T {
  assert.equal(res.statusCode, status, res.body);
  const { error } = JSON.parse(res.body) as ApiErrorEnvelope;
  assert.equal(error.code, code, res.body);
  return error.details as T;
}

export function ok<T>(res: { statusCode: number; body: string }, status = 200): T {
  assert.equal(res.statusCode, status, res.body);
  return JSON.parse(res.body) as T;
}

// ---- families --------------------------------------------------------------------------------

export interface Family {
  ownerId: string;
  name: string;
  principal: Extract<Principal, { kind: 'owner' }>;
  dogIds: string[];
  /** A grant lot in one of her pools; answers its id. */
  lot(args: {
    credits: number;
    expiresAt: string;
    location?: 'bentonville' | 'fayetteville';
    mode?: 'school' | 'daycare';
    tier?: 'regular' | 'alumni';
  }): Promise<string>;
}

const planted: string[] = [];

/** A fake family that passes every gate: a card, the general waiver, evaluated dogs. */
export async function plantFamily(args: {
  name: string;
  dogNames: readonly string[];
  /** Per dog, whether she is alumni (her #43's flag); default none. */
  alumni?: readonly boolean[];
}): Promise<Family> {
  const ownerId = randomUUID();
  const supabaseUid = randomUUID();
  planted.push(ownerId);
  await db.insert(owners).values({
    id: ownerId,
    supabaseUid,
    name: args.name,
    email: `family-${ownerId}@example.test`,
    phone: '555-0142',
    location: 'bentonville',
  });
  await db.insert(paymentMethods).values({
    ownerId,
    stripePaymentMethodId: `pm_sb_${ownerId}`,
    brand: 'visa',
    last4: '4242',
    expMonth: 12,
    expYear: 2040,
    cardholderName: args.name,
    isDefault: true,
  });
  await db.insert(agreementSignatures).values({
    ownerId,
    documentKey: FIXTURE_IDS.agreementGeneralKey,
    version: 1,
    signedAt: '2026-04-01T15:00:00Z',
  });
  const vaccinesUntil = new Date(Date.now() + 15 * 365 * 86_400_000).toISOString().slice(0, 10);
  const dogIds: string[] = [];
  for (const [index, name] of args.dogNames.entries()) {
    const dogId = randomUUID();
    dogIds.push(dogId);
    await db.insert(dogs).values({
      id: dogId,
      ownerId,
      name,
      breed: 'Test Breed',
      birthdate: '2023-01-01',
      evaluationStatus: 'passed',
      ...(args.alumni?.[index] === true ? { isAlumni: true } : {}),
    });
    await db
      .insert(dogVaccines)
      .values(
        [FIXTURE_IDS.requiredVaccineRabiesKey, FIXTURE_IDS.requiredVaccineBordetellaKey].map(
          (requirementKey) => ({ dogId, name: requirementKey, requirementKey, expiresAt: vaccinesUntil }),
        ),
      );
  }
  return {
    ownerId,
    name: args.name,
    principal: { kind: 'owner', ownerId, supabaseUid },
    dogIds,
    async lot(lot) {
      const id = randomUUID();
      await db.execute(sql`
        INSERT INTO credit_ledger (id, owner_id, location, mode, tier, delta, reason, expires_at, note)
        VALUES (${id}, ${ownerId}, ${lot.location ?? 'bentonville'}, ${lot.mode ?? 'daycare'},
                ${lot.tier ?? 'regular'}, ${lot.credits}, 'purchase', ${lot.expiresAt}, 'sb-fixture')`);
      return id;
    },
  };
}

/** Everything one family's rows hold, in FK order: notices, ledger, sessions, orders, dogs. */
export async function removeFamily(ownerId: string): Promise<void> {
  const theirs = (
    await db.select({ id: bookings.id }).from(bookings).where(eq(bookings.ownerId, ownerId))
  ).map((row) => row.id);
  await db.delete(notifications).where(eq(notifications.ownerId, ownerId));
  await db.delete(scheduledNotifications).where(eq(scheduledNotifications.ownerId, ownerId));
  await db.execute(sql`DELETE FROM credit_lot_expiry_edits WHERE lot_id IN
                         (SELECT id FROM credit_ledger WHERE owner_id = ${ownerId})`);
  await db.execute(sql`
    WITH RECURSIVE doomed(id) AS (
      SELECT id FROM credit_ledger WHERE owner_id = ${ownerId}
      UNION
      SELECT r.id FROM credit_ledger r JOIN doomed d ON r.lot_id = d.id OR r.reverses_entry_id = d.id
    )
    DELETE FROM credit_ledger WHERE id IN (SELECT id FROM doomed)`);
  if (theirs.length > 0) {
    // booking_dogs CASCADE, and its check-in events with it (the append-only log passes a cascade).
    await db.delete(bookings).where(inArray(bookings.id, theirs));
  }
  await db.delete(orders).where(eq(orders.ownerId, ownerId));
  await db.delete(idempotencyKeys).where(eq(idempotencyKeys.ownerId, ownerId));
  await db.delete(agreementSignatures).where(eq(agreementSignatures.ownerId, ownerId));
  await db.delete(paymentMethods).where(eq(paymentMethods.ownerId, ownerId));
  const dogIds = (
    await db.select({ id: dogs.id }).from(dogs).where(eq(dogs.ownerId, ownerId))
  ).map((row) => row.id);
  if (dogIds.length > 0) {
    await db.delete(dogVaccines).where(inArray(dogVaccines.dogId, dogIds));
    await db.delete(dogs).where(inArray(dogs.id, dogIds));
  }
  await db.delete(owners).where(eq(owners.id, ownerId));
}

/** Every family planted in this file, and every staff key these suites sent. */
export async function removePlantedFamilies(): Promise<void> {
  // Every family is tried, so one that refuses cannot strand the rest; the first refusal is thrown.
  const refusals: unknown[] = [];
  for (const ownerId of planted.splice(0)) {
    try {
      await removeFamily(ownerId);
    } catch (err) {
      refusals.push(err);
    }
  }
  await clearStaffKeys();
  if (refusals.length > 0) throw refusals[0];
}

/**
 * Families a run that crashed mid-test left behind (this fixture's own address pattern only),
 * removed whole before a suite starts, so one red run cannot poison the next.
 */
export async function removeLeftoverFamilies(): Promise<void> {
  const { rows } = await db.execute(
    sql`SELECT id FROM owners WHERE email LIKE 'family-%@example.test' ORDER BY id`,
  );
  for (const row of rows as { id: string }[]) await removeFamily(row.id);
  await clearStaffKeys();
}

export async function clearStaffKeys(): Promise<void> {
  await db.delete(idempotencyKeys).where(like(idempotencyKeys.key, `${KEY_PREFIX}%`));
}

// ---- seats -------------------------------------------------------------------------------------

/** A family of twenty bookable dogs whose sessions fill a day's seats. */
let filler: Family | undefined;

/**
 * Put `count` client dogs on `date` at `location` (one row, day care unless said), so the day is
 * that full; `afterSchool` of them (a day-school row only) opted in to that day's after-school.
 */
export async function fillCell(
  location: 'bentonville' | 'fayetteville',
  date: string,
  count: number,
  opts: { category?: 'day-school' | 'day-care'; afterSchool?: number } = {},
): Promise<string> {
  filler ??= await plantFamily({
    name: 'Seat Filler',
    dogNames: Array.from({ length: 20 }, (_, i) => `Filler ${i + 1}`),
  });
  // Each filler dog takes one row per date; a later fill of the same date takes the next dogs.
  const taken = (
    await db.execute(sql`
      SELECT count(*)::int AS n FROM booking_dogs bd JOIN bookings b ON b.id = bd.booking_id
       WHERE b.owner_id = ${filler.ownerId} AND b.status <> 'cancelled'
         AND (b.scheduled_at AT TIME ZONE 'America/Chicago')::date = ${date}::date`)
  ).rows[0] as { n: number };
  const pick = filler.dogIds.slice(taken.n, taken.n + count);
  assert.equal(pick.length, count, 'the filler family has dogs enough');
  const bookingId = randomUUID();
  await db.insert(bookings).values({
    id: bookingId,
    ownerId: filler.ownerId,
    leadDogId: pick[0] as string,
    category: opts.category ?? 'day-care',
    scheduledAt: at(date, '07:30').toISOString(),
    location,
  });
  await db.insert(bookingDogs).values(
    pick.map((dogId, index) => ({
      bookingId,
      dogId,
      isLead: index === 0,
      afterSchool: index < (opts.afterSchool ?? 0),
    })),
  );
  return bookingId;
}

/** Every filler row, gone; the filler family itself goes with `removePlantedFamilies`. */
export async function clearFill(): Promise<void> {
  if (filler === undefined) return;
  await db.delete(bookings).where(eq(bookings.ownerId, filler.ownerId));
}

/** Forget the filler between files (it is removed with the planted families). */
export function forgetFiller(): void {
  filler = undefined;
}

// ---- rows ----------------------------------------------------------------------------------------

/**
 * The six tables a write can touch for one family, every column, sorted: the "nothing written"
 * comparison (SB5, SB10). Staff claims hold no owner, so the keys are this suite's prefix.
 */
export async function familyRows(ownerId: string): Promise<string> {
  const read = async (statement: ReturnType<typeof sql>): Promise<unknown[]> =>
    (await db.execute(statement)).rows;
  const tables = {
    bookings: await read(sql`SELECT * FROM bookings WHERE owner_id = ${ownerId} ORDER BY id`),
    booking_dogs: await read(sql`
      SELECT bd.* FROM booking_dogs bd JOIN bookings b ON b.id = bd.booking_id
       WHERE b.owner_id = ${ownerId} ORDER BY bd.booking_id, bd.dog_id`),
    credit_ledger: await read(sql`SELECT * FROM credit_ledger WHERE owner_id = ${ownerId} ORDER BY id`),
    orders: await read(sql`SELECT * FROM orders WHERE owner_id = ${ownerId} ORDER BY id`),
    notifications: await read(sql`SELECT * FROM notifications WHERE owner_id = ${ownerId} ORDER BY id`),
    scheduled_notifications: await read(
      sql`SELECT * FROM scheduled_notifications WHERE owner_id = ${ownerId} ORDER BY id`,
    ),
    idempotency_keys: await read(
      sql`SELECT * FROM idempotency_keys WHERE key LIKE ${`${KEY_PREFIX}%`} ORDER BY key`,
    ),
  };
  return JSON.stringify(tables);
}

/** A family's feed rows, oldest first. */
export async function feedOf(
  ownerId: string,
): Promise<{ type: string; title: string; body: string; deepLinkPath: string | null; deepLinkId: string | null }[]> {
  const { rows } = await db.execute(sql`
    SELECT type::text AS type, title, body, deep_link_path AS "deepLinkPath", deep_link_id AS "deepLinkId"
      FROM notifications WHERE owner_id = ${ownerId} ORDER BY created_at, id`);
  return rows as never;
}

/** A session's stamps and status, as stored. */
export async function stampsOf(bookingId: string): Promise<{
  status: string;
  bookedBy: string | null;
  over: boolean;
  overBy: string | null;
  cancelReason: string | null;
  cancelledBy: string | null;
}> {
  const { rows } = await db.execute(sql`
    SELECT status::text AS status, booked_by_staff_id AS "bookedBy", over_capacity AS over,
           over_capacity_by_staff_id AS "overBy", cancel_reason AS "cancelReason",
           cancelled_by AS "cancelledBy"
      FROM bookings WHERE id = ${bookingId}`);
  const row = rows[0];
  assert.ok(row !== undefined, `no booking ${bookingId}`);
  return row as never;
}

/** Each pool lot's live count, by lot id (a grant less what still spends it). */
export async function lotBalance(lotId: string): Promise<number> {
  const { rows } = await db.execute(sql`
    SELECT (SELECT delta FROM credit_ledger WHERE id = ${lotId})
         + coalesce((SELECT sum(delta) FROM credit_ledger WHERE lot_id = ${lotId}), 0) AS n`);
  return Number((rows[0] as { n: number | string }).n);
}

/** Every ledger row of a family, oldest first, the columns SB1 and SB9 compare. */
export async function ledgerRowsOf(ownerId: string): Promise<
  {
    reason: string;
    delta: number;
    tier: string;
    location: string;
    mode: string;
    lotId: string | null;
    bookingId: string | null;
    dogId: string | null;
    createdByStaffId: string | null;
  }[]
> {
  const { rows } = await db.execute(sql`
    SELECT reason::text AS reason, delta, tier::text AS tier, location, mode::text AS mode,
           lot_id AS "lotId", booking_id AS "bookingId", dog_id AS "dogId",
           created_by_staff_id AS "createdByStaffId"
      FROM credit_ledger WHERE owner_id = ${ownerId} AND reason <> 'purchase'
     ORDER BY created_at, id`);
  return rows as never;
}

/** A family's live session ids on a Chicago date, oldest first. */
export async function sessionsOn(ownerId: string, date: string): Promise<string[]> {
  const { rows } = await db.execute(sql`
    SELECT id FROM bookings WHERE owner_id = ${ownerId} AND status <> 'cancelled'
       AND (scheduled_at AT TIME ZONE 'America/Chicago')::date = ${date}::date
     ORDER BY created_at, id`);
  return (rows as { id: string }[]).map((row) => row.id);
}

/** A family's pending reminders for one session. */
export async function pendingReminders(bookingId: string): Promise<number> {
  const { rows } = await db.execute(sql`
    SELECT count(*)::int AS n FROM scheduled_notifications
     WHERE booking_id = ${bookingId} AND status = 'pending'`);
  return (rows[0] as { n: number }).n;
}

export { at, makeClock };
