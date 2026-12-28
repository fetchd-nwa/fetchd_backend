import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { resolveAuthHook, requirePrincipal, type AuthRouteOptions } from '../auth/plugin.js';
import type { PostRequestsConfirmRequest, PostRequestsConfirmResponse } from '../contracts/wire.js';
import type { Equal, Expect } from '../contracts/typeAsserts.js';
import { hashRequestBody, requireIdempotencyKey, withMutation } from '../db/mutation.js';
import { bookingsRepository } from '../db/repositories/bookingsRepository.js';
import { ownersRepository } from '../db/repositories/ownersRepository.js';
import {
  requestsRepository,
  type PendingRequestFullRow,
} from '../db/repositories/requestsRepository.js';
import { staffRepository, type TrainerRow } from '../db/repositories/staffRepository.js';
import type { Tx } from '../db/tx.js';
import { checkBookingGates } from '../lib/bookingGatePreCheck.js';
import { cancelApprovalNotice } from '../lib/enqueueApprovalNotice.js';
import { enqueueBookingReminders } from '../lib/enqueueBookingReminders.js';
import { ApiError } from '../lib/errors.js';
import { assertNotRanOut } from '../lib/requestClock.js';
import { insertBookingWithGateMapping } from '../lib/insertBookingWithGateMapping.js';
import { lessonAddressColumnsOf, suggestedAddressOf } from '../lib/lessonAddress.js';
import { bookLessonInTx } from '../lib/lessonBooking.js';
import { moveBookingInTx } from '../lib/moveBooking.js';
import type { EngineLog } from '../lib/confirmCharge.js';
import { pgTimestampToDate } from '../lib/pgTimestamp.js';
import { requireOwner } from '../lib/principalNarrows.js';
import {
  assertNoRemovedDog,
  assertNoStayOverlap,
  isRequestService,
  lockRequestDogs,
  trainerServes,
  type RequestServiceCategory,
} from '../lib/requestServices.js';
import { groupRequestDogs, type PendingRequestDogIds } from '../lib/requestWire.js';
import { DEFAULT_LESSON_MINUTES } from '../lib/trainerSchedule.js';
import { uuidId } from '../lib/uuidId.js';
import { wireManyBookings } from '../lib/wireManyBookings.js';
import { wireOneRequest } from '../lib/wireOneRequest.js';
import { formatZodIssues, parseOrThrow } from '../lib/zodIssues.js';

/**
 * `POST /requests/:id/confirm` `[owner]` (wire 9.0.0; plan unit P49; design
 * request-services-v1 §2.2 A2, §3.2; BT-20, BT-21, BT-52; her 413, 414): the family's
 * **Yes, book it** to what the school answered: a Board & Train approved on one of her starts, or
 * (9.3.0-pre.3; her #55, #98, #103) a suggestion, on a Board & Train or a private lesson. Her yes,
 * and only her yes after staff answered, books it.
 *
 * **It moves $0.** No Stripe client is passed to this route and none is reached: no
 * order, no invoice, no charge. A card on file is required (the booking gates), and
 * nothing is charged then: both services are billed after and the family taps to pay
 * (Shanthi #6.4, `12-shanthi-answers-10-01.md:40-41`, `:146`; plan unit P51).
 *
 * Body: `{countered_at}` when the request has one, else none or `{}`; `.strict()`. It names the
 * answer she read (a first approval has none), and nothing else she sends can change what she says
 * yes to: the terms are the request's approved fields as staff stored them. `Idempotency-Key`
 * required; a same-key replay returns the stored 200.
 *
 * One transaction under the request's row lock, the lock every staff answer, her Withdraw and her
 * edit take, so a yes racing any of them has exactly one winner (Fable r2 M1). Refusals, in order:
 *   1. 404 `not_found`: no live request with this id, or not hers.
 *   2. 409 `conflict`: `countered_at` is not the request's (the school changed it since she read it).
 *   3. 409 `conflict`: not waiting for her yes; or its terms are missing (no road writes such a row).
 *   4. 409 `conflict`: the drop-off, or the lesson's time, is at or before now.
 *   5. 409 `conflict`: the trainer is no longer live, priced or Board & Train eligible
 *      (DECISIONS 466); staff take it back.
 *   6. A Board & Train, under its dogs' locks (design request-services-v1 § 14, Amendment A1):
 *      409 `dog_removed`, then 409 `stay_overlap`. A lesson: 409 `dog_removed`, then, under the
 *      trainer's lock, 409 `trainer_unavailable` with no `details`.
 *   7. 422, the booking gates for the service (no evaluation gate, A12).
 * The service switch (`offerings`) is not read: an answer in flight stands
 * (DECISIONS 463(3)). No notice is queued: she tapped it herself (notes R5).
 */

