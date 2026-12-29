import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { resolveAuthHook, requirePrincipal, type AuthRouteOptions } from '../auth/plugin.js';
import { hashRequestBody, requireIdempotencyKey, withMutation } from '../db/mutation.js';
import { bookingsRepository } from '../db/repositories/bookingsRepository.js';
import { dogsRepository } from '../db/repositories/dogsRepository.js';
import { ownersRepository } from '../db/repositories/ownersRepository.js';
import { requestsRepository } from '../db/repositories/requestsRepository.js';
import { settingsRepository } from '../db/repositories/settingsRepository.js';
import { staffRepository, type TrainerRow } from '../db/repositories/staffRepository.js';
import { requestStatus } from '../db/schema/schema.js';
import type { Tx } from '../db/tx.js';
import type { PatchRequestsRequest, PostRequestsRequest } from '../contracts/wire.js';
import type { Equal, Expect } from '../contracts/typeAsserts.js';
import {
  alreadyRequestedError,
  evaluationRequiredError,
  type UnpassedEvaluationStatus,
} from '../lib/bookingErrors.js';
import { cancelApprovalNotice } from '../lib/enqueueApprovalNotice.js';
import { ApiError } from '../lib/errors.js';
import {
  NO_LESSON_ADDRESS,
  lessonAddressBodySchema,
  normalizeLessonAddress,
  type LessonAddressColumns,
} from '../lib/lessonAddress.js';
import { pgEnumTuple } from '../lib/pgEnumTuple.js';
import { groupBookingDogs } from '../lib/bookingWire.js';
import { isGone, moveGone } from '../lib/moveBooking.js';
import { pgTimestampToDate } from '../lib/pgTimestamp.js';
import { assertNotRanOut, stampOnHerWrite } from '../lib/requestClock.js';
import { requireOwner } from '../lib/principalNarrows.js';
import { assertOpenedOn, namesAnEdit } from '../lib/requestRevision.js';
import {
  BOARD_TRAIN_WEEKS,
  isRequestService,
  trainerServes,
  validateStaffPreference,
} from '../lib/requestServices.js';
import { assertDatesWithinWindow } from '../lib/requestWindow.js';
import { type PendingRequestWire } from '../lib/requestWire.js';
import { uuidId } from '../lib/uuidId.js';
import { sortRequestsBySubmittedAt, wireManyRequests } from '../lib/wireManyRequests.js';
import { formatZodIssues, parseOrThrow } from '../lib/zodIssues.js';

/**
 * `GET /requests?status=` `[auth]` and `GET /requests/:id` `[auth]` —
 * the pending-request read surface (DATA-CONTRACT §C requests). Owner-
 * scoped; staff principals get an empty list / 404 (Day-19 staff portal
 * uses `/staff/requests/*` for cross-owner access — out of scope here).
 *
 * Day 12 added the owner-side mutation surface (§C.1 Model 3):
 *   - `POST /requests` — submit a pending request (PL / B&T / Boarding)
 *   - `PATCH /requests/:id` — edit preferred_dates / notes / focus /
 *     length_weeks (identity fields locked); status must be 'submitted'
 *   - `POST /requests/:id/cancel` — owner withdraws their own request
 *
 * The staff portal verb (`POST /staff/requests/:id/approve` /
 * `/deny`) lives in `routes/staffRequests.ts` so the URL surface and
 * principal narrows stay structurally distinct (mirrors Day-11's
 * routes/enrollments.ts split from routes/bookings.ts).
 *
 * Wire shape per §B PendingRequest (R1 multi-dog, R8 structured focus).
 * The DB stores notes + focus as scalar columns; the wire helper composes
 * them into `{notes:{per_dog?,joint?}, focus:{staff_preference?,
 * descriptor_keys?}}`. `notes` is whole-object optional-omit; `focus` is
 * required outer (always emit `{}` minimum), inner keys optional-omit.
 *
 * Layer responsibilities (mirrors Day-5a bookings):
 *   route   → parse query/params/body, gate, repo, wire, respond
 *   repo    → SQL queries + projection (3 batched lookups per list +
 *              mutation primitives)
 *   wire    → DB row + dog ids + preferred-date ISOs → §B JSON shape
 */
const REQUEST_STATUS_VALUES = pgEnumTuple(requestStatus);

const statusQuerySchema = z.object({
  status: z.enum(REQUEST_STATUS_VALUES).optional(),
});

const uuidParamSchema = z.object({
  id: uuidId(),
});

/**
 * Day-12 limits on the POST /requests + PATCH /requests bodies. All three
 * categories share the same caps — owner request submissions are
 * lightweight (1-3 preferred slots, 1-5 dogs). A preferred date is also held to
 * `day.booking_horizon_months`, read at runtime (`lib/bookingHorizon.ts`).
 *
 *   `MAX_PREFERRED_DATES` — 3 matches §C.1 Model 3 prose ("3 ranked
 *      preferred_dates" for PL/B&T; "2 preferred-date slots" for
 *      boarding is within the same cap). The FE varies how many slots
 *      it surfaces per category; the backend accepts up to 3.
 *
 *   `MAX_DOGS_PER_REQUEST` — five, matching the day-program POST
 *      /bookings ceiling as it stood; that one is a setting now, this one
 *      stays a constant (DECISIONS 128(e)). Hostile bodies are bounded BEFORE
 *      we touch the DB.
 *
 *   `MAX_LENGTH_WEEKS` — 12 weeks is Zod's hostile-body bound (13 is 400). From
 *      9.0.0 a B&T takes 2 only, as a cross-field 422 (A4): only the two-week
 *      program has a price (`lib/boardTrainPricing.ts`).
 *
 *   `MAX_NOTE_LENGTH` — 2000 chars/note, same as POST /bookings.notes.
 */
const MAX_PREFERRED_DATES = 3;
const MAX_DOGS_PER_REQUEST = 5;
const MAX_LENGTH_WEEKS = 12;
const MAX_NOTE_LENGTH = 2000;
const MAX_STAFF_PREF_LENGTH = 100;
// `descriptor_keys` are staff-defined trait slugs (vocabulary in dog_descriptors,
// surfaced as FE pills). Stored as an opaque text[] — no FK on array elements, so
// the API only bounds shape: a generous count cap and per-key length cap against a
// hostile body. (A lesson's or B&T's staff_preference is checked against `staff`
// from 9.0.0; boarding's stays free text.)
const MAX_DESCRIPTOR_KEYS = 20;
const MAX_DESCRIPTOR_KEY_LENGTH = 64;

