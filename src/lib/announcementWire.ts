import { linkKindOf } from './announcementAddress.js';
import { pgTimestampToIso } from './pgTimestamp.js';

/**
 * Backend adapter for the Announcement wire shape. As of contract 1.13.0 the wire types
 * themselves — `AnnouncementCategory`, `AnnouncementCtaKind`, `AnnouncementCtaWire` and
 * `AnnouncementWire` — live in `src/contracts/wire.ts` (their single source of truth,
 * generated verbatim into both clients), and the emit conventions + the "NOT emitted"
 * list travel with them there. This module re-exports them (and, since 9.3.0-pre.5, the
 * staff types of item 82) so importers keep their `../lib/announcementWire.js` path, and
 * keeps the backend-only pieces the contract has no home for: the camelCase DB-row
 * projections (`AnnouncementRowForWire`, `StaffAnnouncementRowForWire`) and the two
 * shapers. Same split as `notificationWire.ts`.
 *
 * Wire-shape rules (Day-5a/4a) that `toAnnouncementWire` implements:
 *   - Required keys always emit: `id`, `category`, `title`, `published_at`.
 *   - Optional `?` keys are OMITTED when null/empty: `body`, `deep_link_path`, and
 *     `location` (9.3.0-pre.5: the row's `target_location`; omitted when school-wide).
 *   - `cta` (Day 19e) is emitted as a nested object only when all three columns are
 *     present — the DB CHECK guarantees all-or-none. The FE parses `kind` + `target` into
 *     a typed discriminated union at its wire boundary (route allowlist enforced there).
 *
 * `toStaffAnnouncementWire` (item 82) adds what only staff read: `target_location` (never
 * omitted; null = both campuses), `is_pinned`, `created_at`, and `removed_at` on a removed
 * row only.
 *
 * Item 66 (9.3.0-pre.8): `signup` on both. The family's carries the state and the capacity
 * (omitted = no limit), the parts only a staff write changes, so they ride her cached read; the
 * whole key is omitted when the announcement takes no sign-up (`signup_state` 'none'). The staff
 * row's adds the counted dogs and families, and the staff row carries `created_by_staff_id`
 * (omitted when NULL: rows posted before it, or a deleted staffer's). The family's live count
 * and her own sign-up are `toAnnouncementSignupStatusWire`, never cached.
 *
 * Items 115-121 (9.3.0-pre.12, M5.46; design `designs/o-announce-fixes.md` §5.3): both shapes carry
 * the kind fields. `subtype` is OMITTED when the row has none; `links` when it has none (each
 * stored address goes out with the `kind` the server decides, `linkKindOf`); `runs` when none of
 * its classes is still live (the read joins them in start order and drops a run gone); `event`
 * when it has none, its event is removed, or the event's start plus its length has passed (the
 * read's join decides). `start_date` and the event's `date` are ISO-8601 instants
 * (`pgTimestampToIso`), never Postgres text. The staff row adds the stored values raw and never
 * omitted (`run_ids`, `event_id`; r2 · M5), so the composer can show a target that is gone.
 *
 * O-ANNOUNCE-FIXES S3 (9.3.0-pre.16, M5.51; design §6, §6.3): both shapes carry `image_id`, the
 * photo a post shows, OMITTED when it has none or its media row is expired (the read's join
 * decides), on every kind; and an Event post's own time. The family's `starts_at` is OMITTED when
 * none; the staff row's is never omitted (`null` = none), as `StaffAnnouncementWire` says. Both are
 * ISO-8601 instants (`pgTimestampToIso`).
 *
 * O-ANNOUNCE-FIXES S7 (9.3.0-pre.92, M5.93; design §6A, item 127): both shapes carry `place`, a place of
 * the staff's own, on every kind. The family's is OMITTED when none; the staff row's is the stored value,
 * never omitted (`null` = none), as `StaffAnnouncementWire` says.
 */

