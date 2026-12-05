import assert from 'node:assert/strict';
import { afterEach, before, describe, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { inArray } from 'drizzle-orm';
import type { PostStaffOwnerBookingOrdersResponse } from '../../src/contracts/wire.js';
import { db } from '../../src/db/client.js';
import { dogCompletedPrograms } from '../../src/db/schema/schema.js';
import { CURRICULUM_PROGRAMS } from '../../src/lib/alumni.js';
import { registerDogsRoute } from '../../src/routes/dogs.js';
import { registerStaffAlumniRoute } from '../../src/routes/staffAlumni.js';
import { restoreDaySeeds } from './_dayFixture.js';
import { FIXTURE_IDS } from './_fixture.js';
import {
  FIXTURE_MANAGER_PRINCIPAL,
  FIXTURE_STAFF_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  makeContractApp,
  registerFixtureHooks,
} from './_harness.js';
import {
  DAY,
  FRI_4_MORNING,
  L1_ENDS,
  L2_ENDS,
  dayPart,
  herOrder,
  makeClock,
  newKey,
  ok,
  plantFamily,
  rebook,
  removeLeftoverFamilies,
  removePlantedFamilies,
  staffBookApp,
  staffCreate,
  type Family,
} from './_staffBookFixture.js';

/**
 * SB13 (items 85 and 60; designs/o-staff-book.md §2.8, §4 SB13): the rebook takes the dogs, then
 * both cells, then the old order's charge, then the old row, then the new part's dog rows, then
 * ONE pool call, before any write (`db/locks.ts`). Raced twenty times against each road that
 * holds one of those: her create on the same dog and day, the alumni record on the same dog, a
 * staff cancel of the same session, a hand credit on the same pool, her after-school removal on
 * the same session, and her dog edit. Each pair completes or refuses with its own code; a
 * deadlock (`40P01`) answers 500, and every pair has ten seconds. These run on real connections
 * but prove orderings, not how often they happen.
 */

// First: a crashed earlier run's families would refuse the fixture's re-seed (their signatures).
before(removeLeftoverFamilies);
registerFixtureHooks();

const ROUNDS = 20;
const BOUND_MS = 10_000;
const MANAGER = FIXTURE_MANAGER_PRINCIPAL;
const TRAINER = FIXTURE_STAFF_PRINCIPAL;
const plantedDogs: string[] = [];

/** Each round's families, gone, so twenty rounds never fill Wed 9 Dec's fifteen seats. */
async function endRound(): Promise<void> {
  if (plantedDogs.length > 0) {
    await db.delete(dogCompletedPrograms).where(inArray(dogCompletedPrograms.dogId, plantedDogs.splice(0)));
  }
  await removePlantedFamilies();
}

afterEach(async () => {
  await endRound();
  await restoreDaySeeds();
});

type Answer = { statusCode: number; body: string };

/** Both sends at once, each bounded; answers in send order. */
async function race(a: () => Promise<Answer>, b: () => Promise<Answer>): Promise<[Answer, Answer]> {
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`a pair ran past ${BOUND_MS} ms`)), BOUND_MS);
  });
  try {
    return await Promise.race([Promise.all([a(), b()]), bound]);
  } finally {
    clearTimeout(timer);
  }
}

function codeOf(answer: Answer): string {
  if (answer.statusCode < 300) return String(answer.statusCode);
  const parsed = JSON.parse(answer.body) as { error?: { code?: string } };
  return `${answer.statusCode} ${parsed.error?.code ?? '?'}`;
}

/** Each round's pair of answers is one of `allowed` (rebook's first); never a 500. */
function assertOutcome(round: number, answers: [Answer, Answer], allowed: readonly string[][]): void {
  const got = answers.map(codeOf);
  for (const answer of answers) {
    assert.notEqual(answer.statusCode, 500, `round ${round}: ${answer.body}`);
    assert.equal(answer.body.includes('40P01'), false, `round ${round}: ${answer.body}`);
  }
  assert.ok(
    allowed.some((pair) => pair[0] === got[0] && pair[1] === got[1]),
    `round ${round}: ${got.join(' / ')}\n${answers.map((a) => a.body).join('\n')}`,
  );
}