const uuidParamSchema = z.object({ id: uuidId() });

/** No body, `{}`, or the request's `countered_at`; any other key is 400 `bad_request`. */
const confirmBodySchema = z
  .object({ countered_at: z.string().datetime({ offset: true }).optional() })
  .strict();

/** §5.1.3 pin. */
export type PostRequestsConfirmBodyConformance = Expect<
  Equal<z.input<typeof confirmBodySchema>, PostRequestsConfirmRequest>
>;

export interface RequestConfirmRouteOptions extends AuthRouteOptions {
  /** Injectable clock for the passed-drop-off refusal and the booking's `can_cancel`. */
  now?: () => Date;
}

export function registerRequestConfirmRoute(
  app: FastifyInstance,
  opts: RequestConfirmRouteOptions = {},
): void {
  const authHook = resolveAuthHook(opts);
  const nowFactory = opts.now ?? ((): Date => new Date());

  app.post(
    '/requests/:id/confirm',
    { preHandler: [authHook] },
    async (request, reply): Promise<PostRequestsConfirmResponse> => {
      const principal = requirePrincipal(request);
      requireOwner(principal, 'confirm their requests');
      const { id } = parseUuidParam(request.params);
      const idempotencyKey = requireIdempotencyKey(request.headers['idempotency-key']);
      const body = parseOrThrow(confirmBodySchema, request.body ?? {}, 'body');

      // cache-noop: neither requests nor bookings are in the §3 cache map, and the yes
      // moves no credit and no day-program capacity.
      const outcome = await withMutation<PostRequestsConfirmResponse>(
        {
          principal,
          idempotencyKey,
          endpoint: 'POST /requests/:id/confirm',
          requestHash: hashRequestBody({ id, ...body }),
          keysToInvalidate: () => [],
        },
        async (tx) => {
          // 1. The row lock, then the 404 collapse: missing, expired, not hers.
          const row = await requestsRepository.lockById(tx, id);
          if (row === undefined || row.expiredAt !== null || row.ownerId !== principal.ownerId) {
            throw new ApiError('not_found', `pending request ${id} not found`);
          }
          // 1b. Item 103 Slice 2: one past its `reply_by` ran out, ticked or not (409).
          const now = nowFactory();
          assertNotRanOut(row, now);
          // 2. She says yes to exactly the answer she read, or to a first approval, which has none.
          if (instantOf(body.countered_at) !== instantOf(row.counteredAt)) {
            throw new ApiError(
              'conflict',
              'the school changed this request since you opened it; read it again',
            );
          }
          // 3. Waiting for her yes. Only these two services ever are.
          if (row.status !== 'approved-awaiting-payment' || !isRequestService(row.category)) {
            throw new ApiError(
              'conflict',
              `pending request ${id} is ${row.status} and cannot be confirmed`,
            );
          }
          const dogRows = await requestsRepository.findDogsByRequestIds([id], tx);
          const dogs = groupRequestDogs(dogRows).get(id);
          if (dogs === undefined) {
            throw new Error(`pending_request ${id}: no live pending_request_dogs rows`);
          }
          const yes =
            row.category === 'private-lesson'
              ? await bookLesson(tx, row, dogs, now, request.log)
              : await bookStay(tx, row, dogs, now);

          // 'converted', keeping the STORED approver's id (never '', NOTE-7) and the
          // approval instant.
          await requestsRepository.markConverted(tx, id, {
            approvedByStaffId: yes.approvedByStaffId,
            convertedBookingId: yes.bookingId,
            keepApprovedAt: true,
          });
          // #50 fix 1 (DECISIONS 1105 (1)): her yes before the tick answers the school, so its
          // still-pending notice is cancelled with it.
          await cancelApprovalNotice(tx, id);

          const updated = await requestsRepository.findFullByIdInTx(tx, id);
          const booked = await bookingsRepository.findFullByIdInTx(tx, yes.bookingId);
          if (updated === undefined || booked === undefined) {
            throw new Error(`confirm ${id}: a row vanished before re-fetch`);
          }
          const [booking] = await wireManyBookings([booked], { now, viewer: 'owner', runner: tx });
          if (booking === undefined) {
            throw new Error(`confirm ${id}: wire assembly for booking ${yes.bookingId} returned no row`);
          }
          return {
            status: 200,
            body: { request: await wireOneRequest(tx, updated, 'owner', now), booking },
          };
        },
      );

      reply.code(outcome.status);
      return outcome.body;
    },
  );
}

