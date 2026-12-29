import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { afterEach, describe, mock, test } from 'node:test';
import type { Metadata } from 'sharp';
import { pool } from '../../src/db/pool.js';
import { photoTurns } from '../../src/lib/photoTurns.js';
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
import {
  OWNER_SCOPE,
  REPORT_PHOTO,
  gate,
  landed,
  mediaApp,
  register,
  sharpMethods,
  statusOf,
  until,
  upload,
} from './_photoRoads.js';
import { makeR2Stub, type R2Stub } from './_r2Stub.js';

/**
 * O-HEIC, Revision 2b point 2 and 2c point 1 (designs/o-heic.md §10): one uploaded photo is open at
 * a time, so that a family who taps *Pay* never waits behind them and no two uploads are held at
 * once; the rest wait their turn. What is open is counted at the store's read (`POST /media`) and at
 * sharp's decode (the staff proxy), and each is held until the test lets it go, so nothing here is
 * proved by waiting.
 */

registerFixtureHooks();

/** What a test leaves open if it fails part way: an app listening, turns taken, reads held. */
let leftovers: Array<() => unknown> = [];

afterEach(async () => {
  mock.restoreAll();
  for (const end of leftovers) await end();
  leftovers = [];
  if (SKIP_WHEN_NO_DB.skip !== false) return;
  await pool.query(`DELETE FROM media_assets WHERE object_key LIKE $1 OR object_key LIKE $2`, [
    `message-attachment/${OWNER_SCOPE}/%`,
    'report-photo/staff-%',
  ]);
});

const methods = (r2: R2Stub) => r2.calls.map((c) => c.method);

/** A photo in a store of its own. */
async function landedPhoto(): Promise<{ r2: R2Stub; key: string }> {
  const r2 = makeR2Stub();
  const key = landed(r2, 'message-attachment', OWNER_SCOPE, {
    type: 'image/jpeg',
    bytes: await tinyJpeg(),
  });
  return { r2, key };
}

/** The same, its read held: `reads` gets an opener when the store is asked for the bytes. */
async function heldRead(reads: Array<() => void>): Promise<{ r2: R2Stub; key: string }> {
  const photo = await landedPhoto();
  const read = photo.r2.getObjectBytes;
  photo.r2.getObjectBytes = async (args) => {
    const held = gate();
    reads.push(held.open);
    leftovers.push(held.open);
    await held.opened;
    return read(args);
  };
  return photo;
}

/** The turn, taken; the opener gives it back. */
function turnTaken(): () => void {
  const held = gate();
  void photoTurns.take(() => held.opened);
  leftovers.push(held.open);
  return held.open;
}

