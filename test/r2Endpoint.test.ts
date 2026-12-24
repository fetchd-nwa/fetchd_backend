import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { assertNoEnvFile } from './contracts/_realBoot.js';

/**
 * **O-MAC-MEDIA: the development-only `R2_ENDPOINT`, and the two guards that keep it out of production**
 * (design `designs/o-mac-media.md` §2; DECISIONS 1655, 1662).
 *
 * The Mac road runs a local S3 store and points the API at it with `R2_ENDPOINT`. Two guards, each enough alone for
 * every named `NODE_ENV`, stop that override from ever moving production's photos:
 *
 *   1. **The boot refusal** (`src/env.ts` superRefine): `R2_ENDPOINT` set while the RAW `process.env.NODE_ENV` is not
 *      `development` refuses the boot, an absent `NODE_ENV` included (zod's own value defaults to `development`).
 *   2. **The resolver** (`src/lib/r2.ts` `r2ClientOptions`): outside `development` it returns b4c2c37's object whatever
 *      `R2_ENDPOINT` holds, and the one client the process builds is built from it (RE7 pins that no other is).
 *
 * Cases that boot a process spawn a real Node with EXACTLY the given environment, from an empty temporary working
 * directory, with tsx and the module named by absolute path (`test/contracts/_realBoot.ts`'s shape): `src/env.ts` loads
 * `.env.local` and `.env` from the working directory outside production and staging, and the backend's own `.env`
 * names production. Every load of `r2.ts` is a dynamic `import()`, so this file links against a tree without the new
 * exports and each case fails for its own reason (RE1 stays green there: the pin of today's URLs).
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TSX_LOADER = pathToFileURL(path.join(REPO_ROOT, 'node_modules/tsx/dist/loader.mjs')).href;
const R2_MODULE = pathToFileURL(path.join(REPO_ROOT, 'src/lib/r2.js')).href;

/** Obviously fake, never dialed (the same placeholder as `test/envProductionGuards.test.ts`). */
const PLACEHOLDER_DSN = 'https://not-a-real-key@example.sentry.invalid/424242';

/** Everything `env.ts` requires, shape-valid and pointing nowhere (`test/envProductionGuards.test.ts` `BASE_ENV`). */
const BASE_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? '',
  LOG_LEVEL: 'info',
  DATABASE_URL: 'postgres://user:pass@db.invalid:5432/postgres',
  REDIS_URL: 'redis://redis.invalid:6379',
  SUPABASE_JWKS_URL: 'https://project.invalid/auth/v1/.well-known/jwks.json',
  SUPABASE_JWT_AUD: 'authenticated',
  SUPABASE_JWT_ISS: 'https://project.invalid/auth/v1',
  SUPABASE_AUTH_WEBHOOK_SECRET: 'whsec_placeholder',
  STRIPE_SECRET_KEY: 'sk_test_placeholder',
  STRIPE_WEBHOOK_SECRET: 'whsec_placeholder',
  SCHEDULER_WEBHOOK_SECRET: 'scheduler_placeholder',
  R2_ACCOUNT_ID: 'placeholder',
  R2_ACCESS_KEY_ID: 'placeholder',
  R2_SECRET_ACCESS_KEY: 'placeholder',
  R2_BUCKET: 'nwa-media-test',
  PORTAL_ORIGIN: 'https://portal.fetchd.invalid',
};

/** The Mac road's account and bucket names (`units/O-M1-mac/bin/local-api-vars.sh`). */
const ROAD = { R2_ACCOUNT_ID: 'fetchd-local-placeholder', R2_BUCKET: 'fetchd-local-media' };

const OVERRIDE_IP = 'http://192.168.1.97:55341';
const OVERRIDE_HOST = 'http://fetchd-mac.local:55341';
const R2_ORIGIN = 'https://nwa-media-test.placeholder.r2.cloudflarestorage.com';

/** b4c2c37's options object for `BASE_ENV`'s values: the literal production builds its client from. */
const B4C2C37_LITERAL = {
  region: 'auto',
  endpoint: 'https://placeholder.r2.cloudflarestorage.com',
  credentials: { accessKeyId: 'placeholder', secretAccessKey: 'placeholder' },
};

/**
 * Prints a signed GET and PUT for key `k`, and `r2EndpointOverride` read off the module namespace (`undefined` on a
 * tree that does not export it).
 */
const CHILD_PROGRAM = `
const ns = await import(${JSON.stringify(R2_MODULE)});
const get = await ns.defaultR2Client.signGetUrl({ key: 'k', expiresSeconds: 300 });
const put = await ns.defaultR2Client.signPutUrl({ key: 'k', contentType: 'image/jpeg', expiresSeconds: 300 });
process.stdout.write(JSON.stringify({ get, put: put.url, override: String(ns.r2EndpointOverride) }));
`;