export type {
  AnnouncementCategory,
  AnnouncementCtaKind,
  AnnouncementCtaWire,
  AnnouncementSignupState,
  AnnouncementSignupStatusWire,
  AnnouncementSignupWire,
  AnnouncementWire,
  DeleteAnnouncementSignupResponse,
  DeleteStaffAnnouncementResponse,
  GetStaffAnnouncementsQuery,
  PatchStaffAnnouncementRequest,
  PatchStaffAnnouncementSignupInput,
  PostAnnouncementSignupRequest,
  PostStaffAnnouncementRequest,
  StaffAnnouncementCategory,
  StaffAnnouncementCtaInput,
  StaffAnnouncementSignupInput,
  StaffAnnouncementSignupListWire,
  StaffAnnouncementWire,
} from '../contracts/wire.js';

import type {
  AnnouncementCategory,
  AnnouncementCtaKind,
  AnnouncementEventWire,
  AnnouncementRunWire,
  AnnouncementSignupState,
  AnnouncementSignupStatusWire,
  AnnouncementSignupWire,
  AnnouncementSubtype,
  AnnouncementWire,
  GroupClassKey,
  LocationKey,
  StaffAnnouncementSignupListWire,
  StaffAnnouncementWire,
} from '../contracts/wire.js';

/** `announcements.signup_state`: `none` = the announcement takes no sign-up. */
export type AnnouncementSignupColumn = AnnouncementSignupState | 'none';

/**
 * Subset of `announcements` columns the wire helper consumes. Structural —
 * matches `ANNOUNCEMENT_PROJECTION` in `announcementsRepository.ts`.
 */
export interface AnnouncementRowForWire {
  id: string;
  category: AnnouncementCategory;
  title: string;
  body: string | null;
  publishedAt: string;
  deepLinkPath: string | null;
  ctaLabel: string | null;
  ctaKind: AnnouncementCtaKind | null;
  ctaTarget: string | null;
  targetLocation: LocationKey | null;
  signupState: AnnouncementSignupColumn;
  /** Dogs; NULL = no limit. */
  signupCapacity: number | null;
  /** The Type (M5.46); NULL = none. */
  subtype: AnnouncementSubtype | null;
  /** The stored addresses (M5.46), as the route trimmed and checked them; `[]` = none. */
  links: string[];
  /** Its classes still live, joined at read, in start order (M5.46); `[]` = none live. */
  runs: AnnouncementRunRow[];
  /** Its event, joined at read: live and not yet ended (M5.46); NULL = none to show. */
  event: AnnouncementEventRow | null;
  /** Its photo's id while the media row is live (M5.51); NULL = none to show. */
  imageId: string | null;
  /** An Event post's own time (M5.51), Postgres text; NULL = none. */
  startsAt: string | null;
  /** A place of the staff's own (M5.93, item 127); NULL = none. */
  place: string | null;
}

/** A linked class as the read joins it: a live cohort and its class's name. */
export interface AnnouncementRunRow {
  id: string;
  classKey: GroupClassKey;
  className: string;
  location: LocationKey;
  /** `cohorts.start_date` as the join spells it (ISO-8601 from `json_build_object`). */
  startDate: string;
  weeklyTime: string;
  weeks: number;
}

/** A linked event as the read joins it. */
export interface AnnouncementEventRow {
  id: string;
  name: string;
  /** `events.starts_at` as the join spells it. */
  startsAt: string;
  locLabel: string;
}

/**
 * The staff projection (`STAFF_ANNOUNCEMENT_PROJECTION`): the family's plus what only staff read,
 * and the stored kind targets raw (M5.46: `cohort_ids`, `event_id`).
 */
export interface StaffAnnouncementRowForWire extends AnnouncementRowForWire {
  isPinned: boolean;
  createdAt: string;
  expiredAt: string | null;
  createdByStaffId: string | null;
  cohortIds: string[];
  eventId: string | null;
}

