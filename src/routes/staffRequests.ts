import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { resolveAuthHook, requirePrincipal, type AuthRouteOptions } from '../auth/plugin.js';
import type {
  PostStaffRequestsApproveRequest,
  PostStaffRequestsCounterRequest,
  PostStaffRequestsDenyRequest,
  StaffRequestWire,
} from '../contracts/wire.js';
import type { Equal, Expect } from '../contracts/typeAsserts.js';
import { lockTrainer } from '../db/locks.js';
import { hashRequestBody, requireIdempotencyKey, withMutation } from '../db/mutation.js';
import { bookingsRepository } from '../db/repositories/bookingsRepository.js';
import { dogsRepository } from '../db/repositories/dogsRepository.js';
import { requireStaff } from '../lib/principalNarrows.js';
import {
  requestsRepository,
  type PendingRequestFullRow,
} from '../db/repositories/requestsRepository.js';
import { staffRepository, type TrainerRow } from '../db/repositories/staffRepository.js';
import { LOCATION_SLUGS, requestStatus } from '../db/schema/schema.js';
import type { Tx } from '../db/tx.js';
import { boardTrainPriceCentsForLengthWeeks } from '../lib/boardTrainPricing.js';
import { ApiError } from '../lib/errors.js';
import { assertNotRanOut, stampOnMoveSuggestion } from '../lib/requestClock.js';
import { assertOpenedOn } from '../lib/requestRevision.js';
import { isGone, moveBookingInTx, moveGone } from '../lib/moveBooking.js';
import {
  NO_LESSON_ADDRESS,
  lessonAddressBodySchema,
  lessonAddressColumnsOf,
  normalizeLessonAddress,
  sameLessonAddress,
  type LessonAddressColumns,
} from '../lib/lessonAddress.js';
import { checkBookingGates } from '../lib/bookingGatePreCheck.js';
import { assertPriceShown } from '../lib/lessonPrice.js';
import { enqueueApprovalNotice } from '../lib/enqueueApprovalNotice.js';
import { enqueueBookingReminders } from '../lib/enqueueBookingReminders.js';
import { insertBookingWithGateMapping } from '../lib/insertBookingWithGateMapping.js';
import { pgEnumTuple } from '../lib/pgEnumTuple.js';
import { pgTimestampToDate } from '../lib/pgTimestamp.js';
import {
  BOARD_TRAIN_WEEKS,
  assertHandBackLaterDay,
  assertNoRemovedDog,
  assertNoStayOverlap,
  isRequestService,
  lockRequestDogs,
  namedTrainer,
  noteOrNone,
  trainerServes,
  type RequestServiceCategory,
} from '../lib/requestServices.js';
import {
  boardTrainApprovedNotice,
  boardTrainSuggestedNotice,
  boardTrainTakenBackNotice,
  boardingBookedNotice,
  lessonBookedNotice,
  lessonMovedNotice,
  lessonSuggestedNotice,
  lessonTakenBackNotice,
  moveDeclinedNotice,
  moveSuggestedNotice,
  requestDeclinedNotice,
  type RequestNotice,
} from '../lib/requestNotices.js';
import { assertDatesWithinWindow } from '../lib/requestWindow.js';
import { DEFAULT_LESSON_MINUTES, assertTrainerFree } from '../lib/trainerSchedule.js';
import { groupRequestDogs, type PendingRequestWire } from '../lib/requestWire.js';
import { wireOneRequest } from '../lib/wireOneRequest.js';
import { sortRequestsBySubmittedAt } from '../lib/wireManyRequests.js';
import { wireStaffRequests } from '../lib/wireStaffRequests.js';
import type { LocationKey } from '../lib/bookingWire.js';
import { uuidId } from '../lib/uuidId.js';
import { parseOrThrow } from '../lib/zodIssues.js';

/**
 * `POST /staff/requests/:id/approve`, `/counter` and `/deny` `[staff]` — the Day-19
 * staff-portal verb 1 family: what the school answers a request with. The owner-side request CRUD lives in
 * `routes/requests.ts`; the URL surface here is structurally distinct
 * (`/staff/requests/*`) and the principal narrows differently
 * (`requireStaff` instead of `requireOwner`). Same shape decision Day-11
 * made for `routes/enrollments.ts` vs `routes/bookings.ts`.
 *
 * From 9.0.0 (plan unit P49; design request-services-v1 §2.2 A3, A7, A13; her 413,
 * 414): nothing is booked until staff approve. A private lesson is booked when staff
 * confirm one of her times; a Board & Train when staff approve dates and a trainer and
 * the family says yes (`routes/requestConfirm.ts`). From 9.3.0-pre.3 (her #55, #98, #103)
 * staff may suggest their own time, place or dates instead (the counter), and her yes books
 * that. No arm moves money: the bill after the service is plan unit P51's. Every answer is
 * told to her once, in `lib/requestNotices.ts`' words.
 *
 * Approve transaction (DATA-CONTRACT §C.1 Model 3, schema.sql ~line 1307):
 *
 *   withMutation(staff principal) opens; withActor stamps app.actor
 *     1. lockById on pending_requests (row lock — concurrent approves, her edit, her
 *        Withdraw and her yes on the same request serialize here).
 *     2. assert exists + live — else 404.
 *     3. assert status='submitted' — else 409 `conflict` (idempotency
 *        catches replay; explicit state guard catches state-race).
 *     4. branch on category:
 *          board-and-train: one of her starts, a pick-up on a later Chicago day, a live
 *            eligible trainer (the one she named, if any), length 2 → the dog locks → no
 *            dog removed, no dog's stay overlapping (design § 14, A1) → the four approved
 *            fields stored (M5.21), the request parked at 'approved-awaiting-payment'
 *            (waiting for her yes; nothing is paid), her `request-approved` notice queued.
 *            NO booking: her yes inserts it.
 *          private-lesson: one of her times, in the future, a live priced trainer (the
 *            one she named unless "anyone") → no dog removed → the trainer's lock (it refuses
 *            nothing: staff may book over her lesson) → gate pre-check → INSERT booking with
 *            the trainer, length and quote (that trainer's price now) → markConverted →
 *            'booking-confirmed' naming time, trainer and price, paid after.
 *          boarding: unchanged but for A1 — the dog locks (so a Board & Train's yes cannot
 *            read past this stay) → no dog removed → gate pre-check → INSERT booking (+
 *            booking_dogs) + stay window → markConverted → 'booking-confirmed'.
 *          any other category: 409 `conflict`, nothing written. Only a
 *            day-school or day-care row from before M2.17 could reach this
 *            (wire 3.0.0; DECISIONS 118(a)); it stays `submitted`, and deny
 *            still works on it.
 *     5. re-read + emit the updated PendingRequestWire.
 *
 * Gate pre-check uses the shared `lib/bookingGatePreCheck.ts` (rule-of-
 * three with Day-10 + Day-11), so a PL request whose owner's vaccine
 * lapsed between submission and approval surfaces the same typed 422
 * the booking flow would have. Gates fire on the booking insert path:
 * here for a lesson or boarding, at her yes for a Board & Train.
 *
 * The approve and the yes do not read `offerings`: the switch stops new requests only,
 * so an approval in flight stands when a service is switched off (DECISIONS 463(3)).
 *
 * Counter transaction: lockById → assert 'submitted' or 'approved-awaiting-payment' → a
 * lesson: ahead and inside the horizon, the trainer per the approve's rule, her lock, and she
 * teaches nothing then (409 `trainer_unavailable`); a Board & Train: the approve's other rules; on a
 * 'submitted' request, not one of her own times (a lesson's, unless it names another place) →
 * every term stored over the last ones, with a later `countered_at` → her notice queued. NO booking.
 *
 * Deny transaction: lockById → assert 'submitted', or 'approved-awaiting-payment' (the portal's
 * **Take back**, 9.0.0, A13) → markCancelled with `closed_by: 'school'`, the reason as the
 * school's note, and `approvedByStaffId` (what an older app infers a decline from) → her notice
 * queued. A taken-back row keeps its approved terms.
 */

