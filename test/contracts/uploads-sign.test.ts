import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_UPLOAD_BYTES } from '../../src/lib/mediaKeys.js';
import { registerUploadsSignRoute } from '../../src/routes/uploadsSign.js';
import {
  FIXTURE_OWNER_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  makeContractApp,
  makeLogCapture,
} from './_harness.js';
import { makeR2Stub } from './_r2Stub.js';

/**
 * Day-17 contract tests for POST /uploads/sign. The route is pure auth +
 * input validation + R2-seam delegation — no DB writes, no fixture
 * dependency. We DO use `SKIP_WHEN_NO_DB` since the auth plugin's error
 * mapper needs Redis up (the harness imports it).
 */

test(
  'POST /uploads/sign — valid image returns presigned PUT + server-generated key',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
    const r2 = makeR2Stub();
    registerUploadsSignRoute(app, { authenticate, r2 });

    const res = await app.inject({
      method: 'POST',
      url: '/uploads/sign',
      payload: {
        purpose: 'dog-profile',
        content_type: 'image/jpeg',
        byte_size: 1024 * 100,
      },
    });

    assert.equal(res.statusCode, 200, `unexpected status: ${res.statusCode} ${res.body}`);
    const body = res.json() as {
      url: string;
      headers: Record<string, string>;
      key: string;
      expires_at: string;
    };

    // Server-generated key incorporates purpose + principal scope + uuid + extension.
    assert.match(body.key, /^dog-profile\/owner-[\w-]+\/[\w-]+\.jpg$/);
    // Returned URL is the stub's marker so callers know the seam was hit.
    assert.ok(body.url.startsWith('https://stub.r2.invalid/'), `unexpected url: ${body.url}`);
    assert.equal(body.headers['Content-Type'], 'image/jpeg');
    // expires_at is a parseable ISO instant in the future.
    assert.ok(new Date(body.expires_at).getTime() > Date.now());

    assert.equal(r2.calls.length, 1);
    assert.equal(r2.calls[0]!.method, 'signPutUrl');
    assert.equal(r2.calls[0]!.key, body.key);
  },
);

test(
  'POST /uploads/sign — owner-avatar / message-attachment / report-photo accept images',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
    registerUploadsSignRoute(app, { authenticate, r2: makeR2Stub() });

    for (const purpose of ['owner-avatar', 'message-attachment', 'report-photo'] as const) {
      const res = await app.inject({
        method: 'POST',
        url: '/uploads/sign',
        payload: { purpose, content_type: 'image/png', byte_size: 100 },
      });
      assert.equal(res.statusCode, 200, `purpose '${purpose}' should succeed: ${res.body}`);
      const body = res.json() as { key: string };
      assert.ok(body.key.startsWith(`${purpose}/`), `key prefix should match purpose '${purpose}'`);
    }
  },
);

test(
  'POST /uploads/sign — video content_type rejected for image purpose → 400',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
    registerUploadsSignRoute(app, { authenticate, r2: makeR2Stub() });

    const res = await app.inject({
      method: 'POST',
      url: '/uploads/sign',
      payload: { purpose: 'dog-profile', content_type: 'video/mp4', byte_size: 100 },
    });
    assert.equal(res.statusCode, 400);
  },
);

test(
  'POST /uploads/sign — image content_type rejected for report-video → 400',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
    registerUploadsSignRoute(app, { authenticate, r2: makeR2Stub() });

    const res = await app.inject({
      method: 'POST',
      url: '/uploads/sign',
      payload: { purpose: 'report-video', content_type: 'image/jpeg', byte_size: 100 },
    });
    assert.equal(res.statusCode, 400);
  },
);

