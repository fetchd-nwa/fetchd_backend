import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { resolveAuthHook, requirePrincipal, type AuthRouteOptions } from '../auth/plugin.js';
import {
  CLASS_ATTENDANCE_MARKS,
  CLASS_PLACE_MAX_CHARS,
  CLASS_TUTORIAL_LABEL_MAX_CHARS,
  CLASS_TUTORIAL_URL_MAX_CHARS,
  CLASS_WEEK_MAX_TUTORIALS,
  CLASS_WEEK_TEXT_MAX_CHARS,
  type BookingWire,
  type ClassWeekWire,
  type PatchStaffClassMeetingsRequest,
  type PutStaffBookingsClassAttendanceRequest,
  type StaffCohortWire,
} from '../contracts/wire.js';
import type { Equal, Expect } from '../contracts/typeAsserts.js';
import { hashRequestBody, requireIdempotencyKey, withMutation } from '../db/mutation.js';
import { bookingsRepository } from '../db/repositories/bookingsRepository.js';
import { classMeetingsRepository } from '../db/repositories/classMeetingsRepository.js';
import { cohortsRepository } from '../db/repositories/cohortsRepository.js';
import { bucketToChicagoDate } from '../lib/chicagoDate.js';
import { queueClassMoveNotices } from '../lib/classMoveNotice.js';
import { classWeekMedia } from '../lib/classWeekMedia.js';
import { ApiError } from '../lib/errors.js';
import { classWeekFields, toClassWeekWire, toCohortWire } from '../lib/groupClassWire.js';
import { NO_NUL } from '../lib/messageText.js';
import { pgTimestampToDate } from '../lib/pgTimestamp.js';
import { requireStaff } from '../lib/principalNarrows.js';
import { defaultR2Client, type R2Client } from '../lib/r2.js';
import { wireManyBookings } from '../lib/wireManyBookings.js';
import { isNonBlank } from '../lib/signupFields.js';
import { uuidId } from '../lib/uuidId.js';
import { parseOrThrow } from '../lib/zodIssues.js';

/**
 * A running group class, week by week `[staff]` (her #110; wire 9.3.0-pre.4; item 110 Slice 2,
 * wire 9.3.0-pre.90 (placeholder; main assigns)):
 *   GET   /staff/cohorts/:id                        — a run and its weeks, with their files
 *   PATCH /staff/class-meetings/:id                 — save one week: its place, and what staff posted for it
 *   PUT   /staff/bookings/:id/class-attendance      — one dog's mark at one class meeting
 *
 * Any staff role; an owner is 403. A save moves no credit and no money; a change of place before
 * the class tells its families (R3.6, `lib/classMoveNotice.ts`). A mark moves no credit and no
 * money, writes no check-in and never moves `last_seen_on` (R20).
 */

const idParamSchema = z.object({ id: uuidId() });

/**
 * Trimmed, within its limit, with no NUL. Half an emoji, which a box that stops at its limit can
 * leave, becomes U+FFFD: a `text` column would store that anyway, and `jsonb` refuses the half.
 */
function classText(max: number) {
  return z
    .string()
    .trim()
    .max(max)
    .refine(NO_NUL.check, NO_NUL.message)
    .transform((text) => text.replace(/\p{Surrogate}/gu, '\uFFFD'));
}

/** `http(s)` as it is stored, not only as a URL parser reads it, so every client reads it the same. */
function isWebLink(url: string): boolean {
  return /^https?:\/\//i.test(url) && URL.canParse(url);
}