/** An announcement's counted sign-ups (the one live rule: row, dog and owner live). */
export interface SignupCounts {
  dogs: number;
  families: number;
}

/**
 * Emit the Announcement wire shape. Pure JSON shaping — no DB access.
 */
export function toAnnouncementWire(row: AnnouncementRowForWire): AnnouncementWire {
  const wire: AnnouncementWire = familyFields(row);
  if (row.startsAt !== null) {
    wire.starts_at = pgTimestampToIso(row.startsAt);
  }
  if (row.place !== null) {
    wire.place = row.place;
  }
  const signup = signupOf(row);
  if (signup !== undefined) wire.signup = signup;
  return wire;
}

/** The announcement's sign-up as her cached read carries it; `undefined` when it takes none. */
function signupOf(row: AnnouncementRowForWire): AnnouncementSignupWire | undefined {
  if (row.signupState === 'none') return undefined;
  const signup: AnnouncementSignupWire = { state: row.signupState };
  if (row.signupCapacity !== null) signup.capacity = row.signupCapacity;
  return signup;
}

/**
 * Every key of the family's shape but `signup`, `starts_at` and `place`, which each shaper emits in its
 * own form (the staff row's `starts_at` and `place` are never omitted).
 */
function familyFields(
  row: AnnouncementRowForWire,
): Omit<AnnouncementWire, 'signup' | 'starts_at' | 'place'> {
  const wire: Omit<AnnouncementWire, 'signup' | 'starts_at' | 'place'> = {
    id: row.id,
    category: row.category,
    title: row.title,
    published_at: pgTimestampToIso(row.publishedAt),
  };
  if (row.body !== null && row.body !== '') {
    wire.body = row.body;
  }
  if (row.deepLinkPath !== null && row.deepLinkPath !== '') {
    wire.deep_link_path = row.deepLinkPath;
  }
  // CTA is all-or-none at the DB; emit as a unit only when fully present.
  if (row.ctaLabel !== null && row.ctaKind !== null && row.ctaTarget !== null) {
    wire.cta = { label: row.ctaLabel, kind: row.ctaKind, target: row.ctaTarget };
  }
  if (row.targetLocation !== null) {
    wire.location = row.targetLocation;
  }
  if (row.subtype !== null) {
    wire.subtype = row.subtype;
  }
  if (row.links.length > 0) {
    wire.links = row.links.map((url) => ({ url, kind: linkKindOf(url) }));
  }
  if (row.runs.length > 0) {
    wire.runs = row.runs.map(toRunWire);
  }
  if (row.event !== null) {
    wire.event = toEventWire(row.event);
  }
  if (row.imageId !== null) {
    wire.image_id = row.imageId;
  }
  return wire;
}

/** A linked class (items 115-121): `start_date` an ISO-8601 instant, as `EnrollmentWire.start_date`. */
function toRunWire(run: AnnouncementRunRow): AnnouncementRunWire {
  return {
    id: run.id,
    class_key: run.classKey,
    class_name: run.className,
    location: run.location,
    start_date: pgTimestampToIso(run.startDate),
    weekly_time: run.weeklyTime,
    weeks: run.weeks,
  };
}

/** The linked event (items 115-121): `date` its start, an ISO-8601 instant, not a calendar day. */
function toEventWire(event: AnnouncementEventRow): AnnouncementEventWire {
  return {
    id: event.id,
    name: event.name,
    date: pgTimestampToIso(event.startsAt),
    location_label: event.locLabel,
  };
}

/**
 * Emit a staff row (item 82): the family's shape plus what her read hides. `counts` are the
 * announcement's counted sign-ups (item 66); none given reads as nobody signed up. `run_ids` and
 * `event_id` (items 115-121) are the stored values, never omitted, even for a class that has ended
 * or an event that is gone; `starts_at` (S3) and `place` (S7) likewise, `null` when none.
 */
