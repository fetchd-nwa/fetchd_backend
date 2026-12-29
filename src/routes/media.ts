import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { requirePrincipal, resolveAuthHook, type AuthRouteOptions } from '../auth/plugin.js';
import {
  MEDIA_PURPOSES,
  type MediaWire,
  type PostMediaRequest,
  type PostMediaUploadAnnouncementImageQuery,
  type PostMediaUploadClassWeekQuery,
  type PostMediaUploadMessageAttachmentQuery,
  type PostMediaUploadQuery,
} from '../contracts/wire.js';
import type { Equal, Expect } from '../contracts/typeAsserts.js';
import { announcementsRepository } from '../db/repositories/announcementsRepository.js';
import { dogsRepository } from '../db/repositories/dogsRepository.js';
import {
  mediaAssetsRepository,
  ownsMedia,
  type MediaAssetRow,
  type MediaKind,
  type MediaPurpose,
} from '../db/repositories/mediaAssetsRepository.js';
import { mediaDerivativeJobsRepository } from '../db/repositories/mediaDerivativeJobsRepository.js';
import { reportsRepository } from '../db/repositories/reportsRepository.js';
import { threadsRepository } from '../db/repositories/threadsRepository.js';
import { classMeetings, cohorts, mediaAssets } from '../db/schema/schema.js';
import { live } from '../db/softExpire.js';
import type { Tx } from '../db/tx.js';
import { hashRequestBody, requireIdempotencyKey, withMutation } from '../db/mutation.js';
import { liveThreadsAttaching } from '../realtime/mediaThreads.js';
import { threadPublisherFor } from '../realtime/publish.js';
import { ApiError } from '../lib/errors.js';
import {
  IMAGE_SIGNATURE_BYTES,
  cleanPhoto,
  refuseEmptyUpload,
  refusePhotoSentAsVideo,
  type CleanPhoto,
} from '../lib/imageCheck.js';
import {
  MAX_UPLOAD_BYTES,
  assertContentTypeMatchesPurpose,
  assertNotProxyOnly,
  assertOwnUploadKey,
  bareContentType,
  cleanKey,
  mediaKindForContentType,
  mediaObjectKey,
  uploadScope,
  uploadTooLarge,
} from '../lib/mediaKeys.js';
import { photoTurns } from '../lib/photoTurns.js';
import {
  requireOwner,
  requireStaff,
  type OwnerPrincipal,
  type StaffPrincipal,
} from '../lib/principalNarrows.js';
import {
  ObjectTooLargeError,
  defaultR2Client,
  type HeadObjectResult,
  type R2Client,
} from '../lib/r2.js';
import { uuidId } from '../lib/uuidId.js';
import { formatZodIssues } from '../lib/zodIssues.js';

/**
 * Media surface (Day 17 + Day-19c staff-author arm, DATA-CONTRACT §C.2):
 *
 *   - `POST /media`        `[auth]`  — register an upload landed in R2
 *   - `GET /media/:id`     `[auth]`  — ownership-checked presigned GET
 *   - `DELETE /media/:id`  `[auth]`  — soft-expire (R2 bytes retained)
 *
 * Two POST arms, split on `purpose`:
 *   - **Owner uploads:** dog-profile, owner-avatar, message-attachment.
 *     `dog-profile` requires the principal to own the dog; the other two
 *     scope to the principal's own owner_id. A staff principal POSTing one
 *     of these → 403 (owner-only). `createdBy='owner'`.
 *   - **Staff report media (Day-19c):** report-photo, report-video. Staff-
 *     authored — the route resolves `report_id → report.dog_id →
 *     dogs.owner_id` and stamps that owner on the row, so the dog's owner
 *     (not the staffer) can read it back via the owner-scoped GET. An owner
 *     principal POSTing one of these → 403 (staff-only). `createdBy='staff'`.
 *
 *   - **Staff conversation media (wire 9.2.0, O-MSG-LIVE; her answer 6):** a
 *     staffer's photo or video for a thread, through the `POST /media/upload`
 *     proxy's second arm (`purpose=message-attachment&thread_id=…`). The row is
 *     stamped with that thread's owner and `createdBy='staff'`.
 *
 *   - **A class week's photos and videos (item 110 Slice 2):** the proxy's third
 *     arm (`purpose=class-week&class_meeting_id=…`). The row has NO owner
 *     (`ownsMedia` answers no for every family), `createdBy='staff'`, and
 *     the week set; families read it only in the weeks reads. `POST /media`
 *     and `POST /uploads/sign` refuse the purpose (`assertNotProxyOnly`).
 *
 *   - **An announcement's photo (wire 9.3.0-pre.16, O-ANNOUNCE-FIXES S3, item
 *     126):** the proxy's fourth arm (`purpose=announcement-image`, nothing
 *     else). The row has NO owner, no dog, no report and no week, is an image,
 *     and `createdBy='staff'`; an announcement shows it through its `image_id`.
 *     `POST /media` and `POST /uploads/sign` refuse the purpose too.
 *
 * Read/delete scope: an owner sees + soft-expires only their own media
 * (cross-tenant → 404, never reveal existence), with one read arm by purpose
 * (9.3.0-pre.16): she may also GET an `'announcement-image'` row while a live
 * announcement shows it. From 9.2.0 she never soft-expires a row the
 * school uploaded (`created_by = 'staff'`, A2 OL5): a staffer's conversation
 * photo or report photo stamped with her id reads as hers but is the school's
 * record, so her DELETE of it is the same 404. Staff are cross-owner trusted
 * — the staff portal reads dogs/bookings/threads cross-owner, so a staffer
 * may GET/DELETE any live media (reviewing a report needs the dog's photos
 * regardless of which owner authored them).
 *
 * What is stored (O-HEIC, wire 9.3.0-pre.96): on both roads a photo is opened
 * before anything is recorded, and the row names the server's own clean copy: a
 * JPEG or PNG, upright, with no position. One that does not open is 422
 * `media_unreadable`. So an image row exists only if its original opens. A video
 * is stored as sent; a photo declared as a video is refused. At most two photos are
 * open at a time ({@link openInTurn}); the rest wait.
 *
 * Lifecycle:
 *   1. `POST /uploads/sign` → PUT bytes directly to R2.
 *   2. `POST /media {key, purpose, dog_id?|report_id?}` → the landed object is
 *      checked, and a photo's clean copy written beside it
 *      ({@link checkLandedUpload}) → INSERT media_assets row + enqueue a
 *      `media_derivative_jobs` row in the same tx (rolls back together on any
 *      post-insert failure).
 *   3. Background: the derivatives worker (`runMediaDerivativesOnce`,
 *      composed into the scheduler tick) claims the job, runs sharp,
 *      writes thumb/feed/lightbox WebPs to R2, updates `media_assets.
 *      derivatives` + `blurhash` + `width`/`height`.
 *   4. Client: `GET /media/:id` returns a short-lived signed URL rendered
 *      via expo-image (owner app) / `<img>` (portal). Signed-URL refresh on
 *      TTL expiry is a client concern.
 */

