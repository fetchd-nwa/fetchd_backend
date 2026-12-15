import type { CreditPackageStartWindowWire } from '../contracts/wire.js';
import { addCalendarDays } from './chicagoDate.js';

/**
 * The catalog edit's planner (item 81; designs/o-offerings-crud.md §2.6 (b) and (c); the start
 * day, her #114, designs/o-price-start-date.md §1.1–§1.2), pure: given the row selling today
 * (L), the row scheduled after it (S, if any), the body and today (America/Chicago), the
 * ordered writes the PATCH runs under the campus lock, or a start day refused.
 *
 * - **At once** (`label`, `is_popular`, `expiry_months`), fields equal to L's dropped: a row
 *   opened today is corrected in place; any other L is closed at today and its successor L′
 *   opens today to L's old end (so it stops where L stopped, before any S); S takes the same
 *   fields in place, unless the terms below delete it.
 * - **The terms** (`price_cents`, `credits`), on a day staff pick: `base` is S's terms if S
 *   exists, else L's; `new` is the body over `base`; `start` is `starts_on` if sent, else S's
 *   day when `new` is S's terms, else today + 30 calendar days.
 *   T0 no terms field and no `starts_on`; T1 `new` = selling, no S; T2 `new` = selling with S
 *   (cancel); T3 `new` = S's terms on S's day; T4 `new` ≠ selling, no S; T5 `new` ≠ selling,
 *   not T3 (other terms, or S's terms moved to another day).
 * - **The bounds**, after the case (T0–T3 are never refused): new terms start on
 *   `startWindow`'s `earliest` (today + 30) or later; S's own terms on `upcoming_earliest`
 *   (the earlier of S's day and `earliest`) or later. Before it, `{ refused: { earliest } }`
 *   and no writes. There is no latest day (her Q2). The planner computes its window itself,
 *   and `assertNotice` re-checks every `schedule` write from `TERMS_NOTICE_DAYS` (a breach
 *   throws: the route answers 500 and writes nothing).
 *
 * Every list closes before it opens and deletes before it inserts, so at most one row of a
 * key is open-ended and no two share a first day after any single write (the one-open-row
 * index and `UNIQUE (key, effective_from)`; `test/catalogEdit.test.ts` replays each list).
 */

/** One row of a key, as the planner reads it. */
export interface CatalogRow {
  id: string;
  price_cents: number;
  credits: number;
  label: string;
  is_popular: boolean;
  expiry_months: number;
  effective_from: string;
  effective_to: string | null;
}

/** The PATCH body's editable fields (the version is the route's). */
export interface CatalogEditBody {
  label?: string;
  is_popular?: boolean;
  expiry_months?: number;
  price_cents?: number;
  credits?: number;
  /** Chicago `YYYY-MM-DD`, a real day with a four-digit year (the route's schema): the day the terms start. */
  starts_on?: string;
}

/** The at-once fields that differ from the selling row. */
export interface AtOnceFields {
  label?: string;
  is_popular?: boolean;
  expiry_months?: number;
}

export type CatalogWrite =
  /** UPDATE the selling row in place (it was opened today). */
  | { op: 'correct-selling'; fields: AtOnceFields }
  /** UPDATE the selling row's `effective_to` (`null` re-opens it). */
  | { op: 'end-selling'; at: string | null }
  /** INSERT the selling row's successor: its columns, these fields, `[from, to)`. It is the selling row from here on. */
  | { op: 'open-selling'; fields: AtOnceFields; from: string; to: string | null }
  /** UPDATE the scheduled row in place with the at-once fields. */
  | { op: 'correct-scheduled'; fields: AtOnceFields }
  /** DELETE the scheduled row (no purchase can point at it; the FK refuses if one does). */
  | { op: 'delete-scheduled' }
  /** INSERT a scheduled row: the selling row's columns, these terms, from `from`, open-ended. */
  | { op: 'schedule'; price_cents: number; credits: number; from: string };

export type TermsCase = 'T0' | 'T1' | 'T2' | 'T3' | 'T4' | 'T5';

export interface CatalogEditPlan {
  termsCase: TermsCase;
  atOnce: AtOnceFields;
  writes: CatalogWrite[];
}

/** `starts_on` is before this change's first allowed day (`earliest`): nothing is written. */
export interface CatalogEditRefusal {
  refused: { earliest: string };
}

/** The fewest days from a terms change to the day it sells (Shanthi: "Price changes announced 30 days ahead"). */
export const TERMS_NOTICE_DAYS = 30;

/**
 * When new terms of a pack may start (her #114), as of `today` (Chicago): `earliest` is today
 * + 30; with a scheduled row, `upcoming_earliest` is the earlier of its day and `earliest`.
 * There is no latest day (her Q2). Every staff answer carries it (`toStaffWire`), and the
 * planner bounds the start day by it.
 */
export function startWindow(
  today: string,
  scheduled?: Pick<CatalogRow, 'effective_from'>,
): CreditPackageStartWindowWire {
  const earliest = addCalendarDays(today, TERMS_NOTICE_DAYS);
  if (scheduled === undefined) return { earliest };
  return {
    earliest,
    upcoming_earliest: scheduled.effective_from < earliest ? scheduled.effective_from : earliest,
  };
}