describe('O-HEIC part 2: one photo open at a time', SKIP_WHEN_NO_DB, () => {
  test('PT1 POST /media, three at once: each is not read from the store until the one before it has ended, and holds no database connection', async () => {
    const reads: Array<() => void> = [];
    const photos = [await heldRead(reads), await heldRead(reads), await heldRead(reads)];
    const sent = photos.map(({ r2, key }) => register(r2, { purpose: 'message-attachment', key }));
    // Each of the three is reading the store or in line.
    await until(() => reads.length + photoTurns.waiting === 3);
    assert.deepEqual([reads.length, photoTurns.waiting], [1, 2], 'one is read, the others are not');
    assert.equal(pool.totalCount - pool.idleCount, 0, 'no connection is held meanwhile');

    reads[0]?.();
    assert.ok(await until(() => reads.length === 2), 'the first ended: the second opens');
    assert.equal(photoTurns.waiting, 1, 'the third still waits');
    reads[1]?.();
    assert.ok(await until(() => reads.length === 3), 'the second ended: the third opens');
    reads[2]?.();
    assert.deepEqual(await Promise.all(sent.map(statusOf)), [201, 201, 201]);
  });

  test('PT2 the staff proxy, three at once: each is not opened until the one before it has ended', async () => {
    const opens: Array<() => void> = [];
    const decode = sharpMethods.toBuffer;
    const bytes = await tinyJpeg();
    mock.method(sharpMethods, 'toBuffer', async function (this: typeof sharpMethods) {
      const held = gate();
      opens.push(held.open);
      leftovers.push(held.open);
      await held.opened;
      return Reflect.apply(decode, this, []) as Promise<Buffer>;
    });
    const sent = [1, 2, 3].map(() =>
      upload(makeR2Stub(), { query: REPORT_PHOTO, type: 'image/jpeg', bytes }),
    );
    await until(() => opens.length + photoTurns.waiting === 3);
    assert.deepEqual([opens.length, photoTurns.waiting], [1, 2], 'one is open, the others are not');

    opens[0]?.();
    assert.ok(await until(() => opens.length === 2), 'the first ended: the second opens');
    assert.equal(photoTurns.waiting, 1, 'the third still waits');
    opens[1]?.();
    assert.ok(await until(() => opens.length === 3), 'the second ended: the third opens');
    opens[2]?.();
    assert.deepEqual(await Promise.all(sent.map(statusOf)), [201, 201, 201]);
  });

  test('PT3 a photo being stored holds no turn: with two copies on their way to the store, a third opens', async () => {
    const puts: Array<() => void> = [];
    const storing = async () => {
      const { r2, key } = await landedPhoto();
      const put = r2.putObjectBytes;
      r2.putObjectBytes = async (args) => {
        const held = gate();
        puts.push(held.open);
        leftovers.push(held.open);
        await held.opened;
        return put(args);
      };
      return register(r2, { purpose: 'message-attachment', key });
    };
    const sent = [storing(), storing()];
    assert.ok(await until(() => puts.length === 2), 'two copies are being stored');
    const { r2, key } = await landedPhoto();
    assert.equal(await statusOf(register(r2, { purpose: 'message-attachment', key })), 201);
    puts.forEach((open) => open());
    assert.deepEqual(await Promise.all(sent.map(statusOf)), [201, 201]);
  });

  test('PT4 a refused photo, and one that throws, each give their turn back', async () => {
    const whole = await tinyJpeg();
    const half = whole.subarray(0, whole.byteLength >> 1);
    const next = async () => {
      const { r2, key } = await landedPhoto();
      return statusOf(register(r2, { purpose: 'message-attachment', key }));
    };
    for (const attempt of [1, 2]) {
      const refused = upload(makeR2Stub(), {
        query: REPORT_PHOTO,
        type: 'image/jpeg',
        bytes: half,
        log: makeLogCapture(),
      });
      assert.equal(await statusOf(refused), 422, `refused, ${attempt}`);
    }
    assert.equal(await next(), 201, 'after two refusals');

    for (const attempt of [1, 2]) {
      const { r2, key } = await landedPhoto();
      r2.getObjectBytes = async () => {
        throw new Error('the store failed');
      };
      const thrown = register(r2, { purpose: 'message-attachment', key, log: makeLogCapture() });
      assert.equal(await statusOf(thrown), 500, `thrown, ${attempt}`);
    }
    assert.equal(await next(), 201, 'after two failures');
  });

  test('PT5 a waiter whose client has gone is skipped on both roads: nothing read, opened or stored, no error line; the next is served', async () => {
    const bytes = await tinyJpeg();
    for (const road of ['POST /media', 'the proxy'] as const) {
      const giveBack = turnTaken();
      const { r2, key } = await landedPhoto();
      const log = makeLogCapture();
      const app = mediaApp(
        road === 'the proxy' ? FIXTURE_STAFF_PRINCIPAL : FIXTURE_OWNER_PRINCIPAL,
        { r2 },
        log,
      );
      const sockets: Socket[] = [];
      app.server.on('connection', (socket) => sockets.push(socket));
      leftovers.push(() => app.close());
      await app.listen({ port: 0, host: '127.0.0.1' });
      const opened = mock.method(sharpMethods, 'metadata');

      const [path, type, body] =
        road === 'the proxy'
          ? [`/media/upload?${REPORT_PHOTO}`, 'image/jpeg', bytes]
          : [
              '/media',
              'application/json',
              Buffer.from(JSON.stringify({ purpose: 'message-attachment', key })),
            ];
      const client = httpRequest({
        port: (app.server.address() as AddressInfo).port,
        host: '127.0.0.1',
        method: 'POST',
        path,
        headers: {
          'content-type': type,
          'content-length': body.byteLength,
          'idempotency-key': randomUUID(),
        },
      });
      client.on('error', () => undefined); // the hang-up below, as this side sees it
      client.end(body);
      await until(() => photoTurns.waiting === 1 || opened.mock.callCount() > 0);
      client.destroy();
      assert.ok(await until(() => sockets[0]?.destroyed === true), 'the server saw her go');

      const behind = await landedPhoto();
      const next = register(behind.r2, { purpose: 'message-attachment', key: behind.key });
      await until(() => photoTurns.waiting === 2 || opened.mock.callCount() > 0);
      giveBack();
      assert.equal(await statusOf(next), 201, `${road}: the next in line is served`);

      assert.equal(opened.mock.callCount(), 1, `${road}: only the next one's photo was opened`);
      assert.deepEqual(methods(r2), road === 'the proxy' ? [] : ['headObject'], road);
      await app.close();
      assert.ok(log.lines.length > 0, 'the log was recorded');
      const errors = log.lines.filter((l) => Number(l['level']) >= 50);
      assert.deepEqual(errors, [], `${road}: nobody is paged`);
      mock.restoreAll();
    }
  });

  test('PT6 the worker makes a photo’s copies while the turn is taken', async () => {
    const { r2, key } = await landedPhoto();
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO media_assets (owner_id, kind, purpose, object_key, content_type, bytes, created_by)
       VALUES ($1, 'image', 'message-attachment', $2, 'image/jpeg', 1, 'owner') RETURNING id`,
      [FIXTURE_IDS.ownerId, key],
    );
    const id = rows[0]?.id;
    await pool.query(`INSERT INTO media_derivative_jobs (media_asset_id) VALUES ($1)`, [id]);
    turnTaken();
    let outcome: string | undefined;
    const tick = runMediaDerivativesOnce({ r2, limit: 20 }).then((result) => {
      outcome = result.results.find((job) => job.mediaAssetId === id)?.outcome;
      return { statusCode: 0 };
    });
    assert.equal(await statusOf(tick), 0, 'the tick ended');
    assert.equal(outcome, 'done');
  });

  test('PT7 the ones that wait are served in the order they came', async () => {
    const giveBack = turnTaken();
    const served: number[] = [];
    const waiters = [1, 2, 3].map((n) => photoTurns.take(async () => void served.push(n)));
    assert.equal(photoTurns.waiting, 3);
    giveBack();
    await Promise.all(waiters);
    assert.deepEqual(served, [1, 2, 3]);
  });

  test('PT8 ten sent at once, five on each road: never two open', async () => {
    const bytes = await tinyJpeg();
    const photos = await Promise.all([1, 2, 3, 4, 5].map(landedPhoto));
    // Open from the header read to the end of the one encode a JPEG gets.
    let open = 0;
    let most = 0;
    const { metadata, toBuffer } = sharpMethods;
    mock.method(sharpMethods, 'metadata', async function (this: typeof sharpMethods) {
      open += 1;
      most = Math.max(most, open);
      return Reflect.apply(metadata, this, []) as Promise<Metadata>;
    });
    mock.method(sharpMethods, 'toBuffer', async function (this: typeof sharpMethods) {
      const copy = (await Reflect.apply(toBuffer, this, [])) as Buffer;
      open -= 1;
      return copy;
    });
    const sent = photos.flatMap(({ r2, key }) => [
      register(r2, { purpose: 'message-attachment', key }),
      upload(makeR2Stub(), { query: REPORT_PHOTO, type: 'image/jpeg', bytes }),
    ]);
    assert.deepEqual(await Promise.all(sent.map(statusOf)), Array<number>(10).fill(201));
    assert.deepEqual([most, open], [1, 0], 'the most open at once, and none left open');
  });
});