const GET_URL_TTL_SECONDS = 60 * 5; // 5 min — short enough to be useless if leaked

const paramsSchema = z.object({
  id: uuidId(),
});

// §5.4 swap (1.13.0) — see uploadsSign.ts for the identical collapse. Member
// set, and therefore accept/reject behavior, is unchanged.
const mediaPurposeSchema = z.enum(MEDIA_PURPOSES);

const postBodySchema = z
  .object({
    key: z.string().min(1),
    purpose: mediaPurposeSchema,
    dog_id: uuidId().nullable().optional(),
    report_id: uuidId().nullable().optional(),
  })
  .strict();

type PostMediaBody = z.infer<typeof postBodySchema>;

// §5.1.3 — `PostMediaRequest` (wire) IS this schema's input. `z.input`, not
// `z.infer`; `PostMediaBody` above stays `z.infer` because it types the
// POST-PARSE value the handlers pass around.
export type PostMediaBodyConformance = Expect<
  Equal<z.input<typeof postBodySchema>, PostMediaRequest>
>;

/**
 * POST /media/upload query — the staff report-media proxy. The bytes ride in
 * the request body (raw, parsed as a Buffer in the scoped parser below); the
 * metadata rides here. report_id is required (the row's owner resolves through
 * it); dog_id is derived from the report, never supplied.
 */
const uploadQuerySchema = z
  .object({
    purpose: z.enum(['report-photo', 'report-video']),
    report_id: uuidId(),
  })
  .strict();

// §5.1.3 — the query half of the staff proxy path.
export type PostMediaUploadQueryConformance = Expect<
  Equal<z.input<typeof uploadQuerySchema>, PostMediaUploadQuery>
>;

/**
 * POST /media/upload query, its second arm (wire 9.2.0, O-MSG-LIVE; design §4 W7;
 * her answer 6): a staffer's photo or video for a conversation. `thread_id` is a
 * uuid (CR4: malformed → 400); the row is stamped with that LIVE thread's owner
 * (missing or expired → 404) and `createdBy='staff'`, so it can be attached only to
 * a staff message to that family and an owner's DELETE treats it as missing.
 */
const uploadMessageAttachmentQuerySchema = z
  .object({
    purpose: z.literal('message-attachment'),
    thread_id: uuidId(),
  })
  .strict();

// §5.1.3 — the second arm is its own interface, so the first pin above stays untouched.
export type PostMediaUploadMessageAttachmentQueryConformance = Expect<
  Equal<
    z.input<typeof uploadMessageAttachmentQuerySchema>,
    PostMediaUploadMessageAttachmentQuery
  >
>;

/**
 * POST /media/upload query, its third arm (wire 9.3.0-pre.11, item
 * 110 Slice 2): a staffer's photo or video for one class week. `class_meeting_id` names a live
 * week of a live run, else 404; the row has no owner, no dog and no report, and is the week's
 * (see {@link resolveClassWeekLinkage}). Families read it only in the weeks reads.
 */
