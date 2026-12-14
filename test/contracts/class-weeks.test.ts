import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import {
  CLASS_PLACE_MAX_CHARS,
  CLASS_TUTORIAL_LABEL_MAX_CHARS,
  CLASS_TUTORIAL_URL_MAX_CHARS,
  CLASS_WEEK_MAX_TUTORIALS,
  CLASS_WEEK_TEXT_MAX_CHARS,
  type BookingWire,
  type ClassWeekWire,
  type StaffCohortWire,
} from '../../src/contracts/wire.js';
import { pool } from '../../src/db/pool.js';
import { registerBookingsRoute } from '../../src/routes/bookings.js';
import { registerEnrollmentsRoute } from '../../src/routes/enrollments.js';
import { buildApp } from '../../src/server.js';
import { FIXTURE_IDS, FIXTURE_NOW } from './_fixture.js';
import {
  FIXTURE_OWNER_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  makeContractApp,
  registerFixtureHooks,
} from './_harness.js';
import { makeStripeStub } from './_stripeStub.js';

/**
 * Her #110, Slice 1 (wire 9.3.0-pre.4; designs/group-class-weeks-110.md §3, pins B2-B7): a running
 * class week by week. Staff routes run on the real `buildApp()`. The run is the fixture's puppy
 * run, with a dog enrolled through `POST /enrollments`, so its weeks and its bookings are the ones
 * production writes. B1 is `rs10-steps.test.ts`.
 */

registerFixtureHooks();

const RUN = FIXTURE_IDS.cohortPuppyId;
const OTHER_RUN = FIXTURE_IDS.cohortMannersId;
const OWNER = `owner:${FIXTURE_IDS.ownerId}`;
const TRAINER = `staff:${FIXTURE_IDS.staffDonavanId}:trainer`;
const MANAGER = `staff:${FIXTURE_IDS.staffAmberId}:manager`;

const app = buildApp();
const family = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
registerBookingsRoute(family.app, { authenticate: family.authenticate, now: FIXTURE_NOW });
registerEnrollmentsRoute(family.app, {
  authenticate: family.authenticate,
  stripe: makeStripeStub(),
  now: FIXTURE_NOW,
});

after(async () => {
  await app.close();
});

function readRun(id: string = RUN, principal = TRAINER) {
  return app.inject({
    method: 'GET',
    url: `/staff/cohorts/${id}`,
    headers: { 'x-dev-principal': principal },
  });
}

async function weeksOf(id: string = RUN): Promise<ClassWeekWire[]> {
  const res = await readRun(id);
  assert.equal(res.statusCode, 200, res.body);
  return res.json<StaffCohortWire>().meetings;
}

async function week(n: number): Promise<ClassWeekWire> {
  const found = (await weeksOf())[n - 1];
  assert.ok(found !== undefined, `week ${n}`);
  return found;
}

function patch(
  id: string,
  payload: unknown,
  { principal = TRAINER, key = randomUUID() }: { principal?: string; key?: string } = {},
) {
  return app.inject({
    method: 'PATCH',
    url: `/staff/class-meetings/${id}`,
    headers: {
      'x-dev-principal': principal,
      'idempotency-key': key,
      'content-type': 'application/json',
    },
    payload: JSON.stringify(payload),
  });
}

async function saved(id: string, payload: unknown): Promise<ClassWeekWire> {
  const res = await patch(id, payload);
  assert.equal(res.statusCode, 200, res.body);
  return res.json<ClassWeekWire>();
}

function errorCode(res: { json(): unknown }): string | undefined {
  return (res.json() as { error?: { code?: string } }).error?.code;
}

async function storedWeeks(): Promise<Map<string, string>> {
  const { rows } = await pool.query<{ id: string; stored: string }>(
    'SELECT id, m::text AS stored FROM class_meetings m',
  );
  return new Map(rows.map((r) => [r.id, r.stored]));
}

