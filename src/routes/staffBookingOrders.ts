import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { resolveAuthHook, requirePrincipal, type AuthRouteOptions } from '../auth/plugin.js';
import { actorOf } from '../auth/principal.js';
import type {
  ApiErrorEnvelope,
  BookingWire,
  CapacityOverrideCell,
  PendingRequestWire,
  PostBookingOrdersCheckResponse,
  PostStaffBookingsRebookCheckResponse,
  PostStaffBookingsRebookResponse,
  PostStaffOwnerBoardAndTrainRequest,
  PostStaffOwnerBookingOrdersResponse,
  PostStaffOwnerLessonsRequest,
} from '../contracts/wire.js';
import type { Equal, Expect } from '../contracts/typeAsserts.js';
import { hashRequestBody, requireIdempotencyKey, withMutation } from '../db/mutation.js';
import { creditsInvalidationPattern } from '../db/repositories/creditsRepository.js';
import { orderCreatedAtIso } from '../db/repositories/ordersRepository.js';
import { ownersRepository } from '../db/repositories/ownersRepository.js';
import { LOCATION_SLUGS } from '../db/schema/schema.js';
import { withActor, type Tx } from '../db/tx.js';
import type { EngineLog } from '../lib/confirmCharge.js';
import {
  capacityCellKey,
  createDayProgramOrder,
  type DayProgramOrderResult,
} from '../lib/createDayProgramOrder.js';
import {
  postStaffBookingsRebookBodySchema,
  postStaffOwnerBookingOrdersBodySchema,
  validateBookingOrderBody,
  type ValidatedBookingOrder,
} from '../lib/dayBookingBody.js';
import { ApiError } from '../lib/errors.js';
import { lessonAddressBodySchema, normalizeLessonAddress } from '../lib/lessonAddress.js';
import {
  assertCheckUnderThrottle,
  redisCheckThrottleStore,
  type CheckThrottleStore,
} from '../lib/orderCheckThrottle.js';
import { requireStaff } from '../lib/principalNarrows.js';
import { rebookDayProgram, type RebookResult } from '../lib/rebookDayProgram.js';
import { noteOrNone } from '../lib/requestServices.js';
import { mayOverrideCapacity } from '../lib/staffCapabilities.js';
import { noticeStaffBooked } from '../lib/staffBookingNotices.js';
import {
  bookStaffLesson,
  enterStaffBoardTrain,
  type StaffBoardTrainEntry,
  type StaffLessonOrder,
} from '../lib/staffServiceBookings.js';
import { DEFAULT_LESSON_MINUTES } from '../lib/trainerSchedule.js';
import { uuidId } from '../lib/uuidId.js';
import { parseOrThrow } from '../lib/zodIssues.js';

