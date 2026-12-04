import { z } from 'zod';
import { LESSON_ADDRESS_MAX_CHARS, type LessonAddressWire } from '../contracts/wire.js';
import { bucketChicagoToday, bucketToChicagoDate } from './chicagoDate.js';
import { ApiError } from './errors.js';
import { pgTimestampToDate } from './pgTimestamp.js';
import { isNonBlank } from './signupFields.js';

/**
 * Where a private lesson happens (her #45; wire 9.3.0-pre.2; designs/private-lesson-where.md;
 * build DECISIONS 790, 1057): plain address fields, her home address as she confirmed it or a
 * public spot as she typed it. No map. Pure: nothing here reads or writes a row, so the POST,
 * the PATCH and every emitter agree by calling the same functions.
 *
 *   - `lessonAddressBodySchema`: the request body's shape. Each part is capped at
 *     `LESSON_ADDRESS_MAX_CHARS` on the string AS SENT, before any trim, so 200 characters and
 *     a trailing space is the strict parse's 400 (the wire's rule).
 *   - `normalizeLessonAddress`: the parts trimmed, NULs dropped; 422 unless line 1, city, state
 *     and ZIP each hold a visible character (`isNonBlank`, the profile's own "filled" test); a
 *     `line2` with none is stored as none.
 *   - `requestAddressForReader`, `bookingAddressForReader`: THE staff read rule (§7 default 12),
 *     one function per table so neither can be handed the other's row (Fable r2 L4). Her own
 *     reads always carry her address. A staff read carries a request's only while it is
 *     `'submitted'` or while a suggestion waits for her (9.3.0-pre.3), the place staff suggested
 *     only while it waits (`suggestedAddressForReader`), and a booking's only while it is not
 *     `'cancelled'` and the Chicago day its `scheduled_at` starts on is today or later. Nothing
 *     is erased: the rows keep it.
 */

const addressPart = z.string().max(LESSON_ADDRESS_MAX_CHARS);

export const lessonAddressBodySchema = z
  .object({
    line1: addressPart,
    line2: addressPart.optional(),
    city: addressPart,
    state: addressPart,
    zip: addressPart,
  })
  .strict();

/** The five `lesson_address_*` columns, as both tables hold them. */
export interface LessonAddressColumns {
  lessonAddressLine1: string | null;
  lessonAddressLine2: string | null;
  lessonAddressCity: string | null;
  lessonAddressState: string | null;
  lessonAddressZip: string | null;
}

/** No place: what a lesson sent without one, and every other category, holds. */
export const NO_LESSON_ADDRESS: LessonAddressColumns = {
  lessonAddressLine1: null,
  lessonAddressLine2: null,
  lessonAddressCity: null,
  lessonAddressState: null,
  lessonAddressZip: null,
};

/** The five columns of a row that holds them (a request or a booking), and nothing else. */
export function lessonAddressColumnsOf(row: LessonAddressColumns): LessonAddressColumns {
  return {
    lessonAddressLine1: row.lessonAddressLine1,
    lessonAddressLine2: row.lessonAddressLine2,
    lessonAddressCity: row.lessonAddressCity,
    lessonAddressState: row.lessonAddressState,
    lessonAddressZip: row.lessonAddressZip,
  };
}

/** The place staff suggested (M5.37), as the same five parts. */
export function suggestedAddressOf(row: {
  approvedLessonAddressLine1: string | null;
  approvedLessonAddressLine2: string | null;
  approvedLessonAddressCity: string | null;
  approvedLessonAddressState: string | null;
  approvedLessonAddressZip: string | null;
}): LessonAddressColumns {
  return {
    lessonAddressLine1: row.approvedLessonAddressLine1,
    lessonAddressLine2: row.approvedLessonAddressLine2,
    lessonAddressCity: row.approvedLessonAddressCity,
    lessonAddressState: row.approvedLessonAddressState,
    lessonAddressZip: row.approvedLessonAddressZip,
  };
}

/**
 * The same place, however it was typed: case, punctuation and repeated spaces aside, so "12 oak st."
 * is her "12 Oak St". A dot or an apostrophe goes; any other mark parts two words ("12-14" is not
 * "1214").
 */
