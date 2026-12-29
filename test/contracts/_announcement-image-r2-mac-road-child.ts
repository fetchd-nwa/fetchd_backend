/**
 * Seam probe r29 (Fable), the CHILD: Announcements S3's photo road on O-MAC-MEDIA's development-only
 * `R2_ENDPOINT`, through the REAL `defaultR2Client` (no `r2` injected anywhere but the one control).
 * Started by `announcement-image-r2-mac-road.test.ts` with NODE_ENV=development and R2_ENDPOINT naming the
 * parent's in-process S3 stand-in. Writes one JSON object to SEAM_OUT.
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import sharp from 'sharp';
import type { MediaWire } from '../../src/contracts/wire.js';
import { pool } from '../../src/db/pool.js';
import { registerMediaRoute } from '../../src/routes/media.js';
import { runMediaDerivativesOnce } from '../../src/workers/mediaDerivatives.js';
import { AT, cleanAnnouncementPush, postAnnouncement, staffApp } from '../contracts/_announcementPush.js';
import {
  FIXTURE_OWNER_PRINCIPAL,
  FIXTURE_STAFF_PRINCIPAL,
  makeContractApp,
} from '../contracts/_harness.js';
import { makeR2Stub } from '../contracts/_r2Stub.js';
import { withTestBus } from '../contracts/_realtime.js';

const out: Record<string, unknown> = {};
const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

async function main(): Promise<void> {
  const r2 = await import('../../src/lib/r2.js');
  const envMod = await import('../../src/env.js');
  out.nodeEnv = envMod.env.NODE_ENV;
  out.override = String(r2.r2EndpointOverride);
  out.bucket = envMod.env.R2_BUCKET;

  // The production entry-point shape: registerMediaRoute with NO r2 option → defaultR2Client.
  const realApp = (principal: typeof FIXTURE_STAFF_PRINCIPAL) => {
    const { app, authenticate } = makeContractApp(principal);
    withTestBus(app);
    registerMediaRoute(app, { authenticate });
    return app;
  };

  const png = await sharp({
    create: { width: 640, height: 480, channels: 3, background: { r: 30, g: 120, b: 200 } },
  })
    .png()
    .toBuffer();
  out.uploadedSha = sha(png);

  // 1. staff upload through the proxy's fourth arm.
  const up = await realApp(FIXTURE_STAFF_PRINCIPAL).inject({
    method: 'POST',
    url: '/media/upload?purpose=announcement-image',
    headers: { 'idempotency-key': `seam-${randomUUID()}`, 'content-type': 'image/png' },
    payload: png,
  });
  out.uploadStatus = up.statusCode;
  if (up.statusCode !== 201) {
    out.uploadBody = up.body;
    return;
  }
  const made = up.json<MediaWire>();
  out.mediaId = made.id;
  out.uploadUrl = made.url;
  const { rows } = await pool.query<{ object_key: string; owner_id: string | null }>(
    'SELECT object_key, owner_id FROM media_assets WHERE id = $1',
    [made.id],
  );
  out.objectKey = rows[0]?.object_key;
  out.ownerId = rows[0]?.owner_id ?? null;

  // 2. a live announcement shows it.
  const post = await postAnnouncement(staffApp({ at: AT.tue1400 }), {
    category: 'team',
    title: 'Pool party Saturday',
    target_location: null,
    image_id: made.id,
  });
  out.postImageId = post.image_id;

  // 3. the family reads it, and fetches the address it was given.
  const read = await realApp(FIXTURE_OWNER_PRINCIPAL).inject({ method: 'GET', url: `/media/${made.id}` });
  out.readStatus = read.statusCode;
  const wire = read.statusCode === 200 ? read.json<MediaWire>() : undefined;
  out.readUrl = wire?.url;
  if (wire !== undefined) {
    const got = await fetch(wire.url);
    out.fetchStatus = got.status;
    out.fetchType = got.headers.get('content-type');
    out.fetchSha = sha(new Uint8Array(await got.arrayBuffer()));
  }

  // 4. the derivatives worker, on the real client too (getObjectBytes + three putObjectBytes).
  const tick = await runMediaDerivativesOnce({ limit: 50 });
  const mine = tick.results.find((r) => r.mediaAssetId === made.id);
  out.derivativeOutcome = mine ?? null;
  out.derivativeOthers = tick.results.filter((r) => r.mediaAssetId !== made.id).length;

  // 5. the family reads again: the copies' addresses, each fetched.
  const again = await realApp(FIXTURE_OWNER_PRINCIPAL).inject({ method: 'GET', url: `/media/${made.id}` });
  out.rereadStatus = again.statusCode;
  const wire2 = again.statusCode === 200 ? again.json<MediaWire>() : undefined;
  const derivatives = (wire2?.derivatives ?? {}) as Record<string, unknown>;
  out.derivativesWire = derivatives;
  const fetched: Record<string, unknown> = {};
  for (const [label, value] of Object.entries(derivatives)) {
    const url = typeof value === 'string' ? value : (value as { url?: string } | null)?.url;
    if (typeof url !== 'string') continue;
    const got = await fetch(url);
    const bytes = new Uint8Array(await got.arrayBuffer());
    const meta = got.status === 200 ? await sharp(Buffer.from(bytes)).metadata() : undefined;
    fetched[label] = { url, status: got.status, type: got.headers.get('content-type'), width: meta?.width, format: meta?.format };
  }
  out.derivativesFetched = fetched;

  // 6. CONTROL: the same upload through an app with the tests' stub injected (S3's own tests' shape).
  const stub = makeR2Stub();
  const { app: stubApp, authenticate } = makeContractApp(FIXTURE_STAFF_PRINCIPAL);
  withTestBus(stubApp);
  registerMediaRoute(stubApp, { authenticate, r2: stub });
  const stubbed = await stubApp.inject({
    method: 'POST',
    url: '/media/upload?purpose=announcement-image',
    headers: { 'idempotency-key': `seam-${randomUUID()}`, 'content-type': 'image/png' },
    payload: png,
  });
  out.stubStatus = stubbed.statusCode;
  out.stubUrl = stubbed.statusCode === 201 ? stubbed.json<MediaWire>().url : stubbed.body;
  out.stubCalls = stub.calls.map((c) => c.method);
}

main()
  .catch((err: unknown) => {
    out.threw = err instanceof Error ? `${err.name}: ${err.message}\n${err.stack ?? ''}` : String(err);
  })
  .finally(async () => {
    try {
      await cleanAnnouncementPush();
      await pool.query(`DELETE FROM media_assets WHERE purpose::text = 'announcement-image'`);
    } catch (err) {
      out.cleanupThrew = String(err);
    }
    fs.writeFileSync(process.env.SEAM_OUT as string, JSON.stringify(out, null, 2));
    process.exit(0);
  });
