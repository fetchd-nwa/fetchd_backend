import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, test } from 'node:test';
import { sql } from 'drizzle-orm';
import type {
  AnnouncementPushSummary,
  AnnouncementWire,
  DeleteStaffAnnouncementResponse,
  StaffAnnouncementWire,
} from '../../src/contracts/wire.js';
import type { Principal } from '../../src/auth/principal.js';
import { db } from '../../src/db/client.js';
import { announcementsCacheKey } from '../../src/db/repositories/announcementsRepository.js';
import { invalidatePattern } from '../../src/lib/cache.js';
import {
  flushObservability,
  initObservability,
  type AlarmEvent,
  type AlarmTransport,
} from '../../src/lib/observability.js';
import { redis } from '../../src/redis.js';
import { registerStaffAnnouncementsRoute } from '../../src/routes/staffAnnouncements.js';
import { buildApp } from '../../src/server.js';
import { FIXTURE_IDS } from './_fixture.js';
import {
  FIXTURE_MANAGER_PRINCIPAL,
  FIXTURE_OWNER_ROLE_PRINCIPAL,
  FIXTURE_STAFF_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  makeContractApp,
  registerFixtureHooks,
} from './_harness.js';

/**
 * Staff create, read, edit and delete announcements (item 82; design
 * `designs/o-announce-signup.md` §0, §2.1-§2.5, §4 SA1-SA12, §12 ADOPTED).
 *
 * Every request goes through `buildApp()`, the app `src/index.ts` serves, so the
 * routes are registered exactly as `server.ts` registers them and the guard is the
 * one production runs; principals ride the `X-Dev-Principal` bypass (on in test).
 *
 * The cache keys are spelled out here (`ann:gen`, `ann:v*`, the three pre-item-82
 * keys) rather than imported: they are a production interface between processes of
 * two different builds during a rolling deploy, so a rename must fail a test.
 */

registerFixtureHooks();

const SHANTHI = `staff:${FIXTURE_IDS.staffShanthiId}:owner`;
const AMBER = `staff:${FIXTURE_IDS.staffAmberId}:manager`;
const TRAINER = `staff:${FIXTURE_IDS.staffDonavanId}:trainer`;
/** The fixture family; her home campus is Fayetteville. */
const FAMILY = `owner:${FIXTURE_IDS.ownerId}`;

const GENERATION_KEY = 'ann:gen';
const PRE_ITEM_82_KEYS = ['ann:all', 'ann:fayetteville', 'ann:bentonville'];

const FIXTURE_ANNOUNCEMENT_IDS = [
  FIXTURE_IDS.announcement1Id,
  FIXTURE_IDS.announcement2Id,
  FIXTURE_IDS.announcement3Id,
  FIXTURE_IDS.announcementExpiredId,
];

// Each case starts from an empty announcements cache (generation 0) and leaves no row of
// its own behind: the next file's snapshot reads every live announcement.
beforeEach(async () => {
  await invalidatePattern('ann:*');
});
afterEach(async () => {
  // Sign-ups first: announcements are never hard-deleted in the product, so a sign-up's FK to
  // its announcement has no cascade (item 66).
  await db.execute(sql`DELETE FROM announcement_signups`);
  await db.execute(
    sql`DELETE FROM announcements WHERE id <> ALL(${sql.param(FIXTURE_ANNOUNCEMENT_IDS)}::uuid[])`,
  );
  await invalidatePattern('ann:*');
});

// ---- requests ---------------------------------------------------------------------------

interface Answer {
  statusCode: number;
  body: string;
  json: () => unknown;
}

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';

/** One request to a fresh production app. `as: null` sends no credentials at all. */
async function send(
  as: string | null,
  method: Method,
  url: string,
  payload?: unknown,
  key: string = randomUUID(),
): Promise<Answer> {
  const app = buildApp();
  try {
    const headers: Record<string, string> = {};
    if (as !== null) headers['x-dev-principal'] = as;
    if (method !== 'GET') headers['idempotency-key'] = key;
    return await app.inject({
      method,
      url,
      headers,
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  } finally {
    await app.close();
  }
}

function post(as: string, payload: unknown, key?: string): Promise<Answer> {
  return send(as, 'POST', '/staff/announcements', payload, key);
}

function patch(as: string, id: string, payload: unknown, key?: string): Promise<Answer> {
  return send(as, 'PATCH', `/staff/announcements/${id}`, payload, key);
}

function remove(as: string, id: string, key?: string): Promise<Answer> {
  return send(as, 'DELETE', `/staff/announcements/${id}`, undefined, key);
}

async function staffList(state?: 'live' | 'removed'): Promise<StaffAnnouncementWire[]> {
  const url = state === undefined ? '/staff/announcements' : `/staff/announcements?state=${state}`;
  const res = await send(AMBER, 'GET', url);
  assert.equal(res.statusCode, 200, res.body);
  return res.json() as StaffAnnouncementWire[];
}

/** The family's bare read: every live announcement, cached. */
async function familyRead(): Promise<AnnouncementWire[]> {
  const res = await send(FAMILY, 'GET', '/announcements');
  assert.equal(res.statusCode, 200, res.body);
  return res.json() as AnnouncementWire[];
}

/**
 * A post by Amber, answered as the row the staff list holds: the 201's `push` (item 115, what
 * the post queued; a create answer only, never on a read) is asserted present and set aside.
 */
async function create(payload: Record<string, unknown> = {}): Promise<StaffAnnouncementWire> {
  const res = await post(AMBER, {
    category: 'team',
    title: 'Holiday hours',
    target_location: null,
    ...payload,
  });
  assert.equal(res.statusCode, 201, res.body);
  return withoutPush(res.json() as StaffAnnouncementWire & { push?: AnnouncementPushSummary });
}

/** A 201's row without its `push`, which it must carry. */
function withoutPush(
  answer: StaffAnnouncementWire & { push?: AnnouncementPushSummary },
): StaffAnnouncementWire {
  assert.equal(typeof answer.push, 'object', 'the 201 says what the post queued (`push`)');
  return without(answer, 'push') as unknown as StaffAnnouncementWire;
}

/**
 * A staff app for `principal` whose clock is `now`: the route's `now` option (the form of
 * `src/routes/bookings.ts`'s), so the instant a post is stamped with is the test's own.
 */
function staffAppAt(principal: Principal, now: () => Date): ReturnType<typeof makeContractApp>['app'] {
  const { app, authenticate } = makeContractApp(principal);
  registerStaffAnnouncementsRoute(app, { authenticate, now });
  return app;
}

function errorCode(res: Answer): string | undefined {
  return (res.json() as { error?: { code?: string } }).error?.code;
}

async function generation(): Promise<number> {
  return Number((await redis.get(GENERATION_KEY)) ?? '0');
}

async function announcementCount(): Promise<number> {
  const { rows } = await db.execute<{ n: string }>(
    sql`SELECT count(*)::text AS n FROM announcements`,
  );
  return Number((rows[0] as { n: string }).n);
}

/** A copy of `value` without `keys`. */
function without(value: object, ...keys: string[]): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...value };
  for (const key of keys) delete copy[key];
  return copy;
}

/**
 * What the family's read carries of a staff row: the staff-only keys dropped, and of a sign-up
 * only its state and capacity (item 66: the counts are never on her cached read).
 */
