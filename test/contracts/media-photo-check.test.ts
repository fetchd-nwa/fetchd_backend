import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, before, describe, mock, test } from 'node:test';
import { crc32 } from 'node:zlib';
import type { LightMyRequestResponse } from 'fastify';
import sharp from 'sharp';
import { API_ERROR_CODES, API_ERROR_STATUS, type MediaWire } from '../../src/contracts/wire.js';
import { pool } from '../../src/db/pool.js';
import { cleanPhoto } from '../../src/lib/imageCheck.js';
import { MAX_UPLOAD_BYTES } from '../../src/lib/mediaKeys.js';
import { registerUploadsSignRoute } from '../../src/routes/uploadsSign.js';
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
import {
  OWNER_SCOPE,
  REPORT_PHOTO,
  REPORT_VIDEO,
  STAFF_SCOPE,
  landed,
  register,
  sharpMethods,
  upload,
  type RegisterArgs,
} from './_photoRoads.js';
import { makeR2Stub, type R2Stub } from './_r2Stub.js';

/**
 * O-HEIC part 2 (designs/o-heic.md §2, §4.1, §10; wire 9.3.0-pre.20): the server opens every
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
 * client's own bound (R1), `media-store-errors.test.ts` what its failures say, `uploads-sign.test.ts`
 * the refusals at sign (SG1, SG2), and `media-photo-turns.test.ts` how many photos open at once.
 */

registerFixtureHooks();

const UNREADABLE = "This photo couldn't be opened, so it wasn't saved.";
const VIDEO_UNREADABLE = "This video couldn't be opened, so it wasn't saved.";
const TOO_LARGE = "This file is over 25 MB, so it wasn't saved.";

const fixture = (name: string): Buffer =>
  readFileSync(new URL(`../fixtures/media/${name}`, import.meta.url));
const HEVC_HEIC = fixture('hevc.heic');
const AV1_AVIF = fixture('av1.avif');
/** An SVG whose bytes 4–11 read `ftypheic`, so the 16-byte sniff passes it (hcr95's file, D2). */
const SVG_FTYP = fixture('svg-ftyp.jpg');
/** A whole JPEG with a fault every viewer draws through (Revision 2b point 1). */
const WARNED_JPEG = fixture('warn-sos-params.jpg');
/** 1,066 bytes that would open to 8192×8192: 1.47 GB in the decoder. */
const FLAT_AVIF = fixture('flat-8192.avif');
const HTML = Buffer.from('<!doctype html><html><body>not a photo</body></html>\n');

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

/** A 64×48 picture whose left half is see-through and whose right half is solid orange. */
function halfClear(): sharp.Sharp {
  const pixels = Buffer.alloc(64 * 48 * 4);
  for (let i = 0; i < 64 * 48; i += 1) {
    pixels.set(i % 64 < 32 ? [0, 0, 0, 0] : [200, 120, 40, 255], i * 4);
  }
  return sharp(pixels, { raw: { width: 64, height: 48, channels: 4 } });
}

/** One pixel of a stored photo, in its own channels. */
async function pixel(bytes: Uint8Array, x: number, y: number): Promise<number[]> {
  const { data, info } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true });
  const at = (y * info.width + x) * info.channels;
  return [...data.subarray(at, at + info.channels)];
}

/**
 * A small flat picture whose header says it is `width`×`height`: what the pixel limits read. Its
 * pixels are not all there, so a test that sends one stands in for the decode.
 */
async function saying(
  kind:
    | 'jpeg'
    | 'progressive-jpeg'
    | 'progressive-cmyk'
    | 'png'
    | 'png-alpha'
    | 'png-16'
    | 'interlaced-png'
    | 'webp'
    | 'webp-alpha',
  width: number,
  height: number,
): Promise<Buffer> {
  const flat = sharp({
    create: { width: 64, height: 48, channels: 3, background: { r: 30, g: 120, b: 200 } },
  });
  if (kind === 'progressive-cmyk') flat.toColourspace('cmyk');
  if (kind.endsWith('-alpha')) flat.ensureAlpha(0.5);
  if (kind === 'png-16') flat.toColourspace('rgb16');
  if (kind === 'jpeg' || kind.startsWith('progressive')) {
    const progressive = kind !== 'jpeg';
    const jpeg = await flat.jpeg({ progressive }).toBuffer();
    // The frame header, SOF2 or SOF0: length, depth, height, width.
    const frame = jpeg.indexOf(Buffer.from([0xff, progressive ? 0xc2 : 0xc0]));
    jpeg.writeUInt16BE(height, frame + 5);
    jpeg.writeUInt16BE(width, frame + 7);
    return jpeg;
  }
  if (!kind.startsWith('webp')) {
    const png = await flat.png({ progressive: kind === 'interlaced-png' }).toBuffer();
    png.writeUInt32BE(width, 16);
    png.writeUInt32BE(height, 20);
    png.writeUInt32BE(crc32(png.subarray(12, 29)), 29);
    return png;
  }
  const webp = await flat.webp().toBuffer();
  if (kind === 'webp-alpha') {
    // Its first chunk is the canvas: each side less one, in 24 bits.
    assert.equal(webp.toString('latin1', 12, 16), 'VP8X', 'instrument: the canvas');
    webp.writeUIntLE(width - 1, 24, 3);
    webp.writeUIntLE(height - 1, 27, 3);
  }
  const frame = webp.indexOf('VP8 ');
  assert.ok(frame >= 12, 'instrument: the lossy header');
  webp.writeUInt16LE(width, frame + 14);
  webp.writeUInt16LE(height, frame + 16);
  return webp;
}

