import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { pool } from '../../src/db/pool.js';
import { registerBookingsRoute } from '../../src/routes/bookings.js';
import { registerStaffGroupClassesRoute } from '../../src/routes/staffGroupClasses.js';
import { FIXTURE_IDS } from './_fixture.js';
import {
  FIXTURE_OWNER_PRINCIPAL,
  FIXTURE_STAFF_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  makeContractApp,
  registerFixtureHooks,
} from './_harness.js';
import {
  allisonRows,
  enrolAllison,
  plantClassFamily,
  plantRun,
  removeClassFamilies,
  type ClassRun,
} from './_classRun.js';

/**
 * Item 110 Slice 2, attendance (designs/group-class-weeks-110.md R3.1, R3.7, R3.10 B10 and B16):
 * staff mark a dog *Here* or *Absent* at one class meeting, from that meeting's day in
 * America/Chicago on. The mark is one column on the booking: it moves no credit and no money,
 * writes no check-in and never moves `last_seen_on` (R20), and the family's own reads never
 * carry it. The run is Manners 1, Saturdays at 10:00 AM from Sat Nov 28 (`_classRun.ts`);
 * Waffles and Lola (she/her) are enrolled through `POST /enrollments`.
 */

registerFixtureHooks();

/** The route's clock, moved by each test. */
let clock = new Date('2026-12-19T16:52:00.000Z'); // Sat Dec 19, 10:52 AM CST

const staff = makeContractApp(FIXTURE_STAFF_PRINCIPAL);
registerStaffGroupClassesRoute(staff.app, { authenticate: staff.authenticate, now: () => clock });

/** Allison's own app: the attendance route (to be refused) and her bookings reads. */
const family = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
registerStaffGroupClassesRoute(family.app, { authenticate: family.authenticate, now: () => clock });
registerBookingsRoute(family.app, { authenticate: family.authenticate, now: () => clock });

after(async () => {
  await staff.app.close();
  await family.app.close();
});

/** A clock in America/Chicago (CST, UTC-6, all December): `chicago('2026-12-19', 10, 52)`. */
function chicago(day: string, hour: number, minute = 0): Date {
  const utc = new Date(`${day}T00:00:00.000Z`);
  return new Date(utc.getTime() + ((hour + 6) * 60 + minute) * 60_000);
}

function errorOf(res: { json: <T>() => T }): { code: string; message: string } {
  return res.json<{ error: { code: string; message: string } }>().error;
}

async function storedMark(bookingId: string): Promise<string | null> {
  const { rows } = await pool.query<{ class_attendance: string | null }>(
    `SELECT class_attendance FROM bookings WHERE id = $1`,
    [bookingId],
  );
  return rows[0]?.class_attendance ?? null;
}

/** A staff cancel of one meeting (unit 5, `lib/cancelClassMeeting.ts`), as it leaves the row. */
async function staffCancelled(bookingId: string, at: Date): Promise<void> {
  await pool.query(
    `UPDATE bookings SET status = 'cancelled', cancelled_at = $2, cancel_forfeited = false,
            cancelled_by = 'staff' WHERE id = $1`,
    [bookingId, at.toISOString()],
  );
}

function mark(
  bookingId: string,
  body: unknown,
  { key = randomUUID(), app = staff.app }: { key?: string; app?: typeof staff.app } = {},
) {
  return app.inject({
    method: 'PUT',
    url: `/staff/bookings/${bookingId}/class-attendance`,
    headers: { 'idempotency-key': key, 'content-type': 'application/json' },
    payload: JSON.stringify(body),
  });
}

/** Every table's rows, as one digest each (Slice 1's B7 instrument). */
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

/** The money and visit tables B10 names, counted one by one. */
async function moneyCounts(): Promise<Record<string, string>> {
  const { rows } = await pool.query<Record<string, string>>(
    `SELECT (SELECT count(*) FROM refunds)::text AS refunds,
            (SELECT count(*) FROM credit_ledger)::text AS credit_ledger,
            (SELECT count(*) FROM credit_ledger WHERE reason = 'settlement-return')::text AS settlements,
            (SELECT count(*) FROM charges)::text AS charges,
            (SELECT count(*) FROM invoices)::text AS invoices,
            (SELECT count(*) FROM checkin_events)::text AS checkin_events,
            (SELECT string_agg(id || '=' || coalesce(last_seen_on::text, '-'), ',' ORDER BY id)
               FROM dogs) AS last_seen_on`,
  );
  return rows[0] ?? {};
}

