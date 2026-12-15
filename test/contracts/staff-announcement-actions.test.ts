import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, beforeEach, test } from 'node:test';
import { sql } from 'drizzle-orm';
import { db } from '../_poolBoundDb.js';
import type { AnnouncementWire, StaffAnnouncementWire } from '../../src/contracts/wire.js';
import { hashRequestBody } from '../../src/db/mutation.js';
import { announcementsCacheKey } from '../../src/db/repositories/announcementsRepository.js';
import { invalidatePattern } from '../../src/lib/cache.js';
import { redis } from '../../src/redis.js';
import { buildApp } from '../../src/server.js';
import {
  AT,
  assertNoOtherPhones,
  cleanAnnouncementPush,
  clearFixtureOwnerQueue,
  expireEvent,
  expireRun,
  makeEvent,
  makeFamily,
  makeRun,
  request,
  setEventsEnabled,
  staffApp,
  type Answer,
  type PostAnswer,
} from './_announcementPush.js';
import { FIXTURE_IDS } from './_fixture.js';
import { SKIP_WHEN_NO_DB, registerFixtureHooks } from './_harness.js';

/**
 * S2 of items 115-121: one action per announcement and the kind fields, at the route (design
 * `designs/o-announce-fixes.md` §5.1, §5.3, §5.4; §13 P-S2-1, -3, -4, -6, -12 (the staff wire's
 * half), -16, and AN-57 (a)-(c)). Every write runs on a contract app whose clock the pin holds
 * (Tue 12 Jan 2027 14:00 CST unless a case says), through the S1 helper; the family's and the
 * staff's reads go through `buildApp()`, the app production serves.
 *
 * A refusal is checked whole: its status, its code and its message, and that it wrote nothing
 * (`footprint`: the announcement row byte for byte, its sign-ups, every announcement queue row,
 * its `audit_log` rows, the number of announcements, and no `idempotency_keys` row for the key).
 *
 * Rows a pre-S2 client could not have made (a button beside an open sign-up, the kind fields)
 * are planted by SQL, so each case also runs on the base, where it is red for its own reason.
 */

registerFixtureHooks();

const reader = buildApp();
after(async () => {
  await reader.close();
});

const AMBER = `staff:${FIXTURE_IDS.staffAmberId}:manager`;
const FAMILY = `owner:${FIXTURE_IDS.ownerId}`;

beforeEach(async () => {
  await assertNoOtherPhones();
  await invalidatePattern('ann:*');
});
afterEach(async () => {
  await cleanAnnouncementPush();
  await clearFixtureOwnerQueue();
});

// ---- requests -----------------------------------------------------------------------------

type App = ReturnType<typeof staffApp>;

function post(app: App, body: Record<string, unknown>, key?: string): Promise<Answer> {
  return request(app, 'POST', '/staff/announcements', body, key);
}

function patch(app: App, id: string, body: Record<string, unknown>, key?: string): Promise<Answer> {
  return request(app, 'PATCH', `/staff/announcements/${id}`, body, key);
}

/** A 201's row. */
async function created(app: App, body: Record<string, unknown>): Promise<PostAnswer> {
  const res = await post(app, body);
  assert.equal(res.statusCode, 201, res.body);
  return res.json() as PostAnswer;
}

/** A 200's row. */
function edited(res: Answer): StaffAnnouncementWire {
  assert.equal(res.statusCode, 200, res.body);
  return res.json() as StaffAnnouncementWire;
}

/** The answer is a 400 with exactly this code and message (`toErrorEnvelope`'s whole envelope). */
function assertRefused(res: Answer, code: 'bad_request' | 'announcement_action_refused', message: string): void {
  assert.equal(res.statusCode, 400, res.body);
  assert.deepStrictEqual(JSON.parse(res.body), { error: { code, message } });
}

const ONE_ACTION =
  'invalid body: one action per announcement: a button, an open sign-up, an event, a package and classes are exclusive';
const NO_BUTTON_ON_URGENT = 'invalid body: cta: Urgent takes no button';
const NO_SIGNUP_ON_CLASS = 'invalid body: signup: a Class announcement takes classes, not a sign-up';
const ADDRESS = 'must be an https address the app opens as written';

/** The staff list's row (`GET /staff/announcements`, live). */
async function staffRow(id: string): Promise<StaffAnnouncementWire | undefined> {
  const res = await reader.inject({
    method: 'GET',
    url: '/staff/announcements',
    headers: { 'x-dev-principal': AMBER },
  });
  assert.equal(res.statusCode, 200, res.body);
  return (res.json() as StaffAnnouncementWire[]).find((row) => row.id === id);
}

/** The family's read (`GET /announcements`, cached). */
async function familyRow(id: string): Promise<AnnouncementWire | undefined> {
  const res = await reader.inject({
    method: 'GET',
    url: '/announcements',
    headers: { 'x-dev-principal': FAMILY },
  });
  assert.equal(res.statusCode, 200, res.body);
  return (res.json() as AnnouncementWire[]).find((row) => row.id === id);
}

// ---- what a write leaves --------------------------------------------------------------------

interface Footprint {
  row: string | null;
  signups: string;
  queued: string;
  audit: string;
  announcements: string;
  keys: string;
}