/**
 * Categories that go through the request → approval flow (§C.1 Model 3).
 * Narrower than `service_category` because day-school / day-care use
 * POST /bookings (Day 10), group-class uses POST /enrollments (Day 11),
 * and evaluation is a direct booking (no approval).
 */
const REQUEST_CATEGORIES = ['private-lesson', 'board-and-train', 'boarding'] as const;
type RequestCategory = (typeof REQUEST_CATEGORIES)[number];

const focusBodySchema = z
  .object({
    staff_preference: z.string().trim().max(MAX_STAFF_PREF_LENGTH).optional(),
    descriptor_keys: z
      .array(z.string().trim().min(1).max(MAX_DESCRIPTOR_KEY_LENGTH))
      .max(MAX_DESCRIPTOR_KEYS)
      .optional(),
  })
  .strict();

const notesBodySchema = z
  .object({
    per_dog: z.string().max(MAX_NOTE_LENGTH).optional(),
    joint: z.string().max(MAX_NOTE_LENGTH).optional(),
  })
  .strict();

const isoDateTimeSchema = z.string().datetime({ offset: true });

const postRequestBodySchema = z
  .object({
    category: z.enum(REQUEST_CATEGORIES),
    // Lowercased at the parse: Postgres reads a uuid in either case, and the distinct
    // check compares strings, so a second spelling reached the primary key as a 500
    // (`bookings.ts`, `dogIdField`).
    lead_dog_id: uuidId(),
    additional_dog_ids: z
      .array(uuidId())
      .max(MAX_DOGS_PER_REQUEST - 1)
      .optional(),
    preferred_dates: z.array(isoDateTimeSchema).min(1).max(MAX_PREFERRED_DATES),
    notes: notesBodySchema.optional(),
    focus: focusBodySchema.optional(),
    length_weeks: z.number().int().min(1).max(MAX_LENGTH_WEEKS).optional(),
    // Δ 2026-07-14: private-lesson only — where the lesson happens.
    lesson_setting: z.enum(['home', 'public']).optional(),
    // 9.3.0-pre.2 (her #45): its place, private-lesson only and with lesson_setting.
    lesson_address: lessonAddressBodySchema.optional(),
    // 9.3.0-pre.15 (item 103 Slice 2): a move of this booked private lesson of hers.
    reschedules_booking_id: uuidId().optional(),
  })
  .strict();

type PostRequestBody = z.infer<typeof postRequestBodySchema>;

/** §5.1.3 pin — `z.input`, not `z.infer`; see `PostBookingsBodyConformance`
 *  in `routes/bookings.ts` for the full rationale. */
export type PostRequestsBodyConformance = Expect<
  Equal<z.input<typeof postRequestBodySchema>, PostRequestsRequest>
>;

const patchRequestBodySchema = z
  .object({
    preferred_dates: z.array(isoDateTimeSchema).min(1).max(MAX_PREFERRED_DATES).optional(),
    notes: notesBodySchema.nullable().optional(),
    focus: focusBodySchema.nullable().optional(),
    length_weeks: z.number().int().min(1).max(MAX_LENGTH_WEEKS).nullable().optional(),
    lesson_setting: z.enum(['home', 'public']).nullable().optional(),
    // 9.3.0-pre.2 (her #45): replaces the whole place while 'submitted'. No null.
    lesson_address: lessonAddressBodySchema.optional(),
    // Identity fields explicitly accepted in the schema so Zod's strict
    // mode doesn't catch them with "unrecognized key" before the
    // validator can map them to a clearer 422. The post-parse check
    // rejects with the route-specific message.
    category: z.unknown().optional(),
    lead_dog_id: z.unknown().optional(),
    additional_dog_ids: z.unknown().optional(),
    // 9.3.0-pre.19 (O-REQ-EDIT-ORDER): the request's as she read it. It names no edit.
    revision: z.number().int().nonnegative().optional(),
  })
  .strict();

type PatchRequestBody = z.infer<typeof patchRequestBodySchema>;

/** §5.1.3 pin. The three identity keys are `unknown` on both sides on
 *  purpose: the schema accepts them so the route can 422 them with a specific
 *  message instead of Zod's generic unrecognized-key error. */
export type PatchRequestsBodyConformance = Expect<
  Equal<z.input<typeof patchRequestBodySchema>, PatchRequestsRequest>
>;

export interface RequestsRouteOptions extends AuthRouteOptions {
  /**
   * Injectable clock for the preferred-date window validation (in-the-future
   * + the booking horizon). Contract tests inject the frozen fixture clock so
   * date fixtures never expire as the real calendar advances — this seam's
   * absence was a literal time bomb: hardcoded "far future" test dates
   * (2026-07-15) started failing the day the calendar caught up. Default =
   * `() => new Date()`.
   */
  now?: () => Date;
}

