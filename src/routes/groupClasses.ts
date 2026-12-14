import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { resolveAuthHook, requirePrincipal, type AuthRouteOptions } from '../auth/plugin.js';
import { classWeekMedia } from '../lib/classWeekMedia.js';
import { defaultR2Client, type R2Client } from '../lib/r2.js';
import { classMeetingsRepository } from '../db/repositories/classMeetingsRepository.js';
import { enrollmentsRepository } from '../db/repositories/enrollmentsRepository.js';
import { ApiError } from '../lib/errors.js';
import { formatZodIssues } from '../lib/zodIssues.js';
import { pgEnumTuple } from '../lib/pgEnumTuple.js';
import {
  computeEligibility,
  toClassWeekWire,
  toCohortWire,
  toGroupClassWire,
  type CohortWire,
  type GroupClassWire,
  type GroupEligibilityWire,
} from '../lib/groupClassWire.js';
import { uuidId } from '../lib/uuidId.js';
import { groupClassesRepository } from '../db/repositories/groupClassesRepository.js';
import { cohortsRepository } from '../db/repositories/cohortsRepository.js';
import { dogCompletedClassesRepository } from '../db/repositories/dogCompletedClassesRepository.js';
import { groupClassKey } from '../db/schema/schema.js';
import type { GetCohortWeeksResponse, GetDogsGroupEligibilityQuery } from '../contracts/wire.js';
import type { Equal, Expect } from '../contracts/typeAsserts.js';

/**
 * Group-class read surface (DATA-CONTRACT §C group-classes):
 *   GET /group-classes                       — catalog
 *   GET /group-classes/:key                  — single class
 *   GET /group-classes/:key/cohorts          — cohorts for one class
 *   GET /cohorts/:id                         — single cohort
 *   GET /cohorts/:id/weeks                   — its weeks, for staff and its families (item 110)
 *   GET /dogs/:id/group-eligibility?class=   — R7 server-derived check
 *
 * The first four are catalog reads — owner + staff both see the same
 * data (no per-user scoping). Eligibility is owner-only (dog ownership-
 * checked, 404 same response as not-found so ids don't enumerate).
 *
 * Wire shapes:
 *   - GroupClass: `price_per_dog_cents` (cents on the wire); `age_range?`
 *     optional-omit. Ordering enum-natural via the repo's `ORDER BY key`.
 *   - Cohort: `capacity` additive (Day-6a); `end_date?` optional-omit
 *     (open-enrollment cohorts have no end). Ordering by `start_date` ASC.
 *   - GroupEligibility: `missing_prereq_options?` omitted when eligible
 *     (Day-4a convention); emits the OR-list when ineligible. OR-prereq
 *     semantics: a class is eligible iff the dog has completed AT LEAST
 *     ONE of the prereq options (or the class has none).
 */
const GROUP_CLASS_KEY_VALUES = pgEnumTuple(groupClassKey);

const groupClassParamSchema = z.object({
  key: z.enum(GROUP_CLASS_KEY_VALUES),
});

const uuidParamSchema = z.object({
  id: uuidId(),
});

const eligibilityQuerySchema = z.object({
  class: z.enum(GROUP_CLASS_KEY_VALUES),
});

/** Zod ↔ wire pin (designs/wire-contract-completion.md §5.1.3), query-string
 *  half. `z.input`, not `z.infer`; exported so no unused-locals rule eats it. */
export type GetDogsGroupEligibilityQueryConformance = Expect<
  Equal<z.input<typeof eligibilityQuerySchema>, GetDogsGroupEligibilityQuery>
>;

export interface GroupClassesRouteOptions extends AuthRouteOptions {
  /** Signs each week's files in `GET /cohorts/:id/weeks` (contract tests inject the stub). */
  r2?: R2Client;
}