/** Everything a write could have touched, for one announcement (or none, for a POST) and a key. */
async function footprint(id: string | null, key: string): Promise<Footprint> {
  const { rows } = await db.execute<Footprint & Record<string, unknown>>(sql`
    SELECT (SELECT to_jsonb(a)::text FROM announcements a WHERE a.id = ${id}::uuid) AS row,
           (SELECT count(*)::text FROM announcement_signups s WHERE s.announcement_id = ${id}::uuid) AS signups,
           (SELECT count(*)::text FROM scheduled_notifications q WHERE q.dedupe_key LIKE 'announcement:%') AS queued,
           (SELECT count(*)::text FROM audit_log l
             WHERE l.table_name = 'announcements' AND l.row_pk = ${id ?? ''}) AS audit,
           (SELECT count(*)::text FROM announcements) AS announcements,
           (SELECT count(*)::text FROM idempotency_keys k WHERE k.key = ${key}) AS keys`);
  const [one] = rows;
  assert.ok(one);
  return {
    row: one.row,
    signups: one.signups,
    queued: one.queued,
    audit: one.audit,
    announcements: one.announcements,
    keys: one.keys,
  };
}

/** Send a write expected to be refused; assert the refusal and that nothing was written. */
async function refusedWrite(
  send: (key: string) => Promise<Answer>,
  id: string | null,
  code: 'bad_request' | 'announcement_action_refused',
  message: string,
): Promise<void> {
  const key = randomUUID();
  const before = await footprint(id, key);
  assert.equal(before.keys, '0');
  const res = await send(key);
  assertRefused(res, code, message);
  assert.deepStrictEqual(await footprint(id, key), before, 'nothing written: row, sign-ups, queue, audit, key');
}

/** Plant columns a pre-S2 client could not write (raw SQL, so the case runs on the base too). */
async function plant(id: string, set: ReturnType<typeof sql>): Promise<void> {
  await db.execute(sql`UPDATE announcements SET ${set} WHERE id = ${id}::uuid`);
}

const BUTTON = { label: 'Read more', kind: 'external', target: 'https://example.com/yappy' } as const;

/** A button beside an open sign-up: a legacy row (OAS D18), possible since 9.3.0-pre.8. */
async function legacyBothRow(app: App): Promise<StaffAnnouncementWire> {
  const row = await created(app, {
    category: 'event',
    title: 'Yappy Hour',
    target_location: 'fayetteville',
    signup: { state: 'open', capacity: 20 },
  });
  await plant(
    row.id,
    sql`cta_label = 'Read more', cta_kind = 'external', cta_target = 'https://example.com/yappy'`,
  );
  return row;
}

async function className(key: string): Promise<string> {
  const { rows } = await db.execute<{ name: string }>(
    sql`SELECT name FROM group_classes WHERE key = ${key}`,
  );
  assert.ok(rows[0]);
  return rows[0].name;
}

// ---- P-S2-1: each old-composer body (AN-15 condition 3; r2 · M10) --------------------------

test(
  "P-S2-1 (a) the old composer's Post with a button and a sign-up both set: 400 announcement_action_refused, nothing written",
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: AT.tue1400 });
    // `postBody` at d971a71, exactly as it builds it.
    const body = {
      category: 'event',
      title: 'Yappy Hour',
      target_location: 'fayetteville',
      is_pinned: false,
      cta: BUTTON,
      signup: { state: 'open', capacity: 20 },
    };
    await refusedWrite((key) => post(app, body, key), null, 'announcement_action_refused', ONE_ACTION);
  },
);

test(
  "P-S2-1 (b) the old composer's saves adding a sign-up beside a button, a button beside an open sign-up, or reopening a closed list beside a button: each 400 announcement_action_refused, nothing written",
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: AT.tue1400 });
    const withButton = await created(app, {
      category: 'event',
      title: 'Yappy Hour',
      target_location: 'fayetteville',
      cta: BUTTON,
    });
    await refusedWrite(
      (key) => patch(app, withButton.id, { signup: { state: 'open', capacity: null } }, key),
      withButton.id,
      'announcement_action_refused',
      ONE_ACTION,
    );

    const buttonAndClosedList = await created(app, {
      category: 'event',
      title: 'Puppy social',
      target_location: 'fayetteville',
      cta: BUTTON,
      signup: { state: 'closed', capacity: null },
    });
    await refusedWrite(
      (key) => patch(app, buttonAndClosedList.id, { signup: { state: 'open' } }, key),
      buttonAndClosedList.id,
      'announcement_action_refused',
      ONE_ACTION,
    );

    const openList = await created(app, {
      category: 'event',
      title: 'Agility night',
      target_location: 'fayetteville',
      signup: { state: 'open', capacity: 12 },
    });
    await refusedWrite(
      (key) => patch(app, openList.id, { cta: BUTTON }, key),
      openList.id,
      'announcement_action_refused',
      ONE_ACTION,
    );
  },
);