const patchBodySchema = z
  .object({
    revision: z.number(),
    place_label: classText(CLASS_PLACE_MAX_CHARS)
      .transform((place) => (isNonBlank(place) ? place : null))
      .nullable()
      .optional(),
    learned: classText(CLASS_WEEK_TEXT_MAX_CHARS).optional(),
    homework: classText(CLASS_WEEK_TEXT_MAX_CHARS).optional(),
    tutorials: z
      .array(
        z
          .object({
            label: classText(CLASS_TUTORIAL_LABEL_MAX_CHARS).refine(
              isNonBlank,
              'must not be empty',
            ),
            url: classText(CLASS_TUTORIAL_URL_MAX_CHARS).refine(
              isWebLink,
              'must be an http or https link',
            ),
          })
          .strict(),
      )
      .max(CLASS_WEEK_MAX_TUTORIALS)
      .optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 1, 'names nothing to save');

/** Zod ↔ wire pin (§5.1.3). */
export type PatchStaffClassMeetingsBodyConformance = Expect<
  Equal<z.input<typeof patchBodySchema>, PatchStaffClassMeetingsRequest>
>;

const attendanceBodySchema = z.object({ mark: z.enum(CLASS_ATTENDANCE_MARKS).nullable() }).strict();

/** Zod ↔ wire pin (§5.1.3). */
export type PutStaffBookingsClassAttendanceBodyConformance = Expect<
  Equal<z.input<typeof attendanceBodySchema>, PutStaffBookingsClassAttendanceRequest>
>;

export interface StaffGroupClassesRouteOptions extends AuthRouteOptions {
  /** The routes' clock: the place push's "has the class started", and attendance's Chicago day. */
  now?: () => Date;
  /** Signs each week's files as it answers (contract tests inject the stub). */
  r2?: R2Client;
}

export function registerStaffGroupClassesRoute(
  app: FastifyInstance,
  opts: StaffGroupClassesRouteOptions = {},
): void {
  const authHook = resolveAuthHook(opts);
  const nowOf = opts.now ?? ((): Date => new Date());
  const r2 = opts.r2 ?? defaultR2Client;

  app.get(
    '/staff/cohorts/:id',
    { preHandler: [authHook] },
    async (request): Promise<StaffCohortWire> => {
      requireStaff(requirePrincipal(request), "read a class's weeks");
      const { id } = parseOrThrow(idParamSchema, request.params, 'path');
      const cohort = await cohortsRepository.findById(id);
      if (cohort === undefined) throw new ApiError('not_found', `cohort ${id} not found`);
      const weeks = await classMeetingsRepository.findByCohort(id);
      const media = await classWeekMedia(
        weeks.map((w) => w.id),
        r2,
      );
      return {
        cohort: toCohortWire(cohort),
        meetings: weeks.map((w) => toClassWeekWire(w, media.get(w.id) ?? [])),
      };
    },
  );

  app.patch(
    '/staff/class-meetings/:id',
    { preHandler: [authHook] },
    async (request): Promise<ClassWeekWire> => {
      const principal = requirePrincipal(request);
      requireStaff(principal, 'save a class week');
      const { id } = parseOrThrow(idParamSchema, request.params, 'path');
      const body = parseOrThrow(patchBodySchema, request.body, 'body');
      const { revision, ...edit } = body;
      const now = nowOf();

      // cache-noop: of a class only its catalog row is cached, and a save changes none of it.
      // The stored body is the week WITHOUT its files (r1 M1): a signed link is never stored.
      const outcome = await withMutation<Omit<ClassWeekWire, 'media'>>(
        {
          principal,
          idempotencyKey: requireIdempotencyKey(request.headers['idempotency-key']),
          endpoint: 'PATCH /staff/class-meetings/:id',
          // The path too: without it one key sent to a second week would answer the first.
          requestHash: hashRequestBody({ id, ...body }),
        },
        async (tx) => {
          const week = await classMeetingsRepository.lockLive(tx, id);
          if (week === undefined) throw new ApiError('not_found', `class meeting ${id} not found`);
          if (week.revision !== revision) {
            throw new ApiError('conflict', 'someone else saved this week first: read it again');
          }
          const saved = await classMeetingsRepository.save(tx, week, edit);
          // R3.6: a new place before the class tells its families, under the week's lock.
          await queueClassMoveNotices(tx, { before: week, saved, now });
          return { status: 200, body: classWeekFields(saved) };
        },
      );
      // After the transaction, on the first answer and on a replay alike: the week's files, read
      // and signed now (the `finishMedia` precedent, `media.ts`).
      const media = await classWeekMedia([id], r2);
      return { ...outcome.body, media: media.get(id) ?? [] };
    },
  );

  app.put(
    '/staff/bookings/:id/class-attendance',
    { preHandler: [authHook] },
    async (request): Promise<BookingWire> => {
      const principal = requirePrincipal(request);
      requireStaff(principal, 'mark class attendance');
      const { id } = parseOrThrow(idParamSchema, request.params, 'path');
      const body = parseOrThrow(attendanceBodySchema, request.body, 'body');
      const now = nowOf();

      // cache-noop: a mark is a column of one booking, and no cached read carries it.
      const outcome = await withMutation<BookingWire>(
        {
          principal,
          idempotencyKey: requireIdempotencyKey(request.headers['idempotency-key']),
          endpoint: 'PUT /staff/bookings/:id/class-attendance',
          requestHash: hashRequestBody({ id, ...body }),
        },
        async (tx) => {
          // Claim → this one booking row, and nothing after it (`db/locks.ts`).
          const row = await bookingsRepository.lockByIdNoKey(tx, id);
          if (row === undefined || row.expiredAt !== null) {
            throw new ApiError('not_found', `booking ${id} not found`);
          }
          if (row.category !== 'group-class') {
            throw new ApiError('conflict', `booking ${id} is not a group class meeting`);
          }
          if (row.status === 'cancelled') {
            throw new ApiError('conflict', `booking ${id} is cancelled, so it takes no attendance`);
          }
          if (row.status !== 'upcoming' && row.status !== 'past') {
            throw new ApiError(
              'conflict',
              `booking ${id} is not an upcoming or past class meeting`,
            );
          }
          // From the meeting's day in America/Chicago on: the day, never the instant or UTC's day.
          if (bucketToChicagoDate(now) < bucketToChicagoDate(pgTimestampToDate(row.scheduledAt))) {
            throw new ApiError(
              'conflict',
              `booking ${id} is a class meeting on a later day, so it takes no attendance yet`,
            );
          }
          await bookingsRepository.setClassAttendance(tx, id, body.mark);
          const updated = await bookingsRepository.findFullByIdInTx(tx, id);
          if (updated === undefined)
            throw new Error(`class meeting ${id}: row vanished after its mark`);
          const [wire] = await wireManyBookings([updated], { now, viewer: 'staff', runner: tx });
          if (wire === undefined)
            throw new Error(`class meeting ${id}: wire assembly returned no row`);
          return { status: 200, body: wire };
        },
      );
      return outcome.body;
    },
  );
}