function familyShape(row: StaffAnnouncementWire): Record<string, unknown> {
  const shape = without(
    row,
    'target_location',
    'is_pinned',
    'created_at',
    'removed_at',
    'created_by_staff_id',
    'run_ids',
    'event_id',
  );
  // S3 (r3.10a · M1): the staff row names `starts_at` always (null = none); the family's carries
  // it only when set.
  if (row.starts_at === null) delete shape['starts_at'];
  // S7 (item 127): `place` likewise.
  if (row.place === null) delete shape['place'];
  if (row.signup !== undefined) shape['signup'] = without(row.signup, 'dogs_signed_up', 'families');
  return shape;
}

// ---- SA1 ----------------------------------------------------------------------------------

test(
  'SA1 every staff role posts (201), stamped published_at and created_at with the route’s one instant; staff read the row with target_location and is_pinned; a Fayetteville family reads every one, campus labelled',
  SKIP_WHEN_NO_DB,
  async () => {
    // Each post's own instant, held by the route's clock (never the database's `now()`): Tue 12
    // Jan 2027, 14:00, 14:01 and 14:02 CST, outside the quiet hours.
    const instants = {
      holiday: new Date('2027-01-12T20:00:00.125Z'),
      social: new Date('2027-01-12T20:01:00.250Z'),
      closure: new Date('2027-01-12T20:02:00.375Z'),
    };
    const postAt = async (
      principal: Principal,
      at: Date,
      payload: Record<string, unknown>,
    ): Promise<Answer> => {
      const app = staffAppAt(principal, () => at);
      try {
        return await app.inject({
          method: 'POST',
          url: '/staff/announcements',
          headers: { 'idempotency-key': randomUUID() },
          payload,
        });
      } finally {
        await app.close();
      }
    };
    const holiday = await postAt(FIXTURE_OWNER_ROLE_PRINCIPAL, instants.holiday, {
      category: 'team',
      title: 'Holiday hours',
      body: 'Closed 24–25 Dec.',
      target_location: null,
      is_pinned: true,
    });
    const social = await postAt(FIXTURE_MANAGER_PRINCIPAL, instants.social, {
      category: 'event',
      title: 'Puppy social Saturday',
      target_location: 'fayetteville',
    });
    const closure = await postAt(FIXTURE_STAFF_PRINCIPAL, instants.closure, {
      category: 'urgent',
      title: 'Bentonville closed Fri 11 Dec (ice)',
      target_location: 'bentonville',
    });

    for (const res of [holiday, social, closure]) assert.equal(res.statusCode, 201, res.body);
    const answers = [holiday, social, closure].map(
      (r) => r.json() as StaffAnnouncementWire & { push?: AnnouncementPushSummary },
    );
    // One instant per post, the route's: `published_at` and `created_at` both (§4.1, r3.2 · L2).
    assert.deepStrictEqual(
      answers.map((answer) => [answer.published_at, answer.created_at]),
      [instants.holiday, instants.social, instants.closure].map((at) => [
        at.toISOString(),
        at.toISOString(),
      ]),
      'published and created at the route’s instant, never the database’s now()',
    );
    // By day nothing is held. S3 (item 128): an Event post notifies whatever the events flag says
    // (here off, the seed), so every `push` says `events_off: false`.
    assert.deepStrictEqual(
      answers.map((answer) => answer.push && { held: answer.push.held_until, off: answer.push.events_off }),
      [
        { held: null, off: false },
        { held: null, off: false },
        { held: null, off: false },
      ],
    );
    const rows = answers.map(withoutPush);
    const [h, s, c] = rows as [StaffAnnouncementWire, StaffAnnouncementWire, StaffAnnouncementWire];
    const times = { published_at: h.published_at, created_at: h.created_at };
    assert.deepStrictEqual(h, {
      id: h.id,
      category: 'team',
      title: 'Holiday hours',
      body: 'Closed 24–25 Dec.',
      ...times,
      target_location: null,
      is_pinned: true,
      created_by_staff_id: FIXTURE_IDS.staffShanthiId,
      run_ids: [],
      event_id: null,
      starts_at: null,
      place: null,
    });
    assert.deepStrictEqual(s, {
      id: s.id,
      category: 'event',
      title: 'Puppy social Saturday',
      published_at: s.published_at,
      created_at: s.created_at,
      location: 'fayetteville',
      target_location: 'fayetteville',
      is_pinned: false,
      created_by_staff_id: FIXTURE_IDS.staffAmberId,
      run_ids: [],
      event_id: null,
      starts_at: null,
      place: null,
    });
    assert.equal(c.location, 'bentonville');
    assert.equal(c.created_by_staff_id, FIXTURE_IDS.staffDonavanId);
    assert.equal(c.target_location, 'bentonville');

    const staff = await staffList();
    for (const row of rows) {
      assert.deepStrictEqual(
        staff.find((r) => r.id === row.id),
        row,
        'the staff list answers the row the post answered',
      );
    }

    // Ruling 1: every live row reaches every family, the Bentonville closure too.
    const family = await familyRead();
    for (const row of rows) {
      assert.deepStrictEqual(
        family.find((r) => r.id === row.id),
        familyShape(row),
      );
    }
  },
);

// ---- SA2 ----------------------------------------------------------------------------------

test(
  'SA2 a family is 403 forbidden on all four staff routes, and no credentials is 401; nothing is written',
  SKIP_WHEN_NO_DB,
  async () => {
    const target = await create({ title: 'Puppy social Saturday' });
    const rowsBefore = await announcementCount();

    const answers = {
      list: await send(FAMILY, 'GET', '/staff/announcements'),
      post: await send(FAMILY, 'POST', '/staff/announcements', {
        category: 'team',
        title: 'Posted by a family',
        target_location: null,
      }),
      patch: await send(FAMILY, 'PATCH', `/staff/announcements/${target.id}`, {
        title: 'Edited by a family',
      }),
      remove: await send(FAMILY, 'DELETE', `/staff/announcements/${target.id}`),
    };
    for (const [verb, res] of Object.entries(answers)) {
      assert.equal(res.statusCode, 403, `${verb}: ${res.body}`);
      assert.equal(errorCode(res), 'forbidden', verb);
    }

    const anonymous = await send(null, 'POST', '/staff/announcements', {
      category: 'team',
      title: 'Posted by nobody',
      target_location: null,
    });
    assert.equal(anonymous.statusCode, 401, anonymous.body);

    assert.equal(await announcementCount(), rowsBefore, 'no row written');
    const live = (await staffList()).find((r) => r.id === target.id);
    assert.deepStrictEqual(live, target, 'the row is neither edited nor removed');
  },
);

// ---- SA3 ----------------------------------------------------------------------------------

