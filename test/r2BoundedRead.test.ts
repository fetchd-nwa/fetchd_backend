import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import { S3Client } from '@aws-sdk/client-s3';
import { MAX_UPLOAD_BYTES } from '../src/lib/mediaKeys.js';
import * as r2 from '../src/lib/r2.js';

/**
 * R1 (O-HEIC D3): the real client's bounded read. A signed PUT URL lives 15 minutes and signs no
 * length, so a photo can grow after its size was checked, and the store may ignore a Range: the
 * client counts what comes and stops pulling at one byte over. The S3 client's `send` is replaced,
 * so nothing leaves this process.
 */

afterEach(() => mock.restoreAll());

/** The store's answer: `parts` one at a time, and how many of them were ever asked for. */
function storeAnswers(parts: number[]): {
  sent: Array<Record<string, unknown>>;
  pulled: () => number;
} {
  let pulled = 0;
  async function* body() {
    for (const size of parts) {
      pulled += 1;
      yield new Uint8Array(size).fill(pulled);
    }
  }
  const stream = Object.assign(body(), {
    // What the SDK's own body offers and an unbounded read uses.
    async transformToByteArray(): Promise<Uint8Array> {
      const chunks: Uint8Array[] = [];
      for await (const chunk of body()) chunks.push(chunk);
      return Buffer.concat(chunks);
    },
  });
  const sent: Array<Record<string, unknown>> = [];
  mock.method(S3Client.prototype, 'send', async (command: { input: Record<string, unknown> }) => {
    sent.push(command.input);
    return { Body: stream, ContentType: 'image/jpeg' };
  });
  return { sent, pulled: () => pulled };
}

test('R1 a body of MAX + 2 bytes stops after MAX + 1 and throws; the Range asked for MAX + 1', async () => {
  const store = storeAnswers([MAX_UPLOAD_BYTES, 1, 1]);
  await assert.rejects(
    r2.defaultR2Client.getObjectBytes({ key: 'a/b/c.jpg', maxBytes: MAX_UPLOAD_BYTES }),
    (err: Error) => err.name === 'ObjectTooLargeError' && !err.message.includes('a/b/c'),
  );
  assert.equal(store.pulled(), 2, 'the third part was never asked for');
  assert.equal(store.sent[0]?.['Range'], `bytes=0-${MAX_UPLOAD_BYTES}`);
});

test('R1 a body of exactly MAX bytes passes whole; a read with no bound asks for no Range', async () => {
  storeAnswers([MAX_UPLOAD_BYTES - 1, 1]);
  const bounded = await r2.defaultR2Client.getObjectBytes({
    key: 'a/b/c.jpg',
    maxBytes: MAX_UPLOAD_BYTES,
  });
  assert.equal(bounded.bytes.byteLength, MAX_UPLOAD_BYTES);
  assert.deepEqual([bounded.bytes[0], bounded.bytes.at(-1)], [1, 2], 'in order');
  mock.restoreAll();

  const store = storeAnswers([3]);
  assert.equal((await r2.defaultR2Client.getObjectBytes({ key: 'a/b/c.jpg' })).bytes.byteLength, 3);
  assert.equal(store.sent[0]?.['Range'], undefined);
});

test('R1 a prefix read takes 16 bytes and stops, though the store sends the whole object', async () => {
  const store = storeAnswers([10, 10, 10]);
  const prefix = await r2.defaultR2Client.getObjectPrefix({ key: 'a/b/c.mov', bytes: 16 });
  assert.deepEqual([...prefix], [...new Uint8Array(10).fill(1), ...new Uint8Array(6).fill(2)]);
  assert.equal(store.pulled(), 2, 'the third part was never asked for');
  assert.equal(store.sent[0]?.['Range'], 'bytes=0-15');
});

test('R1 an object emptied after its check answers a ranged read with 416: no bytes, never an error', async () => {
  const refuse = () =>
    mock.method(S3Client.prototype, 'send', async () => {
      throw Object.assign(new Error('The requested range is not satisfiable'), {
        name: 'InvalidRange',
        $metadata: { httpStatusCode: 416 },
      });
    });
  refuse();
  const whole = await r2.defaultR2Client.getObjectBytes({ key: 'a/b/c.jpg', maxBytes: 10 });
  assert.equal(whole.bytes.byteLength, 0);
  assert.equal(
    (await r2.defaultR2Client.getObjectPrefix({ key: 'a/b/c.mov', bytes: 16 })).byteLength,
    0,
  );
  await assert.rejects(r2.defaultR2Client.getObjectBytes({ key: 'a/b/c.jpg' }), /not satisfiable/);
});