test(
  "P-S2-1 (c) the old composer's sign-up on Class, at Post and at a save: 400 announcement_action_refused, nothing written",
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: AT.tue1400 });
    await refusedWrite(
      (key) =>
        post(
          app,
          {
            category: 'class',
            title: 'Group Manners 1',
            target_location: 'fayetteville',
            is_pinned: false,
            signup: { state: 'open', capacity: 8 },
          },
          key,
        ),
      null,
      'announcement_action_refused',
      NO_SIGNUP_ON_CLASS,
    );
    const classRow = await created(app, {
      category: 'class',
      title: 'Group Manners 1',
      target_location: 'fayetteville',
    });
    await refusedWrite(
      (key) => patch(app, classRow.id, { signup: { state: 'open', capacity: null } }, key),
      classRow.id,
      'announcement_action_refused',
      NO_SIGNUP_ON_CLASS,
    );
    // r3.1 · L8: an old tab's kind change to Class with a new sign-up, on an Event row with none.
    const eventRow = await created(app, {
      category: 'event',
      title: 'Puppy social',
      target_location: 'fayetteville',
    });
    await refusedWrite(
      (key) =>
        patch(app, eventRow.id, { category: 'class', signup: { state: 'open', capacity: null } }, key),
      eventRow.id,
      'announcement_action_refused',
      NO_SIGNUP_ON_CLASS,
    );
    // A kind change to Class on a row that already has a sign-up is not new: accepted.
    const listed = await created(app, {
      category: 'event',
      title: 'Puppy class interest',
      target_location: 'fayetteville',
      signup: { state: 'closed', capacity: null },
    });
    assert.equal(edited(await patch(app, listed.id, { category: 'class' })).category, 'class');
  },
);

test(
  "P-S2-1 (d) the old composer's kind change to Urgent on a General row with a button: 400 announcement_action_refused, nothing written",
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: AT.tue1400 });
    const general = await created(app, {
      category: 'team',
      title: 'Pool closed Thursday',
      target_location: null,
      cta: BUTTON,
    });
    await refusedWrite(
      (key) => patch(app, general.id, { category: 'urgent' }, key),
      general.id,
      'announcement_action_refused',
      NO_BUTTON_ON_URGENT,
    );
    // And a POST of an Urgent with a button.
    await refusedWrite(
      (key) =>
        post(app, { category: 'urgent', title: 'Closed today (ice)', target_location: null, cta: BUTTON }, key),
      null,
      'announcement_action_refused',
      NO_BUTTON_ON_URGENT,
    );
  },
);

test(
  'R2 a save setting a button on an Urgent row: 400 announcement_action_refused, nothing written; a legacy Urgent row holding a button keeps it through an edit that adds none, and may drop it',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: AT.tue1400 });
    const urgent = await created(app, { category: 'urgent', title: 'Closed today (ice)', target_location: null });
    await refusedWrite(
      (key) => patch(app, urgent.id, { cta: BUTTON }, key),
      urgent.id,
      'announcement_action_refused',
      NO_BUTTON_ON_URGENT,
    );
    // A button on Urgent from before S2 (the old composer could leave one): R2 reads only a save
    // that sets one or makes the row Urgent.
    await plant(
      urgent.id,
      sql`cta_label = 'Read more', cta_kind = 'external', cta_target = 'https://example.com/yappy'`,
    );
    const retitled = edited(await patch(app, urgent.id, { title: 'Closed today and tomorrow (ice)' }));
    assert.deepStrictEqual(retitled.cta, BUTTON);
    assert.equal(edited(await patch(app, urgent.id, { cta: null })).cta, undefined);
  },
);

test(
  'P-S2-1 R4: a legacy row holding a button and an open sign-up takes an edit that adds no action (the pin, the capacity, the title): 200, both kept',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: AT.tue1400 });
    const legacy = await legacyBothRow(app);
    const pinned = edited(await patch(app, legacy.id, { is_pinned: true }));
    assert.equal(pinned.is_pinned, true);
    const capacity = edited(await patch(app, legacy.id, { signup: { capacity: 30 } }));
    assert.deepStrictEqual(capacity.signup, { state: 'open', capacity: 30, dogs_signed_up: 0, families: 0 });
    assert.deepStrictEqual(capacity.cta, BUTTON);
    const titled = edited(await patch(app, legacy.id, { title: 'Yappy Hour (moved)' }));
    assert.equal(titled.title, 'Yappy Hour (moved)');
    // Removing the button (the new composer's Save on such a row) is no addition either.
    assert.equal(edited(await patch(app, legacy.id, { cta: null })).cta, undefined);
  },
);

test(
  'P-S2-1 a replay of a both-at-once Post completed before S2 answers its stored 201, before any new rule',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: AT.tue1400 });
    const body = {
      category: 'event',
      title: 'Yappy Hour',
      target_location: 'fayetteville',
      is_pinned: false,
      cta: BUTTON,
      signup: { state: 'open', capacity: 20 },
    };
    const key = randomUUID();
    // What 9.3.0-pre.8 stored for it: the row, no `push`.
    const stored = {
      id: randomUUID(),
      category: 'event',
      title: 'Yappy Hour',
      published_at: '2026-12-01T18:00:00.000Z',
      cta: BUTTON,
      location: 'fayetteville',
      signup: { state: 'open', capacity: 20, dogs_signed_up: 0, families: 0 },
      target_location: 'fayetteville',
      is_pinned: false,
      created_at: '2026-12-01T18:00:00.000Z',
      created_by_staff_id: FIXTURE_IDS.staffAmberId,
    };
    await db.execute(sql`
      INSERT INTO idempotency_keys (key, owner_id, endpoint, request_hash, response_status, response_body, completed_at)
      VALUES (${key}, NULL, 'POST /staff/announcements', ${hashRequestBody(body)}, 201,
              ${JSON.stringify(stored)}::jsonb, now())`);
    try {
      const res = await post(app, body, key);
      assert.equal(res.statusCode, 201, res.body);
      assert.deepStrictEqual(res.json(), stored);
    } finally {
      await db.execute(sql`DELETE FROM idempotency_keys WHERE key = ${key}`);
    }
  },
);