test(
  'SG1 (#135) POST /uploads/sign — over 25 MB is 422 media_too_large and nothing is signed; at the cap 200; a wrong purpose or type is answered first; a byte_size that is no size is 400',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
    const r2 = makeR2Stub();
    registerUploadsSignRoute(app, { authenticate, r2 });
    const sign = async (purpose: string, content_type: string, byte_size: unknown) => {
      const res = await app.inject({
        method: 'POST',
        url: '/uploads/sign',
        payload: { purpose, content_type, byte_size },
      });
      return [res.statusCode, res.json<{ error?: { code: string } }>().error?.code];
    };

    assert.deepEqual(await sign('message-attachment', 'video/quicktime', MAX_UPLOAD_BYTES + 1), [
      422,
      'media_too_large',
    ]);
    assert.deepEqual(await sign('dog-profile', 'image/jpeg', MAX_UPLOAD_BYTES + 1), [
      422,
      'media_too_large',
    ]);
    // The order: who may use the purpose, then the type, then the size (O-HEIC r2 NIT 3).
    assert.deepEqual(await sign('class-week', 'image/jpeg', MAX_UPLOAD_BYTES + 1), [
      403,
      'forbidden',
    ]);
    assert.deepEqual(await sign('dog-profile', 'video/mp4', MAX_UPLOAD_BYTES + 1), [
      400,
      'bad_request',
    ]);
    for (const size of [0, '1024', 1.5]) {
      assert.deepEqual(await sign('dog-profile', 'image/jpeg', size), [400, 'bad_request']);
    }
    assert.deepEqual(r2.calls, [], 'nothing signed');

    assert.deepEqual(await sign('dog-profile', 'image/jpeg', MAX_UPLOAD_BYTES), [200, undefined]);
  },
);

test(
  'SG2 (#135) POST /uploads/sign — every 400 and 422 writes one warn line saying what was refused and why, and no line names a key',
  SKIP_WHEN_NO_DB,
  async () => {
    const refusal = async (payload: Record<string, unknown>) => {
      const log = makeLogCapture();
      const { app, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL, log);
      registerUploadsSignRoute(app, { authenticate, r2: makeR2Stub() });
      await app.inject({ method: 'POST', url: '/uploads/sign', payload });
      return log.lines
        .filter((l) => l['uploadCheck'] !== undefined)
        .map((l) => [l['level'], l['reason'], l['purpose'], l['contentType'], l['byteSize']]);
    };
    const video = { purpose: 'message-attachment', content_type: 'video/quicktime' };
    const over = MAX_UPLOAD_BYTES + 1;
    assert.deepEqual(await refusal({ ...video, byte_size: over }), [
      [40, 'size', 'message-attachment', 'video/quicktime', over],
    ]);
    assert.deepEqual(await refusal({ ...video, purpose: 'dog-profile', byte_size: 100 }), [
      [40, 'type', 'dog-profile', 'video/quicktime', 100],
    ]);
    assert.deepEqual(await refusal({ ...video, byte_size: 0 }), [
      [40, 'schema: byte_size', 'message-attachment', 'video/quicktime', 0],
    ]);
    // A field the contract does not have is refused at the root: neither its name nor its value is logged.
    const log = makeLogCapture();
    const { app, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL, log);
    registerUploadsSignRoute(app, { authenticate, r2: makeR2Stub() });
    await app.inject({
      method: 'POST',
      url: '/uploads/sign',
      payload: { ...video, byte_size: 100, file_name: 'IMG_1234.MOV' },
    });
    const refused = log.lines.filter((l) => l['uploadCheck'] !== undefined);
    assert.deepEqual(
      refused.map((l) => l['reason']),
      ['schema: (root)'],
    );
    assert.ok(!JSON.stringify(log.lines).includes('IMG_1234'), 'no file name');

    // An upload that is signed writes no refusal, and its line names no key either.
    const signed = await app.inject({
      method: 'POST',
      url: '/uploads/sign',
      payload: { ...video, byte_size: 100 },
    });
    assert.equal(signed.statusCode, 200, signed.body);
    assert.equal(log.lines.filter((l) => l['uploadCheck'] !== undefined).length, 1);
    assert.ok(
      log.lines.some((l) => l['msg'] === 'r2 upload signed'),
      'the signed line is recorded',
    );
    assert.ok(!JSON.stringify(log.lines).includes(signed.json<{ key: string }>().key), 'no key');
  },
);

test('POST /uploads/sign — unknown purpose enum → 400', SKIP_WHEN_NO_DB, async () => {
  const { app, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
  registerUploadsSignRoute(app, { authenticate, r2: makeR2Stub() });

  const res = await app.inject({
    method: 'POST',
    url: '/uploads/sign',
    payload: { purpose: 'banner-ad', content_type: 'image/jpeg', byte_size: 100 },
  });
  assert.equal(res.statusCode, 400);
});
