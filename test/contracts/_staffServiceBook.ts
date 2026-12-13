import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import type { Principal } from '../../src/auth/principal.js';
import type { LessonAddressWire } from '../../src/contracts/wire.js';
import { db } from '../../src/db/client.js';
import {
  agreementSignatures,
  bookingDogs,
  bookings,
  cohorts,
  dogVaccines,
  dogs,
  notifications,
  paymentMethods,
  pendingRequests,
  scheduledNotifications,
  staff,
} from '../../src/db/schema/schema.js';
import { cohortsRepository } from '../../src/db/repositories/cohortsRepository.js';
import { registerEnrollmentsRoute } from '../../src/routes/enrollments.js';
import { registerStaffBookingOrdersRoute } from '../../src/routes/staffBookingOrders.js';
import { registerStaffBookingsRoute } from '../../src/routes/staffBookings.js';
import { registerStaffRequestsRoute } from '../../src/routes/staffRequests.js';
import { FIXTURE_IDS, FIXTURE_NOW, FIXTURE_TODAY } from './_fixture.js';
import {
  FIXTURE_MANAGER_PRINCIPAL,
  FIXTURE_OWNER_PRINCIPAL,
  makeContractApp,
  plantFamily,
  removeFamilies,
} from './_harness.js';
import { makeStripeStub } from './_stripeStub.js';

/**
 * Item 85 part 2 (designs/o-staff-book-2.md §4): what the staff lesson, the staff Board & Train
 * entry and their lock-order arms share. The fixture clock is Tue 19 May 2026 17:00Z
 * (`FIXTURE_NOW`), so the design's Sat 12 Dec 10:00 AM is Sat 13 Jun 10:00 here (CDT, UTC-5),
 * keeping the weekday, the time of day and the gaps.
 *
 * Placeholders, as §4 asks: Family A is the fixture family (Dog A its first dog, Dog B its
 * second); Family B is planted by {@link gatedFamily} with Dog C. Trainer A is the fixture's
 * priced, Board & Train trainer; Trainer B a staffer with no lesson price and no Board & Train;
 * Trainer C another priced trainer. Every name a sentence prints is read from its row.
 */

export const TRAINER_A = FIXTURE_IDS.staffRachelId;
export const TRAINER_B = FIXTURE_IDS.staffDonavanId;
export const TRAINER_C = FIXTURE_IDS.staffShanthiId;
export const DOG_A = FIXTURE_IDS.dog1Id;
export const DOG_B = FIXTURE_IDS.dog2Id;
export const FAMILY_A = FIXTURE_IDS.ownerId;

/** Sat 13 Jun 10:00 Chicago: the example's Sat 12 Dec 10:00 AM. */
export const SAT_10 = '2026-06-13T15:00:00.000Z';
/** Sat 13 Jun 10:30 Chicago. */
export const SAT_1030 = '2026-06-13T15:30:00.000Z';
/** Sat 13 Jun 09:00 Chicago: a lesson of an hour ends at 10:00. */
export const SAT_9 = '2026-06-13T14:00:00.000Z';
/** Sat 5 Sep 10:00 Chicago: past the fixture's three-month horizon. */
export const BEYOND_HORIZON = '2026-09-05T15:00:00.000Z';

/** A placeholder place, typed by staff. */
export const PLACE: LessonAddressWire = {
  line1: '1 Placeholder Ln',
  city: 'Fayetteville',
  state: 'AR',
  zip: '72701',
};

/** The portal: the two new routes beside part 1's, the staff cancel and reads, and the requests. */
export function staffServiceApp(
  principal: Principal = FIXTURE_MANAGER_PRINCIPAL,
  now: () => Date = FIXTURE_NOW,
): { app: FastifyInstance; stripe: ReturnType<typeof makeStripeStub> } {
  const { app, authenticate } = makeContractApp(principal);
  const stripe = makeStripeStub();
  registerStaffBookingOrdersRoute(app, { authenticate, now });
  registerStaffBookingsRoute(app, { authenticate, now, stripe });
  registerStaffRequestsRoute(app, { authenticate, now });
  return { app, stripe };
}

type Res = { statusCode: number; body: string };

