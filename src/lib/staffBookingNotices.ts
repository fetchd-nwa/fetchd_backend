import { inArray } from 'drizzle-orm';
import {
  BOOKING_MODES,
  CREDIT_TIERS,
  LOCATIONS,
  deepLinkToPath,
  type BookingMode,
  type CreditMoveWire,
  type CreditTier,
  type DogCreditPlanWire,
  type LocationKey,
} from '../contracts/wire.js';
import { notificationsRepository } from '../db/repositories/notificationsRepository.js';
import { dogs } from '../db/schema/schema.js';
import type { Tx } from '../db/tx.js';
import type { DayProgramCategory } from './bookingSchedule.js';
import { chicagoTimeOnDate } from './chicagoDate.js';
import { noticeInSavepoint, type NoticeLog } from './noticeInSavepoint.js';
import { namesOf } from './requestBasics.js';

/**
 * The family's feed row when the school books or changes her day sessions (O-STAFF-BOOK,
 * items 85 and 60; designs/o-staff-book.md §2.10, §8 B-11, B-11a, B-11b, B-12). One
 * `booking-confirmed` row per write, deep-linked to its first new session, naming every dog, in
 * its own savepoint (`noticeInSavepoint`): a notice that fails is logged once and never
 * un-books or un-spends anything, and the route answers `family_told: false`. Until P31 it is a
 * feed row, not a push, as every notice the school's own booking acts write.
 *
 * Words: a session's day as `orderRows`' `sessionDay` prints it ("Tue 8 Dec"), a lot's date as
 * its `shownDate` ("10 Dec"), the program "day care" / "day school", and inside a credit line
 * `creditLine`'s "daycare" / "day-school" (with "alumni" before it for the alumni tier, in these
 * lines only: her cancel's lines are untouched).
 */

const CHICAGO = 'America/Chicago';

/** A Chicago calendar day, `YYYY-MM-DD`, at its noon: the instant the formatters below read. */
function noonOf(date: string): Date {
  return chicagoTimeOnDate(date, '12:00');
}

/** "Tue 8 Dec": a session's day, as `orderRows`' `sessionDay` prints it. */
export function dayWords(date: string): string {
  return noonOf(date).toLocaleDateString('en-GB', {
    timeZone: CHICAGO,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  });
}

/** "10 Dec": a lot's date, as `orderRows`' `shownDate` prints it. */
function lotDateWords(date: string): string {
  return noonOf(date).toLocaleDateString('en-GB', {
    timeZone: CHICAGO,
    day: 'numeric',
    month: 'short',
  });
}

const PROGRAM: Record<DayProgramCategory, string> = {
  'day-school': 'day school',
  'day-care': 'day care',
};

function campusWord(location: string): string {
  return `${location.charAt(0).toUpperCase()}${location.slice(1)}`;
}

/** A credit line's pool: "Bentonville daycare", "Bentonville alumni day-school". */
function poolWords(location: string, mode: BookingMode, tier: CreditTier): string {
  const program = mode === 'school' ? 'day-school' : 'daycare';
  return `${campusWord(location)} ${tier === 'alumni' ? 'alumni ' : ''}${program}`;
}

function credits(count: number): string {
  return `${count} ${count === 1 ? 'credit' : 'credits'}`;
}

/** B-3's dates: "Tue 8 Dec"; "Tue 8 Dec and Wed 9 Dec"; "5 days, Tue 8 Dec to Mon 14 Dec". */
function datesWords(sortedDates: readonly string[]): string {
  const first = sortedDates[0];
  const last = sortedDates[sortedDates.length - 1];
  if (first === undefined || last === undefined) throw new Error('a part with no date');
  if (sortedDates.length === 1) return dayWords(first);
  if (sortedDates.length === 2) return `${dayWords(first)} and ${dayWords(last)}`;
  return `${sortedDates.length} days, ${dayWords(first)} to ${dayWords(last)}`;
}

const rank = <T>(list: readonly T[], value: T): number => list.indexOf(value);

// ---- the create (B-11) ------------------------------------------------------------------------

/** One part of the order, as B-11 names it. */
export interface StaffBookedPart {
  category: DayProgramCategory;
  location: LocationKey;
  sortedDates: readonly string[];
  dogNames: readonly string[];
}

/**
 * B-11: per part, "The school booked Brodie and Ollie for day care at Bentonville on Tue 8 Dec.",
 * then one clause per pool of the plan, "2 credits used from your Bentonville daycare credits."
 */