export function registerRequestsRoute(app: FastifyInstance, opts: RequestsRouteOptions = {}): void {
  const authHook = resolveAuthHook(opts);
  const nowFactory = opts.now ?? ((): Date => new Date());

  // --- GET /requests?status= ----------------------------------------------
  app.get(
    '/requests',
    { preHandler: [authHook] },
    async (request): Promise<PendingRequestWire[]> => {
      const principal = requirePrincipal(request);
      const { status } = parseStatusQuery(request.query);
      if (principal.kind !== 'owner') return [];

      // Item 103 Slice 2: `?status=` and every row read at the standing, on one clock.
      const now = nowFactory();
      const rows = await requestsRepository.findLiveByOwner(principal.ownerId, status, now);
      const sorted = sortRequestsBySubmittedAt(rows, 'desc');
      return wireManyRequests(sorted, 'owner', now);
    },
  );

  // --- GET /requests/:id --------------------------------------------------
  app.get(
    '/requests/:id',
    { preHandler: [authHook] },
    async (request): Promise<PendingRequestWire> => {
      const principal = requirePrincipal(request);
      const { id } = parseUuidParam(request.params);
      if (principal.kind !== 'owner') {
        throw new ApiError('not_found', `pending request ${id} not found`);
      }
      const row = await requestsRepository.findByIdForOwner(id, principal.ownerId);
      if (row === undefined) {
        throw new ApiError('not_found', `pending request ${id} not found`);
      }
      const [wire] = await wireManyRequests([row], 'owner', nowFactory());
      if (wire === undefined) {
        // pending_request_dogs is empty for this request — structural bug.
        throw new Error(
          `pending_request ${id}: failed to resolve lead dog from pending_request_dogs`,
        );
      }
      return wire;
    },
  );

  // --- POST /requests -----------------------------------------------------
  //
  // Day 12 owner-side request submission (DATA-CONTRACT §C.1 Model 3).
  // Everything that reads a clock or a setting runs after the idempotency claim,
  // so a replay outlives them (DECISIONS 128(a)). Single transaction:
  //   1. Per-category invariant check (B&T = single dog + length_weeks
  //      required; PL/boarding = no length_weeks). Before the claim: it reads
  //      neither.
  //   2. Ownership gate per dog (lead + every additional).
  //   2b. `service_not_offered` — the service is off at the family's home campus.
  //   2c. The preferred dates: future, and within the horizon.
  //   1d. A lesson's or B&T's staff_preference names a trainer who serves it (9.0.0, A4).
  //   3. Evaluation gate at the request boundary for boarding (Day 12b, §A
  //      Amendment 2026-05-23; from 9.0.0 B&T left it, A12). Lead-only — additional
  //      dogs are caught at the staff approve verb's checkBookingGates.
  //   4. INSERT pending_requests row (status='submitted'). Source = 'app'.
  //   5. INSERT pending_request_dogs (lead + additionals).
  //   6. INSERT pending_request_preferred_dates (ordinal 1, 2, 3 …).
  //   7. Re-read the full row + child rows and emit the wire shape.
  //
  // Returns 201 + PendingRequestWire. No payment/vaccine/agreement gates
  // fire on submission — those fire at the booking INSERT: the staff approve
  // verb's for a lesson or boarding, the family's yes for a B&T (9.0.0). The
  // evaluation gate is the one exception: boarding pre-checks at the request
  // boundary so owners can't submit for an un-evaluated dog (staff would
  // otherwise bounce it back). Sending a request books nothing and moves $0.
  app.post(
    '/requests',
    { preHandler: [authHook] },
    async (request, reply): Promise<PendingRequestWire> => {
      const principal = requirePrincipal(request);
      requireOwner(principal, 'submit a request');
      const idempotencyKey = requireIdempotencyKey(request.headers['idempotency-key']);
      const body = parseOrThrow(postRequestBodySchema, request.body, 'body');
      const parsed = validatePostRequestBody(body);

      const outcome = await withMutation<PendingRequestWire>(
        {
          principal,
          idempotencyKey,
          endpoint: 'POST /requests',
          requestHash: hashRequestBody(body),
          // No cache keys today — `/requests` reads aren't cached in
          // the §3 map. Day-19 portal queue reads may add `requests:*`
          // patterns; the seam is declared so the cache-invalidation
          // lint passes.
          keysToInvalidate: () => [],
        },
        async (tx) => {
          // 1. Ownership gate — every dog (lead + additionals) must
          //    belong to the principal. Same response for "not owned"
          //    vs "doesn't exist" so dog ids don't enumerate across
          //    owners (mirrors POST /bookings).
          for (const dogId of parsed.allDogIds) {
            const exists = await dogsRepository.findOwnedExists(dogId, principal.ownerId, tx);
            if (!exists) {
              throw new ApiError('not_found', `dog ${dogId} not found`);
            }
          }

          // 1a. Item 103 Slice 2: a move reads its lesson first (`readMoveTarget`, 5.1's checks
          //     under the lesson's `FOR SHARE`), and the service switch is not read for it: a
          //     booked lesson is already in flight (Opus L6; DECISIONS 463(3)).
          const move =
            body.reschedules_booking_id === undefined
              ? undefined
              : await readMoveTarget(tx, {
                  ownerId: principal.ownerId,
                  bookingId: body.reschedules_booking_id,
                  parsed,
                  now: nowFactory(),
                });

          // 1b. The service is on (P13 ruling (f)). After the claim, as every
          //     refusal that reads a setting is, so a stored 201 replays.
          if (move === undefined) await assertServiceOffered(tx, principal.ownerId, parsed.category);

          // 1c. The preferred dates, on the clock and the horizon.
          await assertDatesWithinWindow(tx, 'preferred_dates entry', parsed.preferredDates, nowFactory());

          // 1d. A lesson's or B&T's trainer preference (9.0.0, A4): 'any', or a live
          //     staffer who serves the category; omitted means anyone. It reads
          //     `staff`, so it runs after the claim.
          // A move's trainer is the lesson's, never the body's (C1).
          const staffPreference =
            move !== undefined
              ? move.trainer.id
              : isRequestService(parsed.category)
                ? await validateStaffPreference(tx, parsed.category, parsed.staffPreference)
                : parsed.staffPreference;

          // 2. Evaluation gate at the request boundary (Day 12b,
          //    §A Amendment 2026-05-23 step 5). Boarding requires the
          //    LEAD dog to have a passing evaluation before the owner
          //    can submit a request — saves staff a round-trip otherwise
          //    the approve verb would have to bounce it back. From 9.0.0
          //    (plan unit P49, A12; Allison s21) a Board & Train does not:
          //    a dog with no passed evaluation may book one. Private-lesson
          //    is staff-curated and does NOT gate at this boundary.
          //
          //    Additional dogs (boarding multi-dog) aren't checked
          //    here — the staff approve verb's checkBookingGates call
          //    will catch any unpassed additional dog at booking-
          //    insert time. Lead-only matches both the spec and the
          //    schema trigger's predicate.
          if (parsed.category === 'boarding') {
            const statuses = await dogsRepository.findEvaluationStatusInTx(tx, [parsed.leadDogId]);
            const leadEval = statuses[0];
            if (leadEval !== undefined && leadEval.evaluationStatus !== 'passed') {
              throw evaluationRequiredError([
                {
                  dog_id: parsed.leadDogId,
                  // Narrow: the conditional above excludes 'passed'.
                  evaluation_status: leadEval.evaluationStatus as UnpassedEvaluationStatus,
                },
              ]);
            }
          }

          // 2b. Duplicate guard (Day-19d; scoped to residential Δ 2026-07-09) —
          //     a dog can't have two overlapping multi-week stays in flight, so
          //     block a second OPEN board-and-train / boarding request for it.
          //     Once the prior converts or cancels, re-requesting is allowed.
          //     Roster-matched (lead or additional). Private-lesson requests are
          //     EXEMPT: they're short staff-scheduled slots, and an owner may
          //     legitimately keep several pending at once (per Allison).
          if (parsed.category === 'board-and-train' || parsed.category === 'boarding') {
            const alreadyRequested = await requestsRepository.findOpenByDogsAndCategory(
              tx,
              parsed.allDogIds,
              parsed.category,
            );
            if (alreadyRequested.length > 0) {
              throw alreadyRequestedError({ category: parsed.category, dog_ids: alreadyRequested });
            }
          }

          // 2c. Item 103 Slice 2 (R5.1.5 rows 1, 4): her send stamps the clock, read in this
          //     transaction: a lesson runs out `msg.request_expiry_hours` on; a stay has no clock.
          //     `waiting_since` is now either way: the staff card's late mark counts from it.
          const now = nowFactory();
          //     A move closes at the earlier of now + E and its lesson's start - L, or at the
          //     start when that leaves less than L (R5.1a.4 row 2).
          const clock = stampOnHerWrite({
            kind: move !== undefined ? 'move' : parsed.category === 'private-lesson' ? 'lesson' : 'stay',
            now,
            settings: await settingsRepository.requestClockSettings(tx),
            ...(move !== undefined ? { movedStart: move.start } : {}),
          });

          // 2d. Item 103 Slice 2 (R4.6 r4 L2, R5.1a.2): an open move of this lesson whose clock has
          //     passed, unticked, closes here as the tick would, with no notice and its pending
          //     one cancelled, so the one-open-move index admits this one.
          if (move !== undefined) await requestsRepository.closeExpiredMoveOf(tx, move.bookingId, now);

          // 3. INSERT pending_requests row (a move's in a savepoint: the one-open-move index's
          //    23505 is her 409, and the transaction stays usable for the answer).
          const { id } = await insertRequest(tx, move !== undefined, {
            ownerId: principal.ownerId,
            leadDogId: parsed.leadDogId,
            category: parsed.category,
            notesPerDog: parsed.notesPerDog,
            notesJoint: parsed.notesJoint,
            staffPreference,
            descriptorKeys: parsed.descriptorKeys,
            lengthWeeks: parsed.lengthWeeks,
            lessonSetting: parsed.lessonSetting,
            lessonAddress: parsed.lessonAddress,
            replyBy: clock.replyBy,
            waitingSince: clock.waitingSince,
            ...(move !== undefined
              ? { move: { bookingId: move.bookingId, priceCents: move.priceCents } }
              : {}),
          });

          // 4. INSERT join rows.
          await requestsRepository.addDogs(tx, id, {
            lead: parsed.leadDogId,
            additional: parsed.additionalDogIds,
          });
          await requestsRepository.addPreferredDates(tx, id, parsed.preferredDates);

          // 5. Re-read + wire. The re-read goes through the same
          //    findFullByIdInTx the approve verb uses, so a future
          //    schema change to the projection only touches one place.
          const row = await requestsRepository.findFullByIdInTx(tx, id);
          if (row === undefined) {
            throw new Error(`POST /requests: row ${id} vanished before re-fetch`);
          }
          const [wire] = await wireManyRequests([row], 'owner', now, tx);
          if (wire === undefined) {
            throw new Error(`POST /requests: wire assembly for ${id} returned no row`);
          }
          return { status: 201, body: wire };
        },
      );

      reply.code(outcome.status);
      return outcome.body;
    },
  );

  // --- PATCH /requests/:id ------------------------------------------------
  //
  // Day 12 owner-side request edit. Allowed fields: preferred_dates,
  // notes, focus, length_weeks. Identity fields (category, lead_dog_id,
  // additional_dog_ids) are LOCKED — the owner re-submits if those
  // change. State-machine guard: only requests at status='submitted', or with a
  // suggestion waiting for her (9.3.0-pre.3), are editable; once
  // converted/approved/cancelled an edit is 409. From 9.0.0 the edit
  // keeps POST's rules for its category (A4) and reads the row under its lock, the
  // one the staff approve takes, so an edit racing an approve has one winner.
  app.patch(
    '/requests/:id',
    { preHandler: [authHook] },
    async (request): Promise<PendingRequestWire> => {
      const principal = requirePrincipal(request);
      requireOwner(principal, 'edit their requests');
      const { id } = parseUuidParam(request.params);
      const idempotencyKey = requireIdempotencyKey(request.headers['idempotency-key']);
      const body = parseOrThrow(patchRequestBodySchema, request.body, 'body');
      const parsed = validatePatchRequestBody(body);

      const outcome = await withMutation<PendingRequestWire>(
        {
          principal,
          idempotencyKey,
          endpoint: 'PATCH /requests/:id',
          requestHash: hashRequestBody({ id, ...body }),
          keysToInvalidate: () => [],
        },
        async (tx) => {
          // 1. Row-lock + owner-scope check (Fable r2 M1: the lock the approve, the
          //    deny and the yes take). Same 404 response for not-found, expired and
          //    not-yours so request ids don't enumerate.
          const row = await requestsRepository.lockById(tx, id);
          if (row === undefined || row.expiredAt !== null || row.ownerId !== principal.ownerId) {
            throw new ApiError('not_found', `pending request ${id} not found`);
          }

          // 2. State-machine guard — editable while 'submitted', or while the school's
          //    suggestion waits for her (9.3.0-pre.3, #55 B7). The other states, a first
          //    approval of her own dates among them, are observable but immutable from her side.
          //    Item 103 Slice 2: read at the standing; one past its `reply_by` ran out (409).
          const now = nowFactory();
          //     Then O-REQ-EDIT-ORDER: a request that changed since she read it is `stale_revision`.
          const standing = assertNotRanOut(row, now);
          assertOpenedOn(row, body.revision);
          const suggested = standing.status === 'approved-awaiting-payment' && row.counteredAt !== null;
          if (standing.status !== 'submitted' && !suggested) {
            throw new ApiError(
              'conflict',
              `pending request ${id} is ${standing.status} and cannot be edited`,
            );
          }

          // 2'. Item 103 Slice 2, C2: a move keeps its trainer. A preference sent must be the stored
          //     one (compared in lower case); 'any', '', `focus: null` and another id are 422, before
          //     any write, her times included. `staff_preference` is never written on a move.
          if (row.reschedulesBookingId !== null) await assertMoveKeepsTrainer(tx, row, parsed);

          // 2a. A request the school set up holds no dates of hers (item 85 part 2;
          //     designs/o-staff-book-2.md §2.4). Her edit clears the school's dates (2e), so an
          //     edit that names anything must bring hers: else a 'submitted' request with no
          //     date at all, which staff could not approve. `{}` and `{revision}` name nothing and pass.
          if (
            namesAnEdit(body) &&
            parsed.preferredDates === undefined &&
            (await requestsRepository.findPreferredDatesByRequestIds([id], tx)).length === 0
          ) {
            throw new ApiError(
              'invalid_payload',
              'preferred_dates is required: the school set up this request, so it has none of yours yet',
            );
          }

          // 2b. The preferred dates, as on POST (one validator).
          if (parsed.preferredDates !== undefined) {
            await assertDatesWithinWindow(tx, 'preferred_dates entry', parsed.preferredDates, nowFactory());
          }

          // 3. Apply the partial update + (optionally) replace preferred
          //    dates. UPDATE before the preferred-dates replace so the
          //    pending_requests audit row captures the prior scalar
          //    state alongside the date-replacement audit rows.
          // lesson_setting stays private-lesson-only on edit too (the POST
          // guard's PATCH twin — checked against the loaded row's category).
          if (parsed.lessonSetting !== undefined && row.category !== 'private-lesson') {
            throw new ApiError(
              'invalid_payload',
              `lesson_setting is only valid for private-lesson requests, not ${row.category}`,
            );
          }
          const lessonAddress = patchedLessonAddress(row, parsed);

          // 2c. A B&T's length stays the two-week program (9.0.0, A4): any other value,
          //     null included, would leave it without a price.
          if (
            row.category === 'board-and-train' &&
            parsed.lengthWeeks !== undefined &&
            parsed.lengthWeeks !== BOARD_TRAIN_WEEKS
          ) {
            throw new ApiError('invalid_payload', boardTrainWeeksMessage());
          }
          if (row.category !== 'board-and-train' && parsed.lengthWeeks != null) {
            throw new ApiError(
              'invalid_payload',
              `length_weeks is only valid for board-and-train requests, not ${row.category}`,
            );
          }

          // 2d. A lesson's or B&T's trainer preference, as on POST (A4). Clearing it
          //     (`focus: null`, or an empty string) means anyone.
          const staffPreference =
            row.reschedulesBookingId !== null
              ? undefined
              : typeof parsed.staffPreference === 'string' && isRequestService(row.category)
                ? await validateStaffPreference(tx, row.category, parsed.staffPreference)
                : parsed.staffPreference;

          // 2e. Her edit answers the suggestion: it goes, with its notice if the tick has not
          //     sent it, and the request waits for the school again. `{}` names nothing (her app's
          //     Resubmit with nothing changed, #45), nor does `{revision}`: the suggestion waits.
          if (suggested && namesAnEdit(body)) {
            await requestsRepository.clearCounter(tx, id);
            await cancelApprovalNotice(tx, id);
          }

          // 2f. Item 103 Slice 2 (R5.1.5 rows 3, 5): an edit that names anything leaves the row
          //     'submitted' (2e) and restamps the clock for its kind; `PATCH {}` and
          //     `PATCH {revision}` stamp nothing, in either status (Fable M1).
          const clock =
            namesAnEdit(body)
              ? stampOnHerWrite({
                  kind:
                    row.reschedulesBookingId !== null
                      ? 'move'
                      : row.category === 'private-lesson'
                        ? 'lesson'
                        : 'stay',
                  now,
                  settings: await settingsRepository.requestClockSettings(tx),
                  ...(row.reschedulesBookingId !== null
                    ? { movedStart: await movedStartOf(tx, row.reschedulesBookingId) }
                    : {}),
                })
              : undefined;

          await requestsRepository.update(tx, id, {
            notesPerDog: parsed.notesPerDog,
            notesJoint: parsed.notesJoint,
            staffPreference,
            descriptorKeys: parsed.descriptorKeys,
            lengthWeeks: parsed.lengthWeeks,
            lessonSetting: parsed.lessonSetting,
            lessonAddress,
            ...(clock !== undefined ? { clock } : {}),
          });
          if (parsed.preferredDates !== undefined) {
            await requestsRepository.replacePreferredDates(tx, id, parsed.preferredDates);
          }

          // 4. Re-read + wire. The post-update full-row read is the
          //    same projection the read endpoints use.
          const updated = await requestsRepository.findFullByIdInTx(tx, id);
          if (updated === undefined) {
            throw new Error(`PATCH /requests/${id}: row vanished before re-fetch`);
          }
          const [wire] = await wireManyRequests([updated], 'owner', now, tx);
          if (wire === undefined) {
            throw new Error(`PATCH /requests/${id}: wire assembly returned no row`);
          }
          return { status: 200, body: wire };
        },
      );
      return outcome.body;
    },
  );

  // --- POST /requests/:id/cancel ------------------------------------------
  //
  // Day 12 owner-side withdrawal. Sets status='cancelled' without
  // stamping approved_at / approved_by_staff_id (the staff deny verb
  // does both). Allowed from 'submitted' and 'approved-awaiting-payment'
  // (a B&T the school approved that she no longer wants, before her yes);
  // 409 `conflict` from converted/cancelled (NOTE-6). From 9.0.0 it reads the
  // row under its lock (Fable r2 M1), the one her yes takes, so a Withdraw racing
  // the yes has exactly one winner.
  app.post(
    '/requests/:id/cancel',
    { preHandler: [authHook] },
    async (request): Promise<PendingRequestWire> => {
      const principal = requirePrincipal(request);
      requireOwner(principal, 'cancel their requests');
      const { id } = parseUuidParam(request.params);
      const idempotencyKey = requireIdempotencyKey(request.headers['idempotency-key']);

      const outcome = await withMutation<PendingRequestWire>(
        {
          principal,
          idempotencyKey,
          endpoint: 'POST /requests/:id/cancel',
          requestHash: hashRequestBody({ id }),
          keysToInvalidate: () => [],
        },
        async (tx) => {
          const row = await requestsRepository.lockById(tx, id);
          if (row === undefined || row.expiredAt !== null || row.ownerId !== principal.ownerId) {
            throw new ApiError('not_found', `pending request ${id} not found`);
          }
          // Item 103 Slice 2: one past its `reply_by` ran out, ticked or not (409).
          const now = nowFactory();
          assertNotRanOut(row, now);
          if (row.status === 'cancelled' || row.status === 'converted') {
            throw new ApiError(
              'conflict',
              `pending request ${id} is ${row.status} and cannot be cancelled`,
            );
          }

          await requestsRepository.markCancelled(tx, id, { closedBy: 'family' });
          // #50 fix 1: an answer she withdraws from before the tick must not buzz her; its
          // still-pending notice is cancelled with it.
          await cancelApprovalNotice(tx, id);

          const updated = await requestsRepository.findFullByIdInTx(tx, id);
          if (updated === undefined) {
            throw new Error(`POST /requests/${id}/cancel: row vanished before re-fetch`);
          }
          const [wire] = await wireManyRequests([updated], 'owner', now, tx);
          if (wire === undefined) {
            throw new Error(`POST /requests/${id}/cancel: wire assembly returned no row`);
          }
          return { status: 200, body: wire };
        },
      );
      return outcome.body;
    },
  );
}