/** `POST /staff/owners/:id/lessons`; `key: null` sends none. */
export function postLesson(
  app: FastifyInstance,
  ownerId: string,
  payload: Record<string, unknown>,
  key: string | null = `sb2-l-${randomUUID()}`,
): Promise<Res> {
  return app.inject({
    method: 'POST',
    url: `/staff/owners/${ownerId}/lessons`,
    headers: key === null ? {} : { 'idempotency-key': key },
    payload,
  });
}

/** `POST /staff/owners/:id/board-and-train`; `key: null` sends none. */
export function postBoardTrain(
  app: FastifyInstance,
  ownerId: string,
  payload: Record<string, unknown>,
  key: string | null = `sb2-e-${randomUUID()}`,
): Promise<Res> {
  return app.inject({
    method: 'POST',
    url: `/staff/owners/${ownerId}/board-and-train`,
    headers: key === null ? {} : { 'idempotency-key': key },
    payload,
  });
}

/** Dog A with Trainer A, Sat 13 Jun 10:00, at home, the placeholder place, a note. */
export function lessonBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    lead_dog_id: DOG_A,
    scheduled_at: SAT_10,
    location: 'fayetteville',
    trainer_staff_id: TRAINER_A,
    lesson_setting: 'home',
    lesson_address: PLACE,
    notes: 'Bring the long line.',
    ...over,
  };
}

const gatedFamilies: string[] = [];

/** Family B: a planted family that passes the booking gates (a card, the signatures, the vaccines). */
export async function gatedFamily(name = 'Family B'): Promise<{
  ownerId: string;
  dogId: string;
  principal: Extract<Principal, { kind: 'owner' }>;
}> {
  const family = await plantFamily(name);
  gatedFamilies.push(family.ownerId);
  await db.update(dogs).set({ name: 'Dog C' }).where(eq(dogs.id, family.dogId));
  await db.insert(paymentMethods).values({
    ownerId: family.ownerId,
    stripePaymentMethodId: `pm_sb2_${randomUUID()}`,
    brand: 'visa',
    last4: '4242',
    expMonth: 12,
    expYear: 2030,
    cardholderName: name,
    isDefault: true,
  });
  const signed = await db
    .select({ key: agreementSignatures.documentKey, version: agreementSignatures.version })
    .from(agreementSignatures)
    .where(eq(agreementSignatures.ownerId, FIXTURE_IDS.ownerId));
  await db.insert(agreementSignatures).values(
    signed.map((s) => ({
      ownerId: family.ownerId,
      documentKey: s.key,
      version: s.version,
      signedAt: '2026-04-01T15:00:00Z',
    })),
  );
  await db.insert(dogVaccines).values(
    [FIXTURE_IDS.requiredVaccineRabiesKey, FIXTURE_IDS.requiredVaccineBordetellaKey].map((key) => ({
      dogId: family.dogId,
      name: key,
      requirementKey: key,
      expiresAt: '2031-01-01',
    })),
  );
  return family;
}

/** Every family {@link gatedFamily} planted, with what the tests wrote for them. */
export async function clearGatedFamilies(): Promise<void> {
  const ids = gatedFamilies.splice(0);
  if (ids.length > 0) {
    await db.delete(scheduledNotifications).where(inArray(scheduledNotifications.ownerId, ids));
    await db.delete(notifications).where(inArray(notifications.ownerId, ids));
    await db.delete(pendingRequests).where(inArray(pendingRequests.ownerId, ids));
    await db.delete(bookings).where(inArray(bookings.ownerId, ids));
    await db.delete(paymentMethods).where(inArray(paymentMethods.ownerId, ids));
    await db.delete(agreementSignatures).where(inArray(agreementSignatures.ownerId, ids));
  }
  await removeFamilies();
}