export function staffBookedBody(
  parts: readonly StaffBookedPart[],
  plan: readonly DogCreditPlanWire[],
): string {
  const sentences = parts.map(
    (part) =>
      `The school booked ${namesOf(part.dogNames)} for ${PROGRAM[part.category]} at ${campusWord(part.location)} on ${datesWords(part.sortedDates)}.`,
  );
  const pools = new Map<string, { location: LocationKey; mode: BookingMode; tier: CreditTier; count: number }>();
  for (const line of plan) {
    const key = `${line.location}|${line.mode}|${line.tier}`;
    const seen = pools.get(key);
    pools.set(key, {
      location: line.location,
      mode: line.mode,
      tier: line.tier,
      count: (seen?.count ?? 0) + line.count,
    });
  }
  const ordered = [...pools.values()].sort(
    (a, b) =>
      rank(LOCATIONS, a.location) - rank(LOCATIONS, b.location) ||
      rank(BOOKING_MODES, a.mode) - rank(BOOKING_MODES, b.mode) ||
      rank(CREDIT_TIERS, a.tier) - rank(CREDIT_TIERS, b.tier),
  );
  for (const pool of ordered) {
    sentences.push(
      `${credits(pool.count)} used from your ${poolWords(pool.location, pool.mode, pool.tier)} credits.`,
    );
  }
  return sentences.join(' ');
}

// ---- the change (B-11a, B-11b, B-12) ---------------------------------------------------------

/** What a rebook changed, read from the old session and the new part. */
export interface RebookChange {
  dogNames: readonly string[];
  from: { category: DayProgramCategory; location: LocationKey; date: string };
  to: { category: DayProgramCategory; location: LocationKey; date: string };
  /** Each dog whose after-school tick changed, lead first: whether she now stays. */
  ticks: readonly { dogName: string; stays: boolean }[];
}

const moved = (change: RebookChange): boolean =>
  change.from.date !== change.to.date || change.from.location !== change.to.location;

/** What changed, in the order program, campus, day: "day school at Fayetteville, Wed 9 Dec". */
function newSide(change: RebookChange): string | undefined {
  const program = change.from.category !== change.to.category;
  const campus = change.from.location !== change.to.location;
  const day = change.from.date !== change.to.date;
  const where = campusWord(change.to.location);
  const when = dayWords(change.to.date);
  if (program) {
    const what = PROGRAM[change.to.category];
    if (campus && day) return `${what} at ${where}, ${when}`;
    if (campus) return `${what} at ${where}`;
    if (day) return `${what}, ${when}`;
    return what;
  }
  if (campus && day) return `${where}, ${when}`;
  if (campus) return where;
  if (day) return when;
  return undefined;
}

/** B-11a's title: "Booking moved" when the day or campus changed, else "Booking changed". */
export function staffRebookTitle(change: RebookChange): string {
  return moved(change) ? 'Booking moved' : 'Booking changed';
}

/** B-12: the old row's stored reason, then ": ‹staff reason›" when one was given. */
export function rebookReason(change: RebookChange, reason?: string): string {
  const side = newSide(change);
  const head =
    side === undefined
      ? 'After-school changed'
      : change.from.category !== change.to.category && !moved(change)
        ? `Changed to ${side}`
        : `Moved to ${side}`;
  return reason === undefined ? head : `${head}: ${reason}`;
}

/** B-11b: one line per move, every + first (the wire's order); empty, "didn't change". */
export function creditMoveLines(moves: readonly CreditMoveWire[]): string[] {
  if (moves.length === 0) return ["Your credits didn't change."];
  return moves.map((move) => {
    const pool = poolWords(move.location, move.mode, move.tier);
    const date = lotDateWords(move.expires_on);
    if (move.count > 0 && move.live) {
      return `+${credits(move.count)}, back to your ${pool} credits (expires ${date}).`;
    }
    if (move.count > 0) {
      const its = move.count === 1 ? 'its' : 'their';
      return `${credits(move.count)} came back, but ${its} date, ${date}, has passed. Message us if you'd like it extended.`;
    }
    return `${credits(-move.count)} used from your ${pool} credits that expire ${date}.`;
  });
}

/**
 * B-11a's quoted reason, then a full stop: “Closed for a burst pipe”. A reason that already ends
 * in `.`, `!` or `?` takes no second stop: "Family asked." reads “Family asked.” and no more.
 */
function quotedReason(reason: string): string {
  return /[.!?]$/.test(reason) ? `“${reason}”` : `“${reason}”.`;
}

/**
 * B-11a then B-11b: "The school moved Brodie and Ollie's day care at Bentonville on Tue 8 Dec to
 * Wed 9 Dec.", each tick that changed, the staffer's reason quoted, then the credit lines.
 */