test(
  'SA3 a body staff may not write is 400 bad_request and writes nothing; the writable shapes are accepted, trimmed',
  SKIP_WHEN_NO_DB,
  async () => {
    const valid = {
      category: 'class',
      title: 'Agility Foundations',
      target_location: 'fayetteville',
    };
    const refusedPosts: Array<[string, Record<string, unknown>]> = [
      ['category report', { ...valid, category: 'report' }],
      ['cta kind route', { ...valid, cta: { label: 'Open', kind: 'route', target: '/team/fed' } }],
      [
        'enroll naming no class key',
        { ...valid, cta: { label: 'Enroll', kind: 'enroll', target: 'agility' } },
      ],
      [
        'enroll naming a class key the catalog does not hold',
        { ...valid, cta: { label: 'Enroll', kind: 'enroll', target: 'public-pups' } },
      ],
      [
        'external over http',
        {
          ...valid,
          cta: { label: 'Read more', kind: 'external', target: 'http://example.com/agility' },
        },
      ],
      [
        'external that is not a URL',
        { ...valid, cta: { label: 'Read more', kind: 'external', target: 'example.com/agility' } },
      ],
      ['title of spaces', { ...valid, title: '  ' }],
      ['title of 121 characters', { ...valid, title: 'x'.repeat(121) }],
      ['message of 4001 characters', { ...valid, body: 'x'.repeat(4001) }],
      [
        'button text of 41 characters',
        { ...valid, cta: { label: 'x'.repeat(41), kind: 'enroll', target: 'manners-1' } },
      ],
      [
        'website of 2001 characters',
        {
          ...valid,
          cta: {
            label: 'Read more',
            kind: 'external',
            target: `https://example.com/${'a'.repeat(2001 - 'https://example.com/'.length)}`,
          },
        },
      ],
      ['no target_location', { category: 'class', title: 'Agility Foundations' }],
      ['a campus that does not exist', { ...valid, target_location: 'springdale' }],
      ['an unknown key', { ...valid, deep_link_path: '/classes/manners-1' }],
    ];
    const rowsBefore = await announcementCount();
    for (const [name, payload] of refusedPosts) {
      const res = await post(AMBER, payload);
      assert.equal(res.statusCode, 400, `POST ${name}: ${res.body}`);
      assert.equal(errorCode(res), 'bad_request', name);
    }
    assert.equal(await announcementCount(), rowsBefore, 'no refused post wrote a row');

    const row = await create(valid);
    const refusedPatches: Array<[string, Record<string, unknown>]> = [
      ['no key at all', {}],
      ['category report', { category: 'report' }],
      ['title of spaces', { title: '   ' }],
      ['an unknown key', { deep_link_path: '/classes/manners-1' }],
      [
        'external over http',
        { cta: { label: 'Go', kind: 'external', target: 'http://example.com' } },
      ],
    ];
    for (const [name, payload] of refusedPatches) {
      const res = await patch(AMBER, row.id, payload);
      assert.equal(res.statusCode, 400, `PATCH ${name}: ${res.body}`);
      assert.equal(errorCode(res), 'bad_request', name);
    }
    const notAnId = await patch(AMBER, 'not-a-uuid', { title: 'Agility' });
    assert.equal(notAnId.statusCode, 400, notAnId.body);
    assert.deepStrictEqual(
      (await staffList()).find((r) => r.id === row.id),
      row,
      'no refused patch changed the row',
    );

    // The writable shapes, so the refusals above are about the values and not the route.
    const enroll = await create({
      ...valid,
      title: '  Agility Foundations — new class in January  ',
      body: '   ',
      cta: { label: '  Enroll  ', kind: 'enroll', target: 'manners-1' },
    });
    assert.equal(enroll.title, 'Agility Foundations — new class in January', 'title trimmed');
    assert.equal('body' in enroll, false, 'a message of spaces is stored as no message');
    assert.deepStrictEqual(enroll.cta, { label: 'Enroll', kind: 'enroll', target: 'manners-1' });
    const external = await create({
      ...valid,
      category: 'promo',
      cta: { label: 'Read more', kind: 'external', target: 'https://example.com/agility' },
    });
    assert.deepStrictEqual(external.cta, {
      label: 'Read more',
      kind: 'external',
      target: 'https://example.com/agility',
    });
  },
);

// ---- SA4 ----------------------------------------------------------------------------------

test(
  'SA4 PATCH changes only the keys sent; body:null and cta:null clear; the audit log keeps the replaced row under the editor',
  SKIP_WHEN_NO_DB,
  async () => {
    const row = await create({
      category: 'class',
      title: 'Agility Foundations',
      body: 'Saturdays at 10am.',
      target_location: 'fayetteville',
      is_pinned: true,
      cta: { label: 'Read more', kind: 'external', target: 'https://example.com/agility' },
    });

    const titled = await patch(AMBER, row.id, { title: 'Agility Foundations (Jan 12)' });
    assert.equal(titled.statusCode, 200, titled.body);
    assert.deepStrictEqual(titled.json(), { ...row, title: 'Agility Foundations (Jan 12)' });

    const { rows: audit } = await db.execute<{ op: string; actor: string; title: string }>(
      sql`SELECT op, actor, before->>'title' AS title FROM audit_log
           WHERE table_name = 'announcements' AND row_pk = ${row.id}`,
    );
    assert.equal(audit.length, 1, JSON.stringify(audit));
    assert.deepStrictEqual(
      { ...audit[0] },
      { op: 'UPDATE', actor: `staff:${FIXTURE_IDS.staffAmberId}`, title: 'Agility Foundations' },
    );

    const unbodied = await patch(SHANTHI, row.id, { body: null });
    assert.equal(unbodied.statusCode, 200, unbodied.body);
    const retitled = { ...row, title: 'Agility Foundations (Jan 12)' };
    assert.deepStrictEqual(unbodied.json(), without(retitled, 'body'));

    const unbuttoned = await patch(SHANTHI, row.id, { cta: null });
    assert.equal(unbuttoned.statusCode, 200, unbuttoned.body);
    assert.deepStrictEqual(unbuttoned.json(), without(retitled, 'body', 'cta'));
    assert.equal(
      (unbuttoned.json() as StaffAnnouncementWire).published_at,
      row.published_at,
      'an edit never moves published_at (D7)',
    );
  },
);

// ---- SA5 ----------------------------------------------------------------------------------

test(
  'SA5 PATCH of a removed row is 404 not_found and leaves it as it was; an unknown id is 404',
  SKIP_WHEN_NO_DB,
  async () => {
    const row = await create({ title: 'Holiday hours' });
    const removed = await remove(AMBER, row.id);
    assert.equal(removed.statusCode, 200, removed.body);

    const res = await patch(AMBER, row.id, { title: 'Edited after removal' });
    assert.equal(res.statusCode, 404, res.body);
    assert.equal(errorCode(res), 'not_found');
    const { rows } = await db.execute<{ title: string; expired_at: string | null }>(
      sql`SELECT title, expired_at::text FROM announcements WHERE id = ${row.id}`,
    );
    assert.equal(rows[0]?.title, 'Holiday hours', 'the removed row is not edited');
    assert.notEqual(rows[0]?.expired_at, null, 'and stays removed');

    const unknown = await patch(AMBER, randomUUID(), { title: 'Edited' });
    assert.equal(unknown.statusCode, 404, unknown.body);
    assert.equal(errorCode(unknown), 'not_found');
  },
);

// ---- SA6 ----------------------------------------------------------------------------------

