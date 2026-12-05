import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { resolveAuthHook, requirePrincipal, type AuthRouteOptions } from '../auth/plugin.js';
import { actorOf } from '../auth/principal.js';
import type {
  ApiErrorEnvelope,
  CapacityOverrideCell,
  PostBookingOrdersCheckResponse,
  PostStaffBookingsRebookCheckResponse,
  PostStaffBookingsRebookResponse,
  PostStaffOwnerBookingOrdersResponse,
} from '../contracts/wire.js';
import { hashRequestBody, requireIdempotencyKey, withMutation } from '../db/mutation.js';
import { creditsInvalidationPattern } from '../db/repositories/creditsRepository.js';
import { orderCreatedAtIso } from '../db/repositories/ordersRepository.js';
import { ownersRepository } from '../db/repositories/ownersRepository.js';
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
import {
  assertCheckUnderThrottle,
  redisCheckThrottleStore,
  type CheckThrottleStore,
} from '../lib/orderCheckThrottle.js';
import { requireStaff } from '../lib/principalNarrows.js';
import { rebookDayProgram, type RebookResult } from '../lib/rebookDayProgram.js';
import { mayOverrideCapacity } from '../lib/staffCapabilities.js';
import { noticeStaffBooked } from '../lib/staffBookingNotices.js';
import { uuidId } from '../lib/uuidId.js';
import { parseOrThrow } from '../lib/zodIssues.js';

/**
 * Staff booking on a family's behalf (wire 9.3.0-pre.6, items 85 and 60; designs/o-staff-book.md
 * §2.2-§2.10, §13 AM1-AM6). Four routes, [staff] any role (STAFF-11); a family principal is 403.
 *
 *   POST /staff/owners/:id/booking-orders        her order, for the family `:id` (201)
 *   POST /staff/owners/:id/booking-orders/check  the same transaction, rolled back (200)
 *   POST /staff/bookings/:id/rebook              change one day session: cancel plus book (200)
 *   POST /staff/bookings/:id/rebook/check        the same transaction, rolled back (200)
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
}
