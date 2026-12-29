import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, afterEach, before, beforeEach, describe, mock, test } from 'node:test';
import { S3Client } from '@aws-sdk/client-s3';
import { pool } from '../../src/db/pool.js';
import { photoTurns } from '../../src/lib/photoTurns.js';
import { defaultR2Client } from '../../src/lib/r2.js';
import { runMediaDerivativesOnce } from '../../src/workers/mediaDerivatives.js';
import { FIXTURE_IDS } from './_fixture.js';
import {
  FIXTURE_OWNER_PRINCIPAL,
  FIXTURE_STAFF_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  makeLogCapture,
  registerFixtureHooks,
} from './_harness.js';
import { tinyJpeg } from './_photoBytes.js';
import { OWNER_SCOPE, REPORT_PHOTO, mediaApp, statusOf, until } from './_photoRoads.js';

/**
 * O-HEIC, Revision 2b points 2 and 6 and 2c point 3 (designs/o-heic.md §10): what a failure at the
 * photo store leaves behind, and that every call to it ends. The routes run on the real client (`defaultR2Client`), sent to a small store on
 * this machine that answers as S3 does, naming the object in an error's body (`<Key>`,
 * `<Resource>`). An upload's key holds the family's id, and an error line goes to the pager.
 */

registerFixtureHooks();

/** Answers a request itself (true), or leaves it to the store. */
type Fault = (req: IncomingMessage, res: ServerResponse, key: string) => boolean;

const objects = new Map<string, Buffer>();
let fault: Fault = () => false;
/** The error bodies the store sent, to show that they named the object. */
let errorBodies: string[] = [];
/** The requests the store heard and never answers. */
let unanswered: ServerResponse[] = [];

/** The store takes `method`, whole, and never answers it; `heard` is called each time. */
function silent(method: string, heard: () => unknown = () => undefined): Fault {
  return (req, res) => {
    if (req.method !== method) return false;
    unanswered.push(res);
    heard();
    return true;
  };
}

/** Every cut-off the client asks for, in ms. The test makes it happen, so none is waited out. */
function cutOffs(): Array<{ ms: number; cut: () => void }> {
  const asked: Array<{ ms: number; cut: () => void }> = [];
  mock.method(AbortSignal, 'timeout', (ms: number) => {
    const timer = new AbortController();
    asked.push({ ms, cut: () => timer.abort(new DOMException('timed out', 'TimeoutError')) });
    return timer.signal;
  });
  return asked;
}

function refuse(res: ServerResponse, status: number, code: string, key: string): true {
  const body = `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${code} at the store</Message><Key>${key}</Key><Resource>/bucket/${key}</Resource></Error>`;
  errorBodies.push(body);
  res.writeHead(status, { 'content-type': 'application/xml' }).end(body);
  return true;
}

const server = createServer((req, res) => {
  const path = decodeURIComponent((req.url ?? '').split('?')[0] ?? '');
  const key = path.split('/').slice(2).join('/'); // after the bucket
  const sent: Buffer[] = [];
  req.on('data', (chunk: Buffer) => sent.push(chunk));
  req.on('end', () => {
    // What arrived whole is kept, whatever the answer.
    if (req.method === 'PUT') objects.set(key, Buffer.concat(sent));
    if (fault(req, res, key)) return;
    const object = objects.get(key);
    if (req.method === 'PUT') res.writeHead(200).end();
    else if (object === undefined) refuse(res, 404, 'NoSuchKey', key);
    else {
      res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': object.byteLength });
      res.end(req.method === 'HEAD' ? undefined : object);
    }
  });
});

let local: S3Client;
before(async () => {
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
  local = new S3Client({
    region: 'auto',
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    forcePathStyle: true,
    credentials: { accessKeyId: 'placeholder', secretAccessKey: 'placeholder' },
    maxAttempts: 1,
  });
});
after(() => {
  local.destroy();
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  const send = S3Client.prototype.send;
  mock.method(S3Client.prototype, 'send', (...args: Parameters<typeof send>) =>
    send.apply(local, args),
  );
});
afterEach(() => {
  mock.restoreAll();
  objects.clear();
  errorBodies = [];
  unanswered.forEach((res) => res.destroy());
  unanswered = [];
  fault = () => false;
});

/** Register a photo landed in the store; with the `name` of one sent before, the same request again. */
async function register(name: string = randomUUID(), ext = '.jpg') {
  const log = makeLogCapture();
  const key = `message-attachment/${OWNER_SCOPE}/${name}${ext}`;
  objects.set(key, await tinyJpeg());
  const res = mediaApp(FIXTURE_OWNER_PRINCIPAL, { r2: defaultR2Client }, log).inject({
    method: 'POST',
    url: '/media',
    headers: { 'idempotency-key': name },
    payload: { key, purpose: 'message-attachment' },
  });
  return { status: await statusOf(res), name, log };
}