test(
  'SA6 DELETE removes softly: 200 removed_at, a second DELETE answers the first removed_at, unknown is 404; gone from the family read, listed under removed',
  SKIP_WHEN_NO_DB,
  async () => {
    const first = await create({ title: 'Holiday hours' });
    const second = await create({ title: 'Puppy social Saturday' });
    // The family's read is primed first, so its losing the row proves the delete's bump.
    assert.ok((await familyRead()).some((r) => r.id === first.id));

    const removed = await remove(SHANTHI, first.id);
    assert.equal(removed.statusCode, 200, removed.body);
    const answer = removed.json() as DeleteStaffAnnouncementResponse;
    assert.deepStrictEqual(Object.keys(answer).sort(), ['id', 'removed_at']);
    assert.equal(answer.id, first.id);
    assert.ok(!Number.isNaN(Date.parse(answer.removed_at)), answer.removed_at);

    const again = await remove(AMBER, first.id, randomUUID());
    assert.equal(again.statusCode, 200, again.body);
    assert.deepStrictEqual(again.json(), answer, 'a second delete answers the first removal');

    const unknown = await remove(AMBER, randomUUID());
    assert.equal(unknown.statusCode, 404, unknown.body);
    assert.equal(errorCode(unknown), 'not_found');
    const notAnId = await remove(AMBER, 'not-a-uuid');
    assert.equal(notAnId.statusCode, 400, notAnId.body);

    const { rows } = await db.execute<{ n: string }>(
      sql`SELECT count(*)::text AS n FROM announcements WHERE id = ${first.id} AND expired_at IS NOT NULL`,
    );
    assert.equal(rows[0]?.n, '1', 'the row is kept, removed, never deleted');

    assert.equal(
      (await familyRead()).some((r) => r.id === first.id),
      false,
      'gone from the family',
    );
    assert.equal(
      (await staffList()).some((r) => r.id === first.id),
      false,
      'gone from staff live',
    );

    const removedSecond = await remove(AMBER, second.id);
    assert.equal(removedSecond.statusCode, 200, removedSecond.body);
    const removedList = await staffList('removed');
    assert.deepStrictEqual(
      removedList.map((r) => r.id),
      [second.id, first.id, FIXTURE_IDS.announcementExpiredId],
      'newest removal first; the fixture row removed in May last',
    );
    assert.deepStrictEqual(removedList[1], {
      ...first,
      removed_at: answer.removed_at,
    });
    assert.equal(removedList[2]?.removed_at, '2026-05-12T12:00:00.000Z');
  },
);

// ---- seeded rows (§2.2 "Seeded oddities") --------------------------------------------------

test(
  'seeded rows staff cannot write: a report row still pins and deletes; a route button stays until cta:null',
  SKIP_WHEN_NO_DB,
  async () => {
    const reportId = randomUUID();
    const routeId = randomUUID();
    await db.execute(
      sql`INSERT INTO announcements (id, category, title, deep_link_path)
          VALUES (${reportId}::uuid, 'report', ${'A report card is ready'}, ${'/reports/latest'})`,
    );
    await db.execute(
      sql`INSERT INTO announcements (id, category, title, cta_label, cta_kind, cta_target)
          VALUES (${routeId}::uuid, 'class', ${'Group Manners 1'}, ${'See dates'}, 'route', ${'/classes/manners-1'})`,
    );

    const pinned = await patch(AMBER, reportId, { is_pinned: true });
    assert.equal(pinned.statusCode, 200, pinned.body);
    const pinnedRow = pinned.json() as StaffAnnouncementWire;
    assert.equal(pinnedRow.category, 'report', 'the legacy category is kept');
    assert.equal(pinnedRow.deep_link_path, '/reports/latest', 'and its deep link');
    assert.equal(pinnedRow.is_pinned, true);

    const retitled = await patch(AMBER, routeId, { title: 'Group Manners 1 (June)' });
    assert.equal(retitled.statusCode, 200, retitled.body);
    assert.deepStrictEqual((retitled.json() as StaffAnnouncementWire).cta, {
      label: 'See dates',
      kind: 'route',
      target: '/classes/manners-1',
    });
    const unbuttoned = await patch(AMBER, routeId, { cta: null });
    assert.equal(unbuttoned.statusCode, 200, unbuttoned.body);
    assert.equal('cta' in (unbuttoned.json() as object), false, 'Remove button clears it');

    const removed = await remove(AMBER, reportId);
    assert.equal(removed.statusCode, 200, removed.body);
  },
);

// ---- the staff read --------------------------------------------------------------------

test(
  'the staff live list is the family order (pinned first, newest first); an unknown state is 400',
  SKIP_WHEN_NO_DB,
  async () => {
    await create({ title: 'Older, pinned', is_pinned: true });
    await create({ title: 'Newest, not pinned', target_location: 'bentonville' });
    const staff = await staffList('live');
    const family = await familyRead();
    assert.deepStrictEqual(
      staff.map((r) => r.id),
      family.map((r) => r.id),
      'one order for both reads',
    );
    assert.deepStrictEqual(staff.map(familyShape), family, 'and the family part of each row');
    assert.deepStrictEqual(
      staff.map((r) => r.id),
      (await staffList()).map((r) => r.id),
      'live is the default',
    );
    const bad = await send(AMBER, 'GET', '/staff/announcements?state=archived');
    assert.equal(bad.statusCode, 400, bad.body);
    assert.equal(errorCode(bad), 'bad_request');
  },
);

// ---- SA7 -----------------------------------------------------------------------------------

test(
  "SA7 every staff write reaches the family's next read without a TTL wait: post, edit, delete",
  SKIP_WHEN_NO_DB,
  async () => {
    // Primed before the post: the new row must still appear.
    assert.equal(await redis.exists(announcementsCacheKey(String(await generation()), null)), 0);
    await familyRead();
    assert.equal(
      await redis.exists(announcementsCacheKey(String(await generation()), null)),
      1,
      'the family read primed the cache',
    );
    const row = await create({ title: 'Holiday hours' });
    assert.equal((await familyRead()).find((r) => r.id === row.id)?.title, 'Holiday hours');

    const edited = await patch(AMBER, row.id, { title: 'Holiday hours (updated)' });
    assert.equal(edited.statusCode, 200, edited.body);
    assert.equal(
      (await familyRead()).find((r) => r.id === row.id)?.title,
      'Holiday hours (updated)',
      'the edit is read at once',
    );

    const removed = await remove(AMBER, row.id);
    assert.equal(removed.statusCode, 200, removed.body);
    assert.equal(
      (await familyRead()).some((r) => r.id === row.id),
      false,
      'the removal is read at once',
    );
  },
);

// ---- SA8 -----------------------------------------------------------------------------------

test(
  'SA8 a reader that read the generation before a write and stores the old rows after it is never served',
  SKIP_WHEN_NO_DB,
  async () => {
    const row = await create({ title: 'Before the edit' });
    const before = String(await generation());
    await familyRead();
    const lateKey = announcementsCacheKey(before, null);
    const oldRows = await redis.get(lateKey);
    assert.ok(oldRows !== null && oldRows.includes('Before the edit'), 'the old rows, as cached');

    const edited = await patch(AMBER, row.id, { title: 'After the edit' });
    assert.equal(edited.statusCode, 200, edited.body);

    // The late reader: it read the generation before the write's commit, queried
    // Postgres before it too, and stores its old rows only now.
    await redis.set(lateKey, oldRows, 'EX', 300);
    assert.equal(
      (await familyRead()).find((r) => r.id === row.id)?.title,
      'After the edit',
      "the late reader's rows are under a generation nobody reads any more",
    );
  },
);

// ---- SA9 -----------------------------------------------------------------------------------

test(
  'SA9 a bump moves ann:gen on by one and removes every ann:v* key, never the generation itself',
  SKIP_WHEN_NO_DB,
  async () => {
    await create({ title: 'First' });
    const before = await generation();
    assert.ok(before >= 1, 'the post bumped from the empty cache');
    for (const key of [
      `ann:v${before}:all`,
      `ann:v${before}:fayetteville`,
      `ann:v${before}:bentonville`,
      `ann:v${before - 1}:all`,
    ]) {
      await redis.set(key, '[]', 'EX', 300);
    }

    await create({ title: 'Second' });
    assert.equal(await redis.get(GENERATION_KEY), String(before + 1));
    assert.deepStrictEqual(await redis.keys('ann:v*'), [], 'every generation-keyed list is gone');
  },
);

// ---- SA10 ----------------------------------------------------------------------------------

