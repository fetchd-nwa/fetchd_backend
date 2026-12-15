import { sql, type SQL } from 'drizzle-orm';
import { pendingRequests } from '../db/schema/schema.js';
import type { StaffRequestOverdueWire } from '../contracts/wire.js';
import { ApiError } from './errors.js';
import { noticeDayTime } from './requestNotices.js';
import type { RequestStatus } from './requestWire.js';

/**
 * The request clock (item 103 Slice 2; designs/approval-system-103.md R5.1.5, R5.1a.4). It owns
 * every rule about when an open request runs out and when the staff card turns late. Pure but for
 * {@link standingSql}, the SQL twin of {@link requestStanding}.
 *
 * **Stamped by status.** Only a write by her that leaves the row `submitted` stamps it
 * ({@link stampOnHerWrite}); staff stamp only a suggestion on a move ({@link stampOnMoveSuggestion}).
 * `E` = `msg.request_expiry_hours`, `L` = `notif.lesson_second_reminder_lead_hours`, both read in the
 * writer's transaction (`settingsRepository.requestClockSettings`).
 *
 * **Live** is an open status (`submitted`, `approved-awaiting-payment`) with `reply_by` NULL or ahead.
 * Past `reply_by`, every read and every verb sees the request as the tick will leave it: cancelled,
 * closed by the clock, `lapsed_at` = `reply_by` ({@link requestStanding}), ticked or not.
 */

const HOUR_MS = 3_600_000;

/** The two statuses a request waits in; the clock runs only here. */
export const OPEN_CLOCK_STATUSES = ['submitted', 'approved-awaiting-payment'] as const;

const isOpenStatus = (status: RequestStatus): boolean =>
  (OPEN_CLOCK_STATUSES as readonly string[]).includes(status);

/** What kind of request her write stamps: a lesson, a move of a booked lesson, or a stay (no clock). */
export type ClockKind = 'lesson' | 'move' | 'stay';

/**
 * Rows 1-4: her send, or her edit that names anything (a `PATCH {}` stamps nothing, row 5).
 *   - a lesson: `reply_by` = now + E;
 *   - a move: the earlier of now + E and the old start - L; if that is less than L hours after now,
 *     the old start (R5.1a.4 row 2; at L = 0, the earlier of now + E and the start);
 *   - a Board & Train or a boarding stay: no clock.
 * `waiting_since` is now in every row: the staff card's late mark counts from it.
 */
export function stampOnHerWrite(args: {
  kind: ClockKind;
  now: Date;
  settings: { expiryHours: number; leadHours: number };
  /** The moved lesson's start; required for a move. */
  movedStart?: Date;
}): { replyBy: Date | null; waitingSince: Date } {
  const { kind, now, settings } = args;
  const waitingSince = now;
  if (kind === 'stay') return { replyBy: null, waitingSince };
  const byExpiry = now.getTime() + settings.expiryHours * HOUR_MS;
  if (kind === 'lesson') return { replyBy: new Date(byExpiry), waitingSince };
  if (args.movedStart === undefined) throw new Error('stampOnHerWrite: a move needs its lesson start');
  const start = args.movedStart.getTime();
  const lead = settings.leadHours * HOUR_MS;
  const earlier = Math.min(byExpiry, start - lead);
  const replyBy = earlier - now.getTime() < lead ? start : earlier;
  return { replyBy: new Date(replyBy), waitingSince };
}

/**
 * Row 7: staff suggest a time on a move, or change that suggestion. It closes at the earlier of the
 * moved lesson's start and the suggested start (Fable L6). Row 6 (an ordinary lesson) is NULL.
 */
export function stampOnMoveSuggestion(args: { movedStart: Date; suggestedStart: Date }): Date {
  return new Date(Math.min(args.movedStart.getTime(), args.suggestedStart.getTime()));
}

/** The columns the clock reads. Timestamps as the repository projects them (strings). */
export interface ClockRow {
  status: RequestStatus;
  closedBy: 'school' | 'family' | 'clock' | null;
  replyBy: string | null;
  lapsedAt: string | null;
}

/** `reply_by` has passed. A NULL clock never passes (tested before any comparison). */
function hasPassed(replyBy: string | null, now: Date): boolean {
  return replyBy !== null && Date.parse(replyBy) <= now.getTime();
}

/** An open status, and `reply_by` NULL or ahead of now. */
export function isLive(row: Pick<ClockRow, 'status' | 'replyBy'>, now: Date): boolean {
  return isOpenStatus(row.status) && !hasPassed(row.replyBy, now);
}

/** Where a request stands at `now`: past its `reply_by`, closed by the clock, ticked or not. */
export interface RequestStanding {
  status: RequestStatus;
  closedBy: ClockRow['closedBy'];
  lapsedAt: string | null;
}

export function requestStanding(row: ClockRow, now: Date): RequestStanding {
  if (isOpenStatus(row.status) && hasPassed(row.replyBy, now)) {
    return { status: 'cancelled', closedBy: 'clock', lapsedAt: row.replyBy };
  }
  return { status: row.status, closedBy: row.closedBy, lapsedAt: row.lapsedAt };
}

/** {@link requestStanding}'s status in SQL, for `?status=` and the live reads (the bell). */
export function standingSql(now: Date): SQL<RequestStatus> {
  return sql<RequestStatus>`(CASE WHEN ${pendingRequests.status} IN ('submitted', 'approved-awaiting-payment')
      AND ${pendingRequests.replyBy} IS NOT NULL AND ${pendingRequests.replyBy} <= ${now.toISOString()}::timestamptz
    THEN 'cancelled'::request_status ELSE ${pendingRequests.status} END)`;
}

/**
 * Every verb's first refusal (R5.1.1, Fable N4): a request whose standing is closed by the clock,
 * ticked or not, is 409 "This request ran out at Wed Dec 23, 9:40 PM and is closed.", the date its
 * `reply_by`. A verb that refuses writes nothing; the tick records the lapse.
 */
export function assertNotRanOut(row: ClockRow, now: Date): RequestStanding {
  const standing = requestStanding(row, now);
  if (standing.closedBy === 'clock') {
    const at = row.replyBy ?? standing.lapsedAt;
    throw new ApiError(
      'conflict',
      at === null
        ? 'This request ran out and is closed.'
        : `This request ran out at ${noticeDayTime(new Date(at))} and is closed.`,
    );
  }
  return standing;
}

/**
 * The staff card's late mark (R5.1.5, R5.1a.4), read at each staff read with R =
 * `msg.request_staff_reminder_hours` as set at that read. Only while the request is `submitted`,
 * live, and has `waiting_since`:
 *   - `closing` when `reply_by` is set and comes no later than `waiting_since` + R: it would close
 *     before it turned late, so it is late from her send or edit;
 *   - else `waited` (R hours) once now reaches `waiting_since` + R;
 *   - else none.
 */
export function overdueOf(
  row: Pick<ClockRow, 'status' | 'replyBy'> & { waitingSince: string | null },
  now: Date,
  reminderHours: number,
): StaffRequestOverdueWire | undefined {
  if (row.status !== 'submitted' || !isLive(row, now) || row.waitingSince === null) return undefined;
  const lateAt = Date.parse(row.waitingSince) + reminderHours * HOUR_MS;
  if (row.replyBy !== null && Date.parse(row.replyBy) <= lateAt) return { kind: 'closing' };
  if (now.getTime() >= lateAt) return { kind: 'waited', hours: reminderHours };
  return undefined;
}