/** Every family booking in the run, in date order, as her app reads it. */
async function familyRows(): Promise<BookingWire[]> {
  const res = await family.app.inject({ method: 'GET', url: '/bookings?view=upcoming' });
  assert.equal(res.statusCode, 200, res.body);
  return res.json<BookingWire[]>().filter((b) => b.cohort_id === RUN);
}

describe('GET /staff/cohorts/:id', SKIP_WHEN_NO_DB, () => {
  test('a run and its weeks, by date, for any staff role; a week with nothing posted is empty, never missing', async () => {
    const res = await readRun(RUN, MANAGER);
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json<StaffCohortWire>();
    const catalog = await app.inject({
      method: 'GET',
      url: `/cohorts/${RUN}`,
      headers: { 'x-dev-principal': TRAINER },
    });
    assert.deepEqual(body.cohort, catalog.json());
    assert.deepEqual(
      body.meetings.map(({ id, ...rest }) => {
        assert.match(id, /^[0-9a-f-]{36}$/);
        return rest;
      }),
      ['2026-05-26', '2026-06-02', '2026-06-09', '2026-06-16'].map((day) => ({
        cohort_id: RUN,
        class_key: 'puppy',
        starts_at: `${day}T15:00:00.000Z`,
        duration_minutes: 50,
        location: 'fayetteville',
        learned: '',
        homework: '',
        tutorials: [],
        revision: 0,
        // Item 110 Slice 2: each week's files; none posted here.
        media: [],
      })),
    );
  });

  test('B2: an owner is 403 on both routes; an unknown or expired run, or meeting, is 404', async () => {
    const first = await week(1);
    assert.equal((await readRun(RUN, OWNER)).statusCode, 403);
    const owned = await patch(first.id, { revision: 0, learned: 'x' }, { principal: OWNER });
    assert.equal(owned.statusCode, 403, owned.body);

    const unknownRun = await readRun(randomUUID());
    assert.deepEqual([unknownRun.statusCode, errorCode(unknownRun)], [404, 'not_found']);
    const unknownWeek = await patch(randomUUID(), { revision: 0, learned: 'x' });
    assert.deepEqual([unknownWeek.statusCode, errorCode(unknownWeek)], [404, 'not_found']);

    const before = await storedWeeks();
    for (const [table, id] of [
      ['cohorts', RUN],
      ['class_meetings', first.id],
    ] as const) {
      await pool.query(`UPDATE ${table} SET expired_at = now() WHERE id = $1`, [id]);
      try {
        const res = await patch(first.id, { revision: 0, learned: 'x' });
        assert.deepEqual([res.statusCode, errorCode(res)], [404, 'not_found'], `${table} expired`);
        const read = await readRun();
        if (table === 'cohorts') assert.equal(read.statusCode, 404);
        else assert.equal(read.json<StaffCohortWire>().meetings.length, 3, 'only live weeks');
      } finally {
        await pool.query(`UPDATE ${table} SET expired_at = NULL WHERE id = $1`, [id]);
      }
    }
    assert.deepEqual(await storedWeeks(), before);
  });
});