interface Boot {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface Signed {
  get: string;
  put: string;
  override: string;
}

/**
 * One real process, EXACTLY `BASE_ENV` + the overrides (never merged onto `process.env`), from a fresh empty folder.
 * The AWS shared config files are pinned to paths that do not exist, so no `~/.aws/config` on the machine can move
 * what the SDK signs.
 */
function boot(overrides: Record<string, string>): Boot {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'fetchd-r2-endpoint-'));
  try {
    assertNoEnvFile(cwd);
    const result = spawnSync(
      process.execPath,
      ['--import', TSX_LOADER, '--input-type=module', '-e', CHILD_PROGRAM],
      {
        cwd,
        env: {
          ...BASE_ENV,
          TSX_TSCONFIG_PATH: path.join(REPO_ROOT, 'tsconfig.json'),
          AWS_CONFIG_FILE: path.join(cwd, 'no-aws-config'),
          AWS_SHARED_CREDENTIALS_FILE: path.join(cwd, 'no-aws-credentials'),
          ...overrides,
        },
        encoding: 'utf-8',
        timeout: 60_000,
      },
    );
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

function booted(result: Boot): Signed {
  assert.equal(result.status, 0, `expected a clean boot; stderr: ${result.stderr}`);
  return JSON.parse(result.stdout) as Signed;
}

function refused(result: Boot): void {
  assert.equal(
    result.status,
    1,
    `expected the boot to be refused (exit 1); stdout: ${result.stdout} stderr: ${result.stderr}`,
  );
  assert.equal(result.stdout, '', 'the process must not reach past the env contract');
  assert.match(result.stderr, /Invalid environment — refusing to boot/);
}

/** The credential scope after the date: `<region>/s3/aws4_request`. */
function scopeOf(url: URL): string {
  return (url.searchParams.get('X-Amz-Credential') ?? '').split('/').slice(2).join('/');
}

function assertSignedFor(label: string, raw: string, origin: string, pathname: string): void {
  const url = new URL(raw);
  assert.equal(url.origin, origin, `${label}: origin`);
  assert.equal(url.pathname, pathname, `${label}: path`);
  assert.equal(scopeOf(url), 'auto/s3/aws4_request', `${label}: credential scope`);
}

/**
 * NIT-5 (mmd87): the SDK resolves its checksum mode from the process environment (and a shared config file). The
 * in-process checks pin both away first, so a machine that sets them cannot turn this file red.
 */
function pinAwsEnvironment(): void {
  delete process.env.AWS_REQUEST_CHECKSUM_CALCULATION;
  delete process.env.AWS_RESPONSE_CHECKSUM_VALIDATION;
  delete process.env.AWS_PROFILE;
  const nowhere = path.join(os.tmpdir(), `fetchd-r2-endpoint-no-aws-${process.pid}`);
  process.env.AWS_CONFIG_FILE = path.join(nowhere, 'config');
  process.env.AWS_SHARED_CREDENTIALS_FILE = path.join(nowhere, 'credentials');
}

type R2Module = typeof import('../src/lib/r2.js');

async function loadR2(): Promise<R2Module> {
  pinAwsEnvironment();
  return import('../src/lib/r2.js');
}

// ---- RE1: the pin of today's phone-facing URLs -----------------------------------------------------------------

test('RE1 control: production without R2_ENDPOINT boots and signs GET and PUT for Cloudflare R2', () => {
  const signed = booted(boot({ NODE_ENV: 'production', SENTRY_DSN: PLACEHOLDER_DSN }));
  assertSignedFor('GET', signed.get, R2_ORIGIN, '/k');
  assertSignedFor('PUT', signed.put, R2_ORIGIN, '/k');
  assert.equal(signed.override, 'undefined', 'r2EndpointOverride is undefined without an override');
});

// ---- RE2: guard 1, the boot refusal ------------------------------------------------------------------------------

for (const nodeEnv of ['production', 'staging', 'test'] as const) {
  test(`RE2 NODE_ENV=${nodeEnv} with R2_ENDPOINT refuses to boot, naming the development-only override`, () => {
    const result = boot({
      NODE_ENV: nodeEnv,
      SENTRY_DSN: PLACEHOLDER_DSN,
      R2_ENDPOINT: OVERRIDE_IP,
    });
    refused(result);
    assert.match(result.stderr, /R2_ENDPOINT/);
    assert.match(result.stderr, /development-only/);
    assert.match(result.stderr, new RegExp(`NODE_ENV=${nodeEnv}\\b`));
  });
}

test('RE2 NODE_ENV absent with R2_ENDPOINT refuses to boot (the RAW value is read, not zod default)', () => {
  const result = boot({ R2_ENDPOINT: OVERRIDE_IP });
  refused(result);
  assert.match(result.stderr, /R2_ENDPOINT/);
  assert.match(result.stderr, /development-only/);
  assert.match(result.stderr, /NODE_ENV=\(unset\)/);
});

test('RE2 control: NODE_ENV=prod (a typo) with R2_ENDPOINT refuses to boot', () => {
  // Refused by the NODE_ENV enum before guard 1 is reached (zod skips a refinement on an aborted object); the
  // control is that a typo never boots with the override, whichever check says so.
  const result = boot({ NODE_ENV: 'prod', SENTRY_DSN: PLACEHOLDER_DSN, R2_ENDPOINT: OVERRIDE_IP });
  refused(result);
  assert.match(result.stderr, /NODE_ENV/);
});

// ---- RE3: guard 2, the resolver, on the client the process signs through -----------------------------------------

for (const nodeEnv of ['production', 'staging', 'test'] as const) {
  test(`RE3 in-process: NODE_ENV=${nodeEnv} with an override, makeS3Client signs for Cloudflare R2`, async () => {
    const r2 = await loadR2();
    const e = {
      NODE_ENV: nodeEnv,
      R2_ACCOUNT_ID: 'placeholder',
      R2_ACCESS_KEY_ID: 'placeholder',
      R2_SECRET_ACCESS_KEY: 'placeholder',
      R2_ENDPOINT: OVERRIDE_IP,
    };
    const client = r2.makeS3Client(e);
    const signed = await getSignedUrl(
      client,
      new GetObjectCommand({ Bucket: 'nwa-media-test', Key: 'k' }),
      { expiresIn: 300 },
    );
    assertSignedFor('GET', signed, R2_ORIGIN, '/k');
    assert.deepStrictEqual(r2.r2ClientOptions(e), B4C2C37_LITERAL);
    assert.equal(await client.config.requestChecksumCalculation(), 'WHEN_SUPPORTED');
  });
}

// ---- RE4: the development road -------------------------------------------------------------------------------------

for (const endpoint of [OVERRIDE_IP, OVERRIDE_HOST]) {
  test(`RE4 development with R2_ENDPOINT=${endpoint} signs GET and PUT path-style for it`, () => {
    const signed = booted(boot({ NODE_ENV: 'development', ...ROAD, R2_ENDPOINT: endpoint }));
    for (const [label, raw] of [
      ['GET', signed.get],
      ['PUT', signed.put],
    ] as const) {
      assertSignedFor(label, raw, endpoint, '/fetchd-local-media/k');
      assert.equal(
        new URL(raw).searchParams.get('X-Amz-SignedHeaders'),
        'host',
        `${label}: signed headers`,
      );
    }
    assert.equal(
      signed.override,
      endpoint,
      'r2EndpointOverride names the endpoint the client signs for',
    );
  });
}

test('RE4 in-process: the development options are exactly region, endpoint, forcePathStyle and credentials', async () => {
  const r2 = await loadR2();
  const e = {
    NODE_ENV: 'development' as const,
    R2_ACCOUNT_ID: 'fetchd-local-placeholder',
    R2_ACCESS_KEY_ID: 'placeholder',
    R2_SECRET_ACCESS_KEY: 'placeholder',
    R2_ENDPOINT: OVERRIDE_IP,
  };
  assert.deepStrictEqual(r2.r2ClientOptions(e), {
    region: 'auto',
    endpoint: OVERRIDE_IP,
    forcePathStyle: true,
    credentials: { accessKeyId: 'placeholder', secretAccessKey: 'placeholder' },
  });
  assert.equal(await r2.makeS3Client(e).config.requestChecksumCalculation(), 'WHEN_SUPPORTED');
});

// ---- RE5: a path is not an origin -----------------------------------------------------------------------------------

test('RE5 development with a path in R2_ENDPOINT refuses to boot: not an exact origin', () => {
  const result = boot({
    NODE_ENV: 'development',
    ...ROAD,
    R2_ENDPOINT: `${OVERRIDE_IP}/storage/v1/s3`,
  });
  refused(result);
  assert.match(result.stderr, /R2_ENDPOINT/);
  assert.match(result.stderr, /not an exact origin/);
});

test('RE5 production with a path in R2_ENDPOINT lists both refusals, with no TypeError', () => {
  const result = boot({
    NODE_ENV: 'production',
    SENTRY_DSN: PLACEHOLDER_DSN,
    R2_ENDPOINT: `${OVERRIDE_IP}/storage/v1/s3`,
  });
  refused(result);
  assert.match(result.stderr, /not an exact origin/);
  assert.match(result.stderr, /development-only/);
  assert.doesNotMatch(result.stderr, /TypeError/);
});

// ---- RE6: empty is unset ---------------------------------------------------------------------------------------------

test("RE6 control: production with R2_ENDPOINT='' boots and signs for Cloudflare R2", () => {
  const signed = booted(
    boot({ NODE_ENV: 'production', SENTRY_DSN: PLACEHOLDER_DSN, R2_ENDPOINT: '' }),
  );
  assertSignedFor('GET', signed.get, R2_ORIGIN, '/k');
  assert.equal(signed.override, 'undefined');
});

// ---- RE7: one client, built one way ----------------------------------------------------------------------------------

function tsFilesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...tsFilesUnder(full));
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

