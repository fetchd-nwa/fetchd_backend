import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, test } from 'node:test';
import { inArray } from 'drizzle-orm';
import type pg from 'pg';
import { db } from '../../src/db/client.js';
import { pool } from '../../src/db/pool.js';
import { bookings, dogCompletedPrograms } from '../../src/db/schema/schema.js';
import { CURRICULUM_PROGRAMS } from '../../src/lib/alumni.js';
import { registerStaffAlumniRoute } from '../../src/routes/staffAlumni.js';
import { createBookableDog, removeDogs } from './_dayFixture.js';
import { FIXTURE_IDS } from './_fixture.js';
import {
  FIXTURE_STAFF_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  makeContractApp,
  registerFixtureHooks,
} from './_harness.js';
import { clearPlantedPools, plantLot, waitForBlockedBackends } from './_poolFixture.js';
import { at, boardApp, createSession, makeClock, removeSessions, verb } from './_checkinFixture.js';
import { advisoryIsFree, clearOrderWorld, orderApp, part, post } from './_bookingOrderFixture.js';

/**
 * The board's one new lock edge, on real connections (`db/locks.ts`): a verb takes the
 * booking row, then the dog row (`no key update`, the check-in's clock), then the pool.
 * Each test parks the real verb on one lock a third connection holds and proves, without
 * waiting, which lock the verb already holds. A statement trace cannot see this order.
 */

registerFixtureHooks();
const dogs: string[] = [];
const sessions: string[] = [];
afterEach(async () => {
  await clearOrderWorld();
  await removeSessions(sessions.splice(0));
  await clearPlantedPools();
});
after(async () => {
  if (dogs.length > 0) await db.delete(dogCompletedPrograms).where(inArray(dogCompletedPrograms.dogId, dogs));
  await removeDogs(dogs);
});

const DAY = '2026-10-13';

async function hold(
  sql: string,
  params: unknown[],
): Promise<{ client: pg.PoolClient; pid: number }> {
  const client = await pool.connect();
  await client.query('BEGIN');
  const { rows } = await client.query<{ pid: number }>('select pg_backend_pid() as pid');
  await client.query(sql, params);
  return { client, pid: rows[0]!.pid };
}

async function release(held: { client: pg.PoolClient }): Promise<void> {
  await held.client.query('ROLLBACK');
  held.client.release();
}

async function untilBlockedBy(pid: number): Promise<string> {
  for (let tries = 0; tries < 500; tries += 1) {
    const { rows } = await pool.query<{ query: string }>(
      `SELECT query FROM pg_stat_activity
        WHERE datname = current_database() AND $1 = ANY (pg_blocking_pids(pid))`,
      [pid],
    );
    if (rows[0] !== undefined) return rows[0].query;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`nobody queued behind backend ${pid}`);
}

