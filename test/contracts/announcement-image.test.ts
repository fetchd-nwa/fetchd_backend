import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, test } from 'node:test';
import type { LightMyRequestResponse } from 'fastify';
import { sql } from 'drizzle-orm';
import sharp from 'sharp';
import type { Principal } from '../../src/auth/principal.js';
import type {
  AnnouncementWire,
  MediaWire,
  StaffAnnouncementWire,
} from '../../src/contracts/wire.js';
import { pool } from '../../src/db/pool.js';
import { invalidatePattern } from '../../src/lib/cache.js';
import { registerAnnouncementsRoute } from '../../src/routes/announcements.js';
import { registerDogsRoute } from '../../src/routes/dogs.js';
import { registerMediaRoute } from '../../src/routes/media.js';
import { registerMeRoute } from '../../src/routes/me.js';
import { runMediaDerivativesOnce } from '../../src/workers/mediaDerivatives.js';
import { db } from '../_poolBoundDb.js';
import {
  AT,
  cleanAnnouncementPush,
  patchAnnouncement,
  postAnnouncement,
  request,
  staffApp as announcementsApp,
  type Clock,
} from './_announcementPush.js';
import { FIXTURE_IDS } from './_fixture.js';
import {
  FIXTURE_OWNER_PRINCIPAL,
  FIXTURE_STAFF_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  makeContractApp,
  plantFamily,
  registerFixtureHooks,
  removeFamilies,
} from './_harness.js';
import {
  overlapping,
  ownerApp,
  ownerSend,
  plantOwnerMedia,
  staffApp as threadsStaffApp,
  staffReply,
  startThread,
} from './_messaging.js';
import { makeR2Stub, type R2Stub } from './_r2Stub.js';
import { withTestBus } from './_realtime.js';

/**
 * O-ANNOUNCE-FIXES S3, the announcement photo (her item 126, *"for all kinds, there should be options for a cover
 * photo"*; design `designs/o-announce-fixes.md` §6, Revision 3.10a; §13 P-S3-1, -2, -4, -6, -7 (2) and the design
 * re-read's L4). A photo is a `media_assets` row of purpose `'announcement-image'` with no owner, uploaded only by
 * staff through `POST /media/upload` (the proxy's fourth arm), shown by an announcement's `image_media_id`.
 *
 *   - P-S3-1: a family reads it through `GET /media/:id` only while a live announcement shows it; the arm keys on
 *     the purpose, never on "no owner", so a class file stays 404 to her.
 *   - P-S3-2: the arm is staff only and takes an image only (the first lander's content-type sentence).
 *   - P-S3-4: the database's floor: the shared owner CHECK lists both no-owner purposes, ours has its own CHECK.
 *   - P-S3-6: every kind takes a photo, Urgent too; a kind change keeps it; anything but a live announcement
 *     photo is 400 `invalid body: image_id: not an announcement photo`, nothing written.
 *   - P-S3-7 (2): every "is it mine?" road on such a photo takes its own miss (the first lander's `ownsMedia`), and
 *     the derivatives worker sizes it.
 *   - L4 (the re-read, carried by the build brief): a replace locks two photos lower id first, so two saves
 *     swapping the same two photos across two posts never deadlock.
 *
 * The clock: every announcement write reads the route's injected clock (`staffApp(clock)`, Tue 12 Jan 2027
 * 14:00 CST, by day, so no notification is held); no arm here asks whether a time has passed. `S3_SHIFT_YEARS`
 * (default 0) moves that clock on by whole years (`AT`, `_announcementPush.ts`; brief item 6). Every R2 call goes
 * to the routes' injected stub.
 */

registerFixtureHooks();

const NOT_A_PHOTO = 'invalid body: image_id: not an announcement photo';

/** Every media row this file made outside the announcement purpose (removed after each test). */
const madeMedia: string[] = [];