/** A 500 with one error line, which says `what` failed and names neither the photo nor the family. */
function assertFailedUnnamed(
  { status, name, log }: Awaited<ReturnType<typeof register>>,
  what: string,
): void {
  assert.equal(status, 500, what);
  const text = JSON.stringify(log.lines);
  assert.ok(!text.includes(name), `${what}: no key in any line`);
  assert.ok(!text.includes(FIXTURE_IDS.ownerId), `${what}: nor her id`);
  const errors = log.lines.filter((l) => l['level'] === 50);
  assert.equal(errors.length, 1, what);
  assert.ok(JSON.stringify(errors[0]?.['err']).includes(what), `it says ${what}`);
}

describe('O-HEIC part 2: a failure at the photo store', SKIP_WHEN_NO_DB, () => {
  test('SE0 control: the real client registers a photo through this store', async () => {
    assert.equal((await register()).status, 201);
  });

  test('SE1 a failed read, a failed PUT and an object gone after the HEAD are each a 500 that says what failed and names no key', async () => {
    const faults: Array<[what: string, code: string, fault: Fault]> = [
      [
        'the read',
        'SlowDown',
        (req, res, key) => req.method === 'GET' && refuse(res, 503, 'SlowDown', key),
      ],
      [
        'the PUT of the clean copy',
        'InternalError',
        (req, res, key) => req.method === 'PUT' && refuse(res, 500, 'InternalError', key),
      ],
      [
        'the object, gone after the HEAD',
        'NoSuchKey',
        (req, res, key) => req.method === 'GET' && refuse(res, 404, 'NoSuchKey', key),
      ],
    ];
    for (const [what, code, broken] of faults) {
      fault = broken;
      errorBodies = [];
      const failed = await register();
      assert.equal(failed.status, 500, what);
      assert.ok(errorBodies[0]?.includes(failed.name), 'instrument: the store’s answer named it');
      assertFailedUnnamed(failed, code);
    }
  });

  test('SE2 the staff proxy’s failed PUT names no key either', async () => {
    fault = (req, res, key) => req.method === 'PUT' && refuse(res, 500, 'InternalError', key);
    const log = makeLogCapture();
    const res = await mediaApp(FIXTURE_STAFF_PRINCIPAL, { r2: defaultR2Client }, log).inject({
      method: 'POST',
      url: `/media/upload?${REPORT_PHOTO}`,
      headers: { 'content-type': 'image/jpeg', 'idempotency-key': randomUUID() },
      payload: await tinyJpeg(),
    });
    assert.equal(res.statusCode, 500);
    const text = JSON.stringify(log.lines);
    assert.ok(errorBodies[0]?.includes('report-photo/staff-'), 'instrument');
    assert.ok(!text.includes('report-photo/staff-'), 'no key in any line');
    assert.ok(text.includes('InternalError'), 'it says what failed');
  });

  test('SE3 a store that stops answering does not keep a photo’s turn: the read is cut off at 15 s, before its first byte or part way, a 500', async () => {
    const asked = cutOffs();
    for (const started of [false, true]) {
      fault = silent('GET', () => {
        if (started) unanswered.at(-1)?.writeHead(200, { 'content-length': 1000 }).write('half');
        setTimeout(() => asked.at(-1)?.cut(), 50); // time for the half to arrive
      });
      assert.equal((await register()).status, 500, started ? 'part way' : 'before a byte');
    }
    const headAndRead = [15_000, 15_000]; // the phone's own limit
    assert.deepEqual(
      asked.map(({ ms }) => ms),
      [...headAndRead, ...headAndRead],
    );
    const turn = photoTurns.take(async () => ({ statusCode: 0 }));
    assert.equal(await statusOf(turn), 0, 'the turn is back');
  });

  test('SE4 fifty PUTs the store never answers are each cut off at 30 s, a 500, and the next photo is saved', async () => {
    const asked = cutOffs();
    fault = silent('PUT');
    const fifty = Array.from({ length: 50 }, () => register());
    // The store client's fifty connections: while these wait, no other call can start.
    assert.ok(await until(() => unanswered.length === 50), 'instrument: fifty are open');
    const puts = asked.filter(({ ms }) => ms === 30_000);
    puts.forEach(({ cut }) => cut());
    fault = () => false;
    assert.equal((await register()).status, 201, 'the next photo is saved');
    assert.equal(puts.length, 50);
    for (const failed of await Promise.all(fifty)) assertFailedUnnamed(failed, 'AbortError');
  });

  test('SE5 a PUT that was cut off and did arrive: the same request again is one row and one clean copy', async () => {
    const asked = cutOffs();
    fault = silent('PUT', () => asked.at(-1)?.cut());
    const first = await register();
    assert.equal(first.status, 500);
    const stored = () => [...objects.keys()].filter((key) => key.includes(first.name)).sort();
    const prefix = `message-attachment/${OWNER_SCOPE}/${first.name}`;
    const both = [`${prefix}.clean.jpg`, `${prefix}.jpg`]; // the copy, and what she sent
    assert.deepEqual(stored(), both, 'instrument: the copy arrived');

    fault = () => false;
    for (const time of ['the retry', 'and once more']) {
      assert.equal((await register(first.name)).status, 201, time);
      assert.deepEqual(stored(), both, time);
      const { rows } = await pool.query<{ object_key: string }>(
        `SELECT object_key FROM media_assets WHERE object_key LIKE $1`,
        [`${prefix}%`],
      );
      assert.deepEqual(rows, [{ object_key: both[0] }], time);
    }
  });

  test('SE6 a HEAD the store never answers is cut off at 15 s, a 500: a photo’s and a video’s', async () => {
    for (const ext of ['.jpg', '.mp4']) {
      const asked = cutOffs();
      fault = silent('HEAD', () => asked.at(-1)?.cut());
      assertFailedUnnamed(await register(randomUUID(), ext), 'AbortError');
      assert.deepEqual(
        asked.map(({ ms }) => ms),
        [15_000],
        ext,
      );
    }
  });

  test('SE7 the worker’s read, which asks for no bound, names no key and is cut off at 15 s', async () => {
    const asked = cutOffs();
    const key = `message-attachment/${OWNER_SCOPE}/${randomUUID()}.clean.jpg`;
    const failure = () =>
      statusOf(defaultR2Client.getObjectBytes({ key }).then(() => ({ statusCode: 0 }))).catch(
        (err: unknown) => JSON.stringify(err),
      );
    fault = (_req, res) => refuse(res, 503, 'SlowDown', key);
    const failed = String(await failure());
    assert.ok(failed.includes('SlowDown') && !failed.includes(key), failed);
    fault = silent('GET', () => asked.at(-1)?.cut());
    assert.ok(String(await failure()).includes('AbortError'));
    assert.deepEqual(
      asked.map(({ ms }) => ms),
      [15_000, 15_000],
    );
  });

  // The worker reads its photo in the photos' line (Revision 2d), so a store that stops answering
  // it must not keep the line. It stores its copies after its turn (PT12); that call ends too.
  const stalls: Array<[id: string, what: string, method: 'GET' | 'PUT', ms: number]> = [
    ['SE8', 'read is never answered', 'GET', 15_000],
    ['SE9', 'read stops half way', 'GET', 15_000],
    ['SE10', 'copy is never taken', 'PUT', 30_000],
  ];
  for (const [id, what, method, ms] of stalls) {
    test(`${id} the worker’s ${what}: cut off at ${ms / 1000} s, the job is parked, and the next photo is saved`, async () => {
      const key = `message-attachment/${OWNER_SCOPE}/${randomUUID()}.clean.jpg`;
      const photo = await tinyJpeg();
      objects.set(key, photo);
      const { rows } = await pool.query<{ id: string }>(
        `WITH photo AS (
           INSERT INTO media_assets (owner_id, kind, purpose, object_key, content_type, bytes, created_by)
           VALUES ($1, 'image', 'message-attachment', $2, 'image/jpeg', 1, 'owner') RETURNING id)
         INSERT INTO media_derivative_jobs (media_asset_id) SELECT id FROM photo RETURNING media_asset_id AS id`,
        [FIXTURE_IDS.ownerId, key],
      );
      const asked = cutOffs();
      const cut = () => asked.at(-1)?.cut();
      fault =
        id === 'SE9'
          ? (req, res) => {
              if (req.method !== 'GET') return false;
              res.writeHead(200, { 'content-length': photo.byteLength });
              res.write(photo.subarray(0, photo.byteLength >> 1), () => setTimeout(cut, 50));
              unanswered.push(res);
              return true;
            }
          : silent(method, cut);
      let outcome: string | undefined;
      const tick = runMediaDerivativesOnce({ r2: defaultR2Client, limit: 20 }).then((result) => {
        outcome = result.results.find((job) => job.mediaAssetId === rows[0]?.id)?.outcome;
        return { statusCode: 0 };
      });
      assert.equal(await statusOf(tick), 0, 'the tick ended');
      assert.equal(outcome, 'failed-other');
      assert.equal(asked.at(-1)?.ms, ms);
      fault = () => false;
      assert.equal((await register()).status, 201, 'the next photo is saved');
    });
  }
});