/** One JPEG segment: its marker, its length, its body. */
function segment(marker: number, body: Buffer): Buffer {
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(body.byteLength + 2, 2);
  return Buffer.concat([head, body]);
}

/** `jpeg` with `parts` put in straight after its start marker. */
function withParts(jpeg: Buffer, parts: Buffer[]): Buffer {
  return Buffer.concat([jpeg.subarray(0, 2), ...parts, jpeg.subarray(2)]);
}

const APP1 = segment(0xe1, Buffer.from('A'));

/**
 * An 8×8 gray JPEG of `scans` scans, each legal and empty: one for the block's average, then one a
 * coefficient, from its highest bit down.
 */
function scanned(scans: number): Buffer {
  const one = [1, ...Array<number>(15).fill(0), 0]; // a code table of one code, for "nothing here"
  const parts = [
    Buffer.from('ffd8', 'hex'),
    segment(0xdb, Buffer.from([0, ...Array<number>(64).fill(1)])),
    segment(0xc2, Buffer.from([8, 0, 8, 0, 8, 1, 1, 0x11, 0])),
    segment(0xc4, Buffer.from([0x00, ...one, 0x10, ...one])),
  ];
  const empty = Buffer.from([0x7f]);
  parts.push(segment(0xda, Buffer.from([1, 1, 0, 0, 0, 0])), empty);
  for (let i = 0; i < scans - 1; i += 1) {
    const [at, low] = [1 + (i % 63), 13 - Math.floor(i / 63)];
    const bits = low === 13 ? low : ((low + 1) << 4) | low;
    parts.push(segment(0xda, Buffer.from([1, 1, 0, at, at, bits])), empty);
  }
  return Buffer.concat([...parts, Buffer.from('ffd9', 'hex')]);
}

/** One WebP chunk: its name, its length, its body, and a byte more after an odd one. */
function chunk(name: string, body: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(8);
  head.write(name, 'latin1');
  head.writeUInt32LE(body.byteLength, 4);
  return Buffer.concat([head, body, Buffer.alloc(body.byteLength % 2)]);
}

/** A WebP of these chunks. */
function riff(...chunks: Buffer[]): Buffer {
  return chunk('RIFF', Buffer.concat([Buffer.from('WEBP'), ...chunks]));
}

