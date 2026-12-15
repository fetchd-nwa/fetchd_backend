import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  requirePrincipal,
  requireStaff,
  resolveAuthHook,
  type AuthRouteOptions,
} from '../auth/plugin.js';
import type {
  AnnouncementPushSummary,
  DeleteStaffAnnouncementResponse,
  GetStaffAnnouncementsQuery,
  PatchStaffAnnouncementRequest,
  PatchStaffAnnouncementResponse,
  PatchStaffAnnouncementSignupInput,
  PostStaffAnnouncementRequest,
  PostStaffAnnouncementResponse,
  StaffAnnouncementCtaInput,
  StaffAnnouncementSignupInput,
  StaffAnnouncementSignupListWire,
  StaffAnnouncementWire,
} from '../contracts/wire.js';
import type { Equal, Expect } from '../contracts/typeAsserts.js';
import { peekCompletedIdempotency } from '../db/idempotency.js';
import { lockAnnouncement } from '../db/locks.js';
import { hashRequestBody, requireIdempotencyKey, withMutation } from '../db/mutation.js';
import { announcementSignupsRepository } from '../db/repositories/announcementSignupsRepository.js';
import {
  announcementsRepository,
  bumpAnnouncements,
  type AnnouncementColumns,
  type AnnouncementInsert,
  type AnnouncementPatch,
  type AnnouncementRow,
} from '../db/repositories/announcementsRepository.js';
import { groupClassesRepository } from '../db/repositories/groupClassesRepository.js';
import { groupClassKey, LOCATION_SLUGS } from '../db/schema/schema.js';
import type { Tx } from '../db/tx.js';
import {
  cancelAnnouncementPush,
  queueAnnouncementPush,
  replanAnnouncementPush,
} from '../lib/announcementPush.js';
import {
  toStaffAnnouncementSignupListWire,
  toStaffAnnouncementWire,
} from '../lib/announcementWire.js';
import { ApiError } from '../lib/errors.js';
import { pgEnumTuple } from '../lib/pgEnumTuple.js';
import { pgTimestampToIso } from '../lib/pgTimestamp.js';
import { requireStaff as narrowToStaff } from '../lib/principalNarrows.js';
import { uuidId } from '../lib/uuidId.js';
import { parseOrThrow } from '../lib/zodIssues.js';