/** An instant as a number, so one spelled with another offset is still the same. */
function instantOf(at: string | null | undefined): number | undefined {
  return at == null ? undefined : pgTimestampToDate(at).getTime();
}

interface Yes {
  bookingId: string;
  approvedByStaffId: string;
}

/**
 * The trainer staff named is still live and still serves this (DECISIONS 466: the rule the answer
 * applied). Read `FOR SHARE`, so a roster run cannot expire her between this check and the INSERT.
 */
async function assertStillServes(
  tx: Tx,
  requestId: string,
  trainerStaffId: string,
  category: RequestServiceCategory,
): Promise<TrainerRow> {
  const trainer = await staffRepository.findTrainer(tx, trainerStaffId, { lock: true });
  if (trainer === undefined || !trainerServes(trainer, category)) {
    throw new ApiError(
      'conflict',
      `the trainer approved for pending request ${requestId} can no longer take it; the school needs to update the request`,
    );
  }
  return trainer;
}

/** No terms to say yes to: an approval from before 9.0.0, or a row written by hand. */
function noTerms(requestId: string, missing: string): ApiError {
  return new ApiError(
    'conflict',
    `pending request ${requestId} was approved without ${missing}; the school takes it back, and you send it again`,
  );
}

/** Her Board & Train, at exactly what staff approved or suggested, at her home campus. */
async function bookStay(
  tx: Tx,
  row: PendingRequestFullRow,
  dogs: PendingRequestDogIds,
  now: Date,
): Promise<Yes> {
  if (
    row.approvedDropoffAt === null ||
    row.approvedPickupAt === null ||
    row.approvedTrainerStaffId === null ||
    row.approvedPriceCents === null ||
    row.approvedByStaffId === null
  ) {
    throw noTerms(row.id, 'dates, a trainer and a price');
  }
  const dropoffAt = pgTimestampToDate(row.approvedDropoffAt);
  const pickupAt = pgTimestampToDate(row.approvedPickupAt);
  // She withdraws and asks again, or staff take it back. The request stays waiting.
  if (dropoffAt.getTime() <= now.getTime()) {
    throw new ApiError(
      'conflict',
      `the approved drop-off of pending request ${row.id} has passed`,
      { kind: 'date_passed', field: 'approved_dropoff_at', at: dropoffAt.toISOString() },
    );
  }
  const trainer = await assertStillServes(tx, row.id, row.approvedTrainerStaffId, 'board-and-train');

  // Under the dogs' locks, so no stay of theirs lands between this read and the INSERT (A1.3): a
  // removed dog first, then another stay (A1.2, A1.1).
  const dogIds = [dogs.lead, ...dogs.additional];
  await lockRequestDogs(tx, dogIds);
  await assertNoRemovedDog(tx, dogIds, 'yes');
  await assertNoStayOverlap(tx, { dogIds, dropoffAt, pickupAt, at: 'yes' });
  await checkBookingGates(tx, { ownerId: row.ownerId, dogIds, category: 'board-and-train' });

  // Through the trigger-mapping wrapper, so a trigger refusal is a typed 422 and never a 500
  // (Fable r2 L3). No campus when she has none.
  const inserted = await insertBookingWithGateMapping(tx, {
    ownerId: row.ownerId,
    leadDogId: dogs.lead,
    category: 'board-and-train',
    scheduledAt: dropoffAt,
    dropoffAt,
    pickupAt,
    location: await ownersRepository.homeCampus(row.ownerId, tx),
    notes: row.staffNote,
    additionalDogIds: dogs.additional,
    trainerStaffId: trainer.id,
    quotedPriceCents: row.approvedPriceCents,
  });
  // The 24h profile check anchors on the drop-off.
  await enqueueBookingReminders(tx, {
    bookingId: inserted.id,
    ownerId: row.ownerId,
    leadDogId: dogs.lead,
    category: 'board-and-train',
    scheduledAt: dropoffAt,
    dropoffAt,
  });
  return { bookingId: inserted.id, approvedByStaffId: row.approvedByStaffId };
}

