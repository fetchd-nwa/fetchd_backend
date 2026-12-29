import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, before, describe, test } from 'node:test';
import type { LightMyRequestResponse } from 'fastify';
import sharp from 'sharp';
import type { Principal } from '../../src/auth/principal.js';
import {
  API_ERROR_CODES,
  API_ERROR_STATUS,
  type MediaPurpose,
  type MediaWire,
} from '../../src/contracts/wire.js';
import { pool } from '../../src/db/pool.js';
import { MAX_UPLOAD_BYTES } from '../../src/lib/mediaKeys.js';
import { registerMediaRoute } from '../../src/routes/media.js';
import { runMediaDerivativesOnce } from '../../src/workers/mediaDerivatives.js';
import { FIXTURE_IDS } from './_fixture.js';
import {
  FIXTURE_OWNER_PRINCIPAL,
  FIXTURE_STAFF_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  makeContractApp,
  makeLogCapture,
  registerFixtureHooks,
  type LogCapture,
} from './_harness.js';
import { tinyJpeg } from './_photoBytes.js';
import { makeR2Stub, type R2Stub } from './_r2Stub.js';
import { withTestBus } from './_realtime.js';

/**
 * O-HEIC part 2 (designs/o-heic.md §2, §4.1, §10; wire 9.3.0-pre.96): the server opens every
 * photo before it answers 201, keeps only its own clean copy, and refuses the rest in plain
 * words. Her words, 12-23, of iPhone photos that never showed: "not everyone will want to do
 * this, so how do we fix that?"
 *
 *   - Both roads: the staff proxy (`POST /media/upload`, its four image arms) and the register
 *     road (`POST /media`, the owner app's and staff report media's).
 *   - A refusal stores nothing, writes no row and no job, and keeps no idempotency record.
 *   - Which step refused is the warn line's `stage`, read through a recording log.
 *
 * Every store call goes to the routes' injected stub. `test/r2BoundedRead.test.ts` holds the real
 * client's own bound (R1), `uploads-sign.test.ts` the refusals at sign (SG1, SG2).
 */

registerFixtureHooks();

const UNREADABLE = "This photo couldn't be opened, so it wasn't saved.";
const TOO_LARGE = "This file is over 25 MB, so it wasn't saved.";

const fixture = (name: string): Buffer =>
  readFileSync(new URL(`../fixtures/media/${name}`, import.meta.url));
const HEVC_HEIC = fixture('hevc.heic');
const AV1_AVIF = fixture('av1.avif');
/** An SVG whose bytes 4–11 read `ftypheic`, so the 16-byte sniff passes it (hcr95's file, D2). */
const SVG_FTYP = fixture('svg-ftyp.jpg');
const HTML = Buffer.from('<!doctype html><html><body>not a photo</body></html>\n');

const OWNER_SCOPE = `owner-${FIXTURE_IDS.ownerId}`;
const STAFF_SCOPE = `staff-${FIXTURE_IDS.staffDonavanId}`;

/** A sideways phone photo: 800×600 stored, shown 600×800 (Orientation 6), GPS, XMP, a P3 profile. */
async function phoneJpeg(): Promise<Buffer> {
  return sharp({
    create: { width: 800, height: 600, channels: 3, background: { r: 200, g: 120, b: 40 } },
  })
    .withMetadata({ orientation: 6 })
    .withExifMerge({
      IFD0: { Make: 'Test phone' },
      IFD3: {
        GPSLatitudeRef: 'N',
        GPSLatitude: '36/1 4/1 5592/100',
        GPSLongitudeRef: 'W',
        GPSLongitude: '94/1 10/1 1884/100',
      },
    })
    .withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/"><exif>GPSLatitude 36,4.93N</exif></x:xmpmeta>')
    .withIccProfile('p3')
    .jpeg({ quality: 90 })
    .toBuffer();
}

/** `bytes` as the first part of an object of `total` bytes: a JPEG still opens with zeros after it. */
function padded(bytes: Buffer, total: number): Buffer {
  return Buffer.concat([bytes, Buffer.alloc(total - bytes.byteLength)]);
}

// ---- what the database and the store hold ---------------------------------------------------

let baseline: string[] = [];

before(async () => {
  if (SKIP_WHEN_NO_DB.skip !== false) return;
  baseline = (await pool.query<{ id: string }>(`SELECT id FROM media_assets`)).rows.map(
    (r) => r.id,
  );
});