test(
  'SA10 one Idempotency-Key twice: one row, the same answer, and one bump only (a replay never re-bumps)',
  SKIP_WHEN_NO_DB,
  async () => {
    const key = randomUUID();
    const payload = { category: 'team', title: 'Holiday hours', target_location: null };
    const before = await generation();

    const first = await post(AMBER, payload, key);
    assert.equal(first.statusCode, 201, first.body);
    assert.equal(await generation(), before + 1);

    const replay = await post(AMBER, payload, key);
    assert.equal(replay.statusCode, 201, replay.body);
    assert.deepStrictEqual(replay.json(), first.json());
    assert.equal(await generation(), before + 1, 'the replay did not bump');

    const { rows } = await db.execute<{ n: string }>(
      sql`SELECT count(*)::text AS n FROM announcements WHERE title = 'Holiday hours'`,
    );
    assert.equal(rows[0]?.n, '1');

    const reused = await post(AMBER, { ...payload, title: 'Another' }, key);
    assert.equal(reused.statusCode, 422, reused.body);
    assert.equal(errorCode(reused), 'idempotency_mismatch');
  },
);

// ---- SA11 ----------------------------------------------------------------------------------

test(
  'SA11 a lost bump on the production path: the write answers 201, exactly one alarm names it, and the stale list lives until its key goes',
  SKIP_WHEN_NO_DB,
  async () => {
    const alarms: AlarmEvent[] = [];
    const recording: AlarmTransport = {
      async send(event: AlarmEvent): Promise<void> {
        alarms.push(event);
      },
    };
    const realIncr = redis.incr;
    initObservability({ transport: recording, installProcessHandlers: false });
    try {
      const staleList = await familyRead();
      const before = String(await generation());

      redis.incr = (async () => {
        throw new Error('synthetic Redis outage');
      }) as unknown as typeof redis.incr;
      const res = await post(AMBER, {
        category: 'urgent',
        title: 'Fayetteville closed Fri 11 Dec (ice)',
        target_location: 'fayetteville',
      });
      redis.incr = realIncr;
      await flushObservability();

      assert.equal(res.statusCode, 201, `the write stands: ${res.body}`);
      const row = res.json() as StaffAnnouncementWire;
      assert.equal(alarms.length, 1, JSON.stringify(alarms.map((a) => a.message)));
      assert.equal(alarms[0]?.logger, 'withMutation');
      assert.equal(alarms[0]?.level, 'error');
      assert.equal(alarms[0]?.extra?.['endpoint'], 'POST /staff/announcements');
      assert.ok(alarms[0]?.message.includes('POST /staff/announcements'), alarms[0]?.message);

      assert.equal(String(await generation()), before, 'the lost bump is not retried');
      assert.deepStrictEqual(await familyRead(), staleList, 'the old list until its key goes');
      await redis.unlink(announcementsCacheKey(before, null)); // the TTL, early
      assert.ok(
        (await familyRead()).some((r) => r.id === row.id),
        'then the new list',
      );
    } finally {
      redis.incr = realIncr;
      initObservability({ installProcessHandlers: false });
    }
  },
);

// ---- SA12 ----------------------------------------------------------------------------------

test(
  'SA12 the rolling deploy: a write removes the pre-item-82 keys an old process still reads',
  SKIP_WHEN_NO_DB,
  async () => {
    for (const key of PRE_ITEM_82_KEYS) await redis.set(key, '[]', 'EX', 300);
    await create({ title: 'Holiday hours' });
    for (const key of PRE_ITEM_82_KEYS) {
      assert.equal(await redis.exists(key), 0, `${key} is gone`);
    }
  },
);

// ---- fix round 2 (the round-1 reviews: O-L1 + F-N3, O-L2, F-L1 + O-N3, F-L5 + O-N4) --------

test(
  'a retry of a completed POST or PATCH replays its stored answer after its Enroll class left the catalog',
  SKIP_WHEN_NO_DB,
  async () => {
    // Mon 7 Dec 10:05 Amber posts *Group Manners 1 — new run* with Enroll → manners-1, and
    // the 201 is lost; she also adds the same button to another row, and that 200 is lost.
    const enroll = { label: 'Enroll', kind: 'enroll', target: 'manners-1' };
    const postKey = randomUUID();
    const posted = {
      category: 'class',
      title: 'Group Manners 1 — new run',
      target_location: 'fayetteville',
      cta: enroll,
    };
    const first = await post(AMBER, posted, postKey);
    assert.equal(first.statusCode, 201, first.body);
    const other = await create({ category: 'class', title: 'Manners 1 starts in January' });
    const patchKey = randomUUID();
    const firstEdit = await patch(AMBER, other.id, { cta: enroll }, patchKey);
    assert.equal(firstEdit.statusCode, 200, firstEdit.body);

    // 10:06 Shanthi retires Manners 1 from the catalog (the row and its cached read).
    await db.execute(sql`UPDATE group_classes SET expired_at = now() WHERE key = 'manners-1'`);
    await invalidatePattern('groupclasses:*');
    try {
      const fresh = await post(AMBER, posted);
      assert.equal(fresh.statusCode, 400, `the class is really gone for a new post: ${fresh.body}`);

      // 10:07 her editor re-sends both under their own keys: the stored answers, nothing new.
      const generationBefore = await generation();
      const replayed = await post(AMBER, posted, postKey);
      assert.equal(replayed.statusCode, 201, `the POST retry: ${replayed.body}`);
      assert.deepStrictEqual(replayed.json(), first.json());
      const replayedEdit = await patch(AMBER, other.id, { cta: enroll }, patchKey);
      assert.equal(replayedEdit.statusCode, 200, `the PATCH retry: ${replayedEdit.body}`);
      assert.deepStrictEqual(replayedEdit.json(), firstEdit.json());
      assert.equal(await generation(), generationBefore, 'a replay never bumps');
      const { rows } = await db.execute<{ n: string }>(
        sql`SELECT count(*)::text AS n FROM announcements WHERE title = 'Group Manners 1 — new run'`,
      );
      assert.equal(rows[0]?.n, '1', 'one row');
    } finally {
      await db.execute(sql`UPDATE group_classes SET expired_at = NULL WHERE key = 'manners-1'`);
      await invalidatePattern('groupclasses:*');
    }
  },
);

test(
  'a report row changes only is_pinned: any other key is 400 bad_request and the row is unchanged; is_pinned alone is 200',
  SKIP_WHEN_NO_DB,
  async () => {
    const reportId = randomUUID();
    await db.execute(
      sql`INSERT INTO announcements (id, category, title, deep_link_path)
          VALUES (${reportId}::uuid, 'report', ${'Biscuit’s report card is ready'}, ${'/reports/latest'})`,
    );
    const seeded = (await staffList()).find((r) => r.id === reportId);
    assert.ok(seeded, 'the report row is live');

    const refused: Array<[string, Record<string, unknown>]> = [
      ['a category and a title', { category: 'promo', title: '20% off!' }],
      ['a category', { category: 'promo' }],
      ['a title', { title: '20% off!' }],
      ['a message', { body: 'Book now.' }],
      ['a message cleared', { body: null }],
      ['a campus', { target_location: 'fayetteville' }],
      [
        'a button',
        { cta: { label: 'Read more', kind: 'external', target: 'https://example.com/x' } },
      ],
      ['a button cleared', { cta: null }],
      ['a pin beside a title', { is_pinned: true, title: '20% off!' }],
    ];
    for (const [name, payload] of refused) {
      const res = await patch(AMBER, reportId, payload);
      assert.equal(res.statusCode, 400, `PATCH ${name}: ${res.body}`);
      assert.equal(errorCode(res), 'bad_request', name);
    }
    assert.deepStrictEqual(
      (await staffList()).find((r) => r.id === reportId),
      seeded,
      'no refused patch changed the row',
    );
    const { rows: audit } = await db.execute<{ n: string }>(
      sql`SELECT count(*)::text AS n FROM audit_log
           WHERE table_name = 'announcements' AND row_pk = ${reportId}`,
    );
    assert.equal(audit[0]?.n, '0', 'no refused patch wrote anything');

    const pinned = await patch(AMBER, reportId, { is_pinned: true });
    assert.equal(pinned.statusCode, 200, pinned.body);
    assert.deepStrictEqual(pinned.json(), { ...seeded, is_pinned: true });
  },
);