/**
 * Staff booking on a family's behalf (wire 9.3.0-pre.6, items 85 and 60; designs/o-staff-book.md
 * §2.2-§2.10, §13 AM1-AM6; and item 85 part 2, wire 9.3.0-pre.9, designs/o-staff-book-2.md).
 * Six routes, [staff] any role (STAFF-11); a family principal is 403.
 *
 *   POST /staff/owners/:id/booking-orders        her order, for the family `:id` (201)
 *   POST /staff/owners/:id/booking-orders/check  the same transaction, rolled back (200)
 *   POST /staff/bookings/:id/rebook              change one day session: cancel plus book (200)
 *   POST /staff/bookings/:id/rebook/check        the same transaction, rolled back (200)
 *   POST /staff/owners/:id/lessons               a private lesson, booked at once (201)
 *   POST /staff/owners/:id/board-and-train       a Board & Train waiting for her yes (201)
 *
 * The lesson and the Board & Train run `lib/staffServiceBookings.ts`: the lesson through her yes's
 * core (`lib/lessonBooking.ts`), the entry as a school suggestion. Neither spends a credit or
 * takes a day seat, and their price is the trainer's or the program's, read by the server.
 *
 * Every write runs HER order core (`lib/createDayProgramOrder.ts`) with `bookedBy` staff: her
 * plan, her lots, her ledger rows, each debit naming the staffer. The family is the path's `:id`
 * (create) or the booking's own owner (rebook), never the body and never the caller.
 *
 * **No road to money.** These routes take no Stripe client and import nothing that does: no
 * charge, card, invoice or refund. `order.charge_status` is always 'none'.
 *
 * The refusal order (AM5): `requirePrincipal` → `requireStaff` (403) → the path id (`uuidId()`,
 * 400) → [the checks: the throttle, ONE bucket per staffer, `staff:<staffId>`] → the key (the
 * writes, 400) → the body (`.strict()`, 400) → `mayOverrideCapacity` (a NON-EMPTY list from a
 * trainer, 403 `capacity_override_role_required`) → the bounds (422) → the transaction.
 *
 * The writes run under `withMutation`, so every clock and setting is read after the claim and a
 * 2xx replays as stored, `family_told` included. The key hashes the family or booking with the
 * body, so one key reused for another family or booking is 422 `idempotency_mismatch`. The checks
 * run the same transaction under `withActor` and throw a private sentinel, so Postgres rolls
 * everything back, the notice included. Post-commit, the writes drop `avail:<campus>:*` for each
 * campus touched and the FAMILY's balance cache (never the caller's).
 */

export interface StaffBookingOrdersRouteOptions extends AuthRouteOptions {
  /** Injectable clock (contract tests); production is `() => new Date()`. */
  now?: () => Date;
  /** The two checks' limiter; production counts on Redis (`redisCheckThrottleStore`). */
  throttle?: CheckThrottleStore;
}

const pathIdSchema = z.object({ id: uuidId() });

const isoDateTimeSchema = z.string().datetime({ offset: true });

/** `POST /staff/owners/:id/lessons` (item 85 part 2; designs/o-staff-book-2.md §3.1). */
const postStaffOwnerLessonsBodySchema = z
  .object({
    lead_dog_id: uuidId(),
    additional_dog_ids: z.array(uuidId()).max(4).optional(),
    scheduled_at: isoDateTimeSchema,
    duration_minutes: z.number().int().min(15).max(240).optional(),
    location: z.enum(LOCATION_SLUGS),
    trainer_staff_id: uuidId(),
    lesson_setting: z.enum(['home', 'public']),
    lesson_address: lessonAddressBodySchema,
    notes: z.string().max(2000).optional(),
    // 9.3.0-pre.82 (O-REQ-EDIT-ORDER): the lesson price the desk showed.
    quoted_price_cents: z.number().int().positive().optional(),
  })
  .strict();

/** `POST /staff/owners/:id/board-and-train` (item 85 part 2; designs/o-staff-book-2.md §3.1). */
const postStaffOwnerBoardAndTrainBodySchema = z
  .object({
    dog_id: uuidId(),
    dropoff_at: isoDateTimeSchema,
    pickup_at: isoDateTimeSchema,
    trainer_staff_id: uuidId(),
    notes: z.string().max(2000).optional(),
  })
  .strict();

/** §5.1.3 pins: a key added to or dropped from either side fails `tsc`. */
export type PostStaffOwnerLessonsBodyConformance = Expect<
  Equal<z.input<typeof postStaffOwnerLessonsBodySchema>, PostStaffOwnerLessonsRequest>
>;
export type PostStaffOwnerBoardAndTrainBodyConformance = Expect<
  Equal<z.input<typeof postStaffOwnerBoardAndTrainBodySchema>, PostStaffOwnerBoardAndTrainRequest>
>;

/**
 * No road to money (item 85 part 2, §4 L9): this registrar takes no Stripe client. Adding one to
 * its options fails `tsc` here.
 */