const uploadClassWeekQuerySchema = z
  .object({
    purpose: z.literal('class-week'),
    class_meeting_id: uuidId(),
  })
  .strict();

// §5.1.3 — the third arm is its own interface too.
export type PostMediaUploadClassWeekQueryConformance = Expect<
  Equal<z.input<typeof uploadClassWeekQuerySchema>, PostMediaUploadClassWeekQuery>
>;

/**
 * POST /media/upload query, its fourth arm (wire 9.3.0-pre.16, O-ANNOUNCE-FIXES S3, item 126):
 * a staffer's photo for an announcement. The purpose alone: the row has no owner, no dog, no
 * report and no week (`media_assets_announcement_image_check`), and is an image
 * (`assertContentTypeMatchesPurpose`'s image sentence). An announcement shows it by `image_id`.
 */
const uploadAnnouncementImageQuerySchema = z
  .object({
    purpose: z.literal('announcement-image'),
  })
  .strict();

// §5.1.3 — the fourth arm is its own interface too.
export type PostMediaUploadAnnouncementImageQueryConformance = Expect<
  Equal<
    z.input<typeof uploadAnnouncementImageQuerySchema>,
    PostMediaUploadAnnouncementImageQuery
  >
>;

/** The route's schema: the four arms, told apart by `purpose`, each `.strict()`. */
const uploadQueryArmsSchema = z.discriminatedUnion('purpose', [
  uploadQuerySchema,
  uploadMessageAttachmentQuerySchema,
  uploadClassWeekQuerySchema,
  uploadAnnouncementImageQuerySchema,
]);

type UploadQuery = z.infer<typeof uploadQueryArmsSchema>;

// §5.1.3 — "The server pins its schema to the union of both arms" (wire.ts 9.2.0); the
// class-week arm makes three (9.3.0-pre.11), the announcement photo four (9.3.0-pre.16).
export type PostMediaUploadQueryArmsConformance = Expect<
  Equal<
    z.input<typeof uploadQueryArmsSchema>,
    | PostMediaUploadQuery
    | PostMediaUploadMessageAttachmentQuery
    | PostMediaUploadClassWeekQuery
    | PostMediaUploadAnnouncementImageQuery
  >
>;

// MediaWire is owned by the single-source contract (contracts/wire.ts).
export type { MediaWire };

export interface MediaRouteOpts extends AuthRouteOptions {
  /** Override the R2 client (contract tests inject the stub). */
  r2?: R2Client;
  /** Lower `cleanPhoto`'s cap on a PNG copy (contract tests: a 25 MB picture is slow to make). */
  maxCleanPngBytes?: number;
}

/** What both roads store a photo with. */
interface PhotoRoad {
  r2: R2Client;
  maxPngBytes: number | undefined;
}

