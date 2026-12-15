import {
  deepLinkToPath,
  type AnnouncementCategory,
  type AnnouncementPushSummary,
  type AnnouncementSubtype,
  type NotificationSettingsWire,
  type QuietHoursClass,
} from '../contracts/wire.js';
import {
  announcementDedupePrefix,
  scheduledNotificationsRepository,
  type AnnouncementAudience,
  type AnnouncementQueueFacts,
  type AnnouncementQueueWrite,
} from '../db/repositories/scheduledNotificationsRepository.js';
import { settingsRepository } from '../db/repositories/settingsRepository.js';
import type { LocationKey } from '../db/schema/schema.js';
import type { Tx } from '../db/tx.js';
import {
  addCalendarDays,
  bucketToChicagoDate,
  chicagoWallPartsAt,
  chicagoWallTimeToUtc,
} from './chicagoDate.js';
import { pgTimestampToDate } from './pgTimestamp.js';
import { URGENT_ANNOUNCEMENT_TRIGGER } from './pushPreferences.js';

/**
 * An announcement's notification (her item 115: "do announcements get a notification? if not,
 * they should"; design `designs/o-announce-fixes.md` §4, S1). Three verbs, each inside the
 * staff write's own transaction:
 *
 * - **`queueAnnouncementPush`** (`POST /staff/announcements`, §4.1): one queue row per family
 *   in the audience (§4.2), due now or held by the quiet hours (§4.3), in the words of §4.5.
 * - **`replanAnnouncementPush`** (`PATCH /staff/announcements/:id`, §4.6): while a row still
 *   waits, a change of the words rewrites the waiting rows and a change of the campus or the
 *   kind re-plans them; a post nothing of which has gone out is re-planned by a campus or kind
 *   change before its own send time `H`; any other post is closed. Nothing sent is sent again.
 * - **`cancelAnnouncementPush`** (`DELETE`, §4.6): cancels the rows still pending.
 *
 * Every instant here is the route's one clock reading (`now`), never Postgres's `now()`, and
 * `H` comes from the post's own `published_at`, which the Post stamped with that same reading.
 * The settings are read in the write's transaction: `notification_settings`' three quiet-hours
 * keys (read-only, `settingsRegistry.ts`), and `rpt.events_enabled_flag` for an Event post
 * (read when rows are queued or re-planned, never at send).
 *
 * S2 (items 115-121, M5.43; §4.2 clauses d and e, §4.3's class by Type): the audience also takes
 * every family in a class the post names and every family RSVP'd to the event it links; an
 * Urgent post's quiet class follows its Type; and a change of the Type, the classes or the event
 * re-plans as a change of the campus or the kind does.
 */

/** The parts of an announcement row the push reads. */
export interface AnnouncementForPush {
  id: string;
  category: AnnouncementCategory;
  title: string;
  body: string | null;
  targetLocation: LocationKey | null;
  /** The row's `published_at` as Postgres or the wire spells it. */
  publishedAt: string;
  /** S2 (M5.43): the Type, the classes it names (raw ids) and its linked event. */
  subtype: AnnouncementSubtype | null;
  cohortIds: readonly string[];
  eventId: string | null;
}

/** The three quiet-hours keys (`notification_settings`). */
export type QuietHours = Pick<
  NotificationSettingsWire,
  'quiet_hours_start_time' | 'quiet_hours_end_time' | 'quiet_hours_bypass_types'
>;

// ---- §4.1, §4.3: trigger and quiet class --------------------------------------------------

/** `announcement-urgent` for an Urgent post (its push reads *Urgent updates*), else `announcement`. */
export function announcementTrigger(category: AnnouncementCategory): string {
  return category === 'urgent' ? URGENT_ANNOUNCEMENT_TRIGGER : 'announcement';
}

