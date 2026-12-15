import { deepLinkToPath, type NotificationDeepLinkKind } from '../contracts/wire.js';
import type { ServiceCategory } from './bookingBucket.js';
import { dollars, isRequestService, namesOf } from './requestBasics.js';

/**
 * Every answer the school gives on a request, word for word (her #55, #98 and #103;
 * designs/approval-system-103.md R4.3 rows 1–9, with r6 M1's two place rows). Pure: each road
 * takes its title, body and link from here and `enqueueApprovalNotice` queues them.
 *
 * Dates read as she wrote them ("Wed Dec 2, 3:00 PM"), in America/Chicago. Every dog on the
 * request is named, lead first. A reason is printed last, as staff typed it; with none, the colon
 * goes too. "We" makes the promise, never a named person (PL-09).
 */
export interface RequestNotice {
  /** `'request-expired'` has no producer until Slice 2. */
  type: 'request-approved' | 'booking-confirmed' | 'request-declined' | 'request-expired';
  title: string;
  body: string;
  /** Where a tap goes: all three, or none (a request with no page of its own). */
  deepLinkPath?: string;
  deepLinkKind?: NotificationDeepLinkKind;
  deepLinkId?: string;
}

/** What a request asked for. Total, so no row is one that cannot be declined (r6 L8). */
const SERVICE_NAME: Record<ServiceCategory, string> = {
  'private-lesson': 'private lesson',
  'board-and-train': 'Board & Train',
  boarding: 'boarding stay',
  'day-school': 'day school',
  'day-care': 'day care',
  'group-class': 'class',
  evaluation: 'evaluation',
};

// Built from parts: newer ICU puts a narrow space before "PM" in a formatted string.
const PARTS = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Chicago',
  weekday: 'short',
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  hour12: true,
});

function partsOf(at: Date): Record<string, string> {
  return Object.fromEntries(PARTS.formatToParts(at).map((p) => [p.type, p.value]));
}

/** "Wed Dec 2". */
export function noticeDay(at: Date): string {
  const p = partsOf(at);
  return `${p.weekday} ${p.month} ${p.day}`;
}

/** "Wed Dec 2, 3:00 PM". */
export function noticeDayTime(at: Date): string {
  const p = partsOf(at);
  return `${noticeDay(at)}, ${p.hour}:${p.minute} ${p.dayPeriod}`;
}

/**
 * A tap opens the booking, or her request by its service. `deepLinkToPath` has an arm for a lesson
 * and a Board & Train only and throws for the rest, which would make their decline a 500 (F1).
 */
function bookingLink(id: string) {
  return { deepLinkPath: deepLinkToPath({ kind: 'booking', id }), deepLinkKind: 'booking', deepLinkId: id } as const;
}
function requestLink(id: string, category: ServiceCategory) {
  if (!isRequestService(category)) return {};
  return {
    deepLinkPath: deepLinkToPath({ kind: 'request', id, params: { category } }),
    deepLinkKind: 'request',
    deepLinkId: id,
  } as const;
}

const because = (reason: string | null): string => (reason === null ? '' : `: ${reason}`);
const stayDays = (stay: { dropoffAt: Date; pickupAt: Date }): string =>
  `${noticeDay(stay.dropoffAt)} – ${noticeDay(stay.pickupAt)}`;
const atPlace = (place: string | null): string => (place === null ? '' : ` at ${place}`);

/** A booked lesson's date, trainer and price: "Sat Dec 12, 10:00 AM with Rachel · $150, paid after." */
const lessonWords = (a: { at: Date; trainer: string; priceCents: number }): string =>
  `${noticeDayTime(a.at)} with ${a.trainer} · ${dollars(a.priceCents)}, paid after.`;

/** Row 1: staff accept one of her lesson times. */
export function lessonBookedNotice(a: {
  bookingId: string;
  at: Date;
  trainer: string;
  priceCents: number;
}): RequestNotice {
  return {
    type: 'booking-confirmed',
    title: "You're booked!",
    body: lessonWords(a),
    ...bookingLink(a.bookingId),
  };
}