/**
 * `GET /staff/announcements?state=` · `POST /staff/announcements` ·
 * `PATCH /staff/announcements/:id` · `DELETE /staff/announcements/:id` `[staff]` — staff
 * create, read, edit, pin and remove announcements (item 82, wire 9.3.0-pre.5; design
 * `designs/o-announce-signup.md` §2.1-§2.5). `GET /staff/announcements/:id/signups` `[staff]`
 * and the `signup` on each write and row: item 66 (wire 9.3.0-pre.8; §2.7, §2.10).
 *
 * Any staff role (§2.1, D1): an announcement moves no money. The guard is a preHandler,
 * so a family is 403 before anything she sent is read.
 *
 * - **Create** inserts with `published_at = created_at =` the route's one clock reading (item
 *   115: the injected `now`, never the database's `now()`, so the push's hold and the post's own
 *   send time are one instant) and no `deep_link_path`
 *   (staff never write one: the app opens it as a raw path). Title and button text are
 *   trimmed, and blank when only spaces and zero-width characters are left (400); a message
 *   like that is stored as no message. No text holds a control character (400). A button is
 *   `enroll` (a class the catalog holds) or `external` (an address the app draws a button
 *   for: see `isAddressTheAppOpens`); the `report` category and a `route` button are not
 *   writable (D2).
 * - **Edit** writes only the keys sent, and only on a live row: a removed row is 404 (re-post
 *   it, D8). `published_at` never moves (D7). Last write wins; the audit trigger keeps the
 *   row it replaced, with the editor as actor (D6). A seeded `report` row is only pinned or
 *   unpinned (§2.2 "Seeded oddities"): any other key is 400.
 * - **A retry** of a create or an edit that went through answers its stored answer before
 *   the button is checked against the catalog, which may have changed since.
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
 *
 * **Sign-ups (item 66).** A Class or Event announcement with no deep link may take sign-ups
 * (D16; the DB's `announcements_signup_kind_check` is the floor): `POST` sets both keys,
 * `PATCH` only the keys sent, so a capacity edit never reopens a closed sign-up (L2); on a row
 * with none, a `PATCH` adds one (open unless sent, no limit unless sent). A capacity below the
 * count is allowed and removes nobody (D12). Every `PATCH` and `DELETE` takes
 * `lockAnnouncement` FIRST and reads the live count under it (M4, D25), so it sees every
 * sign-up committed before it: `signup: null` while anyone is signed up is 409 (close it
 * instead, D17), and so is a `target_location` that CHANGES to one campus (M2, D23; AM1:
 * re-sending the value it holds is no change; widening to both is allowed). A staff write
 * changes the family read's `signup`, so it bumps the cache like any other write; a family's
 * sign-up never does. Every `POST` stores who posted it (`created_by_staff_id`, D5). No money
 * moves (§2.8).
 *
 * **The notification (item 115, wire 9.3.0-pre.11; design `designs/o-announce-fixes.md` §4,
 * `lib/announcementPush.ts`).** In the write's own transaction: a `POST` queues one row per
 * family in its audience, held by the quiet hours unless its class is bypassed, and its 201
 * says what it queued (`push`); a `PATCH` rewrites or re-plans the rows still waiting, or
 * re-plans a post nothing of which has gone out before its own send time, and its 200 carries
 * `push` only then (or a closed post's zero answer); a `DELETE` cancels the rows still pending.
 * A replay answers its stored body, `push` included (a Post completed before 9.3.0-pre.11 has
 * none). The clock is read once per request (`now`), production's the host's.
 */

const STAFF_ANNOUNCEMENT_CATEGORIES = ['urgent', 'team', 'class', 'event', 'promo'] as const;

// D20: title 1-120, message up to 4000, button text 1-40, website up to 2000 characters.
const TITLE_MAX = 120;
const MESSAGE_MAX = 4000;
const BUTTON_TEXT_MAX = 40;
const WEBSITE_MAX = 2000;

/**
 * No control character (Unicode `Cc`: U+0000-U+001F, U+007F-U+009F). Postgres refuses a NUL in
 * `text`, which would answer 500 for a typing mistake, and the others draw nothing a family can
 * read, so each is a 400 naming the field. A message keeps its line breaks and tabs.
 */
const NO_CONTROL_CHARACTER = /^\P{Cc}*$/u;
const NO_CONTROL_CHARACTER_BUT_LINES = /^[\P{Cc}\t\n\r]*$/u;
const CONTROL_CHARACTER = 'must not hold a control character';

/**
 * Some character other than whitespace and the zero-width ones (U+200B-U+200D, U+2060, U+FEFF),
 * which `trim()` leaves but which draw nothing: a title of only those is a blank card.
 */
const HAS_VISIBLE_TEXT = /[^\s\u200B-\u200D\u2060\uFEFF]/u;
const BLANK = 'must hold more than spaces and zero-width characters';

/** One line of text staff write: trimmed, `max` characters, no control character, not blank. */
function lineSchema(max: number) {
  return z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(NO_CONTROL_CHARACTER, CONTROL_CHARACTER)
    .regex(HAS_VISIBLE_TEXT, BLANK);
}

const ctaSchema = z
  .object({
    label: lineSchema(BUTTON_TEXT_MAX),
    kind: z.enum(['enroll', 'external']),
    target: z
      .string()
      .trim()
      .min(1)
      .max(WEBSITE_MAX)
      .regex(NO_CONTROL_CHARACTER, CONTROL_CHARACTER),
  })
  .strict();

const categorySchema = z.enum(STAFF_ANNOUNCEMENT_CATEGORIES);
const titleSchema = lineSchema(TITLE_MAX);
const messageSchema = z
  .string()
  .max(MESSAGE_MAX)
  .regex(NO_CONTROL_CHARACTER_BUT_LINES, CONTROL_CHARACTER);