export function registerMediaRoute(app: FastifyInstance, opts: MediaRouteOpts = {}): void {
  const authHook = resolveAuthHook(opts);
  const r2 = opts.r2 ?? defaultR2Client;
  const road: PhotoRoad = { r2, maxPngBytes: opts.maxCleanPngBytes };
  // 9.2.0 (pass 3 item 2, OL5): the live channel, read at registration (throws without one).
  const bus = threadPublisherFor(app);

  // -------------------------------------------------------------------------
  // POST /media — register an upload
  // -------------------------------------------------------------------------

  app.post('/media', { preHandler: [authHook] }, async (request, reply) => {
    const principal = requirePrincipal(request);
    const idempotencyKey = requireIdempotencyKey(request.headers['idempotency-key']);
    const body = parsePostBody(request.body);
    // A purpose staff upload only through `POST /media/upload` (item 110 Slice 2: `class-week`)
    // is refused here for any caller, before the split, so staff and owners read one sentence
    // and no R2 call is made. `ownerUploadLinkage`'s fall-through stays as the defence.
    assertNotProxyOnly(body.purpose);

    // Split on purpose: report-photo/report-video are staff-authored (resolve
    // report → dog → owner); the other three are owner uploads. The role gate
    // runs before any R2 round-trip so a forbidden request never touches R2.
    if (body.purpose === 'report-photo' || body.purpose === 'report-video') {
      requireStaff(principal, 'author report media');
      return authorStaffReportMedia(principal, body, idempotencyKey, road, request, reply);
    }
    requireOwner(principal, 'upload media');
    return uploadOwnerMedia(principal, body, idempotencyKey, road, request, reply);
  });

  // -------------------------------------------------------------------------
  // GET /media/:id — owner-scoped read with presigned URL
  // -------------------------------------------------------------------------

  app.get('/media/:id', { preHandler: [authHook] }, async (request): Promise<MediaWire> => {
    const principal = requirePrincipal(request);
    const parsedParams = paramsSchema.safeParse(request.params);
    if (!parsedParams.success) {
      throw new ApiError('bad_request', `invalid media id: ${formatZodIssues(parsedParams.error)}`);
    }

    const row = await mediaAssetsRepository.findById(parsedParams.data.id);
    if (row === undefined) {
      throw new ApiError('not_found', 'media not found');
    }

    // Owners see only their own media — a cross-tenant read is a 404, never a
    // 403, so existence never leaks. Staff are cross-owner trusted (the staff
    // portal reads dogs/bookings/threads cross-owner; a staffer reviewing a
    // report needs the dog's photos regardless of which owner authored them).
    // A row with no owner (a class file) is nobody's: `ownsMedia` (item 110 Slice 2).
    // One arm by purpose (wire 9.3.0-pre.16, O-ANNOUNCE-FIXES S3, item 126): an announcement
    // photo reads to any family while a live announcement shows it. It keys on the purpose,
    // never on "no owner", so a class file stays 404 here.
    if (
      principal.kind === 'owner' &&
      !ownsMedia(row, principal.ownerId) &&
      !(row.purpose === 'announcement-image' && (await announcementsRepository.showsImage(row.id)))
    ) {
      throw new ApiError('not_found', 'media not found');
    }

    return signMediaUrls(row, r2);
  });

  // -------------------------------------------------------------------------
  // DELETE /media/:id — soft-expire (R2 bytes retained for Day-20+ sweep)
  // -------------------------------------------------------------------------

  app.delete('/media/:id', { preHandler: [authHook] }, async (request, reply) => {
    const principal = requirePrincipal(request);
    const idempotencyKey = requireIdempotencyKey(request.headers['idempotency-key']);

    const parsedParams = paramsSchema.safeParse(request.params);
    if (!parsedParams.success) {
      throw new ApiError('bad_request', `invalid media id: ${formatZodIssues(parsedParams.error)}`);
    }
    const { id } = parsedParams.data;

    const attached: Array<{ id: string; owner_id: string }> = [];
    const outcome = await withMutation<null>(
      {
        principal,
        idempotencyKey,
        endpoint: 'DELETE /media/:id',
        requestHash: hashRequestBody({ id }),
        keysToInvalidate: () => [],
      },
      async (tx) => {
        // Owner: only their own row, and never one the school uploaded (A2
        // OL5: `created_by = 'staff'`, a conversation photo or a report photo
        // stamped with her id). Staff: any row (cross-owner trusted). Every
        // miss is the same 404 so existence never leaks across tenants.
        const row = await findLiveMediaUploaderInTx(tx, id);
        if (
          row === undefined ||
          (principal.kind === 'owner' &&
            (!ownsMedia(row, principal.ownerId) || row.createdBy === 'staff'))
        ) {
          throw new ApiError('not_found', 'media not found');
        }
        await mediaAssetsRepository.softExpire(tx, id);
        attached.push(...(await liveThreadsAttaching(tx, id)));
        return { status: 204, body: null };
      },
    );

    // 9.2.0 (OL5): after commit, `thread.changed` for each live thread the expired row is
    // attached in (both sides refetch; the attachment is gone from the GETs).
    if (!outcome.replayed) {
      for (const row of attached) bus.publishForThread(row, { kind: 'thread.changed' });
    }
    reply.code(outcome.status);
    return outcome.body;
  });

  registerMediaUploadProxy(app, authHook, road);
}

/**
 * POST /media/upload `[staff]` — the Day-19c portal upload path. The portal
 * (a browser) POSTs the file bytes here and the SERVER streams them to R2;
 * the browser never touches R2 (so no per-origin bucket CORS, no presigned-URL
 * exposure). The mobile path keeps the presign flow (`POST /uploads/sign` +
 * `POST /media`) — native clients aren't CORS-bound and direct upload avoids
 * proxying large photos through the API. Report photos are small, so the
 * server holding the bytes is cheap.
 *
 * Bytes ride in the raw request body (a scoped `*` content-type parser reads
 * them as a Buffer — encapsulated so the other media routes keep JSON parsing);
 * the metadata rides in the query string, one of four arms: `purpose` +
 * `report_id` (report media; the row's owner resolves through the report, see
 * {@link resolveStaffReportLinkage}) or, from wire 9.2.0, `purpose=message-
 * attachment` + `thread_id` (a conversation photo or video; the row's owner is
 * the thread's, see {@link resolveStaffThreadLinkage}), or `purpose=class-week`
 * + `class_meeting_id` (9.3.0-pre.11), or `purpose=announcement-image` alone
 * (9.3.0-pre.16: no owner, no link; an announcement names it later). Staff-only.
 */
