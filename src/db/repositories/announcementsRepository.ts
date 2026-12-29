import { and, asc, desc, eq, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { bumpGeneration, generationOf, invalidate, readThrough } from '../../lib/cache.js';
import { pgEnumTuple } from '../../lib/pgEnumTuple.js';
import { db } from '../client.js';
import {
  announcementCategory,
  announcements,
  groupClassKey,
  LOCATION_SLUGS,
  type LocationKey,
} from '../schema/schema.js';
import { live } from '../softExpire.js';
import type { Tx } from '../tx.js';
import type {
  AnnouncementEventRow,
  AnnouncementRowForWire,
  AnnouncementRunRow,
  StaffAnnouncementRowForWire,
} from '../../lib/announcementWire.js';
import type { AnnouncementSubtype } from '../../contracts/wire.js';

/**
 * Data-access seam for `announcements`. Day-7b addition; mirrors the
 * Day-5/6/7a repo pattern. Announcements are NOT owner-scoped — a global
 * catalog with optional `target_location` filtering.
 *
 * Ordering: `is_pinned DESC, published_at DESC` per the schema comment
 * line 1050 (Public Pups + similar always-top items pin to the top of
 * the list, then newest published).
 *
 * Item 82 (wire 9.3.0-pre.5) adds the staff writes (`insertTx`, `patchLiveTx`, `removeTx`,
 * each after the route's `lockAnnouncement`), the staff read (`findForStaff`, never cached) and
 * the cache generation every write bumps (`bumpAnnouncements`).
 *
 * Item 66 (wire 9.3.0-pre.8, M5.42) adds the sign-up columns (`signup_state`, `signup_capacity`)
 * to both projections, so the family's cached read carries a sign-up's state and capacity, and
 * `created_by_staff_id` to the staff one. The sign-up rows themselves are
 * `announcementSignupsRepository`'s, never cached.
 *
 * Items 115-121 (wire 9.3.0-pre.12, M5.46; design `designs/o-announce-fixes.md` §5.2, §5.3) add the
 * kind fields to both projections: the Type and the links as stored, the classes and the event
 * JOINED at read (a live cohort with its class's name, in start order; a live event whose start
 * plus its length has not passed), so the family's cached read carries them (its validator requires
 * them, AM3's rule). A class or event that ends or goes does not bump the generation: her read can
 * lag it by the 300 s TTL. The staff projection adds the stored `cohort_ids` and `event_id` raw.
 *
 * O-ANNOUNCE-FIXES S3 (wire 9.3.0-pre.16, M5.51; design §6, §6.3) adds to both projections the
 * photo a post shows (`imageId`: its `image_media_id` while that media row is live, else null, so
 * a photo staff expired reads as none) and an Event post's own time (`startsAt`, raw). Both are
 * required in the cached row, so a list cached before them is a miss. A photo staff expire
 * through `DELETE /media/:id` does not bump the generation: her read can carry its id for up to
 * the 300 s TTL, and `GET /media/:id` answers it 404 meanwhile (the app draws its monogram).
 * `showsImage` / `showsImageTx` are the photo's read rule: a live announcement points at it.
 *
 * O-ANNOUNCE-FIXES S7 (wire 9.3.0-pre.17, M5.52; design §6A, item 127) adds `place` to both projections
 * and to the writes: a place of the staff's own, raw (NULL = none). It is required in the cached row,
 * so a list cached before it is a miss.
 */

export type AnnouncementRow = AnnouncementRowForWire;
export type StaffAnnouncementRow = StaffAnnouncementRowForWire;

const ANNOUNCEMENT_PROJECTION = {
  id: announcements.id,
  category: announcements.category,
  title: announcements.title,
  body: announcements.body,
  publishedAt: announcements.publishedAt,
  deepLinkPath: announcements.deepLinkPath,
  ctaLabel: announcements.ctaLabel,
  ctaKind: announcements.ctaKind,
  ctaTarget: announcements.ctaTarget,
  targetLocation: announcements.targetLocation,
  signupState: announcements.signupState,
  signupCapacity: announcements.signupCapacity,
  subtype: announcements.subtype,
  links: announcements.links,
  runs: sql<AnnouncementRunRow[]>`COALESCE((
    SELECT json_agg(json_build_object(
             'id', c.id, 'classKey', c.class_key, 'className', g.name, 'location', c.location,
             'startDate', c.start_date, 'weeklyTime', c.weekly_time, 'weeks', c.weeks)
           ORDER BY c.start_date, c.id)
      FROM cohorts c JOIN group_classes g ON g.key = c.class_key
     WHERE c.id = ANY(${announcements.cohortIds}) AND c.expired_at IS NULL), '[]'::json)`,
  event: sql<AnnouncementEventRow | null>`(
    SELECT json_build_object('id', e.id, 'name', e.name, 'startsAt', e.starts_at, 'locLabel', e.loc_label)
      FROM events e
     WHERE e.id = ${announcements.eventId} AND e.expired_at IS NULL
       AND e.starts_at + make_interval(mins => e.duration_minutes) > now())`,
  imageId: sql<string | null>`(
    SELECT m.id FROM media_assets m
     WHERE m.id = ${announcements.imageMediaId} AND m.expired_at IS NULL)`,
  startsAt: announcements.startsAt,
  place: announcements.place,
} as const;

/** The family's projection plus what only staff read (`StaffAnnouncementWire`). */
const STAFF_ANNOUNCEMENT_PROJECTION = {
  ...ANNOUNCEMENT_PROJECTION,
  isPinned: announcements.isPinned,
  createdAt: announcements.createdAt,
  expiredAt: announcements.expiredAt,
  createdByStaffId: announcements.createdByStaffId,
  cohortIds: announcements.cohortIds,
  eventId: announcements.eventId,
} as const;

/**
 * Day-8 cache: announcements are a small, school-wide catalog that
 * changes only on a staff write. 5 minutes is the right TTL: since item 82
 * every staff write bumps the generation, so the TTL is only what bounds a
 * LOST bump (Redis down at the bump, or a process killed between commit and
 * bump), and the read still earns its keep on the traffic.
 */
const ANNOUNCEMENTS_TTL_SEC = 300;

/**
 * The cached row. `targetLocation` is REQUIRED (nullable): a list cached in the
 * shape before item 82 has none, so it is refused as a stale shape and re-read
 * (`lib/cache.ts` `lookup`), never served without its `location`. Likewise
 * `signupState` and `signupCapacity` (item 66, §12 AM3): a list a process from
 * before them cached under the same generation's key during a deploy overlap is
 * refused and re-read, never served without its sign-up. Likewise the kind fields (items
 * 115-121, M5.46; design §5.3): a list cached without `subtype`, `links`, `runs` or `event` is a
 * miss and re-read, never served without its classes or its event's Sign up.
 */
const ANNOUNCEMENT_RUN_ROW_SCHEMA: z.ZodType<AnnouncementRunRow> = z.object({
  id: z.string().uuid(),
  classKey: z.enum(pgEnumTuple(groupClassKey)),
  className: z.string(),
  location: z.enum(LOCATION_SLUGS),
  startDate: z.string(),
  weeklyTime: z.string(),
  weeks: z.number().int(),
});
const ANNOUNCEMENT_EVENT_ROW_SCHEMA: z.ZodType<AnnouncementEventRow> = z.object({
  id: z.string().uuid(),
  name: z.string(),
  startsAt: z.string(),
  locLabel: z.string(),
});
const ANNOUNCEMENT_SUBTYPES = [
  'new-class',
  'schedule-change',
  'cancelled',
  'general-update',
  'closure',
  'other',
] as const satisfies readonly AnnouncementSubtype[];

const ANNOUNCEMENT_ROW_SCHEMA: z.ZodType<AnnouncementRow> = z.object({
  id: z.string().uuid(),
  category: z.enum(pgEnumTuple(announcementCategory)),
  title: z.string(),
  body: z.string().nullable(),
  publishedAt: z.string(),
  deepLinkPath: z.string().nullable(),
  ctaLabel: z.string().nullable(),
  ctaKind: z.enum(['enroll', 'route', 'external']).nullable(),
  ctaTarget: z.string().nullable(),
  targetLocation: z.enum(LOCATION_SLUGS).nullable(),
  signupState: z.enum(['none', 'open', 'closed']),
  signupCapacity: z.number().int().nullable(),
  subtype: z.enum(ANNOUNCEMENT_SUBTYPES).nullable(),
  links: z.array(z.string()),
  runs: z.array(ANNOUNCEMENT_RUN_ROW_SCHEMA),
  event: ANNOUNCEMENT_EVENT_ROW_SCHEMA.nullable(),
  imageId: z.string().uuid().nullable(),
  startsAt: z.string().nullable(),
  place: z.string().nullable(),
});
const ANNOUNCEMENT_ROWS_SCHEMA = ANNOUNCEMENT_ROW_SCHEMA.array();

// ---- the cache generation (item 82; design o-announce-signup §2.5) ------------------------
//
// A read takes the generation BEFORE it queries Postgres and keys its list with it. A staff
// write bumps it after its commit, so a reader that missed before the commit and stores its
// old rows after the bump stores them under a generation no later read takes.

/** The generation counter. Never matched by the lists' pattern below. */
const ANNOUNCEMENTS_GENERATION_KEY = 'ann:gen';

/** Every generation's lists, and never the generation key itself. */
const ANNOUNCEMENTS_LISTS_PATTERN = 'ann:v*';

/**
 * The keys a process from before item 82 reads and writes (`ann:{location|all}`). During a
 * rolling deploy an old process still serves from them, and `ann:v*` does not match them,
 * so every bump removes them too: after any write an old process misses once.
 */
const PRE_GENERATION_KEYS: readonly string[] = [
  'ann:all',
  ...LOCATION_SLUGS.map((location) => `ann:${location}`),
];

/** Cache key for `findLive`: `ann:v{generation}:{location|all}` (`'all'` = no `?location=`). */
export function announcementsCacheKey(generation: string, location: LocationKey | null): string {
  return `ann:v${generation}:${location ?? 'all'}`;
}

/**
 * After a committed staff write (`withMutation`'s `postCommit`): move the generation on,
 * wipe every generation's lists (memory only), and remove the pre-item-82 keys. Throws when
 * Redis does, so `withMutation` alarms; it is never retried (a replay skips `postCommit`),
 * and the 300 s TTL bounds what a lost bump leaves stale.
 */
export async function bumpAnnouncements(): Promise<void> {
  await bumpGeneration(ANNOUNCEMENTS_GENERATION_KEY, ANNOUNCEMENTS_LISTS_PATTERN);
  await invalidate([...PRE_GENERATION_KEYS]);
}

// ---- writes -------------------------------------------------------------------------------

/** What a staff write sets. `deep_link_path` is never written (staff never set one). */
export interface AnnouncementColumns {
  category: AnnouncementRow['category'];
  title: string;
  body: string | null;
  targetLocation: LocationKey | null;
  isPinned: boolean;
  ctaLabel: string | null;
  ctaKind: 'enroll' | 'external' | null;
  ctaTarget: string | null;
  signupState: AnnouncementRow['signupState'];
  signupCapacity: number | null;
  /** M5.46: the Type, the links (trimmed, checked), the classes named and the linked event. */
  subtype: AnnouncementSubtype | null;
  links: string[];
  cohortIds: string[];
  eventId: string | null;
  /** M5.51 (S3): the photo it shows (a live 'announcement-image' row, checked by the route). */
  imageMediaId: string | null;
  /** M5.51 (S3): an Event post's own time, an ISO-8601 instant (the route built it from Chicago). */
  startsAt: string | null;
  /** M5.52 (S7, item 127): a place of the staff's own, as the route cleaned it; NULL = none. */
  place: string | null;
}

/**
 * A post: the columns, who posted it (item 66), and the instant it was posted (item 115,
 * design o-announce-fixes §4.1 "one instant"): the route reads its clock once and writes that
 * instant as both `published_at` and `created_at`, so the hold its push computed from it is the
 * one a later edit reads back from `published_at`. Never the database's `now()`.
 */
export interface AnnouncementInsert extends AnnouncementColumns {
  createdByStaffId: string;
  /** ISO-8601 instant. */
  publishedAt: string;
  /** ISO-8601 instant; the same as `publishedAt` (a post publishes when it is created). */
  createdAt: string;
}

/** An edit: only the columns named change. Who posted it never does. */
export type AnnouncementPatch = Partial<AnnouncementColumns>;

export const announcementsRepository = {
  /**
   * Live announcements, optionally filtered by location. NULL
   * `target_location` rows match every location (school-wide); a
   * non-NULL filter additionally matches rows targeting that exact
   * location. Drives `GET /announcements`.
   *
   * The `is_pinned, published_at` index is the natural order for both
   * the unfiltered and filtered reads — the location filter is selective
   * enough that the planner will still pick the same ORDER BY.
   *
   * Read-through cached under `ann:v{generation}:{location|all}` for 5 min,
   * the generation taken before the query (item 82; see `bumpAnnouncements`).
   */
  async findLive(location: LocationKey | null): Promise<AnnouncementRow[]> {
    const generation = await generationOf(ANNOUNCEMENTS_GENERATION_KEY);
    return readThrough(
      announcementsCacheKey(generation, location),
      ANNOUNCEMENTS_TTL_SEC,
      ANNOUNCEMENT_ROWS_SCHEMA,
      () => {
        const locationCondition =
          location === null
            ? undefined
            : or(isNull(announcements.targetLocation), eq(announcements.targetLocation, location));
        return db
          .select(ANNOUNCEMENT_PROJECTION)
          .from(announcements)
          .where(and(live(announcements), locationCondition))
          .orderBy(
            desc(announcements.isPinned),
            desc(announcements.publishedAt),
            asc(announcements.id),
          );
      },
    );
  },

  /**
   * The staff list (item 82), never cached. `live`: the family's order. `removed`: newest
   * removal first.
   */
  async findForStaff(state: 'live' | 'removed'): Promise<StaffAnnouncementRow[]> {
    const rows = db.select(STAFF_ANNOUNCEMENT_PROJECTION).from(announcements);
    if (state === 'live') {
      return rows
        .where(live(announcements))
        .orderBy(
          desc(announcements.isPinned),
          desc(announcements.publishedAt),
          asc(announcements.id),
        );
    }
    return rows
      .where(isNotNull(announcements.expiredAt))
      .orderBy(desc(announcements.expiredAt), asc(announcements.id));
  },

  /**
   * One announcement by id, live or removed, with its sign-up columns and `expiredAt` (null while
   * live): the staff sign-up list and the family's status read (item 66). `undefined` when the
   * id names no row. Uncached: a sign-up read is never served from the cache.
   */
  async findSignupById(
    id: string,
  ): Promise<
    (Pick<AnnouncementRow, 'signupState' | 'signupCapacity'> & { expiredAt: string | null }) | undefined
  > {
    const [row] = await db
      .select({
        signupState: announcements.signupState,
        signupCapacity: announcements.signupCapacity,
        expiredAt: announcements.expiredAt,
      })
      .from(announcements)
      .where(eq(announcements.id, id))
      .limit(1);
    return row;
  },

  /**
   * The photo's read rule (S3, item 126; design §6 "read"): a live announcement points at it.
   * `GET /media/:id`'s owner arm, on the pool, outside any transaction (as `findById` is).
   */
  async showsImage(mediaId: string): Promise<boolean> {
    const [row] = await db
      .select({ id: announcements.id })
      .from(announcements)
      .where(and(eq(announcements.imageMediaId, mediaId), live(announcements)))
      .limit(1);
    return row !== undefined;
  },

  /**
   * The same rule in a write's transaction (S3, §6 "remove or replace"): read under the photo's
   * row lock, after the edit's own write, so it sees every post a write committed before it.
   */
  async showsImageTx(tx: Tx, mediaId: string): Promise<boolean> {
    const [row] = await tx
      .select({ id: announcements.id })
      .from(announcements)
      .where(and(eq(announcements.imageMediaId, mediaId), live(announcements)))
      .limit(1);
    return row !== undefined;
  },

  /** A new announcement, published at the instant the route stamped (`publishedAt`, `createdAt`). */
  async insertTx(tx: Tx, columns: AnnouncementInsert): Promise<StaffAnnouncementRow> {
    const [row] = await tx
      .insert(announcements)
      .values(columns)
      .returning(STAFF_ANNOUNCEMENT_PROJECTION);
    if (row === undefined) throw new Error('INSERT INTO announcements … RETURNING returned no row');
    return row;
  },

  /**
   * Set the columns named on a LIVE row. `undefined` when the id names no live row (unknown,
   * or removed: a removed announcement is not editable). The audit trigger keeps the row
   * this replaces.
   */
  async patchLiveTx(
    tx: Tx,
    id: string,
    patch: AnnouncementPatch,
  ): Promise<StaffAnnouncementRow | undefined> {
    const [row] = await tx
      .update(announcements)
      .set(patch)
      .where(and(eq(announcements.id, id), live(announcements)))
      .returning(STAFF_ANNOUNCEMENT_PROJECTION);
    return row;
  },

  /**
   * Remove (soft-expire) an announcement. Answers its removal whether this call removed it or
   * an earlier one did (the first `expired_at` stands); `undefined` for an id naming no row.
   * Two removals racing: the second `UPDATE` waits on the first's row lock, then matches no
   * live row and reads the committed `expired_at`.
   */
  async removeTx(tx: Tx, id: string): Promise<{ id: string; removedAt: string } | undefined> {
    const removal = { id: announcements.id, removedAt: announcements.expiredAt };
    const [justRemoved] = await tx
      .update(announcements)
      .set({ expiredAt: sql`now()` })
      .where(and(eq(announcements.id, id), live(announcements)))
      .returning(removal);
    const [row] =
      justRemoved !== undefined
        ? [justRemoved]
        : await tx
            .select(removal)
            .from(announcements)
            .where(and(eq(announcements.id, id), isNotNull(announcements.expiredAt)))
            .limit(1);
    if (row === undefined || row.removedAt === null) return undefined;
    return { id: row.id, removedAt: row.removedAt };
  },
};