export type StaffBookingOrdersTakeNoStripe = Expect<
  Equal<'stripe' extends keyof StaffBookingOrdersRouteOptions ? true : false, false>
>;

/** The lesson's bounds, before the transaction (§2.3): each dog once, and a whole place (422). */
function validateLessonBody(
  body: z.infer<typeof postStaffOwnerLessonsBodySchema>,
): StaffLessonOrder {
  const additional = body.additional_dog_ids ?? [];
  const dogIds = [body.lead_dog_id, ...additional];
  if (new Set(dogIds).size !== dogIds.length) {
    throw new ApiError('invalid_payload', 'lead_dog_id and additional_dog_ids must be distinct');
  }
  return {
    dogs: { lead: body.lead_dog_id, additional },
    scheduledAt: body.scheduled_at,
    durationMinutes: body.duration_minutes ?? DEFAULT_LESSON_MINUTES,
    location: body.location,
    trainerStaffId: body.trainer_staff_id,
    place: {
      lessonSetting: body.lesson_setting,
      lessonAddress: normalizeLessonAddress(body.lesson_address),
    },
    notes: noteOrNone(body.notes),
    shownPriceCents: body.quoted_price_cents,
  };
}

/** The checks' rollback: thrown after the transaction has answered, caught by its check alone. */
class CheckRollback<T> extends Error {
  constructor(readonly answer: T) {
    super('staff booking check: rolled back on purpose');
  }
}

/** Run a check's transaction and answer what it computed, having rolled every write back. */
async function rolledBack<T>(
  principal: Parameters<typeof actorOf>[0],
  run: (tx: Tx) => Promise<T>,
): Promise<T> {
  try {
    await withActor(actorOf(principal), async (tx) => {
      throw new CheckRollback(await run(tx));
    });
  } catch (err) {
    if (err instanceof CheckRollback) return err.answer as T;
    throw err;
  }
  throw new Error('staff booking check: the transaction returned without its rollback');
}

/** 403 when a trainer lists a cell to book over (owner and manager only; an empty list is none). */
function assertMayOverride(
  principal: { role: Parameters<typeof mayOverrideCapacity>[0] },
  cells: readonly CapacityOverrideCell[] | undefined,
): void {
  if ((cells?.length ?? 0) > 0 && !mayOverrideCapacity(principal.role)) {
    throw new ApiError(
      'capacity_override_role_required',
      'only an owner or a manager can book over a full day',
    );
  }
}

/**
 * The listed cells, keyed: each must be one of the order's (location, date) pairs, listed once
 * (422 `invalid_payload`).
 */
function overrideCellsOf(
  cells: readonly CapacityOverrideCell[] | undefined,
  order: ValidatedBookingOrder,
): ReadonlySet<string> {
  const ofOrder = new Set(
    order.parts.flatMap((part) =>
      part.sortedDates.map((date) => capacityCellKey(part.location, date)),
    ),
  );
  const listed = new Set<string>();
  for (const cell of cells ?? []) {
    const key = capacityCellKey(cell.location, cell.date);
    if (!ofOrder.has(key)) {
      throw new ApiError(
        'invalid_payload',
        `override_capacity lists ${cell.location} on ${cell.date}, which is not a day of this order`,
      );
    }
    if (listed.has(key)) {
      throw new ApiError(
        'invalid_payload',
        `override_capacity lists ${cell.location} on ${cell.date} twice`,
      );
    }
    listed.add(key);
  }
  return listed;
}

/** Every campus the order names, each once. */
function campusesOf(order: ValidatedBookingOrder): string[] {
  return [...new Set(order.parts.map((part) => part.location))];
}