// ---- P-S2-1 (e): the fifth case, a kind or campus change over fields an old tab cannot see ----

test(
  "P-S2-1 (e) an old tab's kind change to General on a Class row holding classes: 400 bad_request run_ids, nothing written, never the CHECK",
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: AT.tue1400 });
    const run = await makeRun({ location: 'fayetteville', startDate: new Date('2027-02-06T15:00:00Z') });
    const row = await created(app, { category: 'class', title: 'Group Manners 1', target_location: 'fayetteville' });
    await plant(row.id, sql`cohort_ids = ARRAY[${run}]::uuid[]`);
    await refusedWrite(
      (key) => patch(app, row.id, { category: 'team' }, key),
      row.id,
      'bad_request',
      'invalid body: run_ids: only Class and Urgent take classes',
    );
  },
);

test(
  "P-S2-1 (e) r3.1 · L2: an old tab's kind change to General on an Urgent Cancellation: 400 bad_request subtype, nothing written",
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: AT.tue1400 });
    const row = await created(app, {
      category: 'urgent',
      title: 'No Manners 1 tomorrow',
      target_location: 'fayetteville',
    });
    await plant(row.id, sql`subtype = 'cancelled'`);
    await refusedWrite(
      (key) => patch(app, row.id, { category: 'team' }, key),
      row.id,
      'bad_request',
      'invalid body: subtype: not a type for this kind',
    );
  },
);

test(
  "P-S2-1 (e) r3.1 · L3: an old tab's campus change on a Class row holding a live Fayetteville class: 400 bad_request, nothing written; once that class has ended, 200",
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: AT.tue1400 });
    const run = await makeRun({ location: 'fayetteville', startDate: new Date('2027-02-06T15:00:00Z') });
    const row = await created(app, { category: 'class', title: 'Group Manners 1', target_location: 'fayetteville' });
    await plant(row.id, sql`cohort_ids = ARRAY[${run}]::uuid[]`);
    await refusedWrite(
      (key) => patch(app, row.id, { target_location: 'bentonville' }, key),
      row.id,
      'bad_request',
      'invalid body: run_ids: a class is at the other campus',
    );
    // Both campuses holds a class at either.
    assert.equal(edited(await patch(app, row.id, { target_location: null })).target_location, null);
    assert.equal(
      edited(await patch(app, row.id, { target_location: 'fayetteville' })).target_location,
      'fayetteville',
    );
    await expireRun(run);
    const moved = edited(await patch(app, row.id, { target_location: 'bentonville' }));
    assert.equal(moved.target_location, 'bentonville');
    assert.deepStrictEqual(moved.run_ids, [run], 'the ended class stays stored; reads drop it');
    assert.equal(moved.runs, undefined);
  },
);

// ---- P-S2-3: run_ids ---------------------------------------------------------------------

test(
  'P-S2-3 run_ids: a class that has ended, one at the other campus, 11 ids, or classes on an Event: each 400 bad_request, nothing written; live classes at the campus (either, for both) are stored distinct',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: AT.tue1400 });
    const fay = await makeRun({ location: 'fayetteville', startDate: new Date('2027-02-06T15:00:00Z') });
    const ben = await makeRun({ location: 'bentonville', startDate: new Date('2027-02-13T15:00:00Z') });
    const ended = await makeRun({
      location: 'fayetteville',
      startDate: new Date('2026-10-03T14:00:00Z'),
      expired: true,
    });
    const classPost = { category: 'class', title: 'Group Manners 1', target_location: 'fayetteville' };

    await refusedWrite(
      (key) => post(app, { ...classPost, run_ids: [fay, ended] }, key),
      null,
      'bad_request',
      'invalid body: run_ids: a class is no longer scheduled',
    );
    await refusedWrite(
      (key) => post(app, { ...classPost, run_ids: [randomUUID()] }, key),
      null,
      'bad_request',
      'invalid body: run_ids: a class is no longer scheduled',
    );
    await refusedWrite(
      (key) => post(app, { ...classPost, run_ids: [fay, ben] }, key),
      null,
      'bad_request',
      'invalid body: run_ids: a class is at the other campus',
    );
    await refusedWrite(
      (key) => post(app, { ...classPost, run_ids: Array.from({ length: 11 }, () => randomUUID()) }, key),
      null,
      'bad_request',
      'invalid body: run_ids: at most 10',
    );
    await refusedWrite(
      (key) =>
        post(app, { category: 'event', title: 'Puppy social', target_location: 'fayetteville', run_ids: [fay] }, key),
      null,
      'bad_request',
      'invalid body: run_ids: only Class and Urgent take classes',
    );

    const one = await created(app, { ...classPost, run_ids: [fay, fay] });
    assert.deepStrictEqual(one.run_ids, [fay], 'distinct, as sent');
    const both = await created(app, { ...classPost, target_location: null, run_ids: [ben, fay] });
    assert.deepStrictEqual(both.run_ids, [ben, fay]);
    const urgent = await created(app, {
      category: 'urgent',
      title: 'No Manners 1 tonight',
      target_location: 'fayetteville',
      subtype: 'cancelled',
      run_ids: [fay],
    });
    assert.deepStrictEqual(urgent.run_ids, [fay]);

    // A PATCH sending classes is checked the same way; `run_ids: []` clears.
    await refusedWrite(
      (key) => patch(app, one.id, { run_ids: [ben] }, key),
      one.id,
      'bad_request',
      'invalid body: run_ids: a class is at the other campus',
    );
    const cleared = edited(await patch(app, one.id, { run_ids: [] }));
    assert.deepStrictEqual(cleared.run_ids, []);
    assert.equal(cleared.runs, undefined);
  },
);