const LOCATION_KEYS = LOCATION_SLUGS;
const REQUEST_STATUS_VALUES = pgEnumTuple(requestStatus);
const uuidParamSchema = z.object({ id: uuidId() });
const statusQuerySchema = z.object({ status: z.enum(REQUEST_STATUS_VALUES).optional() });

const isoDateTimeSchema = z.string().datetime({ offset: true });

/**
 * Approve body — flat and fully optional; which keys a category requires is checked
 * against the locked request's category (`validateLessonApproval`,
 * `validateBoardTrainApproval`, `validateBoardingApproval`). The request's category isn't
 * known until the locked row is read, so a Zod discriminated union on the body alone
 * wouldn't help. Zod bounds only what a hostile body could send: an instant, a uuid, and
 * `duration_minutes` 15..240 (a guard, not a lesson-length rule; notes mechanic 5).
 */
const approveBodySchema = z
  .object({
    scheduled_at: isoDateTimeSchema.optional(),
    pickup_at: isoDateTimeSchema.optional(),
    location: z.enum(LOCATION_KEYS).optional(),
    notes: z.string().max(2000).optional(),
    trainer_staff_id: uuidId().optional(),
    dropoff_at: isoDateTimeSchema.optional(),
    duration_minutes: z.number().int().min(15).max(240).optional(),
    // 9.3.0-pre.19 (O-REQ-EDIT-ORDER): the request's when this was opened.
    revision: z.number().int().nonnegative().optional(),
    // 9.3.0-pre.19 (O-REQ-EDIT-ORDER): the lesson price the desk showed; a lesson only.
    quoted_price_cents: z.number().int().positive().optional(),
  })
  .strict();

type ApproveBody = z.infer<typeof approveBodySchema>;

/** §5.1.3 pin — see `PostBookingsBodyConformance` in `routes/bookings.ts`. */
export type PostStaffRequestsApproveBodyConformance = Expect<
  Equal<z.input<typeof approveBodySchema>, PostStaffRequestsApproveRequest>
>;

/**
 * Counter body (9.3.0-pre.3) — flat like the approve's, with the same bounds; the locked
 * request's category decides which keys apply.
 */
const counterBodySchema = z
  .object({
    scheduled_at: isoDateTimeSchema.optional(),
    duration_minutes: z.number().int().min(15).max(240).optional(),
    location: z.enum(LOCATION_KEYS).optional(),
    lesson_address: lessonAddressBodySchema.optional(),
    dropoff_at: isoDateTimeSchema.optional(),
    pickup_at: isoDateTimeSchema.optional(),
    trainer_staff_id: uuidId().optional(),
    notes: z.string().max(2000).optional(),
    // 9.3.0-pre.19 (O-REQ-EDIT-ORDER): the request's when this was opened.
    revision: z.number().int().nonnegative().optional(),
  })
  .strict();

type CounterBody = z.infer<typeof counterBodySchema>;

/** §5.1.3 pin. */
export type PostStaffRequestsCounterBodyConformance = Expect<
  Equal<z.input<typeof counterBodySchema>, PostStaffRequestsCounterRequest>
>;

/** `reason` is kept as the request's `staff_note` and told to the family (9.3.0-pre.3; it was
 *  dropped before: DISCREPANCIES NOTE-5). */
const denyBodySchema = z
  .object({
    reason: z.string().max(500).optional(),
    // 9.3.0-pre.19 (O-REQ-EDIT-ORDER): the request's when this was opened.
    revision: z.number().int().nonnegative().optional(),
  })
  .strict();

/** §5.1.3 pin. */
export type PostStaffRequestsDenyBodyConformance = Expect<
  Equal<z.input<typeof denyBodySchema>, PostStaffRequestsDenyRequest>
>;

export interface StaffRequestsRouteOptions extends AuthRouteOptions {
  /**
   * Injectable clock (9.0.0): a lesson is confirmed, and a Board & Train's drop-off
   * approved, only at an instant still ahead of it (DECISIONS 463(1)). Contract tests
   * inject the fixture clock. Default = `() => new Date()`.
   */
  now?: () => Date;
}