/**
 * Staff book a private lesson for her, with no request of hers (item 85 part 2;
 * designs/o-staff-book-2.md §13 AM3): row 1's title, and a body that names the dogs first,
 * since she asked for nothing: "Private lesson for Brodie, Sat Dec 12, 10:00 AM with Rachel ·
 * $150, paid after."
 */
export function staffLessonBookedNotice(a: {
  bookingId: string;
  dogNames: readonly string[];
  at: Date;
  trainer: string;
  priceCents: number;
}): RequestNotice {
  return {
    type: 'booking-confirmed',
    title: "You're booked!",
    body: `Private lesson for ${namesOf(a.dogNames)}, ${lessonWords(a)}`,
    ...bookingLink(a.bookingId),
  };
}

/** Row 2: staff accept a boarding stay. */
export function boardingBookedNotice(a: { bookingId: string; startsAt: Date }): RequestNotice {
  const p = partsOf(a.startsAt);
  return {
    type: 'booking-confirmed',
    title: "You're booked!",
    body: `Your boarding stay starting ${p.month} ${p.day} is confirmed.`,
    ...bookingLink(a.bookingId),
  };
}

/** Row 3: staff approve a Board & Train on one of her starts. */
export function boardTrainApprovedNotice(a: {
  requestId: string;
  trainer: string;
  dogNames: readonly string[];
  dropoffAt: Date;
  pickupAt: Date;
}): RequestNotice {
  return {
    type: 'request-approved',
    title: 'Board & Train approved',
    body: `${a.trainer} can take ${namesOf(a.dogNames)} ${stayDays(a)}. Would you like to book?`,
    ...requestLink(a.requestId, 'board-and-train'),
  };
}

/**
 * Staff enter a Board & Train for her, on dates the school chose (item 85 part 2;
 * designs/o-staff-book-2.md §8 N-2, §13 AM1): she answers it as she answers a suggestion.
 */
export function boardTrainOfferedNotice(a: {
  requestId: string;
  trainer: string;
  dogNames: readonly string[];
  dropoffAt: Date;
  pickupAt: Date;
  priceCents: number;
}): RequestNotice {
  return {
    type: 'request-approved',
    title: 'Board & Train to confirm',
    body:
      `The school set up ${namesOf(a.dogNames)}'s Board & Train with ${a.trainer}, ` +
      `${stayDays(a)}: ${dollars(a.priceCents)}, paid after. Tap to answer.`,
    ...requestLink(a.requestId, 'board-and-train'),
  };
}

/** Row 4: staff suggest a lesson time, a place, or both. Only what changed is called new. */
export function lessonSuggestedNotice(a: {
  requestId: string;
  trainer: string;
  dogNames: readonly string[];
  at: Date;
  /** `at` is one of the times she sent. */
  herTime: boolean;
  /** The suggested place's first line, or none: hers stands. */
  place: string | null;
}): RequestNotice {
  const title =
    a.place === null
      ? 'New time suggested'
      : a.herTime
        ? 'New place suggested'
        : 'New time and place suggested';
  return {
    type: 'request-approved',
    title,
    body:
      `${a.trainer} can do ${noticeDayTime(a.at)} for ${namesOf(a.dogNames)}` +
      `${atPlace(a.place)}. Tap to answer.`,
    ...requestLink(a.requestId, 'private-lesson'),
  };
}

/** Row 5: staff suggest Board & Train dates. */
export function boardTrainSuggestedNotice(a: {
  requestId: string;
  trainer: string;
  dogNames: readonly string[];
  dropoffAt: Date;
  pickupAt: Date;
}): RequestNotice {
  return {
    type: 'request-approved',
    title: 'New dates suggested',
    body: `${a.trainer} can take ${namesOf(a.dogNames)} ${stayDays(a)}. Tap to answer.`,
    ...requestLink(a.requestId, 'board-and-train'),
  };
}

/** Rows 6 and 9: staff decline a request. */
export function requestDeclinedNotice(a: {
  requestId: string;
  category: ServiceCategory;
  dogNames: readonly string[];
  reason: string | null;
}): RequestNotice {
  return {
    type: 'request-declined',
    title: "We can't take this one",
    body: `${namesOf(a.dogNames)}'s ${SERVICE_NAME[a.category]}${because(a.reason)}`,
    ...requestLink(a.requestId, a.category),
  };
}