/** A family with Brodie and Ollie, credits enough, and S1 on Tue 8 Dec booked by the manager. */
async function familyWithS1(
  manager: FastifyInstance,
  args: { category?: 'day-school' | 'day-care'; afterSchool?: boolean } = {},
): Promise<{ family: Family; s1: string }> {
  const family = await plantFamily({ name: 'Jordan Blake', dogNames: ['Brodie', 'Ollie'] });
  plantedDogs.push(...family.dogIds);
  const mode = args.category === 'day-school' ? 'school' : 'daycare';
  await family.lot({ credits: 2, expiresAt: L1_ENDS, mode });
  await family.lot({ credits: 6, expiresAt: L2_ENDS, mode });
  const [brodie] = family.dogIds as [string, string];
  const answer = ok<PostStaffOwnerBookingOrdersResponse>(
    await staffCreate(manager, family.ownerId, {
      parts: [
        dayPart({
          dogs: family.dogIds,
          dates: [DAY.TUE_8],
          category: args.category ?? 'day-care',
          ...(args.afterSchool === true ? { after_school: { [brodie]: [DAY.TUE_8] } } : {}),
        }),
      ],
    }),
    201,
  );
  const [session] = answer.sessions;
  assert.ok(session !== undefined);
  return { family, s1: session.id };
}

const toWed = (family: Family, category: 'day-school' | 'day-care' = 'day-care') => ({
  part: dayPart({ dogs: family.dogIds, dates: [DAY.WED_9], category }),
});