export function registerStaffRequestsRoute(
  app: FastifyInstance,
  opts: StaffRequestsRouteOptions = {},
): void {
  const authHook = resolveAuthHook(opts);
  const nowFactory = opts.now ?? ((): Date => new Date());

  // --- GET /staff/requests?status= ----------------------------------------
  //
  // Day-19 staff-portal queue (verb-1 read). Cross-owner by design —
  // `requireStaff` gates the route, so every owner's live requests are
  // visible. The portal passes `?status=submitted` to triage the
  // approve/deny queue; status is optional (omitted → all live).
  // Newest-submitted first, mirroring the owner-side GET /requests sort.
  // From 9.0.0 each row is a `StaffRequestWire` (A7): the names the portal prints.
  app.get(
    '/staff/requests',
    { preHandler: [authHook] },
    async (request): Promise<StaffRequestWire[]> => {
      const principal = requirePrincipal(request);
      requireStaff(principal, 'read the staff request queue');
      const { status } = parseStatusQuery(request.query);
      // Item 103 Slice 2: `?status=` and every row read at the standing, on one clock.
      const now = nowFactory();
      const rows = await requestsRepository.findLive(status, now);
      const sorted = sortRequestsBySubmittedAt(rows, 'desc');
      return wireStaffRequests(sorted, now);
    },
  );

  // --- POST /staff/requests/:id/approve -----------------------------------
  app.post(
    '/staff/requests/:id/approve',
    { preHandler: [authHook] },
    async (request, reply): Promise<PendingRequestWire> => {
      const principal = requirePrincipal(request);
      requireStaff(principal, 'approve pending requests');
      const { id } = parseUuidParam(request.params);
      const idempotencyKey = requireIdempotencyKey(request.headers['idempotency-key']);
      const body = parseOrThrow(approveBodySchema, request.body ?? {}, 'body');

      const outcome = await withMutation<PendingRequestWire>(
        {
          principal,
          idempotencyKey,
          endpoint: 'POST /staff/requests/:id/approve',
          requestHash: hashRequestBody({ id, ...body }),
          // Request reads aren't cached, and no arm here moves credits or
          // day-program capacity.
          keysToInvalidate: () => [],
        },
        async (tx) => {
          // 1. Row-lock the pending_request — serializes concurrent
          //    approve attempts. Returns undefined if the id doesn't
          //    exist.
          const row = await requestsRepository.lockById(tx, id);
          if (row === undefined || row.expiredAt !== null) {
            throw new ApiError('not_found', `pending request ${id} not found`);
          }
          // Item 103 Slice 2: one past its `reply_by` ran out, ticked or not (409).
          const now = nowFactory();
          assertNotRanOut(row, now);
          // O-REQ-EDIT-ORDER: changed since the desk opened it (409 `stale_revision`).
          assertOpenedOn(row, body.revision);
          if (row.status !== 'submitted') {
            throw new ApiError(
              'conflict',
              `pending request ${id} is ${row.status} and cannot be approved`,
            );
          }

          // 2. Branch on category.
          if (row.category === 'board-and-train') {
            // Staff approve dates and a trainer; nothing is booked until her yes.
            const approval = await validateBoardTrainTerms(tx, body, row, now, 'approve');
            // A1: the dogs' locks, then a removed dog, then another stay (design § 14).
            const dogIds = await readRequestDogIds(tx, id);
            await lockRequestDogs(tx, dogIds.allDogIds);
            await assertNoRemovedDog(tx, dogIds.allDogIds, 'approve');
            await assertNoStayOverlap(tx, {
              dogIds: dogIds.allDogIds,
              dropoffAt: approval.dropoffAt,
              pickupAt: approval.pickupAt,
              at: 'approve',
            });
            await requestsRepository.markApprovedAwaitingPayment(tx, id, {
              approvedByStaffId: principal.staffId,
              trainerStaffId: approval.trainer.id,
              dropoffAt: approval.dropoffAt,
              pickupAt: approval.pickupAt,
              priceCents: approval.priceCents,
              staffNote: noteOrNone(body.notes),
              // She may still have an earlier approval open, and its yes names nothing: this one
              // must be named, or that yes would book these dates. A lesson has no such gap: its
              // approve books it, and nothing waits for a yes.
              counteredAt: row.noticeSeq > 0 ? nextCounteredAt(row, now) : null,
            });
            const notice = boardTrainApprovedNotice({
              requestId: id,
              trainer: approval.trainer.name,
              dogNames: await namesInOrder(tx, dogIds),
              dropoffAt: approval.dropoffAt,
              pickupAt: approval.pickupAt,
            });
            await tell(tx, row, now, notice);
          } else if (row.category === 'private-lesson') {
            // Staff confirm one of her times, and that books it.
            const lesson = await validateLessonApproval(tx, body, row, now);
            const quotedPriceCents = lesson.trainer.lessonPriceCents as number;
            // O-REQ-EDIT-ORDER: booked only at the price the desk showed: a move's is its own.
            assertPriceShown(
              lesson.trainer.id,
              row.reschedulesBookingId !== null ? (row.movePriceCents as number) : quotedPriceCents,
              body.quoted_price_cents,
            );
            // #103: it refuses nothing new (a clash is the portal's warning, and staff may book
            // over it), but a suggestion or a yes judging this hour now waits for it.
            await lockTrainer(tx, lesson.trainer.id);
            // A1.2: a removed dog (a lesson sits inside a day: no stay guard, no dog lock).
            const dogIds = await readRequestDogIds(tx, id);
            await assertNoRemovedDog(tx, dogIds.allDogIds, 'approve');
            if (row.reschedulesBookingId !== null) {
              // Item 103 Slice 2: the accept of a move (C3 above, C5 in the core). It books over a
              // clash, as every approve does, at the move's price and the old lesson's trainer;
              // its length is the body's, else the lesson's, else 60 (F6). Row 11 tells her.
              const priceCents = row.movePriceCents as number;
              await moveBookingInTx(tx, {
                request: row,
                now,
                log: request.log,
                reader: 'staff',
                book: (old) =>
                  bookOnApproval(tx, row, dogIds, {
                    scheduledAt: lesson.scheduledAt,
                    location: lesson.location,
                    notes: lesson.notes,
                    trainerStaffId: old.trainerStaffId as string,
                    durationMinutes:
                      body.duration_minutes ?? old.durationMinutes ?? DEFAULT_LESSON_MINUTES,
                    quotedPriceCents: priceCents,
                    approvedByStaffId: principal.staffId,
                    now,
                    notice: (bookingId) =>
                      lessonMovedNotice({
                        bookingId,
                        trainer: lesson.trainer.name,
                        at: lesson.scheduledAt,
                      }),
                  }),
              });
            } else await bookOnApproval(tx, row, dogIds, {
              scheduledAt: lesson.scheduledAt,
              location: lesson.location,
              notes: lesson.notes,
              trainerStaffId: lesson.trainer.id,
              durationMinutes: lesson.durationMinutes,
              quotedPriceCents,
              approvedByStaffId: principal.staffId,
              now,
              notice: (bookingId) =>
                lessonBookedNotice({
                  bookingId,
                  at: lesson.scheduledAt,
                  trainer: lesson.trainer.name,
                  priceCents: quotedPriceCents,
                }),
            });
          } else if (row.category === 'boarding') {
            const stay = validateBoardingApproval(body, row);
            // A1: the dogs' locks before the INSERT (no new refusal), and a removed dog.
            const dogIds = await readRequestDogIds(tx, id);
            await lockRequestDogs(tx, dogIds.allDogIds);
            await assertNoRemovedDog(tx, dogIds.allDogIds, 'approve');
            await bookOnApproval(tx, row, dogIds, {
              scheduledAt: stay.scheduledAt,
              location: stay.location,
              notes: stay.notes,
              stayPickupAt: stay.pickupAt,
              approvedByStaffId: principal.staffId,
              now,
              notice: (bookingId) =>
                boardingBookedNotice({ bookingId, startsAt: stay.scheduledAt }),
            });
          } else {
            // A day program books and pays at POST /bookings, and staff
            // approval moves no money (R1, PAY-16), so a surviving row has
            // nothing to convert into. Falling through to the arm above would
            // book it with no credit and no charge.
            throw new ApiError(
              'conflict',
              `pending request ${id} is ${row.category} and cannot be approved`,
            );
          }

          // 3. Re-read + emit the updated PendingRequest wire shape.
          const updated = await requestsRepository.findFullByIdInTx(tx, id);
          if (updated === undefined) {
            throw new Error(`approve ${id}: row vanished before re-fetch`);
          }
          // A staff read (her #45): a closed request's place is not in it.
          const wire = await wireOneRequest(tx, updated, 'staff', now);
          return { status: 200, body: wire };
        },
      );

      reply.code(outcome.status);
      return outcome.body;
    },
  );

  // --- POST /staff/requests/:id/counter -----------------------------------
  //
  // Staff suggest their own time, place or dates (9.3.0-pre.3; her #55, #98, #103). It books
  // nothing and moves $0: the request waits for the family's yes, which names this suggestion
  // (`countered_at`). It replaces an earlier suggestion, or an approval she has not answered.
  app.post(
    '/staff/requests/:id/counter',
    { preHandler: [authHook] },
    async (request): Promise<PendingRequestWire> => {
      const principal = requirePrincipal(request);
      requireStaff(principal, 'suggest terms on pending requests');
      const { id } = parseUuidParam(request.params);
      const idempotencyKey = requireIdempotencyKey(request.headers['idempotency-key']);
      const body = parseOrThrow(counterBodySchema, request.body ?? {}, 'body');

      const outcome = await withMutation<PendingRequestWire>(
        {
          principal,
          idempotencyKey,
          endpoint: 'POST /staff/requests/:id/counter',
          requestHash: hashRequestBody({ id, ...body }),
          keysToInvalidate: () => [],
        },
        async (tx) => {
          const row = await requestsRepository.lockById(tx, id);
          if (row === undefined || row.expiredAt !== null) {
            throw new ApiError('not_found', `pending request ${id} not found`);
          }
          // Item 103 Slice 2: one past its `reply_by` ran out, ticked or not (409).
          const now = nowFactory();
          assertNotRanOut(row, now);
          // O-REQ-EDIT-ORDER: changed since the desk opened it (409 `stale_revision`).
          assertOpenedOn(row, body.revision);
          if (row.status !== 'submitted' && row.status !== 'approved-awaiting-payment') {
            throw new ApiError(
              'conflict',
              `pending request ${id} is ${row.status} and cannot be answered`,
            );
          }
          if (!isRequestService(row.category)) {
            refuse(`a ${row.category} request takes no suggestion`);
          }
          const dogIds = await readRequestDogIds(tx, id);
          const dogNames = await namesInOrder(tx, dogIds);
          const stored = {
            counteredAt: nextCounteredAt(row, now),
            approvedByStaffId: principal.staffId,
            staffNote: noteOrNone(body.notes),
          };

          let notice: RequestNotice;
          if (row.category === 'private-lesson') {
            const lesson = await validateLessonSuggestion(tx, body, row, now);
            await assertNoRemovedDog(tx, dogIds.allDogIds, 'suggest');
            await lockTrainer(tx, lesson.trainer.id);
            // Item 103 Slice 2: a move's lesson, `FOR SHARE` after `trainer:` (W1). Gone: 409, and
            // nothing is written. Its own hour never holds the suggestion (`excludeBookingId`).
            const moved = row.reschedulesBookingId === null ? undefined : await movedLesson(tx, row.reschedulesBookingId);
            const durationMinutes =
              moved === undefined
                ? lesson.durationMinutes
                : (body.duration_minutes ?? moved.durationMinutes ?? DEFAULT_LESSON_MINUTES);
            await assertTrainerFree(tx, {
              trainer: lesson.trainer,
              start: lesson.scheduledAt,
              durationMinutes,
              reader: 'staff',
              ...(moved !== undefined ? { excludeBookingId: moved.id } : {}),
            });
            const movedStart = moved === undefined ? undefined : pgTimestampToDate(moved.scheduledAt);
            await requestsRepository.markCountered(tx, id, {
              ...stored,
              trainerStaffId: lesson.trainer.id,
              // A move keeps its price (C4); an ordinary lesson takes the trainer's price now.
              priceCents:
                moved === undefined ? (lesson.trainer.lessonPriceCents as number) : (row.movePriceCents as number),
              // Item 103 Slice 2 (R5.1.5 rows 6, 7): a suggestion on an ordinary lesson has no
              // clock; one on a move closes at the earlier of its lesson's and the suggested start.
              replyBy:
                movedStart === undefined
                  ? null
                  : stampOnMoveSuggestion({ movedStart, suggestedStart: lesson.scheduledAt }),
              terms: { kind: 'lesson', ...lesson, durationMinutes },
            });
            notice =
              movedStart === undefined
                ? lessonSuggestedNotice({
                    requestId: id,
                    trainer: lesson.trainer.name,
                    dogNames,
                    at: lesson.scheduledAt,
                    herTime: lesson.herTime,
                    place: lesson.address.lessonAddressLine1,
                  })
                : moveSuggestedNotice({
                    requestId: id,
                    trainer: lesson.trainer.name,
                    dogNames,
                    from: movedStart,
                    at: lesson.scheduledAt,
                  });
          } else {
            const stay = await validateBoardTrainTerms(tx, body, row, now, 'suggest');
            await lockRequestDogs(tx, dogIds.allDogIds);
            await assertNoRemovedDog(tx, dogIds.allDogIds, 'suggest');
            await assertNoStayOverlap(tx, {
              dogIds: dogIds.allDogIds,
              dropoffAt: stay.dropoffAt,
              pickupAt: stay.pickupAt,
              at: 'suggest',
            });
            await requestsRepository.markCountered(tx, id, {
              ...stored,
              trainerStaffId: stay.trainer.id,
              priceCents: stay.priceCents,
              replyBy: null,
              terms: { kind: 'stay', dropoffAt: stay.dropoffAt, pickupAt: stay.pickupAt },
            });
            notice = boardTrainSuggestedNotice({
              requestId: id,
              trainer: stay.trainer.name,
              dogNames,
              dropoffAt: stay.dropoffAt,
              pickupAt: stay.pickupAt,
            });
          }
          await tell(tx, row, now, notice);

          const updated = await requestsRepository.findFullByIdInTx(tx, id);
          if (updated === undefined) {
            throw new Error(`counter ${id}: row vanished before re-fetch`);
          }
          return { status: 200, body: await wireOneRequest(tx, updated, 'staff', now) };
        },
      );
      return outcome.body;
    },
  );

  // --- POST /staff/requests/:id/deny --------------------------------------
  //
  // Staff portal denial. Sets status='cancelled' (the enum has no
  // 'denied' state) with `closed_by: 'school'`. From 9.0.0 it also takes
  // back an answer waiting on her yes (A13; a suggestion too, 9.3.0-pre.3), under the lock
  // her yes takes. The reason is kept as the school's note, and she is told (#103).
  app.post(
    '/staff/requests/:id/deny',
    { preHandler: [authHook] },
    async (request): Promise<PendingRequestWire> => {
      const principal = requirePrincipal(request);
      requireStaff(principal, 'deny pending requests');
      const { id } = parseUuidParam(request.params);
      const idempotencyKey = requireIdempotencyKey(request.headers['idempotency-key']);
      const body = parseOrThrow(denyBodySchema, request.body ?? {}, 'body');

      const outcome = await withMutation<PendingRequestWire>(
        {
          principal,
          idempotencyKey,
          endpoint: 'POST /staff/requests/:id/deny',
          requestHash: hashRequestBody({ id, ...body }),
          keysToInvalidate: () => [],
        },
        async (tx) => {
          const row = await requestsRepository.lockById(tx, id);
          if (row === undefined || row.expiredAt !== null) {
            throw new ApiError('not_found', `pending request ${id} not found`);
          }
          // Item 103 Slice 2: one past its `reply_by` ran out, ticked or not (409).
          const now = nowFactory();
          assertNotRanOut(row, now);
          // O-REQ-EDIT-ORDER: changed since the desk opened it (409 `stale_revision`).
          assertOpenedOn(row, body.revision);
          const takeBack = row.status === 'approved-awaiting-payment';
          if (row.status !== 'submitted' && !takeBack) {
            throw new ApiError(
              'conflict',
              `pending request ${id} is ${row.status} and cannot be denied`,
            );
          }

          const reason = noteOrNone(body.reason);
          // Item 103 Slice 2 (R5.1.4, R5.1.5): a move's lesson, `FOR SHARE`. Gone: the move closes
          // by who cancelled it, the staffer and reason kept, with no notice. Live: row 13.
          const lesson =
            row.reschedulesBookingId === null
              ? undefined
              : await bookingsRepository.lockByIdForShare(tx, row.reschedulesBookingId);
          if (row.reschedulesBookingId !== null && (lesson === 'held' || isGone(lesson))) {
            const cancelledBy = lesson === 'held' || lesson === undefined ? null : lesson.cancelledBy;
            await requestsRepository.closeGoneMove(tx, id, {
              closedBy: cancelledBy === 'owner' ? 'family' : 'school',
              approvedByStaffId: principal.staffId,
              staffNote: reason,
            });
          } else {
            await requestsRepository.markCancelled(tx, id, {
              closedBy: 'school',
              approvedByStaffId: principal.staffId,
              staffNote: reason,
            });
            const dogNames = await namesInOrder(tx, await readRequestDogIds(tx, id));
            await tell(
              tx,
              row,
              now,
              lesson !== undefined && lesson !== 'held'
                ? moveDeclinedNotice({
                    requestId: id,
                    dogNames,
                    from: pgTimestampToDate(lesson.scheduledAt),
                    reason,
                  })
                : closedNotice(row, takeBack, dogNames, reason),
            );
          }

          const updated = await requestsRepository.findFullByIdInTx(tx, id);
          if (updated === undefined) {
            throw new Error(`deny ${id}: row vanished before re-fetch`);
          }
          // A staff read (her #45): a closed request's place is not in it.
          const wire = await wireOneRequest(tx, updated, 'staff', now);
          return { status: 200, body: wire };
        },
      );
      return outcome.body;
    },
  );
}

