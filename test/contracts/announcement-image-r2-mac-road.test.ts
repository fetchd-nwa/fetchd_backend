import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertNoEnvFile } from '../contracts/_realBoot.js';
import { SKIP_WHEN_NO_DB, registerFixtureHooks } from '../contracts/_harness.js';

/**
 * SEAM PROBE r29 (Fable seam seat, Announcements branch 1.29): S3's announcement photo on O-MAC-MEDIA's road.
 *
 * S3's own tests (`announcement-image.test.ts`, `class-week-media-seam.test.ts`) inject `makeR2Stub()` at every
 * route and at the worker, so the code O-MAC-MEDIA changed (`src/lib/r2.ts`: `r2ClientOptions`, `makeS3Client`, the
 * one client `defaultR2Client` uses) never runs under them; O-MAC-MEDIA's own test (`test/r2Endpoint.test.ts`) signs
 * the key `k` only. Nothing at the new tips drives the announcement photo through the real client on the override.
 *
 * This file starts an S3 stand-in on 127.0.0.1 (an ephemeral port; it checks no signature and keeps what is PUT, by
 * path) and one child process as her Mac road boots the API: NODE_ENV=development, R2_ENDPOINT naming the stand-in,
 * the road's bucket and account names, an empty working directory. The child (`_announcement-image-r2-mac-road-child.ts`) runs
 * the photo's whole road with NO injected `r2`: staff upload → a post shows it → the family's GET /media/:id → the
 * address fetched → the derivatives worker → the copies' addresses fetched.
 */

registerFixtureHooks();

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const TSX_LOADER = pathToFileURL(path.join(REPO_ROOT, 'node_modules/tsx/dist/loader.mjs')).href;
const CHILD = path.join(HERE, '_announcement-image-r2-mac-road-child.ts');
const BUCKET = 'fetchd-local-media';

interface Seen {
  method: string;
  path: string;
  host: string | undefined;
  contentType: string | undefined;
  encoding: string | undefined;
  sha256: string | undefined;
  bytes: number;
  signed: boolean;
}

