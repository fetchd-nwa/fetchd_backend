import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import type { LightMyRequestResponse } from 'fastify';
import { sql } from 'drizzle-orm';
import sharp from 'sharp';
import type { Principal } from '../../src/auth/principal.js';
import { MEDIA_PURPOSES, type MediaPurpose } from '../../src/contracts/wire.js';
import { pool } from '../../src/db/pool.js';
import * as mediaAssetsModule from '../../src/db/repositories/mediaAssetsRepository.js';
import { mediaDerivativeJobsRepository } from '../../src/db/repositories/mediaDerivativeJobsRepository.js';
import * as mediaKeys from '../../src/lib/mediaKeys.js';
import { registerDogsRoute } from '../../src/routes/dogs.js';
import { registerMediaRoute } from '../../src/routes/media.js';
import { registerMeRoute } from '../../src/routes/me.js';
import { registerUploadsSignRoute } from '../../src/routes/uploadsSign.js';
import { runMediaDerivativesOnce } from '../../src/workers/mediaDerivatives.js';
import { db } from '../_poolBoundDb.js';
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
  ownerApp,
  ownerSend,
  plantOwnerMedia,
  staffApp,
  staffReply,
  startThread,
} from './_messaging.js';
import { makeR2Stub, type R2Stub } from './_r2Stub.js';
import { withTestBus } from './_realtime.js';

/**
 * Item 110 Slice 2, the media seam (designs/group-class-weeks-110.md R3.1, R3.4, R3.5, R3.10 B9
 * and B13; main's DECISIONS 1518 (4)). A class file (`purpose = 'class-week'`) has no owner: it
 * belongs to one class week, and the run's families read it only inside the weeks read.
 *
 *   - B9: an owner's `GET /media/:id` on a class file is 404; `POST /uploads/sign` and
 *     `POST /media` refuse every purpose staff upload only through `POST /media/upload`, for an
 *     owner and for staff alike, with R3.1's one sentence, before any R2 call and with no row.
 *     The refused purposes are written out here, never read from the set; one arm holds the set
 *     equal to that list.
 *   - B13: the NULL answer. `ownsMedia` is false for a no-owner row whatever its purpose, and
 *     every "is it mine?" reader asks it, so a class file is nobody's: each reader takes its own
 *     miss and writes nothing. A hard delete of an owner cascades nothing onto it, and the
 *     derivatives worker sizes it as any photo (a class video fails as any video does).
 *
 * Every R2 call goes to the routes' injected stub, answering its real shape after a real delay.
 */

registerFixtureHooks();

/** B9's refusals, written out (R3.4 pin, r2 O-L1). Once Announcements S3 lands, `'announcement-image'` joins. */
const STAFF_PROXY_ONLY: readonly MediaPurpose[] = ['class-week'];

const R2_DELAY_MS = 25;

/** The routes' R2 stub, each call answering after a real delay. */
function makeDelayedR2(): R2Stub {
  const inner = makeR2Stub();
  const wait = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, R2_DELAY_MS));
  return {
    ...inner,
    async signPutUrl(args) {
      await wait();
      return inner.signPutUrl(args);
    },
    async signGetUrl(args) {
      await wait();
      return inner.signGetUrl(args);
    },
    async headObject(args) {
      await wait();
      return inner.headObject(args);
    },
    async getObjectBytes(args) {
      await wait();
      return inner.getObjectBytes(args);
    },
    async putObjectBytes(args) {
      await wait();
      return inner.putObjectBytes(args);
    },
  };
}

function refusalOf(purpose: string): { code: string; message: string } {
  return {
    code: 'forbidden',
    message: `purpose '${purpose}' is uploaded by staff through POST /media/upload`,
  };
}