function registerMediaUploadProxy(
  app: FastifyInstance,
  authHook: ReturnType<typeof resolveAuthHook>,
  road: PhotoRoad,
): void {
  const { r2 } = road;
  app.register(async (scope) => {
    // Within this encapsulated scope ONLY, a body of any type without a parser
    // of its own is read as a raw Buffer, up to 25 MiB: the portal sends the
    // file with its real image/video Content-Type. JSON and text keep the app's
    // parsers and their 1 MiB limit (413 above it), and the app's default JSON
    // parsing is untouched outside this scope.
    //
    // The 25 MiB sits on this parser, never on the route (O-ANNOUNCE-FIXES
    // §9, r3.5 · M1): Fastify applies a route's `bodyLimit` to every parser the
    // route uses (`fastify/lib/content-type-parser.js:235`), the JSON and text
    // ones included, so a route-level limit let an unsigned 25 MiB JSON body be
    // parsed and walked by the NUL hook before auth. Pinned by P-S6-5
    // (`test/contracts/nul-guard.test.ts`).
    scope.addContentTypeParser(
      '*',
      { parseAs: 'buffer', bodyLimit: MAX_UPLOAD_BYTES },
      (_req, body, done) => done(null, body),
    );

    scope.post(
      '/media/upload',
      { preHandler: [authHook] },
      async (request, reply): Promise<MediaWire> => {
        const principal = requirePrincipal(request);
        requireStaff(principal, 'author report media');
        const idempotencyKey = requireIdempotencyKey(request.headers['idempotency-key']);

        const query = parseUploadQuery(request.query);
        const contentType = request.headers['content-type'] ?? '';
        assertContentTypeMatchesPurpose(query.purpose, contentType);

        const bytes = request.body;
        if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
          throw new ApiError('bad_request', 'empty upload body');
        }

        // A conversation attachment or a class week's file is a photo OR a video, by what was sent.
        const kind: MediaKind =
          query.purpose === 'message-attachment' || query.purpose === 'class-week'
            ? mediaKindForContentType(contentType)
            : query.purpose === 'report-video'
              ? 'video'
              : 'image';
        // Before the key and the PUT, so a refused file is never stored, and before
        // `withMutation`, so it keeps no idempotency record.
        if (kind === 'video') refusePhotoSentAsVideo(bytes, { log: request.log });
        const file =
          kind === 'image'
            ? await openInTurn(road, request, async () => bytes)
            : { bytes, contentType: bareContentType(contentType) };

        // Stream the bytes to R2 server-side, then record the row. The PUT is
        // before `withMutation` (third-party calls stay off the tx); a retry
        // with the same Idempotency-Key replays the first row and leaves this
        // PUT's object as a swept-later orphan — so the request hash is the
        // STABLE metadata (not the per-call random key).
        const key = mediaObjectKey(query.purpose, uploadScope(principal), file.contentType);
        await r2.putObjectBytes({ key, contentType: file.contentType, bytes: file.bytes });

        const outcome = await withMutation<MediaAssetRow>(
          {
            principal,
            idempotencyKey,
            endpoint: 'POST /media/upload',
            requestHash: hashRequestBody(query),
            keysToInvalidate: () => [],
          },
          async (tx) => {
            const linkage =
              query.purpose === 'message-attachment'
                ? await resolveStaffThreadLinkage(tx, query.thread_id)
                : query.purpose === 'class-week'
                  ? await resolveClassWeekLinkage(tx, query.class_meeting_id)
                  : query.purpose === 'announcement-image'
                    ? // An announcement's photo (9.3.0-pre.16): nobody's, linked to nothing.
                      { ownerId: null, dogId: null, reportId: null, classMeetingId: null }
                    : {
                        ...(await resolveStaffReportLinkage(tx, query.report_id)),
                        reportId: query.report_id,
                      };
            const row = await createMediaRow(tx, {
              ownerId: linkage.ownerId,
              dogId: linkage.dogId,
              reportId: linkage.reportId,
              classMeetingId: 'classMeetingId' in linkage ? linkage.classMeetingId : null,
              kind,
              purpose: query.purpose,
              objectKey: key,
              contentType: file.contentType,
              bytes: file.bytes.byteLength,
              createdBy: 'staff',
            });
            return { status: 201, body: row };
          },
        );

        return finishMedia(reply, outcome.status, outcome.body, r2);
      },
    );
  });
}

/**
 * Owner upload arm: dog-profile / owner-avatar / message-attachment. Stamps
 * the principal's own owner_id; `dog-profile` additionally requires + verifies
 * ownership of the dog. Mirrors the staff arm's structure (check the upload →
 * tx[create + enqueue] → sign), differing only in the linkage source.
 */