/**
 * The quiet class (`QuietHoursClass`) of a post, by kind and Type (§4.3, r2 · M8): an Urgent post
 * typed *Closure*, or with no Type (posted before S2), is a closure message, `'closure'`, which
 * the seed's bypass list sends at once (SM NOTIF-07); an Urgent *Cancellation* too (Q3 (ii)'s
 * default: her item 119 calls Urgent "cancellation mainly", NOTIF-64 says enrolled families are
 * told at once). An Urgent *Schedule change* or *Other*, and every other kind, is a staff
 * broadcast, `'announcement'`, which the seed holds until the quiet hours end (NOTIF-49). An
 * Event post too (Q3 (i)'s default): its class does not depend on `rpt.events_enabled_flag`,
 * which only empties its audience.
 */
export function announcementQuietClass(
  category: AnnouncementCategory,
  subtype: AnnouncementSubtype | null = null,
): QuietHoursClass {
  if (category !== 'urgent') return 'announcement';
  return subtype === 'schedule-change' || subtype === 'other' ? 'announcement' : 'closure';
}

function classWaits(quiet: QuietHours, cls: QuietHoursClass): boolean {
  return !quiet.quiet_hours_bypass_types.includes(cls);
}

function minuteOfDay(hhmm: string): number {
  const [hour, minute] = hhmm.split(':').map(Number);
  if (hour === undefined || minute === undefined || !Number.isInteger(hour) || !Number.isInteger(minute)) {
    throw new Error(`announcementPush: not an HH:MM time: ${hhmm}`);
  }
  return hour * 60 + minute;
}

/**
 * The quiet-hours hold for something made at `at` (§4.3): when `at`'s Chicago wall time falls
 * inside `[start, end)` (a window with start > end wraps midnight; start = end is no window),
 * one minute past the window's end, on today's Chicago date when the wall time is before the
 * end, else tomorrow's. `null` when `at` is outside the window. The minute is added to the
 * instant, not to the minute field, so a 23:59 end stays valid; it sorts the post after every
 * row due at the end time itself (the 08:00 money scans, §4.3).
 */
export function quietHoldAt(at: Date, quiet: QuietHours): Date | null {
  const start = minuteOfDay(quiet.quiet_hours_start_time);
  const end = minuteOfDay(quiet.quiet_hours_end_time);
  if (start === end) return null;
  const wall = chicagoWallPartsAt(at);
  const t = wall.hour * 60 + wall.minute;
  const inside = start < end ? t >= start && t < end : t >= start || t < end;
  if (!inside) return null;
  const day = t < end ? wall.date : addCalendarDays(wall.date, 1);
  const endAt = chicagoWallTimeToUtc(day, Math.floor(end / 60), end % 60);
  return new Date(endAt.getTime() + 60_000);
}

/** When a row of this class queued at `now` is due (§4.3): now when its class is bypassed. */
export function sendTimeFor(now: Date, quiet: QuietHours, cls: QuietHoursClass): Date {
  if (!classWaits(quiet, cls)) return now;
  return quietHoldAt(now, quiet) ?? now;
}

/**
 * `H`, the post's own send time (§4.6): the hold its Post computed, read back from
 * `published_at` (never the PATCH's clock: a post made Monday night and edited Tuesday night
 * would read Wednesday 8:01). It exists only when `published_at` falls inside the quiet window
 * and the stored or the merged row's class waits for morning (every waiting class holds to the
 * same instant, so taking either adds no second one).
 */
export function announcementSendTime(
  publishedAt: Date,
  quiet: QuietHours,
  storedClass: QuietHoursClass,
  mergedClass: QuietHoursClass,
): Date | null {
  if (!classWaits(quiet, storedClass) && !classWaits(quiet, mergedClass)) return null;
  return quietHoldAt(publishedAt, quiet);
}

// ---- §4.2: the audience's window ----------------------------------------------------------

/**
 * The audience of a post at `now` (§4.2): `today0` is today's Chicago midnight, `window1` eight
 * days on; S2's clauses read the classes the post names (d) and the event it links (e).
 */