function errorOf(res: LightMyRequestResponse): { code: string; message: string } {
  const body = res.json() as { error: { code: string; message: string } };
  return { code: body.error.code, message: body.error.message };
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

function changedTables(before: Map<string, string>, now: Map<string, string>): string[] {
  return [...now].filter(([table, digest]) => before.get(table) !== digest).map(([table]) => table);
}

/** The fixture's Puppy run, its first week: where this file's class files live. */
async function firstPuppyWeek(): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM class_meetings WHERE cohort_id = $1 ORDER BY starts_at LIMIT 1`,
    [FIXTURE_IDS.cohortPuppyId],
  );
  const id = rows[0]?.id;
  assert.ok(id !== undefined, 'the fixture Puppy run has its weeks');
  return id;
}

/** A class file on that week, stored as the staff arm stores it: no owner, `created_by = 'staff'`. */
async function plantClassFile(
  meetingId: string,
  kind: 'image' | 'video',
  contentType: string,
  bytes: number,
): Promise<{ id: string; objectKey: string }> {
  const id = randomUUID();
  const objectKey = `class-week/staff-${FIXTURE_IDS.staffDonavanId}/${id}`;
  await db.execute(sql`
    INSERT INTO media_assets (id, owner_id, class_meeting_id, kind, purpose, object_key, content_type, bytes, created_by)
    VALUES (${id}, NULL, ${meetingId}, ${kind}, 'class-week', ${objectKey}, ${contentType}, ${bytes}, 'staff')`);
  return { id, objectKey };
}

async function liveRow(
  id: string,
): Promise<{ owner_id: string | null; expired_at: string | null } | undefined> {
  const { rows } = await pool.query<{ owner_id: string | null; expired_at: string | null }>(
    `SELECT owner_id, expired_at FROM media_assets WHERE id = $1`,
    [id],
  );
  return rows[0];
}

function inject(
  app: ReturnType<typeof makeContractApp>['app'],
  method: 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload?: unknown,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method,
    url,
    headers: { 'idempotency-key': `seam-${randomUUID()}` },
    ...(payload !== undefined ? { payload: payload as object } : {}),
  });
}

function mediaApp(principal: Principal, r2: R2Stub) {
  const { app, authenticate } = makeContractApp(principal);
  withTestBus(app);
  registerMediaRoute(app, { authenticate, r2 });
  return app;
}

describe('item 110 Slice 2: the class-week media seam', SKIP_WHEN_NO_DB, () => {
  let week: string;
  let classFile: { id: string; objectKey: string };

  before(async () => {
    week = await firstPuppyWeek();
    classFile = await plantClassFile(week, 'image', 'image/png', 4096);
  });

  after(async () => {
    await db.execute(sql`DELETE FROM media_assets WHERE class_meeting_id = ${week}`);
    await removeFamilies();
  });

  // -----------------------------------------------------------------------------------------
  // B9
  // -----------------------------------------------------------------------------------------

  test("B9: an owner's GET /media/:id on a class file is 404 media not found; staff read it", async () => {
    const r2 = makeDelayedR2();
    const owner = await mediaApp(FIXTURE_OWNER_PRINCIPAL, r2).inject({
      method: 'GET',
      url: `/media/${classFile.id}`,
    });
    assert.equal(owner.statusCode, 404, owner.body);
    assert.deepEqual(errorOf(owner), { code: 'not_found', message: 'media not found' });
    assert.equal(r2.calls.length, 0, 'nothing signed for her');

    const staff = await mediaApp(FIXTURE_STAFF_PRINCIPAL, r2).inject({
      method: 'GET',
      url: `/media/${classFile.id}`,
    });
    assert.equal(staff.statusCode, 200, staff.body);
    const wire = staff.json() as { id: string; purpose: string; kind: string; url: string };
    assert.equal(wire.id, classFile.id);
    assert.equal(wire.purpose, 'class-week');
    assert.ok(wire.url.startsWith('https://stub.r2.invalid/'), wire.url);
  });

  for (const purpose of STAFF_PROXY_ONLY) {
    for (const [who, principal] of [
      ['an owner', FIXTURE_OWNER_PRINCIPAL],
      ['staff', FIXTURE_STAFF_PRINCIPAL],
    ] as const) {
      test(`B9: POST /uploads/sign with '${purpose}', as ${who}: 403 with the one sentence, nothing signed`, async () => {
        const r2 = makeDelayedR2();
        const { app, authenticate } = makeContractApp(principal);
        registerUploadsSignRoute(app, { authenticate, r2 });
        const res = await app.inject({
          method: 'POST',
          url: '/uploads/sign',
          payload: { purpose, content_type: 'image/jpeg', byte_size: 2048 },
        });
        assert.equal(res.statusCode, 403, res.body);
        assert.deepEqual(errorOf(res), refusalOf(purpose));
        assert.deepEqual(
          r2.calls.filter((c) => c.method === 'signPutUrl'),
          [],
          'no signPutUrl',
        );
      });

      test(`B9: POST /media with '${purpose}', as ${who}: 403 with the one sentence, no headObject, no row`, async () => {
        const r2 = makeDelayedR2();
        const key = `${purpose}/landed-anyway/${randomUUID()}.jpg`;
        r2.seedObject({ key, contentType: 'image/jpeg', bytes: new Uint8Array(2048) });
        const res = await inject(mediaApp(principal, r2), 'POST', '/media', { key, purpose });
        assert.equal(res.statusCode, 403, res.body);
        assert.deepEqual(errorOf(res), refusalOf(purpose));
        assert.deepEqual(
          r2.calls.filter((c) => c.method === 'headObject'),
          [],
          'no headObject',
        );
        const { rows } = await pool.query(`SELECT 1 FROM media_assets WHERE object_key = $1`, [
          key,
        ]);
        assert.equal(rows.length, 0, 'no row');
      });
    }
  }

  test('B9: the set holds exactly the purposes written out above', () => {
    const set = (mediaKeys as { PROXY_ONLY_PURPOSES?: ReadonlySet<MediaPurpose> })
      .PROXY_ONLY_PURPOSES;
    assert.ok(set !== undefined, 'PROXY_ONLY_PURPOSES is exported from lib/mediaKeys.ts');
    assert.deepEqual([...set].sort(), [...STAFF_PROXY_ONLY].sort());
  });

  // -----------------------------------------------------------------------------------------
  // B13
  // -----------------------------------------------------------------------------------------

  test('B13 (table): ownsMedia is false for a no-owner row, whatever its purpose; true only for her own', () => {
    const ownsMedia = (
      mediaAssetsModule as { ownsMedia?: (row: never, ownerId: string) => boolean }
    ).ownsMedia;
    assert.ok(ownsMedia !== undefined, 'ownsMedia is exported from mediaAssetsRepository.ts');
    const answers = MEDIA_PURPOSES.map((purpose) => {
      const nobodys = { ownerId: null, purpose } as never;
      const hers = { ownerId: FIXTURE_IDS.ownerId, purpose } as never;
      const theirs = { ownerId: randomUUID(), purpose } as never;
      return [
        purpose,
        ownsMedia(nobodys, FIXTURE_IDS.ownerId),
        ownsMedia(hers, FIXTURE_IDS.ownerId),
        ownsMedia(theirs, FIXTURE_IDS.ownerId),
      ];
    });
    assert.deepEqual(
      answers,
      MEDIA_PURPOSES.map((purpose) => [purpose, false, true, false]),
    );
  });

  test('B13 (a): every "is it mine?" reader takes its own miss on a class file, and nothing is written', async () => {
    const r2 = makeDelayedR2();
    const owner = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
    withTestBus(owner.app);
    registerMediaRoute(owner.app, { authenticate: owner.authenticate, r2 });
    registerDogsRoute(owner.app, { authenticate: owner.authenticate, r2 });
    registerMeRoute(owner.app, { authenticate: owner.authenticate, r2 });
    const threadsApp = ownerApp(FIXTURE_OWNER_PRINCIPAL, r2);
    const staffThreads = staffApp(FIXTURE_STAFF_PRINCIPAL, r2);

    const before = await tableDigests();
    const { rows: paths } = await pool.query<{ dog: string | null; me: string | null }>(
      `SELECT (SELECT profile_image_path FROM dogs WHERE id = $1) AS dog,
                (SELECT avatar_image_path FROM owners WHERE id = $2) AS me`,
      [FIXTURE_IDS.dog1Id, FIXTURE_IDS.ownerId],
    );

    const answers: Array<[string, number, string]> = [];
    const record = async (road: string, res: Promise<LightMyRequestResponse>) => {
      const r = await res;
      answers.push([road, r.statusCode, errorOf(r).code]);
    };
    await record('DELETE /media/:id', inject(owner.app, 'DELETE', `/media/${classFile.id}`));
    await record(
      'PATCH /dogs/:id',
      inject(owner.app, 'PATCH', `/dogs/${FIXTURE_IDS.dog1Id}`, {
        profile_image_path: classFile.id,
      }),
    );
    await record(
      'PATCH /me',
      inject(owner.app, 'PATCH', '/me', { avatar_image_path: classFile.id }),
    );
    await record(
      'POST /threads',
      startThread(threadsApp, { category: 'sessions', attachment_media_ids: [classFile.id] }),
    );
    await record(
      'POST /threads/:id/messages',
      ownerSend(threadsApp, FIXTURE_IDS.thread1Id, { attachment_media_ids: [classFile.id] }),
    );
    await record(
      'POST /staff/threads/:id/messages',
      staffReply(staffThreads, FIXTURE_IDS.thread1Id, { attachment_media_ids: [classFile.id] }),
    );

    assert.deepEqual(answers, [
      ['DELETE /media/:id', 404, 'not_found'],
      ['PATCH /dogs/:id', 422, 'invalid_payload'],
      ['PATCH /me', 422, 'invalid_payload'],
      ['POST /threads', 404, 'not_found'],
      ['POST /threads/:id/messages', 404, 'not_found'],
      ['POST /staff/threads/:id/messages', 404, 'not_found'],
    ]);
    assert.deepEqual(
      await liveRow(classFile.id),
      { owner_id: null, expired_at: null },
      'Y still live',
    );
    const { rows: pathsAfter } = await pool.query<{ dog: string | null; me: string | null }>(
      `SELECT (SELECT profile_image_path FROM dogs WHERE id = $1) AS dog,
                (SELECT avatar_image_path FROM owners WHERE id = $2) AS me`,
      [FIXTURE_IDS.dog1Id, FIXTURE_IDS.ownerId],
    );
    assert.deepEqual(pathsAfter, paths, 'paths unchanged');
    assert.deepEqual(changedTables(before, await tableDigests()), [], 'nothing written');
  });

  test('B13 (b): a hard delete of a fresh owner takes her own media and leaves the class file', async () => {
    const family = await plantFamily('The Okafors');
    const theirs = await plantOwnerMedia(family.ownerId);
    await db.execute(sql`DELETE FROM dogs WHERE owner_id = ${family.ownerId}`);
    await db.execute(sql`DELETE FROM owners WHERE id = ${family.ownerId}`);
    assert.equal(await liveRow(theirs), undefined, 'her own row cascaded');
    assert.deepEqual(
      await liveRow(classFile.id),
      { owner_id: null, expired_at: null },
      'Y untouched',
    );
  });

  test('B13 (c): the worker sizes a class photo (done) and fails a class video as any video', async () => {
    const r2 = makeDelayedR2();
    const png = new Uint8Array(
      await sharp({
        create: { width: 640, height: 480, channels: 3, background: { r: 30, g: 120, b: 200 } },
      })
        .png()
        .toBuffer(),
    );
    const photo = await plantClassFile(week, 'image', 'image/png', png.byteLength);
    const video = await plantClassFile(week, 'video', 'video/mp4', 8192);
    r2.seedObject({ key: photo.objectKey, contentType: 'image/png', bytes: png });
    r2.seedObject({ key: video.objectKey, contentType: 'video/mp4', bytes: new Uint8Array(8192) });
    await db.transaction(async (tx) => {
      await mediaDerivativeJobsRepository.enqueue(tx, { mediaAssetId: photo.id });
      await mediaDerivativeJobsRepository.enqueue(tx, { mediaAssetId: video.id });
    });

    const tick = await runMediaDerivativesOnce({ r2, limit: 20 });
    const outcomes = new Map(tick.results.map((r) => [r.mediaAssetId, r.outcome] as const));
    assert.equal(outcomes.get(photo.id), 'done');
    assert.equal(outcomes.get(video.id), 'failed-video');

    const { rows } = await pool.query<{ media_asset_id: string; status: string }>(
      `SELECT media_asset_id, status FROM media_derivative_jobs WHERE media_asset_id = ANY($1::uuid[])`,
      [[photo.id, video.id]],
    );
    assert.deepEqual(
      new Map(rows.map((r) => [r.media_asset_id, r.status] as const)),
      new Map([
        [photo.id, 'done'],
        [video.id, 'failed'],
      ]),
    );
    const { rows: sized } = await pool.query<{ n: number; owner_id: string | null }>(
      `SELECT jsonb_array_length(derivatives) AS n, owner_id FROM media_assets WHERE id = $1`,
      [photo.id],
    );
    assert.deepEqual(sized, [{ n: 3, owner_id: null }]);
  });
});