// ---- the Type --------------------------------------------------------------------------------

test(
  "subtype: a Type of the post's kind, or none (§5.4): another kind's Type 400 bad_request, nothing written; stored, read by the family, cleared by null",
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: AT.tue1400 });
    for (const [category, subtype] of [
      ['class', 'closure'],
      ['class', 'other'],
      ['urgent', 'new-class'],
      ['urgent', 'general-update'],
      ['team', 'cancelled'],
      ['event', 'other'],
      ['promo', 'closure'],
    ] as const) {
      await refusedWrite(
        (key) => post(app, { category, title: 'Typed', target_location: null, subtype }, key),
        null,
        'bad_request',
        'invalid body: subtype: not a type for this kind',
      );
    }
    const typed = await created(app, {
      category: 'class',
      title: 'Group Manners 1: new class',
      target_location: 'fayetteville',
      subtype: 'new-class',
    });
    assert.equal(typed.subtype, 'new-class');
    assert.equal((await familyRow(typed.id))?.subtype, 'new-class');
    await refusedWrite(
      (key) => patch(app, typed.id, { subtype: 'closure' }, key),
      typed.id,
      'bad_request',
      'invalid body: subtype: not a type for this kind',
    );
    const untyped = edited(await patch(app, typed.id, { subtype: null }));
    assert.equal('subtype' in untyped, false, 'omitted when none');
  },
);

// ---- the links (AN-57 (a) and (b), r3.7 · L5) --------------------------------------------------

test(
  'AN-57 (a) links: https://EXAMPLE.com/Path accepted and stored as typed; https://bücher.de/ and a soft hyphen in the host refused at links[0], nothing written',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: AT.tue1400 });
    const general = { category: 'team', title: 'Read this', target_location: null };
    const accepted = await created(app, { ...general, links: ['https://EXAMPLE.com/Path'] });
    assert.deepStrictEqual(accepted.links, [{ url: 'https://EXAMPLE.com/Path', kind: 'link' }]);
    const { rows } = await db.execute<{ links: unknown }>(
      sql`SELECT links FROM announcements WHERE id = ${accepted.id}::uuid`,
    );
    assert.deepStrictEqual(rows[0]?.links, ['https://EXAMPLE.com/Path'], 'stored as typed');
    assert.deepStrictEqual((await familyRow(accepted.id))?.links, [
      { url: 'https://EXAMPLE.com/Path', kind: 'link' },
    ]);
    for (const address of ['https://bücher.de/', 'https://exa­mple.com/']) {
      await refusedWrite(
        (key) => post(app, { ...general, links: [address] }, key),
        null,
        'bad_request',
        `invalid body: links[0]: ${ADDRESS}`,
      );
    }
  },
);

test(
  'AN-57 (b), r3.7 · L5 links: each trimmed and checked first (the refusal names its place as sent), duplicates dropped by the trimmed address, then counted: four sent with two equal after trimming are three, accepted; four distinct 400',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: AT.tue1400 });
    const event = { category: 'event', title: 'Puppy social', target_location: 'fayetteville' };
    const three = await created(app, {
      ...event,
      links: [
        'https://a.example/',
        '  https://a.example/ ',
        ' https://youtu.be/dQw4w9WgXcQ\n',
        'https://b.example/x',
      ],
    });
    assert.deepStrictEqual(three.links, [
      { url: 'https://a.example/', kind: 'link' },
      { url: 'https://youtu.be/dQw4w9WgXcQ', kind: 'video' },
      { url: 'https://b.example/x', kind: 'link' },
    ]);
    const { rows } = await db.execute<{ links: unknown }>(
      sql`SELECT links FROM announcements WHERE id = ${three.id}::uuid`,
    );
    assert.deepStrictEqual(rows[0]?.links, [
      'https://a.example/',
      'https://youtu.be/dQw4w9WgXcQ',
      'https://b.example/x',
    ]);

    await refusedWrite(
      (key) =>
        post(
          app,
          {
            ...event,
            links: ['https://a.example/', 'https://b.example/', 'https://c.example/', 'https://d.example/'],
          },
          key,
        ),
      null,
      'bad_request',
      'invalid body: links: at most 3',
    );
    // The bad one's place as sent, though a duplicate before it would be dropped.
    await refusedWrite(
      (key) => post(app, { ...event, links: ['https://a.example/', ' https://a.example/', 'http://c.example/'] }, key),
      null,
      'bad_request',
      `invalid body: links[2]: ${ADDRESS}`,
    );
    // Checked before counted: five with a bad fifth names the fifth.
    await refusedWrite(
      (key) =>
        post(
          app,
          {
            ...event,
            links: [
              'https://a.example/',
              'https://b.example/',
              'https://c.example/',
              'https://d.example/',
              'https://user:pw@e.example/',
            ],
          },
          key,
        ),
      null,
      'bad_request',
      `invalid body: links[4]: ${ADDRESS}`,
    );
    await refusedWrite(
      (key) =>
        post(app, { category: 'class', title: 'Manners', target_location: null, links: ['https://a.example/'] }, key),
      null,
      'bad_request',
      'invalid body: links: only Event and General take links',
    );
    // A PATCH: the same rules; `links: []` clears.
    await refusedWrite(
      (key) => patch(app, three.id, { links: ['HTTPS://a.example/'] }, key),
      three.id,
      'bad_request',
      `invalid body: links[0]: ${ADDRESS}`,
    );
    const cleared = edited(await patch(app, three.id, { links: [] }));
    assert.equal('links' in cleared, false, 'omitted when none');
  },
);