// ---- body validation -------------------------------------------------

function refuse(message: string): never {
  throw new ApiError('invalid_payload', message);
}

/** The school's two answers that name terms: approve one of hers, or suggest its own. */
type Answer = 'approve' | 'suggest';

/** "… when {this} a private-lesson request". */
const ANSWERING: Record<Answer, string> = { approve: 'approving', suggest: 'suggesting terms on' };

type AnswerBody = ApproveBody & CounterBody;

/** Refuse each key a category does not take (9.0.0, A3; notes mechanic 4). */
function refuseKeys(
  body: AnswerBody,
  keys: readonly (keyof AnswerBody)[],
  category: string,
  why: string,
  answer: Answer = 'approve',
): void {
  for (const key of keys) {
    if (body[key] !== undefined) {
      refuse(`${key} is not taken when ${ANSWERING[answer]} a ${category} request: ${why}`);
    }
  }
}

/** Whether `at` is one of her own `preferred_dates` (the same instant). */
async function isOneOfHerTimes(tx: Tx, requestId: string, at: Date): Promise<boolean> {
  const dates = await requestsRepository.findPreferredDatesByRequestIds([requestId], tx);
  return dates.some((d) => pgTimestampToDate(d.preferredAt).getTime() === at.getTime());
}

/**
 * The instant staff approve is one of her own times and still ahead (at or before now is
 * 422, DECISIONS 463(1)). One of the school's own is a suggestion (the counter).
 */