afterEach(async () => {
  await cleanAnnouncementPush();
  const ids = madeMedia.splice(0);
  await db.execute(
    sql`DELETE FROM media_assets WHERE purpose::text = 'announcement-image' OR id = ANY(${sql.param(ids)}::uuid[])`,
  );
  await db.execute(sql`DELETE FROM media_assets WHERE object_key LIKE 's3-check/%'`);
  await removeFamilies();
});

// ---- apps and requests --------------------------------------------------------------------

function mediaApp(principal: Principal, r2: R2Stub) {
  const { app, authenticate } = makeContractApp(principal);
  withTestBus(app);
  registerMediaRoute(app, { authenticate, r2 });
  return app;
}

/** A real PNG, so the derivatives worker can size it. */
async function pngBytes(): Promise<Buffer> {
  return sharp({
    create: { width: 640, height: 480, channels: 3, background: { r: 30, g: 120, b: 200 } },
  })
    .png()
    .toBuffer();
}

/** `POST /media/upload?purpose=announcement-image` as `principal` (staff unless said), under a fresh key unless one is named. */
async function upload(
  r2: R2Stub,
  args: { contentType?: string; bytes?: Buffer; principal?: Principal; query?: string; key?: string } = {},
): Promise<LightMyRequestResponse> {
  return mediaApp(args.principal ?? FIXTURE_STAFF_PRINCIPAL, r2).inject({
    method: 'POST',
    url: `/media/upload?purpose=announcement-image${args.query ?? ''}`,
    headers: {
      'idempotency-key': args.key ?? `s3-${randomUUID()}`,
      'content-type': args.contentType ?? 'image/png',
    },
    payload: args.bytes ?? (await pngBytes()),
  });
}

/** A photo uploaded through the staff arm; answers its id. */
async function uploadPhoto(r2: R2Stub = makeR2Stub()): Promise<string> {
  const res = await upload(r2);
  assert.equal(res.statusCode, 201, res.body);
  return res.json<MediaWire>().id;
}

/** `GET /media/:id` as the fixture family (or `principal`): the status and, on 200, the wire. */
async function readMedia(
  id: string,
  principal: Principal = FIXTURE_OWNER_PRINCIPAL,
): Promise<{ status: number; wire?: MediaWire }> {
  const res = await mediaApp(principal, makeR2Stub()).inject({ method: 'GET', url: `/media/${id}` });
  return res.statusCode === 200
    ? { status: 200, wire: res.json<MediaWire>() }
    : { status: res.statusCode };
}

/** The family's `GET /announcements`, read fresh (the cache emptied first). */
async function familyRead(): Promise<AnnouncementWire[]> {
  await invalidatePattern('ann:*');
  const { app, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
  registerAnnouncementsRoute(app, { authenticate });
  const res = await app.inject({ method: 'GET', url: '/announcements' });
  assert.equal(res.statusCode, 200, res.body);
  return res.json<AnnouncementWire[]>();
}

/** The staff list (never cached). */
async function staffRows(app: ReturnType<typeof announcementsApp>): Promise<StaffAnnouncementWire[]> {
  const res = await app.inject({ method: 'GET', url: '/staff/announcements' });
  assert.equal(res.statusCode, 200, res.body);
  return res.json<StaffAnnouncementWire[]>();
}

function errorOf(res: { json: () => unknown }): { code: string; message: string } {
  const body = res.json() as { error: { code: string; message: string } };
  return { code: body.error.code, message: body.error.message };
}

async function mediaRow(id: string): Promise<Record<string, unknown> | undefined> {
  const { rows } = await pool.query<Record<string, unknown>>(
    `SELECT owner_id, dog_id, report_id, class_meeting_id, kind::text, purpose::text, created_by::text,
            object_key, expired_at FROM media_assets WHERE id = $1`,
    [id],
  );
  return rows[0];
}

/** One announcement row as the database holds it, every column (a refusal leaves it byte-equal). */
async function announcementRow(id: string): Promise<unknown> {
  const { rows } = await pool.query<{ row: unknown }>(
    `SELECT to_jsonb(a) AS row FROM announcements a WHERE id = $1`,
    [id],
  );
  return rows[0]?.row;
}

async function announcementCount(): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM announcements`);
  return rows[0]?.n ?? -1;
}

/** The fixture's Puppy run, its first week. */
async function firstPuppyWeek(): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM class_meetings WHERE cohort_id = $1 ORDER BY starts_at LIMIT 1`,
    [FIXTURE_IDS.cohortPuppyId],
  );
  const id = rows[0]?.id;
  assert.ok(id !== undefined, 'the fixture Puppy run has its weeks');
  return id;
}

