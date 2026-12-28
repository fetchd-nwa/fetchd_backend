import { pgTimestampToIso } from './pgTimestamp.js';
import type { ServiceCategory } from './bookingBucket.js';
import {
  requestAddressForReader,
  suggestedAddressForReader,
  type LessonAddressColumns,
  type LessonAddressViewer,
} from './lessonAddress.js';
import { requestStatus, type LocationKey } from '../db/schema/schema.js';
import type {
  PendingRequestMoveWire,
  PendingRequestNotesWire,
  PendingRequestFocusWire,
  PendingRequestWire,
} from '../contracts/wire.js';
import { requestStanding } from './requestClock.js';

/**
 * Wire shape for `PendingRequest` per DATA-CONTRACT §B (R1, R8). The DB
 * stores notes as two separate `text` columns (`notes_per_dog`,
 * `notes_joint`) and focus as a scalar (`staff_preference text`) plus a
 * staff-defined trait list (`descriptor_keys text[]`); the wire composes
 * them into structured sub-objects. Optional-omit follows the Day-4a
 * convention: omit a key when its source is null/empty.
 *
 *   - `additional_dog_ids?` — omit when there's only a lead dog.
 *   - `notes?` (whole object) — omit when BOTH notes_per_dog AND notes_joint
 *     are null/empty. Inner keys are individually optional-omit.
 *   - `focus` — REQUIRED outer key per §B (R8); always emit an object,
 *     even if it's `{}`. Inner keys are individually optional-omit so
 *     `{ descriptor_keys: ['nervous'] }` and `{}` are both valid shapes.
 *     Δ 2026-06-17: `descriptor_keys: string[]` (staff-defined multi-select
 *     trait pills) replaced the single `comfort_level` enum.
 *   - `length_weeks?` — board-and-train-only on the FE; omit when null.
 *   - `approved_at?`, `converted_booking_id?` — emit only after the
 *     staff portal converts the request.
 *   - `approved_by_staff_id?` (wire 1.13.0) — emit only when a STAFF actor
 *     resolved the request (approve OR deny). Its ABSENCE on a `'cancelled'`
 *     row is what says "the owner withdrew this" — the discriminator
 *     DATA-CONTRACT.md:1221 pins, now actually on the wire (DRIFT-8). From 9.0.0 a
 *     Board & Train cancelled after approval keeps it (A6, Fable r2 M5).
 *   - `approved_trainer?`, `approved_dropoff_at?`, `approved_pickup_at?`,
 *     `approved_price_cents?` (9.0.0, A6) — a Board & Train's approval, omit-on-null.
 *   - `lesson_address?` (9.3.0-pre.2, her #45) — where a lesson happens, as she sent it,
 *     through THE staff read rule (`requestAddressForReader`): her own reads always carry it,
 *     a staff read only while the request is `'submitted'` or a suggestion waits for her. The
 *     viewer is a required argument all the way up (`wireManyRequests`, `wireOneRequest`), so
 *     `typecheck` names every caller.
 *   - `countered_at?`, the four lesson terms, `staff_note?`, `closed_by?` (9.3.0-pre.3, her #55,
 *     #98 and #103): the school's answer, omit-on-null; the suggested place through its own staff
 *     read rule (`suggestedAddressForReader`). `notice_seq` is never on the wire.
 */
export type RequestStatus = (typeof requestStatus.enumValues)[number];

// These wire shapes are owned by the single-source contract (contracts/wire.ts).
export type { PendingRequestNotesWire, PendingRequestFocusWire, PendingRequestWire };

/**
 * The subset of `pending_requests` columns the wire helper consumes.
 * Structural type — keeps the helper decoupled from full Drizzle row
 * inference. Matches the projection the repo emits.
 */
