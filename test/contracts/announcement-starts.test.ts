import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { AnnouncementWire } from '../../src/contracts/wire.js';
import { pool } from '../../src/db/pool.js';
import { invalidatePattern } from '../../src/lib/cache.js';
import { registerAnnouncementsRoute } from '../../src/routes/announcements.js';
import {
  AT,
  assertNoOtherPhones,
  cleanAnnouncementPush,
  clearFixtureOwnerQueue,
  makeEvent,
  makeFamilies,
  patchAnnouncement,
  postAnnouncement,
  request,
  rowsOf,
  setEventsEnabled,
  staffApp,
  type Answer,
  type Clock,
} from './_announcementPush.js';
import {
  FIXTURE_OWNER_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  makeContractApp,
  registerFixtureHooks,
} from './_harness.js';

/**
 * O-ANNOUNCE-FIXES S3, an Event post's own date and start time (her item 129, *"also events should have times and
 * dates"*, its second reading; design `designs/o-announce-fixes.md` §6.3, Revision 3.10a · M1; §13 P-S3-8 with the
 * design re-read's L1 and L3, and the build brief's fall-back arm). Staff send `starts: {date, start_time}`, the
 * Chicago calendar date and wall time; the server builds the instant and reads it back as `starts_at`. Refusals are
 * 400 `bad_request`, nothing written:
 *   - `invalid body: starts: only Event takes a date and time` (any other kind, the merged row's);
 *   - `invalid body: starts: a linked event has its own time` (the merged row also holds `event_id`);
 *   - `invalid body: starts: that time doesn't exist that day` (the spring-forward hour);
 *   - `invalid body: starts: that time has passed` (at or before the route's clock), only for a value that
 *     CHANGES `starts_at`.
 * It re-plans no notification.
 *
 * The clock: every "has passed / has not passed" answer here reads the route's injected clock (`staffApp(clock)`),
 * never the real one. The base is Tue 12 Jan 2027 14:00 CST; `S3_SHIFT_YEARS` (default 0) moves the clock and
 * every date this file names on by whole years, the DST days recomputed for that year (brief item 6), so a run
 * a year later shows no arm leans on today.
 */

registerFixtureHooks();

/** `AT` (`_announcementPush.ts`) is already moved by `S3_SHIFT_YEARS`; the dates written here follow it. */
const SHIFT_YEARS = Number(process.env['S3_SHIFT_YEARS'] ?? '0');
const YEAR = 2027 + SHIFT_YEARS;

