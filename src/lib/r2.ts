import {
  S3Client,
  HeadObjectCommand,
  PutObjectCommand,
  GetObjectCommand,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env, type Env } from '../env.js';

/**
 * Cloudflare R2 seam (Day 17). All R2 calls flow through `R2Client`; routes +
 * the derivatives worker consume it via DI (`registerXxxRoute(app, { r2 })`)
 * so contract tests substitute an in-memory stub and the suite stays offline.
 *
 * Design choices:
 *   - **R2 is S3-API compatible** so we use the AWS SDK v3 with R2's
 *     endpoint URL (`https://<account_id>.r2.cloudflarestorage.com`) and
 *     `region: 'auto'`. No R2-specific SDK exists — the S3 SDK is the
 *     canonical path Cloudflare documents.
 *   - **The bucket is private.** Reads + writes ALWAYS go through a
 *     short-lived presigned URL — there is no public-bucket fallback. This
 *     keeps photos owner-private without RLS (DATA-CONTRACT §C.2).
 *   - **Owners upload and everyone downloads directly**, via presigned PUT and
 *     GET. The API reads an upload back once, when it is registered: a photo
 *     whole and bounded, to open it and write its clean copy (`lib/imageCheck.ts`),
 *     a video's first bytes only. Staff uploads arrive through the API's proxy.
 *   - **`deleteObject` is intentionally absent.** Per the never-delete
 *     invariant, the API soft-expires the `media_assets` row only; a Day-20+
 *     cleanup job sweeps long-expired R2 objects. Wiring delete here today
 *     would invite accidental hard-deletes from a future caller.
 *   - **A development-only endpoint (O-MAC-MEDIA; DECISIONS 1655, 1662).**
 *     `R2_ENDPOINT` points the client at another S3 server, path-style: the
 *     Mac road's local photo store, so photos show on her phone without a
 *     cloud bucket. Two guards keep it out of production, each enough alone
 *     for every named `NODE_ENV`: `env.ts` refuses the boot when it is set and
 *     the raw `NODE_ENV` is not `development` (an absent one included), and
 *     `r2ClientOptions` below ignores it outside `development`, returning the
 *     exact Cloudflare options production has always used. The process builds
 *     its one S3 client with `makeS3Client`, from those options, and nothing
 *     else in `src/` builds one; `r2EndpointOverride` is read off the same
 *     options, so the boot line naming the override names what the client
 *     signs for. Pinned by `test/r2Endpoint.test.ts` (RE1–RE7).
 *
 * The interface is narrow — only the verbs the routes and the worker call. Adding
 * a method here when a future day needs it is the rule-of-two trigger.
 */

export interface SignPutUrlArgs {
  key: string;
  contentType: string;
  /** TTL in seconds. The route picks the value; the seam doesn't default. */
  expiresSeconds: number;
}

export interface SignPutUrlResult {
  /** Presigned URL the client PUTs the bytes to. */
  url: string;
  /**
   * Headers the client is asked to send with the PUT, verbatim. `Content-Type`
   * is NOT signed (DECISIONS 1655): the store takes a PUT with any type, so
   * `POST /media` checks the type that landed.
   */
  headers: Record<string, string>;
}

export interface SignGetUrlArgs {
  key: string;
  expiresSeconds: number;
}

export interface HeadObjectResult {
  /** Byte size of the object as reported by R2. */
  bytes: number;
  /** Content-Type the client PUT with, whatever was signed. */
  contentType: string;
  etag: string;
}

export interface GetObjectBytesResult {
  bytes: Uint8Array;
  contentType: string;
}

/** A read was given `maxBytes` and the object holds more. The route says which 422 that is. */
export class ObjectTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`the object is over ${maxBytes} bytes`);
    this.name = 'ObjectTooLargeError';
  }
}

export interface R2Client {
  /**
   * Sign a PUT URL the client uploads bytes directly to. The server-generated
   * `key` is what the client passes back to POST /media after the upload
   * completes.
   *
   * The URL works until it expires, any number of times, and signs neither a
   * length nor a `Content-Type`: what landed is known only by reading it back.
   */
  signPutUrl(args: SignPutUrlArgs): Promise<SignPutUrlResult>;

  /**
   * Sign a single-use GET URL. Used by GET /media/:id after the route
   * verifies ownership. Short TTL (route-controlled — 5 min in production)
   * keeps the URL useless if it leaks; the FE re-fetches on expiry.
   */
  signGetUrl(args: SignGetUrlArgs): Promise<string>;

  /**
   * Verify an object actually exists and return its size + content-type.
   * Used by POST /media to confirm the client actually completed the PUT
   * before we INSERT a row referencing the key. If R2 returns 404 the seam
   * surfaces it as `null` (route maps to 422 `media_upload_missing`). Not answered
   * in 15 s, it throws.
   */
  headObject(args: { key: string }): Promise<HeadObjectResult | null>;