describe('item 110 Slice 2: class attendance', SKIP_WHEN_NO_DB, () => {
  let run: ClassRun;
  let waffles: string[];
  let lola: string[];

  before(async () => {
    run = await plantRun();
    await enrolAllison(run.id, [FIXTURE_IDS.dog1Id, FIXTURE_IDS.dog2Id]);
    const rows = await allisonRows(run.id);
    waffles = rows.get(FIXTURE_IDS.dog1Id) ?? [];
    lola = rows.get(FIXTURE_IDS.dog2Id) ?? [];
    assert.equal(waffles.length, 6, 'Waffles is in all six weeks');
    assert.equal(lola.length, 6, 'Lola is in all six weeks');
  });

  after(async () => {
    await removeClassFamilies();
  });

  test("B10: Absent, Here, then clear on Waffles' Week 4 writes the mark alone: no refund, credit, charge, invoice, settlement or check-in row, and no dog's last_seen_on moves", async () => {
    clock = new Date('2026-12-19T16:52:00.000Z');
    const weekFour = waffles[3]!;
    const digests = await tableDigests();
    const counts = await moneyCounts();

    const marks: unknown[] = [];
    for (const body of [{ mark: 'absent' }, { mark: 'present' }, { mark: null }]) {
      const res = await mark(weekFour, body);
      assert.equal(res.statusCode, 200, res.body);
      marks.push(res.json<{ class_attendance?: string }>().class_attendance);
    }
    assert.deepEqual(marks, ['absent', 'present', undefined]);

    assert.deepEqual(await moneyCounts(), counts, 'each money and visit table counted equal');
    const now = await tableDigests();
    for (const table of [
      'refunds',
      'credit_ledger',
      'charges',
      'invoices',
      'checkin_events',
      'dogs',
    ]) {
      assert.ok(digests.has(table), `${table} was read`);
    }
    assert.deepEqual(
      [...now].filter(([table, digest]) => digests.get(table) !== digest).map(([table]) => table),
      ['audit_log', 'bookings', 'idempotency_keys'],
    );
  });

  test('B16: the mark is on the staff read only: her GET /bookings and GET /bookings/:id never carry it; null clears it', async () => {
    clock = chicago('2026-12-19', 10, 52);
    const weekThree = waffles[2]!; // Sat Dec 12
    const marked = await mark(weekThree, { mark: 'present' });
    assert.equal(marked.statusCode, 200, marked.body);
    const wire = marked.json<{ id: string; category: string; class_attendance?: string }>();
    assert.deepEqual(
      [wire.id, wire.category, wire.class_attendance],
      [weekThree, 'group-class', 'present'],
    );
    assert.equal(await storedMark(weekThree), 'present');

    const listed = [];
    for (const view of ['upcoming', 'past']) {
      const res = await family.app.inject({ method: 'GET', url: `/bookings?view=${view}` });
      assert.equal(res.statusCode, 200, res.body);
      listed.push(...res.json<Array<{ id: string }>>());
    }
    const hers = listed.find((b) => b.id === weekThree);
    assert.ok(hers !== undefined, 'her list holds the class row');
    assert.equal('class_attendance' in hers, false, 'her list never carries the mark');
    const one = await family.app.inject({ method: 'GET', url: `/bookings/${weekThree}` });
    assert.equal(one.statusCode, 200, one.body);
    assert.equal(
      'class_attendance' in one.json<object>(),
      false,
      'her booking never carries the mark',
    );

    const cleared = await mark(weekThree, { mark: null });
    assert.equal(cleared.statusCode, 200, cleared.body);
    assert.equal('class_attendance' in cleared.json<object>(), false);
    assert.equal(await storedMark(weekThree), null);
  });

  test("B16: from the meeting's day in Chicago on: Fri Dec 18 4:00 PM and 11:30 PM CST are 409; Sat 6:00 AM and a week later are 200", async () => {
    const weekFour = lola[3]!; // Sat Dec 19, 10:00 AM
    const later = {
      code: 'conflict',
      message: `booking ${weekFour} is a class meeting on a later day, so it takes no attendance yet`,
    };
    const answers: Array<[string, number]> = [];
    for (const [label, at] of [
      ['Fri 4:00 PM', chicago('2026-12-18', 16)],
      ['Fri 11:30 PM', chicago('2026-12-18', 23, 30)],
    ] as const) {
      clock = at;
      const res = await mark(weekFour, { mark: 'absent' });
      answers.push([label, res.statusCode]);
      assert.deepEqual(errorOf(res), later, label);
    }
    assert.equal(
      clock.toISOString(),
      '2026-12-19T05:30:00.000Z',
      '11:30 PM CST is already Saturday in UTC',
    );
    assert.equal(await storedMark(weekFour), null, 'nothing written before the day');

    clock = chicago('2026-12-19', 6);
    const early = await mark(weekFour, { mark: 'absent' });
    answers.push(['Sat 6:00 AM', early.statusCode]);
    clock = chicago('2026-12-26', 10, 30);
    const weekLater = await mark(weekFour, { mark: 'present' });
    answers.push(['a week later', weekLater.statusCode]);
    assert.deepEqual(answers, [
      ['Fri 4:00 PM', 409],
      ['Fri 11:30 PM', 409],
      ['Sat 6:00 AM', 200],
      ['a week later', 200],
    ]);
    assert.equal(await storedMark(weekFour), 'present');
  });

  test('B16: a week staff cancelled (unit 5) is 409 and unchanged; a day-school row is 409', async () => {
    clock = chicago('2026-12-26', 10, 52);
    const weekFive = lola[4]!; // Sat Dec 26
    await staffCancelled(weekFive, chicago('2026-12-24', 9));
    const cancelled = await mark(weekFive, { mark: 'absent' });
    assert.equal(cancelled.statusCode, 409, cancelled.body);
    assert.deepEqual(errorOf(cancelled), {
      code: 'conflict',
      message: `booking ${weekFive} is cancelled, so it takes no attendance`,
    });
    assert.equal(await storedMark(weekFive), null, 'unchanged');

    const daySchool = await mark(FIXTURE_IDS.booking1Id, { mark: 'present' });
    assert.equal(daySchool.statusCode, 409, daySchool.body);
    assert.deepEqual(errorOf(daySchool), {
      code: 'conflict',
      message: `booking ${FIXTURE_IDS.booking1Id} is not a group class meeting`,
    });
  });

  test('B16: an owner is 403; an unknown or expired booking 404; a bad body 400; one key twice writes once', async () => {
    clock = chicago('2026-12-19', 10, 52);
    const weekFour = waffles[3]!;
    const owner = await mark(weekFour, { mark: 'present' }, { app: family.app });
    assert.equal(owner.statusCode, 403, owner.body);
    assert.deepEqual(errorOf(owner), {
      code: 'forbidden',
      message: 'only staff may mark class attendance',
    });

    const unknown = randomUUID();
    const missing = await mark(unknown, { mark: 'present' });
    assert.deepEqual(
      [missing.statusCode, errorOf(missing)],
      [404, { code: 'not_found', message: `booking ${unknown} not found` }],
    );
    const hendersons = await plantClassFamily(run);
    const gone = hendersons.rows[3]!;
    await pool.query(`UPDATE bookings SET expired_at = now() WHERE id = $1`, [gone]);
    const expired = await mark(gone, { mark: 'present' });
    assert.deepEqual(
      [expired.statusCode, errorOf(expired)],
      [404, { code: 'not_found', message: `booking ${gone} not found` }],
    );

    const bad = await mark(weekFour, { mark: 'late' });
    assert.equal(bad.statusCode, 400, bad.body);
    assert.equal(errorOf(bad).code, 'bad_request');
    assert.match(errorOf(bad).message, /^invalid body: /);

    const writes = async () =>
      (
        await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM audit_log WHERE table_name = 'bookings' AND row_pk = $1`,
          [weekFour],
        )
      ).rows[0]?.n ?? 0;
    const before = await writes();
    const key = randomUUID();
    const first = await mark(weekFour, { mark: 'absent' }, { key });
    const again = await mark(weekFour, { mark: 'absent' }, { key });
    assert.deepEqual([first.statusCode, again.statusCode], [200, 200], again.body);
    assert.deepEqual(again.json(), first.json());
    assert.equal((await writes()) - before, 1, 'one write');
    await mark(weekFour, { mark: null });
  });
});