// ---- query/param parsing --------------------------------------------

function parseStatusQuery(query: unknown): z.infer<typeof statusQuerySchema> {
  const parsed = statusQuerySchema.safeParse(query);
  if (!parsed.success) {
    throw new ApiError('bad_request', `invalid query: ${formatZodIssues(parsed.error)}`);
  }
  return parsed.data;
}

function parseUuidParam(params: unknown): { id: string } {
  const parsed = uuidParamSchema.safeParse(params);
  if (!parsed.success) {
    throw new ApiError('bad_request', `invalid path: ${formatZodIssues(parsed.error)}`);
  }
  return parsed.data;
}

// ---- the service switch ----------------------------------------------

/**
 * 422 `service_not_offered` unless the service runs (design §2.6:3727, DECISIONS
 * 128(f)). The body names no campus and a request stores none, so the campus is
 * the family's home campus. A family with none is refused only when NO campus
 * offers the service: she asks, and staff name the campus at approve, before any
 * money moves. It reads `offered`, the service's one store; `client_visible` only
 * hides a tile.
 */
async function assertServiceOffered(
  tx: Tx,
  ownerId: string,
  category: RequestCategory,
): Promise<void> {
  const home = await ownersRepository.homeCampus(ownerId, tx);
  const campuses = await settingsRepository.dayCampuses(tx);
  const judged = home === null ? campuses : campuses.filter((c) => c.location === home);
  if (judged.some((campus) => campus.offerings[category].offered)) return;
  throw new ApiError(
    'service_not_offered',
    home === null ? `${category} is not offered` : `${category} is not offered at ${home}`,
  );
}

