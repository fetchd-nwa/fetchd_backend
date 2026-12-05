import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, test } from 'node:test';
import { sql } from 'drizzle-orm';
import type {
  AnnouncementWire,
  DeleteStaffAnnouncementResponse,
  StaffAnnouncementWire,
} from '../../src/contracts/wire.js';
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
import { buildApp } from '../../src/server.js';
import { FIXTURE_IDS } from './_fixture.js';
import { SKIP_WHEN_NO_DB, registerFixtureHooks } from './_harness.js';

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

async function create(payload: Record<string, unknown> = {}): Promise<StaffAnnouncementWire> {
  const res = await post(AMBER, {
    category: 'team',
    title: 'Holiday hours',
    target_location: null,
    ...payload,
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json() as StaffAnnouncementWire;
}

function errorCode(res: Answer): string | undefined {
  return (res.json() as { error?: { code?: string } }).error?.code;
}

async function generation(): Promise<number> {
  return Number((await redis.get(GENERATION_KEY)) ?? '0');
}

/** The database's clock, which stamps `published_at` (the host's may drift from it). */
async function dbClock(): Promise<number> {
  const { rows } = await db.execute<{ ms: number }>(
    sql`SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS ms`,
  );
  return Number((rows[0] as { ms: number }).ms);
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

/** What the family's read carries of a staff row: the staff-only keys dropped. */
function familyShape(row: StaffAnnouncementWire): Record<string, unknown> {
  return without(row, 'target_location', 'is_pinned', 'created_at', 'removed_at');
}

// ---- SA1 ----------------------------------------------------------------------------------

test(
  'SA1 every staff role posts (201); staff read the row with target_location and is_pinned; a Fayetteville family reads every one, campus labelled',
  SKIP_WHEN_NO_DB,
  async () => {
    const from = await dbClock();
    const holiday = await post(SHANTHI, {
      category: 'team',
      title: 'Holiday hours',
      body: 'Closed 24–25 Dec.',
      target_location: null,
      is_pinned: true,
    });
    const social = await post(AMBER, {
      category: 'event',
      title: 'Puppy social Saturday',
      target_location: 'fayetteville',
    });
    const closure = await post(TRAINER, {
      category: 'urgent',
      title: 'Bentonville closed Fri 11 Dec (ice)',
      target_location: 'bentonville',
    });
    const to = await dbClock();

    for (const res of [holiday, social, closure]) assert.equal(res.statusCode, 201, res.body);
    const rows = [holiday, social, closure].map((r) => r.json() as StaffAnnouncementWire);
    const [h, s, c] = rows as [StaffAnnouncementWire, StaffAnnouncementWire, StaffAnnouncementWire];

    for (const row of rows) {
      assert.equal(row.published_at, row.created_at, 'a post publishes when it is created');
      const at = Date.parse(row.published_at);
      assert.ok(at >= from - 1000 && at <= to + 1000, `published_at ${row.published_at} is now`);
    }
    const times = { published_at: h.published_at, created_at: h.created_at };
    assert.deepStrictEqual(h, {
      id: h.id,
      category: 'team',
      title: 'Holiday hours',
      body: 'Closed 24–25 Dec.',
      ...times,
      target_location: null,
      is_pinned: true,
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
    });
    assert.equal(c.location, 'bentonville');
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