/** A class file, through the class-week arm. */
async function uploadClassFile(r2: R2Stub, week: string): Promise<string> {
  const res = await mediaApp(FIXTURE_STAFF_PRINCIPAL, r2).inject({
    method: 'POST',
    url: `/media/upload?purpose=class-week&class_meeting_id=${week}`,
    headers: { 'idempotency-key': `s3-${randomUUID()}`, 'content-type': 'image/png' },
    payload: await pngBytes(),
  });
  assert.equal(res.statusCode, 201, res.body);
  const id = res.json<MediaWire>().id;
  madeMedia.push(id);
  return id;
}

/** A live dog photo of the fixture family's first dog (an owner upload). */
async function plantDogPhoto(): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO media_assets (id, owner_id, dog_id, kind, purpose, object_key, content_type, bytes, created_by)
     VALUES ($1, $2, $3, 'image', 'dog-profile', $4, 'image/jpeg', 1024, 'owner')`,
    [id, FIXTURE_IDS.ownerId, FIXTURE_IDS.dog1Id, `dog-profile/owner-${FIXTURE_IDS.ownerId}/${id}.jpg`],
  );
  madeMedia.push(id);
  return id;
}

function newClock(): Clock {
  return { at: AT.tue1400 };
}

const GENERAL = { category: 'team', title: 'Pool party Saturday', target_location: null } as const;

// ---- P-S3-1: the family's read ------------------------------------------------------------

test(
  'P-S3-1 a family reads an announcement photo while a live announcement shows it (200), staff always; one uploaded and never posted is 404; another family’s file stays 404',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = announcementsApp(newClock());
    const shown = await uploadPhoto();
    const orphan = await uploadPhoto();
    await postAnnouncement(app, { ...GENERAL, image_id: shown });

    const read = await readMedia(shown);
    assert.equal(read.status, 200);
    assert.equal(read.wire?.id, shown);
    assert.equal(read.wire?.purpose, 'announcement-image');
    assert.equal(read.wire?.kind, 'image');
    assert.equal((await readMedia(shown, FIXTURE_STAFF_PRINCIPAL)).status, 200, 'staff read it');

    assert.equal((await readMedia(orphan)).status, 404, 'uploaded, never posted: nobody shows it');
    assert.equal((await readMedia(orphan, FIXTURE_STAFF_PRINCIPAL)).status, 200, 'staff read it');

    const okafors = await plantFamily('The Okafors');
    const theirs = await plantOwnerMedia(okafors.ownerId);
    assert.equal((await readMedia(theirs)).status, 404, 'another family’s file stays 404');
  },
);

test(
  'P-S3-1 remove: a photo removed from its last live announcement is expired (404); while a second live announcement shows it, Remove leaves it live and readable',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = announcementsApp(newClock());
    const shared = await uploadPhoto();
    const first = await postAnnouncement(app, { ...GENERAL, image_id: shared });
    const second = await postAnnouncement(app, { ...GENERAL, title: 'Pool party: the sequel', image_id: shared });

    const removedOnce = await patchAnnouncement(app, first.id, { image_id: null });
    assert.equal(removedOnce.image_id, undefined, 'the saved row shows no photo');
    assert.equal((await mediaRow(shared))?.['expired_at'], null, 'the second post still shows it: not expired');
    assert.equal((await readMedia(shared)).status, 200, 'still readable while the second shows it');

    const removedTwice = await patchAnnouncement(app, second.id, { image_id: null });
    assert.equal(removedTwice.image_id, undefined);
    assert.notEqual((await mediaRow(shared))?.['expired_at'], null, 'no live post shows it: expired');
    assert.equal((await readMedia(shared)).status, 404, 'a removed photo is 404');
    assert.equal((await readMedia(shared, FIXTURE_STAFF_PRINCIPAL)).status, 404, 'expired: gone for staff too');
  },
);

test(
  'P-S3-1 replace: the old photo is expired unless another live post shows it; the new one reads 200',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = announcementsApp(newClock());
    const old = await uploadPhoto();
    const next = await uploadPhoto();
    const post = await postAnnouncement(app, { ...GENERAL, image_id: old });
    const replaced = await patchAnnouncement(app, post.id, { image_id: next });
    assert.equal(replaced.image_id, next);
    assert.notEqual((await mediaRow(old))?.['expired_at'], null, 'the replaced photo is expired');
    assert.equal((await readMedia(old)).status, 404);
    assert.equal((await readMedia(next)).status, 200);
  },
);

test(
  'P-S3-1 the photo of a removed announcement is 404 to a family, and the removal expires nothing',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = announcementsApp(newClock());
    const photo = await uploadPhoto();
    const post = await postAnnouncement(app, { ...GENERAL, image_id: photo });
    const removed = await request(app, 'DELETE', `/staff/announcements/${post.id}`);
    assert.equal(removed.statusCode, 200, removed.body);
    assert.equal((await readMedia(photo)).status, 404, 'no live announcement shows it');
    assert.equal((await mediaRow(photo))?.['expired_at'], null, 'deleting an announcement expires nothing');
    assert.equal((await readMedia(photo, FIXTURE_STAFF_PRINCIPAL)).status, 200);
  },
);

test(
  'P-S3-1 a photo staff expired (DELETE /media/:id) is 404 to a family though a live post points at it, and both reads drop its image_id',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = announcementsApp(newClock());
    const photo = await uploadPhoto();
    const post = await postAnnouncement(app, { ...GENERAL, image_id: photo });
    assert.equal(post.image_id, photo);
    const del = await mediaApp(FIXTURE_STAFF_PRINCIPAL, makeR2Stub()).inject({
      method: 'DELETE',
      url: `/media/${photo}`,
      headers: { 'idempotency-key': `s3-${randomUUID()}` },
    });
    assert.equal(del.statusCode, 204, del.body);
    assert.equal((await readMedia(photo)).status, 404, 'an expired photo is 404');
    const staffRow = (await staffRows(app)).find((row) => row.id === post.id);
    assert.ok(staffRow);
    assert.equal(staffRow.image_id, undefined, 'the staff row omits an expired photo');
    const familyRow = (await familyRead()).find((row) => row.id === post.id);
    assert.ok(familyRow);
    assert.equal(familyRow.image_id, undefined, 'the family row omits an expired photo');
  },
);

test(
  'P-S3-1 the arm keys on the purpose: a class file stays 404 to a family even when a live announcement row points at it',
  SKIP_WHEN_NO_DB,
  async () => {
    const r2 = makeR2Stub();
    const app = announcementsApp(newClock());
    const classFile = await uploadClassFile(r2, await firstPuppyWeek());
    assert.equal((await readMedia(classFile)).status, 404, 'a class file is nobody’s');
    // A row no route can write (the write refuses a class file, P-S3-6): planted, so a key on "no owner" shows.
    const post = await postAnnouncement(app, GENERAL);
    await pool.query(`UPDATE announcements SET image_media_id = $1 WHERE id = $2`, [classFile, post.id]);
    assert.equal((await readMedia(classFile)).status, 404, 'still 404: the arm is for announcement photos only');
    assert.equal((await readMedia(classFile, FIXTURE_STAFF_PRINCIPAL)).status, 200);
  },
);

// ---- P-S3-2: the fourth upload arm --------------------------------------------------------

test(
  'P-S3-2 POST /media/upload?purpose=announcement-image: a family is 403 before any R2 call; a video is 400 with the image sentence; the row has no owner, created_by staff, kind image, no week, and a key under announcement-image/staff-',
  SKIP_WHEN_NO_DB,
  async () => {
    const r2 = makeR2Stub();
    const family = await upload(r2, { principal: FIXTURE_OWNER_PRINCIPAL });
    assert.equal(family.statusCode, 403, family.body);
    assert.equal(errorOf(family).code, 'forbidden');
    assert.deepEqual(r2.calls, [], 'nothing stored for a family');

    const video = await upload(r2, { contentType: 'video/mp4', bytes: Buffer.alloc(4096) });
    assert.equal(video.statusCode, 400, video.body);
    assert.deepEqual(errorOf(video), {
      code: 'bad_request',
      message:
        "purpose 'announcement-image' requires an image content_type (jpeg/png/webp/heic/heif), got 'video/mp4'",
    });
    assert.deepEqual(r2.calls, [], 'nothing stored for a video');

    const strict = await upload(r2, { query: `&class_meeting_id=${await firstPuppyWeek()}` });
    assert.equal(strict.statusCode, 400, 'the arm takes the purpose alone');
    assert.equal(errorOf(strict).code, 'bad_request');

    const made = await upload(r2);
    assert.equal(made.statusCode, 201, made.body);
    const wire = made.json<MediaWire>();
    assert.equal(wire.purpose, 'announcement-image');
    assert.equal(wire.kind, 'image');
    const row = await mediaRow(wire.id);
    assert.ok(row);
    const staffId = FIXTURE_STAFF_PRINCIPAL.kind === 'staff' ? FIXTURE_STAFF_PRINCIPAL.staffId : '';
    assert.ok(
      String(row['object_key']).startsWith(`announcement-image/staff-${staffId}/`),
      String(row['object_key']),
    );
    assert.deepEqual(
      { ...row, object_key: undefined },
      {
        owner_id: null,
        dog_id: null,
        report_id: null,
        class_meeting_id: null,
        kind: 'image',
        purpose: 'announcement-image',
        created_by: 'staff',
        object_key: undefined,
        expired_at: null,
      },
    );
    const { rows: jobs } = await pool.query<{ status: string }>(
      `SELECT status::text FROM media_derivative_jobs WHERE media_asset_id = $1`,
      [wire.id],
    );
    assert.deepEqual(jobs, [{ status: 'pending' }], 'its derivatives job is queued with it');
  },
);

/** The `idempotency_keys` rows a key holds (`nul-guard-roads.test.ts`'s count for a refused key). */
async function idempotencyRows(key: string): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM idempotency_keys WHERE key = $1`,
    [key],
  );
  return rows[0]?.n ?? -1;
}