describe('PATCH /staff/class-meetings/:id', SKIP_WHEN_NO_DB, () => {
  before(async () => {
    const res = await family.app.inject({
      method: 'POST',
      url: '/enrollments',
      headers: { 'idempotency-key': `weeks-enrol-${randomUUID()}` },
      payload: {
        cohort_id: RUN,
        dog_ids: [FIXTURE_IDS.dog1Id],
        payment_method_id: FIXTURE_IDS.paymentMethod1Id,
        pay_later: true,
      },
    });
    assert.equal(res.statusCode, 201, res.body);
  });

  test('B3: a week saves twice, an omitted box is unchanged, and every other week is byte-equal', async () => {
    const third = await week(3);
    const before = await storedWeeks();
    const links = [{ label: 'Loose leash', url: 'https://example.com/leash?v=1 2' }];

    const once = await saved(third.id, {
      revision: 0,
      place_label: 'Gulley Park',
      learned: '  Sit and stay.\nFour dogs.  ',
      tutorials: links,
    });
    assert.deepEqual(once, {
      ...third,
      place_label: 'Gulley Park',
      learned: 'Sit and stay.\nFour dogs.',
      tutorials: links,
      revision: 1,
    });
    const twice = await saved(third.id, { revision: 1, homework: 'Five minutes a day.' });
    assert.deepEqual(twice, { ...once, homework: 'Five minutes a day.', revision: 2 });
    const last = await saved(third.id, { revision: 2, place_label: null, tutorials: [] });
    assert.equal('place_label' in last, false);
    assert.deepEqual(
      { ...last, place_label: 'Gulley Park' },
      { ...twice, tutorials: [], revision: 3 },
    );
    assert.deepEqual(await week(3), last);

    const now = await storedWeeks();
    before.delete(third.id);
    now.delete(third.id);
    assert.equal(before.size, 7);
    assert.deepEqual(now, before);

    const { rows } = await pool.query<{ actor: string; learned: string }>(
      `SELECT actor, before ->> 'learned' AS learned FROM audit_log
        WHERE table_name = 'class_meetings' AND row_pk = $1 AND actor LIKE 'staff:%' ORDER BY id`,
      [third.id],
    );
    assert.deepEqual(
      rows.map((r) => r.learned),
      ['', 'Sit and stay.\nFour dogs.', 'Sit and stay.\nFour dogs.'],
      'the audit log keeps the text each save replaced',
    );
    assert.equal(rows[0]?.actor, `staff:${FIXTURE_IDS.staffDonavanId}`);
  });

  test('B4: two saves from one revision, both waiting on the row: one 200, one 409, and the 409 writes nothing', async () => {
    const second = await week(2);
    const blocker = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await blocker.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM class_meetings WHERE id = $1 FOR UPDATE', [second.id]);
      const { revision } = second;
      const saves = ['Hers', 'His'].map(async (learned) => ({
        learned,
        res: await patch(second.id, { revision, learned }),
      }));
      for (let waiting = 0, tries = 0; waiting < 2; tries += 1) {
        assert.ok(tries < 200, `${waiting} of 2 saves reached the row`);
        await new Promise((done) => setTimeout(done, 25));
        const { rows } = await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        waiting = rows[0]?.n ?? 0;
      }
      await blocker.query('COMMIT');
      const answers = await Promise.all(saves);
      assert.deepEqual(answers.map((a) => a.res.statusCode).sort(), [200, 409]);
      const lost = answers.find((a) => a.res.statusCode === 409);
      assert.ok(lost !== undefined);
      const { error } = lost.res.json<{ error: { code: string; details?: unknown } }>();
      assert.deepEqual([error.code, error.details], ['conflict', undefined]);
      const won = answers.find((a) => a.res.statusCode === 200);
      const stored = await week(2);
      assert.deepEqual([stored.learned, stored.revision], [won?.learned, revision + 1]);
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      await blocker.end();
    }
  });

  test('B4: the same key twice is 200 twice and one write; a new key from that revision is 409; one key on another week is refused', async () => {
    const second = await week(2);
    const body = { revision: second.revision, homework: 'Once.' };
    const key = randomUUID();
    const first = await patch(second.id, body, { key });
    const again = await patch(second.id, body, { key });
    assert.deepEqual([first.statusCode, again.statusCode], [200, 200], again.body);
    assert.deepEqual(again.json(), first.json());
    assert.equal((await week(2)).revision, second.revision + 1);
    assert.equal((await patch(second.id, body)).statusCode, 409);
    const other = await patch((await week(1)).id, body, { key });
    assert.deepEqual([other.statusCode, errorCode(other)], [422, 'idempotency_mismatch']);
    const keyless = await app.inject({
      method: 'PATCH',
      url: `/staff/class-meetings/${second.id}`,
      headers: { 'x-dev-principal': TRAINER },
      payload: { revision: second.revision + 1, homework: 'No key.' },
    });
    assert.deepEqual([keyless.statusCode, errorCode(keyless)], [400, 'bad_request']);
    const ahead = await patch(second.id, { revision: second.revision + 2, homework: 'x' });
    assert.equal(ahead.statusCode, 409, 'a revision not yet reached is stale too');
  });

  test('B5: each limit, an unknown key, a link that is not http(s) and a NUL in any text are 400 and write nothing', async () => {
    const first = await week(1);
    const { revision } = first;
    const link = { label: 'Video', url: 'https://example.com/a' };
    const of = (n: number): string => 'a'.repeat(n);
    const longUrl = (n: number): string => `https://example.com/${of(n - 20)}`;
    const refused: Record<string, unknown> = {
      'revision alone': {},
      'no revision': { revision: undefined, learned: 'x' },
      'an unknown key': { learned: 'x', starts_at: '2026-06-01T15:00:00Z' },
      'a null box': { learned: null },
      'place over its limit': { place_label: of(CLASS_PLACE_MAX_CHARS + 1) },
      'learned over its limit': { learned: of(CLASS_WEEK_TEXT_MAX_CHARS + 1) },
      'homework over its limit': { homework: of(CLASS_WEEK_TEXT_MAX_CHARS + 1) },
      'a link too many': { tutorials: Array(CLASS_WEEK_MAX_TUTORIALS + 1).fill(link) },
      'a label over its limit': {
        tutorials: [{ ...link, label: of(CLASS_TUTORIAL_LABEL_MAX_CHARS + 1) }],
      },
      'an address over its limit': {
        tutorials: [{ ...link, url: longUrl(CLASS_TUTORIAL_URL_MAX_CHARS + 1) }],
      },
      'an empty label': { tutorials: [{ ...link, label: '  ' }] },
      'an unknown key on a link': { tutorials: [{ ...link, kind: 'pdf' }] },
      'a NUL in learned': { learned: 'a\u0000b' },
      'a NUL in homework': { homework: 'a\u0000b' },
      'a NUL in a label': { tutorials: [{ ...link, label: 'a\u0000b' }] },
      'a NUL in an address': { tutorials: [{ ...link, url: 'https://example.com/\u0000' }] },
      'a NUL in place_label': { place_label: '\u0000' },
    };
    for (const url of [
      'javascript:alert(1)',
      ' JavaScript:alert(1)',
      'java\nscript:alert(1)',
      '\u0001javascript:alert(1)',
      'data:text/html,x',
      'ftp://example.com',
      'mailto:a@example.com',
      'example.com/a',
      'https://',
      'https:example.com',
      '',
    ]) {
      refused[`the address ${JSON.stringify(url)}`] = { tutorials: [{ ...link, url }] };
    }
    const before = await storedWeeks();
    const wrong: string[] = [];
    for (const [name, body] of Object.entries(refused)) {
      const res = await patch(first.id, { revision, ...(body as object) });
      if (res.statusCode !== 400 || errorCode(res) !== 'bad_request') {
        wrong.push(`${name}: ${res.statusCode} ${res.body}`);
      }
    }
    assert.deepEqual(wrong, []);
    assert.deepEqual(await storedWeeks(), before);

    // At every limit, with half an emoji where a box cut one in two: saved, not refused.
    const atLimits = await saved(first.id, {
      revision,
      place_label: of(CLASS_PLACE_MAX_CHARS),
      learned: ` ${of(CLASS_WEEK_TEXT_MAX_CHARS)}\n`,
      homework: of(CLASS_WEEK_TEXT_MAX_CHARS),
      tutorials: Array(CLASS_WEEK_MAX_TUTORIALS).fill({
        label: `${of(CLASS_TUTORIAL_LABEL_MAX_CHARS - 1)}\ud83d`,
        url: longUrl(CLASS_TUTORIAL_URL_MAX_CHARS),
      }),
    });
    assert.equal(atLimits.tutorials.length, CLASS_WEEK_MAX_TUTORIALS);
    assert.equal(atLimits.learned.length, CLASS_WEEK_TEXT_MAX_CHARS);
    assert.deepEqual(await week(1), atLimits, 'what the save answered is what is stored');
    await saved(first.id, {
      revision: atLimits.revision,
      place_label: null,
      learned: '',
      homework: '',
      tutorials: [],
    });
  });

  test("B6: the family's row for that week alone carries place_label; null, or text with nothing to see, removes it", async () => {
    const weeks = await weeksOf();
    const rows = await familyRows();
    assert.deepEqual(
      rows.map((b) => b.date),
      weeks.map((w) => w.starts_at),
      "her bookings are at the weeks' own instants",
    );
    assert.deepEqual(
      rows.map((b) => b.place_label),
      [undefined, undefined, undefined, undefined],
    );
    // Another run meets at the same instants, at its own place: hers never shows it.
    await pool.query(
      `INSERT INTO class_meetings (cohort_id, location, starts_at, duration_minutes, place_label)
       SELECT $2, location, starts_at, duration_minutes, 'Their park' FROM class_meetings WHERE cohort_id = $1`,
      [RUN, OTHER_RUN],
    );

    const moved = await saved(weeks[1]!.id, {
      revision: weeks[1]!.revision,
      place_label: '  Gulley Park ',
    });
    assert.equal(moved.place_label, 'Gulley Park');
    const after = await familyRows();
    assert.deepEqual(
      after.map((b) => b.place_label),
      [undefined, 'Gulley Park', undefined, undefined],
    );
    assert.deepEqual(
      after.map((b) => b.location),
      rows.map((b) => b.location),
      'the campus is unchanged',
    );
    const one = await family.app.inject({ method: 'GET', url: `/bookings/${after[1]!.id}` });
    assert.deepEqual(one.json(), after[1]);

    // A family that has left the class keeps no place to read (§7: "A place: the class's families").
    await pool.query(`UPDATE bookings SET status = 'cancelled' WHERE id = $1`, [after[1]!.id]);
    const left = await family.app.inject({ method: 'GET', url: `/bookings/${after[1]!.id}` });
    assert.equal('place_label' in left.json<BookingWire>(), false);
    await pool.query(`UPDATE bookings SET status = 'upcoming' WHERE id = $1`, [after[1]!.id]);
    // Nor does a week taken off the run lend its place to anyone.
    await pool.query('UPDATE class_meetings SET expired_at = now() WHERE id = $1', [moved.id]);
    assert.deepEqual(await familyRows(), rows);
    await pool.query('UPDATE class_meetings SET expired_at = NULL WHERE id = $1', [moved.id]);

    let { revision } = moved;
    for (const usual of [null, '   ', '\u200b\u00a0']) {
      const back = await saved(moved.id, { revision, place_label: usual });
      assert.equal('place_label' in back, false, JSON.stringify(usual));
      assert.deepEqual(await familyRows(), rows);
      const again = await saved(moved.id, { revision: back.revision, place_label: 'Gulley Park' });
      revision = again.revision;
    }
  });

  test('B7: a save writes its week, its audit row and its key, and nothing else: no notice, credit, refund or settlement row', async () => {
    const fourth = await week(4);
    const before = await tableDigests();
    await saved(fourth.id, {
      revision: fourth.revision,
      place_label: 'Wilson Park',
      learned: 'Recall.',
      homework: 'Recall, at home.',
      tutorials: [{ label: 'Recall', url: 'http://example.com' }],
    });
    const now = await tableDigests();
    for (const table of [
      'scheduled_notifications',
      'notifications',
      'credit_ledger',
      'refunds',
      'charges',
      'invoices',
      'checkin_events',
      'bookings',
    ]) {
      assert.ok(before.has(table), `${table} was read`);
    }
    assert.deepEqual(
      [...now].filter(([table, digest]) => before.get(table) !== digest).map(([table]) => table),
      ['audit_log', 'class_meetings', 'idempotency_keys'],
    );
  });
});

/** Every table's rows, as one digest each. */
async function tableDigests(): Promise<Map<string, string>> {
  const { rows: tables } = await pool.query<{ name: string }>(
    `SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`,
  );
  const digests = new Map<string, string>();
  for (const { name } of tables) {
    const { rows } = await pool.query<{ digest: string }>(
      `SELECT md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) AS digest FROM "${name}" t`,
    );
    digests.set(name, rows[0]?.digest ?? '');
  }
  return digests;
}