// ---- body validation -------------------------------------------------

/** Preferred dates are distinct, shared by POST + PATCH. Reads no clock and no
 *  setting, so it stays ahead of the claim. */
function assertPreferredDatesDistinct(dates: readonly string[]): void {
  const seen = new Set<string>();
  for (const iso of dates) {
    if (seen.has(iso)) {
      throw new ApiError('invalid_payload', `preferred_dates contains duplicate ${iso}`);
    }
    seen.add(iso);
  }
}

interface ValidatedPostRequestBody {
  category: RequestCategory;
  leadDogId: string;
  additionalDogIds: string[];
  allDogIds: string[];
  preferredDates: string[];
  notesPerDog: string | null;
  notesJoint: string | null;
  staffPreference: string | null;
  descriptorKeys: string[];
  lengthWeeks: number | null;
  lessonSetting: 'home' | 'public' | null;
  lessonAddress: LessonAddressColumns;
}

/**
 * Cross-field invariants Zod doesn't express cleanly — per-category
 * constraints from §C.1 Model 3:
 *
 *   - Board-and-train: single dog only (no additional_dog_ids);
 *     `length_weeks` REQUIRED, and 2 (9.0.0, A4).
 *   - Private-lesson + boarding: any of {1..5} dogs; `length_weeks`
 *     MUST be omitted.
 *   - Dog ids distinct; lead not in additionals; preferred dates distinct.
 *
 * What needs a clock or a setting runs in the transaction instead.
 */
