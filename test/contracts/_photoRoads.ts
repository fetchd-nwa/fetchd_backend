import { randomUUID } from 'node:crypto';
import type { LightMyRequestResponse } from 'fastify';
import sharp from 'sharp';
import type { Principal } from '../../src/auth/principal.js';
import type { MediaPurpose } from '../../src/contracts/wire.js';
import { registerMediaRoute, type MediaRouteOpts } from '../../src/routes/media.js';
import { FIXTURE_IDS } from './_fixture.js';
import {
  FIXTURE_OWNER_PRINCIPAL,
  FIXTURE_STAFF_PRINCIPAL,
  makeContractApp,
  type LogCapture,
} from './_harness.js';
import type { R2Stub } from './_r2Stub.js';
import { withTestBus } from './_realtime.js';

/**
 * The two roads a photo comes in by (O-HEIC), for the photo tests: the staff proxy
 * (`POST /media/upload`) and the register road (`POST /media`). One app per request.
 */

export const OWNER_SCOPE = `owner-${FIXTURE_IDS.ownerId}`;
export const STAFF_SCOPE = `staff-${FIXTURE_IDS.staffDonavanId}`;
export const REPORT_PHOTO = `purpose=report-photo&report_id=${FIXTURE_IDS.reportFoundationId}`;
export const REPORT_VIDEO = `purpose=report-video&report_id=${FIXTURE_IDS.reportFoundationId}`;

export function mediaApp(
  principal: Principal,
  opts: Pick<MediaRouteOpts, 'r2' | 'maxCleanPngBytes'>,
  log?: LogCapture,
) {
  const { app, authenticate } = makeContractApp(principal, log);
  withTestBus(app);
  registerMediaRoute(app, { authenticate, ...opts });
  return app;
}

/** The staff proxy. */
export function upload(
  r2: R2Stub,
  args: {
    query: string;
    type: string;
    bytes: Buffer;
    key?: string;
    log?: LogCapture;
    maxCleanPngBytes?: number;
  },
): Promise<LightMyRequestResponse> {
  const { maxCleanPngBytes } = args;
  return mediaApp(FIXTURE_STAFF_PRINCIPAL, { r2, maxCleanPngBytes }, args.log).inject({
    method: 'POST',
    url: `/media/upload?${args.query}`,
    headers: { 'content-type': args.type, 'idempotency-key': args.key ?? `pc-${randomUUID()}` },
    payload: args.bytes,
  });
}

export interface RegisterArgs {
  principal?: Principal;
  purpose: MediaPurpose;
  key: string;
  dogId?: string;
  reportId?: string;
  idempotencyKey?: string;
  log?: LogCapture;
  maxCleanPngBytes?: number;
}

/** The register road: the bytes are already in the store at `key`. */
export function register(r2: R2Stub, args: RegisterArgs): Promise<LightMyRequestResponse> {
  const { principal = FIXTURE_OWNER_PRINCIPAL, maxCleanPngBytes } = args;
  return mediaApp(principal, { r2, maxCleanPngBytes }, args.log).inject({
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
export function landed(
  r2: R2Stub,
  purpose: MediaPurpose,
  scope: string,
  object: { type: string; bytes: Uint8Array; ext?: string },
): string {
  const key = `${purpose}/${scope}/${randomUUID()}${object.ext ?? '.jpg'}`;
  r2.seedObject({ key, contentType: object.type, bytes: object.bytes });
  return key;
}

/** Every sharp pipeline's methods, for a test that counts, holds or stands in for a decode. */
export const sharpMethods = (sharp as unknown as { prototype: sharp.Sharp }).prototype;

/** How long a broken wait may last before the test says so. Nothing passes by waiting it out. */
const TOO_LONG_MS = 10_000;

/** Turn the event loop until `ready`; false if it never is, for an assertion to say. */
export async function until(ready: () => boolean): Promise<boolean> {
  const end = Date.now() + TOO_LONG_MS;
  while (!ready()) {
    if (Date.now() > end) return false;
    await new Promise((turn) => setImmediate(turn));
  }
  return true;
}

/** A request's status, or that it never got one. */
export async function statusOf(
  request: Promise<{ statusCode: number }>,
): Promise<number | 'still waiting'> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'still waiting'>((resolve) => {
    timer = setTimeout(resolve, TOO_LONG_MS, 'still waiting');
  });
  try {
    return await Promise.race([request.then((res) => res.statusCode), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Something held shut until the test opens it. */
export function gate(): { opened: Promise<void>; open: () => void } {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}