test(
  'SEAM-R2 on the Mac road (development + R2_ENDPOINT) an announcement photo is stored, signed, read back and sized on ONE host and key, through the real client',
  SKIP_WHEN_NO_DB,
  async () => {
    const store = new Map<string, { type: string; bytes: Buffer }>();
    const seen: Seen[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const url = new URL(req.url ?? '/', 'http://x');
        seen.push({
          method: req.method ?? '',
          path: url.pathname,
          host: req.headers.host,
          contentType: req.headers['content-type'],
          encoding: req.headers['content-encoding'],
          sha256: req.headers['x-amz-content-sha256'] as string | undefined,
          bytes: body.length,
          signed:
            url.searchParams.has('X-Amz-Signature') || (req.headers.authorization ?? '').startsWith('AWS4-HMAC-SHA256'),
        });
        if (req.method === 'PUT') {
          store.set(url.pathname, { type: req.headers['content-type'] ?? '', bytes: body });
          res.writeHead(200, { ETag: '"seam"' }).end();
          return;
        }
        const hit = store.get(url.pathname);
        if (hit === undefined) {
          res.writeHead(404, { 'content-type': 'application/xml' }).end(
            '<?xml version="1.0"?><Error><Code>NoSuchKey</Code><Message>no such key</Message></Error>',
          );
          return;
        }
        res.writeHead(200, { 'content-type': hit.type, 'content-length': hit.bytes.length, ETag: '"seam"' });
        res.end(req.method === 'HEAD' ? undefined : hit.bytes);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address !== null && typeof address === 'object');
    const ORIGIN = `http://127.0.0.1:${address.port}`;

    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'fetchd-seam-r29-'));
    const outFile = path.join(cwd, 'out.json');
    let stderr = '';
    try {
      assertNoEnvFile(cwd);
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined && !k.startsWith('NODE_TEST') && k !== 'NODE_OPTIONS') env[k] = v;
      }
      Object.assign(env, {
        NODE_ENV: 'development',
        // SEAM_MUTANT=1: the road signs for another name of the same store (red expected: the instrument bites).
        R2_ENDPOINT: process.env.SEAM_MUTANT === '1' ? `http://localhost:${address.port}` : ORIGIN,
        R2_BUCKET: BUCKET,
        R2_ACCOUNT_ID: 'fetchd-local-placeholder',
        R2_ACCESS_KEY_ID: 'fetchd-local-placeholder',
        R2_SECRET_ACCESS_KEY: 'fetchd-local-placeholder',
        TSX_TSCONFIG_PATH: path.join(REPO_ROOT, 'tsconfig.json'),
        AWS_CONFIG_FILE: path.join(cwd, 'no-aws-config'),
        AWS_SHARED_CREDENTIALS_FILE: path.join(cwd, 'no-aws-credentials'),
        SEAM_OUT: outFile,
      });
      const status = await new Promise<number | null>((resolve, reject) => {
        const child = spawn(process.execPath, ['--import', TSX_LOADER, CHILD], { cwd, env });
        child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
        child.stdout.on('data', () => undefined);
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error(`child timed out\n${stderr}`));
        }, 90_000);
        child.on('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      assert.equal(status, 0, `the child exits 0\n${stderr}`);
      assert.ok(fs.existsSync(outFile), `the child wrote its answer\n${stderr}`);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const out = JSON.parse(fs.readFileSync(outFile, 'utf8')) as Record<string, any>;
      console.log('SEAM-R2 child answer:', JSON.stringify(out, null, 2));
      console.log('SEAM-R2 store saw:', JSON.stringify(seen, null, 2));

      assert.equal(out.threw, undefined, String(out.threw));
      assert.equal(out.cleanupThrew, undefined, String(out.cleanupThrew));
      // the road is up as O-MAC-MEDIA says
      assert.equal(out.nodeEnv, 'development');
      assert.equal(out.override, ORIGIN, 'r2EndpointOverride names the store');

      // upload: one PUT, path-style, on the store, under S3's key shape
      assert.equal(out.uploadStatus, 201, String(out.uploadBody));
      assert.equal(out.ownerId, null, 'an announcement photo has no owner');
      assert.match(out.objectKey, /^announcement-image\/staff-[0-9a-f-]{36}\/[0-9a-f-]{36}\.png$/);
      const objectPath = `/${BUCKET}/${out.objectKey}`;
      const puts = seen.filter((s) => s.method === 'PUT');
      assert.equal(puts[0]?.path, objectPath, 'the upload PUT went to /<bucket>/<key> on the store (path-style)');
      assert.equal(puts[0]?.host, `127.0.0.1:${address.port}`);
      assert.equal(puts[0]?.contentType, 'image/png');
      assert.equal(puts[0]?.signed, true);

      // the addresses: the upload's answer and the family's read, same host, same key
      for (const [name, value] of [
        ['upload answer', out.uploadUrl],
        ['family read', out.readUrl],
      ] as const) {
        const u = new URL(value);
        assert.equal(u.origin, ORIGIN, `${name}: signed for the store`);
        assert.equal(u.pathname, objectPath, `${name}: the key that was stored`);
        assert.equal(u.searchParams.get('X-Amz-SignedHeaders'), 'host', name);
      }
      assert.equal(out.postImageId, out.mediaId);
      assert.equal(out.readStatus, 200, 'the family reads a photo a live post shows');
      assert.equal(out.fetchStatus, 200, 'the address she was given answers');
      assert.equal(out.fetchType, 'image/png');
      assert.equal(out.fetchSha, out.uploadedSha, 'the bytes she fetches are the bytes staff uploaded');

      // the worker: read from the store, three copies written to it, each address on the same host
      assert.equal(out.derivativeOutcome?.outcome, 'done', JSON.stringify(out.derivativeOutcome));
      assert.equal(out.rereadStatus, 200);
      const labels = Object.keys(out.derivativesFetched ?? {}).sort();
      assert.deepEqual(labels, ['feed', 'lightbox', 'thumb']);
      for (const label of labels) {
        const d = out.derivativesFetched[label];
        const u = new URL(d.url);
        assert.equal(u.origin, ORIGIN, `${label}: signed for the store`);
        assert.match(u.pathname, new RegExp(`^/${BUCKET}/derivative/${label}/${out.mediaId}/[0-9a-f-]{36}\\.webp$`));
        assert.equal(d.status, 200, `${label}: answers`);
        assert.equal(d.type, 'image/webp');
        assert.equal(d.format, 'webp');
      }
      assert.equal(puts.filter((p) => p.path.startsWith(`/${BUCKET}/derivative/`) && p.path.includes(out.mediaId)).length, 3);

      // every request the store saw named it as host; none went anywhere else by construction
      assert.deepEqual([...new Set(seen.map((s) => s.host))], [`127.0.0.1:${address.port}`]);

      // CONTROL (the instrument tells the roads apart): S3's tests' stub stands in front of r2.ts
      assert.equal(out.stubStatus, 201);
      assert.ok(String(out.stubUrl).startsWith('https://stub.r2.invalid/'), String(out.stubUrl));
      assert.notEqual(new URL(out.stubUrl).origin, ORIGIN);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  },
);