export function announcementAudienceAt(
  post: Pick<AnnouncementForPush, 'targetLocation' | 'cohortIds' | 'eventId'>,
  now: Date,
): AnnouncementAudience {
  const today = bucketToChicagoDate(now);
  return {
    target: post.targetLocation,
    today0: chicagoWallTimeToUtc(today, 0, 0),
    window1: chicagoWallTimeToUtc(addCalendarDays(today, 8), 0, 0),
    cohortIds: [...post.cohortIds],
    eventId: post.eventId,
  };
}

// ---- §4.5: the words (the push and the bell row are the same) -----------------------------

/** The body's cut: far under APNs' 4 KB payload (Expo's 4 KiB per message). */
export const ANNOUNCEMENT_PUSH_BODY_MAX_GRAPHEMES = 180;

/** The campus names a body starts with (`Fayetteville · …`). */
const CAMPUS_NAME: Record<LocationKey, string> = {
  fayetteville: 'Fayetteville',
  bentonville: 'Bentonville',
};

/** The body of a post for both campuses with no message. */
export const ANNOUNCEMENT_PUSH_NO_MESSAGE_BODY = 'Tap to read it.';

/**
 * A character other than whitespace and the zero-width ones: the staff route's own rule for a
 * blank line (`HAS_VISIBLE_TEXT`, `routes/staffAnnouncements.ts`).
 */
const VISIBLE_TEXT = /[^\s\u200B-\u200D\u2060\uFEFF]/u;

const GRAPHEMES = new Intl.Segmenter('en', { granularity: 'grapheme' });

/**
 * `text` cut to `max` grapheme clusters (`Intl.Segmenter`), the last of them replaced by `…`
 * when cut: an emoji, a flag or a family of joined emoji is never split.
 */
export function cutToGraphemes(text: string, max: number): string {
  const clusters = Array.from(GRAPHEMES.segment(text), (part) => part.segment);
  if (clusters.length <= max) return text;
  return `${clusters.slice(0, max - 1).join('')}…`;
}

/** The message's first line that holds visible text, trimmed and cut; `null` when none does. */
function firstLineOf(message: string | null): string | null {
  if (message === null) return null;
  for (const line of message.split(/\r\n|[\n\r\u2028\u2029]/u)) {
    const trimmed = line.trim();
    if (VISIBLE_TEXT.test(trimmed)) {
      return cutToGraphemes(trimmed, ANNOUNCEMENT_PUSH_BODY_MAX_GRAPHEMES);
    }
  }
  return null;
}

/**
 * The push's title and body (§4.5): the title is the post's; the body is the campus name, then
 * ` · ` and the message's first line, for a post at one campus; the first line alone for both
 * campuses; `Tap to read it.` for a post at both campuses with no message.
 */
export function announcementPushWords(
  post: Pick<AnnouncementForPush, 'title' | 'body' | 'targetLocation'>,
): { title: string; body: string } {
  const first = firstLineOf(post.body);
  if (post.targetLocation !== null) {
    const campus = CAMPUS_NAME[post.targetLocation];
    return { title: post.title, body: first === null ? campus : `${campus} · ${first}` };
  }
  return { title: post.title, body: first ?? ANNOUNCEMENT_PUSH_NO_MESSAGE_BODY };
}

// ---- the writes ---------------------------------------------------------------------------

/** An Event post while `rpt.events_enabled_flag` is off queues nothing (§4.1, r3 · M2). */
async function eventsOff(tx: Tx, category: AnnouncementCategory): Promise<boolean> {
  if (category !== 'event') return false;
  return !(await settingsRepository.reports(tx)).events_enabled;
}

function queueWrite(post: AnnouncementForPush, scheduledFor: Date): AnnouncementQueueWrite {
  return {
    announcementId: post.id,
    trigger: announcementTrigger(post.category),
    scheduledFor,
    ...announcementPushWords(post),
    deepLinkPath: deepLinkToPath({ kind: 'announcement', id: post.id }),
  };
}

/** `held_until`: the instant when it is later than now, else null (due now). */
function heldUntil(at: Date, now: Date): string | null {
  return at.getTime() > now.getTime() ? at.toISOString() : null;
}