describe('SB13: the rebook against each lock holder, twenty rounds each', () => {
  test('her create on the same dogs and day', SKIP_WHEN_NO_DB, async () => {
    const clock = makeClock(FRI_4_MORNING);
    const manager = staffBookApp(MANAGER, { clock }).app;
    for (let round = 0; round < ROUNDS; round += 1) {
      const { family, s1 } = await familyWithS1(manager);
      const hers = staffBookApp(family.principal, { clock }).app;
      const answers = await race(
        () => rebook(manager, s1, toWed(family)),
        () => herOrder(hers, { parts: [dayPart({ dogs: family.dogIds, dates: [DAY.WED_9] })] }),
      );
      assertOutcome(round, answers, [
        ['200', '422 already_booked'],
        ['422 already_booked', '201'],
      ]);
      await endRound();
    }
  });

  test('the alumni record on the same dog', SKIP_WHEN_NO_DB, async () => {
    const clock = makeClock(FRI_4_MORNING);
    const manager = staffBookApp(MANAGER, { clock }).app;
    const { app: alumni, authenticate } = makeContractApp(TRAINER);
    registerStaffAlumniRoute(alumni, { authenticate, now: clock.now });
    const last = CURRICULUM_PROGRAMS[CURRICULUM_PROGRAMS.length - 1];
    for (let round = 0; round < ROUNDS; round += 1) {
      const { family, s1 } = await familyWithS1(manager);
      const [brodie] = family.dogIds as [string, string];
      await db.insert(dogCompletedPrograms).values(
        CURRICULUM_PROGRAMS.slice(0, -1).map((program) => ({
          dogId: brodie,
          program,
          completedByStaffId: FIXTURE_IDS.staffRachelId,
        })),
      );
      const answers = await race(
        () => rebook(manager, s1, toWed(family)),
        () =>
          alumni.inject({
            method: 'POST',
            url: `/staff/dogs/${brodie}/completed-programs`,
            headers: { 'idempotency-key': newKey('alumni') },
            payload: { program: last },
          }),
      );
      assertOutcome(round, answers, [
        ['200', '200'],
        ['200', '201'],
        // The record first: Brodie is alumni, so the new day asks the alumni question.
        ['422 alumni_credits_short', '200'],
        ['422 alumni_credits_short', '201'],
      ]);
      await endRound();
    }
  });

  test('a staff cancel of the same session', SKIP_WHEN_NO_DB, async () => {
    const clock = makeClock(FRI_4_MORNING);
    const manager = staffBookApp(MANAGER, { clock }).app;
    const trainer = staffBookApp(TRAINER, { clock }).app;
    for (let round = 0; round < ROUNDS; round += 1) {
      const { family, s1 } = await familyWithS1(manager);
      const answers = await race(
        () => rebook(manager, s1, toWed(family)),
        () =>
          trainer.inject({
            method: 'POST',
            url: `/staff/bookings/${s1}/cancel`,
            headers: { 'idempotency-key': newKey('cancel') },
            payload: {},
          }),
      );
      assertOutcome(round, answers, [
        ['200', '409 conflict'],
        ['409 conflict', '200'],
      ]);
      await endRound();
    }
  });

  test('a hand credit on the same pool', SKIP_WHEN_NO_DB, async () => {
    const clock = makeClock(FRI_4_MORNING);
    const manager = staffBookApp(MANAGER, { clock }).app;
    for (let round = 0; round < ROUNDS; round += 1) {
      const { family, s1 } = await familyWithS1(manager);
      const answers = await race(
        () => rebook(manager, s1, toWed(family)),
        () =>
          manager.inject({
            method: 'POST',
            url: `/staff/owners/${family.ownerId}/credit-adjustments`,
            headers: { 'idempotency-key': newKey('grant') },
            payload: {
              kind: 'add',
              location: 'bentonville',
              mode: 'daycare',
              tier: 'regular',
              credits: 2,
              expires_at: L2_ENDS,
              note: 'sb13 desk grant',
            },
          }),
      );
      assertOutcome(round, answers, [
        ['200', '200'],
        ['200', '201'],
      ]);
      await endRound();
    }
  });

  test('her after-school removal on the same session', SKIP_WHEN_NO_DB, async () => {
    const clock = makeClock(FRI_4_MORNING);
    const manager = staffBookApp(MANAGER, { clock }).app;
    for (let round = 0; round < ROUNDS; round += 1) {
      const { family, s1 } = await familyWithS1(manager, { category: 'day-school', afterSchool: true });
      const [brodie] = family.dogIds as [string, string];
      const hers = staffBookApp(family.principal, { clock }).app;
      const answers = await race(
        () => rebook(manager, s1, toWed(family, 'day-school')),
        () =>
          hers.inject({
            method: 'POST',
            url: `/bookings/${s1}/dogs/${brodie}/after-school/remove`,
            headers: { 'idempotency-key': newKey('as-remove') },
            payload: {},
          }),
      );
      assertOutcome(round, answers, [
        ['200', '409 session_cancelled'],
        ['200', '200'],
      ]);
      await endRound();
    }
  });

  test('her dog edit (PATCH /dogs/:id)', SKIP_WHEN_NO_DB, async () => {
    const clock = makeClock(FRI_4_MORNING);
    const manager = staffBookApp(MANAGER, { clock }).app;
    for (let round = 0; round < ROUNDS; round += 1) {
      const { family, s1 } = await familyWithS1(manager);
      const [brodie] = family.dogIds as [string, string];
      const { app: dogsApp, authenticate } = makeContractApp(family.principal);
      registerDogsRoute(dogsApp, { authenticate, now: clock.now });
      const answers = await race(
        () => rebook(manager, s1, toWed(family)),
        () =>
          dogsApp.inject({
            method: 'PATCH',
            url: `/dogs/${brodie}`,
            headers: { 'idempotency-key': newKey('dog-edit') },
            payload: { special_notes: 'Raced a change' },
          }),
      );
      assertOutcome(round, answers, [['200', '200']]);
      await endRound();
    }
  });
});