/** The picture chunk of a 1×1 WebP, and an animation's start and one frame made of it. */
async function tinyFrame(): Promise<{ picture: Buffer; start: Buffer[]; frame: Buffer }> {
  const still = await sharp({ create: { width: 1, height: 1, channels: 3, background: '#c86432' } })
    .webp({ lossless: true })
    .toBuffer();
  const picture = still.subarray(12);
  return {
    picture,
    start: [
      chunk('VP8X', Buffer.from([2, ...Array<number>(9).fill(0)])),
      chunk('ANIM', Buffer.alloc(6)),
    ],
    frame: chunk('ANMF', Buffer.concat([Buffer.alloc(16), picture])),
  };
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
        assert.deepEqual(photoLine(log), { stage: 'signature', format: null, compression: null });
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

    test('PC4b a whole JPEG the decoder only warns about, one every viewer draws, is 201 on both roads', async () => {
      await assert.rejects(
        sharp(WARNED_JPEG).raw().toBuffer(),
        /Invalid SOS parameters/,
        'instrument: sharp by default refuses it',
      );
      const proxied = makeR2Stub();
      const sent = await upload(proxied, {
        query: REPORT_PHOTO,
        type: 'image/jpeg',
        bytes: WARNED_JPEG,
      });
      assert.equal(sent.statusCode, 201, sent.body);
      assert.equal((await facts(theStored(proxied).bytes))['size'], '64x48');

      const r2 = makeR2Stub();
      const key = landed(r2, 'message-attachment', OWNER_SCOPE, {
        type: 'image/jpeg',
        bytes: WARNED_JPEG,
      });
      const registered = await register(r2, { purpose: 'message-attachment', key });
      assert.equal(registered.statusCode, 201, registered.body);
    });

    test('PC5 no HEIF is opened, an AVIF or one that names itself a HEIC included: 422 by its signature, sharp not called, the line naming its brand, on both roads', async () => {
      /** A HEIF with another major brand written over its own; the brands after it stay. */
      const calledA = (brand: string, of = AV1_AVIF): Buffer => {
        const bytes = Buffer.from(of);
        bytes.write(brand, 8, 'latin1');
        return bytes;
      };
      const lie = sharp(calledA('heic'));
      assert.equal((await lie.metadata()).compression, 'hevc', 'instrument: the name is believed');
      assert.ok((await lie.jpeg().toBuffer()).byteLength > 0, 'instrument: and it still decodes');

      const brands = 'heic heix heim heis hevc hevx hevm hevs mif1 msf1 avif avis'.split(' ');
      const files: Array<[name: string, bytes: Buffer, says: string]> = [
        ...brands.flatMap(
          (brand): Array<[string, Buffer, string]> => [
            [`an AVIF called ${brand}`, calledA(brand), `HEIF, brand ${brand}`],
            [`a HEIC called ${brand}`, calledA(brand, HEVC_HEIC), `HEIF, brand ${brand}`],
          ],
        ),
        ['an AVIF of 1,066 bytes, 8192×8192', FLAT_AVIF, 'HEIF, brand avif'],
        // Any other major brand is no photo, a HEIF one after it or not, and is not repeated.
        ['a HEIC called mp42', calledA('mp42', HEVC_HEIC), 'no photo signature'],
        ['an AVIF called miaf', calledA('miaf'), 'no photo signature'],
        [
          'an mp4',
          Buffer.from('\0\0\0\x18ftypmp42\0\0\0\0mp42isom', 'latin1'),
          'no photo signature',
        ],
        ['a mov', Buffer.from('\0\0\0\x14ftypqt  \0\0\0\0qt  ', 'latin1'), 'no photo signature'],
      ];
      // Stands in for the decode, so a refusal that broke would fail here and not take 1.5 GB first.
      const copy = await tinyJpeg();
      const decode = mock.method(sharpMethods, 'toBuffer', async () => copy);
      const header = mock.method(sharpMethods, 'metadata');
      const calls = () => decode.mock.callCount() + header.mock.callCount();
      const got: unknown[] = [];
      try {
        for (const [name, bytes] of files) {
          const proxied = makeR2Stub();
          const landedIn = makeR2Stub();
          const key = landed(landedIn, 'message-attachment', OWNER_SCOPE, {
            type: 'image/heif',
            bytes,
            ext: '.heif',
          });
          const roads = [
            [
              proxied,
              (log: LogCapture) =>
                upload(proxied, { query: REPORT_PHOTO, type: 'image/heif', bytes, log }),
            ],
            [
              landedIn,
              (log: LogCapture) => register(landedIn, { purpose: 'message-attachment', key, log }),
            ],
          ] as const;
          for (const [r2, send] of roads) {
            const log = makeLogCapture();
            const before = calls();
            const { status, message } = errorOf(await send(log));
            const refusal = log.lines.find((l) => l['photoCheck'] !== undefined);
            got.push([
              name,
              status,
              message,
              refusal?.['stage'] ?? null,
              refusal?.['err'],
              calls() - before,
              callsOf(r2, 'putObjectBytes').length,
            ]);
          }
        }
      } finally {
        decode.mock.restore();
        header.mock.restore();
      }
      const refused = (name: string, says: string) => [
        name,
        422,
        UNREADABLE,
        'signature',
        `Error: ${says}`,
        0,
        0,
      ];
      assert.deepEqual(
        got,
        files.flatMap(([name, , says]) => [refused(name, says), refused(name, says)]),
      );
      assert.deepEqual(await rowsMade(), { rows: [], jobs: 0 }, 'no row, no job');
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
      assert.equal(photoLine(log)['stage'], 'signature');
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

    test('PC12b a WebP with transparency is stored as a PNG, still see-through', async () => {
      const r2 = makeR2Stub();
      const res = await upload(r2, {
        query: REPORT_PHOTO,
        type: 'image/webp',
        bytes: await halfClear().webp({ lossless: true }).toBuffer(),
      });
      assert.equal(res.statusCode, 201, res.body);
      const stored = theStored(r2);
      assert.deepEqual([stored.contentType, stored.key.slice(-4)], ['image/png', '.png']);
      assert.equal((await pixel(stored.bytes, 8, 24))[3], 0, 'see-through on the left');
      assert.equal((await pixel(stored.bytes, 56, 24))[3], 255, 'solid on the right');
    });

    test('PC12c a clean PNG over the cap is stored as a JPEG on white instead: 201 on both roads', async () => {
      const bytes = await halfClear().webp({ lossless: true }).toBuffer();
      const check = async (stored: R2Stub['objects'], key: string) => {
        const object = stored.get(key);
        assert.ok(object !== undefined, `the copy is a .jpg: ${[...stored.keys()].join(', ')}`);
        const { format, size } = await facts(object.bytes);
        assert.deepEqual([object.contentType, format, size], ['image/jpeg', 'jpeg', '64x48']);
        const clear = await pixel(object.bytes, 8, 24);
        const solid = await pixel(object.bytes, 56, 24);
        assert.ok(Math.min(...clear) >= 250, `white where it was see-through: ${clear.join()}`);
        assert.ok(
          Math.abs((solid[0] ?? 0) - 200) < 8,
          `orange where it was solid: ${solid.join()}`,
        );
        const row = (await rowsMade()).rows.at(-1);
        assert.deepEqual(
          [row?.object_key, row?.content_type, row?.bytes],
          [key, 'image/jpeg', object.bytes.byteLength],
        );
      };

      const r2 = makeR2Stub();
      const key = landed(r2, 'owner-avatar', OWNER_SCOPE, {
        type: 'image/webp',
        bytes,
        ext: '.webp',
      });
      const registered = await register(r2, { purpose: 'owner-avatar', key, maxCleanPngBytes: 50 });
      assert.equal(registered.statusCode, 201, registered.body);
      await check(r2.objects, key.replace(/\.webp$/, '.clean.jpg'));

      const proxied = makeR2Stub();
      const png = await halfClear().png().toBuffer();
      const sent = await upload(proxied, {
        query: REPORT_PHOTO,
        type: 'image/png',
        bytes: png,
        maxCleanPngBytes: 50,
      });
      assert.equal(sent.statusCode, 201, sent.body);
      const stored = theStored(proxied).key;
      assert.match(stored, /\.jpg$/);
      await check(proxied.objects, stored);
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

    test('PC13b the register road: a photo landed under another type: the row and the store both name the copy’s', async () => {
      const r2 = makeR2Stub();
      const key = landed(r2, 'message-attachment', OWNER_SCOPE, {
        type: 'image/heic',
        bytes: await tinyJpeg(),
        ext: '.heic',
      });
      const res = await register(r2, { purpose: 'message-attachment', key });
      assert.equal(res.statusCode, 201, res.body);
      const copy = key.replace(/\.heic$/, '.clean.jpg');
      const row = (await rowsMade()).rows[0];
      assert.deepEqual(
        [row?.object_key, row?.content_type, r2.objects.get(copy)?.contentType],
        [copy, 'image/jpeg', 'image/jpeg'],
      );
    });

    test('PC13c a JPEG copy is quality 90, and written strip by strip: `optimiseCoding` would hold the whole picture', async () => {
      const r2 = makeR2Stub();
      const sent = await tinyJpeg();
      const res = await upload(r2, { query: REPORT_PHOTO, type: 'image/jpeg', bytes: sent });
      assert.equal(res.statusCode, 201, res.body);
      const want = await sharp(sent).jpeg({ quality: 90, optimiseCoding: false }).toBuffer();
      const [copy] = r2.objects.values();
      assert.ok(want.equals(copy?.bytes ?? Buffer.alloc(0)), 'byte for byte');
    });

    test('PC14 more than 25 MB landed, a photo, a video or neither: 422 media_too_large, never read', async () => {
      const big = padded(await tinyJpeg(), MAX_UPLOAD_BYTES + 1);
      for (const [type, ext, bytes] of [
        ['image/jpeg', '.jpg', big],
        ['video/mp4', '.mp4', Buffer.alloc(MAX_UPLOAD_BYTES + 1, 7)],
        // A type no purpose takes, too: the contract answers the size first.
        ['text/html', '.jpg', big],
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

    test('PC14d a photo of exactly 25 MB is 201', async () => {
      const r2 = makeR2Stub();
      const key = landed(r2, 'message-attachment', OWNER_SCOPE, {
        type: 'image/jpeg',
        bytes: padded(await tinyJpeg(), MAX_UPLOAD_BYTES),
      });
      const res = await register(r2, { purpose: 'message-attachment', key });
      assert.equal(res.statusCode, 201, res.body);
    });

    test('PC14c an empty object is 422 media_unreadable in its own kind’s words, never read, one warn line', async () => {
      for (const [type, ext, message] of [
        ['image/jpeg', '.jpg', UNREADABLE],
        ['video/quicktime', '.mov', VIDEO_UNREADABLE],
      ] as const) {
        const r2 = makeR2Stub();
        const log = makeLogCapture();
        const key = landed(r2, 'message-attachment', OWNER_SCOPE, {
          type,
          ext,
          bytes: new Uint8Array(0),
        });
        const res = await register(r2, { purpose: 'message-attachment', key, log });
        await assertRefused(res, r2, { code: 'media_unreadable', message });
        assert.equal(photoLine(log)['stage'], 'empty', type);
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

    test('PC15b an SVG shaped like a HEIC is refused as one, by its signature, on both roads', async () => {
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
        assert.deepEqual(line, { stage: 'signature', format: null, compression: null });
      }
    });

    test('PC15c with the SVG loader let back in, the same file is still refused, and no loader sees it', async () => {
      const r2 = makeR2Stub();
      const log = makeLogCapture();
      const opened = mock.method(sharpMethods, 'metadata');
      sharp.unblock({ operation: ['VipsForeignLoadSvg'] });
      try {
        await assertRefused(
          await upload(r2, { query: REPORT_PHOTO, type: 'image/jpeg', bytes: SVG_FTYP, log }),
          r2,
          { code: 'media_unreadable', message: UNREADABLE },
        );
      } finally {
        sharp.block({ operation: ['VipsForeignLoadSvg'] });
        opened.mock.restore();
      }
      assert.equal(photoLine(log)['stage'], 'signature');
      assert.equal(opened.mock.callCount(), 0, 'sharp never saw it');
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

    test('PC16b the limit is lower for every kind but a plain JPEG: over it, 422 at the header, and no decode starts', async () => {
      const limits: Array<
        [kind: Parameters<typeof saying>[0], type: string, under: number, over: number]
      > = [
        // Heights of a picture 5,000 wide: the last one taken and the first refused.
        ['jpeg', 'image/jpeg', 13421, 13422], // 8192 × 8192 = 67,108,864
        ['progressive-jpeg', 'image/jpeg', 10000, 10001], // 50 million
        ['progressive-cmyk', 'image/jpeg', 8000, 8001], // 40 million
        ['png', 'image/png', 5000, 5001], // 25 million, every PNG
        ['png-alpha', 'image/png', 5000, 5001],
        ['png-16', 'image/png', 5000, 5001],
        ['interlaced-png', 'image/png', 5000, 5001],
        ['webp', 'image/webp', 5000, 5001],
        ['webp-alpha', 'image/webp', 3000, 3001], // 15 million
      ];
      const files: Array<[name: string, type: string, bytes: Buffer, taken: boolean]> = [];
      for (const [kind, type, under, over] of limits) {
        files.push([`${kind} 5000×${under}`, type, await saying(kind, 5000, under), true]);
        files.push([`${kind} 5000×${over}`, type, await saying(kind, 5000, over), false]);
      }
      // Stands in for the decode, so a limit that broke would fail here and not take 1.5 GB first.
      const copy = await tinyJpeg();
      const decode = mock.method(sharpMethods, 'toBuffer', async () => copy);
      const got: unknown[] = [];
      try {
        for (const [name, type, bytes] of files) {
          const log = makeLogCapture();
          const decodes = decode.mock.callCount();
          const res = await upload(makeR2Stub(), { query: REPORT_PHOTO, type, bytes, log });
          const refusal = log.lines.find((l) => l['photoCheck'] !== undefined);
          const decoded = decode.mock.callCount() - decodes;
          got.push([name, res.statusCode, refusal?.['stage'] ?? null, decoded]);
        }
      } finally {
        decode.mock.restore();
      }
      assert.deepEqual(
        got,
        files.map(([name, , , taken]) => [
          name,
          taken ? 201 : 422,
          // The full limit is sharp's own too, and it refuses first, reading the header.
          taken ? null : name.startsWith('jpeg ') ? 'header' : 'format',
          taken ? 1 : 0,
        ]),
      );
    });

    test('PC16c a very tall picture gets its three copies, inside a WebP’s height; a small one is not enlarged', async () => {
      const copiesOf = async (width: number, height: number): Promise<string[]> => {
        const r2 = makeR2Stub();
        const bytes = await sharp({
          create: { width, height, channels: 3, background: { r: 30, g: 120, b: 200 } },
        })
          .png()
          .toBuffer();
        const res = await upload(r2, { query: REPORT_PHOTO, type: 'image/png', bytes });
        assert.equal(res.statusCode, 201, res.body);
        const id = res.json<MediaWire>().id;
        const tick = await runMediaDerivativesOnce({ r2, limit: 20 });
        const mine = tick.results.find((r) => r.mediaAssetId === id);
        assert.equal(mine?.outcome, 'done', mine?.error);
        const { rows } = await pool.query<{
          derivatives: Array<{ label: string; width: number; height: number }>;
        }>(`SELECT derivatives FROM media_assets WHERE id = $1`, [id]);
        return (rows[0]?.derivatives ?? []).map((d) => `${d.label} ${d.width}x${d.height}`);
      };
      // 17,000 high is over a WebP's 16,383, and no width bound brings a 1,080-wide picture down.
      assert.deepEqual(await copiesOf(1080, 17000), [
        'thumb 200x3148',
        'feed 600x9444',
        'lightbox 1041x16383',
      ]);
      assert.deepEqual(await copiesOf(200, 150), [
        'thumb 200x150',
        'feed 200x150',
        'lightbox 200x150',
      ]);
    });

    test('PC19 a JPEG of more than 1,000 marker segments or 100 scans, and a WebP of more than 10,000 chunks, is 422 before sharp sees a byte, on both roads', async () => {
      const { start, frame } = await tinyFrame();
      const film = riff(...start, ...Array<Buffer>(6000).fill(frame));
      const files: Array<[name: string, type: string, bytes: Buffer, count: RegExp]> = [
        [
          'markers',
          'image/jpeg',
          withParts(await tinyJpeg(), Array<Buffer>(5000).fill(APP1)),
          /50\d\d marker/,
        ],
        ['scans', 'image/jpeg', scanned(101), /101 scans/],
        ['frames', 'image/webp', film, /12002 chunks/],
      ];
      for (const [name, type, bytes, count] of files) {
        const opened = mock.method(sharpMethods, 'metadata');
        try {
          const proxied = makeR2Stub();
          const landedIn = makeR2Stub();
          const key = landed(landedIn, 'message-attachment', OWNER_SCOPE, {
            type,
            bytes,
          });
          const logs = [makeLogCapture(), makeLogCapture()] as const;
          const query = REPORT_PHOTO;
          const sent = [
            [proxied, await upload(proxied, { query, type, bytes, log: logs[0] })],
            [
              landedIn,
              await register(landedIn, { purpose: 'message-attachment', key, log: logs[1] }),
            ],
          ] as const;
          for (const [r2, res] of sent) {
            await assertRefused(res, r2, { code: 'media_unreadable', message: UNREADABLE });
          }
          for (const log of logs) {
            assert.deepEqual(photoLine(log), {
              stage: 'structure',
              format: null,
              compression: null,
            });
            const line = log.lines.find((l) => l['photoCheck'] !== undefined);
            assert.match(String(line?.['err']), count, `${name}: the line gives the count`);
          }
          assert.equal(opened.mock.callCount(), 0, `${name}: sharp never saw it`);
        } finally {
          opened.mock.restore();
        }
      }
    });

    test('PC19b the two limits to the one, what a count reads and what it does not, and the most a real photo has', async () => {
      const jpeg = await tinyJpeg();
      // Its own segments, to its one scan: each says how long it is.
      let own = 1;
      for (let at = 2; jpeg[at + 1] !== 0xda; at += 2 + jpeg.readUInt16BE(at + 2)) own += 1;
      const plus = (n: number) => Array<Buffer>(n).fill(APP1);
      const [full, over] = [plus(1000 - own), plus(1001 - own)];
      const many = plus(1200);
      const icc = (await sharp(await phoneJpeg()).metadata()).icc;
      assert.ok(icc !== undefined && icc.byteLength > 255, 'instrument: a profile to cut in 255');
      const slice = Math.ceil(icc.byteLength / 255);
      const profile = Array.from({ length: 255 }, (_, i) => {
        const part = icc.subarray(Math.min(i * slice, icc.byteLength - 255 + i));
        const to = i === 254 ? part.byteLength : Math.min(slice, part.byteLength - (254 - i));
        const head = Buffer.from([...Buffer.from('ICC_PROFILE\0'), i + 1, 255]);
        return segment(0xe2, Buffer.concat([head, part.subarray(0, to)]));
      });
      const depth = Array.from({ length: 200 }, (_, i) => {
        const head = Buffer.from(`http://ns.adobe.com/xmp/extension/\0${'0'.repeat(32)}`);
        const place = Buffer.alloc(8);
        place.writeUInt32BE(200 * 100, 0);
        place.writeUInt32BE(i * 100, 4);
        return segment(0xe1, Buffer.concat([head, place, Buffer.alloc(100, 65)]));
      });
      const inScan = (...parts: Buffer[]) =>
        Buffer.concat([jpeg.subarray(0, -2), ...parts, jpeg.subarray(-2)]);
      // Skipping what the last one says would jump the 1,200 behind it; the decoder reads them.
      const lengthOf = (n: number) => Buffer.from([0xff, 0xe1, n >> 8, n & 255]);

      const files: Array<[name: string, bytes: Buffer, stage: string | null]> = [
        ['1,000 segments', withParts(jpeg, full), null],
        ['1,001 segments', withParts(jpeg, over), 'structure'],
        ['100 scans', scanned(100), null],
        ['101 scans', scanned(101), 'structure'],
        ['a progressive JPEG', await sharp(jpeg).jpeg({ progressive: true }).toBuffer(), null],
        ['a profile in 255 parts', withParts(jpeg, profile), null],
        ['a depth photo, XMP in 200 parts', withParts(jpeg, depth), null],
        // Data, not segments: what follows each would read as a length of 2.
        ['5,000 FF00 in the scan', inScan(Buffer.alloc(20_000, 'ff000002', 'hex')), null],
        ['5,000 restarts', inScan(Buffer.alloc(20_000, 'ffd00002', 'hex')), null],
        ['a second picture after the end', Buffer.concat([jpeg, ...many]), null],
        // Shapes that would hide segments from a count that reads less than the decoder does.
        ['1,200 after a length of 0', withParts(jpeg, [lengthOf(0), ...many]), 'structure'],
        ['1,200 after a length of 1', withParts(jpeg, [lengthOf(1), ...many]), 'structure'],
        [
          '1,200 after stray bytes',
          withParts(jpeg, [APP1, Buffer.from('abc'), ...many]),
          'structure',
        ],
        ['1,200 with fill bytes', withParts(jpeg, [Buffer.alloc(99, 255), ...many]), 'structure'],
        ['1,200 behind the scan', inScan(...many), 'structure'],
        [
          '1,200 after a marker with no length',
          inScan(Buffer.from('ff01ffff', 'hex'), ...many),
          'structure',
        ],
        // Cut or lying: sharp decides, as it did.
        ['cut inside a length', withParts(jpeg, full).subarray(0, 2 + 5 * 9 + 3), 'header'],
        ['a length past the end', withParts(jpeg, [lengthOf(0xffff)]), 'header'],
        ['cut at half', jpeg.subarray(0, jpeg.byteLength >> 1), 'header'],
      ];
      const got = [];
      for (const [name, bytes] of files) {
        const stages: unknown[] = [];
        const log = { warn: (line: Record<string, unknown>) => void stages.push(line['stage']) };
        const took = await cleanPhoto(bytes, { log }).then(
          () => null,
          () => 'refused',
        );
        assert.equal(stages.length, took === null ? 0 : 1, `${name}: one line for a refusal`);
        got.push([name, stages[0] ?? null]);
      }
      assert.deepEqual(
        got,
        files.map(([name, , stage]) => [name, stage]),
      );
    });

    test('PC19c a WebP’s limit to the one, frames’ own chunks counted, and what a real one has', async () => {
      const { picture, start, frame } = await tinyFrame();
      const none = chunk('none');
      const many = Array<Buffer>(10_001).fill(none);
      const frames = (n: number) => Array<Buffer>(n).fill(frame);
      const drawn = halfClear();
      const flat = sharp(await phoneJpeg()).keepMetadata();
      // 300 frames, each another color.
      const pixels = Buffer.alloc(300 * 16 * 12 * 3, 0);
      for (let i = 0; i < pixels.byteLength; i += 1) pixels[i] = (Math.floor(i / 576) * 37) % 256;
      const film = await sharp(pixels, {
        raw: { width: 16, height: 12 * 300, channels: 3, pageHeight: 12 },
      })
        .webp()
        .toBuffer();
      assert.equal((await sharp(film).metadata()).pages, 300, 'instrument: 300 frames');
      const canvas = chunk('VP8X', Buffer.alloc(10));
      /** `bytes` with a chunk length written over its own. */
      const saying = (bytes: Buffer, length: number) => {
        const lie = Buffer.from(bytes);
        lie.writeUInt32LE(length, 4);
        return lie;
      };

      const files: Array<[name: string, bytes: Buffer, stage: string | null]> = [
        ['lossy', await flat.clone().webp().toBuffer(), null], // its profile, EXIF and XMP kept
        ['lossless', await flat.clone().webp({ lossless: true }).toBuffer(), null],
        ['lossy, see-through', await drawn.clone().webp().toBuffer(), null],
        ['lossless, see-through', await drawn.clone().webp({ lossless: true }).toBuffer(), null],
        ['an animation of 300 frames', film, null],
        ['10,000 chunks', riff(...start, ...frames(4999)), null],
        ['10,001 chunks', riff(...start, ...frames(4999), none), 'structure'],
        ['10,000 in a still', riff(canvas, picture, ...many.slice(3)), null],
        ['10,001 in a still', riff(canvas, picture, ...many.slice(2)), 'structure'],
        // What lies behind the end the file gives itself is never read.
        ['zeros behind the end', Buffer.concat([riff(picture), Buffer.alloc(100_000)]), null],
        // Shapes that would hide chunks from a count that reads less than the decoder does.
        [
          'hidden inside one frame',
          riff(...start, chunk('ANMF', Buffer.concat([Buffer.alloc(16), picture, ...many]))),
          'structure',
        ],
        [
          'behind an odd length',
          riff(canvas, picture, chunk('odd ', APP1.subarray(1, 4)), ...many),
          'structure',
        ],
        ['behind a frame that says 0', riff(...start, saying(frame, 0), ...many), 'structure'],
        // Cut or lying: sharp decides, as it did.
        ['a length past the end', riff(canvas, saying(none, 0xffffffff), ...many), 'header'],
        ['cut inside a chunk’s head', film.subarray(0, film.byteLength - 5), 'header'],
        ['nothing after WEBP', Buffer.from('RIFF\x04\0\0\0WEBP'), 'header'],
        ['a file that says it is empty', saying(film, 0), 'header'],
      ];
      const got = [];
      for (const [name, bytes] of files) {
        let stage: unknown = null;
        const log = { warn: (line: Record<string, unknown>) => void (stage = line['stage']) };
        await cleanPhoto(bytes, { log }).catch(() => undefined);
        got.push([name, stage]);
      }
      assert.deepEqual(
        got,
        files.map(([name, , stage]) => [name, stage]),
      );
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

    test('PC17b a file name in a type’s parameters reaches no log line and no row: sign, a photo, a video, both roads', async () => {
      const log = makeLogCapture();
      const { app, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL, log);
      registerUploadsSignRoute(app, { authenticate, r2: makeR2Stub() });
      const sign = async (purpose: string, byte_size: number): Promise<number> => {
        const content_type = 'image/jpeg; name="Waffles.jpg"';
        const payload = { purpose, content_type, byte_size };
        return (await app.inject({ method: 'POST', url: '/uploads/sign', payload })).statusCode;
      };
      // Signed; refused for its size, its type and its shape: each writes a line.
      assert.deepEqual(
        [
          await sign('dog-profile', 100),
          await sign('dog-profile', MAX_UPLOAD_BYTES + 1),
          await sign('report-video', 100),
          await sign('dog-profile', 0),
        ],
        [200, 422, 400, 400],
      );
      assert.deepEqual(
        log.lines.filter((l) => l['uploadCheck'] !== undefined).map((l) => l['contentType']),
        ['image/jpeg', 'image/jpeg', 'image/jpeg'],
      );

      const r2 = makeR2Stub();
      const jpeg = landed(r2, 'message-attachment', OWNER_SCOPE, {
        type: 'image/jpeg; name="Waffles.jpg"',
        bytes: await tinyJpeg(),
      });
      const mov = landed(r2, 'message-attachment', OWNER_SCOPE, {
        type: 'Video/QuickTime; name="Waffles.mov"',
        bytes: Buffer.alloc(4096, 7),
        ext: '.mov',
      });
      for (const key of [jpeg, mov]) {
        const res = await register(r2, { purpose: 'message-attachment', key, log });
        assert.equal(res.statusCode, 201, res.body);
      }
      const proxied = makeR2Stub();
      const sent = await upload(proxied, {
        query: REPORT_VIDEO,
        type: 'Video/MP4; name="Waffles.mp4"',
        bytes: Buffer.alloc(4096, 7),
        log,
      });
      assert.equal(sent.statusCode, 201, sent.body);
      assert.equal(theStored(proxied).contentType, 'video/mp4', 'nor the store');
      assert.deepEqual(
        (await rowsMade()).rows.map((r) => r.content_type),
        ['image/jpeg', 'video/quicktime', 'video/mp4'],
      );
      assert.ok(log.lines.length > 0 && !JSON.stringify(log.lines).includes('Waffles'));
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