function validatePostRequestBody(body: PostRequestBody): ValidatedPostRequestBody {
  const additionalDogIds = body.additional_dog_ids ?? [];
  const allDogIds = [body.lead_dog_id, ...additionalDogIds];

  // Distinct dog ids — lead in additionals OR duplicated additionals
  // are both the same defect from the user's POV.
  if (new Set(allDogIds).size !== allDogIds.length) {
    throw new ApiError('invalid_payload', 'lead_dog_id and additional_dog_ids must be distinct');
  }

  // Per-category invariants.
  if (body.category === 'board-and-train') {
    if (additionalDogIds.length > 0) {
      throw new ApiError(
        'invalid_payload',
        'board-and-train requests are single-dog only — additional_dog_ids is not allowed',
      );
    }
    if (body.length_weeks === undefined) {
      throw new ApiError(
        'invalid_payload',
        'board-and-train requests require length_weeks (program duration)',
      );
    }
    if (body.length_weeks !== BOARD_TRAIN_WEEKS) {
      throw new ApiError('invalid_payload', boardTrainWeeksMessage());
    }
  } else if (body.length_weeks !== undefined) {
    // PL + boarding don't carry length_weeks (it's a B&T-only field
    // per §B PendingRequest); a stray value is the FE encoding the
    // wrong shape.
    throw new ApiError(
      'invalid_payload',
      `length_weeks is only valid for board-and-train requests, not ${body.category}`,
    );
  }

  // Δ 2026-07-14: lesson_setting is private-lesson-only (mirrors the
  // length_weeks per-category guard above).
  if (body.lesson_setting !== undefined && body.category !== 'private-lesson') {
    throw new ApiError(
      'invalid_payload',
      `lesson_setting is only valid for private-lesson requests, not ${body.category}`,
    );
  }

  // 9.3.0-pre.2 (her #45): a place is a lesson's, named with its setting, so no request ever
  // carries a place without one. Each part needs a visible character (422).
  if (body.lesson_address !== undefined) {
    if (body.category !== 'private-lesson') {
      throw new ApiError(
        'invalid_payload',
        `lesson_address is only valid for private-lesson requests, not ${body.category}`,
      );
    }
    if (body.lesson_setting === undefined) {
      throw new ApiError('invalid_payload', 'lesson_address needs lesson_setting in the same body');
    }
  }

  assertPreferredDatesDistinct(body.preferred_dates);

  return {
    category: body.category,
    leadDogId: body.lead_dog_id,
    additionalDogIds,
    allDogIds,
    preferredDates: body.preferred_dates,
    notesPerDog: normalizeNullableString(body.notes?.per_dog),
    notesJoint: normalizeNullableString(body.notes?.joint),
    staffPreference: normalizeNullableString(body.focus?.staff_preference),
    descriptorKeys: body.focus?.descriptor_keys ?? [],
    lengthWeeks: body.length_weeks ?? null,
    lessonSetting: body.lesson_setting ?? null,
    lessonAddress:
      body.lesson_address === undefined
        ? NO_LESSON_ADDRESS
        : normalizeLessonAddress(body.lesson_address),
  };
}