// ---- AN-57 (c): the two dates, and P-S2-12's staff half ------------------------------------------

test(
  "AN-57 (c) a run's start_date and an event's date are ISO instants: a Sat 9:00 am run from 9 Jan 2027 is 2027-01-09T15:00:00.000Z, an event at 10:00 am on 16 Jan 2027 is 2027-01-16T16:00:00.000Z",
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: AT.tue1400 });
    await setEventsEnabled(true);
    const run = await makeRun({
      location: 'fayetteville',
      startDate: new Date('2027-01-09T15:00:00Z'), // Sat 9 Jan 2027, 9:00 am CST
      weeklyTime: '9:00 AM',
      weeks: 6,
    });
    const event = await makeEvent({
      name: 'Yappy Hour',
      startsAt: new Date('2027-01-16T16:00:00Z'), // Sat 16 Jan 2027, 10:00 am CST
      locLabel: 'NWA School for Dogs · Fayetteville',
    });
    const classRow = await created(app, {
      category: 'class',
      title: 'Group Manners 1',
      target_location: 'fayetteville',
      subtype: 'new-class',
      run_ids: [run],
    });
    const runWire = {
      id: run,
      class_key: 'manners-1',
      class_name: await className('manners-1'),
      location: 'fayetteville',
      start_date: '2027-01-09T15:00:00.000Z',
      weekly_time: '9:00 AM',
      weeks: 6,
    };
    assert.deepStrictEqual(classRow.runs, [runWire]);
    const eventRow = await created(app, {
      category: 'event',
      title: 'Yappy Hour',
      target_location: 'fayetteville',
      event_id: event,
    });
    const eventWire = {
      id: event,
      name: 'Yappy Hour',
      date: '2027-01-16T16:00:00.000Z',
      location_label: 'NWA School for Dogs · Fayetteville',
    };
    assert.deepStrictEqual(eventRow.event, eventWire);
    assert.equal(eventRow.event_id, event);
    assert.deepStrictEqual((await familyRow(classRow.id))?.runs, [runWire]);
    assert.deepStrictEqual((await familyRow(eventRow.id))?.event, eventWire);
    assert.deepStrictEqual((await staffRow(classRow.id))?.runs, [runWire]);
  },
);

test(
  'P-S2-12 (r2 · M5) the staff wire carries run_ids and event_id raw for a row whose class has ended and one whose event was removed; the family read drops both; runs are live only, in start order',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: AT.tue1400 });
    await setEventsEnabled(true);
    const later = await makeRun({ location: 'fayetteville', startDate: new Date('2027-03-06T15:00:00Z') });
    const sooner = await makeRun({ location: 'fayetteville', startDate: new Date('2027-02-06T15:00:00Z') });
    const event = await makeEvent({ name: 'Puppy social', startsAt: new Date('2027-01-23T16:00:00Z') });
    const classRow = await created(app, {
      category: 'class',
      title: 'Group Manners 1',
      target_location: 'fayetteville',
      run_ids: [later, sooner],
    });
    assert.deepStrictEqual(
      classRow.runs?.map((run) => run.id),
      [sooner, later],
      'in start order',
    );
    const eventRow = await created(app, {
      category: 'event',
      title: 'Puppy social',
      target_location: 'fayetteville',
      event_id: event,
    });

    await expireRun(sooner);
    await expireEvent(event);
    await invalidatePattern('ann:*'); // a gone class or event does not bump: the TTL, early

    const staffClass = await staffRow(classRow.id);
    assert.deepStrictEqual(staffClass?.run_ids, [later, sooner], 'stored, raw');
    assert.deepStrictEqual(staffClass?.runs?.map((run) => run.id), [later], 'live only');
    const staffEvent = await staffRow(eventRow.id);
    assert.equal(staffEvent?.event_id, event, 'stored, raw');
    assert.equal(staffEvent?.event, undefined);
    assert.deepStrictEqual((await familyRow(classRow.id))?.runs?.map((run) => run.id), [later]);
    const familyEvent = await familyRow(eventRow.id);
    assert.ok(familyEvent);
    assert.equal('event' in familyEvent, false);
    assert.equal('event_id' in familyEvent, false, 'never on the family read');
    assert.equal('run_ids' in familyEvent, false);

    await expireRun(later);
    await invalidatePattern('ann:*');
    const noneLive = await staffRow(classRow.id);
    assert.deepStrictEqual(noneLive?.run_ids, [later, sooner]);
    assert.equal(noneLive?.runs, undefined, 'omitted when none is live');
    // Unchanged rows: the stored values are never omitted.
    const plain = await created(app, { category: 'team', title: 'Plain', target_location: null });
    assert.deepStrictEqual([plain.run_ids, plain.event_id], [[], null]);
  },
);

