import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { AnnouncementWire, StaffAnnouncementWire } from '../../src/contracts/wire.js';
import { pool } from '../../src/db/pool.js';
import { invalidatePattern } from '../../src/lib/cache.js';
import { registerAnnouncementsRoute } from '../../src/routes/announcements.js';
import {
  AT,
  assertNoOtherPhones,
  cleanAnnouncementPush,
  clearFixtureOwnerQueue,
  deleteAnnouncement,
  idsOf,
  makeFamilies,
  ownersWith,
  patchAnnouncement,
  postAnnouncement,
  request,
  rowsOf,
  staffApp,
  type Answer,
} from './_announcementPush.js';
import {
  FIXTURE_OWNER_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  makeContractApp,
  registerFixtureHooks,
} from './_harness.js';

/**
 * O-ANNOUNCE-FIXES S7, a place of the staff's own on a post (her item 127, *"also locations should be custom as
 * well"*, reading (A); design `designs/o-announce-fixes.md` §6A, Revision 3.10b; §13 P-S7-1; wire 9.3.0-pre.92).
 * `place`, on POST and PATCH and on any kind, is one line under the title's line rules: trimmed; blank once trimmed
 * (spaces and zero-width characters only) is no place (`null`); then at most 60 characters and no control
 * character, else 400 `bad_request` naming `place`, nothing written. PATCH `place: null` clears it. The family read
 * carries it when set and omits it when not; the staff row carries it raw (`null` = none). It is words only: no
 * audience, no notification words, no re-plan and no one-action count. The audit trigger keeps it like any column.
 * A PATCH that does not name it keeps it, a new kind included, and so does a removal (Revision 3.10c, item 7): the
 * portal's *Used before* offers a deleted post's place from `GET /staff/announcements?state=removed`.
 *
 * The route runs on a contract app whose clock this file holds (`staffApp`, Tue 12 Jan 2027 14:00 CST, outside the
 * quiet hours, so a post's rows wait at once). No Expo request is made: a post only queues rows.
 */

registerFixtureHooks();

const T0 = AT.tue1400;

const PARK = 'Lake Fayetteville Park';
/** Example J's place as typed, with the spaces a paste leaves. */
const PARK_AS_TYPED = '  Lake Fayetteville Park ';
const SIXTY = 'P'.repeat(60);
const SIXTY_ONE = 'P'.repeat(61);
/** Spaces and the zero-width characters `trim()` leaves (U+200B-U+200D, U+2060) and one it takes (U+FEFF). */
const BLANK_PLACE = ' \u200B\u200C\u200D\u2060\uFEFF ';

const GENERAL = { category: 'team', title: 'Pack walk Saturday 9 AM', target_location: 'fayetteville' } as const;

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