async function photoRowCount(): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM media_assets WHERE purpose::text = 'announcement-image'`,
  );
  return rows[0]?.n ?? -1;
}

test(
  'P-S3-2 guard (Try again’s premise, revision 3.10b item 3.4): a video refused 400 under key K leaves no idempotency_keys row for K, and an image under the same K then answers 201; an image sent twice under K2 (a lost 201) answers the same row both times, and one row is stored',
  SKIP_WHEN_NO_DB,
  async () => {
    const r2 = makeR2Stub();
    const k = `s3-try-again-${randomUUID()}`;
    const video = await upload(r2, { contentType: 'video/mp4', bytes: Buffer.alloc(4096), key: k });
    assert.equal(video.statusCode, 400, video.body);
    assert.equal(errorOf(video).code, 'bad_request');
    // Both facts in one compare, so a red shows what the same-K image answers.
    const refusedKeyRows = await idempotencyRows(k);
    const image = await upload(r2, { key: k });
    assert.deepEqual(
      {
        refusedKeyRows,
        image: image.statusCode === 201 ? 201 : `${image.statusCode} ${errorOf(image).code}`,
      },
      { refusedKeyRows: 0, image: 201 },
      'a refused upload leaves its key free, so Try again under it runs',
    );
    assert.equal(image.json<MediaWire>().purpose, 'announcement-image');

    // L6 (the 3.10b design read): the stored 201 replays, so Try again after a lost answer gets the
    // same photo back and stores no second row.
    const k2 = `s3-try-again-${randomUUID()}`;
    const bytes = await pngBytes();
    const rowsBefore = await photoRowCount();
    const first = await upload(r2, { key: k2, bytes });
    const again = await upload(r2, { key: k2, bytes });
    assert.equal(first.statusCode, 201, first.body);
    assert.equal(again.statusCode, 201, again.body);
    assert.equal(again.json<MediaWire>().id, first.json<MediaWire>().id, 'the same row id');
    assert.equal((await photoRowCount()) - rowsBefore, 1, 'one photo row stored for both');
  },
);

// ---- P-S3-4: the database's floor ---------------------------------------------------------

/** A direct INSERT: `ok`, or the SQLSTATE and the constraint that refused it. */
async function insertMedia(values: {
  ownerId: string | null;
  purpose: string;
  kind?: string;
  createdBy?: string;
  dogId?: string | null;
  classMeetingId?: string | null;
}): Promise<'ok' | { code: string; constraint: string }> {
  try {
    await pool.query(
      `INSERT INTO media_assets (owner_id, dog_id, class_meeting_id, kind, purpose, object_key, content_type, bytes, created_by)
       VALUES ($1, $2, $3, $4::media_kind, $5::media_purpose, $6, 'image/png', 1, $7::sender_kind)`,
      [
        values.ownerId,
        values.dogId ?? null,
        values.classMeetingId ?? null,
        values.kind ?? 'image',
        values.purpose,
        `s3-check/${randomUUID()}`,
        values.createdBy ?? 'staff',
      ],
    );
    return 'ok';
  } catch (err) {
    const e = err as { code?: string; constraint?: string; message?: string };
    return { code: e.code ?? `? ${e.message ?? ''}`, constraint: e.constraint ?? '' };
  }
}

test(
  'P-S3-4 the shared owner CHECK lists both no-owner purposes; our own CHECK keeps an announcement photo a staff image with no dog, report or week (each refusal 23514 naming its constraint)',
  SKIP_WHEN_NO_DB,
  async () => {
    const week = await firstPuppyWeek();
    const owner = FIXTURE_IDS.ownerId;
    const shared = { code: '23514', constraint: 'media_assets_owner_purpose_check' };
    const ours = { code: '23514', constraint: 'media_assets_announcement_image_check' };
    const answers = {
      photo: await insertMedia({ ownerId: null, purpose: 'announcement-image' }),
      photoWithOwner: await insertMedia({ ownerId: owner, purpose: 'announcement-image' }),
      dogPhotoNoOwner: await insertMedia({ ownerId: null, purpose: 'dog-profile' }),
      classFileNoOwner: await insertMedia({ ownerId: null, purpose: 'class-week', classMeetingId: week }),
      photoByOwner: await insertMedia({ ownerId: null, purpose: 'announcement-image', createdBy: 'owner' }),
      photoVideo: await insertMedia({ ownerId: null, purpose: 'announcement-image', kind: 'video' }),
      photoWithDog: await insertMedia({
        ownerId: null,
        purpose: 'announcement-image',
        dogId: FIXTURE_IDS.dog1Id,
      }),
      photoWithWeek: await insertMedia({
        ownerId: null,
        purpose: 'announcement-image',
        classMeetingId: week,
      }),
    };
    assert.deepEqual(answers, {
      photo: 'ok',
      photoWithOwner: shared,
      dogPhotoNoOwner: shared,
      classFileNoOwner: 'ok',
      photoByOwner: ours,
      photoVideo: ours,
      photoWithDog: ours,
      photoWithWeek: ours,
    });
  },
);

// ---- P-S3-6: every kind, and the write's purpose check ------------------------------------

test(
  'P-S3-6 an Urgent post takes a photo (201) and both reads carry image_id; an old tab’s kind change to Urgent keeps a General post’s photo (200), still readable',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = announcementsApp(newClock());
    const flooded = await uploadPhoto();
    const urgent = await postAnnouncement(app, {
      category: 'urgent',
      title: 'Fayetteville closed tonight',
      target_location: 'fayetteville',
      image_id: flooded,
    });
    assert.equal(urgent.image_id, flooded);
    assert.equal((await familyRead()).find((row) => row.id === urgent.id)?.image_id, flooded);
    assert.equal((await staffRows(app)).find((row) => row.id === urgent.id)?.image_id, flooded);

    const party = await uploadPhoto();
    const general = await postAnnouncement(app, { ...GENERAL, image_id: party });
    const nowUrgent = await patchAnnouncement(app, general.id, { category: 'urgent' });
    assert.equal(nowUrgent.category, 'urgent');
    assert.equal(nowUrgent.image_id, party, 'a kind change keeps the photo');
    assert.equal((await readMedia(party)).status, 200);
    assert.equal((await familyRead()).find((row) => row.id === general.id)?.image_id, party);
  },
);

test(
  'P-S3-6 image_id naming anything but a live announcement photo (a live dog photo, an unknown id, an expired photo) is 400 not an announcement photo, nothing written, on POST and on PATCH',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = announcementsApp(newClock());
    const dogPhoto = await plantDogPhoto();
    const expired = await uploadPhoto();
    await pool.query(`UPDATE media_assets SET expired_at = now() WHERE id = $1`, [expired]);
    const post = await postAnnouncement(app, GENERAL);
    const before = { count: await announcementCount(), row: await announcementRow(post.id) };

    for (const imageId of [dogPhoto, randomUUID(), expired]) {
      const posted = await request(app, 'POST', '/staff/announcements', { ...GENERAL, image_id: imageId });
      assert.equal(posted.statusCode, 400, posted.body);
      assert.deepEqual(errorOf(posted), { code: 'bad_request', message: NOT_A_PHOTO });
      const patched = await request(app, 'PATCH', `/staff/announcements/${post.id}`, { image_id: imageId });
      assert.equal(patched.statusCode, 400, patched.body);
      assert.deepEqual(errorOf(patched), { code: 'bad_request', message: NOT_A_PHOTO });
    }
    assert.deepEqual(
      { count: await announcementCount(), row: await announcementRow(post.id) },
      before,
      'nothing written',
    );
    assert.equal((await mediaRow(dogPhoto))?.['expired_at'], null, 'the dog photo untouched');
  },
);

// ---- P-S3-7 (2): our photo on every "is it mine?" road, and the worker ----------------------

/** Every table's rows, as one digest each (the first lander's B13 instrument). */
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

function inject(
  app: ReturnType<typeof makeContractApp>['app'],
  method: 'PATCH' | 'DELETE',
  url: string,
  payload?: unknown,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method,
    url,
    headers: { 'idempotency-key': `s3-${randomUUID()}` },
    ...(payload !== undefined ? { payload: payload as object } : {}),
  });
}

test(
  'P-S3-7 (2) X, a live announcement photo a live post shows: a family’s DELETE, dog photo, avatar, two thread sends and a staff send naming X each take their own miss, nothing written; the worker sizes X',
  SKIP_WHEN_NO_DB,
  async () => {
    const r2 = makeR2Stub();
    const app = announcementsApp(newClock());
    const x = await uploadPhoto(r2);
    await postAnnouncement(app, { ...GENERAL, image_id: x });
    assert.equal((await readMedia(x)).status, 200, 'she reads X: a live post shows it');

    const owner = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
    withTestBus(owner.app);
    registerMediaRoute(owner.app, { authenticate: owner.authenticate, r2 });
    registerDogsRoute(owner.app, { authenticate: owner.authenticate, r2 });
    registerMeRoute(owner.app, { authenticate: owner.authenticate, r2 });
    const threads = ownerApp(FIXTURE_OWNER_PRINCIPAL, r2);
    const staffThreads = threadsStaffApp(FIXTURE_STAFF_PRINCIPAL, r2);

    const before = await tableDigests();
    const answers: Array<[string, number, string]> = [];
    const record = async (road: string, res: Promise<LightMyRequestResponse>) => {
      const r = await res;
      answers.push([road, r.statusCode, errorOf(r).code]);
    };
    await record('DELETE /media/:id', inject(owner.app, 'DELETE', `/media/${x}`));
    await record(
      'PATCH /dogs/:id',
      inject(owner.app, 'PATCH', `/dogs/${FIXTURE_IDS.dog1Id}`, { profile_image_path: x }),
    );
    await record('PATCH /me', inject(owner.app, 'PATCH', '/me', { avatar_image_path: x }));
    await record('POST /threads', startThread(threads, { category: 'sessions', attachment_media_ids: [x] }));
    await record(
      'POST /threads/:id/messages',
      ownerSend(threads, FIXTURE_IDS.thread1Id, { attachment_media_ids: [x] }),
    );
    await record(
      'POST /staff/threads/:id/messages',
      staffReply(staffThreads, FIXTURE_IDS.thread1Id, { attachment_media_ids: [x] }),
    );
    assert.deepEqual(answers, [
      ['DELETE /media/:id', 404, 'not_found'],
      ['PATCH /dogs/:id', 422, 'invalid_payload'],
      ['PATCH /me', 422, 'invalid_payload'],
      ['POST /threads', 404, 'not_found'],
      ['POST /threads/:id/messages', 404, 'not_found'],
      ['POST /staff/threads/:id/messages', 404, 'not_found'],
    ]);
    const now = await tableDigests();
    assert.deepEqual(
      [...now].filter(([table, digest]) => before.get(table) !== digest).map(([table]) => table),
      [],
      'nothing written',
    );
    assert.equal((await mediaRow(x))?.['expired_at'], null, 'X still live');

    const tick = await runMediaDerivativesOnce({ r2, limit: 20 });
    const outcome = tick.results.find((result) => result.mediaAssetId === x);
    assert.equal(outcome?.outcome, 'done', JSON.stringify(outcome));
    const { rows: sized } = await pool.query<{ n: number; owner_id: string | null; width: number }>(
      `SELECT jsonb_array_length(derivatives) AS n, owner_id, width FROM media_assets WHERE id = $1`,
      [x],
    );
    assert.deepEqual(sized, [{ n: 3, owner_id: null, width: 640 }]);
  },
);

// ---- L4: the lock order of a replace ------------------------------------------------------

test(
  'L4 two saves swapping the same two photos across two posts, overlapped on held locks, both answer (one 200, one 400 not an announcement photo), never a 500; no live post is left on an expired photo',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = announcementsApp(newClock());
    const a = await uploadPhoto();
    const b = await uploadPhoto();
    const first = await postAnnouncement(app, { ...GENERAL, image_id: a });
    const second = await postAnnouncement(app, { ...GENERAL, title: 'Pool party: the sequel', image_id: b });

    const answers = await overlapping(
      'SELECT id FROM media_assets WHERE id = ANY($1::uuid[]) FOR UPDATE',
      [[a, b]],
      2,
      () => [
        request(app, 'PATCH', `/staff/announcements/${first.id}`, { image_id: b }),
        request(app, 'PATCH', `/staff/announcements/${second.id}`, { image_id: a }),
      ],
    );
    const statuses = answers.map((res) => res.statusCode);
    assert.deepEqual(
      [...statuses].sort(),
      [200, 400],
      `both answered, one each: ${answers.map((res) => `${res.statusCode} ${res.body.slice(0, 160)}`).join(' | ')}`,
    );
    const refused = answers.find((res) => res.statusCode === 400);
    assert.ok(refused);
    assert.deepEqual(errorOf(refused), { code: 'bad_request', message: NOT_A_PHOTO });
    const { rows } = await pool.query<{ id: string }>(
      `SELECT a.id FROM announcements a JOIN media_assets m ON m.id = a.image_media_id
        WHERE a.id = ANY($1::uuid[]) AND a.expired_at IS NULL AND m.expired_at IS NOT NULL`,
      [[first.id, second.id]],
    );
    assert.deepEqual(rows, [], 'no live post points at an expired photo');
  },
);