test(
  'an external button is accepted only as the app draws it: a lowercase https:// address with no user name or password',
  SKIP_WHEN_NO_DB,
  async () => {
    const valid = {
      category: 'promo',
      title: 'Agility Foundations',
      target_location: 'fayetteville',
    };
    const external = (target: string) => ({ label: 'Read more', kind: 'external', target });
    const refusedTargets = [
      'Https://example.com/agility',
      'HTTPS://EXAMPLE.COM/AGILITY',
      'https:example.com/agility',
      'https:/example.com/agility',
      'https://user:pass@example.com/',
      'https://user@example.com/agility',
      'https://:pass@example.com/agility',
    ];
    const rowsBefore = await announcementCount();
    for (const target of refusedTargets) {
      const res = await post(AMBER, { ...valid, cta: external(target) });
      assert.equal(res.statusCode, 400, `POST ${target}: ${res.body}`);
      assert.equal(errorCode(res), 'bad_request', target);
    }
    assert.equal(await announcementCount(), rowsBefore, 'no refused post wrote a row');

    const row = await create({ ...valid, cta: external('https://example.com/x') });
    assert.deepStrictEqual(row.cta, external('https://example.com/x'));
    for (const target of refusedTargets) {
      const res = await patch(AMBER, row.id, { cta: external(target) });
      assert.equal(res.statusCode, 400, `PATCH ${target}: ${res.body}`);
      assert.equal(errorCode(res), 'bad_request', target);
    }
    assert.deepStrictEqual(
      (await staffList()).find((r) => r.id === row.id),
      row,
      'no refused patch changed the row',
    );
  },
);

test(
  'title, message and button text: a NUL or other control character is 400 (never 500); only spaces and zero-width characters is blank',
  SKIP_WHEN_NO_DB,
  async () => {
    const valid = { category: 'team', title: 'Holiday hours', target_location: null };
    const enroll = (label: string) => ({ label, kind: 'enroll', target: 'manners-1' });
    const ZERO_WIDTH = ['\u200B', '\u200C', '\u200D', '\u2060', '\uFEFF'];
    const refusedPosts: Array<[string, Record<string, unknown>]> = [
      ['a NUL in the title', { ...valid, title: 'Holiday\u0000hours' }],
      ['a bell in the title', { ...valid, title: 'Holiday\u0007hours' }],
      ['an escape in the title', { ...valid, title: 'Holiday\u001Bhours' }],
      ['a tab inside the title', { ...valid, title: 'Holiday\thours' }],
      ['a DEL in the title', { ...valid, title: 'Holiday\u007Fhours' }],
      ['a C1 control in the title', { ...valid, title: 'Holiday\u0085hours' }],
      ['a NUL in the message', { ...valid, body: 'Closed 24\u0000–25 Dec.' }],
      ['a bell in the message', { ...valid, body: 'Closed 24–25 Dec.\u0007' }],
      ['a NUL in the button text', { ...valid, cta: enroll('En\u0000roll') }],
      ['a bell in the button text', { ...valid, cta: enroll('Enroll\u0007') }],
      [
        'a NUL in the website address',
        {
          ...valid,
          cta: { label: 'Read more', kind: 'external', target: 'https://example.com/a\u0000b' },
        },
      ],
      ['a title of every zero-width character', { ...valid, title: ZERO_WIDTH.join('') }],
      [
        'a title of zero-width characters and spaces',
        { ...valid, title: ' \u200B \u00A0\uFEFF\u2060 ' },
      ],
      ...ZERO_WIDTH.map((zw): [string, Record<string, unknown>] => [
        `a title of U+${zw.codePointAt(0)?.toString(16).toUpperCase()} alone`,
        { ...valid, title: zw },
      ]),
      ['button text of zero-width characters', { ...valid, cta: enroll(' \u200C\u200D ') }],
    ];
    const rowsBefore = await announcementCount();
    for (const [name, payload] of refusedPosts) {
      const res = await post(AMBER, payload);
      assert.equal(res.statusCode, 400, `POST ${name}: ${res.body}`);
      assert.equal(errorCode(res), 'bad_request', name);
    }
    assert.equal(await announcementCount(), rowsBefore, 'no refused post wrote a row');

    // A message of spaces and zero-width characters is no message; its line breaks and tabs
    // are text, kept as written; a title with words beside a zero-width character is not blank.
    const blankMessage = await create({ ...valid, body: ' \u200B\n\uFEFF\t\u2060 ' });
    assert.equal('body' in blankMessage, false, 'stored as no message');
    const lines = 'Closed 24–25 Dec.\n\tPickups by 11:30.\r\nSee you Monday.';
    assert.equal((await create({ ...valid, body: lines })).body, lines);
    await create({ ...valid, title: '\u200BHoliday hours' });

    // The same rules on an edit.
    const row = await create({ ...valid, body: 'Closed 24–25 Dec.', cta: enroll('Enroll') });
    const refusedPatches: Array<[string, Record<string, unknown>]> = [
      ['a NUL in the title', { title: 'Holiday\u0000hours' }],
      ['a title of zero-width characters', { title: '\u200B\u2060' }],
      ['a NUL in the message', { body: 'Closed\u0000' }],
      ['button text of zero-width characters', { cta: enroll('\uFEFF') }],
    ];
    for (const [name, payload] of refusedPatches) {
      const res = await patch(AMBER, row.id, payload);
      assert.equal(res.statusCode, 400, `PATCH ${name}: ${res.body}`);
      assert.equal(errorCode(res), 'bad_request', name);
    }
    assert.deepStrictEqual(
      (await staffList()).find((r) => r.id === row.id),
      row,
      'no refused patch changed the row',
    );
    const cleared = await patch(AMBER, row.id, { body: '\u200B ' });
    assert.equal(cleared.statusCode, 200, cleared.body);
    assert.deepStrictEqual(cleared.json(), without(row, 'body'), 'a blank message clears it');
  },
);

// ---- Part 2 (item 66): the sign-up a staff write sets, and who posted ------------------------
//
// Design `designs/o-announce-signup.md` §2.7, §4 SU9, SU9b, SU16, SU17, §12 AM1. The family here
// is the fixture family (Waffles, `dog1Id`; Lola, `dog2Id`).

const WAFFLES = FIXTURE_IDS.dog1Id;
const LOLA = FIXTURE_IDS.dog2Id;

function familySignUp(id: string, dogIds: string[]): Promise<Answer> {
  return send(FAMILY, 'POST', `/announcements/${id}/signup`, { dog_ids: dogIds });
}