export function toStaffAnnouncementWire(
  row: StaffAnnouncementRowForWire,
  counts: SignupCounts | undefined,
): StaffAnnouncementWire {
  const wire: StaffAnnouncementWire = {
    ...familyFields(row),
    target_location: row.targetLocation,
    is_pinned: row.isPinned,
    created_at: pgTimestampToIso(row.createdAt),
    run_ids: [...row.cohortIds],
    event_id: row.eventId,
    starts_at: row.startsAt === null ? null : pgTimestampToIso(row.startsAt),
    place: row.place,
  };
  if (row.expiredAt !== null) {
    wire.removed_at = pgTimestampToIso(row.expiredAt);
  }
  if (row.createdByStaffId !== null) {
    wire.created_by_staff_id = row.createdByStaffId;
  }
  const signup = signupOf(row);
  if (signup !== undefined) {
    wire.signup = {
      ...signup,
      dogs_signed_up: counts?.dogs ?? 0,
      families: counts?.families ?? 0,
    };
  }
  return wire;
}

/** One counted dog of hers on an announcement, in sign-up order. */
export interface CountedDogRow {
  dogId: string;
  signedUpAt: string;
}

/**
 * Emit `GET /announcements/:id/signup` (and the `POST`'s 200): the announcement's state and
 * capacity, the counted dogs of every family, `full`, and her own counted dogs (`mine`, omitted
 * when she has none; `signed_up_at` the earliest of hers). Never cached.
 */
export function toAnnouncementSignupStatusWire(args: {
  announcementId: string;
  state: AnnouncementSignupState;
  capacity: number | null;
  dogsSignedUp: number;
  mine: readonly CountedDogRow[];
}): AnnouncementSignupStatusWire {
  const wire: AnnouncementSignupStatusWire = {
    announcement_id: args.announcementId,
    state: args.state,
    dogs_signed_up: args.dogsSignedUp,
    full: args.capacity !== null && args.dogsSignedUp >= args.capacity,
  };
  if (args.capacity !== null) wire.capacity = args.capacity;
  const [earliest] = args.mine;
  if (earliest !== undefined) {
    wire.mine = {
      dog_ids: args.mine.map((dog) => dog.dogId),
      signed_up_at: pgTimestampToIso(earliest.signedUpAt),
    };
  }
  return wire;
}

/** One counted sign-up row with what the staff list shows of its family and dog. */
export interface StaffSignupListRow {
  ownerId: string;
  ownerName: string | null;
  ownerLocation: LocationKey | null;
  dogId: string;
  dogName: string;
  signedUpAt: string;
}

/**
 * Emit `GET /staff/announcements/:id/signups` from the counted rows in sign-up order: one entry
 * per family, in the order of her earliest counted dog, her dogs in their sign-up order.
 */
export function toStaffAnnouncementSignupListWire(args: {
  announcementId: string;
  state: AnnouncementSignupColumn;
  capacity: number | null;
  rows: readonly StaffSignupListRow[];
}): StaffAnnouncementSignupListWire {
  const families: StaffAnnouncementSignupListWire['families'] = [];
  const byOwner = new Map<string, StaffAnnouncementSignupListWire['families'][number]>();
  for (const row of args.rows) {
    let family = byOwner.get(row.ownerId);
    if (family === undefined) {
      family = {
        owner_id: row.ownerId,
        owner_name: row.ownerName,
        location: row.ownerLocation,
        signed_up_at: pgTimestampToIso(row.signedUpAt),
        dogs: [],
      };
      byOwner.set(row.ownerId, family);
      families.push(family);
    }
    family.dogs.push({ dog_id: row.dogId, name: row.dogName });
  }
  const wire: StaffAnnouncementSignupListWire = {
    announcement_id: args.announcementId,
    state: args.state,
    dogs_signed_up: args.rows.length,
    families,
  };
  if (args.capacity !== null) wire.capacity = args.capacity;
  return wire;
}