export function registerGroupClassesRoute(
  app: FastifyInstance,
  opts: GroupClassesRouteOptions = {},
): void {
  const authHook = resolveAuthHook(opts);
  const r2 = opts.r2 ?? defaultR2Client;

  // --- GET /group-classes -------------------------------------------------
  app.get('/group-classes', { preHandler: [authHook] }, async (): Promise<GroupClassWire[]> => {
    const rows = await groupClassesRepository.findAll();
    return rows.map(toGroupClassWire);
  });

  // --- GET /group-classes/:key --------------------------------------------
  app.get(
    '/group-classes/:key',
    { preHandler: [authHook] },
    async (request): Promise<GroupClassWire> => {
      const { key } = parseGroupClassParam(request.params);
      const row = await groupClassesRepository.findByKey(key);
      if (row === undefined) {
        throw new ApiError('not_found', `group class ${key} not found`);
      }
      return toGroupClassWire(row);
    },
  );

  // --- GET /group-classes/:key/cohorts ------------------------------------
  app.get(
    '/group-classes/:key/cohorts',
    { preHandler: [authHook] },
    async (request): Promise<CohortWire[]> => {
      const { key } = parseGroupClassParam(request.params);
      const rows = await cohortsRepository.findByClassKey(key);
      return rows.map(toCohortWire);
    },
  );

  // --- GET /cohorts/:id ---------------------------------------------------
  app.get('/cohorts/:id', { preHandler: [authHook] }, async (request): Promise<CohortWire> => {
    const { id } = parseUuidParam(request.params);
    const row = await cohortsRepository.findById(id);
    if (row === undefined) {
      throw new ApiError('not_found', `cohort ${id} not found`);
    }
    return toCohortWire(row);
  });

  // --- GET /cohorts/:id/weeks ---------------------------------------------
  // Item 110 Slice 2 (wire 9.3.0-pre.90 (placeholder; main assigns)): a run's live weeks with
  // what staff posted for each, its files signed as it answers. Any staff role; or an owner with
  // a dog in the run by `GET /enrollments`' own rule (`enrolledClassRow`). An unknown or expired
  // run and an owner not in it read one and the same 404, so existence never leaks.
  app.get(
    '/cohorts/:id/weeks',
    { preHandler: [authHook] },
    async (request): Promise<GetCohortWeeksResponse> => {
      const principal = requirePrincipal(request);
      const { id } = parseUuidParam(request.params);
      const cohort = await cohortsRepository.findById(id);
      if (
        cohort === undefined ||
        (principal.kind === 'owner' &&
          !(await enrollmentsRepository.ownerHasRun(principal.ownerId, id)))
      ) {
        throw new ApiError('not_found', `cohort ${id} not found`);
      }
      const weeks = await classMeetingsRepository.findByCohort(id);
      const media = await classWeekMedia(
        weeks.map((w) => w.id),
        r2,
      );
      return weeks.map((w) => toClassWeekWire(w, media.get(w.id) ?? []));
    },
  );

  // --- GET /dogs/:id/group-eligibility?class= ----------------------------
  // Owner-scoped via dog ownership. Same 404 response for unknown dog OR
  // dog-not-yours OR (the only other case the route maps to 404 here) an
  // unknown class key would have been rejected by Zod at parse-time. The
  // R7-server-derived branch lives in `computeEligibility` (pure).
  app.get(
    '/dogs/:id/group-eligibility',
    { preHandler: [authHook] },
    async (request): Promise<GroupEligibilityWire> => {
      const principal = requirePrincipal(request);
      const { id: dogId } = parseUuidParam(request.params);
      const { class: classKey } = parseEligibilityQuery(request.query);
      if (principal.kind !== 'owner') {
        throw new ApiError('not_found', `dog ${dogId} not found`);
      }
      const completedKeys = await dogCompletedClassesRepository.findCompletedKeysForOwnedDog(
        dogId,
        principal.ownerId,
      );
      if (completedKeys === undefined) {
        throw new ApiError('not_found', `dog ${dogId} not found`);
      }
      const prereqOptions = await groupClassesRepository.findPrereqOptionsForClass(classKey);
      return computeEligibility(classKey, prereqOptions, completedKeys);
    },
  );
}

// ---- query/param parsing --------------------------------------------

function parseGroupClassParam(params: unknown): z.infer<typeof groupClassParamSchema> {
  const parsed = groupClassParamSchema.safeParse(params);
  if (!parsed.success) {
    throw new ApiError('bad_request', `invalid path: ${formatZodIssues(parsed.error)}`);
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

function parseEligibilityQuery(query: unknown): z.infer<typeof eligibilityQuerySchema> {
  const parsed = eligibilityQuerySchema.safeParse(query);
  if (!parsed.success) {
    throw new ApiError('bad_request', `invalid query: ${formatZodIssues(parsed.error)}`);
  }
  return parsed.data;
}
