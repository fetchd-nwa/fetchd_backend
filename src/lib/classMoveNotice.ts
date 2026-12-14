import { deepLinkToPath } from '../contracts/wire.js';
import type { ClassWeekRow } from '../db/repositories/classMeetingsRepository.js';
import { classMeetingsRepository } from '../db/repositories/classMeetingsRepository.js';
import { cohortsRepository } from '../db/repositories/cohortsRepository.js';
import { scheduledNotificationsRepository } from '../db/repositories/scheduledNotificationsRepository.js';
import type { Tx } from '../db/tx.js';
import { LOCATION_DISPLAY, type LocationKey } from './locations.js';
import { pgTimestampToDate } from './pgTimestamp.js';

/**
 * The place push (item 110 Slice 2; designs/group-class-weeks-110.md R3.6, rule S): when staff give
 * a class week a new place before it meets, each family with a dog coming that week is told, once,
 * if what they believe is not the new place.
 *
 * **The key** is `class-meeting-moved:<meeting>:<owner>:<new revision>:<what they believe>`, the
 * last part the place text they were last shown, or empty for the campus. It may hold `:`, so the
 * parser takes everything after the fourth.
 */

export const CLASS_MOVE_TRIGGER = 'class-meeting-moved';

/** Every place notice of one week starts with this: `class-meeting-moved:<meeting>:`. */
export function classMoveKeyPrefix(meetingId: string): string {
  return `${CLASS_MOVE_TRIGGER}:${meetingId}:`;
}

export function classMoveKey(
  meetingId: string,
  ownerId: string,
  revision: number,
  believes: string | null,
): string {
  return `${classMoveKeyPrefix(meetingId)}${ownerId}:${revision}:${believes ?? ''}`;
}

/** A place notice's key read back; `undefined` for any other key. `believes` is `null` for the campus. */
export function parseClassMoveKey(
  key: string,
): { meetingId: string; ownerId: string; revision: number; believes: string | null } | undefined {
  const parts = key.split(':');
  if (parts.length < 5 || parts[0] !== CLASS_MOVE_TRIGGER) return undefined;
  const [, meetingId, ownerId, revisionText] = parts as [string, string, string, string];
  const revision = Number(revisionText);
  if (!Number.isInteger(revision)) return undefined;
  const believes = parts.slice(4).join(':');
  return { meetingId, ownerId, revision, believes: believes === '' ? null : believes };
}

/** A place as the family reads it: staff's words, or "the Fayetteville campus". */
export function placePhrase(placeLabel: string | null, location: LocationKey): string {
  if (placeLabel !== null) return placeLabel;
  const town = LOCATION_DISPLAY[location].split(',')[0];
  return `the ${town} campus`;
}

// Built from parts, as `requestNotices.ts` is: newer ICU puts a narrow space before "AM".
const PARTS = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Chicago',
  weekday: 'short',
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  hour12: true,
});

/** "Sat, Dec 19 at 10:00 AM", in America/Chicago. */
export function classMoveWhen(at: Date): string {
  const p = Object.fromEntries(PARTS.formatToParts(at).map((part) => [part.type, part.value]));
  return `${p.weekday}, ${p.month} ${p.day} at ${p.hour}:${p.minute} ${p.dayPeriod}`;
}

/** R3.6's words: "Manners 1 has a new place" / "Sat, Dec 19 at 10:00 AM is now at X, not Y." */
export function classMoveWords(args: {
  className: string;
  startsAt: Date;
  location: LocationKey;
  to: string | null;
  from: string | null;
}): { title: string; body: string } {
  return {
    title: `${args.className} has a new place`,
    body: `${classMoveWhen(args.startsAt)} is now at ${placePhrase(args.to, args.location)}, not ${placePhrase(args.from, args.location)}.`,
  };
}

/**
 * After a week's save, in its transaction and under its lock (`classMeetingsRepository.lockLive`).
 * A save that leaves the place as it was does nothing. Otherwise:
 *
 * 1. Take back what has not gone: cancel every pending notice of this week, keeping per family the
 *    place their cancelled one said they knew. A notice the tick has claimed is waited on and, once
 *    it is sent, left alone: they were told. Two cancelled for one family (no save leaves that)
 *    take the lowest revision, compared as numbers: the oldest thing they were never told.
 * 2. If the class has started (`now >= starts_at`), queue nothing.
 * 3. Rule S, per family in `findAudience`: they believe their cancelled notice's place if they
 *    had one, else the week's place before this save. One notice when that is not the new place,
 *    due now, opening the booking of their first dog by name among the dogs coming that week.
 */
export async function queueClassMoveNotices(
  tx: Tx,
  args: { before: ClassWeekRow; saved: ClassWeekRow; now: Date },
): Promise<void> {
  const { before, saved, now } = args;
  if (before.placeLabel === saved.placeLabel) return;

  const believedBy = new Map<string, { revision: number; believes: string | null }>();
  for (const row of await scheduledNotificationsRepository.cancelPendingByDedupePrefixReturning(
    tx,
    classMoveKeyPrefix(saved.id),
  )) {
    const parsed = parseClassMoveKey(row.dedupeKey);
    if (parsed === undefined) continue;
    const held = believedBy.get(row.ownerId);
    if (held === undefined || parsed.revision < held.revision) {
      believedBy.set(row.ownerId, { revision: parsed.revision, believes: parsed.believes });
    }
  }

  const startsAt = pgTimestampToDate(saved.startsAt);
  if (now.getTime() >= startsAt.getTime()) return;

  const firstDogOf = new Map<string, { bookingId: string; dogId: string }>();
  for (const seat of await classMeetingsRepository.findAudience(tx, saved)) {
    if (!firstDogOf.has(seat.ownerId)) {
      firstDogOf.set(seat.ownerId, { bookingId: seat.bookingId, dogId: seat.dogId });
    }
  }
  if (firstDogOf.size === 0) return;

  const className =
    (await cohortsRepository.resolveClassNamesByIds([saved.cohortId], tx)).get(saved.cohortId) ??
    'Your class';
  for (const [ownerId, seat] of firstDogOf) {
    const believes = believedBy.has(ownerId)
      ? (believedBy.get(ownerId)?.believes ?? null)
      : before.placeLabel;
    if (believes === saved.placeLabel) continue;
    const words = classMoveWords({
      className,
      startsAt,
      location: saved.location,
      to: saved.placeLabel,
      from: believes,
    });
    await scheduledNotificationsRepository.enqueueIdempotent(tx, {
      ownerId,
      type: 'class-meeting-moved',
      trigger: CLASS_MOVE_TRIGGER,
      dedupeKey: classMoveKey(saved.id, ownerId, saved.revision, believes),
      scheduledFor: now,
      title: words.title,
      body: words.body,
      deepLinkPath: deepLinkToPath({ kind: 'booking', id: seat.bookingId }),
      deepLinkKind: 'booking',
      deepLinkId: seat.bookingId,
      bookingId: seat.bookingId,
      dogId: seat.dogId,
    });
  }
}
