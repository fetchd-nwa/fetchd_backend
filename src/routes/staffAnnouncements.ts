import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  requirePrincipal,
  requireStaff,
  resolveAuthHook,
  type AuthRouteOptions,
} from '../auth/plugin.js';
import type {
  DeleteStaffAnnouncementResponse,
  GetStaffAnnouncementsQuery,
  PatchStaffAnnouncementRequest,
  PostStaffAnnouncementRequest,
  StaffAnnouncementCtaInput,
  StaffAnnouncementWire,
} from '../contracts/wire.js';
import type { Equal, Expect } from '../contracts/typeAsserts.js';
import { hashRequestBody, requireIdempotencyKey, withMutation } from '../db/mutation.js';
import {
  announcementsRepository,
  bumpAnnouncements,
  type AnnouncementColumns,
  type AnnouncementPatch,
} from '../db/repositories/announcementsRepository.js';
import { groupClassesRepository } from '../db/repositories/groupClassesRepository.js';
import { groupClassKey, LOCATION_SLUGS } from '../db/schema/schema.js';
import { toStaffAnnouncementWire } from '../lib/announcementWire.js';
import { ApiError } from '../lib/errors.js';
import { pgEnumTuple } from '../lib/pgEnumTuple.js';
import { pgTimestampToIso } from '../lib/pgTimestamp.js';
import { uuidId } from '../lib/uuidId.js';
import { parseOrThrow } from '../lib/zodIssues.js';

/**
 * `GET /staff/announcements?state=` · `POST /staff/announcements` ·
 * `PATCH /staff/announcements/:id` · `DELETE /staff/announcements/:id` `[staff]` — staff
 * create, read, edit, pin and remove announcements (item 82, wire 9.3.0-pre.5; design
 * `designs/o-announce-signup.md` §2.1-§2.5).
 *
 * Any staff role (§2.1, D1): an announcement moves no money. The guard is a preHandler,
 * so a family is 403 before anything she sent is read.
 *
 * - **Create** inserts with `published_at = created_at = now()` and no `deep_link_path`
 *   (staff never write one: the app opens it as a raw path). Title and button text are
 *   trimmed; a message of only spaces is stored as no message. A button is `enroll` (a
 *   class the catalog holds) or `external` (an https address); the `report` category and
 *   a `route` button are not writable (D2).
 * - **Edit** writes only the keys sent, and only on a live row: a removed row is 404 (re-post
 *   it, D8). `published_at` never moves (D7). Last write wins; the audit trigger keeps the
 *   row it replaced, with the editor as actor (D6).
 * - **Delete** is a soft remove (`expired_at`), idempotent by state: a removed row answers
 *   its first `removed_at`; an unknown id is 404 (D3). Nothing is ever hard-deleted.
 * - **The staff read** is never cached: staff see their own write on the next read.
 *
 * Every write bumps the family read's cache generation after its commit
 * (`bumpAnnouncements`, §2.5), so a family's next read sees it. A bump that fails is
 * alarmed by `withMutation` and healed by the 300 s TTL; a replay never bumps again.
 *
 * The idempotency claim is on the key alone and the endpoint is the route pattern, so the
 * PATCH and DELETE `requestHash` carries the id: one key sent to a second row must not
 * replay the first row's answer.
 */

const STAFF_ANNOUNCEMENT_CATEGORIES = ['urgent', 'team', 'class', 'event', 'promo'] as const;

// D20: title 1-120, message up to 4000, button text 1-40, website up to 2000 characters.
const TITLE_MAX = 120;
const MESSAGE_MAX = 4000;
const BUTTON_TEXT_MAX = 40;
const WEBSITE_MAX = 2000;

const ctaSchema = z
  .object({
    label: z.string().trim().min(1).max(BUTTON_TEXT_MAX),
    kind: z.enum(['enroll', 'external']),
    target: z.string().trim().min(1).max(WEBSITE_MAX),
  })
  .strict();

const categorySchema = z.enum(STAFF_ANNOUNCEMENT_CATEGORIES);
const titleSchema = z.string().trim().min(1).max(TITLE_MAX);
const messageSchema = z.string().max(MESSAGE_MAX);
const locationSchema = z.enum(LOCATION_SLUGS).nullable();

const postBodySchema = z
  .object({
    category: categorySchema,
    title: titleSchema,
    body: messageSchema.optional(),
    target_location: locationSchema,
    is_pinned: z.boolean().optional(),
    cta: ctaSchema.optional(),
  })
  .strict();