async function assertOneOfHerTimes(
  tx: Tx,
  requestId: string,
  key: 'scheduled_at' | 'dropoff_at',
  at: Date,
  now: Date,
): Promise<void> {
  if (!(await isOneOfHerTimes(tx, requestId, at))) {
    refuse(`${key} must be one of the family's preferred_dates`);
  }
  if (at.getTime() <= now.getTime()) {
    throw new ApiError(
      'invalid_payload',
      `${key} ${at.toISOString()} has already passed; approve a time still ahead`,
      { kind: 'date_passed', field: key, at: at.toISOString() },
    );
  }
}

/**
 * The trainer staff chose serves this service now (live, with a lesson price or Board &
 * Train eligibility), and is the one she named unless she chose "anyone" (`'any'`, none,
 * or a value naming no staff row; notes R2). Her named trainer binds (PL-08): the price
 * is per trainer, so another would change her price without her yes. A named trainer
 * since expired or unpriced fails the first check: staff ask her to edit, or deny (R1).
 * The row is read `FOR SHARE`, so a roster run cannot change it before this commits.
 */
async function assertTrainer(
  tx: Tx,
  body: Pick<AnswerBody, 'trainer_staff_id'>,
  row: PendingRequestFullRow,
  category: RequestServiceCategory,
  answer: Answer = 'approve',
): Promise<TrainerRow> {
  if (body.trainer_staff_id === undefined) {
    refuse(`trainer_staff_id is required when ${ANSWERING[answer]} a ${category} request`);
  }
  const trainer = await staffRepository.findTrainer(tx, body.trainer_staff_id, { lock: true });
  if (trainer === undefined || !trainerServes(trainer, category)) {
    refuse(
      category === 'private-lesson'
        ? 'trainer_staff_id must be a live staffer with a lesson price'
        : 'trainer_staff_id must be a live staffer who takes Board & Train',
    );
  }
  const named = await namedTrainer(tx, row.staffPreference);
  if (named !== undefined && named.id !== trainer.id) {
    // Fable b1 N1: when she no longer serves, approving with her is refused above, so the
    // sentence must not send staff there.
    const withHer =
      answer === 'approve'
        ? 'approve'
        : category === 'private-lesson'
          ? 'suggest a time'
          : 'suggest dates';
    refuse(
      trainerServes(named, category)
        ? `this family asked for ${named.name}: ${withHer} with ${named.name}, or ask them to edit the request`
        : `this family asked for ${named.name}, who no longer takes ${category === 'private-lesson' ? 'lessons' : 'Board & Train'}: ask them to edit the request, or deny it`,
    );
  }
  return trainer;
}