/** A Board & Train takes the two-week program only (9.0.0, A4). */
function boardTrainWeeksMessage(): string {
  return `board-and-train requests take length_weeks ${BOARD_TRAIN_WEEKS}: only the two-week program has a price`;
}

interface ValidatedPatchRequestBody {
  notesPerDog: string | null | undefined;
  notesJoint: string | null | undefined;
  staffPreference: string | null | undefined;
  // text[] is NOT NULL, so "clear" = []; undefined = leave unchanged (no null state).
  descriptorKeys: string[] | undefined;
  lengthWeeks: number | null | undefined;
  lessonSetting: 'home' | 'public' | null | undefined;
  /** 9.3.0-pre.2 (her #45): the place she sent, normalized; undefined = leave unchanged. */
  lessonAddress: LessonAddressColumns | undefined;
  preferredDates: string[] | undefined;
}

function validatePatchRequestBody(body: PatchRequestBody): ValidatedPatchRequestBody {
  // Identity fields are locked — reject before the repo. Cross-owner
  // re-target via PATCH would be a privilege-escalation if it landed.
  if (body.category !== undefined) {
    throw new ApiError('invalid_payload', 'category cannot be changed after submission');
  }
  if (body.lead_dog_id !== undefined) {
    throw new ApiError('invalid_payload', 'lead_dog_id cannot be changed after submission');
  }
  if (body.additional_dog_ids !== undefined) {
    throw new ApiError('invalid_payload', 'additional_dog_ids cannot be changed after submission');
  }

  if (body.preferred_dates !== undefined) {
    assertPreferredDatesDistinct(body.preferred_dates);
  }

  // Notes / focus / length_weeks — undefined = leave unchanged; null =
  // clear; value = set. Empty strings normalize to null at the trust
  // boundary so the wire helper's omit-on-null convention round-trips.
  return {
    notesPerDog: extractPatchScalar(body.notes, 'per_dog'),
    notesJoint: extractPatchScalar(body.notes, 'joint'),
    staffPreference: extractPatchScalar(body.focus, 'staff_preference'),
    descriptorKeys: extractPatchDescriptorKeys(body.focus),
    lengthWeeks: body.length_weeks === undefined ? undefined : (body.length_weeks ?? null),
    lessonSetting: body.lesson_setting,
    lessonAddress:
      body.lesson_address === undefined ? undefined : normalizeLessonAddress(body.lesson_address),
    preferredDates: body.preferred_dates,
  };
}

/**
 * What a PATCH writes to the place (9.3.0-pre.2, her #45), read against the locked row.
 *   - An address sent: it replaces the whole place. A lesson's only (422), and it needs a
 *     setting after the edit, on the row or in the same body (422): there is no place
 *     without a setting.
 *   - No address sent, and the setting changed (to the other value, or to `null`): the place
 *     is cleared in the same update, so no request carries one setting's place under the
 *     other's name. The same setting again changes nothing.
 * `undefined` leaves the five columns as they are.
 */
function patchedLessonAddress(
  row: { category: string; lessonSetting: 'home' | 'public' | null },
  parsed: Pick<ValidatedPatchRequestBody, 'lessonSetting' | 'lessonAddress'>,
): LessonAddressColumns | undefined {
  if (parsed.lessonAddress !== undefined) {
    if (row.category !== 'private-lesson') {
      throw new ApiError(
        'invalid_payload',
        `lesson_address is only valid for private-lesson requests, not ${row.category}`,
      );
    }
    const settingAfter = parsed.lessonSetting === undefined ? row.lessonSetting : parsed.lessonSetting;
    if (settingAfter === null) {
      throw new ApiError(
        'invalid_payload',
        'lesson_address needs a lesson_setting, on the request or in the same body',
      );
    }
    return parsed.lessonAddress;
  }
  if (parsed.lessonSetting !== undefined && parsed.lessonSetting !== row.lessonSetting) {
    return NO_LESSON_ADDRESS;
  }
  return undefined;
}

/**
 * Lift a nested PATCH scalar to the partial-update tri-state:
 *   - container undefined → undefined (leave unchanged)
 *   - container null → null (clear)
 *   - container present, field undefined → undefined (leave unchanged)
 *   - container present, field empty/null → null (clear)
 *   - container present, field set → string (set)
 *
 * Patching `notes: null` clears BOTH notes_per_dog and notes_joint;
 * patching `notes: { per_dog: 'x' }` leaves notes_joint unchanged.
 * Same shape for `focus` and its two inner fields.
 */
function extractPatchScalar(
  container: { [k: string]: unknown } | null | undefined,
  key: string,
): string | null | undefined {
  if (container === undefined) return undefined;
  if (container === null) return null;
  const value = container[key];
  if (value === undefined) return undefined;
  return normalizeNullableString(typeof value === 'string' ? value : undefined);
}

/**
 * Lift the nested `focus.descriptor_keys` array to the partial-update shape.
 * `descriptor_keys` is a NOT-NULL text[] (default `{}`), so there's no null
 * state — "clear" is an empty array:
 *   - focus undefined → undefined (leave unchanged)
 *   - focus null → [] (whole focus cleared → no descriptors)
 *   - focus present, descriptor_keys undefined → undefined (leave unchanged)
 *   - focus present, descriptor_keys present → the array (set; [] clears)
 *
 * Mirrors `extractPatchScalar`'s tri-state, collapsed for the not-null array
 * (Zod has already validated each key's shape).
 */
function extractPatchDescriptorKeys(
  container: { [k: string]: unknown } | null | undefined,
): string[] | undefined {
  if (container === undefined) return undefined;
  if (container === null) return [];
  const value = container['descriptor_keys'];
  if (value === undefined) return undefined;
  return value as string[];
}

/**
 * Trim + normalize an optional string. Empty/undefined → null so the
 * wire helper's omit-on-null convention round-trips cleanly (mirrors
 * `lib/normalize.ts:normalizeOptional` from Day-9c).
 */