/** The family's read (`GET /announcements`, the fixture owner), past the cache. */
async function familyRow(id: string): Promise<AnnouncementWire | undefined> {
  await invalidatePattern('ann:*');
  const { app, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
  registerAnnouncementsRoute(app, { authenticate });
  const res = await app.inject({ method: 'GET', url: '/announcements' });
  assert.equal(res.statusCode, 200, res.body);
  return res.json<AnnouncementWire[]>().find((row) => row.id === id);
}

/** The staff list's row (`GET /staff/announcements`; the removed list with `?state=removed`). */
async function staffRow(
  app: ReturnType<typeof staffApp>,
  id: string,
  query: '' | '?state=removed' = '',
): Promise<StaffAnnouncementWire | undefined> {
  const res = await app.inject({ method: 'GET', url: `/staff/announcements${query}` });
  assert.equal(res.statusCode, 200, res.body);
  return res.json<StaffAnnouncementWire[]>().find((row) => row.id === id);
}

/** The column as stored. */
async function storedPlace(id: string): Promise<string | null | undefined> {
  const { rows } = await pool.query<{ place: string | null }>(`SELECT place FROM announcements WHERE id = $1`, [id]);
  return rows[0]?.place;
}

async function count(): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM announcements`);
  return rows[0]?.n ?? -1;
}

// ---- P-S7-1 -------------------------------------------------------------------------------

test(
  "P-S7-1 (a) POST with place '  Lake Fayetteville Park ' stores 'Lake Fayetteville Park': the column, the 201's staff row, the staff list and the family read carry it",
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: T0 });
    const post = await postAnnouncement(app, { ...GENERAL, place: PARK_AS_TYPED });
    assert.equal(post.place, PARK, "the 201's staff row");
    assert.equal(await storedPlace(post.id), PARK, 'the column, trimmed');
    assert.equal((await staffRow(app, post.id))?.place, PARK, 'the staff list');
    assert.equal((await familyRow(post.id))?.place, PARK, 'the family read');
  },
);

test(
  'P-S7-1 (b) a place of 61 characters is 400 bad_request naming place, nothing written; 60 once trimmed is accepted',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: T0 });
    const before = await count();
    refused(
      await request(app, 'POST', '/staff/announcements', { ...GENERAL, place: SIXTY_ONE }),
      'invalid body: place: String must contain at most 60 character(s)',
    );
    assert.equal(await count(), before, 'nothing written');

    const post = await postAnnouncement(app, { ...GENERAL, place: `  ${SIXTY} ` });
    assert.equal(post.place, SIXTY, '60 characters after cleaning');

    // PATCH takes POST's rules: 61 refused, the row as it stood.
    refused(
      await request(app, 'PATCH', `/staff/announcements/${post.id}`, { place: SIXTY_ONE }),
      'invalid body: place: String must contain at most 60 character(s)',
    );
    assert.equal(await storedPlace(post.id), SIXTY, 'the row unchanged');
  },
);

test(
  "P-S7-1 (c) place '' (and one of spaces and zero-width characters only) is stored as no place: the column NULL, the staff row null, the family read omits it",
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: T0 });
    // The last: 61 zero-width characters are no place, not a 400 (blank is decided before the length).
    for (const place of ['', BLANK_PLACE, '\u200B'.repeat(61)]) {
      const post = await postAnnouncement(app, { ...GENERAL, place });
      assert.equal(post.place, null, `the staff row names it, null = none (${JSON.stringify(place)})`);
      assert.equal(await storedPlace(post.id), null, 'the column');
      const family = await familyRow(post.id);
      assert.ok(family);
      assert.equal('place' in family, false, 'the family read omits it when none');
    }
    const plain = await postAnnouncement(app, { ...GENERAL });
    assert.equal(plain.place, null, 'a post sending no place: null on the staff row');
  },
);

test(
  'P-S7-1 (d) PATCH place: null clears it and re-plans nothing; the audit row keeps the place it replaced; a blank place clears too, and a place sets one',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: T0 });
    await makeFamilies(1, { home: 'fayetteville' });
    const post = await postAnnouncement(app, { ...GENERAL, place: PARK });
    const waiting = await rowsOf(post.id);
    assert.equal(waiting.length, 1, 'one row waits');

    const cleared = await patchAnnouncement(app, post.id, { place: null });
    assert.equal(cleared.place, null);
    assert.equal('push' in cleared, false, 'a place re-plans no notification');
    assert.deepEqual(await rowsOf(post.id), waiting, 'the waiting row as it was');
    assert.equal(await storedPlace(post.id), null);
    const family = await familyRow(post.id);
    assert.ok(family);
    assert.equal('place' in family, false);
    const { rows: audit } = await pool.query<{ place: string | null; has: boolean }>(
      `SELECT before->>'place' AS place, before ? 'place' AS has FROM audit_log
        WHERE table_name = 'announcements' AND row_pk = $1 AND op = 'UPDATE' ORDER BY id DESC LIMIT 1`,
      [post.id],
    );
    assert.deepEqual(audit, [{ place: PARK, has: true }], 'the audit trigger keeps the row it replaced, place included');

    const set = await patchAnnouncement(app, post.id, { place: '  Bentonville Dog Park ' });
    assert.equal(set.place, 'Bentonville Dog Park');
    assert.equal('push' in set, false);
    const blank = await patchAnnouncement(app, post.id, { place: BLANK_PLACE });
    assert.equal(blank.place, null, 'blank after cleaning clears it');
    assert.equal(await storedPlace(post.id), null);
  },
);

test(
  "P-S7-1 (e) a Bentonville-only post with a place queues Bentonville's audience only: the same families, the same count and the same words as the same post with none",
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: T0 });
    const bentonville = await makeFamilies(2, { home: 'bentonville' });
    await makeFamilies(1, { home: 'fayetteville' });
    const BENTONVILLE_ONLY = { ...GENERAL, target_location: 'bentonville' } as const;

    const withPlace = await postAnnouncement(app, { ...BENTONVILLE_ONLY, place: PARK });
    const without = await postAnnouncement(app, BENTONVILLE_ONLY);

    assert.deepEqual(await ownersWith(withPlace.id), idsOf(...bentonville), "Bentonville's families only");
    assert.deepEqual(await ownersWith(without.id), await ownersWith(withPlace.id), 'the same families as with none');
    assert.deepEqual(withPlace.push, without.push, 'the same count');
    assert.equal(withPlace.push?.families, 2);
    const words = async (id: string) => (await rowsOf(id)).map((row) => [row.ownerId, row.title, row.body]);
    assert.deepEqual(await words(withPlace.id), await words(without.id), 'the same notification words');
  },
);

test(
  "P-S7-1 (f) the title's line rules in the portal fake's order (not a string, POST's null, a control character: each 400 naming place); a place is no action and fits every kind",
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: T0 });
    const before = await count();
    refused(
      await request(app, 'POST', '/staff/announcements', { ...GENERAL, place: 42 }),
      'invalid body: place: Expected string, received number',
    );
    refused(
      await request(app, 'POST', '/staff/announcements', { ...GENERAL, place: null }),
      'invalid body: place: Expected string, received null',
    );
    refused(
      await request(app, 'POST', '/staff/announcements', { ...GENERAL, place: 'Lake\u0007Park' }),
      'invalid body: place: must not hold a control character',
    );
    // Over 60 AND a control character: both named, the length first (the fake names the length alone).
    refused(
      await request(app, 'POST', '/staff/announcements', { ...GENERAL, place: `${SIXTY}\u0007` }),
      'invalid body: place: String must contain at most 60 character(s); place: must not hold a control character',
    );
    assert.equal(await count(), before, 'nothing written');

    // A place beside a button: one action, not two.
    const withButton = await postAnnouncement(app, {
      ...GENERAL,
      cta: { label: 'Read more', kind: 'external', target: 'https://example.com/walk' },
      place: PARK,
    });
    assert.equal(withButton.place, PARK);
    for (const category of ['urgent', 'team', 'class', 'event', 'promo'] as const) {
      const post = await postAnnouncement(app, { category, title: `A ${category} post`, target_location: null, place: PARK });
      assert.equal(post.place, PARK, category);
    }
  },
);

test(
  'P-S7-1 (g) a PATCH that does not name place leaves it: a new title, a new message, then a new kind, and the place stands in the column, the staff row and the family read; then a removal leaves it, in the column and in the removed list',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: T0 });
    const post = await postAnnouncement(app, { ...GENERAL, place: PARK });
    for (const body of [
      { title: 'Pack walk moved to 10 AM' },
      { body: 'Meet by the big oak.' },
      { category: 'promo' },
    ]) {
      const patched = await patchAnnouncement(app, post.id, body);
      const what = `after ${Object.keys(body).join()}`;
      assert.equal(patched.place, PARK, `the staff row, ${what}`);
      assert.equal(await storedPlace(post.id), PARK, `the column, ${what}`);
      assert.equal((await familyRow(post.id))?.place, PARK, `the family read, ${what}`);
    }

    await deleteAnnouncement(app, post.id);
    assert.equal(await storedPlace(post.id), PARK, 'the column, after the removal');
    assert.equal((await staffRow(app, post.id, '?state=removed'))?.place, PARK, 'the removed list, after the removal');
  },
);