export function staffRebookNoticeBody(
  change: RebookChange,
  moves: readonly CreditMoveWire[],
  reason?: string,
): string {
  const whose = `${namesOf(change.dogNames)}'s ${PROGRAM[change.from.category]} at ${campusWord(change.from.location)} on ${dayWords(change.from.date)}`;
  const side = newSide(change);
  const sentences = [
    side === undefined
      ? `The school changed after-school for ${whose}.`
      : `The school ${moved(change) ? 'moved' : 'changed'} ${whose} to ${side}.`,
    ...change.ticks.map((tick) =>
      tick.stays
        ? `${tick.dogName} now stays for after-school.`
        : `${tick.dogName} no longer stays for after-school.`,
    ),
    ...(reason !== undefined ? [quotedReason(reason)] : []),
    ...creditMoveLines(moves),
  ];
  return sentences.join(' ');
}

// ---- the rows -------------------------------------------------------------------------------

/** Each dog's name, in the order given, read in the savepoint. */
async function dogNamesIn(sp: Tx, dogIds: readonly string[]): Promise<Map<string, string>> {
  if (dogIds.length === 0) return new Map();
  const rows = await sp
    .select({ id: dogs.id, name: dogs.name })
    .from(dogs)
    .where(inArray(dogs.id, [...dogIds]));
  const names = new Map(rows.map((row) => [row.id, row.name] as const));
  for (const id of dogIds) {
    if (!names.has(id)) throw new Error(`dog ${id} has no row to name`);
  }
  return names;
}

/** The create's dedupe key (the alarm's; the feed has no column for it until P31). */
export const staffBookedKey = (orderId: string): string => `staff-booked:${orderId}`;
/** The rebook's dedupe key. */
export const staffRebookedKey = (oldBookingId: string): string => `staff-rebooked:${oldBookingId}`;

/** The create's feed row: "Booked by the school" (B-11). Answers whether it was written. */
export async function noticeStaffBooked(
  tx: Tx,
  args: {
    orderId: string;
    ownerId: string;
    parts: readonly {
      category: DayProgramCategory;
      location: LocationKey;
      sortedDates: readonly string[];
      allDogIds: readonly string[];
    }[];
    plan: readonly DogCreditPlanWire[];
    /** The first new session, by `scheduled_at`: where the row links. */
    firstSessionId: string;
    /** Every dog of the order, in its dog order. */
    dogIds: readonly string[];
    log: NoticeLog;
  },
): Promise<{ queued: boolean }> {
  return noticeInSavepoint(
    tx,
    {
      subject: { orderId: args.orderId },
      dedupeKey: staffBookedKey(args.orderId),
      log: args.log,
    },
    async (sp) => {
      const names = await dogNamesIn(sp, args.dogIds);
      const nameOf = (id: string): string => names.get(id) as string;
      await notificationsRepository.enqueue(sp, {
        ownerId: args.ownerId,
        type: 'booking-confirmed',
        title: 'Booked by the school',
        body: staffBookedBody(
          args.parts.map((part) => ({
            category: part.category,
            location: part.location,
            sortedDates: part.sortedDates,
            dogNames: part.allDogIds.map(nameOf),
          })),
          args.plan,
        ),
        deepLinkPath: deepLinkToPath({ kind: 'booking', id: args.firstSessionId }),
        deepLinkKind: 'booking',
        deepLinkId: args.firstSessionId,
        dogIds: [...args.dogIds],
      });
    },
  );
}

/** The rebook's feed row: "Booking moved" or "Booking changed" (B-11a, B-11b). */
export async function noticeStaffRebooked(
  tx: Tx,
  args: {
    oldBookingId: string;
    ownerId: string;
    newSessionId: string;
    /** The session's dogs, lead first. */
    dogIds: readonly string[];
    from: RebookChange['from'];
    to: RebookChange['to'];
    /** Each dog whose tick changed, lead first. */
    ticks: readonly { dogId: string; stays: boolean }[];
    moves: readonly CreditMoveWire[];
    reason?: string;
    log: NoticeLog;
  },
): Promise<{ queued: boolean }> {
  return noticeInSavepoint(
    tx,
    {
      subject: { bookingId: args.oldBookingId },
      dedupeKey: staffRebookedKey(args.oldBookingId),
      log: args.log,
    },
    async (sp) => {
      const names = await dogNamesIn(sp, args.dogIds);
      const nameOf = (id: string): string => names.get(id) as string;
      const change: RebookChange = {
        dogNames: args.dogIds.map(nameOf),
        from: args.from,
        to: args.to,
        ticks: args.ticks.map((tick) => ({ dogName: nameOf(tick.dogId), stays: tick.stays })),
      };
      await notificationsRepository.enqueue(sp, {
        ownerId: args.ownerId,
        type: 'booking-confirmed',
        title: staffRebookTitle(change),
        body: staffRebookNoticeBody(change, args.moves, args.reason),
        deepLinkPath: deepLinkToPath({ kind: 'booking', id: args.newSessionId }),
        deepLinkKind: 'booking',
        deepLinkId: args.newSessionId,
        dogIds: [...args.dogIds],
      });
    },
  );
}