afterEach(async () => {
  if (SKIP_WHEN_NO_DB.skip !== false) return;
  // Jobs cascade. A class file and an announcement photo have no owner, so no teardown takes them.
  await pool.query(`DELETE FROM media_assets WHERE id <> ALL($1::uuid[])`, [baseline]);
});

interface Row {
  object_key: string;
  content_type: string;
  bytes: number;
  kind: string;
}

/** Every media row this test made, with its jobs. */
async function rowsMade(): Promise<{ rows: Row[]; jobs: number }> {
  const { rows } = await pool.query<Row>(
    `SELECT object_key, content_type, bytes::int, kind::text FROM media_assets
      WHERE id <> ALL($1::uuid[]) ORDER BY created_at`,
    [baseline],
  );
  const { rows: jobs } = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM media_derivative_jobs WHERE media_asset_id <> ALL($1::uuid[])`,
    [baseline],
  );
  return { rows, jobs: jobs[0]?.n ?? -1 };
}

async function idempotencyRecords(key: string): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM idempotency_keys WHERE key = $1`,
    [key],
  );
  return rows[0]?.n ?? -1;
}

const callsOf = (r2: R2Stub, method: R2Stub['calls'][number]['method']) =>
  r2.calls.filter((c) => c.method === method);

/** The one object a proxy upload stored. */
function theStored(r2: R2Stub): { key: string; contentType: string; bytes: Buffer } {
  const puts = callsOf(r2, 'putObjectBytes');
  assert.equal(puts.length, 1, 'one putObjectBytes');
  const key = puts[0]?.key ?? '';
  const object = r2.objects.get(key);
  assert.ok(object !== undefined, 'the object is in the store');
  return { key, contentType: object.contentType, bytes: Buffer.from(object.bytes) };
}

/** What a photo is and still says about itself. */
async function facts(bytes: Uint8Array): Promise<Record<string, unknown>> {
  const m = await sharp(bytes).metadata();
  return {
    format: m.format,
    size: `${m.width}x${m.height}`,
    orientation: m.orientation ?? null,
    exif: m.exif !== undefined,
    xmp: m.xmp !== undefined,
    icc: m.icc !== undefined,
  };
}
const CLEAN = { orientation: null, exif: false, xmp: false, icc: false };

// ---- the two roads --------------------------------------------------------------------------

function mediaApp(principal: Principal, r2: R2Stub, log?: LogCapture) {
  const { app, authenticate } = makeContractApp(principal, log);
  withTestBus(app);
  registerMediaRoute(app, { authenticate, r2 });
  return app;
}

/** The staff proxy. */
function upload(
  r2: R2Stub,
  args: { query: string; type: string; bytes: Buffer; key?: string; log?: LogCapture },
): Promise<LightMyRequestResponse> {
  return mediaApp(FIXTURE_STAFF_PRINCIPAL, r2, args.log).inject({
    method: 'POST',
    url: `/media/upload?${args.query}`,
    headers: { 'content-type': args.type, 'idempotency-key': args.key ?? `pc-${randomUUID()}` },
    payload: args.bytes,
  });
}

interface RegisterArgs {
  principal?: Principal;
  purpose: MediaPurpose;
  key: string;
  dogId?: string;
  reportId?: string;
  idempotencyKey?: string;
  log?: LogCapture;
}

/** The register road: the bytes are already in the store at `key`. */
function register(r2: R2Stub, args: RegisterArgs): Promise<LightMyRequestResponse> {
  return mediaApp(args.principal ?? FIXTURE_OWNER_PRINCIPAL, r2, args.log).inject({
    method: 'POST',
    url: '/media',
    headers: { 'idempotency-key': args.idempotencyKey ?? `pc-${randomUUID()}` },
    payload: {
      key: args.key,
      purpose: args.purpose,
      ...(args.dogId !== undefined ? { dog_id: args.dogId } : {}),
      ...(args.reportId !== undefined ? { report_id: args.reportId } : {}),
    },
  });
}

/** A key as `POST /uploads/sign` makes one, with an object landed at it. */
function landed(
  r2: R2Stub,
  purpose: MediaPurpose,
  scope: string,
  object: { type: string; bytes: Uint8Array; ext?: string },
): string {
  const key = `${purpose}/${scope}/${randomUUID()}${object.ext ?? '.jpg'}`;
  r2.seedObject({ key, contentType: object.type, bytes: object.bytes });
  return key;
}

const REPORT_PHOTO = `purpose=report-photo&report_id=${FIXTURE_IDS.reportFoundationId}`;
const REPORT_VIDEO = `purpose=report-video&report_id=${FIXTURE_IDS.reportFoundationId}`;