/** `YYYY-MM-DD` of the n-th Sunday of a month (DST starts on March's second, ends on November's first). */
function nthSunday(year: number, month: number, n: number): string {
  const firstWeekday = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const day = 1 + ((7 - firstWeekday) % 7) + (n - 1) * 7;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Tue 12 Jan 2027 14:00 CST (by day: nothing held), moved on by `S3_SHIFT_YEARS`. */
const T0 = AT.tue1400;
/** Sat 23 Jan, the design's Yappy Hour: 18:00 CST is 00:00Z the next day. */
const JAN_23 = `${YEAR}-01-23`;
const JAN_23_1800 = `${YEAR}-01-24T00:00:00.000Z`;
const SPRING_FORWARD = nthSunday(YEAR, 3, 2);
const FALL_BACK = nthSunday(YEAR, 11, 1);

const ONLY_EVENT = 'invalid body: starts: only Event takes a date and time';
const LINKED = 'invalid body: starts: a linked event has its own time';
const NO_SUCH_TIME = "invalid body: starts: that time doesn't exist that day";
const PASSED = 'invalid body: starts: that time has passed';

const EVENT = {
  category: 'event',
  title: 'Yappy Hour Saturday',
  target_location: 'fayetteville',
} as const;

beforeEach(async () => {
  await assertNoOtherPhones();
});
afterEach(async () => {
  await cleanAnnouncementPush();
  await clearFixtureOwnerQueue();
});

function errorOf(res: Answer): { code: string; message: string } {
  const body = res.json() as { error: { code: string; message: string } };
  return { code: body.error.code, message: body.error.message };
}

function refused(res: Answer, message: string): void {
  assert.equal(res.statusCode, 400, res.body);
  assert.deepEqual(errorOf(res), { code: 'bad_request', message });
}

async function familyRow(id: string): Promise<AnnouncementWire | undefined> {
  await invalidatePattern('ann:*');
  const { app, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
  registerAnnouncementsRoute(app, { authenticate });
  const res = await app.inject({ method: 'GET', url: '/announcements' });
  assert.equal(res.statusCode, 200, res.body);
  return res.json<AnnouncementWire[]>().find((row) => row.id === id);
}

/** One announcement row as the database holds it (a refusal leaves it byte-equal). */
async function rowOf(id: string): Promise<unknown> {
  const { rows } = await pool.query<{ row: unknown }>(
    `SELECT to_jsonb(a) AS row FROM announcements a WHERE id = $1`,
    [id],
  );
  return rows[0]?.row;
}

async function count(): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM announcements`);
  return rows[0]?.n ?? -1;
}

// ---- P-S3-8 -------------------------------------------------------------------------------

test(
  'P-S3-8 events off (the seed): an Event post with starts Sat 23 Jan 18:00 is 201, starts_at the CST instant (00:00Z on the 24th) on the staff row and the family’s; a post without one reads starts_at null (staff) and none (family)',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: T0 });
    const post = await postAnnouncement(app, {
      ...EVENT,
      starts: { date: JAN_23, start_time: '18:00' },
    });
    assert.equal(post.starts_at, JAN_23_1800);
    assert.equal((await familyRow(post.id))?.starts_at, JAN_23_1800);

    const plain = await postAnnouncement(app, { ...EVENT, title: 'Puppy social' });
    assert.equal(plain.starts_at, null, 'the staff row names it, null = none');
    const family = await familyRow(plain.id);
    assert.ok(family);
    assert.equal('starts_at' in family, false, 'the family row omits it when none');
  },
);

test(
  'P-S3-8 the clocks’ two edges: the spring-forward hour is 400 that time doesn’t exist that day; a fall-back wall time that occurs twice takes the first (01:30 CDT, 06:30Z)',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: T0 });
    const before = await count();
    refused(
      await request(app, 'POST', '/staff/announcements', {
        ...EVENT,
        starts: { date: SPRING_FORWARD, start_time: '02:30' },
      }),
      NO_SUCH_TIME,
    );
    assert.equal(await count(), before, 'nothing written');
    const twice = await postAnnouncement(app, {
      ...EVENT,
      starts: { date: FALL_BACK, start_time: '01:30' },
    });
    assert.equal(twice.starts_at, `${FALL_BACK}T06:30:00.000Z`);
  },
);

test(
  'P-S3-8 a time at or before the route’s clock is 400 that time has passed; a minute after it is 201; starts on General is 400 only Event; a malformed date or time is 400 naming starts',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: T0 });
    const today = `${YEAR}-01-12`;
    const before = await count();
    for (const starts of [
      { date: `${YEAR}-01-11`, start_time: '18:00' },
      { date: today, start_time: '13:59' },
      { date: today, start_time: '14:00' },
    ]) {
      refused(await request(app, 'POST', '/staff/announcements', { ...EVENT, starts }), PASSED);
    }
    refused(
      await request(app, 'POST', '/staff/announcements', {
        category: 'team',
        title: 'Pool party Saturday',
        target_location: null,
        starts: { date: JAN_23, start_time: '18:00' },
      }),
      ONLY_EVENT,
    );
    for (const starts of [
      { date: `${YEAR}-02-30`, start_time: '18:00' },
      { date: JAN_23, start_time: '24:00' },
      { date: JAN_23, start_time: '6:00' },
    ]) {
      const res = await request(app, 'POST', '/staff/announcements', { ...EVENT, starts });
      assert.equal(res.statusCode, 400, res.body);
      assert.match(errorOf(res).message, /^invalid body: starts\.(date|start_time): /);
    }
    assert.equal(await count(), before, 'nothing written');
    const justAfter = await postAnnouncement(app, {
      ...EVENT,
      starts: { date: today, start_time: '14:01' },
    });
    assert.equal(justAfter.starts_at, `${YEAR}-01-12T20:01:00.000Z`);
  },
);

test(
  'P-S3-8 starts beside event_id (events on) is 400 a linked event has its own time, on POST; nothing written',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: T0 });
    await setEventsEnabled(true);
    const event = await makeEvent({
      name: 'Yappy Hour',
      startsAt: new Date(T0.getTime() + 11 * 86_400_000),
    });
    const before = await count();
    refused(
      await request(app, 'POST', '/staff/announcements', {
        ...EVENT,
        event_id: event,
        starts: { date: JAN_23, start_time: '18:00' },
      }),
      LINKED,
    );
    assert.equal(await count(), before);
  },
);

test(
  'P-S3-8 with L3: on an Event row holding a time, {category:team}, {event_id} (events on) and an old tab’s {category:team, title} are each 400 naming starts, the row byte-equal, never a 500; beside starts:null each is 200 with the time cleared',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: T0 });
    await setEventsEnabled(true);
    const event = await makeEvent({
      name: 'Yappy Hour',
      startsAt: new Date(T0.getTime() + 11 * 86_400_000),
    });
    const timed = { ...EVENT, starts: { date: JAN_23, start_time: '18:00' } };
    const first = await postAnnouncement(app, timed);
    const held = await rowOf(first.id);

    refused(await request(app, 'PATCH', `/staff/announcements/${first.id}`, { category: 'team' }), ONLY_EVENT);
    refused(
      await request(app, 'PATCH', `/staff/announcements/${first.id}`, {
        category: 'team',
        title: 'Yappy Hour, now a General update',
      }),
      ONLY_EVENT,
    );
    refused(await request(app, 'PATCH', `/staff/announcements/${first.id}`, { event_id: event }), LINKED);
    assert.deepEqual(await rowOf(first.id), held, 'the row byte-equal');

    const linked = await patchAnnouncement(app, first.id, { event_id: event, starts: null });
    assert.equal(linked.starts_at, null);
    assert.equal(linked.event_id, event);
    const linkedFamily = await familyRow(first.id);
    assert.ok(linkedFamily, 'the family reads the post');
    assert.equal('starts_at' in linkedFamily, false);

    const second = await postAnnouncement(app, timed);
    const general = await patchAnnouncement(app, second.id, { category: 'team', starts: null });
    assert.equal(general.category, 'team');
    assert.equal(general.starts_at, null);
  },
);

test(
  'P-S3-8 with L1: PATCH starts:null clears; re-sending the stored value is no change, accepted after it has passed; a different past value is 400; a future one 200',
  SKIP_WHEN_NO_DB,
  async () => {
    const clock: Clock = { at: T0 };
    const app = staffApp(clock);
    const stored = { date: `${YEAR}-01-12`, start_time: '18:00' };
    const post = await postAnnouncement(app, { ...EVENT, starts: stored });
    assert.equal(post.starts_at, `${YEAR}-01-13T00:00:00.000Z`);

    clock.at = AT.wed0900; // Wed 13 Jan, 09:00 CST: the post's own time has passed
    const resent = await patchAnnouncement(app, post.id, { starts: stored, title: 'Yappy Hour (photos inside)' });
    assert.equal(resent.starts_at, `${YEAR}-01-13T00:00:00.000Z`, 'an old post still saves');
    const before = await rowOf(post.id);
    refused(
      await request(app, 'PATCH', `/staff/announcements/${post.id}`, {
        starts: { date: `${YEAR}-01-12`, start_time: '19:00' },
      }),
      PASSED,
    );
    assert.deepEqual(await rowOf(post.id), before, 'the row byte-equal');
    const moved = await patchAnnouncement(app, post.id, { starts: { date: JAN_23, start_time: '18:00' } });
    assert.equal(moved.starts_at, JAN_23_1800);

    const cleared = await patchAnnouncement(app, post.id, { starts: null });
    assert.equal(cleared.starts_at, null);
    const clearedFamily = await familyRow(post.id);
    assert.ok(clearedFamily, 'the family reads the post');
    assert.equal('starts_at' in clearedFamily, false);
  },
);

test(
  'P-S3-8 a starts change moves no queue row and answers no push',
  SKIP_WHEN_NO_DB,
  async () => {
    const clock: Clock = { at: AT.tue2140 }; // by night: the rows wait for 08:01
    const app = staffApp(clock);
    await makeFamilies(2, { home: 'fayetteville' });
    const post = await postAnnouncement(app, { ...EVENT, starts: { date: JAN_23, start_time: '18:00' } });
    assert.equal(post.push?.families, 2);
    const queued = await rowsOf(post.id);
    assert.equal(queued.length, 2);

    clock.at = AT.tue2145;
    const moved = await patchAnnouncement(app, post.id, { starts: { date: JAN_23, start_time: '19:00' } });
    assert.equal(moved.push, undefined, 'no re-plan');
    assert.deepStrictEqual(await rowsOf(post.id), queued, 'every queue row as it was');
    const cleared = await patchAnnouncement(app, post.id, { starts: null });
    assert.equal(cleared.push, undefined);
    assert.deepStrictEqual(await rowsOf(post.id), queued);
  },
);