/**
 * Item 103 Slice 2, C3 and C4 (R4.1): the accept or the suggestion of a move names the lesson's
 * own trainer, who still teaches lessons at a price. Read `FOR SHARE`, as `assertTrainer` reads.
 */
async function assertMoveTrainer(
  tx: Tx,
  body: Pick<AnswerBody, 'trainer_staff_id'>,
  row: PendingRequestFullRow,
  answer: Answer,
): Promise<TrainerRow> {
  if (body.trainer_staff_id === undefined) {
    refuse(`trainer_staff_id is required when ${ANSWERING[answer]} a private-lesson request`);
  }
  const kept = await staffRepository.findTrainer(tx, row.staffPreference ?? '', { lock: true });
  if (kept === undefined || !trainerServes(kept, 'private-lesson')) {
    refuse(
      `${kept?.name ?? 'This trainer'} no longer teaches private lessons. Decline this move: the lesson stays as booked.`,
    );
  }
  if (body.trainer_staff_id.toLowerCase() !== kept.id.toLowerCase()) {
    refuse(`This moves a lesson with ${kept.name}, so only ${kept.name} can take it.`);
  }
  return kept;
}

/** A suggestion on a move: its lesson `FOR SHARE`, or 409 `RequestMoveGoneDetails` (W1). */
async function movedLesson(tx: Tx, bookingId: string) {
  const lesson = await bookingsRepository.lockByIdForShare(tx, bookingId);
  if (lesson === 'held' || lesson === undefined || isGone(lesson)) {
    throw moveGone(bookingId, 'The lesson this would move was cancelled.');
  }
  return lesson;
}

interface LessonApproval {
  scheduledAt: Date;
  location: LocationKey;
  notes: string | null;
  trainer: TrainerRow;
  durationMinutes: number;
}

/**
 * Private lesson (9.0.0, A3): `scheduled_at` one of her times and ahead, `location`
 * required (the portal pre-fills her home campus; the server does not default it, notes
 * R3), a priced `trainer_staff_id` per `assertTrainer`, `duration_minutes` defaulting to
 * 60. `pickup_at` and `dropoff_at` are a stay's, refused here.
 */
async function validateLessonApproval(
  tx: Tx,
  body: ApproveBody,
  row: PendingRequestFullRow,
  now: Date,
): Promise<LessonApproval> {
  refuseKeys(body, ['pickup_at', 'dropoff_at'], 'private-lesson', 'a lesson has no stay window');
  if (body.scheduled_at === undefined) {
    refuse('scheduled_at is required when approving a private-lesson or boarding request');
  }
  const scheduledAt = new Date(body.scheduled_at);
  await assertOneOfHerTimes(tx, row.id, 'scheduled_at', scheduledAt, now);
  if (body.location === undefined) {
    refuse('location is required when approving a request');
  }
  const trainer =
    row.reschedulesBookingId !== null
      ? await assertMoveTrainer(tx, body, row, 'approve')
      : await assertTrainer(tx, body, row, 'private-lesson');
  return {
    scheduledAt,
    location: body.location,
    notes: body.notes ?? null,
    trainer,
    durationMinutes: body.duration_minutes ?? DEFAULT_LESSON_MINUTES,
  };
}

interface LessonSuggestion {
  scheduledAt: Date;
  location: LocationKey;
  trainer: TrainerRow;
  durationMinutes: number;
  /** The place staff suggest; none: hers stands. */
  address: LessonAddressColumns;
  /** `scheduledAt` is one of the times she sent, so only the place is new. */
  herTime: boolean;
}

/**
 * A private lesson on the school's own terms (9.3.0-pre.3; her #55, #98): `scheduled_at` ahead and
 * inside the horizon, `location` required, a priced trainer per `assertTrainer`. While nobody has
 * answered, one of her own times needs a place with it: her own time at her own place is an approve.
 * Once an answer waits for her the approve is closed, so the correction is taken here. Her own
 * place, sent back, is no place (r6 L3), so her home is never relabelled a public spot.
 */
async function validateLessonSuggestion(
  tx: Tx,
  body: CounterBody,
  row: PendingRequestFullRow,
  now: Date,
): Promise<LessonSuggestion> {
  refuseKeys(
    body,
    ['pickup_at', 'dropoff_at'],
    'private-lesson',
    'a lesson has no stay window',
    'suggest',
  );
  if (body.scheduled_at === undefined) {
    refuse('scheduled_at is required when suggesting terms on a private-lesson request');
  }
  const sent =
    body.lesson_address === undefined ? NO_LESSON_ADDRESS : normalizeLessonAddress(body.lesson_address);
  const address = sameLessonAddress(sent, lessonAddressColumnsOf(row)) ? NO_LESSON_ADDRESS : sent;
  const scheduledAt = new Date(body.scheduled_at);
  await assertDatesWithinWindow(tx, 'scheduled_at', [body.scheduled_at], now);
  const herTime = await isOneOfHerTimes(tx, row.id, scheduledAt);
  if (row.status === 'submitted' && herTime && address.lessonAddressLine1 === null) {
    refuse(
      "scheduled_at is one of the family's own times: confirm it instead, or suggest another place with it",
    );
  }
  if (body.location === undefined) {
    refuse('location is required when suggesting terms on a private-lesson request');
  }
  return {
    scheduledAt,
    location: body.location,
    trainer:
      row.reschedulesBookingId !== null
        ? await assertMoveTrainer(tx, body, row, 'suggest')
        : await assertTrainer(tx, body, row, 'private-lesson', 'suggest'),
    durationMinutes: body.duration_minutes ?? DEFAULT_LESSON_MINUTES,
    address,
    herTime,
  };
}

