import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { resolveAuthHook, requirePrincipal, type AuthRouteOptions } from '../auth/plugin.js';
import {
  CLASS_PLACE_MAX_CHARS,
  CLASS_TUTORIAL_LABEL_MAX_CHARS,
  CLASS_TUTORIAL_URL_MAX_CHARS,
  CLASS_WEEK_MAX_TUTORIALS,
  CLASS_WEEK_TEXT_MAX_CHARS,
  type ClassWeekWire,
  type PatchStaffClassMeetingsRequest,
  type StaffCohortWire,
} from '../contracts/wire.js';
import type { Equal, Expect } from '../contracts/typeAsserts.js';
import { hashRequestBody, requireIdempotencyKey, withMutation } from '../db/mutation.js';
import { classMeetingsRepository } from '../db/repositories/classMeetingsRepository.js';
import { cohortsRepository } from '../db/repositories/cohortsRepository.js';
import { ApiError } from '../lib/errors.js';
import { toClassWeekWire, toCohortWire } from '../lib/groupClassWire.js';
import { NO_NUL } from '../lib/messageText.js';
import { requireStaff } from '../lib/principalNarrows.js';
import { isNonBlank } from '../lib/signupFields.js';
import { uuidId } from '../lib/uuidId.js';
import { parseOrThrow } from '../lib/zodIssues.js';

/**
 * A running group class, week by week `[staff]` (her #110; wire 9.3.0-pre.4):
 *   GET   /staff/cohorts/:id         — a run and its weeks
 *   PATCH /staff/class-meetings/:id  — save one week: its place, and what staff posted for it
 *
 * Any staff role; an owner is 403. A save moves no credit and no money, and tells no family.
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

export function registerStaffGroupClassesRoute(
  app: FastifyInstance,
  opts: AuthRouteOptions = {},
): void {
  const authHook = resolveAuthHook(opts);

  app.get(
    '/staff/cohorts/:id',
    { preHandler: [authHook] },
    async (request): Promise<StaffCohortWire> => {
      requireStaff(requirePrincipal(request), "read a class's weeks");
      const { id } = parseOrThrow(idParamSchema, request.params, 'path');
      const cohort = await cohortsRepository.findById(id);
      if (cohort === undefined) throw new ApiError('not_found', `cohort ${id} not found`);
      const weeks = await classMeetingsRepository.findByCohort(id);
      return { cohort: toCohortWire(cohort), meetings: weeks.map(toClassWeekWire) };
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

      // cache-noop: of a class only its catalog row is cached, and a save changes none of it.
      const outcome = await withMutation<ClassWeekWire>(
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
          return { status: 200, body: toClassWeekWire(saved) };
        },
      );
      return outcome.body;
    },
  );
}