/** A live private lesson planted as a booking road leaves one: any family, dog and trainer. */
export async function plantLesson(args: {
  ownerId?: string;
  dogIds: readonly string[];
  trainerStaffId: string;
  scheduledAt: string;
  durationMinutes?: number;
  cancelled?: boolean;
}): Promise<string> {
  const id = randomUUID();
  await db.insert(bookings).values({
    id,
    ownerId: args.ownerId ?? FIXTURE_IDS.ownerId,
    leadDogId: args.dogIds[0] as string,
    category: 'private-lesson',
    status: args.cancelled === true ? 'cancelled' : 'upcoming',
    scheduledAt: args.scheduledAt,
    durationMinutes: args.durationMinutes ?? 60,
    trainerStaffId: args.trainerStaffId,
    quotedPriceCents: 15000,
    ...(args.cancelled === true ? { cancelledAt: '2026-05-18T20:00:00Z' } : {}),
    notes: null,
    location: 'fayetteville',
  });
  await db
    .insert(bookingDogs)
    .values(args.dogIds.map((dogId, i) => ({ bookingId: id, dogId, isLead: i === 0 })));
  return id;
}

/** A dog's name as its row holds it. */
export async function dogName(id: string): Promise<string> {
  const [row] = await db.select({ name: dogs.name }).from(dogs).where(eq(dogs.id, id));
  if (row === undefined) throw new Error(`no dog ${id}`);
  return row.name;
}

/** A staffer's name as its row holds it. */
export async function staffName(id: string): Promise<string> {
  const [row] = await db.select({ name: staff.name }).from(staff).where(eq(staff.id, id));
  if (row === undefined) throw new Error(`no staff ${id}`);
  return row.name;
}

/** Every row of the five money tables, counted: a road that moves no money leaves each as it was. */
export async function moneyTableCounts(): Promise<Record<string, number>> {
  const { rows } = await db.execute(sql`
    SELECT (SELECT count(*)::int FROM orders) AS orders,
           (SELECT count(*)::int FROM charges) AS charges,
           (SELECT count(*)::int FROM invoices) AS invoices,
           (SELECT count(*)::int FROM refunds) AS refunds,
           (SELECT count(*)::int FROM credit_ledger) AS credit_ledger`);
  return rows[0] as Record<string, number>;
}

/**
 * A second connection that takes one dog's lock (`dog:<id>`) and expires the dog under it, as
 * her `DELETE /dogs/:id` does, holding both until `commit`.
 */
export async function removeDogUnderItsLock(
  dogId: string,
): Promise<{ commit: () => Promise<void> }> {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  await client.query('BEGIN');
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`dog:${dogId}`]);
  await client.query('UPDATE dogs SET expired_at = now() WHERE id = $1', [dogId]);
  let open = true;
  return {
    commit: async () => {
      if (!open) return;
      open = false;
      await client.query('COMMIT').catch(() => undefined);
      await client.end();
    },
  };
}

/** Put a dog back on its family's account. */
export async function restoreDog(dogId: string): Promise<void> {
  await db.update(dogs).set({ expiredAt: null }).where(eq(dogs.id, dogId));
}

/** The error envelope's `details`, if any. */
export function errorDetails(res: { body: string }): Record<string, unknown> | undefined {
  return (JSON.parse(res.body) as { error?: { details?: Record<string, unknown> } }).error?.details;
}

// ---- the staff cancel of one class meeting (§2.5, §4 C1–C7) -------------------------------

/**
 * The design's run of Class A, Wednesdays 6:00 PM from Wed 2 Dec, is Wednesdays 6:00 PM from
 * Wed 3 Jun here (23:00Z, CDT): Jun 3, 10, 17, 24, Jul 1, Jul 8. Its "Tue 1 Dec" is Tue 2 Jun
 * and its "Mon 14 Dec" is Mon 15 Jun, both at noon; the meeting it cancels, Wed 16 Dec, is
 * Wed 17 Jun.
 */
export const RUN_START = '2026-06-03T23:00:00.000Z';
export const TUE_2_JUN = new Date('2026-06-02T17:00:00.000Z');
/** Tue 2 Jun 19:00 Chicago: "that evening", still before the first meeting. */
export const TUE_2_JUN_EVENING = new Date('2026-06-03T00:00:00.000Z');
export const MON_15_JUN = new Date('2026-06-15T17:00:00.000Z');
/** Wed 17 Jun 6:00 PM Chicago: week 3's start. */
export const WED_17_JUN_6PM = new Date('2026-06-17T23:00:00.000Z');