const patchBodySchema = z
  .object({
    category: categorySchema.optional(),
    title: titleSchema.optional(),
    body: messageSchema.nullable().optional(),
    target_location: locationSchema.optional(),
    is_pinned: z.boolean().optional(),
    cta: ctaSchema.nullable().optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, {
    message: 'name at least one field to change',
  });

const listQuerySchema = z.object({ state: z.enum(['live', 'removed']).optional() });

const idParamSchema = z.object({ id: uuidId() });

const groupClassKeySchema = z.enum(pgEnumTuple(groupClassKey));

/**
 * §5.1.3 Zod ↔ wire pins (`z.input`: what a client may SEND). Change either side alone and
 * `tsc` fails here; if one breaks, the WIRE TYPE is what moves (§14.1).
 */
export type StaffAnnouncementCtaConformance = Expect<
  Equal<z.input<typeof ctaSchema>, StaffAnnouncementCtaInput>
>;
export type PostStaffAnnouncementBodyConformance = Expect<
  Equal<z.input<typeof postBodySchema>, PostStaffAnnouncementRequest>
>;
export type PatchStaffAnnouncementBodyConformance = Expect<
  Equal<z.input<typeof patchBodySchema>, PatchStaffAnnouncementRequest>
>;
export type GetStaffAnnouncementsQueryConformance = Expect<
  Equal<z.input<typeof listQuerySchema>, GetStaffAnnouncementsQuery>
>;

type PostBody = z.infer<typeof postBodySchema>;
type PatchBody = z.infer<typeof patchBodySchema>;

export function registerStaffAnnouncementsRoute(
  app: FastifyInstance,
  opts: AuthRouteOptions = {},
): void {
  const authHook = resolveAuthHook(opts);

  // --- GET /staff/announcements?state= -------------------------------------------------
  app.get(
    '/staff/announcements',
    { preHandler: [authHook, requireStaff] },
    async (request): Promise<StaffAnnouncementWire[]> => {
      const { state } = parseOrThrow(listQuerySchema, request.query, 'query');
      const rows = await announcementsRepository.findForStaff(state ?? 'live');
      return rows.map(toStaffAnnouncementWire);
    },
  );

  // --- POST /staff/announcements -------------------------------------------------------
  app.post(
    '/staff/announcements',
    { preHandler: [authHook, requireStaff] },
    async (request, reply): Promise<StaffAnnouncementWire> => {
      const principal = requirePrincipal(request);
      const body = parseOrThrow(postBodySchema, request.body, 'body');
      const idempotencyKey = requireIdempotencyKey(request.headers['idempotency-key']);
      if (body.cta !== undefined) await assertWritableCta(body.cta);

      // cache-noop (for the lint): this write's cache is invalidated by postCommit's bumpAnnouncements
      // (INCR ann:gen, then unlink ann:v*; design §2.5), which keysToInvalidate cannot express.
      const outcome = await withMutation<StaffAnnouncementWire>(
        {
          principal,
          idempotencyKey,
          endpoint: 'POST /staff/announcements',
          requestHash: hashRequestBody(body),
          postCommit: bumpAnnouncements,
        },
        async (tx) => {
          const row = await announcementsRepository.insertTx(tx, columnsOfPost(body));
          return { status: 201, body: toStaffAnnouncementWire(row) };
        },
      );
      reply.code(outcome.status);
      return outcome.body;
    },
  );

  // --- PATCH /staff/announcements/:id --------------------------------------------------
  app.patch(
    '/staff/announcements/:id',
    { preHandler: [authHook, requireStaff] },
    async (request): Promise<StaffAnnouncementWire> => {
      const principal = requirePrincipal(request);
      const { id } = parseOrThrow(idParamSchema, request.params, 'path');
      const body = parseOrThrow(patchBodySchema, request.body, 'body');
      const idempotencyKey = requireIdempotencyKey(request.headers['idempotency-key']);
      if (body.cta !== undefined && body.cta !== null) await assertWritableCta(body.cta);

      // cache-noop (for the lint): this write's cache is invalidated by postCommit's bumpAnnouncements
      // (INCR ann:gen, then unlink ann:v*; design §2.5), which keysToInvalidate cannot express.
      const outcome = await withMutation<StaffAnnouncementWire>(
        {
          principal,
          idempotencyKey,
          endpoint: 'PATCH /staff/announcements/:id',
          requestHash: hashRequestBody({ id, ...body }),
          postCommit: bumpAnnouncements,
        },
        async (tx) => {
          const row = await announcementsRepository.patchLiveTx(tx, id, patchOf(body));
          if (row === undefined) {
            throw new ApiError(
              'not_found',
              `announcement ${id} not found, or removed (a removed announcement is not editable)`,
            );
          }
          return { status: 200, body: toStaffAnnouncementWire(row) };
        },
      );
      return outcome.body;
    },
  );

  // --- DELETE /staff/announcements/:id -------------------------------------------------
  app.delete(
    '/staff/announcements/:id',
    { preHandler: [authHook, requireStaff] },
    async (request): Promise<DeleteStaffAnnouncementResponse> => {
      const principal = requirePrincipal(request);
      const { id } = parseOrThrow(idParamSchema, request.params, 'path');
      const idempotencyKey = requireIdempotencyKey(request.headers['idempotency-key']);

      // cache-noop (for the lint): this write's cache is invalidated by postCommit's bumpAnnouncements
      // (INCR ann:gen, then unlink ann:v*; design §2.5), which keysToInvalidate cannot express.
      const outcome = await withMutation<DeleteStaffAnnouncementResponse>(
        {
          principal,
          idempotencyKey,
          endpoint: 'DELETE /staff/announcements/:id',
          requestHash: hashRequestBody({ id }),
          postCommit: bumpAnnouncements,
        },
        async (tx) => {
          const removed = await announcementsRepository.removeTx(tx, id);
          if (removed === undefined) {
            throw new ApiError('not_found', `announcement ${id} not found`);
          }
          return {
            status: 200,
            body: { id: removed.id, removed_at: pgTimestampToIso(removed.removedAt) },
          };
        },
      );
      return outcome.body;
    },
  );
}

// ---- the button ---------------------------------------------------------------------------

/**
 * A button staff may write (D2): `enroll` names a class the catalog holds (the app sends her
 * into that class's enrol flow), `external` an https address. Read before the transaction:
 * the catalog read is cached on the pool, and a class retired between this read and the
 * insert only leaves a button the app already handles (an unknown class).
 */
async function assertWritableCta(cta: StaffAnnouncementCtaInput): Promise<void> {
  if (cta.kind === 'external') {
    if (!isHttpsAddress(cta.target)) {
      throw new ApiError(
        'bad_request',
        'invalid body: cta.target: a website button needs an https:// address',
      );
    }
    return;
  }
  const key = groupClassKeySchema.safeParse(cta.target);
  if (!key.success || (await groupClassesRepository.findByKey(key.data)) === undefined) {
    throw new ApiError(
      'bad_request',
      `invalid body: cta.target: '${cta.target}' is not a class in the catalog`,
    );
  }
}

function isHttpsAddress(target: string): boolean {
  try {
    return new URL(target).protocol === 'https:';
  } catch {
    return false;
  }
}

// ---- body → columns -------------------------------------------------------------------------

/** A message of only spaces, or none, is stored as no message (NULL), never as `''`. */
function storedMessage(message: string | null | undefined): string | null {
  return message === undefined || message === null || message.trim() === '' ? null : message;
}

/** The three CTA columns, all set or all NULL (`announcements_cta_all_or_none`). */
function ctaColumns(
  cta: StaffAnnouncementCtaInput | null | undefined,
): Pick<AnnouncementColumns, 'ctaLabel' | 'ctaKind' | 'ctaTarget'> {
  if (cta === undefined || cta === null) return { ctaLabel: null, ctaKind: null, ctaTarget: null };
  return { ctaLabel: cta.label, ctaKind: cta.kind, ctaTarget: cta.target };
}

function columnsOfPost(body: PostBody): AnnouncementColumns {
  return {
    category: body.category,
    title: body.title,
    body: storedMessage(body.body),
    targetLocation: body.target_location,
    isPinned: body.is_pinned ?? false,
    ...ctaColumns(body.cta),
  };
}

/** Only the keys sent: a key absent is a column left as it is (SA4). */
function patchOf(body: PatchBody): AnnouncementPatch {
  const patch: AnnouncementPatch = {};
  if (body.category !== undefined) patch.category = body.category;
  if (body.title !== undefined) patch.title = body.title;
  if (body.body !== undefined) patch.body = storedMessage(body.body);
  if (body.target_location !== undefined) patch.targetLocation = body.target_location;
  if (body.is_pinned !== undefined) patch.isPinned = body.is_pinned;
  if (body.cta !== undefined) Object.assign(patch, ctaColumns(body.cta));
  return patch;
}
