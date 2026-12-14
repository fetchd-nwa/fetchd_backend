import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { pool } from '../../src/db/pool.js';
import type { ExpoPushMessage } from '../../src/lib/expoPush.js';
import { registerStaffGroupClassesRoute } from '../../src/routes/staffGroupClasses.js';
import { runSchedulerTickOnce } from '../../src/workers/scheduler.js';
import { makeExpoPushStub, type ExpoPushStub } from './_expoPushStub.js';
import { FIXTURE_IDS } from './_fixture.js';
import {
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
  type ClassFamily,
  type ClassRun,
} from './_classRun.js';
import { waitForBlockedBackends } from './_poolFixture.js';
import { makeR2Stub } from './_r2Stub.js';
import { makeStripeStub } from './_stripeStub.js';

/**
 * Item 110 Slice 2, the place push (designs/group-class-weeks-110.md R3.6, rule S; R3.10 B11,
 * B17 to B20; R3.11 E1 to E3). When staff give a class week a new place before it meets, each
 * family with a dog coming that week is told once, if what they believe is not the new place:
 * the place in their notice that never went, else the week's place before this save.
 *
 * Every road is the production one: `PATCH /staff/class-meetings/:id` on the route's clock, then
 * the minute tick (`runSchedulerTickOnce`) with an Expo stub recording what each phone was sent.
 * The run is Manners 1 at Fayetteville, Saturdays at 10:00 AM (`_classRun.ts`); the fixture class
 * is named "Group Manners 1 (fixture)". Allison's Waffles and Lola (she/her) enrol through
 * `POST /enrollments`; other families are planted.
 */

registerFixtureHooks();

const CLASS = 'Group Manners 1 (fixture)';
const TOKEN_PREFIX = 'ExponentPushToken[s2-move-';

let clock = new Date('2026-12-15T20:10:00.000Z');
const staff = makeContractApp(FIXTURE_STAFF_PRINCIPAL);
registerStaffGroupClassesRoute(staff.app, { authenticate: staff.authenticate, now: () => clock });

after(async () => {
  await staff.app.close();
});

/** A clock in America/Chicago (CST, UTC-6, December and January). */
function chicago(day: string, hour: number, minute = 0, second = 0): Date {
  const utc = new Date(`${day}T00:00:00.000Z`);
  return new Date(utc.getTime() + (((hour + 6) * 60 + minute) * 60 + second) * 1000);
}

async function revisionOf(weekId: string): Promise<number> {
  const { rows } = await pool.query<{ revision: number }>(
    `SELECT revision FROM class_meetings WHERE id = $1`,
    [weekId],
  );
  return rows[0]!.revision;
}

/** Staff save one week's place (`null`: back to the campus) at `at`. */
async function movePlace(weekId: string, place: string | null, at: Date): Promise<void> {
  clock = at;
  const res = await staff.app.inject({
    method: 'PATCH',
    url: `/staff/class-meetings/${weekId}`,
    headers: { 'idempotency-key': randomUUID() },
    payload: { revision: await revisionOf(weekId), place_label: place },
  });
  assert.equal(res.statusCode, 200, res.body);
}

/** The minute tick; its media phase gets the R2 stub, so no tick here reaches the network. */
async function tick(expoPush: ExpoPushStub, at: Date): Promise<void> {
  await runSchedulerTickOnce({ expoPush, stripe: makeStripeStub(), r2: makeR2Stub(), now: at });
}

/** The place pushes a phone was sent, in order. */
function moves(expoPush: ExpoPushStub, token: string): ExpoPushMessage[] {
  return expoPush.calls
    .flatMap((call) => call.messages)
    .filter((m) => m.to === token && m.data?.type === 'class-meeting-moved');
}

async function phone(ownerId: string): Promise<string> {
  const token = `${TOKEN_PREFIX}${randomUUID()}]`;
  await pool.query(
    `INSERT INTO device_tokens (owner_id, expo_push_token, platform) VALUES ($1, $2, 'ios')`,
    [ownerId, token],
  );
  return token;
}