export interface PendingRequestRowForWire extends LessonAddressColumns {
  id: string;
  category: ServiceCategory;
  status: RequestStatus;
  submittedAt: string;
  notesPerDog: string | null;
  notesJoint: string | null;
  staffPreference: string | null;
  descriptorKeys: string[];
  lengthWeeks: number | null;
  lessonSetting: 'home' | 'public' | null;
  approvedAt: string | null;
  approvedByStaffId: string | null;
  convertedBookingId: string | null;
  // M5.21 (wire 9.0.0, A6): a Board & Train's approval, NULL before it and elsewhere.
  approvedTrainerStaffId: string | null;
  approvedDropoffAt: string | null;
  approvedPickupAt: string | null;
  approvedPriceCents: number | null;
  // M5.37 (wire 9.3.0-pre.3): the school's suggestion, its note, and who closed the request.
  counteredAt: string | null;
  approvedScheduledAt: string | null;
  approvedDurationMinutes: number | null;
  approvedLocation: LocationKey | null;
  approvedLessonAddressLine1: string | null;
  approvedLessonAddressLine2: string | null;
  approvedLessonAddressCity: string | null;
  approvedLessonAddressState: string | null;
  approvedLessonAddressZip: string | null;
  staffNote: string | null;
  closedBy: 'school' | 'family' | 'clock' | null;
  // M5.47 (item 103 Slice 2): the clock and the move. `waitingSince` is server-only (the staff
  // read's `overdue` is computed from it); `movePriceCents` reaches the wire as `move.price_cents`.
  replyBy: string | null;
  waitingSince: string | null;
  lapsedAt: string | null;
  reschedulesBookingId: string | null;
  movePriceCents: number | null;
  // M5.52 (O-REQ-EDIT-ORDER; wire 9.3.0-pre.17): the request's version.
  revision: number;
}

/** Lead + additional dog ids for one request, sorted for snapshot stability. */
export interface PendingRequestDogIds {
  lead: string;
  additional: string[];
}

/** A `pending_request_dogs` join row passed in by the repo. */
export interface PendingRequestDogRow {
  requestId: string;
  dogId: string;
  isLead: boolean;
}

/**
 * Pre-resolved preferred dates for one request, ordered by `ordinal` ASC
 * upstream of this helper (the repo does the sort + emits ISO strings).
 */
export interface PreferredDatesForRequest {
  requestId: string;
  preferredAt: string[]; // ISO-8601 strings, ordinal-ordered
}

/**
 * Emit the wire shape. Lead + additional dog ids come pre-resolved
 * (same pattern as `toBookingWire`); preferred dates come pre-resolved
 * + ordinal-ordered upstream.
 */