  /**
   * Fetch the raw bytes of an object: the derivatives worker its source photo,
   * and `POST /media` the photo it is about to open. With `maxBytes` the read is
   * bounded by itself, whatever a `headObject` said before it: over it, the read
   * stops and throws {@link ObjectTooLargeError}. Bounded or not, one not done in
   * 15 s throws too. An object emptied meanwhile is no bytes.
   */
  getObjectBytes(args: { key: string; maxBytes?: number }): Promise<GetObjectBytesResult>;

  /** An object's first `bytes` bytes (fewer when it holds fewer), in 15 s: enough to tell a photo from a video. */
  getObjectPrefix(args: { key: string; bytes: number }): Promise<Uint8Array>;

  /**
   * Upload bytes directly (server-side, no presign): the staff proxy's files, a
   * registered photo's clean copy, and the worker's thumb/feed/lightbox WebPs.
   * The `key` is server-generated. Not done in 30 s, it throws, though the object may
   * have landed: the same key again writes the same object.
   */
  putObjectBytes(args: { key: string; contentType: string; bytes: Uint8Array }): Promise<void>;
}

/** What the S3 client's options are made of: a slice of the parsed environment. */
export type R2ClientEnv = Pick<
  Env,
  'NODE_ENV' | 'R2_ACCOUNT_ID' | 'R2_ACCESS_KEY_ID' | 'R2_SECRET_ACCESS_KEY' | 'R2_ENDPOINT'
>;

function cloudflareEndpoint(accountId: string): string {
  return `https://${accountId}.r2.cloudflarestorage.com`;
}

/**
 * The options the one S3 client is built from (O-MAC-MEDIA guard 2). For every `NODE_ENV` but
 * `development`, or with no override, exactly the object production has always used: Cloudflare R2's
 * endpoint, `region: 'auto'`, the credentials, and no other key, whatever `R2_ENDPOINT` holds. Only
 * `development` with `R2_ENDPOINT` points elsewhere, path-style (the local store serves no virtual
 * hosts). `region` stays `'auto'` on both roads: the local store runs with that region.
 */
export function r2ClientOptions(e: R2ClientEnv): S3ClientConfig {
  const cloudflare: S3ClientConfig = {
    region: 'auto',
    endpoint: cloudflareEndpoint(e.R2_ACCOUNT_ID),
    credentials: {
      accessKeyId: e.R2_ACCESS_KEY_ID,
      secretAccessKey: e.R2_SECRET_ACCESS_KEY,
    },
  };
  if (e.NODE_ENV !== 'development' || e.R2_ENDPOINT === undefined) return cloudflare;
  return { ...cloudflare, endpoint: e.R2_ENDPOINT, forcePathStyle: true };
}

/** The one S3 client factory: nothing else in `src/` constructs a client. */
export function makeS3Client(e: R2ClientEnv): S3Client {
  return new S3Client(r2ClientOptions(e));
}

const s3Singleton = makeS3Client(env);

/**
 * The endpoint the client signs for when it is not Cloudflare R2's (the development override is live),
 * else `undefined`. Read off the options the client is built from, so `index.ts`'s boot line, which the
 * Mac road's `bin/media-check.sh` reads, names exactly what the client signs for.
 */
export const r2EndpointOverride: string | undefined = endpointOverrideIn(
  r2ClientOptions(env),
  env.R2_ACCOUNT_ID,
);

function endpointOverrideIn(options: S3ClientConfig, accountId: string): string | undefined {
  return typeof options.endpoint === 'string' && options.endpoint !== cloudflareEndpoint(accountId)
    ? options.endpoint
    : undefined;
}

/**
 * Default production R2 client. Wraps the AWS SDK v3 with R2's endpoint.
 * Errors from R2 are surfaced as they are (S3ServiceException subclasses), less
 * the object's key ({@link keyless}); callers either swallow + log (post-commit
 * worker) or re-throw (sync route paths).
 * The seam intentionally does NOT translate S3 errors to ApiError — that's
 * the route's job, with context about which operation failed.
 */