test('RE7 pin: src/lib/r2.ts alone builds an S3 client, once, through r2ClientOptions', (t) => {
  const srcDir = path.join(REPO_ROOT, 'src');
  const r2Path = path.join(srcDir, 'lib', 'r2.ts');
  const files = tsFilesUnder(srcDir);
  t.diagnostic(`walked ${files.length} .ts files under src/ (nested folders included)`);
  assert.ok(files.includes(r2Path), 'the walk reaches src/lib/r2.ts');
  assert.ok(files.length > 50, `the walk found only ${files.length} files`);

  const others = files.filter((file) => file !== r2Path);
  const withToken = others.filter((file) => /\bS3Client\b/.test(fs.readFileSync(file, 'utf-8')));
  assert.deepStrictEqual(
    withToken,
    [],
    'the token S3Client is in no file under src/ but src/lib/r2.ts',
  );
  const withSdk = others.filter((file) => /['"`]@aws-sdk\//.test(fs.readFileSync(file, 'utf-8')));
  assert.deepStrictEqual(
    withSdk,
    [],
    '@aws-sdk/ is imported by no file under src/ but src/lib/r2.ts',
  );

  const r2Source = fs.readFileSync(r2Path, 'utf-8');
  // The client-s3 import names S3Client, its config type and commands only: not the aggregated `S3` class, which
  // builds a client without the token S3Client (mmd87 NIT-1).
  const clientImport = /import\s*\{([^}]*)\}\s*from\s*'@aws-sdk\/client-s3'/.exec(r2Source);
  assert.ok(clientImport, "src/lib/r2.ts imports from '@aws-sdk/client-s3' by name");
  const names = (clientImport[1] ?? '')
    .split(',')
    .map((name) => name.replace(/^\s*type\s+/, '').trim())
    .filter((name) => name.length > 0);
  const notAllowed = names.filter(
    (name) => name !== 'S3Client' && name !== 'S3ClientConfig' && !/Command$/.test(name),
  );
  assert.deepStrictEqual(notAllowed, [], 'client-s3 names: S3Client, S3ClientConfig, *Command');

  assert.equal(
    occurrences(r2Source, 'new S3Client('),
    1,
    'new S3Client( occurs once in src/lib/r2.ts',
  );
  assert.match(
    r2Source,
    /export function makeS3Client\(e: R2ClientEnv\): S3Client \{\s*return new S3Client\(r2ClientOptions\(e\)\);\s*\}/,
    'the one constructor is makeS3Client, built from r2ClientOptions',
  );
  const factoryCalls = files.reduce(
    (sum, file) => sum + occurrences(fs.readFileSync(file, 'utf-8'), 'makeS3Client('),
    0,
  );
  assert.equal(
    factoryCalls,
    2,
    'makeS3Client( occurs twice in src/: its definition and the singleton',
  );
  assert.match(
    r2Source,
    /\nconst s3Singleton = makeS3Client\(env\);\n/,
    'the singleton is makeS3Client(env)',
  );

  // The boot line the Mac road's photo alarm reads (mmf88 LOW-1; DECISIONS 1672). Its `bin/media-check.sh` finds the
  // line in run/api.log by the text `R2_ENDPOINT override is ON` and takes the endpoint from that line's `r2_endpoint`
  // field: renamed, the alarm says "not active" every minute while photos are live. The script lives in the umbrella
  // (`product/rebuild/build/units/O-M1-mac/`), outside this repo, so only this side is pinned here.
  const indexSource = fs.readFileSync(path.join(srcDir, 'index.ts'), 'utf-8');
  assert.ok(
    indexSource.includes('r2_endpoint: r2EndpointOverride'),
    'src/index.ts logs the field r2_endpoint: r2EndpointOverride (the Mac road reads it)',
  );
  assert.ok(
    indexSource.includes('R2_ENDPOINT override is ON'),
    'src/index.ts logs the text "R2_ENDPOINT override is ON" (the Mac road finds the line by it)',
  );
  assert.match(
    indexSource,
    /app\.log\.\w+\(\s*\{[^{}]*\br2_endpoint: r2EndpointOverride\b[^{}]*\},\s*`R2_ENDPOINT override is ON\b/,
    'the field and the text are in one log call, so on one line of run/api.log',
  );
});