export interface ClassRun {
  cohortId: string;
  /** Dog A's six rows, earliest first. */
  rows: { id: string; scheduledAt: string }[];
  /** The run's class name, as `wireManyBookings` reads it. */
  className: string;
  /** The enrollment's app: her withdraw, on the stub her charge was made with, at `setNow`'s clock. */
  enrollments: FastifyInstance;
  stripe: ReturnType<typeof makeStripeStub>;
  setNow: (at: Date) => void;
}

/**
 * A six-week run of Class A at the fixture's campus, with Dog A enrolled through `POST
 * /enrollments` on the Stripe stub (§4: the charge carries its anchor as production writes it).
 */
export async function seedClassRun(opts: { payLater?: boolean } = {}): Promise<ClassRun> {
  const cohortId = randomUUID();
  await db.insert(cohorts).values({
    id: cohortId,
    classKey: 'puppy',
    location: 'fayetteville',
    startDate: RUN_START,
    endDate: null,
    weeklyTime: '6:00 PM',
    weeks: 6,
    capacity: 6,
    filled: 0,
  });
  let clock = FIXTURE_TODAY;
  const stripe = makeStripeStub();
  const { app, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
  registerEnrollmentsRoute(app, { authenticate, stripe, now: () => clock });
  const res = await app.inject({
    method: 'POST',
    url: '/enrollments',
    headers: { 'idempotency-key': `sb2-enroll-${randomUUID()}` },
    payload: {
      cohort_id: cohortId,
      dog_ids: [DOG_A],
      payment_method_id: FIXTURE_IDS.paymentMethod1Id,
      pay_later: opts.payLater ?? false,
      allow_partial: true,
    },
  });
  if (res.statusCode !== 201) throw new Error(`POST /enrollments → ${res.statusCode} ${res.body}`);
  const rows = await db
    .select({ id: bookings.id, scheduledAt: bookings.scheduledAt })
    .from(bookings)
    .where(and(eq(bookings.cohortId, cohortId), eq(bookings.leadDogId, DOG_A)))
    .orderBy(asc(bookings.scheduledAt));
  if (rows.length !== 6) throw new Error(`expected six rows, got ${rows.length}`);
  const names = await cohortsRepository.resolveClassNamesByIds([cohortId]);
  const className = names.get(cohortId);
  if (className === undefined) throw new Error(`cohort ${cohortId} has no class name`);
  return {
    cohortId,
    rows,
    className,
    enrollments: app,
    stripe,
    setNow: (at) => {
      clock = at;
    },
  };
}

/** `POST /staff/bookings/:id/cancel` on the staff app. */
export function staffCancel(
  app: FastifyInstance,
  bookingId: string,
  reason?: string,
): Promise<Res> {
  return app.inject({
    method: 'POST',
    url: `/staff/bookings/${bookingId}/cancel`,
    headers: { 'idempotency-key': `sb2-c-${randomUUID()}` },
    payload: reason === undefined ? {} : { reason },
  });
}

/** Her `POST /enrollments/:cohortId/withdraw` for Dog A. */
export function withdrawDogA(run: ClassRun): Promise<Res> {
  return run.enrollments.inject({
    method: 'POST',
    url: `/enrollments/${run.cohortId}/withdraw`,
    headers: { 'idempotency-key': `sb2-w-${randomUUID()}` },
    payload: { dog_id: DOG_A },
  });
}

/** One booking row's status and who cancelled it. */
export async function classRowState(id: string): Promise<{ status: string; cancelledBy: string | null }> {
  const [row] = await db
    .select({ status: bookings.status, cancelledBy: bookings.cancelledBy })
    .from(bookings)
    .where(eq(bookings.id, id));
  if (row === undefined) throw new Error(`no booking ${id}`);
  return row;
}

/** Every row of the four money tables, whole: a $0 act leaves each deep-equal. */
export async function moneyTablesWhole(): Promise<Record<string, unknown[]>> {
  const read = async (table: string) =>
    (await db.execute(sql.raw(`SELECT * FROM ${table} ORDER BY id`))).rows;
  return {
    charges: await read('charges'),
    refunds: await read('refunds'),
    invoices: await read('invoices'),
    credit_ledger: await read('credit_ledger'),
  };
}