interface QueueRow {
  owner_id: string;
  dedupe_key: string;
  status: string;
  title: string;
  body: string;
  booking_id: string | null;
  dog_id: string | null;
  deep_link_path: string | null;
}

async function queueOf(weekId: string): Promise<QueueRow[]> {
  const { rows } = await pool.query<QueueRow>(
    `SELECT owner_id, dedupe_key, status, title, body, booking_id, dog_id, deep_link_path
       FROM scheduled_notifications WHERE dedupe_key LIKE $1 ORDER BY created_at, id`,
    [`class-meeting-moved:${weekId}:%`],
  );
  return rows;
}

describe('item 110 Slice 2: the place push', SKIP_WHEN_NO_DB, () => {
  let run: ClassRun;
  let later: ClassRun;
  let herPhone: string;
  let waffles: string[];
  let lola: string[];

  before(async () => {
    run = await plantRun();
    await enrolAllison(run.id, [FIXTURE_IDS.dog1Id, FIXTURE_IDS.dog2Id]);
    const rows = await allisonRows(run.id);
    waffles = rows.get(FIXTURE_IDS.dog1Id) ?? [];
    lola = rows.get(FIXTURE_IDS.dog2Id) ?? [];
    herPhone = await phone(FIXTURE_IDS.ownerId);
    // E3's run: Saturdays from Jan 9, 2027.
    later = await plantRun({ start: '2027-01-09T16:00:00.000Z' });
  });

  after(async () => {
    await pool.query(`DELETE FROM device_tokens WHERE expo_push_token LIKE $1`, [
      `${TOKEN_PREFIX}%`,
    ]);
    // The queue first: a sent row points at its feed row (no ON DELETE).
    await pool.query(
      `DELETE FROM scheduled_notifications WHERE owner_id = $1 AND dedupe_key LIKE 'class-meeting-moved:%'`,
      [FIXTURE_IDS.ownerId],
    );
    await pool.query(
      `DELETE FROM notifications WHERE owner_id = $1 AND type = 'class-meeting-moved'`,
      [FIXTURE_IDS.ownerId],
    );
    await removeClassFamilies();
  });

  // -----------------------------------------------------------------------------------------
  // B20
  // -----------------------------------------------------------------------------------------

  test('B20: a words-only save queues nothing', async () => {
    const weekOne = run.weeks[0]!;
    clock = chicago('2026-11-24', 9);
    const res = await staff.app.inject({
      method: 'PATCH',
      url: `/staff/class-meetings/${weekOne.id}`,
      headers: { 'idempotency-key': randomUUID() },
      payload: { revision: 0, learned: 'Name game.', homework: 'Sit at doors.' },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(await queueOf(weekOne.id), []);
  });

  // -----------------------------------------------------------------------------------------
  // B17
  // -----------------------------------------------------------------------------------------

  test("B17: one notice per family, opening their first dog by name's booking; a cancelled week, a withdrawn family, another run: none; master switch off: feed row, no push; every category muted: pushed", async () => {
    const weekTwo = run.weeks[1]!; // Sat Dec 5
    const cancelledWeek = await plantClassFamily(run, { name: 'The Okafors', dogName: 'Juniper' });
    await pool.query(
      `UPDATE bookings SET status = 'cancelled', cancelled_at = now(), cancelled_by = 'staff' WHERE id = $1`,
      [cancelledWeek.rows[1]],
    );
    const withdrawn = await plantClassFamily(run, { name: 'The Lindqvists', dogName: 'Moose' });
    await pool.query(
      `UPDATE bookings SET status = 'cancelled', cancelled_at = now(), cancelled_by = 'owner' WHERE id = ANY($1::uuid[])`,
      [withdrawn.rows],
    );
    const elsewhere = await plantClassFamily(later, { name: 'The Patels', dogName: 'Mango' });
    const switchedOff = await plantClassFamily(run, { name: 'The Nguyens', dogName: 'Pepper' });
    await pool.query(`UPDATE owners SET push_notifications_enabled = false WHERE id = $1`, [
      switchedOff.ownerId,
    ]);
    const allMuted = await plantClassFamily(run, { name: 'The Garcias', dogName: 'Biscuit' });
    await pool.query(`UPDATE owners SET push_notification_categories = $2 WHERE id = $1`, [
      allMuted.ownerId,
      JSON.stringify({
        'booking-confirmations': false,
        'booking-reminders': false,
        'report-cards': false,
        'session-photos': false,
        'urgent-updates': false,
        announcements: false,
      }),
    ]);
    const phones = new Map<ClassFamily | 'allison', string>([['allison', herPhone]]);
    for (const f of [cancelledWeek, withdrawn, elsewhere, switchedOff, allMuted]) {
      phones.set(f, await phone(f.ownerId));
    }

    await movePlace(weekTwo.id, 'Gulley Park', chicago('2026-12-01', 14, 10));
    const queued = await queueOf(weekTwo.id);
    const body = 'Sat, Dec 5 at 10:00 AM is now at Gulley Park, not the Fayetteville campus.';
    const revision = await revisionOf(weekTwo.id);
    const lolaWeekTwo = lola[1]!;
    const expected = (ownerId: string, bookingId: string, dogId: string) => ({
      owner_id: ownerId,
      dedupe_key: `class-meeting-moved:${weekTwo.id}:${ownerId}:${revision}:`,
      status: 'pending',
      title: `${CLASS} has a new place`,
      body,
      booking_id: bookingId,
      dog_id: dogId,
      deep_link_path: `/bookings/${bookingId}`,
    });
    const byOwner = (rows: QueueRow[]) =>
      [...rows].sort((a, b) => a.owner_id.localeCompare(b.owner_id));
    assert.deepEqual(
      byOwner(queued),
      byOwner([
        expected(FIXTURE_IDS.ownerId, lolaWeekTwo, FIXTURE_IDS.dog2Id),
        expected(switchedOff.ownerId, switchedOff.rows[1]!, switchedOff.dogId),
        expected(allMuted.ownerId, allMuted.rows[1]!, allMuted.dogId),
      ]),
    );

    const expoPush = makeExpoPushStub();
    await tick(expoPush, chicago('2026-12-01', 14, 11));
    const sent = new Map(
      [...phones].map(([who, token]) => [
        who,
        moves(expoPush, token).map((m) => [m.title, m.body, m.data?.deep_link_path]),
      ]),
    );
    const pushed = [`${CLASS} has a new place`, body];
    assert.deepEqual(
      sent.get('allison'),
      [[...pushed, `/bookings/${lolaWeekTwo}`]],
      'one, though both dogs go',
    );
    assert.deepEqual(
      sent.get(allMuted),
      [[...pushed, `/bookings/${allMuted.rows[1]}`]],
      'no category mutes it',
    );
    for (const f of [cancelledWeek, withdrawn, elsewhere, switchedOff]) {
      assert.deepEqual(sent.get(f), [], f.ownerId);
    }
    const { rows: feed } = await pool.query<{ owner_id: string; title: string; body: string }>(
      `SELECT owner_id, title, body FROM notifications WHERE type = 'class-meeting-moved' AND owner_id = $1`,
      [switchedOff.ownerId],
    );
    assert.deepEqual(
      feed,
      [{ owner_id: switchedOff.ownerId, title: `${CLASS} has a new place`, body }],
      'their feed row, no push',
    );
  });

  test("B17: Lola's week cancelled by staff: the notice opens Waffles' booking", async () => {
    const weekThree = run.weeks[2]!; // Sat Dec 12
    await pool.query(
      `UPDATE bookings SET status = 'cancelled', cancelled_at = now(), cancelled_by = 'staff' WHERE id = $1`,
      [lola[2]],
    );
    await movePlace(weekThree.id, 'Lake Fayetteville', chicago('2026-12-08', 9));
    const hers = (await queueOf(weekThree.id)).filter((r) => r.owner_id === FIXTURE_IDS.ownerId);
    assert.deepEqual(
      hers.map((r) => [r.booking_id, r.dog_id, r.body]),
      [
        [
          waffles[2],
          FIXTURE_IDS.dog1Id,
          'Sat, Dec 12 at 10:00 AM is now at Lake Fayetteville, not the Fayetteville campus.',
        ],
      ],
    );
    const expoPush = makeExpoPushStub();
    await tick(expoPush, chicago('2026-12-08', 9, 1));
    assert.deepEqual(
      moves(expoPush, herPhone).map((m) => m.data?.deep_link_path),
      [`/bookings/${waffles[2]}`],
    );
  });

  test('B17 (Revision 3.4 item 4): a removed dog is never the notice\'s dog; a family whose only dog coming was removed gets none', async () => {
    // Its own run (Saturdays from Feb 6, 2027), so no other arm's week is touched.
    const own = await plantRun({ start: '2027-02-06T16:00:00.000Z' });
    await enrolAllison(own.id, [FIXTURE_IDS.dog1Id, FIXTURE_IDS.dog2Id]);
    const wafflesOwn = (await allisonRows(own.id)).get(FIXTURE_IDS.dog1Id) ?? [];
    const solo = await plantClassFamily(own, { name: 'The Abernathys', dogName: 'Biscuit' });
    const week = own.weeks[0]!; // Sat Feb 6, 2027
    try {
      // Allison removes Lola and the Abernathys remove Biscuit: the owner's road soft-expires a dog
      // (`dogsRepository.ts` softExpire) and leaves her class rows live.
      await pool.query(`UPDATE dogs SET expired_at = now() WHERE id = ANY($1::uuid[])`, [
        [FIXTURE_IDS.dog2Id, solo.dogId],
      ]);
      const { rows: live } = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM bookings WHERE id = ANY($1::uuid[]) AND status <> 'cancelled' AND expired_at IS NULL`,
        [[solo.rows[0], (await allisonRows(own.id)).get(FIXTURE_IDS.dog2Id)?.[0]]],
      );
      assert.equal(live[0]!.n, 2, 'both removed dogs still hold a live row at that week');
      await movePlace(week.id, 'Gulley Park', chicago('2027-02-02', 14, 10));
      assert.deepEqual(
        (await queueOf(week.id)).map((r) => [r.owner_id, r.booking_id, r.dog_id]),
        [[FIXTURE_IDS.ownerId, wafflesOwn[0], FIXTURE_IDS.dog1Id]],
      );
    } finally {
      await pool.query(`UPDATE dogs SET expired_at = NULL WHERE id = $1`, [FIXTURE_IDS.dog2Id]);
    }
  });

  // -----------------------------------------------------------------------------------------
  // B11
  // -----------------------------------------------------------------------------------------

  test('B11: park A, park B, park A, each sent: three pushes', async () => {
    const weekFour = run.weeks[3]!; // Sat Dec 19
    const expoPush = makeExpoPushStub();
    for (const [place, at] of [
      ['Gulley Park', chicago('2026-12-15', 14, 10)],
      ['Lake Fayetteville', chicago('2026-12-16', 9)],
      ['Gulley Park', chicago('2026-12-17', 9)],
    ] as const) {
      await movePlace(weekFour.id, place, at);
      await tick(expoPush, new Date(at.getTime() + 60_000));
    }
    assert.deepEqual(
      moves(expoPush, herPhone).map((m) => m.body),
      [
        'Sat, Dec 19 at 10:00 AM is now at Gulley Park, not the Fayetteville campus.',
        'Sat, Dec 19 at 10:00 AM is now at Lake Fayetteville, not Gulley Park.',
        'Sat, Dec 19 at 10:00 AM is now at Gulley Park, not Lake Fayetteville.',
      ],
    );
  });

  test('B11: park A then the campus before the tick: none (E2)', async () => {
    const weekFive = run.weeks[4]!; // Sat Dec 26
    await movePlace(weekFive.id, 'Gulley Park', chicago('2026-12-22', 14, 10, 5));
    await movePlace(weekFive.id, null, chicago('2026-12-22', 14, 10, 40));
    const expoPush = makeExpoPushStub();
    await tick(expoPush, chicago('2026-12-22', 14, 11));
    assert.deepEqual(moves(expoPush, herPhone), []);
    assert.deepEqual(
      (await queueOf(weekFive.id))
        .filter((r) => r.owner_id === FIXTURE_IDS.ownerId)
        .map((r) => r.status),
      ['cancelled'],
    );
  });

  test('B11: after the class starts: none, and a pending one is cancelled', async () => {
    const weekSix = run.weeks[5]!; // Sat Jan 2, 10:00 AM
    await movePlace(weekSix.id, 'Gulley Park', chicago('2026-12-29', 9));
    await movePlace(weekSix.id, 'Lake Fayetteville', chicago('2027-01-02', 10, 5));
    const expoPush = makeExpoPushStub();
    await tick(expoPush, chicago('2027-01-02', 10, 6));
    assert.deepEqual(moves(expoPush, herPhone), []);
    assert.deepEqual(
      (await queueOf(weekSix.id))
        .filter((r) => r.owner_id === FIXTURE_IDS.ownerId)
        .map((r) => r.status),
      ['cancelled'],
    );
  });

  // -----------------------------------------------------------------------------------------
  // B18
  // -----------------------------------------------------------------------------------------

  test('B18: Gulley Park sent to family A; family B enrols after; back to the campus: both pushed (E3)', async () => {
    const jan9 = later.weeks[0]!;
    const a = await plantClassFamily(later, { name: 'The Abernathys', dogName: 'Clover' });
    const aPhone = await phone(a.ownerId);
    const expoPush = makeExpoPushStub();
    await movePlace(jan9.id, 'Gulley Park', chicago('2027-01-04', 9));
    await tick(expoPush, chicago('2027-01-04', 9, 1));
    const b = await plantClassFamily(later, { name: 'The Brennans', dogName: 'Olive' });
    const bPhone = await phone(b.ownerId);
    await movePlace(jan9.id, null, chicago('2027-01-07', 15));
    await tick(expoPush, chicago('2027-01-07', 15, 1));
    assert.deepEqual(
      [moves(expoPush, aPhone).map((m) => m.body), moves(expoPush, bPhone).map((m) => m.body)],
      [
        [
          'Sat, Jan 9 at 10:00 AM is now at Gulley Park, not the Fayetteville campus.',
          'Sat, Jan 9 at 10:00 AM is now at the Fayetteville campus, not Gulley Park.',
        ],
        ['Sat, Jan 9 at 10:00 AM is now at the Fayetteville campus, not Gulley Park.'],
      ],
    );
  });

  test("B18: campus to A while A's notice waits, then A to C: one notice, '…now at C, not the Fayetteville campus.'", async () => {
    const jan16 = later.weeks[1]!;
    await movePlace(jan16.id, 'Gulley Park', chicago('2027-01-11', 9));
    await movePlace(jan16.id, 'Lake Fayetteville', chicago('2027-01-11', 9, 0, 30));
    const pending = (await queueOf(jan16.id)).filter((r) => r.status === 'pending');
    assert.ok(pending.length >= 1);
    assert.deepEqual(
      [...new Set(pending.map((r) => r.body))],
      ['Sat, Jan 16 at 10:00 AM is now at Lake Fayetteville, not the Fayetteville campus.'],
    );
    assert.equal(new Set(pending.map((r) => r.owner_id)).size, pending.length, 'one per family');
  });

  // -----------------------------------------------------------------------------------------
  // B19
  // -----------------------------------------------------------------------------------------

  test('B19: a notice the tick holds is not cancelled by a second change: they count as told, and the new notice names that place (real connections)', async () => {
    const jan23 = later.weeks[2]!;
    const c = await plantClassFamily(later, { name: 'The Castellanos', dogName: 'Rocket' });
    await movePlace(jan23.id, 'Gulley Park', chicago('2027-01-18', 9));
    const [held] = (await queueOf(jan23.id)).filter((r) => r.owner_id === c.ownerId);
    assert.ok(held !== undefined && held.status === 'pending');

    // The tick's claim on a connection of its own: the row locked, then marked sent inside the
    // claim's transaction (`lockDueForSend` + `markSent`), as `scheduler.ts` does.
    const tickConn = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await tickConn.connect();
    try {
      await tickConn.query('BEGIN');
      await tickConn.query(
        `SELECT id FROM scheduled_notifications WHERE dedupe_key = $1 FOR UPDATE`,
        [held.dedupe_key],
      );
      await tickConn.query(
        `UPDATE scheduled_notifications SET status = 'sent', sent_at = now() WHERE dedupe_key = $1`,
        [held.dedupe_key],
      );
      clock = chicago('2027-01-18', 9, 0, 20);
      const save = staff.app.inject({
        method: 'PATCH',
        url: `/staff/class-meetings/${jan23.id}`,
        headers: { 'idempotency-key': randomUUID() },
        payload: { revision: await revisionOf(jan23.id), place_label: 'Lake Fayetteville' },
      });
      await waitForBlockedBackends(1);
      await tickConn.query('COMMIT');
      const res = await save;
      assert.equal(res.statusCode, 200, res.body);
    } finally {
      await tickConn.query('ROLLBACK').catch(() => undefined);
      await tickConn.end();
    }
    const theirs = (await queueOf(jan23.id)).filter((r) => r.owner_id === c.ownerId);
    assert.deepEqual(
      theirs.map((r) => [r.status, r.body]),
      [
        ['sent', 'Sat, Jan 23 at 10:00 AM is now at Gulley Park, not the Fayetteville campus.'],
        ['pending', 'Sat, Jan 23 at 10:00 AM is now at Lake Fayetteville, not Gulley Park.'],
      ],
    );
  });

  test('B19: two pending rows for one family (revisions 9 and 10, a state no save leaves): the lowest revision, as a number, says what they believe', async () => {
    const jan30 = later.weeks[3]!;
    const d = await plantClassFamily(later, { name: 'The Duarte-Kims', dogName: 'Pickle' });
    const booking = d.rows[3]!;
    for (const [revision, believes] of [
      [9, ''],
      [10, 'Gulley Park'],
    ] as const) {
      await pool.query(
        `INSERT INTO scheduled_notifications
           (owner_id, type, trigger, dedupe_key, scheduled_for, title, body, deep_link_path,
            deep_link_kind, deep_link_id, booking_id, dog_id)
         VALUES ($1, 'class-meeting-moved', 'class-meeting-moved', $2, $3, $4, $5, $6, 'booking', $7, $7, $8)`,
        [
          d.ownerId,
          `class-meeting-moved:${jan30.id}:${d.ownerId}:${revision}:${believes}`,
          chicago('2027-01-25', 9).toISOString(),
          `${CLASS} has a new place`,
          'planted',
          `/bookings/${booking}`,
          booking,
          d.dogId,
        ],
      );
    }
    await movePlace(jan30.id, 'Wilson Park', chicago('2027-01-25', 9, 1));
    const theirs = (await queueOf(jan30.id)).filter((r) => r.owner_id === d.ownerId);
    assert.deepEqual(
      theirs.map((r) => [r.status, r.body]),
      [
        ['cancelled', 'planted'],
        ['cancelled', 'planted'],
        ['pending', 'Sat, Jan 30 at 10:00 AM is now at Wilson Park, not the Fayetteville campus.'],
      ],
    );
  });
});