export const defaultR2Client: R2Client = {
  async signPutUrl({ key, contentType, expiresSeconds }) {
    const command = new PutObjectCommand({
      Bucket: env.R2_BUCKET,
      Key: key,
      ContentType: contentType,
    });
    const url = await getSignedUrl(s3Singleton, command, { expiresIn: expiresSeconds });
    return {
      url,
      headers: { 'Content-Type': contentType },
    };
  },

  async signGetUrl({ key, expiresSeconds }) {
    const command = new GetObjectCommand({
      Bucket: env.R2_BUCKET,
      Key: key,
    });
    return getSignedUrl(s3Singleton, command, { expiresIn: expiresSeconds });
  },

  async headObject({ key }) {
    try {
      const out = await keyless(
        s3Singleton.send(
          new HeadObjectCommand({
            Bucket: env.R2_BUCKET,
            Key: key,
          }),
          { abortSignal: AbortSignal.timeout(READ_TIMEOUT_MS) },
        ),
      );
      return {
        bytes: out.ContentLength ?? 0,
        contentType: out.ContentType ?? 'application/octet-stream',
        etag: (out.ETag ?? '').replace(/"/g, ''),
      };
    } catch (err) {
      // The SDK throws NotFound (404) or NoSuchKey for missing objects.
      // Surface as null so the route maps to a typed 422 rather than 500;
      // any other error (auth, transport) re-throws so it surfaces in logs.
      if (isNotFoundError(err)) return null;
      throw err;
    }
  },

  async getObjectBytes({ key, maxBytes }) {
    if (maxBytes !== undefined) {
      const { bytes, contentType } = await readFirstBytes(key, maxBytes + 1);
      if (bytes.byteLength > maxBytes) throw new ObjectTooLargeError(maxBytes);
      return { bytes, contentType };
    }
    const out = await keyless(
      s3Singleton.send(
        new GetObjectCommand({
          Bucket: env.R2_BUCKET,
          Key: key,
        }),
        { abortSignal: AbortSignal.timeout(READ_TIMEOUT_MS) },
      ),
    );
    if (out.Body === undefined) {
      throw new Error('R2 getObject: empty Body');
    }
    const bytes = await out.Body.transformToByteArray();
    return {
      bytes,
      contentType: out.ContentType ?? 'application/octet-stream',
    };
  },

  async getObjectPrefix({ key, bytes }) {
    return (await readFirstBytes(key, bytes)).bytes;
  },

  async putObjectBytes({ key, contentType, bytes }) {
    await keyless(
      s3Singleton.send(
        new PutObjectCommand({
          Bucket: env.R2_BUCKET,
          Key: key,
          ContentType: contentType,
          Body: bytes,
        }),
        { abortSignal: AbortSignal.timeout(PUT_TIMEOUT_MS) },
      ),
    );
  },
};

/**
 * A store call whose error does not name the object. S3 puts the key in an error's body and the SDK
 * copies it onto the error, which is logged whole and pages; an upload's key holds a family's id.
 */
async function keyless<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (err) {
    if (typeof err === 'object' && err !== null) {
      Reflect.deleteProperty(err, 'Key');
      Reflect.deleteProperty(err, 'Resource');
    }
    throw err;
  }
}

/**
 * When a call to the store is cut off, its body included: every one ends, because the client has
 * fifty connections and a call the store never answers keeps one (O-HEIC, Revision 2c point 3). A
 * HEAD or a read has the phone's own limit on a request (`apiClient.ts`): past it nobody is there
 * for the answer. A PUT has twice that, for a copy of tens of megabytes.
 */
const READ_TIMEOUT_MS = 15_000;
const PUT_TIMEOUT_MS = 30_000;

/**
 * An object's first `limit` bytes. The `Range` asks the store for no more; the count holds even if
 * the store ignores it, and leaving the loop destroys the stream, so nothing past them is pulled.
 * A `Range` on an empty object is a 416: no bytes. The whole read is cut off after
 * {@link READ_TIMEOUT_MS}: a photo is read in its turn (`photoTurns.ts`), and a read the store
 * never finished would otherwise stop every photo after it.
 */
async function readFirstBytes(key: string, limit: number): Promise<GetObjectBytesResult> {
  const out = await keyless(
    s3Singleton.send(
      new GetObjectCommand({ Bucket: env.R2_BUCKET, Key: key, Range: `bytes=0-${limit - 1}` }),
      { abortSignal: AbortSignal.timeout(READ_TIMEOUT_MS) },
    ),
  ).catch((err: unknown) => {
    if (isEmptyRangeError(err)) return null;
    throw err;
  });
  const chunks: Uint8Array[] = [];
  let held = 0;
  // In Node the SDK's body is a Readable; its type also covers a browser's.
  for await (const chunk of (out?.Body ?? []) as AsyncIterable<Uint8Array>) {
    chunks.push(chunk);
    held += chunk.byteLength;
    if (held >= limit) break;
  }
  return {
    bytes: Buffer.concat(chunks).subarray(0, limit),
    contentType: out?.ContentType ?? 'application/octet-stream',
  };
}

function isEmptyRangeError(err: unknown): boolean {
  const e = err as { name?: unknown; $metadata?: { httpStatusCode?: unknown } } | null;
  return e?.name === 'InvalidRange' || e?.$metadata?.httpStatusCode === 416;
}

function isNotFoundError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false;
  const e = err as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  if (e.name === 'NotFound' || e.name === 'NoSuchKey') return true;
  if (e.$metadata !== undefined && e.$metadata.httpStatusCode === 404) return true;
  return false;
}