function normalizeNullableString(input: string | undefined): string | null {
  if (input === undefined) return null;
  const trimmed = input.trim();
  return trimmed === '' ? null : trimmed;
}

// ---- item 103 Slice 2: her move of a booked lesson ---------------------------------------------

/** The lesson a move moves, as her send read it under its `FOR SHARE`, and the pair it keeps. */
interface MoveTarget {
  bookingId: string;
  trainer: TrainerRow;
  priceCents: number;
  start: Date;
}

const ASK_THE_SCHOOL = 'Ask the school to move this one.';

/** "A move keeps Rachel. To see another trainer, cancel and ask again." (C1, C2). */
function keepsTrainer(name: string): ApiError {
  return new ApiError('invalid_payload', `A move keeps ${name}. To see another trainer, cancel and ask again.`);
}

/**
 * Her send of a move (wire 9.3.0-pre.15 `PostRequestsRequest.reschedules_booking_id`; R4.1 C1;
 * designs/approval-system-103.md 5.5, R5.1a.2). A plain read first (the 404 collapse), then the
 * trainer's staff row `FOR SHARE`, then the lesson `FOR SHARE`, so neither changes before the
 * insert. Refusals, nothing written:
 *   - 404 `not_found`: no such booking, removed, or another family's;
 *   - 422 "A Board & Train is moved by a message to the school.";
 *   - 422 "Ask the school to move this one.": any other kind, or a lesson with no price or no
 *     trainer, or whose trainer no longer teaches lessons at a price;
 *   - 409 "That lesson just changed. Try again.": its trainer changed while the server read it;
 *   - 409 + `RequestMoveGoneDetails`: cancelled or started;
 *   - 422 "A move keeps the same dogs. …"; 422 "A move keeps Rachel. …" (C1).
 */
async function readMoveTarget(
  tx: Tx,
  a: { ownerId: string; bookingId: string; parsed: ValidatedPostRequestBody; now: Date },
): Promise<MoveTarget> {
  const seen = await bookingsRepository.findFullByIdInTx(tx, a.bookingId);
  if (seen === undefined || seen.expiredAt !== null || seen.ownerId !== a.ownerId) {
    throw new ApiError('not_found', `booking ${a.bookingId} not found`);
  }
  if (seen.category === 'board-and-train') {
    throw new ApiError('invalid_payload', 'A Board & Train is moved by a message to the school.');
  }
  if (seen.category !== 'private-lesson' || a.parsed.category !== 'private-lesson') {
    throw new ApiError('invalid_payload', ASK_THE_SCHOOL);
  }
  const trainer =
    seen.trainerStaffId === null
      ? undefined
      : await staffRepository.findTrainer(tx, seen.trainerStaffId, { lock: true });
  const locked = await bookingsRepository.lockByIdForShare(tx, a.bookingId);
  if (locked === 'held' || locked === undefined || locked.expiredAt !== null) {
    throw new ApiError('not_found', `booking ${a.bookingId} not found`);
  }
  if (locked.trainerStaffId !== seen.trainerStaffId) {
    throw new ApiError('conflict', 'That lesson just changed. Try again.');
  }
  const start = pgTimestampToDate(locked.scheduledAt);
  if (isGone(locked) || start.getTime() <= a.now.getTime()) {
    throw moveGone(a.bookingId, "This lesson was cancelled or has started, so it can't be moved.");
  }
  if (locked.quotedPriceCents === null || trainer === undefined || !trainerServes(trainer, 'private-lesson')) {
    throw new ApiError('invalid_payload', ASK_THE_SCHOOL);
  }
  const shares = groupBookingDogs(await bookingsRepository.findSharesByBookingIds(tx, [a.bookingId])).get(
    a.bookingId,
  );
  const theirs = new Set(shares === undefined ? [] : [shares.lead, ...shares.additional]);
  const asked = new Set(a.parsed.allDogIds);
  if (theirs.size !== asked.size || [...asked].some((dogId) => !theirs.has(dogId))) {
    throw new ApiError('invalid_payload', 'A move keeps the same dogs. To change dogs, cancel and ask again.');
  }
  const named = a.parsed.staffPreference;
  if (named !== null && named.toLowerCase() !== trainer.id.toLowerCase()) throw keepsTrainer(trainer.name);
  return { bookingId: a.bookingId, trainer, priceCents: locked.quotedPriceCents, start };
}

/** The insert, a move's in a savepoint so the one-open-move index's 23505 is her 409. */
async function insertRequest(
  tx: Tx,
  isMove: boolean,
  values: Parameters<typeof requestsRepository.create>[1],
): Promise<{ id: string }> {
  if (!isMove) return requestsRepository.create(tx, values);
  try {
    return await tx.transaction((sp) => requestsRepository.create(sp, values));
  } catch (err) {
    if (isOneOpenMoveViolation(err)) {
      throw new ApiError('conflict', "You've already asked to move this lesson.");
    }
    throw err;
  }
}

/** A Postgres 23505 on `pending_requests_one_open_move_uidx`, and nothing else. */
function isOneOpenMoveViolation(err: unknown): boolean {
  for (let e: unknown = err; typeof e === 'object' && e !== null; e = (e as { cause?: unknown }).cause) {
    const record = e as { code?: unknown; constraint?: unknown };
    if (record.code === '23505' && record.constraint === 'pending_requests_one_open_move_uidx') return true;
  }
  return false;
}

/** C2 (R4.1): her edit of a move names its trainer or none. */
async function assertMoveKeepsTrainer(
  tx: Tx,
  row: { staffPreference: string | null },
  parsed: { staffPreference: string | null | undefined },
): Promise<void> {
  if (parsed.staffPreference === undefined) return;
  const kept = row.staffPreference ?? '';
  if (parsed.staffPreference !== null && parsed.staffPreference.toLowerCase() === kept.toLowerCase()) return;
  const trainer = kept === '' ? undefined : await staffRepository.findTrainer(tx, kept);
  throw keepsTrainer(trainer?.name ?? 'the same trainer');
}

/** A move's lesson start, for her edit's stamp (the lesson's row stays, cancelled or not). */
async function movedStartOf(tx: Tx, bookingId: string): Promise<Date> {
  const lesson = await bookingsRepository.findFullByIdInTx(tx, bookingId);
  if (lesson === undefined) throw new Error(`pending move: booking ${bookingId} has no row`);
  return pgTimestampToDate(lesson.scheduledAt);
}