async function signedUp(id: string, dogIds: string[] = [WAFFLES]): Promise<void> {
  const res = await familySignUp(id, dogIds);
  assert.equal(res.statusCode, 200, res.body);
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Whether `answer` is still unanswered after `ms`. */
async function stillPendingAfter(ms: number, answer: Promise<unknown>): Promise<boolean> {
  const first = await Promise.race([
    answer.then(
      () => 'answered',
      () => 'answered',
    ),
    sleepMs(ms).then(() => 'pending'),
  ]);
  return first === 'pending';
}

/**
 * A hand-held transaction (SU16): it takes `lockAnnouncement` and inserts the family's sign-up,
 * then holds both until `release`. Started from a function of its own, so the pool guard reads
 * its opener as this test file.
 */
async function holdLockWithSignup(
  announcementId: string,
  dogId: string,
): Promise<{ release: () => Promise<void> }> {
  const { lockAnnouncement } = await import('../../src/db/locks.js');
  const { withTransaction } = await import('../../src/db/tx.js');
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  let locked!: () => void;
  const isLocked = new Promise<void>((resolve) => (locked = resolve));
  const held = withTransaction(async (tx) => {
    await lockAnnouncement(tx, announcementId);
    await tx.execute(
      sql`INSERT INTO announcement_signups (announcement_id, owner_id, dog_id)
          VALUES (${announcementId}::uuid, ${FIXTURE_IDS.ownerId}::uuid, ${dogId}::uuid)`,
    );
    locked();
    await gate;
  });
  await Promise.race([isLocked, held]);
  let released = false;
  return {
    release: async () => {
      if (released) return;
      released = true;
      open();
      await held;
    },
  };
}

test(
  'SU9 a sign-up is Class or Event only (400), both keys on POST; PATCH changes only the keys sent (a capacity edit keeps a closed sign-up closed); signup:null is 409 while anyone is signed up',
  SKIP_WHEN_NO_DB,
  async () => {
    // POST: Class and Event only, both keys, capacity 1..500 dogs or null.
    const rowsBefore = await announcementCount();
    const refusedPosts: Array<[string, Record<string, unknown>]> = [
      ['on Team', { category: 'team', signup: { state: 'open', capacity: 8 } }],
      ['on Urgent', { category: 'urgent', signup: { state: 'open', capacity: null } }],
      ['on an Offer', { category: 'promo', signup: { state: 'closed', capacity: 8 } }],
      ['without capacity', { category: 'class', signup: { state: 'open' } }],
      ['without state', { category: 'class', signup: { capacity: 8 } }],
      ['capacity 0', { category: 'class', signup: { state: 'open', capacity: 0 } }],
      ['capacity 501', { category: 'event', signup: { state: 'open', capacity: 501 } }],
      ['capacity 2.5', { category: 'event', signup: { state: 'open', capacity: 2.5 } }],
      ["state 'none'", { category: 'class', signup: { state: 'none', capacity: null } }],
      ['an unknown key', { category: 'class', signup: { state: 'open', capacity: 8, waitlist: true } }],
      ['signup null', { category: 'class', signup: null }],
    ];
    for (const [name, extra] of refusedPosts) {
      const res = await post(AMBER, { title: 'Agility Foundations', target_location: null, ...extra });
      assert.equal(res.statusCode, 400, `POST ${name}: ${res.body}`);
      assert.equal(errorCode(res), 'bad_request', name);
    }
    assert.equal(await announcementCount(), rowsBefore, 'no refused post wrote a row');

    const event = await create({
      category: 'event',
      title: 'Puppy social Saturday',
      signup: { state: 'open', capacity: 500 },
    });
    assert.deepStrictEqual(event.signup, {
      state: 'open',
      capacity: 500,
      dogs_signed_up: 0,
      families: 0,
    });
    // Since S2 (items 115-121, §5.1 R3) a Class post takes classes, never a new sign-up: the
    // sign-up rules below run on Event rows.
    const unlimited = await create({
      category: 'event',
      title: 'Agility Foundations',
      signup: { state: 'closed', capacity: null },
    });
    assert.deepStrictEqual(unlimited.signup, { state: 'closed', dogs_signed_up: 0, families: 0 });

    // PATCH on a row that is not Class or Event, or that has a deep link: 400, row unchanged.
    const team = await create({ category: 'team', title: 'Holiday hours' });
    const linkedId = randomUUID();
    await db.execute(
      sql`INSERT INTO announcements (id, category, title, deep_link_path)
          VALUES (${linkedId}::uuid, 'class', ${'Group Manners 1'}, ${'/classes/manners-1'})`,
    );
    const refusedPatches: Array<[string, string, Record<string, unknown>]> = [
      ['a sign-up on Team', team.id, { signup: { capacity: 8 } }],
      ['a closed sign-up on Team', team.id, { signup: { state: 'closed' } }],
      ['a sign-up on a deep-linked row', linkedId, { signup: { state: 'open' } }],
      ['an empty signup', event.id, { signup: {} }],
      ['capacity 0', event.id, { signup: { capacity: 0 } }],
      ['an unknown signup key', event.id, { signup: { state: 'open', waitlist: true } }],
      ['Event to Team while it takes sign-ups', event.id, { category: 'team' }],
      ['Event to Offer while closed', unlimited.id, { category: 'promo' }],
      ['Team with a sign-up', team.id, { category: 'team', signup: { state: 'open' } }],
    ];
    for (const [name, id, payload] of refusedPatches) {
      const before = (await staffList()).find((r) => r.id === id);
      const res = await patch(AMBER, id, payload);
      assert.equal(res.statusCode, 400, `PATCH ${name}: ${res.body}`);
      assert.equal(errorCode(res), 'bad_request', name);
      assert.deepStrictEqual((await staffList()).find((r) => r.id === id), before, `${name}: unchanged`);
    }

    // On a row with none, a sign-up is added: state open unless sent, capacity none unless sent.
    const added = await patch(AMBER, team.id, { category: 'event', signup: { capacity: 8 } });
    assert.equal(added.statusCode, 200, added.body);
    assert.deepStrictEqual((added.json() as StaffAnnouncementWire).signup, {
      state: 'open',
      capacity: 8,
      dogs_signed_up: 0,
      families: 0,
    });
    const classRow = await create({ category: 'event', title: 'Manners 2 in February' });
    const addedClosed = await patch(AMBER, classRow.id, { signup: { state: 'closed' } });
    assert.equal(addedClosed.statusCode, 200, addedClosed.body);
    assert.deepStrictEqual((addedClosed.json() as StaffAnnouncementWire).signup, {
      state: 'closed',
      dogs_signed_up: 0,
      families: 0,
    });

    // L2: a capacity edit on a closed sign-up leaves it closed; {capacity:null} lifts the limit.
    const recapped = await patch(AMBER, unlimited.id, { signup: { capacity: 5 } });
    assert.equal(recapped.statusCode, 200, recapped.body);
    assert.deepStrictEqual((recapped.json() as StaffAnnouncementWire).signup, {
      state: 'closed',
      capacity: 5,
      dogs_signed_up: 0,
      families: 0,
    });
    const lifted = await patch(AMBER, unlimited.id, { signup: { capacity: null } });
    assert.deepStrictEqual((lifted.json() as StaffAnnouncementWire).signup, {
      state: 'closed',
      dogs_signed_up: 0,
      families: 0,
    });
    const reopened = await patch(AMBER, unlimited.id, { signup: { state: 'open' } });
    assert.deepStrictEqual((reopened.json() as StaffAnnouncementWire).signup, {
      state: 'open',
      dogs_signed_up: 0,
      families: 0,
    });

    // With a live sign-up: removing it is 409 conflict (close it instead), a category change
    // away is 400, and a capacity below the count is allowed and removes nobody.
    await signedUp(event.id, [WAFFLES, LOLA]);
    const removeRefused = await patch(AMBER, event.id, { signup: null });
    assert.equal(removeRefused.statusCode, 409, removeRefused.body);
    assert.equal(errorCode(removeRefused), 'conflict');
    const awayRefused = await patch(AMBER, event.id, { category: 'team', signup: null });
    assert.equal(awayRefused.statusCode, 409, awayRefused.body);
    const below = await patch(AMBER, event.id, { signup: { capacity: 1 } });
    assert.equal(below.statusCode, 200, below.body);
    assert.deepStrictEqual((below.json() as StaffAnnouncementWire).signup, {
      state: 'open',
      capacity: 1,
      dogs_signed_up: 2,
      families: 1,
    });
    const { rows: live } = await db.execute<{ n: string }>(
      sql`SELECT count(*)::text AS n FROM announcement_signups
           WHERE announcement_id = ${event.id} AND expired_at IS NULL`,
    );
    assert.equal(live[0]?.n, '2', 'nobody removed');

    // Without one: signup:null removes it (200), the field is gone from both reads, and the
    // category may then change; signup:null on a row with none is no change.
    const withdrawn = await send(FAMILY, 'DELETE', `/announcements/${event.id}/signup`);
    assert.equal(withdrawn.statusCode, 200, withdrawn.body);
    const removed = await patch(AMBER, event.id, { signup: null, category: 'team' });
    assert.equal(removed.statusCode, 200, removed.body);
    const removedRow = removed.json() as StaffAnnouncementWire;
    assert.equal('signup' in removedRow, false);
    assert.equal(removedRow.category, 'team');
    assert.equal('signup' in ((await familyRead()).find((r) => r.id === event.id) ?? {}), false);
    const again = await patch(AMBER, event.id, { signup: null });
    assert.equal(again.statusCode, 200, again.body);
  },
);

test(
  'SU9b while anyone is signed up the campus only widens to both (409 conflict otherwise); re-sending the same campus is no change (AM1); with no one signed up any change is 200',
  SKIP_WHEN_NO_DB,
  async () => {
    const fay = await create({
      category: 'event',
      title: 'Agility Foundations — new class in January',
      target_location: 'fayetteville',
      signup: { state: 'open', capacity: 3 },
    });
    await signedUp(fay.id, [WAFFLES, LOLA]);

    const toBentonville = await patch(AMBER, fay.id, { target_location: 'bentonville' });
    assert.equal(toBentonville.statusCode, 409, toBentonville.body);
    assert.equal(errorCode(toBentonville), 'conflict');
    assert.equal(
      (await staffList()).find((r) => r.id === fay.id)?.target_location,
      'fayetteville',
      'unchanged',
    );
    const withTitle = await patch(AMBER, fay.id, {
      title: 'Agility Foundations (Jan 12)',
      target_location: 'bentonville',
    });
    assert.equal(withTitle.statusCode, 409, withTitle.body);
    assert.equal((await staffList()).find((r) => r.id === fay.id)?.title, fay.title, 'refused whole');

    // AM1: the value it holds, re-sent (an editor that sends the whole form), is no change.
    const same = await patch(AMBER, fay.id, {
      title: 'Agility Foundations (Jan 12)',
      target_location: 'fayetteville',
    });
    assert.equal(same.statusCode, 200, same.body);
    assert.equal((same.json() as StaffAnnouncementWire).title, 'Agility Foundations (Jan 12)');

    // A closed sign-up still holds its places.
    await patch(AMBER, fay.id, { signup: { state: 'closed' } });
    const closedMove = await patch(AMBER, fay.id, { target_location: 'bentonville' });
    assert.equal(closedMove.statusCode, 409, closedMove.body);

    // Widening to both campuses is allowed; from both, narrowing to one is refused.
    const widened = await patch(AMBER, fay.id, { target_location: null });
    assert.equal(widened.statusCode, 200, widened.body);
    assert.equal((widened.json() as StaffAnnouncementWire).target_location, null);
    const narrowed = await patch(AMBER, fay.id, { target_location: 'fayetteville' });
    assert.equal(narrowed.statusCode, 409, narrowed.body);
    assert.equal(errorCode(narrowed), 'conflict');

    // With no one signed up, any change.
    const out = await send(FAMILY, 'DELETE', `/announcements/${fay.id}/signup`);
    assert.equal(out.statusCode, 200, out.body);
    for (const target of ['bentonville', 'fayetteville', null, 'bentonville'] as const) {
      const res = await patch(AMBER, fay.id, { target_location: target });
      assert.equal(res.statusCode, 200, `to ${String(target)}: ${res.body}`);
    }
  },
);

test(
  "SU16 a staff PATCH locks the announcement before it counts: a sign-up committing while it waits is counted (signup:null and a re-target are 409)",
  SKIP_WHEN_NO_DB,
  async () => {
    for (const [name, payload] of [
      ['signup: null', { signup: null }],
      ['a re-target', { target_location: 'bentonville' }],
    ] as const) {
      const row = await create({
        category: 'event',
        title: `Agility Foundations (${name})`,
        target_location: 'fayetteville',
        signup: { state: 'open', capacity: 3 },
      });
      const held = await holdLockWithSignup(row.id, WAFFLES);
      const answers: Promise<Answer>[] = [];
      try {
        const amber = patch(AMBER, row.id, payload);
        answers.push(amber);
        assert.equal(await stillPendingAfter(1000, amber), true, `${name}: waits on the lock`);
        await held.release();
        const res = await amber;
        assert.equal(res.statusCode, 409, `${name}: ${res.body}`);
        assert.equal(errorCode(res), 'conflict', name);
      } finally {
        await held.release();
        await Promise.allSettled(answers);
      }
      const after = (await staffList()).find((r) => r.id === row.id);
      assert.deepStrictEqual(
        after?.signup,
        { state: 'open', capacity: 3, dogs_signed_up: 1, families: 1 },
        `${name}: the sign-up stands`,
      );
      assert.equal(after?.target_location, 'fayetteville', `${name}: the campus stands`);
    }
  },
);

test(
  'SU17 every staff POST stores who posted it and the staff row carries it; an edit by another keeps it; a row posted before it carries none',
  SKIP_WHEN_NO_DB,
  async () => {
    const byTrainer = await post(TRAINER, {
      category: 'event',
      title: 'Puppy social Saturday',
      target_location: 'bentonville',
    });
    assert.equal(byTrainer.statusCode, 201, byTrainer.body);
    const row = byTrainer.json() as StaffAnnouncementWire;
    assert.equal(row.created_by_staff_id, FIXTURE_IDS.staffDonavanId);
    const { rows } = await db.execute<{ created_by_staff_id: string | null }>(
      sql`SELECT created_by_staff_id::text FROM announcements WHERE id = ${row.id}`,
    );
    assert.equal(rows[0]?.created_by_staff_id, FIXTURE_IDS.staffDonavanId, 'stored');

    const edited = await patch(SHANTHI, row.id, { title: 'Puppy social Sunday' });
    assert.equal(edited.statusCode, 200, edited.body);
    assert.equal((edited.json() as StaffAnnouncementWire).created_by_staff_id, FIXTURE_IDS.staffDonavanId);
    assert.equal(
      (await staffList()).find((r) => r.id === row.id)?.created_by_staff_id,
      FIXTURE_IDS.staffDonavanId,
    );

    const fixtureRow = (await staffList()).find((r) => r.id === FIXTURE_IDS.announcement1Id);
    assert.ok(fixtureRow);
    assert.equal('created_by_staff_id' in fixtureRow, false, 'omitted when NULL');

    const family = (await familyRead()).find((r) => r.id === row.id);
    assert.ok(family);
    assert.equal('created_by_staff_id' in family, false, 'never on the family read');
  },
);