/** The create's transaction: the family, her core for staff, her notice. */
async function createForFamily(
  tx: Tx,
  args: {
    ownerId: string;
    staffId: string;
    order: ValidatedBookingOrder;
    overrideCells: ReadonlySet<string>;
    now: Date;
    log: EngineLog;
  },
): Promise<{ result: DayProgramOrderResult; familyTold: boolean }> {
  if (!(await ownersRepository.existsLive(tx, args.ownerId))) {
    throw new ApiError('not_found', `family ${args.ownerId} not found`);
  }
  const result = await createDayProgramOrder(tx, {
    ownerId: args.ownerId,
    order: args.order,
    now: args.now,
    bookedBy: { kind: 'staff', staffId: args.staffId, overrideCells: args.overrideCells },
  });
  const first = result.sessions[0];
  if (first === undefined) throw new Error('staff booking: the core booked no session');
  const notice = await noticeStaffBooked(tx, {
    orderId: result.order.id,
    ownerId: args.ownerId,
    parts: args.order.parts,
    plan: result.plan,
    firstSessionId: first.id,
    dogIds: args.order.dogOrder,
    log: args.log,
  });
  return { result, familyTold: notice.queued };
}

/** The rebook's 422s on its body, after the role check: one date, at most the part's own cell. */
function validateRebookBody(
  body: z.infer<typeof postStaffBookingsRebookBodySchema>,
  rawBody: unknown,
): { order: ValidatedBookingOrder; overrideCells: ReadonlySet<string> } {
  if (body.part.dates.length !== 1) {
    throw new ApiError(
      'invalid_payload',
      `a change books exactly one date (got ${body.part.dates.length})`,
    );
  }
  if ((body.override_capacity?.length ?? 0) > 1) {
    throw new ApiError('invalid_payload', 'a change lists at most one cell to book over');
  }
  const order = validateBookingOrderBody(
    {
      parts: [body.part],
      ...(body.alumni_on_regular !== undefined ? { alumni_on_regular: body.alumni_on_regular } : {}),
    },
    { parts: [(rawBody as { part?: unknown }).part] },
  );
  return { order, overrideCells: overrideCellsOf(body.override_capacity, order) };
}