async function classWeek(): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM class_meetings WHERE cohort_id = $1 ORDER BY starts_at LIMIT 1`,
    [FIXTURE_IDS.cohortPuppyId],
  );
  return `purpose=class-week&class_meeting_id=${rows[0]?.id}`;
}

// ---- what a refusal is ----------------------------------------------------------------------

function errorOf(res: LightMyRequestResponse): { status: number; code: string; message: string } {
  const { error } = res.json<{ error?: { code: string; message: string } }>();
  return {
    status: res.statusCode,
    code: error?.code ?? '(no error)',
    message: error?.message ?? '',
  };
}

async function assertRefused(
  res: LightMyRequestResponse,
  r2: R2Stub,
  want: { code: string; message?: string },
): Promise<void> {
  const got = errorOf(res);
  assert.deepEqual([got.status, got.code], [422, want.code], res.body.slice(0, 200));
  if (want.message !== undefined) assert.equal(got.message, want.message);
  assert.deepEqual(callsOf(r2, 'putObjectBytes'), [], 'zero putObjectBytes');
  assert.deepEqual(await rowsMade(), { rows: [], jobs: 0 }, 'no row, no job');
}

/** The refusal's one warn line, less its free text. */
function photoLine(log: LogCapture): Record<string, unknown> {
  const lines = log.lines.filter((l) => l['photoCheck'] !== undefined);
  assert.equal(lines.length, 1, 'one photoCheck line');
  const line = lines[0] ?? {};
  assert.equal(line['level'], 40, 'a warning: a page would wake a person for a bad photo');
  return { stage: line['stage'], format: line['format'], compression: line['compression'] };
}

/** No line a request wrote names a store key (or the photo's own file name, which no road sends). */
function assertNoKeyLogged(log: LogCapture, ...keys: string[]): void {
  assert.ok(log.lines.length > 0, 'the log was recorded');
  const text = JSON.stringify(log.lines);
  for (const key of keys) assert.ok(!text.includes(key), 'no object key in any log line');
}

describe(
  'O-HEIC part 2: a photo is opened, cleaned and stored, or refused',
  SKIP_WHEN_NO_DB,
  () => {
    test('PC0 instrument: hevc.heic is HEVC inside HEIF, av1.avif is AV1 inside HEIF', () => {
      const brand = (b: Buffer) => b.toString('latin1', 4, 12);
      assert.equal(brand(HEVC_HEIC), 'ftypheic');
      assert.ok(HEVC_HEIC.includes('hvcC') && !HEVC_HEIC.includes('av1C'), 'an HEVC config box');
      assert.equal(brand(AV1_AVIF), 'ftypavif');
      assert.ok(AV1_AVIF.includes('av1C') && !AV1_AVIF.includes('hvcC'), 'an AV1 config box');
      assert.equal(brand(SVG_FTYP), 'ftypheic', 'the sniff reads the SVG as a HEIC');
    });

    test('PC1 control: a JPEG into a class week is 201: one PUT, one row, one job', async () => {
      const r2 = makeR2Stub();
      const res = await upload(r2, {
        query: await classWeek(),
        type: 'image/jpeg',
        bytes: await tinyJpeg(),
      });
      assert.equal(res.statusCode, 201, res.body);
      const stored = theStored(r2);
      const made = await rowsMade();
      assert.deepEqual(made, {
        rows: [
          {
            object_key: stored.key,
            content_type: 'image/jpeg',
            bytes: stored.bytes.byteLength,
            kind: 'image',
          },
        ],
        jobs: 1,
      });
    });

    test('PC2 the proxy, each image arm: an iPhone HEIC is 422 in plain words, nothing stored or kept; the same key then takes a JPEG', async () => {
      const arms = [
        REPORT_PHOTO,
        `purpose=message-attachment&thread_id=${FIXTURE_IDS.thread1Id}`,
        await classWeek(),
        'purpose=announcement-image',
      ];
      for (const query of arms) {
        const r2 = makeR2Stub();
        const log = makeLogCapture();
        const key = `pc2-${randomUUID()}`;
        const res = await upload(r2, { query, type: 'image/heic', bytes: HEVC_HEIC, key, log });
        await assertRefused(res, r2, { code: 'media_unreadable', message: UNREADABLE });
        assert.deepEqual(photoLine(log), { stage: 'decode', format: 'heif', compression: 'hevc' });
        assert.equal(await idempotencyRecords(key), 0, 'no idempotency record');

        const again = await upload(r2, { query, type: 'image/jpeg', bytes: await tinyJpeg(), key });
        assert.equal(again.statusCode, 201, again.body);
        await pool.query(`DELETE FROM media_assets WHERE id = $1`, [again.json<MediaWire>().id]);
      }
    });

    test('PC3 the proxy: an HTML page sent as image/jpeg is 422, refused by its signature', async () => {
      const r2 = makeR2Stub();
      const log = makeLogCapture();
      const res = await upload(r2, { query: REPORT_PHOTO, type: 'image/jpeg', bytes: HTML, log });
      await assertRefused(res, r2, { code: 'media_unreadable', message: UNREADABLE });
      assert.deepEqual(photoLine(log), { stage: 'signature', format: null, compression: null });
    });

    test('PC4 the proxy: a JPEG cut at half is 422', async () => {
      const whole = await phoneJpeg();
      const r2 = makeR2Stub();
      const log = makeLogCapture();
      const half = whole.subarray(0, whole.byteLength >> 1);
      assert.equal((await sharp(half).metadata()).format, 'jpeg', 'its header still reads');
      const res = await upload(r2, { query: REPORT_PHOTO, type: 'image/jpeg', bytes: half, log });
      await assertRefused(res, r2, { code: 'media_unreadable' });
      assert.equal(photoLine(log)['stage'], 'decode');
    });

    test('PC5 the proxy: an AV1 HEIF declared image/heif opens: 201', async () => {
      const r2 = makeR2Stub();
      const res = await upload(r2, { query: REPORT_PHOTO, type: 'image/heif', bytes: AV1_AVIF });
      assert.equal(res.statusCode, 201, res.body);
    });

    test('PC6 an owner registers an iPhone HEIC for a message: 422, no row; the object she sent stays (R24)', async () => {
      const r2 = makeR2Stub();
      const log = makeLogCapture();
      const key = landed(r2, 'message-attachment', OWNER_SCOPE, {
        type: 'image/heic',
        bytes: HEVC_HEIC,
        ext: '.heic',
      });
      const idempotencyKey = `pc6-${randomUUID()}`;
      const res = await register(r2, { purpose: 'message-attachment', key, idempotencyKey, log });
      await assertRefused(res, r2, { code: 'media_unreadable', message: UNREADABLE });
      assert.equal(photoLine(log)['stage'], 'decode');
      assertNoKeyLogged(log, key);
      assert.equal(await idempotencyRecords(idempotencyKey), 0, 'no idempotency record');
      assert.ok(
        HEVC_HEIC.equals(r2.objects.get(key)?.bytes ?? Buffer.alloc(0)),
        'the sent object is untouched',
      );
    });

    test('PC7 (1655) an owner lands a photo as text/html: 400 with the purpose’s sentence, no row', async () => {
      const r2 = makeR2Stub();
      const key = landed(r2, 'owner-avatar', OWNER_SCOPE, {
        type: 'text/html',
        bytes: await tinyJpeg(),
      });
      const res = await register(r2, { purpose: 'owner-avatar', key });
      assert.deepEqual(errorOf(res), {
        status: 400,
        code: 'bad_request',
        message:
          "purpose 'owner-avatar' requires an image content_type (jpeg/png/webp/heic/heif), got 'text/html'",
      });
      assert.deepEqual(await rowsMade(), { rows: [], jobs: 0 });
    });

    test('PC8 staff register an iPhone HEIC as a report photo: 422, no row', async () => {
      const r2 = makeR2Stub();
      const key = landed(r2, 'report-photo', STAFF_SCOPE, {
        type: 'image/heic',
        bytes: HEVC_HEIC,
        ext: '.heic',
      });
      const res = await register(r2, {
        principal: FIXTURE_STAFF_PRINCIPAL,
        purpose: 'report-photo',
        key,
        reportId: FIXTURE_IDS.reportFoundationId,
      });
      await assertRefused(res, r2, { code: 'media_unreadable', message: UNREADABLE });
    });

    test('PC9 a video is not opened: both roads 201, stored as sent', async () => {
      const mp4 = Buffer.concat([
        Buffer.from('\0\0\0\x18ftypmp42', 'latin1'),
        Buffer.alloc(4096, 7),
      ]);
      const proxied = makeR2Stub();
      const first = await upload(proxied, { query: REPORT_VIDEO, type: 'video/mp4', bytes: mp4 });
      assert.equal(first.statusCode, 201, first.body);
      const stored = theStored(proxied);
      assert.deepEqual([stored.contentType, stored.key.slice(-4)], ['video/mp4', '.mp4']);
      assert.ok(stored.bytes.equals(mp4), 'the proxy stores the sent bytes');

      const mov = Buffer.concat([
        Buffer.from('\0\0\0\x14ftypqt  ', 'latin1'),
        Buffer.alloc(4096, 7),
      ]);
      const r2 = makeR2Stub();
      const key = landed(r2, 'message-attachment', OWNER_SCOPE, {
        type: 'video/quicktime',
        bytes: mov,
        ext: '.mov',
      });
      const second = await register(r2, { purpose: 'message-attachment', key });
      assert.equal(second.statusCode, 201, second.body);
      assert.deepEqual(callsOf(r2, 'putObjectBytes'), [], 'nothing rewritten');
      assert.deepEqual((await rowsMade()).rows.at(-1), {
        object_key: key,
        content_type: 'video/quicktime',
        bytes: mov.byteLength,
        kind: 'video',
      });
    });

    test('PC10 a photo upload replayed under its key: 201, the same row', async () => {
      const r2 = makeR2Stub();
      const args = {
        query: REPORT_PHOTO,
        type: 'image/jpeg',
        bytes: await tinyJpeg(),
        key: `pc10-${randomUUID()}`,
      };
      const first = await upload(r2, args);
      const replay = await upload(r2, args);
      assert.deepEqual([first.statusCode, replay.statusCode], [201, 201], replay.body);
      assert.equal(replay.json<MediaWire>().id, first.json<MediaWire>().id);
      assert.equal((await rowsMade()).rows.length, 1);
    });

    test('PC11 both codes are in the contract, each a 422', () => {
      for (const code of ['media_unreadable', 'media_too_large'] as const) {
        assert.ok((API_ERROR_CODES as readonly string[]).includes(code), code);
        assert.equal(API_ERROR_STATUS[code], 422, code);
      }
    });

    test('PC12 the proxy stores a clean copy: upright, no EXIF, XMP, position or profile; a PNG stays a PNG; a WebP becomes a JPEG', async () => {
      const phone = await phoneJpeg();
      assert.deepEqual(
        await facts(phone),
        { format: 'jpeg', size: '800x600', orientation: 6, exif: true, xmp: true, icc: true },
        'instrument: the sent photo is sideways and says where it was taken',
      );
      const png = await sharp(await tinyJpeg())
        .withExif({ IFD0: { Copyright: 'O-HEIC fixture' } })
        .png()
        .toBuffer();
      assert.equal((await facts(png))['exif'], true, 'instrument: the PNG carries EXIF');
      const webp = await sharp(await tinyJpeg())
        .webp()
        .toBuffer();
      const query = await classWeek();

      const got: unknown[] = [];
      for (const [type, bytes] of [
        ['image/jpeg', phone],
        ['image/png', png],
        ['image/webp', webp],
      ] as const) {
        const r2 = makeR2Stub();
        const res = await upload(r2, { query, type, bytes });
        assert.equal(res.statusCode, 201, res.body);
        const stored = theStored(r2);
        const row = (await rowsMade()).rows.at(-1);
        assert.deepEqual(
          [row?.object_key, row?.content_type, row?.bytes],
          [stored.key, stored.contentType, stored.bytes.byteLength],
          'the row names what the store holds',
        );
        got.push([stored.contentType, stored.key.slice(-4), await facts(stored.bytes)]);
      }
      assert.deepEqual(got, [
        ['image/jpeg', '.jpg', { format: 'jpeg', size: '600x800', ...CLEAN }],
        ['image/png', '.png', { format: 'png', size: '48x36', ...CLEAN }],
        ['image/jpeg', '.jpg', { format: 'jpeg', size: '48x36', ...CLEAN }],
      ]);
    });

    test('PC13 the register road: every purpose’s row names the clean copy, never the sent photo; a replay rewrites the same object', async () => {
      const phone = await phoneJpeg();
      const cases: Array<Omit<RegisterArgs, 'key'> & { scope: string }> = [
        { purpose: 'owner-avatar', scope: OWNER_SCOPE },
        { purpose: 'dog-profile', scope: OWNER_SCOPE, dogId: FIXTURE_IDS.dog1Id },
        { purpose: 'message-attachment', scope: OWNER_SCOPE },
        {
          purpose: 'report-photo',
          scope: STAFF_SCOPE,
          principal: FIXTURE_STAFF_PRINCIPAL,
          reportId: FIXTURE_IDS.reportFoundationId,
        },
      ];
      for (const { scope, ...args } of cases) {
        const r2 = makeR2Stub();
        const key = landed(r2, args.purpose, scope, { type: 'image/jpeg', bytes: phone });
        const cleanKey = key.replace(/\.jpg$/, '.clean.jpg');
        const idempotencyKey = `pc13-${randomUUID()}`;
        const first = await register(r2, { ...args, key, idempotencyKey });
        assert.equal(first.statusCode, 201, `${args.purpose}: ${first.body}`);

        const copy = r2.objects.get(cleanKey);
        assert.ok(copy !== undefined, `${args.purpose}: the copy is beside the sent photo`);
        assert.deepEqual(await facts(copy.bytes), { format: 'jpeg', size: '600x800', ...CLEAN });
        assert.ok(
          phone.equals(r2.objects.get(key)?.bytes ?? Buffer.alloc(0)),
          'the sent photo stays (R24)',
        );
        const row = {
          object_key: cleanKey,
          content_type: 'image/jpeg',
          bytes: copy.bytes.byteLength,
          kind: 'image',
        };
        assert.deepEqual(await rowsMade(), { rows: [row], jobs: 1 }, args.purpose);
        assert.deepEqual(
          callsOf(r2, 'signGetUrl').map((c) => c.key),
          [cleanKey],
          'her link is the copy',
        );

        const replay = await register(r2, { ...args, key, idempotencyKey });
        assert.equal(replay.statusCode, 201, replay.body);
        assert.equal(replay.json<MediaWire>().id, first.json<MediaWire>().id);
        assert.deepEqual(await rowsMade(), { rows: [row], jobs: 1 }, 'one row still');
        assert.deepEqual(
          [...r2.objects.keys()].sort(),
          [key, cleanKey].sort(),
          'the same two objects',
        );
        await pool.query(`DELETE FROM media_assets WHERE id = $1`, [first.json<MediaWire>().id]);
      }
    });

    test('PC14 more than 25 MB landed, a photo or a video: 422 media_too_large, never read', async () => {
      const big = padded(await tinyJpeg(), MAX_UPLOAD_BYTES + 1);
      for (const [type, ext, bytes] of [
        ['image/jpeg', '.jpg', big],
        ['video/mp4', '.mp4', Buffer.alloc(MAX_UPLOAD_BYTES + 1, 7)],
      ] as const) {
        const r2 = makeR2Stub();
        const key = landed(r2, 'message-attachment', OWNER_SCOPE, { type, bytes, ext });
        const res = await register(r2, { purpose: 'message-attachment', key });
        await assertRefused(res, r2, { code: 'media_too_large', message: TOO_LARGE });
        assert.deepEqual(
          r2.calls.map((c) => c.method),
          ['headObject'],
          `${type}: zero reads`,
        );
      }
    });

    test('PC14b the photo grows after the check: the read is bounded by itself: 422 media_too_large, no PUT, no row', async () => {
      const r2 = makeR2Stub();
      const jpeg = await tinyJpeg();
      const key = landed(r2, 'message-attachment', OWNER_SCOPE, {
        type: 'image/jpeg',
        bytes: padded(jpeg, 1024 * 1024),
      });
      r2.replaceAfterHead({
        key,
        contentType: 'image/jpeg',
        bytes: padded(jpeg, MAX_UPLOAD_BYTES + 1),
      });
      const res = await register(r2, { purpose: 'message-attachment', key });
      await assertRefused(res, r2, { code: 'media_too_large', message: TOO_LARGE });
      assert.deepEqual(
        callsOf(r2, 'getObjectBytes').map((c) => c.maxBytes),
        [MAX_UPLOAD_BYTES],
      );
    });

    test('PC14c an empty object is 422 media_unreadable, never read', async () => {
      for (const [type, ext] of [
        ['image/jpeg', '.jpg'],
        ['video/quicktime', '.mov'],
      ] as const) {
        const r2 = makeR2Stub();
        const key = landed(r2, 'message-attachment', OWNER_SCOPE, {
          type,
          ext,
          bytes: new Uint8Array(0),
        });
        const res = await register(r2, { purpose: 'message-attachment', key });
        await assertRefused(res, r2, { code: 'media_unreadable' });
        assert.deepEqual(
          r2.calls.map((c) => c.method),
          ['headObject'],
          `${type}: zero reads`,
        );
      }
    });

    test('PC15a the bytes decide, not the declared type: an SVG, a GIF and a TIFF are refused unopened; a JPEG sent as HEIC is stored as a JPEG; a photo sent as a video is refused', async () => {
      const jpeg = await tinyJpeg();
      const strangers = {
        svg: Buffer.from(
          '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="48"><rect width="64" height="48" fill="#c33"/></svg>',
        ),
        gif: await sharp(jpeg).gif().toBuffer(),
        tiff: await sharp(jpeg).tiff().toBuffer(),
      };
      for (const [name, bytes] of Object.entries(strangers)) {
        const proxied = makeR2Stub();
        const proxyLog = makeLogCapture();
        await assertRefused(
          await upload(proxied, { query: REPORT_PHOTO, type: 'image/jpeg', bytes, log: proxyLog }),
          proxied,
          { code: 'media_unreadable', message: UNREADABLE },
        );
        assert.equal(
          photoLine(proxyLog)['stage'],
          'signature',
          `${name}, the proxy: no loader sees it`,
        );

        const r2 = makeR2Stub();
        const log = makeLogCapture();
        const key = landed(r2, 'owner-avatar', OWNER_SCOPE, { type: 'image/jpeg', bytes });
        const res = await register(r2, { purpose: 'owner-avatar', key, log });
        await assertRefused(res, r2, { code: 'media_unreadable', message: UNREADABLE });
        assert.equal(
          photoLine(log)['stage'],
          'signature',
          `${name}, registered: no loader sees it`,
        );
      }

      const r2 = makeR2Stub();
      const asHeic = await upload(r2, { query: REPORT_PHOTO, type: 'image/heic', bytes: jpeg });
      assert.equal(asHeic.statusCode, 201, asHeic.body);
      const stored = theStored(r2);
      assert.deepEqual([stored.contentType, stored.key.slice(-4)], ['image/jpeg', '.jpg']);
      assert.equal((await rowsMade()).rows[0]?.content_type, 'image/jpeg');
      await pool.query(`DELETE FROM media_assets WHERE id = $1`, [asHeic.json<MediaWire>().id]);

      const proxied = makeR2Stub();
      const asVideo = await upload(proxied, {
        query: REPORT_VIDEO,
        type: 'video/mp4',
        bytes: jpeg,
      });
      await assertRefused(asVideo, proxied, { code: 'media_unreadable', message: UNREADABLE });
      const signed = makeR2Stub();
      const key = landed(signed, 'message-attachment', OWNER_SCOPE, {
        type: 'video/mp4',
        bytes: HEVC_HEIC,
        ext: '.mp4',
      });
      const registered = await register(signed, { purpose: 'message-attachment', key });
      await assertRefused(registered, signed, { code: 'media_unreadable', message: UNREADABLE });
      assert.deepEqual(
        callsOf(signed, 'getObjectBytes'),
        [],
        'a video is sniffed, never read whole',
      );
    });

    test('PC15b an SVG shaped like a HEIC passes the sniff and is refused before its parser runs, on both roads', async () => {
      const proxied = makeR2Stub();
      const proxyLog = makeLogCapture();
      await assertRefused(
        await upload(proxied, {
          query: REPORT_PHOTO,
          type: 'image/jpeg',
          bytes: SVG_FTYP,
          log: proxyLog,
        }),
        proxied,
        { code: 'media_unreadable', message: UNREADABLE },
      );
      const r2 = makeR2Stub();
      const log = makeLogCapture();
      const key = landed(r2, 'message-attachment', OWNER_SCOPE, {
        type: 'image/jpeg',
        bytes: SVG_FTYP,
      });
      await assertRefused(await register(r2, { purpose: 'message-attachment', key, log }), r2, {
        code: 'media_unreadable',
        message: UNREADABLE,
      });
      for (const line of [photoLine(proxyLog), photoLine(log)]) {
        assert.deepEqual(line, { stage: 'header', format: null, compression: null });
      }
    });

    test('PC15c with the SVG loader let back in, the same file is still refused, by its format', async () => {
      const r2 = makeR2Stub();
      const log = makeLogCapture();
      sharp.unblock({ operation: ['VipsForeignLoadSvg'] });
      try {
        await assertRefused(
          await upload(r2, { query: REPORT_PHOTO, type: 'image/jpeg', bytes: SVG_FTYP, log }),
          r2,
          { code: 'media_unreadable', message: UNREADABLE },
        );
      } finally {
        sharp.block({ operation: ['VipsForeignLoadSvg'] });
      }
      assert.deepEqual(photoLine(log), { stage: 'format', format: 'svg', compression: null });
    });

    test('PC16 a 48-megapixel photo is 201; one over 64 megapixels is 422, and the worker makes no copies of one already stored', async () => {
      const drawn = async (width: number, height: number) =>
        sharp({ create: { width, height, channels: 3, background: { r: 30, g: 120, b: 200 } } })
          .jpeg()
          .toBuffer();
      const inside = await drawn(8064, 6048);
      const over = await drawn(8300, 8300);

      const kept = makeR2Stub();
      const ok = await upload(kept, { query: REPORT_PHOTO, type: 'image/jpeg', bytes: inside });
      assert.equal(ok.statusCode, 201, ok.body);
      await pool.query(`DELETE FROM media_assets WHERE id = $1`, [ok.json<MediaWire>().id]);

      const r2 = makeR2Stub();
      const log = makeLogCapture();
      const res = await upload(r2, { query: REPORT_PHOTO, type: 'image/jpeg', bytes: over, log });
      await assertRefused(res, r2, { code: 'media_unreadable', message: UNREADABLE });
      assert.equal(photoLine(log)['stage'], 'header', 'refused before a pixel is read');

      // A row from before this change, whose original is over the limit.
      const old = makeR2Stub();
      const key = landed(old, 'owner-avatar', OWNER_SCOPE, { type: 'image/jpeg', bytes: over });
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO media_assets (owner_id, kind, purpose, object_key, content_type, bytes, created_by)
       VALUES ($1, 'image', 'owner-avatar', $2, 'image/jpeg', $3, 'owner') RETURNING id`,
        [FIXTURE_IDS.ownerId, key, over.byteLength],
      );
      const id = rows[0]?.id;
      await pool.query(`INSERT INTO media_derivative_jobs (media_asset_id) VALUES ($1)`, [id]);
      const tick = await runMediaDerivativesOnce({ r2: old, limit: 20 });
      const mine = tick.results.find((r) => r.mediaAssetId === id);
      assert.deepEqual([mine?.outcome, callsOf(old, 'putObjectBytes').length], ['failed-other', 0]);
      assert.match(mine?.error ?? '', /pixel limit/);
    });

    test('PC17 a type with a parameter or capitals is the same type; its bytes are still checked', async () => {
      const jpeg = await tinyJpeg();
      const r2 = makeR2Stub();
      const type = 'Image/JPEG; charset=binary';
      const ok = await upload(r2, { query: REPORT_PHOTO, type, bytes: jpeg });
      assert.equal(ok.statusCode, 201, ok.body);
      await pool.query(`DELETE FROM media_assets WHERE id = $1`, [ok.json<MediaWire>().id]);
      const page = makeR2Stub();
      await assertRefused(await upload(page, { query: REPORT_PHOTO, type, bytes: HTML }), page, {
        code: 'media_unreadable',
      });

      const signed = makeR2Stub();
      const key = landed(signed, 'owner-avatar', OWNER_SCOPE, {
        type: 'image/jpeg;x=1',
        bytes: jpeg,
      });
      const res = await register(signed, { purpose: 'owner-avatar', key });
      assert.equal(res.statusCode, 201, res.body);
    });

    test('PC18 a key outside the caller’s own purpose and scope is 400, before any store call', async () => {
      const other = randomUUID();
      const jpeg = await tinyJpeg();
      const cases: Array<[string, Omit<RegisterArgs, 'key'>, string]> = [
        [
          'another family’s key',
          { purpose: 'owner-avatar' },
          `owner-avatar/owner-${other}/${randomUUID()}.jpg`,
        ],
        [
          'another staffer’s key',
          {
            principal: FIXTURE_STAFF_PRINCIPAL,
            purpose: 'report-photo',
            reportId: FIXTURE_IDS.reportFoundationId,
          },
          `report-photo/staff-${other}/${randomUUID()}.jpg`,
        ],
        [
          'her own key for another purpose',
          { purpose: 'message-attachment' },
          `owner-avatar/${OWNER_SCOPE}/${randomUUID()}.jpg`,
        ],
        [
          'a path below her own',
          { purpose: 'owner-avatar' },
          `owner-avatar/${OWNER_SCOPE}/../x/${randomUUID()}.jpg`,
        ],
        ['her own folder alone', { purpose: 'owner-avatar' }, `owner-avatar/${OWNER_SCOPE}/`],
      ];
      for (const [name, args, key] of cases) {
        const r2 = makeR2Stub();
        r2.seedObject({ key, contentType: 'image/jpeg', bytes: jpeg });
        const res = await register(r2, { ...args, key });
        const got = errorOf(res);
        assert.deepEqual([got.status, got.code], [400, 'bad_request'], `${name}: ${res.body}`);
        assert.ok(!got.message.includes(key), 'the answer does not repeat the key');
        assert.deepEqual(r2.calls, [], `${name}: no store call`);
      }
      assert.deepEqual(await rowsMade(), { rows: [], jobs: 0 });
    });
  },
);
