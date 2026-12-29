import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requirePrincipal, resolveAuthHook, type AuthRouteOptions } from '../auth/plugin.js';
import {
  MEDIA_PURPOSES,
  type UploadsSignRequest,
  type UploadsSignResponse,
} from '../contracts/wire.js';
import type { Equal, Expect } from '../contracts/typeAsserts.js';
import { ApiError } from '../lib/errors.js';
import {
  MAX_UPLOAD_BYTES,
  assertContentTypeMatchesPurpose,
  assertNotProxyOnly,
  bareContentType,
  mediaObjectKey,
  uploadScope,
  uploadTooLarge,
} from '../lib/mediaKeys.js';
import { defaultR2Client, type R2Client } from '../lib/r2.js';
import { formatZodIssues } from '../lib/zodIssues.js';

/**
 * `POST /uploads/sign` `[auth]` — issue a presigned R2 PUT URL the client
 * uploads bytes directly to. The server generates the R2 object key (clients
 * can't choose or collide) and returns it alongside the URL + Content-Type
 * header the FE must echo on the PUT. The client follows up with
 * `POST /media` to record the upload + kick off derivative processing
 * (DATA-CONTRACT §C.2).
 *
 * Auth: any authenticated principal (owner or staff). The signed URL is
 * short-lived; abuse vectors are bounded by the TTL. The server generates the
 * key under `{purpose}/{owner_id-or-staff_id}/{uuid}` so a leaked credential
 * can't write to another principal's path namespace.
 *
 * Refusals, in order: a malformed payload 400; a purpose only the staff proxy
 * takes 403; a type the purpose does not take 400; a claimed size over the cap
 * 422. Each 400 and 422 leaves one warn line saying why: her video's refusal
 * left none (#135).
 *
 * No `Idempotency-Key` required — this route doesn't write to the DB.
 * A client retry just gets a new presigned URL + new key; orphan keys
 * never referenced by POST /media stay in R2 until a Day-20+ cleanup
 * sweep finds them.
 */

const PUT_URL_TTL_SECONDS = 60 * 15; // 15 min — long enough for a slow connection

// §5.4 swap (1.13.0): the hand-listed enum collapsed onto the contract tuple.
// Member-for-member identical to the list it replaces (proof in the lane patch),
// so accept/reject behavior is unchanged — this is not a tightening (§14.1).
const mediaPurposeSchema = z.enum(MEDIA_PURPOSES);

const bodySchema = z
  .object({
    purpose: mediaPurposeSchema,
    content_type: z.string().min(1),
    // The cap is the handler's: over it is 422 `media_too_large`, not a malformed payload (#135).
    byte_size: z.number().int().positive(),
  })
  .strict();

// Both shapes promoted to the contract at 1.13.0 under their original names
// (§4.4 grandfathering) and re-exported so no consumer moves.
export type { UploadsSignRequest, UploadsSignResponse } from '../contracts/wire.js';

// §5.1.3 — the wire request type IS this schema's input. `z.input`, not
// `z.infer`: the wire documents what a client may SEND. Exported so no
// unused-locals rule can eat the pin.
export type UploadsSignBodyConformance = Expect<
  Equal<z.input<typeof bodySchema>, UploadsSignRequest>
>;

export interface UploadsSignRouteOpts extends AuthRouteOptions {
  /** Override the R2 client (contract tests inject the stub). */
  r2?: R2Client;
}

export function registerUploadsSignRoute(
  app: FastifyInstance,
  opts: UploadsSignRouteOpts = {},
): void {
  const authHook = resolveAuthHook(opts);
  const r2 = opts.r2 ?? defaultR2Client;

  app.post(
    '/uploads/sign',
    { preHandler: [authHook] },
    async (request): Promise<UploadsSignResponse> => {
      const principal = requirePrincipal(request);
      const parsed = bodySchema.safeParse(request.body);
      if (!parsed.success) {
        const paths = parsed.error.issues.map((issue) => issue.path.join('.') || '(root)');
        logRefusal(request.log, `schema: ${paths.join(', ')}`, request.body);
        throw new ApiError(
          'bad_request',
          `invalid upload sign payload: ${formatZodIssues(parsed.error)}`,
        );
      }
      const { purpose, content_type, byte_size } = parsed.data;

      // Item 110 Slice 2: a purpose staff upload only through `POST /media/upload` is 403 for
      // any caller, before the content-type check and before anything is signed.
      assertNotProxyOnly(purpose);
      try {
        assertContentTypeMatchesPurpose(purpose, content_type);
      } catch (err) {
        logRefusal(request.log, 'type', parsed.data);
        throw err;
      }
      if (byte_size > MAX_UPLOAD_BYTES) {
        logRefusal(request.log, 'size', parsed.data);
        throw uploadTooLarge();
      }

      const key = mediaObjectKey(purpose, uploadScope(principal), content_type);

      const { url, headers } = await r2.signPutUrl({
        key,
        contentType: content_type,
        expiresSeconds: PUT_URL_TTL_SECONDS,
      });

      const expiresAt = new Date(Date.now() + PUT_URL_TTL_SECONDS * 1000).toISOString();

      // The claimed size is only a claim: the URL signs no length, so `POST /media`
      // measures what landed. Logged so a small claim that arrives large is visible.
      request.log.info({ purpose, byteSize: byte_size }, 'r2 upload signed');

      return { url, headers, key, expires_at: expiresAt };
    },
  );
}

/**
 * The one line a refused sign leaves. `body` may be anything a client sent, so only the three
 * fields that say what was refused are read, and only a short string or a number is logged; the
 * type without its parameters, which can carry a file name.
 */
function logRefusal(log: FastifyBaseLogger, reason: string, body: unknown): void {
  const sent = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const loggable = (value: unknown): string | number =>
    typeof value === 'number'
      ? value
      : typeof value === 'string'
        ? value.slice(0, 100)
        : typeof value;
  const type = sent['content_type'];
  log.warn(
    {
      uploadCheck: 'refused',
      reason,
      purpose: loggable(sent['purpose']),
      contentType: loggable(typeof type === 'string' ? bareContentType(type) : type),
      byteSize: loggable(sent['byte_size']),
    },
    'upload refused at sign',
  );
}