/**
 * The Post's notification (§4.1): one row per family in the audience at `now`, due at §4.3's
 * time, and what it queued. `held_until` is the send time whether or not a row was queued (a
 * post made at night that reaches nobody still carries 8:01), except an Event post while events
 * are off, which queues nothing and carries `{0, null, events_off: true}`.
 */
export async function queueAnnouncementPush(
  tx: Tx,
  post: AnnouncementForPush,
  now: Date,
): Promise<AnnouncementPushSummary> {
  if (await eventsOff(tx, post.category)) {
    return { families: 0, held_until: null, events_off: true };
  }
  const quiet = await settingsRepository.notification(tx);
  const scheduledFor = sendTimeFor(now, quiet, quietClassOf(post));
  const families = await scheduledNotificationsRepository.enqueueAnnouncementAudience(tx, {
    ...queueWrite(post, scheduledFor),
    audience: announcementAudienceAt(post, now),
  });
  return { families, held_until: heldUntil(scheduledFor, now), events_off: false };
}

/** A post's quiet class (§4.3), by its kind and its Type. */
function quietClassOf(post: Pick<AnnouncementForPush, 'category' | 'subtype'>): QuietHoursClass {
  return announcementQuietClass(post.category, post.subtype);
}

/** The same classes, whatever their order (the audience reads them as a set). */
function sameIds(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((id) => right.has(id));
}

/**
 * The fields whose change re-plans the audience (§4.6): the campus and the kind (S1), and from S2
 * the Type, the classes and the event. A field changes only when the merged value differs from
 * the stored one; the classes are compared as a set (a reorder reaches no other family).
 */
function targetingChanged(stored: AnnouncementForPush, merged: AnnouncementForPush): boolean {
  return (
    stored.category !== merged.category ||
    stored.targetLocation !== merged.targetLocation ||
    stored.subtype !== merged.subtype ||
    !sameIds(stored.cohortIds, merged.cohortIds) ||
    stored.eventId !== merged.eventId
  );
}

/**
 * The PATCH's notification (§4.6), under the route's `lockAnnouncement`, with the row as it was
 * (`stored`) and as the PATCH left it (`merged`). A field *changes* only when the merged value
 * differs from the stored one: a key sent with its stored value is no change. `undefined` = the
 * 200 carries no `push`.
 */
export async function replanAnnouncementPush(
  tx: Tx,
  args: { stored: AnnouncementForPush; merged: AnnouncementForPush; now: Date },
): Promise<AnnouncementPushSummary | undefined> {
  const { stored, merged } = args;
  const words = stored.title !== merged.title || stored.body !== merged.body;
  if (!words && !targetingChanged(stored, merged)) return undefined;
  const before = await scheduledNotificationsRepository.announcementQueueFacts(tx, merged.id);
  return runAnnouncementReplan(tx, { ...args, before });
}

/**
 * The re-plan's gates and branches, given the gate's read of the post's rows (`before`).
 * Exported so a pin can hand it a read the tick has since overtaken (§13 P-S1-5 (9)).
 */
