import { and, eq, gt, inArray, isNull } from 'drizzle-orm';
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
  AnnouncementStartsInput,
  AnnouncementSubtype,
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
import { lockAnnouncement, lockAnnouncementPhotos } from '../db/locks.js';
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
import { mediaAssetsRepository } from '../db/repositories/mediaAssetsRepository.js';
import { settingsRepository } from '../db/repositories/settingsRepository.js';
import { cohorts, events, groupClassKey, LOCATION_SLUGS, type LocationKey } from '../db/schema/schema.js';
import type { Tx } from '../db/tx.js';
import { addressAppOpens } from '../lib/announcementAddress.js';
import {
  cancelAnnouncementPush,
  queueAnnouncementPush,
  replanAnnouncementPush,
} from '../lib/announcementPush.js';
import {
  toStaffAnnouncementSignupListWire,
  toStaffAnnouncementWire,
} from '../lib/announcementWire.js';
import {
  chicagoTimeOnDate,
  chicagoWallPartsAt,
  isValidCalendarDate,
} from '../lib/chicagoDate.js';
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
 * **The notification (item 115, wire 9.3.0-pre.12; design `designs/o-announce-fixes.md` §4,
 * `lib/announcementPush.ts`).** In the write's own transaction: a `POST` queues one row per
 * family in its audience, held by the quiet hours unless its class is bypassed, and its 201
 * says what it queued (`push`); a `PATCH` rewrites or re-plans the rows still waiting, or
 * re-plans a post nothing of which has gone out before its own send time, and its 200 carries
 * `push` only then (or a closed post's zero answer); a `DELETE` cancels the rows still pending.
 * A replay answers its stored body, `push` included (a Post completed before 9.3.0-pre.12 has
 * none). The clock is read once per request (`now`), production's the host's.
 *
 * **One action and the kind fields (items 115-121, wire 9.3.0-pre.12, M5.46; design §5.1, §5.4).**
 * Every new rule runs after the route's existing refusals (the parse, the sign-up-kind 400, the
 * replay peek, the button's catalog check, and the PATCH's 409s), so no answer a body got before
 * changes order, and a completed `Idempotency-Key` replays before any of them. Each runs in the
 * write's transaction (the PATCH's under `lockAnnouncement`), on the row as it would be after the
 * write, in this order:
 *   1. the kind fields (`assertKindFields`), 400 `bad_request` `invalid body: <field>: <text>`:
 *      `subtype` a Type of the kind; `links` (Event and General) each trimmed and checked
 *      (`addressAppOpens`), duplicates dropped, then at most 3, the trimmed addresses stored;
 *      `run_ids` (Class and Urgent) at most 10 distinct live classes at the campus, and a campus
 *      change that sends none checked against the live classes stored; `event_id` (Event) a live
 *      event starting after now, set only while `rpt.events_enabled_flag` is on, an id re-sent as
 *      stored no set;
 *   2. one action (`assertOneAction`), 400 `announcement_action_refused`: two actions (a button, an
 *      open sign-up, an event, a package, classes) where the write added or swapped one, a button
 *      on Urgent, a new sign-up on Class. A row already holding two is accepted by an edit that
 *      adds none (R4). The DB's `announcements_one_action_check` is the floor.
 *
 * **An Event post's own time (O-ANNOUNCE-FIXES S3, her item 129; wire 9.3.0-pre.16, M5.51; design
 * §6.3).** `starts: {date, start_time}` is the Chicago calendar day and wall time; the route builds
 * the instant (`chicagoTimeOnDate`) and reads it back as `starts_at`; `starts: null` clears it. In
 * `assertKindFields`, after `event_id`, on the merged row, 400 `bad_request` `invalid body: starts:
 * <text>`: `only Event takes a date and time` (any other kind, an old tab's kind change too, so
 * `announcements_starts_check` is never reached), `a linked event has its own time` (the row also
 * holds `event_id`), `that time doesn't exist that day` (the spring-forward hour), and `that time
 * has passed` (at or before the route's clock), the last only for a value that CHANGES the stored
 * one, so an old post re-sent as it stands still saves. It re-plans no notification.
 *
 * **The photo (S3, her item 126; design §6 "announcement", "remove or replace").** `image_id`, on
 * every kind, names a live `'announcement-image'` media row, else 400 `invalid body: image_id: not
 * an announcement photo`, nothing written (a re-sent stored id is checked again). The photos a write
 * sets and drops are row-locked first, lower id first (`lockAnnouncementPhotos`, after the
 * announcement's own lock), so the check and the expiry below see every write committed before
 * them. A PATCH that drops a photo (`image_id: null`, or another id) soft-expires it in the same
 * transaction when no live announcement shows it after the write; removing an announcement
 * expires nothing. A kind change keeps the photo.
 *
 * **A place of their own (O-ANNOUNCE-FIXES S7, her item 127, reading (A); wire 9.3.0-pre.17, M5.52;
 * design §6A).** `place`, on POST and PATCH and on every kind, is one line under the title's rules
 * (`placeSchema`): trimmed; blank once trimmed (only spaces and zero-width characters) is stored as no
 * place (NULL); otherwise at most 60 characters and no control character, else 400 `bad_request`
 * naming `place`, nothing written (`announcements_place_check` is the floor). PATCH `place: null`
 * clears it. It is words only: it takes no part in the audience, the notification's words, the re-plan
 * of rows still waiting, or the one-action count.
 */

const STAFF_ANNOUNCEMENT_CATEGORIES = ['urgent', 'team', 'class', 'event', 'promo'] as const;

// D20: title 1-120, message up to 4000, button text 1-40, website up to 2000 characters.
const TITLE_MAX = 120;
const MESSAGE_MAX = 4000;
const BUTTON_TEXT_MAX = 40;
const WEBSITE_MAX = 2000;
// S7 (item 127): a place, 1-60 characters once cleaned (M5.52's `announcements_place_check`).
const PLACE_MAX = 60;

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

/**
 * S7 (item 127, design §6A): a place of the staff's own, one line under the title's rules. Trimmed;
 * blank once trimmed (only spaces and zero-width characters) is no place (`null`), decided before the
 * length, so a long run of zero-width characters is no place, not a 400; then the title's `lineSchema`
 * at 60 characters (a control character is a 400 naming `place`).
 */
const placeSchema = z
  .string()
  .trim()
  .transform((place) => (HAS_VISIBLE_TEXT.test(place) ? place : null))
  .pipe(lineSchema(PLACE_MAX).nullable());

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

// ---- the kind fields (items 115-121, §5.3, §5.4) -------------------------------------------

/** The Types, and which kind takes which (§5.4; `announcements_subtype_check` is the floor). */
const SUBTYPES = [
  'new-class',
  'schedule-change',
  'cancelled',
  'general-update',
  'closure',
  'other',
] as const satisfies readonly AnnouncementSubtype[];
const SUBTYPES_OF: Partial<Record<AnnouncementRow['category'], ReadonlySet<AnnouncementSubtype>>> = {
  class: new Set(['new-class', 'schedule-change', 'cancelled', 'general-update']),
  urgent: new Set(['cancelled', 'closure', 'schedule-change', 'other']),
};
/** Links: Event and General (`team`). Classes: Class and Urgent. An event: Event. */
const LINK_CATEGORIES: ReadonlySet<AnnouncementRow['category']> = new Set(['event', 'team']);
const RUN_CATEGORIES: ReadonlySet<AnnouncementRow['category']> = new Set(['class', 'urgent']);
const LINKS_MAX = 3;
const RUNS_MAX = 10;

const subtypeSchema = z.enum(SUBTYPES);
/** Plain addresses: each is trimmed and checked by the route (`parseLinks`), never by the parse. */
const linksSchema = z.array(z.string());
const runIdsSchema = z.array(uuidId());
const eventIdSchema = uuidId();

/** S3 (item 126): the photo, an `'announcement-image'` media row's id (checked by the route). */
const imageIdSchema = uuidId();

/**
 * S3 (item 129, r3.10a · M1): an Event post's own time, the Chicago calendar day and 24-hour wall
 * time as the composer reads them (`AnnouncementStartsInput`), never an instant.
 */
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;
const startsSchema = z
  .object({
    date: z
      .string()
      .regex(ISO_DATE, 'must be YYYY-MM-DD')
      .refine(isValidCalendarDate, 'not a real calendar date'),
    start_time: z.string().regex(HH_MM, 'must be HH:MM (24-hour)'),
  })
  .strict();

const postBodySchema = z
  .object({
    category: categorySchema,
    title: titleSchema,
    body: messageSchema.optional(),
    target_location: locationSchema,
    is_pinned: z.boolean().optional(),
    cta: ctaSchema.optional(),
    signup: postSignupSchema.optional(),
    subtype: subtypeSchema.optional(),
    links: linksSchema.optional(),
    run_ids: runIdsSchema.optional(),
    event_id: eventIdSchema.optional(),
    image_id: imageIdSchema.optional(),
    starts: startsSchema.optional(),
    place: placeSchema.optional(),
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
    subtype: subtypeSchema.nullable().optional(),
    links: linksSchema.optional(),
    run_ids: runIdsSchema.optional(),
    event_id: eventIdSchema.nullable().optional(),
    image_id: imageIdSchema.nullable().optional(),
    starts: startsSchema.nullable().optional(),
    place: placeSchema.nullable().optional(),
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
export type AnnouncementStartsInputConformance = Expect<
  Equal<z.input<typeof startsSchema>, AnnouncementStartsInput>
>;

type PostBody = z.infer<typeof postBodySchema>;
type PatchBody = z.infer<typeof patchBodySchema>;

/**
 * A completed Post's stored answer: with `push` since 9.3.0-pre.12, without it when it completed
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
          const columns = columnsOfPost(body, staffIdOf(principal), now);
          // Items 115-121 (§5.1, §5.4): the kind fields, then one action, on the post as written.
          const merged = postKindState(columns);
          await assertKindFields(tx, { stored: null, merged, sent: body, now });
          assertOneAction(null, merged, body);
          // S3 (item 126): the photo, locked and checked before the insert names it.
          await assertPhoto(tx, null, body.image_id);
          const row = await announcementsRepository.insertTx(tx, columns);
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
          const patch: AnnouncementPatch = { ...patchOf(body), ...signup };
          // Items 115-121 (§5.1, §5.4): the kind fields, then one action, on the row as the save
          // would leave it, read under the lock above.
          const stored = storedKindState(locked);
          const merged = mergedKindState(stored, patch);
          await assertKindFields(tx, { stored, merged, sent: body, now });
          assertOneAction(stored, merged, body);
          // S3 (item 126): the photos it sets and drops, locked (lower id first) and checked.
          const dropped = await assertPhoto(tx, locked.imageMediaId, body.image_id);
          const row = await announcementsRepository.patchLiveTx(tx, id, patch);
          if (row === undefined) throw notEditable();
          if (dropped !== null) await expireUnshownPhoto(tx, dropped);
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
    subtype: body.subtype ?? null,
    links: trimmedLinks(body.links ?? []),
    cohortIds: distinctIds(body.run_ids ?? []),
    eventId: body.event_id ?? null,
    imageMediaId: body.image_id ?? null,
    startsAt: body.starts === undefined ? null : startsInstant(body.starts).toISOString(),
    place: body.place ?? null,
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
  if (body.subtype !== undefined) patch.subtype = body.subtype;
  if (body.links !== undefined) patch.links = trimmedLinks(body.links);
  if (body.run_ids !== undefined) patch.cohortIds = distinctIds(body.run_ids);
  if (body.event_id !== undefined) patch.eventId = body.event_id;
  if (body.image_id !== undefined) patch.imageMediaId = body.image_id;
  if (body.starts !== undefined) {
    patch.startsAt = body.starts === null ? null : startsInstant(body.starts).toISOString();
  }
  // S7: the parse already gave a blank place as null, so `null` and blank both clear it.
  if (body.place !== undefined) patch.place = body.place;
  return patch;
}

/**
 * An Event post's own time as an instant (S3, §6.3): the Chicago wall time on that day, as §7's
 * event create builds one. The spring-forward hour has no such instant; `chicagoTimeOnDate`
 * answers the later one there, and `assertKindFields` refuses it (`startsTimeExists`).
 */
function startsInstant(starts: AnnouncementStartsInput): Date {
  return chicagoTimeOnDate(starts.date, starts.start_time);
}

/** False in the spring-forward hour: the instant built reads back as another wall time. */
function startsTimeExists(starts: AnnouncementStartsInput): boolean {
  const back = chicagoWallPartsAt(startsInstant(starts));
  const [hour, minute] = starts.start_time.split(':').map(Number);
  return back.date === starts.date && back.hour === hour && back.minute === minute;
}

/**
 * The links as stored (§5.4, r3.6 · AN-57 (b), r3.7 · L5): each trimmed, duplicates then dropped
 * by the trimmed string, in the order sent. `assertKindFields` has checked each and the count.
 */
function trimmedLinks(links: readonly string[]): string[] {
  return [...new Set(links.map((link) => link.trim()))];
}

/** The classes as stored: distinct ids, in the order sent (the parse lower-cased each). */
function distinctIds(ids: readonly string[]): string[] {
  return [...new Set(ids)];
}

// ---- one action and the kind fields (items 115-121) -----------------------------------------

/** The parts of a row the kind and one-action rules read: as stored, or as the write leaves it. */
interface KindState {
  category: AnnouncementRow['category'];
  targetLocation: LocationKey | null;
  ctaKind: string | null;
  signupState: AnnouncementRow['signupState'];
  subtype: AnnouncementSubtype | null;
  links: readonly string[];
  cohortIds: readonly string[];
  eventId: string | null;
  /** S2B's package: S2 never writes it, but counts it as an action (§1.3). */
  offerPackageKey: string | null;
  /** S3 (§6.3): an Event post's own time, an ISO-8601 instant; null = none. */
  startsAt: string | null;
}

/** The kind fields a body sent (absent = unchanged on a PATCH). */
interface KindFieldsSent {
  links?: readonly string[] | undefined;
  run_ids?: readonly string[] | undefined;
  event_id?: string | null | undefined;
  starts?: AnnouncementStartsInput | null | undefined;
}

function postKindState(columns: AnnouncementColumns): KindState {
  return {
    category: columns.category,
    targetLocation: columns.targetLocation,
    ctaKind: columns.ctaKind,
    signupState: columns.signupState,
    subtype: columns.subtype,
    links: columns.links,
    cohortIds: columns.cohortIds,
    eventId: columns.eventId,
    offerPackageKey: null,
    startsAt: columns.startsAt,
  };
}

function storedKindState(locked: NonNullable<Awaited<ReturnType<typeof lockAnnouncement>>>): KindState {
  return {
    category: locked.category,
    targetLocation: locked.targetLocation,
    ctaKind: locked.ctaKind,
    signupState: locked.signupState,
    subtype: locked.subtype,
    links: locked.links,
    cohortIds: locked.cohortIds,
    eventId: locked.eventId,
    offerPackageKey: locked.offerPackageKey,
    startsAt: locked.startsAt === null ? null : pgTimestampToIso(locked.startsAt),
  };
}

/** The row as the PATCH would leave it: each column the patch names, else the stored one. */
function mergedKindState(stored: KindState, patch: AnnouncementPatch): KindState {
  return {
    category: patch.category ?? stored.category,
    targetLocation: patch.targetLocation !== undefined ? patch.targetLocation : stored.targetLocation,
    ctaKind: patch.ctaKind !== undefined ? patch.ctaKind : stored.ctaKind,
    signupState: patch.signupState ?? stored.signupState,
    subtype: patch.subtype !== undefined ? patch.subtype : stored.subtype,
    links: patch.links ?? stored.links,
    cohortIds: patch.cohortIds ?? stored.cohortIds,
    eventId: patch.eventId !== undefined ? patch.eventId : stored.eventId,
    offerPackageKey: stored.offerPackageKey,
    startsAt: patch.startsAt !== undefined ? patch.startsAt : stored.startsAt,
  };
}

/** A kind field's 400 (§5.4): `invalid body: <field>: <text>`. */
function refuseField(field: string, text: string): never {
  throw new ApiError('bad_request', `invalid body: ${field}: ${text}`);
}

/**
 * The kind fields (§5.4), on the row as the write would leave it (`merged`), in the table's order
 * (subtype, links, run_ids, event_id, then S3's starts, §6.3); every lookup in the write's
 * transaction. `stored` is null
 * on a POST. A PATCH that changes the kind meets every rule here on the merged row, so an old tab's
 * kind change on a row holding a Type, links, classes or an event is a 400 naming the field, never
 * the CHECK's 23514 (the CHANGELOG's fifth case).
 */
async function assertKindFields(
  tx: Tx,
  args: { stored: KindState | null; merged: KindState; sent: KindFieldsSent; now: Date },
): Promise<void> {
  const { stored, merged, sent, now } = args;

  // subtype: a Type of this kind, or none.
  if (merged.subtype !== null && !(SUBTYPES_OF[merged.category]?.has(merged.subtype) ?? false)) {
    refuseField('subtype', 'not a type for this kind');
  }

  // links (r3.7 · L5): each trimmed and checked (a refusal names its place as sent), duplicates
  // then dropped, then counted; Event and General only.
  if (sent.links !== undefined) {
    sent.links.forEach((link, index) => {
      if (!addressAppOpens(link.trim())) {
        refuseField(`links[${index}]`, 'must be an https address the app opens as written');
      }
    });
    if (trimmedLinks(sent.links).length > LINKS_MAX) refuseField('links', `at most ${LINKS_MAX}`);
  }
  if (merged.links.length > 0 && !LINK_CATEGORIES.has(merged.category)) {
    refuseField('links', 'only Event and General take links');
  }

  // run_ids: sent, each a live class at the row's campus (either, when both); not sent, a campus
  // change is checked against the stored classes still live (r3.1 · L3; an ended one is not).
  if (sent.run_ids !== undefined) {
    const ids = distinctIds(sent.run_ids);
    if (ids.length > RUNS_MAX) refuseField('run_ids', `at most ${RUNS_MAX}`);
    await assertRunsAt(tx, ids, merged.targetLocation, { endedRefused: true });
  } else if (stored !== null && merged.targetLocation !== stored.targetLocation) {
    await assertRunsAt(tx, merged.cohortIds, merged.targetLocation, { endedRefused: false });
  }
  if (merged.cohortIds.length > 0 && !RUN_CATEGORIES.has(merged.category)) {
    refuseField('run_ids', 'only Class and Urgent take classes');
  }

  // event_id: a set (a non-null id other than the stored one; r3.1 · L7) names a live event
  // starting after now, on an Event, while events are on (r3 · M2, read in this transaction);
  // `null` unlinks, always.
  const setsEvent =
    sent.event_id !== undefined && sent.event_id !== null && sent.event_id !== stored?.eventId;
  if (setsEvent) {
    const [upcoming] = await tx
      .select({ id: events.id })
      .from(events)
      .where(
        and(
          eq(events.id, sent.event_id as string),
          isNull(events.expiredAt),
          gt(events.startsAt, now.toISOString()),
        ),
      )
      .limit(1);
    if (upcoming === undefined) refuseField('event_id', 'not an upcoming event');
  }
  if (merged.eventId !== null && merged.category !== 'event') {
    refuseField('event_id', 'only Event takes an event');
  }
  if (setsEvent && !(await settingsRepository.reports(tx)).events_enabled) {
    refuseField('event_id', 'events are off in the family app');
  }

  // starts (S3, §6.3; `announcements_starts_check` is the floor): on the merged row, an Event's
  // own time and never beside a linked event; a value sent that CHANGES the stored one exists on
  // its day and is after the route's clock (r3.10a · L1: one re-sent as stored is no change).
  if (merged.startsAt !== null && merged.category !== 'event') {
    refuseField('starts', 'only Event takes a date and time');
  }
  if (merged.startsAt !== null && merged.eventId !== null) {
    refuseField('starts', 'a linked event has its own time');
  }
  if (sent.starts !== undefined && sent.starts !== null) {
    if (!startsTimeExists(sent.starts)) refuseField('starts', "that time doesn't exist that day");
    const at = startsInstant(sent.starts).getTime();
    const changes = stored === null || stored.startsAt === null || Date.parse(stored.startsAt) !== at;
    if (changes && at <= now.getTime()) refuseField('starts', 'that time has passed');
  }
}

// ---- the photo (S3, item 126; design §6 "announcement", "remove or replace") ----------------

const NOT_A_PHOTO = 'not an announcement photo';

/**
 * `image_id` sent (absent: nothing to do): the photo it sets and the one it drops (the stored one,
 * when another id or null is sent) are row-locked, lower id first (r3.10a · L8; the re-read's L4),
 * then the one it sets must be a live `'announcement-image'` row, else 400 naming `image_id`.
 * Answers the dropped photo, for {@link expireUnshownPhoto} after the write, or null.
 */
async function assertPhoto(
  tx: Tx,
  stored: string | null,
  sent: string | null | undefined,
): Promise<string | null> {
  if (sent === undefined) return null;
  const dropped = stored !== null && stored !== sent ? stored : null;
  const rows = await lockAnnouncementPhotos(
    tx,
    [sent, dropped].filter((id): id is string => id !== null),
  );
  if (sent !== null) {
    const row = rows.get(sent);
    if (row === undefined || row.expiredAt !== null || row.purpose !== 'announcement-image') {
      refuseField('image_id', NOT_A_PHOTO);
    }
  }
  return dropped;
}

/**
 * A photo this write took off its post goes (soft-expired) when no live announcement shows it
 * now, read under its row lock after the write; one a second live post shows stays readable.
 */
async function expireUnshownPhoto(tx: Tx, photoId: string): Promise<void> {
  if (await announcementsRepository.showsImageTx(tx, photoId)) return;
  await mediaAssetsRepository.softExpire(tx, photoId);
}

/**
 * Each class at `target` (any campus when null). `endedRefused`: an id naming no live class is
 * refused (`run_ids` sent); otherwise it is passed over (a stored class that has ended: reads drop
 * it).
 */
async function assertRunsAt(
  tx: Tx,
  ids: readonly string[],
  target: LocationKey | null,
  opts: { endedRefused: boolean },
): Promise<void> {
  if (ids.length === 0) return;
  const rows = await tx
    .select({ id: cohorts.id, location: cohorts.location, expiredAt: cohorts.expiredAt })
    .from(cohorts)
    .where(inArray(cohorts.id, [...ids]));
  const live = new Map(rows.filter((row) => row.expiredAt === null).map((row) => [row.id, row]));
  if (opts.endedRefused && ids.some((id) => !live.has(id))) {
    refuseField('run_ids', 'a class is no longer scheduled');
  }
  if (target !== null && [...live.values()].some((row) => row.location !== target)) {
    refuseField('run_ids', 'a class is at the other campus');
  }
}

type Action = 'button' | 'open-signup' | 'event' | 'package' | 'classes';

/** What a family can press that does something (§5.1, r2 · M4); a closed sign-up is a record. */
function actionsOf(row: KindState): ReadonlySet<Action> {
  const actions = new Set<Action>();
  if (row.ctaKind !== null) actions.add('button');
  if (row.signupState === 'open') actions.add('open-signup');
  if (row.eventId !== null) actions.add('event');
  if (row.offerPackageKey !== null) actions.add('package');
  if (row.cohortIds.length > 0) actions.add('classes');
  return actions;
}

function sameActions(a: ReadonlySet<Action>, b: ReadonlySet<Action>): boolean {
  return a.size === b.size && [...a].every((action) => b.has(action));
}

/** The keys whose presence makes a PATCH an action write (R1, §5.1). */
const ACTION_KEYS = ['cta', 'signup', 'event_id', 'offer_package_key', 'run_ids', 'category'] as const;

const ONE_ACTION =
  'one action per announcement: a button, an open sign-up, an event, a package and classes are exclusive';
const NO_BUTTON_ON_URGENT = 'cta: Urgent takes no button';
const NO_SIGNUP_ON_CLASS = 'signup: a Class announcement takes classes, not a sign-up';

function refuseAction(message: string): never {
  throw new ApiError('announcement_action_refused', `invalid body: ${message}`);
}

/**
 * One action per announcement (§5.1; main DECISIONS 1488, AN-15), 400
 * `announcement_action_refused`, nothing written:
 *   - R1: a POST holding two actions; a PATCH carrying any of `cta`, `signup`, `event_id`,
 *     `offer_package_key`, `run_ids`, `category` that leaves two AND a set of actions other than
 *     the stored one (it added or swapped one). R4: a row already holding two (a button beside an
 *     open sign-up, possible since pre.8) is accepted by an edit that adds none.
 *   - R2: a button on Urgent: a POST with one; a PATCH setting one on an Urgent row, or changing
 *     the kind to Urgent while the row keeps one.
 *   - R3: a new sign-up on Class: a POST with one; a PATCH carrying one (not null) when the row
 *     will be a Class and had none (a kind change to Class keeping a sign-up is not new).
 */
function assertOneAction(
  stored: KindState | null,
  merged: KindState,
  body: PostBody | PatchBody,
): void {
  const after = actionsOf(merged);
  if (stored === null) {
    if (after.size > 1) refuseAction(ONE_ACTION);
    if (merged.category === 'urgent' && merged.ctaKind !== null) refuseAction(NO_BUTTON_ON_URGENT);
    if (merged.category === 'class' && body.signup !== undefined) refuseAction(NO_SIGNUP_ON_CLASS);
    return;
  }
  const carries = ACTION_KEYS.some((key) => (body as Record<string, unknown>)[key] !== undefined);
  if (carries && after.size > 1 && !sameActions(actionsOf(stored), after)) refuseAction(ONE_ACTION);
  const setsButton = body.cta !== undefined && body.cta !== null;
  const becomesUrgent = stored.category !== 'urgent';
  if (merged.category === 'urgent' && merged.ctaKind !== null && (setsButton || becomesUrgent)) {
    refuseAction(NO_BUTTON_ON_URGENT);
  }
  if (
    body.signup !== undefined &&
    body.signup !== null &&
    merged.category === 'class' &&
    stored.signupState === 'none'
  ) {
    refuseAction(NO_SIGNUP_ON_CLASS);
  }
}