const locationSchema = z.enum(LOCATION_SLUGS).nullable();

// D9: a sign-up's capacity is 1-500 dogs, or none (no limit).
const SIGNUP_CAPACITY_MAX = 500;
const signupStateSchema = z.enum(['open', 'closed']);
const signupCapacitySchema = z.number().int().min(1).max(SIGNUP_CAPACITY_MAX).nullable();

/** `POST`'s sign-up: both keys (`StaffAnnouncementSignupInput`). */
const postSignupSchema = z
  .object({ state: signupStateSchema, capacity: signupCapacitySchema })
  .strict();

/** `PATCH`'s sign-up: the keys sent change, at least one (`PatchStaffAnnouncementSignupInput`). */
const patchSignupSchema = z
  .object({ state: signupStateSchema.optional(), capacity: signupCapacitySchema.optional() })
  .strict()
  .refine((signup) => Object.keys(signup).length > 0, {
    message: 'name at least one sign-up field to change',
  });

/** The categories that may take sign-ups (D16). */
const SIGNUP_CATEGORIES: ReadonlySet<AnnouncementRow['category']> = new Set(['class', 'event']);

const postBodySchema = z
  .object({
    category: categorySchema,
    title: titleSchema,
    body: messageSchema.optional(),
    target_location: locationSchema,
    is_pinned: z.boolean().optional(),
    cta: ctaSchema.optional(),
    signup: postSignupSchema.optional(),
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
    signup: patchSignupSchema.nullable().optional(),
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
export type StaffAnnouncementSignupConformance = Expect<
  Equal<z.input<typeof postSignupSchema>, StaffAnnouncementSignupInput>
>;
export type PatchStaffAnnouncementSignupConformance = Expect<
  Equal<z.input<typeof patchSignupSchema>, PatchStaffAnnouncementSignupInput>
>;

type PostBody = z.infer<typeof postBodySchema>;
type PatchBody = z.infer<typeof patchBodySchema>;

/**
 * A completed Post's stored answer: with `push` since 9.3.0-pre.11, without it when it completed
 * before (its replay is returned as stored, `PostStaffAnnouncementResponse`'s doc).
 */
type StoredPostAnswer = StaffAnnouncementWire & { push?: AnnouncementPushSummary };

export interface StaffAnnouncementsRouteOptions extends AuthRouteOptions {
  /**
   * The clock (item 115, design §4.1 "one instant"): read ONCE per write, for the Post's
   * `published_at` and `created_at`, its audience's window and its hold, and the PATCH's
   * gates. A test pins it; production reads the host's (`() => new Date()`).
   */
  now?: () => Date;
}

export function registerStaffAnnouncementsRoute(
  app: FastifyInstance,
  opts: StaffAnnouncementsRouteOptions = {},
): void {
  const authHook = resolveAuthHook(opts);
  const nowFactory = opts.now ?? (() => new Date());

  // --- GET /staff/announcements?state= -------------------------------------------------
  app.get(
    '/staff/announcements',
    { preHandler: [authHook, requireStaff] },
    async (request): Promise<StaffAnnouncementWire[]> => {
      const { state } = parseOrThrow(listQuerySchema, request.query, 'query');
      const rows = await announcementsRepository.findForStaff(state ?? 'live');
      const counts = await announcementSignupsRepository.countsByAnnouncementIds(
        rows.filter((row) => row.signupState !== 'none').map((row) => row.id),
      );
      return rows.map((row) => toStaffAnnouncementWire(row, counts.get(row.id)));
    },
  );

  // --- GET /staff/announcements/:id/signups (item 66) ----------------------------------
  // Any staff role; a removed announcement keeps its list. Families in the order of their
  // earliest counted dog; every name and number passes the one live rule. Read fresh.
  app.get(
    '/staff/announcements/:id/signups',
    { preHandler: [authHook, requireStaff] },
    async (request): Promise<StaffAnnouncementSignupListWire> => {
      const { id } = parseOrThrow(idParamSchema, request.params, 'path');
      const announcement = await announcementsRepository.findSignupById(id);
      if (announcement === undefined) {
        throw new ApiError('not_found', `announcement ${id} not found`);
      }
      const rows = await announcementSignupsRepository.listCounted(id);
      return toStaffAnnouncementSignupListWire({
        announcementId: id,
        state: announcement.signupState,
        capacity: announcement.signupCapacity,
        rows,
      });
    },
  );

  // --- POST /staff/announcements -------------------------------------------------------
  app.post(
    '/staff/announcements',
    { preHandler: [authHook, requireStaff] },
    async (request, reply): Promise<PostStaffAnnouncementResponse | StaffAnnouncementWire> => {
      const principal = requirePrincipal(request);
      const body = parseOrThrow(postBodySchema, request.body, 'body');
      if (body.signup !== undefined) assertSignupKind(body.category, null);
      const idempotencyKey = requireIdempotencyKey(request.headers['idempotency-key']);
      const endpoint = 'POST /staff/announcements';
      const requestHash = hashRequestBody(body);
      const now = nowFactory();

      // A retry of a post that went through answers what it answered, before the button is
      // checked against a catalog that may have changed since (a staff claim names no owner).
      const replay = await peekCompletedIdempotency<StoredPostAnswer>(
        idempotencyKey,
        endpoint,
        requestHash,
        null,
      );
      if (replay !== undefined) {
        reply.code(replay.status);
        return replay.body;
      }
      if (body.cta !== undefined) await assertWritableCta(body.cta);

      // cache-noop (for the lint): this write's cache is invalidated by postCommit's bumpAnnouncements
      // (INCR ann:gen, then unlink ann:v*; design §2.5), which keysToInvalidate cannot express.
      const outcome = await withMutation<StoredPostAnswer>(
        {
          principal,
          idempotencyKey,
          endpoint,
          requestHash,
          postCommit: bumpAnnouncements,
        },
        async (tx) => {
          const row = await announcementsRepository.insertTx(
            tx,
            columnsOfPost(body, staffIdOf(principal), now),
          );
          const push = await queueAnnouncementPush(tx, row, now);
          const answer: PostStaffAnnouncementResponse = {
            ...toStaffAnnouncementWire(row, undefined),
            push,
          };
          return { status: 201, body: answer };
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
    async (request): Promise<PatchStaffAnnouncementResponse> => {
      const principal = requirePrincipal(request);
      const { id } = parseOrThrow(idParamSchema, request.params, 'path');
      const body = parseOrThrow(patchBodySchema, request.body, 'body');
      const idempotencyKey = requireIdempotencyKey(request.headers['idempotency-key']);
      const endpoint = 'PATCH /staff/announcements/:id';
      const requestHash = hashRequestBody({ id, ...body });
      const now = nowFactory();

      // As POST: a retry of an edit that went through answers what it answered, before the
      // button is checked against the catalog.
      const replay = await peekCompletedIdempotency<PatchStaffAnnouncementResponse>(
        idempotencyKey,
        endpoint,
        requestHash,
        null,
      );
      if (replay !== undefined) return replay.body;
      if (body.cta !== undefined && body.cta !== null) await assertWritableCta(body.cta);

      // cache-noop (for the lint): this write's cache is invalidated by postCommit's bumpAnnouncements
      // (INCR ann:gen, then unlink ann:v*; design §2.5), which keysToInvalidate cannot express.
      const outcome = await withMutation<PatchStaffAnnouncementResponse>(
        {
          principal,
          idempotencyKey,
          endpoint,
          requestHash,
          postCommit: bumpAnnouncements,
        },
        async (tx) => {
          const notEditable = () =>
            new ApiError(
              'not_found',
              `announcement ${id} not found, or removed (a removed announcement is not editable)`,
            );
          // M4: the row first; every decision on the sign-up count below is read under it.
          const locked = await lockAnnouncement(tx, id);
          if (locked === undefined || locked.expiredAt !== null) throw notEditable();
          if (locked.category === 'report') assertReportEdit(body);
          const signup = signupPatchOf(locked, body.signup);
          const signupState = signup.signupState ?? locked.signupState;
          if (signupState !== 'none') {
            assertSignupKind(body.category ?? locked.category, locked.deepLinkPath);
          }
          await assertNoOneStranded(tx, locked, body);
          const row = await announcementsRepository.patchLiveTx(tx, id, {
            ...patchOf(body),
            ...signup,
          });
          if (row === undefined) throw notEditable();
          // Item 115 (§4.6): the rows still waiting follow the edit, under the lock above.
          const push = await replanAnnouncementPush(tx, { stored: locked, merged: row, now });
          const counts = await announcementSignupsRepository.countsByAnnouncementIds([id], tx);
          const wire = toStaffAnnouncementWire(row, counts.get(id));
          return { status: 200, body: push === undefined ? wire : { ...wire, push } };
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
          // M4: the row first, so a sign-up racing the removal waits and then reads it removed.
          const locked = await lockAnnouncement(tx, id);
          const removed = locked === undefined ? undefined : await announcementsRepository.removeTx(tx, id);
          if (removed === undefined) {
            throw new ApiError('not_found', `announcement ${id} not found`);
          }
          // Item 115 (§4.6): its notifications still pending are cancelled; those sent keep
          // their bell rows. A second DELETE finds nothing pending.
          await cancelAnnouncementPush(tx, id);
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
 * into that class's enrol flow), `external` an address the app opens. Read before the
 * transaction: the catalog read is cached on the pool, and a class retired between this read
 * and the insert only leaves a button the app already handles (an unknown class).
 */
async function assertWritableCta(cta: StaffAnnouncementCtaInput): Promise<void> {
  if (cta.kind === 'external') {
    if (!isAddressTheAppOpens(cta.target)) {
      throw new ApiError(
        'bad_request',
        'invalid body: cta.target: a website button needs an address that starts with https:// (lowercase) and names no user name or password',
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

/**
 * An address the app draws a button for: its rule (`mobile/src/lib/parseAnnouncementCta.ts`,
 * `z.string().url().startsWith('https://')`) is a literal lowercase `https://` prefix on a string
 * that parses as a URL; anything else is stored, said on the portal row, and never shown to a
 * family. Stricter than the app in one way: no user name or password (`https://user:pass@…`).
 */
function isAddressTheAppOpens(target: string): boolean {
  if (!target.startsWith('https://')) return false;
  try {
    const url = new URL(target);
    return url.protocol === 'https:' && url.username === '' && url.password === '';
  } catch {
    return false;
  }
}

/**
 * A `report` row is a seeded link to one dog's report card, never a staff announcement (§2.2
 * "Seeded oddities"; the wire's `StaffAnnouncementCategory`): staff may pin, unpin or delete
 * it, nothing else. An edit naming any other key is refused whole.
 */
function assertReportEdit(body: PatchBody): void {
  const named = Object.entries(body)
    .filter(([key, value]) => key !== 'is_pinned' && value !== undefined)
    .map(([key]) => key);
  if (named.length > 0) {
    throw new ApiError(
      'bad_request',
      `invalid body: ${named.join(', ')}: a report row can only be pinned or unpinned`,
    );
  }
}

// ---- the sign-up (item 66) ------------------------------------------------------------------

/**
 * A sign-up only on a Class or Event announcement with no deep link (D16): the routes' 400, of
 * which `announcements_signup_kind_check` is the floor. A category change away from Class or
 * Event while the row takes sign-ups is the same 400.
 */
function assertSignupKind(category: AnnouncementRow['category'], deepLinkPath: string | null): void {
  if (!SIGNUP_CATEGORIES.has(category)) {
    throw new ApiError(
      'bad_request',
      `invalid body: signup: sign-ups are for Class and Event announcements only (this one is '${category}'; remove its sign-up first to change it)`,
    );
  }
  if (deepLinkPath !== null) {
    throw new ApiError(
      'bad_request',
      'invalid body: signup: an announcement that opens a deep link cannot take sign-ups',
    );
  }
}

/**
 * The two staff edits that would act on families already signed up, refused while anyone is
 * (409 `conflict`), the count read under the caller's `lockAnnouncement` (M4):
 *   - `signup: null` would leave counted sign-ups on a row that takes none (D17: close it);
 *   - a `target_location` that CHANGES to one campus would move a place she holds to a campus
 *     she never chose, untold (M2, D23). Widening to both campuses is allowed, and re-sending
 *     the campus it holds is no change (AM1).
 */
async function assertNoOneStranded(
  tx: Tx,
  locked: Pick<AnnouncementRow, 'id' | 'signupState' | 'targetLocation'>,
  body: PatchBody,
): Promise<void> {
  const removesSignup = body.signup === null && locked.signupState !== 'none';
  const narrowsCampus =
    body.target_location !== undefined &&
    body.target_location !== null &&
    body.target_location !== locked.targetLocation;
  if (!removesSignup && !narrowsCampus) return;
  if ((await announcementSignupsRepository.countDogs(locked.id, tx)) === 0) return;
  if (removesSignup) {
    throw new ApiError(
      'conflict',
      `announcement ${locked.id}: families have signed up, so its sign-up cannot be removed; close it instead`,
    );
  }
  throw new ApiError(
    'conflict',
    `announcement ${locked.id}: families have signed up, so its campus can only change to both campuses (null); post a new announcement instead`,
  );
}

/**
 * The sign-up columns a PATCH writes: only the keys sent (L2, D6), so a capacity edit never
 * re-sends, and never reopens, the state. On a row that takes none, a sign-up is added: open
 * unless sent, no limit unless sent. `null` removes it.
 */
function signupPatchOf(
  locked: Pick<AnnouncementRow, 'signupState'>,
  signup: PatchBody['signup'],
): Pick<AnnouncementPatch, 'signupState' | 'signupCapacity'> {
  if (signup === undefined) return {};
  if (signup === null) return { signupState: 'none', signupCapacity: null };
  if (locked.signupState === 'none') {
    return { signupState: signup.state ?? 'open', signupCapacity: signup.capacity ?? null };
  }
  const columns: Pick<AnnouncementPatch, 'signupState' | 'signupCapacity'> = {};
  if (signup.state !== undefined) columns.signupState = signup.state;
  if (signup.capacity !== undefined) columns.signupCapacity = signup.capacity;
  return columns;
}

/** Who posted it (D5): the staff id the route's principal carries (its guard admits staff alone). */
function staffIdOf(principal: ReturnType<typeof requirePrincipal>): string {
  narrowToStaff(principal, 'post an announcement');
  return principal.staffId;
}

// ---- body → columns -------------------------------------------------------------------------

/**
 * A message of only spaces and zero-width characters, or none, is stored as no message (NULL),
 * never as `''`.
 */
function storedMessage(message: string | null | undefined): string | null {
  return message === undefined || message === null || !HAS_VISIBLE_TEXT.test(message)
    ? null
    : message;
}

/** The three CTA columns, all set or all NULL (`announcements_cta_all_or_none`). */
function ctaColumns(
  cta: StaffAnnouncementCtaInput | null | undefined,
): Pick<AnnouncementColumns, 'ctaLabel' | 'ctaKind' | 'ctaTarget'> {
  if (cta === undefined || cta === null) return { ctaLabel: null, ctaKind: null, ctaTarget: null };
  return { ctaLabel: cta.label, ctaKind: cta.kind, ctaTarget: cta.target };
}

function columnsOfPost(body: PostBody, staffId: string, now: Date): AnnouncementInsert {
  const columns: AnnouncementColumns = {
    category: body.category,
    title: body.title,
    body: storedMessage(body.body),
    targetLocation: body.target_location,
    isPinned: body.is_pinned ?? false,
    ...ctaColumns(body.cta),
    signupState: body.signup?.state ?? 'none',
    signupCapacity: body.signup?.capacity ?? null,
  };
  // One instant (item 115, §4.1): a post publishes when it is created, at the route's clock.
  const at = now.toISOString();
  return { ...columns, createdByStaffId: staffId, publishedAt: at, createdAt: at };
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