test(
  'an event whose start plus its length has passed is dropped from the read (r2 · L6)',
  SKIP_WHEN_NO_DB,
  async () => {
    // Linked while it was upcoming (the route's clock, 1 May 2026), read after it ended (now).
    const app = staffApp({ at: new Date('2026-05-01T17:00:00Z') });
    await setEventsEnabled(true);
    const ended = await makeEvent({
      name: 'Spring social',
      startsAt: new Date('2026-06-06T15:00:00Z'),
      durationMinutes: 90,
    });
    const row = await created(app, {
      category: 'event',
      title: 'Spring social',
      target_location: 'fayetteville',
      event_id: ended,
    });
    assert.equal(row.event, undefined, 'the read runs at the database clock, after it ended');
    assert.equal(row.event_id, ended);
  },
);

// ---- P-S2-4: an event and a closed list (r2 · M4) ----------------------------------------------

test(
  'P-S2-4 (events on) an event attached to a row with 14 signed up: with signup closed 200; without the close 400 announcement_action_refused; reopening beside the event 400; event_id: null 200 and the row reads its closed list',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: AT.tue1400 });
    await setEventsEnabled(true);
    const event = await makeEvent({ name: 'Yappy Hour', startsAt: new Date('2027-01-30T22:00:00Z') });
    const row = await created(app, {
      category: 'event',
      title: 'Yappy Hour: who is in?',
      target_location: 'fayetteville',
      signup: { state: 'open', capacity: null },
    });
    for (let i = 0; i < 14; i += 1) {
      const family = await makeFamily({ home: 'fayetteville', phone: 'none' });
      await db.execute(sql`
        INSERT INTO announcement_signups (announcement_id, owner_id, dog_id)
        VALUES (${row.id}::uuid, ${family.id}::uuid, ${family.dogId}::uuid)`);
    }

    await refusedWrite(
      (key) => patch(app, row.id, { event_id: event }, key),
      row.id,
      'announcement_action_refused',
      ONE_ACTION,
    );
    const attached = edited(await patch(app, row.id, { event_id: event, signup: { state: 'closed' } }));
    assert.equal(attached.event_id, event);
    assert.equal(attached.event?.id, event);
    assert.deepStrictEqual(attached.signup, { state: 'closed', dogs_signed_up: 14, families: 14 }, 'no limit: omitted');

    await refusedWrite(
      (key) => patch(app, row.id, { signup: { state: 'open' } }, key),
      row.id,
      'announcement_action_refused',
      ONE_ACTION,
    );

    const detached = edited(await patch(app, row.id, { event_id: null }));
    assert.equal(detached.event_id, null);
    assert.equal(detached.event, undefined);
    assert.deepStrictEqual(detached.signup, { state: 'closed', dogs_signed_up: 14, families: 14 });
    assert.deepStrictEqual((await familyRow(row.id))?.signup, { state: 'closed' });
  },
);

test(
  'P-S2-4 (route) classes beside a closed list are accepted, beside an open one refused; a button, an open sign-up, an event or classes beside another: 400 announcement_action_refused, nothing written',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: AT.tue1400 });
    await setEventsEnabled(true);
    const run = await makeRun({ location: 'fayetteville', startDate: new Date('2027-02-06T15:00:00Z') });
    const event = await makeEvent({ name: 'Puppy social', startsAt: new Date('2027-01-30T22:00:00Z') });

    await refusedWrite(
      (key) =>
        post(app, { category: 'event', title: 'Social', target_location: 'fayetteville', cta: BUTTON, event_id: event }, key),
      null,
      'announcement_action_refused',
      ONE_ACTION,
    );
    await refusedWrite(
      (key) =>
        post(
          app,
          {
            category: 'event',
            title: 'Social',
            target_location: 'fayetteville',
            signup: { state: 'open', capacity: null },
            event_id: event,
          },
          key,
        ),
      null,
      'announcement_action_refused',
      ONE_ACTION,
    );
    await refusedWrite(
      (key) =>
        post(app, { category: 'class', title: 'Manners', target_location: 'fayetteville', cta: { label: 'Enroll', kind: 'enroll', target: 'manners-1' }, run_ids: [run] }, key),
      null,
      'announcement_action_refused',
      ONE_ACTION,
    );
    // A legacy Class row with an open list: picking classes closes it in the same change (§5.1).
    const legacyClass = await created(app, { category: 'class', title: 'Manners', target_location: 'fayetteville' });
    await plant(legacyClass.id, sql`signup_state = 'open'`);
    await refusedWrite(
      (key) => patch(app, legacyClass.id, { run_ids: [run] }, key),
      legacyClass.id,
      'announcement_action_refused',
      ONE_ACTION,
    );
    const closed = edited(await patch(app, legacyClass.id, { run_ids: [run], signup: { state: 'closed' } }));
    assert.deepStrictEqual(closed.run_ids, [run]);
    assert.equal(closed.signup?.state, 'closed');
    // A button on a row holding classes: R1.
    await refusedWrite(
      (key) => patch(app, legacyClass.id, { cta: { label: 'Enroll', kind: 'enroll', target: 'manners-1' } }, key),
      legacyClass.id,
      'announcement_action_refused',
      ONE_ACTION,
    );
  },
);