/** Row 7: staff take back a suggested lesson time. */
export function lessonTakenBackNotice(a: {
  requestId: string;
  dogNames: readonly string[];
  at: Date;
  place: string | null;
  reason: string | null;
}): RequestNotice {
  return {
    type: 'request-declined',
    title: "That time isn't open anymore",
    body: `${namesOf(a.dogNames)}, ${noticeDayTime(a.at)}${atPlace(a.place)}${because(a.reason)}`,
    ...requestLink(a.requestId, 'private-lesson'),
  };
}

/** Row 8: staff take back Board & Train dates. */
export function boardTrainTakenBackNotice(a: {
  requestId: string;
  dogNames: readonly string[];
  dropoffAt: Date;
  pickupAt: Date;
  reason: string | null;
}): RequestNotice {
  return {
    type: 'request-declined',
    title: "Those dates aren't open anymore",
    body: `${namesOf(a.dogNames)}, ${stayDays(a)}${because(a.reason)}`,
    ...requestLink(a.requestId, 'board-and-train'),
  };
}

// ---- item 103 Slice 2: the clock's and the move's rows (designs/approval-system-103.md 5.7,
// R5.1a.5). Dates are `noticeDayTime`, dogs lead first.

/** Row 10: nobody at the school answered her lesson request by its `reply_by`. */
export function lessonRequestExpiredNotice(a: {
  requestId: string;
  dogNames: readonly string[];
}): RequestNotice {
  return {
    type: 'request-expired',
    title: 'No reply in time',
    body: `We didn't answer ${namesOf(a.dogNames)}'s lesson request in time. Tap to choose new times.`,
    ...requestLink(a.requestId, 'private-lesson'),
  };
}

/**
 * Rows 14 and 15: a move ran out, its lesson still booked. Row 14 when nobody at the school
 * answered it; row 15 when the school suggested a time she did not confirm in time.
 */
export function moveExpiredNotice(a: {
  requestId: string;
  dogNames: readonly string[];
  /** The lesson's start, which stands. */
  from: Date;
  /** A suggestion was waiting for her (row 15). */
  suggested: boolean;
}): RequestNotice {
  const notMoved = `${namesOf(a.dogNames)}'s lesson was not moved from ${noticeDayTime(a.from)}.`;
  return {
    type: 'request-expired',
    title: "Your lesson wasn't moved",
    body: a.suggested
      ? `${notMoved} The new time wasn't confirmed in time.`
      : `We didn't answer in time, so ${notMoved}`,
    ...requestLink(a.requestId, 'private-lesson'),
  };
}

/** Row 11: staff accept a move. It opens the new lesson. */
export function lessonMovedNotice(a: { bookingId: string; trainer: string; at: Date }): RequestNotice {
  return {
    type: 'booking-confirmed',
    title: 'Moved',
    body: `Your lesson with ${a.trainer} is now ${noticeDayTime(a.at)}.`,
    ...bookingLink(a.bookingId),
  };
}

/** Row 12: staff suggest a time on a move, or change that suggestion. */
export function moveSuggestedNotice(a: {
  requestId: string;
  trainer: string;
  dogNames: readonly string[];
  from: Date;
  at: Date;
}): RequestNotice {
  return {
    type: 'request-approved',
    title: 'New time suggested',
    body:
      `${a.trainer} can move ${namesOf(a.dogNames)}'s lesson from ${noticeDayTime(a.from)} ` +
      `to ${noticeDayTime(a.at)}. Tap to answer.`,
    ...requestLink(a.requestId, 'private-lesson'),
  };
}

/**
 * Row 13: staff decline a move, or take back its suggestion, its lesson still booked. With no
 * reason it ends at the time, with a period.
 */
export function moveDeclinedNotice(a: {
  requestId: string;
  dogNames: readonly string[];
  from: Date;
  reason: string | null;
}): RequestNotice {
  const notMoved = `${namesOf(a.dogNames)}'s lesson was not moved from ${noticeDayTime(a.from)}`;
  return {
    type: 'request-declined',
    title: "We can't move this lesson",
    body: a.reason === null ? `${notMoved}.` : `${notMoved}: ${a.reason}`,
    ...requestLink(a.requestId, 'private-lesson'),
  };
}