export function toRequestWire(
  row: PendingRequestRowForWire,
  dogIds: PendingRequestDogIds,
  preferredDates: string[],
  viewer: LessonAddressViewer,
  /**
   * Item 103 Slice 2: the read's clock, required. Past `reply_by` every read gives the standing
   * (`lib/requestClock.ts`): cancelled, closed by the clock, `lapsed_at` = `reply_by`, ticked or not.
   */
  now: Date,
  approvedTrainerName?: string,
  /** Item 103 Slice 2: a move's lesson and pair, read at this read (`wireManyRequests`). */
  move?: PendingRequestMoveWire,
): PendingRequestWire {
  const standing = requestStanding(row, now);
  // The address readers read the standing's status (Fable L1): a lapsed, unticked request carries
  // no address to staff, as a closed one does.
  const read = { ...row, status: standing.status };
  const wire: PendingRequestWire = {
    id: row.id,
    dog_id: dogIds.lead,
    category: row.category,
    submitted_at: pgTimestampToIso(row.submittedAt),
    preferred_dates: preferredDates,
    focus: buildFocus(row),
    status: standing.status,
    revision: row.revision,
  };
  if (dogIds.additional.length > 0) wire.additional_dog_ids = dogIds.additional;
  const notes = buildNotes(row);
  if (notes !== undefined) wire.notes = notes;
  if (row.lengthWeeks !== null) wire.length_weeks = row.lengthWeeks;
  if (row.lessonSetting !== null) wire.lesson_setting = row.lessonSetting;
  const lessonAddress = requestAddressForReader(read, viewer);
  if (lessonAddress !== undefined) wire.lesson_address = lessonAddress;
  if (row.approvedAt !== null) wire.approved_at = pgTimestampToIso(row.approvedAt);
  // Wire 1.13.0 — the staff actor, omit-on-null. Present ⇒ a staffer approved
  // or denied; absent ⇒ the owner self-cancelled, or nobody has acted yet.
  if (row.approvedByStaffId !== null) wire.approved_by_staff_id = row.approvedByStaffId;
  if (row.convertedBookingId !== null) wire.converted_booking_id = row.convertedBookingId;
  // 9.0.0 (A6): what staff approved or suggested, kept after her yes and after a
  // cancel. The trainer's name is the staff row's, expired or not: it is what was approved.
  if (row.approvedTrainerStaffId !== null && approvedTrainerName !== undefined) {
    wire.approved_trainer = { staff_id: row.approvedTrainerStaffId, name: approvedTrainerName };
  }
  if (row.approvedDropoffAt !== null) wire.approved_dropoff_at = pgTimestampToIso(row.approvedDropoffAt);
  if (row.approvedPickupAt !== null) wire.approved_pickup_at = pgTimestampToIso(row.approvedPickupAt);
  if (row.approvedPriceCents !== null) wire.approved_price_cents = row.approvedPriceCents;
  if (row.counteredAt !== null) wire.countered_at = pgTimestampToIso(row.counteredAt);
  if (row.approvedScheduledAt !== null) {
    wire.approved_scheduled_at = pgTimestampToIso(row.approvedScheduledAt);
  }
  if (row.approvedDurationMinutes !== null) {
    wire.approved_duration_minutes = row.approvedDurationMinutes;
  }
  if (row.approvedLocation !== null) wire.approved_location = row.approvedLocation;
  const suggestedAddress = suggestedAddressForReader(read, viewer);
  if (suggestedAddress !== undefined) wire.approved_lesson_address = suggestedAddress;
  if (row.staffNote !== null) wire.staff_note = row.staffNote;
  if (standing.closedBy !== null) wire.closed_by = standing.closedBy;
  if (row.replyBy !== null) wire.reply_by = pgTimestampToIso(row.replyBy);
  if (standing.lapsedAt !== null) wire.lapsed_at = pgTimestampToIso(standing.lapsedAt);
  if (move !== undefined) wire.move = move;
  return wire;
}

function buildNotes(row: PendingRequestRowForWire): PendingRequestNotesWire | undefined {
  const perDog = row.notesPerDog ?? '';
  const joint = row.notesJoint ?? '';
  if (perDog === '' && joint === '') return undefined;
  const notes: PendingRequestNotesWire = {};
  if (perDog !== '') notes.per_dog = perDog;
  if (joint !== '') notes.joint = joint;
  return notes;
}

function buildFocus(row: PendingRequestRowForWire): PendingRequestFocusWire {
  const focus: PendingRequestFocusWire = {};
  if (row.staffPreference !== null && row.staffPreference !== '') {
    focus.staff_preference = row.staffPreference;
  }
  if (row.descriptorKeys.length > 0) focus.descriptor_keys = row.descriptorKeys;
  return focus;
}

/**
 * Group `pending_request_dogs` rows into a per-request
 * `{ lead, additional[] }`. Mirrors `groupBookingDogs` exactly — throws
 * on the structural invariant that every request has a lead row, and
 * sorts additional ids for snapshot stability.
 */
export function groupRequestDogs(rows: PendingRequestDogRow[]): Map<string, PendingRequestDogIds> {
  const accumulator = new Map<string, { lead: string | null; additional: string[] }>();
  for (const row of rows) {
    let entry = accumulator.get(row.requestId);
    if (entry === undefined) {
      entry = { lead: null, additional: [] };
      accumulator.set(row.requestId, entry);
    }
    if (row.isLead) entry.lead = row.dogId;
    else entry.additional.push(row.dogId);
  }
  const result = new Map<string, PendingRequestDogIds>();
  for (const [requestId, { lead, additional }] of accumulator) {
    if (lead === null) {
      throw new Error(`pending_request ${requestId}: no pending_request_dogs row marked is_lead`);
    }
    result.set(requestId, { lead, additional: [...additional].sort() });
  }
  return result;
}