// ---- P-S2-16: event_id and rpt.events_enabled_flag (r3 · M2, r3.1 · L7) ------------------------

test(
  'P-S2-16 (events off) a Post or a save setting event_id: 400 bad_request events are off, nothing written; unlinking 200; a save re-sending the stored event_id 200; events on: the Post 201',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: AT.tue1400 });
    const event = await makeEvent({ name: 'Yappy Hour', startsAt: new Date('2027-01-30T22:00:00Z') });
    const eventPost = { category: 'event', title: 'Yappy Hour', target_location: 'fayetteville' };

    await setEventsEnabled(true);
    const linkedA = await created(app, { ...eventPost, event_id: event });
    assert.equal(linkedA.event_id, event, 'events on: the Post is 201');
    const linkedB = await created(app, { ...eventPost, title: 'Yappy Hour (B)', event_id: event });
    await setEventsEnabled(false);

    await refusedWrite(
      (key) => post(app, { ...eventPost, event_id: event }, key),
      null,
      'bad_request',
      'invalid body: event_id: events are off in the family app',
    );
    const unlinked = await created(app, eventPost);
    await refusedWrite(
      (key) => patch(app, unlinked.id, { event_id: event }, key),
      unlinked.id,
      'bad_request',
      'invalid body: event_id: events are off in the family app',
    );
    const cleared = edited(await patch(app, linkedA.id, { event_id: null }));
    assert.equal(cleared.event_id, null, 'unlinking is always allowed');
    const resent = edited(await patch(app, linkedB.id, { title: 'Yappy Hour, rescheduled', event_id: event }));
    assert.equal(resent.title, 'Yappy Hour, rescheduled');
    assert.equal(resent.event_id, event, 'the stored id re-sent is not a set (r3.1 · L7)');
  },
);

test(
  'event_id: an event removed, or one that has started, is not upcoming; only Event takes one (§5.4)',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: AT.tue1400 });
    await setEventsEnabled(true);
    const removed = await makeEvent({ name: 'Cancelled social', startsAt: new Date('2027-01-30T22:00:00Z'), expired: true });
    const started = await makeEvent({ name: 'Started', startsAt: new Date('2027-01-12T19:30:00Z'), durationMinutes: 120 });
    const upcoming = await makeEvent({ name: 'Upcoming', startsAt: new Date('2027-01-30T22:00:00Z') });
    for (const id of [removed, started, randomUUID()]) {
      await refusedWrite(
        (key) => post(app, { category: 'event', title: 'Social', target_location: null, event_id: id }, key),
        null,
        'bad_request',
        'invalid body: event_id: not an upcoming event',
      );
    }
    await refusedWrite(
      (key) => post(app, { category: 'team', title: 'Social', target_location: null, event_id: upcoming }, key),
      null,
      'bad_request',
      'invalid body: event_id: only Event takes an event',
    );
    // A kind change away from Event while linked: the merged row is checked.
    const linked = await created(app, { category: 'event', title: 'Social', target_location: null, event_id: upcoming });
    await refusedWrite(
      (key) => patch(app, linked.id, { category: 'team' }, key),
      linked.id,
      'bad_request',
      'invalid body: event_id: only Event takes an event',
    );
  },
);

// ---- P-S2-6: AM3's rule for the kind fields ----------------------------------------------------

test(
  'P-S2-6 a list an old process cached without the kind fields is refused and re-read, never served without its classes',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: AT.tue1400 });
    const run = await makeRun({ location: 'fayetteville', startDate: new Date('2027-02-06T15:00:00Z') });
    const row = await created(app, {
      category: 'class',
      title: 'Group Manners 1',
      target_location: 'fayetteville',
      subtype: 'new-class',
      run_ids: [run],
    });
    const gen = (await redis.get('ann:gen')) ?? '0';
    // What a pre-S2 process stores under the same generation's key: its projection, with the
    // sign-up columns and none of the kind fields.
    const { rows } = await db.execute<Record<string, unknown>>(
      sql`SELECT id, category, title, body, published_at AS "publishedAt",
                 deep_link_path AS "deepLinkPath", cta_label AS "ctaLabel", cta_kind AS "ctaKind",
                 cta_target AS "ctaTarget", target_location AS "targetLocation",
                 signup_state AS "signupState", signup_capacity AS "signupCapacity"
            FROM announcements WHERE expired_at IS NULL
           ORDER BY is_pinned DESC, published_at DESC, id ASC`,
    );
    const oldShape = rows.map((r) => ({ ...r, publishedAt: String(r['publishedAt']) }));
    await redis.set(announcementsCacheKey(gen, null), JSON.stringify(oldShape), 'EX', 300);

    const read = await familyRow(row.id);
    assert.equal(read?.subtype, 'new-class');
    assert.deepStrictEqual(read?.runs?.map((r) => r.id), [run], 'never served without its classes');
    const cached = await redis.get(announcementsCacheKey(gen, null));
    assert.ok(cached !== null && cached.includes('"runs"'), 'the re-read replaced it');
  },
);