/**
 * When this answer was given: now, or a millisecond after the one it replaces, so her yes can name
 * exactly one (#55 r2 L5). Under the row lock.
 */
function nextCounteredAt(row: PendingRequestFullRow, now: Date): Date {
  if (row.counteredAt === null) return now;
  return new Date(Math.max(now.getTime(), pgTimestampToDate(row.counteredAt).getTime() + 1));
}

interface BoardTrainTerms {
  dropoffAt: Date;
  pickupAt: Date;
  trainer: TrainerRow;
  priceCents: number;
}

/**
 * Board & Train (9.0.0, A3): `dropoff_at` ahead, and one of her starts when approved, or when
 * suggested none of them unless an answer already waits for her (9.3.0-pre.3); `pickup_at` after it
 * and on a later Chicago day (at least one night, design § 14 A1 item 3; the cue transfer session),
 * an eligible `trainer_staff_id` per `assertTrainer`, and the two-week program. A lesson's keys are
 * refused: nothing stores them, because the stay starts at `dropoff_at`, at her home campus, from
 * her yes.
 */
async function validateBoardTrainTerms(
  tx: Tx,
  body: AnswerBody,
  row: PendingRequestFullRow,
  now: Date,
  answer: Answer,
): Promise<BoardTrainTerms> {
  refuseKeys(
    body,
    ['quoted_price_cents'],
    'board-and-train',
    "its price is the two-week program's",
    answer,
  );
  refuseKeys(
    body,
    ['scheduled_at', 'location', 'duration_minutes', 'lesson_address'],
    'board-and-train',
    "the stay starts at dropoff_at, at the family's home campus, from their yes",
    answer,
  );
  if (row.lengthWeeks !== BOARD_TRAIN_WEEKS) {
    refuse(
      row.lengthWeeks === null
        ? 'This request names no length; only the two-week program has a price. Ask the family to edit it.'
        : `This request asks for ${row.lengthWeeks} week${row.lengthWeeks === 1 ? '' : 's'}; only the two-week program has a price. Ask the family to edit it.`,
    );
  }
  if (body.dropoff_at === undefined) {
    refuse(`dropoff_at is required when ${ANSWERING[answer]} a board-and-train request`);
  }
  const dropoffAt = new Date(body.dropoff_at);
  if (answer === 'approve') {
    await assertOneOfHerTimes(tx, row.id, 'dropoff_at', dropoffAt, now);
  } else {
    await assertDatesWithinWindow(tx, 'dropoff_at', [body.dropoff_at], now);
    if (row.status === 'submitted' && (await isOneOfHerTimes(tx, row.id, dropoffAt))) {
      refuse("dropoff_at is one of the family's own starts: approve it instead");
    }
  }
  if (body.pickup_at === undefined) {
    refuse(`pickup_at is required when ${ANSWERING[answer]} a board-and-train request`);
  }
  const pickupAt = new Date(body.pickup_at);
  // A1 item 3: at least one night, on Chicago dates (`assertHandBackLaterDay`).
  assertHandBackLaterDay(dropoffAt, pickupAt);
  const trainer = await assertTrainer(tx, body, row, 'board-and-train', answer);
  return {
    dropoffAt,
    pickupAt,
    trainer,
    priceCents: boardTrainPriceCentsForLengthWeeks(BOARD_TRAIN_WEEKS),
  };
}

interface BoardingApproval {
  scheduledAt: Date;
  pickupAt: Date;
  location: LocationKey;
  notes: string | null;
}

/**
 * Boarding, unchanged: `scheduled_at`, `pickup_at` (strictly after) and `location` all
 * required. From 9.0.0 the three new keys are refused (they were unknown keys, 400,
 * before; notes mechanic 4).
 */
function validateBoardingApproval(body: ApproveBody, row: PendingRequestFullRow): BoardingApproval {
  refuseKeys(body, ['quoted_price_cents'], 'boarding', 'a boarding approve books no price');
  refuseKeys(
    body,
    ['trainer_staff_id', 'dropoff_at', 'duration_minutes'],
    'boarding',
    'boarding is approved with scheduled_at, pickup_at and location',
  );
  if (body.scheduled_at === undefined) {
    refuse('scheduled_at is required when approving a private-lesson or boarding request');
  }
  const scheduledAt = new Date(body.scheduled_at);
  if (body.location === undefined) {
    refuse('location is required when approving a request');
  }
  if (body.pickup_at === undefined) {
    refuse(`pickup_at is required when approving a ${row.category} request`);
  }
  const pickupAt = new Date(body.pickup_at);
  if (pickupAt.getTime() <= scheduledAt.getTime()) {
    refuse('pickup_at must be strictly after scheduled_at');
  }
  return { scheduledAt, pickupAt, location: body.location, notes: body.notes ?? null };
}

// ---- the booking an approve makes ----------------------------------------

/**
 * A lesson's or a boarding stay's booking, made by the approve: the gate pre-check, the
 * INSERT through the trigger-mapping wrapper (so a trigger refusal is a typed 422, never
 * a 500), the reminders, 'converted' with the approver, and her 'booking-confirmed'
 * notice, queued for the next tick so it reaches her phone too (#50). No money moves.
 */