export function registerStaffBookingOrdersRoute(
  app: FastifyInstance,
  opts: StaffBookingOrdersRouteOptions = {},
): void {
  const authHook = resolveAuthHook(opts);
  const nowFactory = opts.now ?? ((): Date => new Date());
  const throttle = opts.throttle ?? redisCheckThrottleStore;

  // --- POST /staff/owners/:id/booking-orders ----------------------------------
  app.post(
    '/staff/owners/:id/booking-orders',
    { preHandler: [authHook] },
    async (request, reply): Promise<PostStaffOwnerBookingOrdersResponse | ApiErrorEnvelope> => {
      const principal = requirePrincipal(request);
      requireStaff(principal, 'book for a family');
      const { id: ownerId } = parseOrThrow(pathIdSchema, request.params, 'path');
      const idempotencyKey = requireIdempotencyKey(request.headers['idempotency-key']);
      const body = parseOrThrow(postStaffOwnerBookingOrdersBodySchema, request.body, 'body');
      assertMayOverride(principal, body.override_capacity);
      const { override_capacity: cells, ...orderBody } = body;
      const order = validateBookingOrderBody(orderBody, request.body);
      const overrideCells = overrideCellsOf(cells, order);

      const outcome = await withMutation<PostStaffOwnerBookingOrdersResponse>(
        {
          principal,
          idempotencyKey,
          endpoint: 'POST /staff/owners/:id/booking-orders',
          requestHash: hashRequestBody({ owner_id: ownerId, body }),
          patternsToInvalidate: () => [
            ...campusesOf(order).map((location) => `avail:${location}:*`),
            creditsInvalidationPattern(ownerId),
          ],
        },
        async (tx) => {
          const { result, familyTold } = await createForFamily(tx, {
            ownerId,
            staffId: principal.staffId,
            order,
            overrideCells,
            now: nowFactory(),
            log: request.log,
          });
          return {
            status: 201,
            body: {
              order: {
                id: result.order.id,
                owner_id: result.order.ownerId,
                created_at: orderCreatedAtIso(result.order),
                charge_status: 'none',
              },
              sessions: result.sessions,
              plan: result.plan,
              family_told: familyTold,
            },
          };
        },
      );

      reply.code(outcome.status);
      return outcome.body;
    },
  );

  // --- POST /staff/owners/:id/booking-orders/check ----------------------------
  app.post(
    '/staff/owners/:id/booking-orders/check',
    { preHandler: [authHook] },
    async (request): Promise<PostBookingOrdersCheckResponse> => {
      const principal = requirePrincipal(request);
      requireStaff(principal, 'check a booking for a family');
      const { id: ownerId } = parseOrThrow(pathIdSchema, request.params, 'path');
      await assertCheckUnderThrottle({
        store: throttle,
        subject: `staff:${principal.staffId}`,
        now: nowFactory(),
        log: request.log,
      });
      const body = parseOrThrow(postStaffOwnerBookingOrdersBodySchema, request.body, 'body');
      assertMayOverride(principal, body.override_capacity);
      const { override_capacity: cells, ...orderBody } = body;
      const order = validateBookingOrderBody(orderBody, request.body);
      const overrideCells = overrideCellsOf(cells, order);

      return rolledBack(principal, async (tx) => {
        const { result } = await createForFamily(tx, {
          ownerId,
          staffId: principal.staffId,
          order,
          overrideCells,
          now: nowFactory(),
          log: request.log,
        });
        return { bookable: true as const, plan: result.plan, draws: result.draws };
      });
    },
  );

  // --- POST /staff/bookings/:id/rebook ----------------------------------------
  app.post(
    '/staff/bookings/:id/rebook',
    { preHandler: [authHook] },
    async (request): Promise<PostStaffBookingsRebookResponse> => {
      const principal = requirePrincipal(request);
      requireStaff(principal, 'change a booking');
      const { id } = parseOrThrow(pathIdSchema, request.params, 'path');
      const idempotencyKey = requireIdempotencyKey(request.headers['idempotency-key']);
      const body = parseOrThrow(postStaffBookingsRebookBodySchema, request.body, 'body');
      assertMayOverride(principal, body.override_capacity);
      const { order, overrideCells } = validateRebookBody(body, request.body);

      // Set inside the transaction: the family and campuses are the old row's, read there.
      let touched: Pick<RebookResult, 'ownerId' | 'locations'> | undefined;
      const outcome = await withMutation<PostStaffBookingsRebookResponse>(
        {
          principal,
          idempotencyKey,
          endpoint: 'POST /staff/bookings/:id/rebook',
          requestHash: hashRequestBody({ id, body }),
          patternsToInvalidate: () =>
            touched === undefined
              ? []
              : [
                  ...touched.locations.map((location) => `avail:${location}:*`),
                  creditsInvalidationPattern(touched.ownerId),
                ],
        },
        async (tx) => {
          const result = await rebookDayProgram(tx, {
            bookingId: id,
            staffId: principal.staffId,
            order,
            overrideCells,
            ...(body.reason !== undefined ? { reason: body.reason } : {}),
            now: nowFactory(),
            log: request.log,
          });
          touched = { ownerId: result.ownerId, locations: result.locations };
          return {
            status: 200,
            body: {
              cancelled: result.cancelled,
              order: {
                id: result.core.order.id,
                owner_id: result.core.order.ownerId,
                created_at: orderCreatedAtIso(result.core.order),
                charge_status: 'none',
              },
              sessions: result.core.sessions,
              plan: result.core.plan,
              returned: result.returned,
              credit_moves: result.creditMoves,
              family_told: result.familyTold,
            },
          };
        },
      );
      return outcome.body;
    },
  );

  // --- POST /staff/bookings/:id/rebook/check ----------------------------------
  app.post(
    '/staff/bookings/:id/rebook/check',
    { preHandler: [authHook] },
    async (request): Promise<PostStaffBookingsRebookCheckResponse> => {
      const principal = requirePrincipal(request);
      requireStaff(principal, 'check a change to a booking');
      const { id } = parseOrThrow(pathIdSchema, request.params, 'path');
      await assertCheckUnderThrottle({
        store: throttle,
        subject: `staff:${principal.staffId}`,
        now: nowFactory(),
        log: request.log,
      });
      const body = parseOrThrow(postStaffBookingsRebookBodySchema, request.body, 'body');
      assertMayOverride(principal, body.override_capacity);
      const { order, overrideCells } = validateRebookBody(body, request.body);

      return rolledBack(principal, async (tx) => {
        const result = await rebookDayProgram(tx, {
          bookingId: id,
          staffId: principal.staffId,
          order,
          overrideCells,
          ...(body.reason !== undefined ? { reason: body.reason } : {}),
          now: nowFactory(),
          log: request.log,
        });
        return {
          bookable: true as const,
          plan: result.core.plan,
          draws: result.core.draws,
          returned: result.returned,
          credit_moves: result.creditMoves,
        };
      });
    },
  );

  // --- POST /staff/owners/:id/lessons -----------------------------------------
  app.post(
    '/staff/owners/:id/lessons',
    { preHandler: [authHook] },
    async (request, reply): Promise<BookingWire> => {
      const principal = requirePrincipal(request);
      requireStaff(principal, 'book a private lesson for a family');
      const { id: ownerId } = parseOrThrow(pathIdSchema, request.params, 'path');
      const idempotencyKey = requireIdempotencyKey(request.headers['idempotency-key']);
      const body = parseOrThrow(postStaffOwnerLessonsBodySchema, request.body, 'body');
      const lesson = validateLessonBody(body);

      const outcome = await withMutation<BookingWire>(
        {
          principal,
          idempotencyKey,
          endpoint: 'POST /staff/owners/:id/lessons',
          requestHash: hashRequestBody({ owner_id: ownerId, body }),
          // cache-noop: service bookings are not in the cache map, and no credit or day seat moves.
          keysToInvalidate: () => [],
        },
        async (tx) => ({
          status: 201,
          body: await bookStaffLesson(tx, {
            ownerId,
            staffId: principal.staffId,
            lesson,
            now: nowFactory(),
          }),
        }),
      );
      reply.code(outcome.status);
      return outcome.body;
    },
  );

  // --- POST /staff/owners/:id/board-and-train ---------------------------------
  app.post(
    '/staff/owners/:id/board-and-train',
    { preHandler: [authHook] },
    async (request, reply): Promise<PendingRequestWire> => {
      const principal = requirePrincipal(request);
      requireStaff(principal, 'set up a Board & Train for a family');
      const { id: ownerId } = parseOrThrow(pathIdSchema, request.params, 'path');
      const idempotencyKey = requireIdempotencyKey(request.headers['idempotency-key']);
      const body = parseOrThrow(postStaffOwnerBoardAndTrainBodySchema, request.body, 'body');
      const entry: StaffBoardTrainEntry = {
        dogId: body.dog_id,
        dropoffAt: body.dropoff_at,
        pickupAt: body.pickup_at,
        trainerStaffId: body.trainer_staff_id,
        notes: noteOrNone(body.notes),
      };

      const outcome = await withMutation<PendingRequestWire>(
        {
          principal,
          idempotencyKey,
          endpoint: 'POST /staff/owners/:id/board-and-train',
          requestHash: hashRequestBody({ owner_id: ownerId, body }),
          // cache-noop: requests are not in the cache map, and it books nothing.
          keysToInvalidate: () => [],
        },
        async (tx) => ({
          status: 201,
          body: await enterStaffBoardTrain(tx, {
            ownerId,
            staffId: principal.staffId,
            entry,
            now: nowFactory(),
          }),
        }),
      );
      reply.code(outcome.status);
      return outcome.body;
    },
  );
}