/**
 * The notice, asserted (her #114, §1.1): every `schedule` write starts today + 30 or later, or,
 * for the scheduled row's own terms, on the earlier of its day and today + 30 or later. It reads
 * `TERMS_NOTICE_DAYS`, never `startWindow`, so a wrong window refuses rather than sells. Throws
 * on a breach.
 */
export function assertNotice(args: {
  selling: CatalogRow;
  scheduled?: CatalogRow;
  today: string;
  writes: readonly CatalogWrite[];
}): void {
  const { scheduled, today, writes } = args;
  const notice = addCalendarDays(today, TERMS_NOTICE_DAYS);
  for (const write of writes) {
    if (write.op !== 'schedule') continue;
    const own =
      scheduled !== undefined &&
      write.price_cents === scheduled.price_cents &&
      write.credits === scheduled.credits;
    const floor = own && scheduled.effective_from < notice ? scheduled.effective_from : notice;
    if (write.from < floor) {
      throw new Error(
        `assertNotice: terms ${write.price_cents}/${write.credits} scheduled from ${write.from}, before ${floor} (today ${today})`,
      );
    }
  }
}

export function planCatalogEdit(args: {
  selling: CatalogRow;
  scheduled?: CatalogRow;
  body: CatalogEditBody;
  today: string;
}): CatalogEditPlan | CatalogEditRefusal {
  const { selling, scheduled, body, today } = args;

  const atOnce: AtOnceFields = {};
  if (body.label !== undefined && body.label !== selling.label) atOnce.label = body.label;
  if (body.is_popular !== undefined && body.is_popular !== selling.is_popular) {
    atOnce.is_popular = body.is_popular;
  }
  if (body.expiry_months !== undefined && body.expiry_months !== selling.expiry_months) {
    atOnce.expiry_months = body.expiry_months;
  }

  const next = newTerms(selling, scheduled, body);
  const scheduledTerms = scheduled !== undefined && sameTerms(scheduled, next);
  // Omitted: the scheduled day for the scheduled terms, else today + 30 as its own literal (pre.7's rule).
  const start =
    body.starts_on ??
    (scheduled !== undefined && scheduledTerms
      ? scheduled.effective_from
      : addCalendarDays(today, TERMS_NOTICE_DAYS));
  const termsCase = caseOf(selling, scheduled, body, start);

  // The case first, the bounds after: only T4 and T5 start terms on a day.
  if (termsCase === 'T4' || termsCase === 'T5') {
    const window = startWindow(today, scheduled);
    const floor = scheduledTerms ? (window.upcoming_earliest ?? window.earliest) : window.earliest;
    if (start < floor) return { refused: { earliest: floor } };
  }

  const writes: CatalogWrite[] = [];

  if (Object.keys(atOnce).length > 0) {
    if (selling.effective_from === today) {
      writes.push({ op: 'correct-selling', fields: atOnce });
    } else {
      writes.push({ op: 'end-selling', at: today });
      writes.push({ op: 'open-selling', fields: atOnce, from: today, to: selling.effective_to });
    }
    // A scheduled row the terms delete is not corrected first: its replacement copies the
    // selling row, which carries the fields by then.
    if (scheduled !== undefined && termsCase !== 'T2' && termsCase !== 'T5') {
      writes.push({ op: 'correct-scheduled', fields: atOnce });
    }
  }

  switch (termsCase) {
    case 'T0':
    case 'T1':
    case 'T3':
      break;
    case 'T2':
      writes.push({ op: 'delete-scheduled' });
      writes.push({ op: 'end-selling', at: null });
      break;
    case 'T4':
      writes.push({ op: 'end-selling', at: start });
      writes.push({ op: 'schedule', ...next, from: start });
      break;
    case 'T5':
      // A list that leaves an S ends with L's `effective_to` = its `effective_from`.
      writes.push({ op: 'delete-scheduled' });
      writes.push({ op: 'schedule', ...next, from: start });
      writes.push({ op: 'end-selling', at: start });
      break;
  }

  assertNotice({ selling, ...(scheduled !== undefined ? { scheduled } : {}), today, writes });
  return { termsCase, atOnce, writes };
}

/** The terms the body asks for: each field it leaves out keeps S's value if S exists, else L's. */
function newTerms(
  selling: CatalogRow,
  scheduled: CatalogRow | undefined,
  body: CatalogEditBody,
): { price_cents: number; credits: number } {
  const base = scheduled ?? selling;
  return {
    price_cents: body.price_cents ?? base.price_cents,
    credits: body.credits ?? base.credits,
  };
}

function sameTerms(row: CatalogRow, terms: { price_cents: number; credits: number }): boolean {
  return row.price_cents === terms.price_cents && row.credits === terms.credits;
}

function caseOf(
  selling: CatalogRow,
  scheduled: CatalogRow | undefined,
  body: CatalogEditBody,
  start: string,
): TermsCase {
  if (
    body.price_cents === undefined &&
    body.credits === undefined &&
    body.starts_on === undefined
  ) {
    return 'T0';
  }
  const next = newTerms(selling, scheduled, body);
  if (sameTerms(selling, next)) return scheduled === undefined ? 'T1' : 'T2';
  if (scheduled === undefined) return 'T4';
  return sameTerms(scheduled, next) && start === scheduled.effective_from ? 'T3' : 'T5';
}