/**
 * Her lesson, at exactly what staff suggested (9.3.0-pre.3): the time, trainer, length, campus and
 * the price as it was then. At the suggested place, which is a public spot, or else her own.
 */
async function bookLesson(
  tx: Tx,
  row: PendingRequestFullRow,
  dogs: PendingRequestDogIds,
  now: Date,
  log: EngineLog,
): Promise<Yes> {
  if (
    row.approvedScheduledAt === null ||
    row.approvedLocation === null ||
    row.approvedTrainerStaffId === null ||
    row.approvedPriceCents === null ||
    row.approvedByStaffId === null
  ) {
    throw noTerms(row.id, 'a time, a trainer and a price');
  }
  const scheduledAt = pgTimestampToDate(row.approvedScheduledAt);
  if (scheduledAt.getTime() <= now.getTime()) {
    throw new ApiError('conflict', 'This time has passed. Ask for other times, or withdraw.', {
      kind: 'date_passed',
      field: 'approved_scheduled_at',
      at: scheduledAt.toISOString(),
    });
  }
  const trainer = await assertStillServes(tx, row.id, row.approvedTrainerStaffId, 'private-lesson');
  const dogIds = [dogs.lead, ...dogs.additional];
  await assertNoRemovedDog(tx, dogIds, 'yes');

  // The place is a pure function of the locked row: the suggested public spot, or else hers.
  const suggestedPlace = suggestedAddressOf(row);
  const place =
    suggestedPlace.lessonAddressLine1 === null
      ? { lessonSetting: row.lessonSetting, lessonAddress: lessonAddressColumnsOf(row) }
      : { lessonSetting: 'public' as const, lessonAddress: suggestedPlace };
  // The core the staff lesson book shares (item 85 part 2, `lib/lessonBooking.ts`): the
  // trainer's lock and calendar, the gates, the insert, the reminders.
  const book = (excludeBookingId?: string, oldMinutes?: number | null) =>
    bookLessonInTx(tx, {
      ownerId: row.ownerId,
      dogs,
      trainer,
      scheduledAt,
      durationMinutes: row.approvedDurationMinutes ?? oldMinutes ?? DEFAULT_LESSON_MINUTES,
      location: row.approvedLocation as NonNullable<typeof row.approvedLocation>,
      place,
      notes: row.staffNote,
      quotedPriceCents: row.approvedPriceCents as number,
      reader: 'family',
      now,
      ...(excludeBookingId !== undefined ? { excludeBookingId } : {}),
    });
  // Item 103 Slice 2: her yes to a suggested move books through the move's core (C5 under the
  // old lesson's lock), never counting her own old lesson as a clash, and cancels it as moved.
  // No notice: she tapped it herself (L1). Her route converts after, as built.
  const inserted =
    row.reschedulesBookingId === null
      ? await book()
      : await moveBookingInTx(tx, {
          request: row,
          now,
          log,
          reader: 'family',
          book: (old) => book(old.id, old.durationMinutes),
        });
  return { bookingId: inserted.bookingId, approvedByStaffId: row.approvedByStaffId };
}

function parseUuidParam(params: unknown): { id: string } {
  const parsed = uuidParamSchema.safeParse(params);
  if (!parsed.success) {
    throw new ApiError('bad_request', `invalid path: ${formatZodIssues(parsed.error)}`);
  }
  return parsed.data;
}