export async function runAnnouncementReplan(
  tx: Tx,
  args: {
    stored: AnnouncementForPush;
    merged: AnnouncementForPush;
    now: Date;
    before: AnnouncementQueueFacts;
  },
): Promise<AnnouncementPushSummary | undefined> {
  const { stored, merged, now, before } = args;
  const targeting = targetingChanged(stored, merged);
  const words = stored.title !== merged.title || stored.body !== merged.body;
  if (!words && !targeting) return undefined;

  // Gate (i): a row still waits (`pending` and not parked; a parked row alone never opens one).
  if (before.waiting > 0) {
    if (!targeting) return rewriteWords(tx, merged, now);
    const quiet = await settingsRepository.notification(tx);
    const storedClass = quietClassOf(stored);
    const mergedClass = quietClassOf(merged);
    // The class unchanged: the waiting rows keep their own time (every write of a post's rows
    // sets one instant). Changed (a kind change across 'closure' / 'announcement'): §4.3 at
    // the PATCH's clock.
    const sendAt =
      storedClass === mergedClass && before.waitingAt !== null
        ? pgTimestampToDate(before.waitingAt)
        : sendTimeFor(now, quiet, mergedClass);
    return replanAudience(tx, merged, now, sendAt);
  }

  // A title or message change finds no row to rewrite.
  if (!targeting) return undefined;

  // Gate (ii): nothing of the post has gone out (no row sent, none ever parked) and its own
  // send time `H` has not come: the audience branch, rows due at `H` (now, when the merged
  // kind sends at once).
  const quiet = await settingsRepository.notification(tx);
  const storedClass = quietClassOf(stored);
  const mergedClass = quietClassOf(merged);
  if (!before.anySent && !before.anyFailed) {
    const sendTime = announcementSendTime(
      pgTimestampToDate(stored.publishedAt),
      quiet,
      storedClass,
      mergedClass,
    );
    if (sendTime !== null && now.getTime() < sendTime.getTime()) {
      return replanAudience(tx, merged, now, classWaits(quiet, mergedClass) ? sendTime : now);
    }
  }

  // Closed: nothing runs. A family received it (a `sent` row): no `push`, since a delete and a
  // re-post would notify them twice. No family received it: the zero answer, so her save says
  // what is true (`events_off` as any re-plan computes it).
  if (before.anySent) return undefined;
  return { families: 0, held_until: null, events_off: await eventsOff(tx, merged.category) };
}

/**
 * The words-only branch (gate (i) only, no targeting field changed; r3 · L3): new words on the
 * waiting rows, the audience not recomputed. No `push` when no row waits after the `UPDATE`
 * (the tick sent them while it waited on their locks).
 */
async function rewriteWords(
  tx: Tx,
  merged: AnnouncementForPush,
  now: Date,
): Promise<AnnouncementPushSummary | undefined> {
  await scheduledNotificationsRepository.rewriteAnnouncementWords(tx, {
    announcementId: merged.id,
    ...announcementPushWords(merged),
  });
  const after = await scheduledNotificationsRepository.announcementQueueFacts(tx, merged.id);
  if (after.waiting === 0 || after.waitingAt === null) return undefined;
  return {
    families: after.waiting,
    held_until: heldUntil(pgTimestampToDate(after.waitingAt), now),
    events_off: false,
  };
}

/**
 * The audience branch (§4.6 steps 1–4): A′ at the PATCH's clock (none for an Event post while
 * events are off), rows due at `sendAt`; then the count of the rows still waiting, parked rows
 * not counted. No `push` when no row waits after it and a row of the post is `sent` (a family
 * has it; the count is read after statements 2–3, so it sees what the tick committed meanwhile).
 */
async function replanAudience(
  tx: Tx,
  merged: AnnouncementForPush,
  now: Date,
  sendAt: Date,
): Promise<AnnouncementPushSummary | undefined> {
  const off = await eventsOff(tx, merged.category);
  await scheduledNotificationsRepository.replanAnnouncementAudience(tx, {
    ...queueWrite(merged, sendAt),
    audience: off ? null : announcementAudienceAt(merged, now),
  });
  const after = await scheduledNotificationsRepository.announcementQueueFacts(tx, merged.id);
  if (after.waiting === 0 && after.anySent) return undefined;
  return {
    families: after.waiting,
    held_until: off ? null : heldUntil(sendAt, now),
    events_off: off,
  };
}

/**
 * The DELETE's notification (§4.6): every row still pending is cancelled, a parked one too.
 * Rows already sent keep their bell rows. Answers the number cancelled.
 */
export async function cancelAnnouncementPush(tx: Tx, announcementId: string): Promise<number> {
  return scheduledNotificationsRepository.cancelPendingByDedupePrefix(
    tx,
    announcementDedupePrefix(announcementId),
  );
}