async function bookOnApproval(
  tx: Tx,
  row: PendingRequestFullRow,
  dogIds: RequestDogIds,
  args: {
    scheduledAt: Date;
    location: LocationKey;
    notes: string | null;
    trainerStaffId?: string;
    durationMinutes?: number;
    quotedPriceCents?: number;
    /** Boarding only: the stay's pick-up (its drop-off is `scheduledAt`). */
    stayPickupAt?: Date;
    approvedByStaffId: string;
    /** The approve's clock: her notice is due at once. */
    now: Date;
    notice: (bookingId: string) => RequestNotice;
  },
): Promise<{ bookingId: string }> {
  const category = row.category as 'private-lesson' | 'boarding';
  await checkBookingGates(tx, { ownerId: row.ownerId, dogIds: dogIds.allDogIds, category });

  const inserted = await insertBookingWithGateMapping(tx, {
    ownerId: row.ownerId,
    leadDogId: row.leadDogId,
    category,
    scheduledAt: args.scheduledAt,
    location: args.location,
    notes: args.notes,
    additionalDogIds: dogIds.additionalDogIds,
    // Δ 2026-07-14: the private lesson's home/public setting rides
    // the conversion so the owner's bookings card can label it.
    lessonSetting: row.lessonSetting,
    // 9.3.0-pre.2 (her #45): and its place, COPIED from the locked request. The booking
    // never reads her profile afterwards. A boarding request holds none (its CHECK).
    lessonAddress:
      category === 'private-lesson' ? lessonAddressColumnsOf(row) : NO_LESSON_ADDRESS,
    // 9.0.0 (A3, A8): a lesson's trainer, length and quote.
    trainerStaffId: args.trainerStaffId ?? null,
    durationMinutes: args.durationMinutes ?? null,
    quotedPriceCents: args.quotedPriceCents ?? null,
    // M5.53 (her #132): the confirm, or the accept of a move, is this staffer's act.
    madeByStaffId: args.approvedByStaffId,
  });

  // Boarding carries a real pick-up timestamp; a lesson does not. The bookings row's
  // pickup_at + dropoff_at columns are schema-gated to category IN
  // ('boarding','board-and-train') (CHECK constraint).
  if (args.stayPickupAt !== undefined) {
    await setBoardingStayWindow(tx, inserted.id, {
      dropoffAt: args.scheduledAt,
      pickupAt: args.stayPickupAt,
    });
  }

  // Day-16: enqueue reminder + (boarding only) the 24h-pre-drop-off profile check. For
  // boarding, dropoff_at equals scheduledAt (set the same way above).
  await enqueueBookingReminders(tx, {
    bookingId: inserted.id,
    ownerId: row.ownerId,
    leadDogId: row.leadDogId,
    category,
    scheduledAt: args.scheduledAt,
    dropoffAt: category === 'boarding' ? args.scheduledAt : null,
    now: args.now,
  });

  await requestsRepository.markConverted(tx, row.id, {
    approvedByStaffId: args.approvedByStaffId,
    convertedBookingId: inserted.id,
  });

  await tell(tx, row, args.now, args.notice(inserted.id), inserted.id);
  return { bookingId: inserted.id };
}

// ---- what she is told ------------------------------------------------------

/**
 * Queue this answer for her (#50): the next tick writes her feed row and pushes it to her phone
 * under her push settings. The queue carries the lead dog, as a booking's reminders do.
 */
async function tell(
  tx: Tx,
  row: PendingRequestFullRow,
  now: Date,
  notice: RequestNotice,
  bookingId?: string,
): Promise<void> {
  await enqueueApprovalNotice(tx, {
    ...notice,
    requestId: row.id,
    ownerId: row.ownerId,
    dogId: row.leadDogId,
    bookingId: bookingId ?? null,
    now,
  });
}

/** A decline, or the taking back of the lesson time or the dates that waited for her yes. */
function closedNotice(
  row: PendingRequestFullRow,
  takeBack: boolean,
  dogNames: readonly string[],
  reason: string | null,
): RequestNotice {
  const told = { requestId: row.id, dogNames, reason };
  if (takeBack && row.approvedScheduledAt !== null) {
    return lessonTakenBackNotice({
      ...told,
      at: pgTimestampToDate(row.approvedScheduledAt),
      place: row.approvedLessonAddressLine1,
    });
  }
  if (takeBack && row.approvedDropoffAt !== null && row.approvedPickupAt !== null) {
    return boardTrainTakenBackNotice({
      ...told,
      dropoffAt: pgTimestampToDate(row.approvedDropoffAt),
      pickupAt: pgTimestampToDate(row.approvedPickupAt),
    });
  }
  return requestDeclinedNotice({ ...told, category: row.category });
}

/** Every dog on the request by name, lead first. */
async function namesInOrder(tx: Tx, dogs: RequestDogIds): Promise<string[]> {
  const names = await dogsRepository.findNamesByIds(dogs.allDogIds, tx);
  return dogs.allDogIds.map((id) => names.get(id)).filter((name): name is string => name !== undefined);
}

// ---- helpers ---------------------------------------------------------

/**
 * Resolve the lead + additional dog ids for one request inside the
 * approve txn. Reads the join table directly (no Tx-specific variant
 * needed — the request was created earlier, so the rows are visible at
 * READ COMMITTED isolation).
 *
 * Throws on the structural invariant violation that every request has
 * exactly one `is_lead=true` row. Tracks the same shape as
 * `groupRequestDogs` — extract if a fourth call site needs it.
 */
interface RequestDogIds {
  leadDogId: string;
  additionalDogIds: string[];
  allDogIds: string[];
}

async function readRequestDogIds(tx: Tx, requestId: string): Promise<RequestDogIds> {
  const rows = await requestsRepository.findDogsByRequestIds([requestId], tx);
  const grouped = groupRequestDogs(rows).get(requestId);
  if (grouped === undefined) {
    throw new Error(`pending_request ${requestId}: no live pending_request_dogs rows`);
  }
  return {
    leadDogId: grouped.lead,
    additionalDogIds: grouped.additional,
    allDogIds: [grouped.lead, ...grouped.additional],
  };
}

/**
 * Set `dropoff_at` + `pickup_at` on a freshly-INSERTed boarding
 * booking. Done as a follow-up UPDATE, as it always was for boarding; the
 * family's Board & Train yes passes its stay window to the INSERT itself
 * (`routes/requestConfirm.ts`, 9.0.0).
 */
async function setBoardingStayWindow(
  tx: Tx,
  bookingId: string,
  args: { dropoffAt: Date; pickupAt: Date },
): Promise<void> {
  const { bookings } = await import('../db/schema/schema.js');
  const { eq } = await import('drizzle-orm');
  await tx
    .update(bookings)
    .set({
      dropoffAt: args.dropoffAt.toISOString(),
      pickupAt: args.pickupAt.toISOString(),
    })
    .where(eq(bookings.id, bookingId));
}

function parseUuidParam(params: unknown): { id: string } {
  const parsed = uuidParamSchema.safeParse(params);
  if (!parsed.success) {
    throw new ApiError('bad_request', `invalid path: ${parsed.error.message}`);
  }
  return parsed.data;
}

function parseStatusQuery(query: unknown): z.infer<typeof statusQuerySchema> {
  const parsed = statusQuerySchema.safeParse(query);
  if (!parsed.success) {
    throw new ApiError('bad_request', `invalid query: ${parsed.error.message}`);
  }
  return parsed.data;
}
