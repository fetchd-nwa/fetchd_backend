import { addCalendarDays } from './chicagoDate.js';

/**
 * The catalog edit's planner (item 81; designs/o-offerings-crud.md §2.6 (b) and (c)), pure:
 * given the row selling today (L), the row scheduled after it (S, if any), the body and
 * today (America/Chicago), the ordered writes the PATCH runs under the campus lock.
 *
 * - **At once** (`label`, `is_popular`, `expiry_months`), fields equal to L's dropped: a row
 *   opened today is corrected in place; any other L is closed at today and its successor L′
 *   opens today to L's old end (so it stops where L stopped, before any S); S takes the same
 *   fields in place, unless the terms below delete it.
 * - **The terms** (`price_cents`, `credits`), 30 days later: `base` is S's terms if S exists,
 *   else L's; `new` is the body over `base`; `D` = today + 30 calendar days.
 *   T0 no terms field; T1 `new` = selling, no S; T2 `new` = selling with S (cancel);
 *   T3 `new` = S's terms; T4 `new` ≠ selling, no S; T5 `new` ≠ selling and ≠ S.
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

/** Days from a terms change to the day it sells (her default 1: "announced 30 days ahead"). */
export const TERMS_NOTICE_DAYS = 30;

export function planCatalogEdit(args: {
  selling: CatalogRow;
  scheduled?: CatalogRow;
  body: CatalogEditBody;
  today: string;
}): CatalogEditPlan {
  const { selling, scheduled, body, today } = args;

  const atOnce: AtOnceFields = {};
  if (body.label !== undefined && body.label !== selling.label) atOnce.label = body.label;
  if (body.is_popular !== undefined && body.is_popular !== selling.is_popular) {
    atOnce.is_popular = body.is_popular;
  }
  if (body.expiry_months !== undefined && body.expiry_months !== selling.expiry_months) {
    atOnce.expiry_months = body.expiry_months;
  }

  const termsCase = caseOf(selling, scheduled, body);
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

  const d = addCalendarDays(today, TERMS_NOTICE_DAYS);
  const next = newTerms(selling, scheduled, body);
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
      writes.push({ op: 'end-selling', at: d });
      writes.push({ op: 'schedule', ...next, from: d });
      break;
    case 'T5':
      writes.push({ op: 'delete-scheduled' });
      writes.push({ op: 'schedule', ...next, from: d });
      writes.push({ op: 'end-selling', at: d });
      break;
  }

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

function caseOf(
  selling: CatalogRow,
  scheduled: CatalogRow | undefined,
  body: CatalogEditBody,
): TermsCase {
  if (body.price_cents === undefined && body.credits === undefined) return 'T0';
  const next = newTerms(selling, scheduled, body);
  const same = (row: CatalogRow): boolean =>
    row.price_cents === next.price_cents && row.credits === next.credits;
  if (same(selling)) return scheduled === undefined ? 'T1' : 'T2';
  if (scheduled === undefined) return 'T4';
  return same(scheduled) ? 'T3' : 'T5';
}