async function uploadOwnerMedia(
  principal: OwnerPrincipal,
  body: PostMediaBody,
  idempotencyKey: string,
  road: PhotoRoad,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<MediaWire> {
  const linkage = ownerUploadLinkage(body.purpose, body.dog_id ?? null, body.report_id ?? null);
  const file = await checkLandedUpload(road, body, uploadScope(principal), request);

  const outcome = await withMutation<MediaAssetRow>(
    {
      principal,
      idempotencyKey,
      endpoint: 'POST /media',
      requestHash: hashRequestBody(body),
      keysToInvalidate: () => [],
    },
    async (tx) => {
      if (linkage.dogId !== null) {
        const owned = await dogsRepository.findOwnedExists(linkage.dogId, principal.ownerId, tx);
        if (!owned) {
          throw new ApiError('not_found', 'dog not found (ownership scope filtered)');
        }
      }
      const row = await createMediaRow(tx, {
        ownerId: principal.ownerId,
        dogId: linkage.dogId,
        reportId: linkage.reportId,
        kind: file.kind,
        purpose: body.purpose,
        objectKey: file.objectKey,
        contentType: file.contentType,
        bytes: file.bytes,
        createdBy: 'owner',
      });
      return { status: 201, body: row };
    },
  );

  return finishMedia(reply, outcome.status, outcome.body, road.r2);
}

/**
 * Staff report-media arm (Day-19c): report-photo / report-video. The row's
 * owner is resolved `report_id → report.dog_id → dogs.owner_id` so the dog's
 * owner — not the authoring staffer — can read it back via the owner-scoped
 * GET. `dog_id` is derived from the report (a client-supplied one is rejected
 * to prevent a dog/report mismatch). `createdBy='staff'`.
 */
async function authorStaffReportMedia(
  principal: StaffPrincipal,
  body: PostMediaBody,
  idempotencyKey: string,
  road: PhotoRoad,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<MediaWire> {
  const reportId = body.report_id ?? null;
  if (reportId === null || reportId === '') {
    throw new ApiError('bad_request', `purpose '${body.purpose}' requires report_id`);
  }
  if (body.dog_id !== null && body.dog_id !== undefined && body.dog_id !== '') {
    throw new ApiError(
      'bad_request',
      `purpose '${body.purpose}' derives dog_id from the report; do not supply it`,
    );
  }
  const file = await checkLandedUpload(road, body, uploadScope(principal), request);

  const outcome = await withMutation<MediaAssetRow>(
    {
      principal,
      idempotencyKey,
      endpoint: 'POST /media',
      requestHash: hashRequestBody(body),
      keysToInvalidate: () => [],
    },
    async (tx) => {
      const linkage = await resolveStaffReportLinkage(tx, reportId);
      const row = await createMediaRow(tx, {
        ownerId: linkage.ownerId,
        dogId: linkage.dogId,
        reportId,
        kind: file.kind,
        purpose: body.purpose,
        objectKey: file.objectKey,
        contentType: file.contentType,
        bytes: file.bytes,
        createdBy: 'staff',
      });
      return { status: 201, body: row };
    },
  );

  return finishMedia(reply, outcome.status, outcome.body, road.r2);
}

/**
 * Validate purpose + payload combo for the OWNER upload arm and return the
 * resolved linkage. `dog_id` is required for dog-profile, forbidden elsewhere;
 * `report_id` belongs to the staff arm and is rejected here everywhere.
 * report-photo / report-video never reach this function — the route routes
 * them to {@link authorStaffReportMedia} — so they're a defensive 403.
 */
function ownerUploadLinkage(
  purpose: MediaPurpose,
  dogId: string | null,
  reportId: string | null,
): { dogId: string | null; reportId: string | null } {
  if (purpose === 'dog-profile') {
    if (dogId === null || dogId === '') {
      throw new ApiError('bad_request', `purpose 'dog-profile' requires dog_id`);
    }
    if (reportId !== null && reportId !== '') {
      throw new ApiError('bad_request', `purpose 'dog-profile' cannot carry report_id`);
    }
    return { dogId, reportId: null };
  }
  if (purpose === 'owner-avatar' || purpose === 'message-attachment') {
    // No FK linkage; the row carries owner_id (the principal) only.
    if (dogId !== null && dogId !== '') {
      throw new ApiError('bad_request', `purpose '${purpose}' cannot carry dog_id`);
    }
    if (reportId !== null && reportId !== '') {
      throw new ApiError('bad_request', `purpose '${purpose}' cannot carry report_id`);
    }
    return { dogId: null, reportId: null };
  }
  throw new ApiError('forbidden', `purpose '${purpose}' is authored via the staff portal`);
}

/** Parse the POST /media body or throw a 400 with the Zod issue detail. */
function parsePostBody(raw: unknown): PostMediaBody {
  const parsed = postBodySchema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError('bad_request', `invalid media payload: ${formatZodIssues(parsed.error)}`);
  }
  return parsed.data;
}

/** Parse the POST /media/upload query (either arm) or throw a 400. */
function parseUploadQuery(raw: unknown): UploadQuery {
  const parsed = uploadQueryArmsSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError('bad_request', `invalid upload query: ${formatZodIssues(parsed.error)}`);
  }
  return parsed.data;
}

/**
 * Resolve a report's owner for staff-authored media: `report_id →
 * report.dog_id → dogs.owner_id`. The media row carries THAT owner so the
 * dog's owner — not the authoring staffer — can read it back via the
 * owner-scoped GET. 404 if the report (or its dog) isn't live. Shared by the
 * `POST /media` staff arm + the `POST /media/upload` proxy.
 */
