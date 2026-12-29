import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, afterEach, before, beforeEach, describe, mock, test } from 'node:test';
import { S3Client } from '@aws-sdk/client-s3';
import { photoTurns } from '../../src/lib/photoTurns.js';
import { defaultR2Client } from '../../src/lib/r2.js';
import { FIXTURE_IDS } from './_fixture.js';
import {
  FIXTURE_OWNER_PRINCIPAL,
  FIXTURE_STAFF_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  makeLogCapture,
  registerFixtureHooks,
} from './_harness.js';
import { tinyJpeg } from './_photoBytes.js';
import { OWNER_SCOPE, REPORT_PHOTO, mediaApp, statusOf } from './_photoRoads.js';

/**
 * O-HEIC, Revision 2b points 2 and 6 (designs/o-heic.md §10): what a failure at the photo store
 * leaves behind. The routes run on the real client (`defaultR2Client`), sent to a small store on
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

function refuse(res: ServerResponse, status: number, code: string, key: string): true {
  const body = `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${code} at the store</Message><Key>${key}</Key><Resource>/bucket/${key}</Resource></Error>`;
  errorBodies.push(body);
  res.writeHead(status, { 'content-type': 'application/xml' }).end(body);
  return true;
}

const server = createServer((req, res) => {
  const path = decodeURIComponent((req.url ?? '').split('?')[0] ?? '');
  const key = path.split('/').slice(2).join('/'); // after the bucket
  req.resume();
  req.on('end', () => {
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
  fault = () => false;
});

/** Register a photo landed in the store. */
async function register(log = makeLogCapture()) {
  const name = randomUUID();
  const key = `message-attachment/${OWNER_SCOPE}/${name}.jpg`;
  objects.set(key, await tinyJpeg());
  const res = mediaApp(FIXTURE_OWNER_PRINCIPAL, { r2: defaultR2Client }, log).inject({
    method: 'POST',
    url: '/media',
    headers: { 'idempotency-key': randomUUID() },
    payload: { key, purpose: 'message-attachment' },
  });
  return { status: await statusOf(res), name, log };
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
      const { status, name, log } = await register();
      assert.equal(status, 500, what);
      assert.ok(errorBodies[0]?.includes(name), 'instrument: the store’s answer named the key');
      const text = JSON.stringify(log.lines);
      assert.ok(!text.includes(name), `${what}: no key in any line`);
      assert.ok(!text.includes(FIXTURE_IDS.ownerId), `${what}: nor her id`);
      const errors = log.lines.filter((l) => l['level'] === 50);
      assert.equal(errors.length, 1, what);
      assert.ok(JSON.stringify(errors[0]?.['err']).includes(code), `${what}: it says ${code}`);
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
    const asked: number[] = [];
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    mock.method(AbortSignal, 'timeout', (ms: number) => {
      asked.push(ms);
      return timeout(50);
    });
    for (const started of [false, true]) {
      fault = (req, res) => {
        if (req.method !== 'GET') return false;
        if (started) res.writeHead(200, { 'content-length': 1000 }).write('half');
        return true;
      };
      assert.equal((await register()).status, 500, started ? 'part way' : 'before a byte');
    }
    assert.deepEqual(asked, [15_000, 15_000], 'the phone’s own limit');
    fault = () => false;
    const turn = photoTurns.take(async () => ({ statusCode: 0 }));
    assert.equal(await statusOf(turn), 0, 'both turns are back');
  });
});
