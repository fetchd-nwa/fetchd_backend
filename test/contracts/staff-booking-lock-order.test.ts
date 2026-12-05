import assert from 'node:assert/strict';
import { afterEach, before, describe, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { inArray, sql } from 'drizzle-orm';
import type { PostStaffOwnerBookingOrdersResponse } from '../../src/contracts/wire.js';
import { lockPools } from '../../src/db/locks.js';
import { checkinEventsRepository } from '../../src/db/repositories/checkinEventsRepository.js';
import { dogCompletedPrograms } from '../../src/db/schema/schema.js';
import { CURRICULUM_PROGRAMS } from '../../src/lib/alumni.js';
import { registerDogsRoute } from '../../src/routes/dogs.js';
import { registerStaffAlumniRoute } from '../../src/routes/staffAlumni.js';
// The app's `db`, typed with `transaction`: the seventh arm holds a transaction of its own.
import { db } from '../_poolBoundDb.js';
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
 *
 * The seventh arm is not a race: the pools come last for a check-in's sake (a holder of the dog
 * row that then asks for the pool), and a race of the real re-check-in never reached that window
 * (Opus seat r1, O4d). So a transaction in the check-in's shape holds Brodie's dog row, the rebook
 * is seen queued on it, and only then does the holder ask for his pool. With the rebook's pools
 * moved above its dog rows that is a `40P01`.
 */

// First: a crashed earlier run's families would refuse the fixture's re-seed (their signatures).
before(removeLeftoverFamilies);
registerFixtureHooks();

const ROUNDS = 20;
/** The seventh arm's rounds: each one forces the same order, so a few repeat it, not sample it. */
const HELD_ROUNDS = 3;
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

/** `work`, or a failure naming `what` once it runs past `BOUND_MS`. */
async function within<T>(work: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} ran past ${BOUND_MS} ms`)), BOUND_MS);
  });
  try {
    return await Promise.race([work, bound]);
  } finally {
    clearTimeout(timer);
  }
}

/** Both sends at once, each bounded; answers in send order. */
function race(a: () => Promise<Answer>, b: () => Promise<Answer>): Promise<[Answer, Answer]> {
  return within(Promise.all([a(), b()]), 'a pair');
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

// ---- the seventh arm: a check-in's lock shape, pools last ------------------------------------------

type Pool = { ownerId: string; location: string; mode: string; tier: string };

/** The pool a session's debits drew from. */
async function debitPoolOf(bookingId: string): Promise<Pool> {
  const { rows } = await db.execute(sql`
    SELECT owner_id::text AS "ownerId", location::text AS location, mode::text AS mode, tier
      FROM credit_ledger WHERE booking_id = ${bookingId} AND reason = 'booking-debit' LIMIT 1`);
  const pool = rows[0] as Pool | undefined;
  assert.ok(pool !== undefined, `booking ${bookingId} has a debit`);
  return pool;
}

/** What the pool's ledger rows sum to. */
async function poolSum(pool: Pool): Promise<number> {
  const { rows } = await db.execute(sql`
    SELECT coalesce(sum(delta), 0)::int AS n FROM credit_ledger
     WHERE owner_id = ${pool.ownerId} AND location::text = ${pool.location}
       AND mode::text = ${pool.mode} AND tier = ${pool.tier}`);
  return (rows[0] as { n: number }).n;
}

/** An error's words and, for a failed query, the database's own (drizzle wraps them as `cause`). */
function failureOf(error: unknown): string {
  const cause = (error as { cause?: unknown }).cause;
  return cause === undefined ? String(error) : `${String(error)} (${String(cause)})`;
}

/**
 * A check-in's locks without its verb (`lib/checkinVerbs.ts`): one transaction takes the dog row as
 * the check-in's clock does (`lockDogClock`, `FOR NO KEY UPDATE`), keeps it until `askForPool`, then
 * asks for the pool (`lockPools`) and commits. `pid` is its backend, once the row is held.
 */
function checkInShape(dogId: string, pool: Pool) {
  let held!: (pid: number) => void;
  const pid = new Promise<number>((resolve) => (held = resolve));
  let askForPool!: () => void;
  const asked = new Promise<void>((resolve) => (askForPool = resolve));
  const ended = db
    .transaction(async (tx) => {
      const { rows } = await tx.execute(sql`SELECT pg_backend_pid() AS pid`);
      await checkinEventsRepository.lockDogClock(tx, dogId);
      held((rows[0] as { pid: number }).pid);
      await asked;
      await lockPools(tx, [pool]);
    })
    .then(
      () => 'committed',
      (error: unknown) => `failed: ${failureOf(error)}`,
    );
  return { pid, askForPool, ended };
}

/** The statement that waits on backend `pid`'s locks, once one does (five seconds at most). */
async function queuedBehind(pid: number): Promise<string | undefined> {
  for (let tries = 0; tries < 500; tries += 1) {
    const { rows } = await db.execute(sql`
      SELECT query FROM pg_stat_activity
       WHERE datname = current_database() AND ${pid}::int = ANY (pg_blocking_pids(pid))`);
    const row = rows[0] as { query: string } | undefined;
    if (row !== undefined) return row.query;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return undefined;
}

describe("SB13: the rebook against a check-in's lock shape (the dog row, then the pool)", () => {
  test(
    "a holder of Brodie's dog row that then asks for his pool: the rebook queues on the row, then both land",
    SKIP_WHEN_NO_DB,
    async () => {
      const clock = makeClock(FRI_4_MORNING);
      const manager = staffBookApp(MANAGER, { clock }).app;
      for (let round = 0; round < HELD_ROUNDS; round += 1) {
        const { family, s1 } = await familyWithS1(manager);
        const [brodie] = family.dogIds as [string, string];
        const pool = await debitPoolOf(s1);
        const before = await poolSum(pool);
        const holder = checkInShape(brodie, pool);
        // The rebook starts only once the row is held, and the holder asks for the pool only once
        // the rebook waits on that row; released on every path, so a failed round never strands it.
        const parked = (async () => {
          try {
            const pid = await holder.pid;
            const answer = rebook(manager, s1, toWed(family));
            return { answer, queued: await queuedBehind(pid) };
          } finally {
            holder.askForPool();
          }
        })();
        const { answer, queued } = await within(parked, `round ${round}: the hold`);
        assert.match(
          queued ?? 'nothing queued',
          /from "dogs".*for share/is,
          `round ${round}: the rebook waits on Brodie's dog row, at its FOR SHARE read`,
        );
        const [ended, rebooked] = await within(
          Promise.all([holder.ended, answer]),
          `round ${round}: the pair`,
        );
        assert.equal(ended, 'committed', `round ${round}: the holder`);
        assert.equal(rebooked.statusCode, 200, `round ${round}: ${rebooked.body}`);
        assert.equal(
          await poolSum(pool),
          before,
          `round ${round}: a move in one pool returns what it spends`,
        );
        await endRound();
      }
    },
  );
});