/** Is this row lock free right now? Never waits. */
async function rowIsFree(sql: string, params: unknown[]): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(sql, params);
    return true;
  } catch (err) {
    if ((err as { code?: string }).code === '55P03') return false;
    throw err;
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

test(
  "a check-in holds the booking row while it waits on the dog's row (booking before dog)",
  SKIP_WHEN_NO_DB,
  async () => {
    const dogId = await createBookableDog(dogs);
    const lotId = await plantLot({ credits: 2, expiresAt: at('2027-06-01', '12:00') });
    const { bookingId } = await createSession({
      dogIds: [dogId],
      date: DAY,
      lotId,
      ledger: sessions,
    });
    const app = boardApp(FIXTURE_STAFF_PRINCIPAL, makeClock(at(DAY, '07:35')));

    // The alumni record's lock on the dog, as `dogsRepository.lockForAlumniUpdate` takes it.
    const dogLock = await hold('SELECT 1 FROM dogs WHERE id = $1 FOR NO KEY UPDATE', [dogId]);
    const checkingIn = verb(app, { bookingId, dogId, verb: 'check-in' });
    try {
      const waiting = await untilBlockedBy(dogLock.pid);
      assert.match(waiting, /"dogs"/, 'the check-in waits on the dog row');
      assert.equal(
        await rowIsFree('SELECT 1 FROM bookings WHERE id = $1 FOR UPDATE NOWAIT', [bookingId]),
        false,
        'and already holds the booking row',
      );
    } finally {
      await release(dogLock);
    }
    assert.equal((await checkingIn).statusCode, 200);
  },
);

test(
  "a re-check-in owed a credit holds the dog's row while it waits on the pool (dog before pool)",
  SKIP_WHEN_NO_DB,
  async () => {
    const dogId = await createBookableDog(dogs);
    const lotId = await plantLot({ credits: 2, expiresAt: at('2027-06-01', '12:00') });
    const { bookingId } = await createSession({
      dogIds: [dogId],
      date: DAY,
      lotId,
      ledger: sessions,
    });
    const clock = makeClock(at(DAY, '07:35'));
    const app = boardApp(FIXTURE_STAFF_PRINCIPAL, clock);
    assert.equal((await verb(app, { bookingId, dogId, verb: 'check-in' })).statusCode, 200);
    clock.set(at(DAY, '11:00'));
    const early = await verb(app, {
      bookingId,
      dogId,
      verb: 'check-out',
      body: { reissue_credit: true },
    });
    assert.equal(early.statusCode, 200, early.body);

    clock.set(at(DAY, '14:30'));
    const poolKey = `pool:${FIXTURE_IDS.ownerId}:bentonville:school:regular`;
    const poolLock = await hold('SELECT pg_advisory_xact_lock(hashtext($1))', [poolKey]);
    const back = verb(app, { bookingId, dogId, verb: 'check-in' });
    try {
      const waiting = await untilBlockedBy(poolLock.pid);
      assert.match(waiting, /pg_advisory_xact_lock/, 'the re-check-in waits on the pool');
      assert.equal(
        await rowIsFree('SELECT 1 FROM dogs WHERE id = $1 FOR NO KEY UPDATE NOWAIT', [dogId]),
        false,
        "and already holds the dog's row",
      );
    } finally {
      await release(poolLock);
    }
    assert.equal((await back).statusCode, 200);
  },
);

// ── The order's edge (9.1.0, O-CREDITS §11 L2): advisory `dog:` → capacity → dog rows
// `FOR SHARE` → pools. `POST /booking-orders` reads the alumni flags under a row lock so a
// staff grant serialises with it, and takes those rows before any pool.

const ORDER_DAY = '2037-11-23';
const ORDER_CLOCK = at('2037-11-18', '12:00');

test(
  "an order holds its dogs' rows `FOR SHARE` and its capacity key while it waits on the pool (dog rows before pool)",
  SKIP_WHEN_NO_DB,
  async () => {
    const dogId = await createBookableDog(dogs);
    await plantLot({ credits: 1, expiresAt: '2037-12-31T18:00:00.000Z' });
    const { app } = orderApp({ clock: makeClock(ORDER_CLOCK) });

    const alumniPool = `pool:${FIXTURE_IDS.ownerId}:bentonville:school:alumni`;
    const poolLock = await hold('SELECT pg_advisory_xact_lock(hashtext($1))', [alumniPool]);
    const ordering = post(app, {
      parts: [part({ category: 'day-school', dogs: [dogId], dates: [ORDER_DAY] })],
    });
    try {
      const waiting = await untilBlockedBy(poolLock.pid);
      assert.match(waiting, /pg_advisory_xact_lock/, 'the order waits on the pool');
      assert.equal(
        await rowIsFree('SELECT 1 FROM dogs WHERE id = $1 FOR NO KEY UPDATE NOWAIT', [dogId]),
        false,
        "and already holds the dog's row",
      );
      assert.equal(
        await advisoryIsFree(`capacity:bentonville:${ORDER_DAY}`),
        false,
        'and its capacity key',
      );
    } finally {
      await release(poolLock);
    }
    assert.equal((await ordering).statusCode, 201);
  },
);

test(
  'an order and a re-check-in owed a credit, one dog and one pool, queued behind a held pool: both finish, no cycle (the order never asks for a booking row)',
  SKIP_WHEN_NO_DB,
  async () => {
    const dogId = await createBookableDog(dogs);
    const lotId = await plantLot({ credits: 2, expiresAt: at('2027-06-01', '12:00') });
    await plantLot({ credits: 1, expiresAt: '2037-12-31T18:00:00.000Z' });
    const { bookingId } = await createSession({
      dogIds: [dogId],
      date: DAY,
      lotId,
      ledger: sessions,
    });
    const clock = makeClock(at(DAY, '07:35'));
    const board = boardApp(FIXTURE_STAFF_PRINCIPAL, clock);
    assert.equal((await verb(board, { bookingId, dogId, verb: 'check-in' })).statusCode, 200);
    clock.set(at(DAY, '11:00'));
    const early = await verb(board, {
      bookingId,
      dogId,
      verb: 'check-out',
      body: { reissue_credit: true },
    });
    assert.equal(early.statusCode, 200, early.body);
    clock.set(at(DAY, '14:30'));
    const { app } = orderApp({ clock: makeClock(ORDER_CLOCK) });

    const regularPool = `pool:${FIXTURE_IDS.ownerId}:bentonville:school:regular`;
    const poolLock = await hold('SELECT pg_advisory_xact_lock(hashtext($1))', [regularPool]);
    let ordering: ReturnType<typeof post> | undefined;
    let back: ReturnType<typeof verb> | undefined;
    try {
      ordering = post(app, {
        parts: [part({ category: 'day-school', dogs: [dogId], dates: [ORDER_DAY] })],
      });
      await untilBlockedBy(poolLock.pid);
      back = verb(board, { bookingId, dogId, verb: 'check-in' });
      await waitForBlockedBackends(2);
    } finally {
      await release(poolLock);
    }
    const [ordered, checkedIn] = await Promise.all([ordering, back]);
    assert.equal(ordered!.statusCode, 201, ordered!.body);
    assert.equal(checkedIn!.statusCode, 200, checkedIn!.body);
  },
);

// ── Her #43 (9.3.0-pre.2; designs/alumni-leftover-days.md §2.4, §4.1 B10): the alumni record
// now takes claim → advisory `dog:` → charges → booking rows → the dog row → pools. Against a
// check-in of her today day (booking row → dog row) that is a wait, never a cycle. ─────────

async function fourCoursesDog(): Promise<string> {
  const dogId = await createBookableDog(dogs);
  await db.insert(dogCompletedPrograms).values(
    CURRICULUM_PROGRAMS.slice(0, -1).map((program) => ({ dogId, program, completedByStaffId: FIXTURE_IDS.staffRachelId })),
  );
  return dogId;
}

function recordLast(clock: ReturnType<typeof makeClock>, dogId: string) {
  const { app, authenticate } = makeContractApp(FIXTURE_STAFF_PRINCIPAL);
  registerStaffAlumniRoute(app, { authenticate, now: clock.now });
  return app.inject({
    method: 'POST',
    url: `/staff/dogs/${dogId}/completed-programs`,
    headers: { 'idempotency-key': `b10-${randomUUID()}` },
    payload: { program: CURRICULUM_PROGRAMS[CURRICULUM_PROGRAMS.length - 1] },
  });
}

async function bookingStatus(id: string): Promise<string | undefined> {
  const [row] = await db.select({ status: bookings.status }).from(bookings).where(inArray(bookings.id, [id]));
  return row?.status;
}

test(
  "B10 #43: a check-in of her today day holding the booking row, then the record: the record waits on that row, no 40P01, and the check-in first means the day stands",
  SKIP_WHEN_NO_DB,
  async () => {
    const dogId = await fourCoursesDog();
    const lotId = await plantLot({ credits: 1, expiresAt: at('2027-06-01', '12:00') });
    const { bookingId } = await createSession({ dogIds: [dogId], date: DAY, lotId, ledger: sessions });
    const board = boardApp(FIXTURE_STAFF_PRINCIPAL, makeClock(at(DAY, '07:35')));

    // The check-in parks on her dog row, holding her booking row (the first test above).
    const dogLock = await hold('SELECT 1 FROM dogs WHERE id = $1 FOR NO KEY UPDATE', [dogId]);
    let checkingIn: ReturnType<typeof verb> | undefined;
    let recording: ReturnType<typeof recordLast> | undefined;
    try {
      checkingIn = verb(board, { bookingId, dogId, verb: 'check-in' });
      await untilBlockedBy(dogLock.pid);
      recording = recordLast(makeClock(at(DAY, '07:40')), dogId);
      await waitForBlockedBackends(2);
      assert.equal(
        await advisoryIsFree(`dog:${dogId}`),
        false,
        'the record holds her dog: key while it waits on the booking row',
      );
    } finally {
      await release(dogLock);
    }
    const [checkedIn, recorded] = await Promise.all([checkingIn, recording]);
    assert.equal(checkedIn!.statusCode, 200, checkedIn!.body);
    assert.equal(recorded!.statusCode, 201, recorded!.body);
    assert.equal(await bookingStatus(bookingId), 'upcoming', 'a checked-in day was cancelled');
  },
);

test(
  "B10 #43: the record holding her booking row while it waits on her dog row, then a check-in: the check-in waits, no 40P01, and the record first means the check-in meets a cancelled share",
  SKIP_WHEN_NO_DB,
  async () => {
    const dogId = await fourCoursesDog();
    const lotId = await plantLot({ credits: 1, expiresAt: at('2027-06-01', '12:00') });
    const { bookingId } = await createSession({ dogIds: [dogId], date: DAY, lotId, ledger: sessions });
    const board = boardApp(FIXTURE_STAFF_PRINCIPAL, makeClock(at(DAY, '07:35')));

    const dogLock = await hold('SELECT 1 FROM dogs WHERE id = $1 FOR NO KEY UPDATE', [dogId]);
    let checkingIn: ReturnType<typeof verb> | undefined;
    let recording: ReturnType<typeof recordLast> | undefined;
    try {
      recording = recordLast(makeClock(at(DAY, '07:40')), dogId);
      const waiting = await untilBlockedBy(dogLock.pid);
      assert.match(waiting, /"dogs"/, 'the record waits on the dog row');
      assert.equal(
        await rowIsFree('SELECT 1 FROM bookings WHERE id = $1 FOR UPDATE NOWAIT', [bookingId]),
        false,
        'and already holds the booking row',
      );
      checkingIn = verb(board, { bookingId, dogId, verb: 'check-in' });
      await waitForBlockedBackends(2);
    } finally {
      await release(dogLock);
    }
    const [recorded, checkedIn] = await Promise.all([recording, checkingIn]);
    assert.equal(recorded!.statusCode, 201, recorded!.body);
    assert.equal(await bookingStatus(bookingId), 'cancelled');
    assert.ok(
      checkedIn!.statusCode >= 400 && checkedIn!.statusCode < 500,
      `the check-in met a cancelled share: ${checkedIn!.statusCode} ${checkedIn!.body}`,
    );
  },
);