async function resolveStaffReportLinkage(
  tx: Parameters<typeof reportsRepository.findByIdInTx>[0],
  reportId: string,
): Promise<{ ownerId: string; dogId: string }> {
  const report = await reportsRepository.findByIdInTx(tx, reportId);
  if (report === undefined) {
    throw new ApiError('not_found', `report ${reportId} not found`);
  }
  const ownerId = await dogsRepository.findOwnerIdInTx(tx, report.dogId);
  if (ownerId === undefined) {
    // dogs.owner_id is NOT NULL; only reachable if the report's dog was
    // soft-expired between authoring and now.
    throw new ApiError('not_found', `report ${reportId} dog is no longer live`);
  }
  return { ownerId, dogId: report.dogId };
}

/**
 * Resolve a live thread's owner for a staffer's conversation photo or video
 * (wire 9.2.0, W7): the media row carries THAT owner, so the family reads it
 * back and it can be attached only to a staff message in her threads. 404 when
 * the thread does not exist or is expired (the contract's "names a live thread").
 * No dog or report linkage.
 */
async function resolveStaffThreadLinkage(
  tx: Tx,
  threadId: string,
): Promise<{ ownerId: string; dogId: null; reportId: null }> {
  const ownerId = await threadsRepository.findOwnerById(tx, threadId);
  if (ownerId === undefined) {
    throw new ApiError('not_found', `thread ${threadId} not found`);
  }
  return { ownerId, dogId: null, reportId: null };
}

/**
 * A class week's file (item 110 Slice 2): the week must be live and its run live, else 404 with
 * the PATCH's text. The row is the week's: no owner, no dog, no report. A plain read in the
 * upload's transaction: the arm locks nothing (`db/locks.ts`), and a week removed after it is
 * read takes its files with it (`class_meeting_id`'s `ON DELETE CASCADE`).
 */
async function resolveClassWeekLinkage(
  tx: Tx,
  meetingId: string,
): Promise<{ ownerId: null; dogId: null; reportId: null; classMeetingId: string }> {
  const [week] = await tx
    .select({ id: classMeetings.id })
    .from(classMeetings)
    .innerJoin(cohorts, eq(cohorts.id, classMeetings.cohortId))
    .where(and(eq(classMeetings.id, meetingId), live(classMeetings), live(cohorts)))
    .limit(1);
  if (week === undefined) {
    throw new ApiError('not_found', `class meeting ${meetingId} not found`);
  }
  return { ownerId: null, dogId: null, reportId: null, classMeetingId: week.id };
}

/**
 * The live row's owner stamp and uploader, for `DELETE /media/:id`'s scope check
 * (A2 OL5). Read here rather than through `mediaAssetsRepository.findById`, whose
 * row carries no `created_by`. `undefined` when the id is missing or expired.
 */
async function findLiveMediaUploaderInTx(
  tx: Tx,
  id: string,
): Promise<{ ownerId: string | null; createdBy: 'owner' | 'staff' } | undefined> {
  const [row] = await tx
    .select({ ownerId: mediaAssets.ownerId, createdBy: mediaAssets.createdBy })
    .from(mediaAssets)
    .where(and(eq(mediaAssets.id, id), isNull(mediaAssets.expiredAt)))
    .limit(1);
  return row;
}

/**
 * Create-side shared by every POST arm: INSERT the row + enqueue its
 * derivatives job in the SAME tx so a `withMutation` rollback drops both (no
 * orphan jobs for non-existent assets). Three callers (owner register / staff
 * register / staff proxy) — extracted at the rule-of-two.
 */
async function createMediaRow(
  tx: Parameters<typeof mediaAssetsRepository.create>[0],
  values: Parameters<typeof mediaAssetsRepository.create>[1],
): Promise<MediaAssetRow> {
  const row = await mediaAssetsRepository.create(tx, values);
  await mediaDerivativeJobsRepository.enqueue(tx, { mediaAssetId: row.id });
  return row;
}

/**
 * What `POST /media` may record, both arms: the object at `body.key` is the caller's own, landed,
 * fits, is a type the purpose takes, and, for a photo, opens. The row then names the photo's clean
 * copy, written here; the sent bytes stay in the store under a key no row names (never deleted, R24).
 * All of it before `withMutation`: store calls stay off the tx, and a refusal keeps no idempotency
 * record. Everything a signed PUT does not sign is checked here: the length and the type.
 */
async function checkLandedUpload(
  road: PhotoRoad,
  { key, purpose }: PostMediaBody,
  scope: string,
  request: FastifyRequest,
): Promise<{ objectKey: string; contentType: string; bytes: number; kind: MediaKind }> {
  const { r2 } = road;
  assertOwnUploadKey(key, purpose, scope);
  const head = await verifyUploadLanded(r2, key);
  // Kind follows the type that landed: a message-attachment can be a photo OR a video; every other
  // purpose takes one of the two, checked below.
  const kind = mediaKindForContentType(head.contentType);
  if (head.bytes === 0) refuseEmptyUpload(kind, { log: request.log });
  if (head.bytes > MAX_UPLOAD_BYTES) throw uploadTooLarge();
  assertContentTypeMatchesPurpose(purpose, head.contentType);

  if (kind === 'video') {
    const firstBytes = await r2.getObjectPrefix({ key, bytes: IMAGE_SIGNATURE_BYTES });
    refusePhotoSentAsVideo(firstBytes, { log: request.log });
    const contentType = bareContentType(head.contentType);
    return { objectKey: key, contentType, bytes: head.bytes, kind };
  }
  const photo = await openInTurn(road, request, () => readLandedPhoto(r2, key));
  const objectKey = cleanKey(key, photo.contentType);
  await r2.putObjectBytes({ key: objectKey, contentType: photo.contentType, bytes: photo.bytes });
  return {
    objectKey,
    contentType: photo.contentType,
    bytes: photo.bytes.byteLength,
    kind,
  };
}

