import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { asc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../_poolBoundDb.js';
import { classMeetingsRepository } from '../../src/db/repositories/classMeetingsRepository.js';
import {
  bookingDogs,
  bookings,
  classMeetings,
  cohorts,
  deviceTokens,
  dogs,
  notifications,
  scheduledNotifications,
} from '../../src/db/schema/schema.js';
import { withTransaction } from '../../src/db/tx.js';
import { pgTimestampToIso } from '../../src/lib/pgTimestamp.js';
import { registerEnrollmentsRoute } from '../../src/routes/enrollments.js';
import { FIXTURE_IDS } from './_fixture.js';
import {
  FIXTURE_OWNER_PRINCIPAL,
  makeContractApp,
  plantFamily,
  removeFamilies,
  type PlantedFamily,
} from './_harness.js';
import { makeStripeStub } from './_stripeStub.js';

/**
 * Item 110 Slice 2's class run (designs/group-class-weeks-110.md R3.11): Manners 1 at the
 * Fayetteville campus, Saturdays at 10:00 AM, first class Sat Nov 28, so Week 4 is Sat Dec 19 at
 * 10:00 AM CST (16:00Z). Its weeks are written by `classMeetingsRepository.createForCohort`, the
 * road a new run takes. Allison's dogs (the fixture's Waffles and Lola, she/her) enrol through
 * `POST /enrollments`, the road production takes; another family's rows are planted past the
 * booking gates' triggers (a planted family has no card, vaccine or signature), in their own
 * transaction, with every foreign key valid (the `requests.test.ts` seam).
 */

/** Sat Nov 28, 2026, 10:00 AM in America/Chicago. */
export const RUN_START = '2026-11-28T16:00:00.000Z';

export interface ClassWeek {
  id: string;
  startsAt: string;
}

export interface ClassRun {
  id: string;
  weeks: ClassWeek[];
}

/** A live Manners 1 run (the fixture's `manners-1` class: "Group Manners 1 (fixture)"). */
export async function plantRun(args: { start?: string; weeks?: number } = {}): Promise<ClassRun> {
  const id = randomUUID();
  const [run] = await db
    .insert(cohorts)
    .values({
      id,
      classKey: 'manners-1',
      location: 'fayetteville',
      startDate: args.start ?? RUN_START,
      weeklyTime: '10:00 AM',
      weeks: args.weeks ?? 6,
      capacity: 8,
      filled: 0,
    })
    .returning();
  assert.ok(run !== undefined);
  await classMeetingsRepository.createForCohort(db, run);
  return { id, weeks: await weeksOf(id) };
}

export async function weeksOf(runId: string): Promise<ClassWeek[]> {
  const rows = await db
    .select({ id: classMeetings.id, startsAt: classMeetings.startsAt })
    .from(classMeetings)
    .where(eq(classMeetings.cohortId, runId))
    .orderBy(asc(classMeetings.startsAt));
  return rows.map((r) => ({ id: r.id, startsAt: pgTimestampToIso(r.startsAt) }));
}

/** The enrolment's clock: a week before the run, inside the booking horizon. */
export const ENROL_AT = new Date('2026-11-20T18:00:00.000Z');

/** Allison enrols `dogIds` in the run through `POST /enrollments` (pay later). */
export async function enrolAllison(
  runId: string,
  dogIds: readonly string[],
  at: Date = ENROL_AT,
): Promise<void> {
  const family = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
  registerEnrollmentsRoute(family.app, {
    authenticate: family.authenticate,
    stripe: makeStripeStub(),
    now: () => at,
  });
  const res = await family.app.inject({
    method: 'POST',
    url: '/enrollments',
    headers: { 'idempotency-key': `s2-enrol-${randomUUID()}` },
    payload: {
      cohort_id: runId,
      dog_ids: [...dogIds],
      payment_method_id: FIXTURE_IDS.paymentMethod1Id,
      pay_later: true,
    },
  });
  assert.equal(res.statusCode, 201, res.body);
  await family.app.close();
}

/** Allison's class rows in the run, by dog and week: `rows.get(dogId)[n]` is week n + 1. */
export async function allisonRows(runId: string): Promise<Map<string, string[]>> {
  const rows = await db
    .select({ id: bookings.id, dogId: bookings.leadDogId })
    .from(bookings)
    .where(sql`${bookings.cohortId} = ${runId} AND ${bookings.ownerId} = ${FIXTURE_IDS.ownerId}`)
    .orderBy(asc(bookings.scheduledAt));
  const byDog = new Map<string, string[]>();
  for (const r of rows) byDog.set(r.dogId, [...(byDog.get(r.dogId) ?? []), r.id]);
  return byDog;
}

/** Another family in the run: one dog, a live class row at every week (as an enrolment writes). */
export interface ClassFamily extends PlantedFamily {
  rows: string[];
}

const plantedRowOwners: string[] = [];

export async function plantClassFamily(
  run: ClassRun,
  args: { name?: string; dogName?: string; weeks?: readonly ClassWeek[] } = {},
): Promise<ClassFamily> {
  const family = await plantFamily(args.name ?? 'The Hendersons');
  plantedRowOwners.push(family.ownerId);
  if (args.dogName !== undefined) {
    await db.update(dogs).set({ name: args.dogName }).where(eq(dogs.id, family.dogId));
  }
  const rows = await plantClassRows(family, run, args.weeks ?? run.weeks);
  return { ...family, rows };
}

/** Class rows for a planted family at these weeks of the run (past the booking gates, FKs valid). */
export async function plantClassRows(
  family: PlantedFamily,
  run: ClassRun,
  weeks: readonly ClassWeek[],
): Promise<string[]> {
  const ids = weeks.map(() => randomUUID());
  await withTransaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    await tx.insert(bookings).values(
      weeks.map((w, i) => ({
        id: ids[i]!,
        ownerId: family.ownerId,
        leadDogId: family.dogId,
        category: 'group-class' as const,
        status: 'upcoming' as const,
        scheduledAt: w.startsAt,
        durationMinutes: 50,
        cohortId: run.id,
        location: 'fayetteville' as const,
      })),
    );
    await tx
      .insert(bookingDogs)
      .values(ids.map((bookingId) => ({ bookingId, dogId: family.dogId, isLead: true })));
  });
  return ids;
}

/**
 * Everything a planted family left: queue rows, feed rows, phones and class rows, then the
 * families. Call from a `describe`'s `after`, which runs before the fixture's own teardown (whose
 * run delete would otherwise meet these rows' foreign keys).
 */
export async function removeClassFamilies(): Promise<void> {
  const ids = plantedRowOwners.splice(0);
  if (ids.length > 0) {
    await db.delete(scheduledNotifications).where(inArray(scheduledNotifications.ownerId, ids));
    await db.delete(notifications).where(inArray(notifications.ownerId, ids));
    await db.delete(deviceTokens).where(inArray(deviceTokens.ownerId, ids));
    await db.delete(bookings).where(inArray(bookings.ownerId, ids));
  }
  await removeFamilies();
}