export function sameLessonAddress(a: LessonAddressColumns, b: LessonAddressColumns): boolean {
  const bare = (part: string | null): string =>
    (part ?? '')
      .toLowerCase()
      .replace(/[.'’]/g, '')
      .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
      .trim();
  return (Object.keys(NO_LESSON_ADDRESS) as (keyof LessonAddressColumns)[]).every(
    (part) => bare(a[part]) === bare(b[part]),
  );
}

export const LESSON_ADDRESS_INCOMPLETE = 'lesson_address needs a street, city, state and ZIP';

/** A part as it is kept: trimmed, and without NULs, which Postgres text cannot hold. */
const kept = (part: string): string => part.replaceAll('\0', '').trim();

/** The body's place as the columns store it, or 422 `invalid_payload`. */
export function normalizeLessonAddress(
  body: z.infer<typeof lessonAddressBodySchema>,
): LessonAddressColumns {
  const line1 = kept(body.line1);
  const city = kept(body.city);
  const state = kept(body.state);
  const zip = kept(body.zip);
  if (!isNonBlank(line1) || !isNonBlank(city) || !isNonBlank(state) || !isNonBlank(zip)) {
    throw new ApiError('invalid_payload', LESSON_ADDRESS_INCOMPLETE);
  }
  const line2 = body.line2 === undefined ? null : kept(body.line2);
  return {
    lessonAddressLine1: line1,
    lessonAddressLine2: isNonBlank(line2) ? line2 : null,
    lessonAddressCity: city,
    lessonAddressState: state,
    lessonAddressZip: zip,
  };
}

/**
 * The wire's address, omit-on-null: none without line 1, and `line2` absent when NULL. Every
 * route-written row holds all four other parts; a part NULL on a row written by hand reads
 * as `''` rather than hiding the rest of the place (the database's only rule is "no part
 * without line 1", §1.2).
 */
export function toLessonAddressWire(row: LessonAddressColumns): LessonAddressWire | undefined {
  if (row.lessonAddressLine1 === null) return undefined;
  return {
    line1: row.lessonAddressLine1,
    ...(row.lessonAddressLine2 !== null ? { line2: row.lessonAddressLine2 } : {}),
    city: row.lessonAddressCity ?? '',
    state: row.lessonAddressState ?? '',
    zip: row.lessonAddressZip ?? '',
  };
}

/** Who reads a lesson's address: the family it belongs to, or any staff role. */
export type LessonAddressViewer = 'owner' | 'staff';

/** A suggestion waits for her answer. */
function suggestionWaits(row: { status: string; counteredAt: string | null }): boolean {
  return row.status === 'approved-awaiting-payment' && row.counteredAt !== null;
}

/**
 * A request's address for this reader: staff read it only while the request waits, for the school
 * or (9.3.0-pre.3) for her answer to a suggestion.
 */
export function requestAddressForReader(
  row: LessonAddressColumns & { status: string; counteredAt: string | null },
  viewer: LessonAddressViewer,
): LessonAddressWire | undefined {
  if (viewer === 'staff' && row.status !== 'submitted' && !suggestionWaits(row)) return undefined;
  return toLessonAddressWire(row);
}

/**
 * The place staff suggested, for this reader: staff read it only while the suggestion waits. It may
 * be her home, typed in a way {@link sameLessonAddress} cannot match (its "Apt 2" left out).
 */
export function suggestedAddressForReader(
  row: Parameters<typeof suggestedAddressOf>[0] & { status: string; counteredAt: string | null },
  viewer: LessonAddressViewer,
): LessonAddressWire | undefined {
  if (viewer === 'staff' && !suggestionWaits(row)) return undefined;
  return toLessonAddressWire(suggestedAddressOf(row));
}

/**
 * A booking's address for this reader on this clock: staff read it only while the lesson is
 * not cancelled and the Chicago day it starts on is today or later (two `YYYY-MM-DD` strings,
 * compared as text). The day is its start's, so a lesson that runs past midnight loses its
 * street on a staff screen at midnight, with the trainer already there (revision 1.1).
 */
export function bookingAddressForReader(
  row: LessonAddressColumns & { status: string; scheduledAt: string },
  viewer: LessonAddressViewer,
  now: Date,
): LessonAddressWire | undefined {
  if (viewer === 'staff') {
    if (row.status === 'cancelled') return undefined;
    if (bucketToChicagoDate(pgTimestampToDate(row.scheduledAt)) < bucketChicagoToday(now)) {
      return undefined;
    }
  }
  return toLessonAddressWire(row);
}