/** Nobody is there for the answer: 499, a line at `warn`, never a page. */
class ClientGoneError extends Error {
  readonly statusCode = 499;

  constructor() {
    super('the client left before its photo was opened');
    this.name = 'ClientGoneError';
  }
}

/**
 * Open a photo when its turn comes (`lib/photoTurns.ts`). `read` is called inside the turn, so a
 * request that waits holds none of the bytes it has yet to ask for. One whose client has gone by
 * then opens nothing: the phone gives up after 15 s and sends the photo again, and opening the
 * first for nobody would hold up everyone behind it.
 */
function openInTurn(
  { maxPngBytes }: PhotoRoad,
  request: FastifyRequest,
  read: () => Promise<Uint8Array>,
): Promise<CleanPhoto> {
  return photoTurns.take(async () => {
    if (request.raw.socket.destroyed) throw new ClientGoneError();
    return cleanPhoto(await read(), { log: request.log, maxPngBytes });
  });
}

/** The photo's bytes, bounded by the read itself: its signed URL still works, so it can grow after the head. */
async function readLandedPhoto(r2: R2Client, key: string): Promise<Uint8Array> {
  try {
    return (await r2.getObjectBytes({ key, maxBytes: MAX_UPLOAD_BYTES })).bytes;
  } catch (err) {
    if (err instanceof ObjectTooLargeError) throw uploadTooLarge();
    throw err;
  }
}

/**
 * Confirm the upload actually landed in R2 BEFORE inserting a row that
 * references the key. Returns the head (real bytes + content-type), what the
 * checks read, not the advisory sign-time `byte_size`. 422 if absent.
 */
async function verifyUploadLanded(r2: R2Client, key: string): Promise<HeadObjectResult> {
  const head = await r2.headObject({ key });
  if (head === null) {
    throw new ApiError(
      'invalid_payload',
      'no R2 object exists at the supplied key — did the upload complete?',
      { kind: 'media-upload-missing' },
    );
  }
  return head;
}

/**
 * Sign the row's URLs POST-commit, set the response status, and return the
 * wire. Signing lives outside `withMutation` to keep the third-party seam off
 * the tx (the Day-14/15 "call after commit" invariant). Both POST arms end here.
 */
async function finishMedia(
  reply: FastifyReply,
  status: number,
  row: MediaAssetRow,
  r2: R2Client,
): Promise<MediaWire> {
  const wire = await signMediaUrls(row, r2);
  reply.code(status);
  return wire;
}

/**
 * Sign the base + derivative GET URLs for a media row and project to the
 * wire shape. POST and GET both end here so a freshly-created row carries
 * the same shape later reads will return. Signing happens against the R2
 * seam — tests inject the stub which returns predictable `stub.r2.invalid`
 * URLs the assertions can match on.
 */
export async function signMediaUrls(row: MediaAssetRow, r2: R2Client): Promise<MediaWire> {
  // Sign the base + every derivative URL in parallel. The stub returns
  // synchronously; the production AWS SDK signer is async (SigV4 over
  // crypto) so each `signGetUrl` is an independent IO unit — `Promise.all`
  // collapses N round-trips' worth of latency into one.
  const [baseUrl, derivativeUrls] = await Promise.all([
    r2.signGetUrl({ key: row.objectKey, expiresSeconds: GET_URL_TTL_SECONDS }),
    signDerivativeUrls(row.derivatives, r2),
  ]);
  const expiresAt = new Date(Date.now() + GET_URL_TTL_SECONDS * 1000).toISOString();

  return {
    id: row.id,
    purpose: row.purpose,
    kind: row.kind,
    url: baseUrl,
    expires_at: expiresAt,
    blurhash: row.blurhash,
    width: row.width,
    height: row.height,
    duration_ms: row.durationMs,
    derivatives: derivativeUrls,
  };
}

async function signDerivativeUrls(
  derivatives: MediaAssetRow['derivatives'],
  r2: R2Client,
): Promise<Record<string, string>> {
  const signed = await Promise.all(
    derivatives.map(async (d) => {
      const url = await r2.signGetUrl({
        key: d.objectKey,
        expiresSeconds: GET_URL_TTL_SECONDS,
      });
      return [d.label, url] as const;
    }),
  );
  return Object.fromEntries(signed);
}
