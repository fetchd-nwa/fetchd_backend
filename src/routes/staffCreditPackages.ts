import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  requirePrincipal,
  requireStaffRole,
  resolveAuthHook,
  type AuthRouteOptions,
} from '../auth/plugin.js';
import { assertCreditEditRole } from '../auth/requireCreditEditRole.js';
import type { Equal, Expect } from '../contracts/typeAsserts.js';
import {
  CREDIT_TIERS,
  type GetStaffCreditPackagesQuery,
  type PackageChangedDetails,
  type PackageStartNotAllowedDetails,
  type PatchStaffCreditPackagesRequest,
  type PostStaffCreditPackagesRequest,
  type RetiredStaffCreditPackageWire,
  type StaffCreditPackageWire,
} from '../contracts/wire.js';
import { db } from '../db/client.js';
import { withCreditCatalogLock } from '../db/locks.js';
import { hashRequestBody, requireIdempotencyKey, withMutation } from '../db/mutation.js';
import {
  ScheduledRowReferencedError,
  creditPackagesInvalidationPattern,
  creditPackagesRepository,
  toStaffWire,
  versionOf,
  type CatalogKeyRow,
  type KeyRows,
} from '../db/repositories/creditPackagesRepository.js';
import { settingsRepository } from '../db/repositories/settingsRepository.js';
import { LOCATION_SLUGS, bookingMode, type LocationKey } from '../db/schema/schema.js';
import type { Tx } from '../db/tx.js';
import { planCatalogEdit, type CatalogWrite } from '../lib/catalogEdit.js';
import { bucketChicagoToday, isValidCalendarDate } from '../lib/chicagoDate.js';
import { assertProgramOffered } from '../lib/createDayProgramBookings.js';
import { ApiError } from '../lib/errors.js';
import { requireStaff } from '../lib/principalNarrows.js';
import { passesRoleList } from '../lib/staffCapabilities.js';
import { parseOrThrow } from '../lib/zodIssues.js';

/**
 * The staff offerings (her item 81, "offerings should have a edit, create, delete - basic
 * crud"; designs/o-offerings-crud.md §2.5–§2.10). Four verbs on the credit-package catalog:
 *
 * - `GET /staff/credit-packages?location=` — any staff role. Every pack selling at the
 *   campus today, with its coming terms (`upcoming`), `version` and `start_window`, read from
 *   the database, never from the shop's cache.
 * - `POST /staff/credit-packages` — owner or manager. A new pack sells at once (her default
 *   1); the server names its key from the label and the campus.
 * - `PATCH /staff/credit-packages/:key` — a name, Popular or `expiry_months` applies at once
 *   (a successor opens today, or today's row is corrected in place); a price or credit
 *   change sells on a day staff pick (`starts_on`), at least 30 days out (Chicago), as a
 *   scheduled row (`lib/catalogEdit.ts`, T0–T5; her #114, designs/o-price-start-date.md).
 *   A day before this change's first allowed day is 422 `package_start_not_allowed`, nothing
 *   written; there is no latest day. `expiry_months` needs the credit hand-edit list, as
 *   before item 81; any other field owner or manager; a body with both, both (§2.9).
 * - `POST /staff/credit-packages/:key/retire` — owner or manager. Her "delete": the pack
 *   stops selling at once (its window closed at today), and a scheduled change on it is
 *   cancelled.
 *
 * Every write is one transaction under the campus's catalog lock (`withCreditCatalogLock`),
 * records its staffer (`created_by_staff_id` on each INSERT; the audit trigger, with
 * `withMutation`'s actor, on each UPDATE and DELETE), and wipes the campus's cached shop in
 * the request. A row's price, credits, key, campus, program, tier, single_day and first day
 * are written once (the M5.41 trigger), so credits already bought keep what they bought.
 * Never DELETE, with one exception: a scheduled row (first day after today) cancelled or
 * replaced before its first day, which no purchase can reference (the FK refuses if one
 * did, the midnight straddle: 409 `package_changed`); the audit trigger keeps it whole.
 */

// The same bound as `routes/creditPackages.ts`'s path param: a key is `[a-z0-9-]`.
const keyParamSchema = z.object({
  key: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9-]+$/i, 'key must be alphanumeric with dashes'),
});

const MIN_EXPIRY_MONTHS = 1;
// `CHECK (expiry_months > 0)` alone would let a fat finger stamp a lot centuries out.
const MAX_EXPIRY_MONTHS = 120;

const expiryMonthsSchema = z.number().int().min(MIN_EXPIRY_MONTHS).max(MAX_EXPIRY_MONTHS);
const labelSchema = z.string().trim().min(1).max(60);
// A one-credit row is a single day, and single days are not made or re-counted here (§2.8).
const creditsSchema = z.number().int().min(2).max(100);
const priceCentsSchema = z.number().int().min(100).max(1_000_000);
/**
 * A Chicago calendar day (her #114): the shape pins a four-digit year, the bound day order
 * as string order needs ('10000-01-01' would sort before '2026-06-18'); `isValidCalendarDate`
 * refuses a shape that is no day. The pair every Chicago day on the wire gets
 * (`staffBookings.ts`'s `chicagoDayField`). Not a policy limit: there is no latest day.
 */
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const startsOnSchema = z
  .string()
  .regex(ISO_DATE, 'must be YYYY-MM-DD')
  .refine(isValidCalendarDate, 'not a real calendar date');

const staffQuerySchema = z.object({ location: z.enum(LOCATION_SLUGS) });

/** Zod ↔ wire pin (design §5.1.3, `z.input`). */
export type GetStaffCreditPackagesQueryConformance = Expect<
  Equal<z.input<typeof staffQuerySchema>, GetStaffCreditPackagesQuery>
>;

const createBodySchema = z
  .object({
    location: z.enum(LOCATION_SLUGS),
    mode: z.enum(bookingMode.enumValues),
    tier: z.enum(CREDIT_TIERS),
    label: labelSchema,
    credits: creditsSchema,
    price_cents: priceCentsSchema,
    expiry_months: expiryMonthsSchema,
    is_popular: z.boolean().optional(),
  })
  .strict();

/** Zod ↔ wire pin (design §5.1.3, `z.input`). */
export type PostStaffCreditPackagesBodyConformance = Expect<
  Equal<z.input<typeof createBodySchema>, PostStaffCreditPackagesRequest>
>;

const patchBodySchema = z
  .object({
    expiry_months: expiryMonthsSchema.optional(),
    label: labelSchema.optional(),
    is_popular: z.boolean().optional(),
    price_cents: priceCentsSchema.optional(),
    credits: creditsSchema.optional(),
    expected_version: z.string().min(1).max(64).optional(),
    starts_on: startsOnSchema.optional(),
  })
  .strict()
  .superRefine((body, ctx) => {
    const edits = [
      body.expiry_months,
      body.label,
      body.is_popular,
      body.price_cents,
      body.credits,
      body.starts_on,
    ];
    if (edits.every((field) => field === undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'at least one of expiry_months, label, is_popular, price_cents, credits, starts_on',
      });
    }
    if (hasOwnerOrManagerField(body) && body.expected_version === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['expected_version'],
        message: 'expected_version is required with label, is_popular, price_cents, credits or starts_on',
      });
    }
  });

/** Zod ↔ wire pin (design §5.1.3, `z.input`). */
export type PatchStaffCreditPackagesBodyConformance = Expect<
  Equal<z.input<typeof patchBodySchema>, PatchStaffCreditPackagesRequest>
>;

// The stop takes an empty body, as `POST /requests/:id/confirm` (no wire type).
const retireBodySchema = z.object({}).strict();

/** A field of the PATCH that only the owner or a manager may send (§2.9). */
function hasOwnerOrManagerField(body: {
  label?: string;
  is_popular?: boolean;
  price_cents?: number;
  credits?: number;
  starts_on?: string;
}): boolean {
  return (
    body.label !== undefined ||
    body.is_popular !== undefined ||
    body.price_cents !== undefined ||
    body.credits !== undefined ||
    body.starts_on !== undefined
  );
}

const OWNER_OR_MANAGER: ReadonlySet<string> = new Set(['owner', 'manager']);

/**
 * The PATCH's `preHandler` (§2.9): a staff role that is owner, manager, or on the credit
 * hand-edit list goes on to the body; any other staff role is 403
 * `credit_edit_role_required` before the body is read (as before item 81), a family 403
 * `forbidden`. The per-field rule runs in the handler, after the body parses.
 */
async function requireCatalogEditor(request: FastifyRequest): Promise<void> {
  const principal = request.principal;
  if (!principal) {
    throw new ApiError('unauthenticated', 'requireCatalogEditor used without authenticate');
  }
  if (principal.kind !== 'staff') {
    throw new ApiError('forbidden', 'staff role required');
  }
  if (OWNER_OR_MANAGER.has(principal.role)) return;
  const { credit_hand_edit_roles: roles } = await settingsRepository.staff();
  if (!passesRoleList(principal.role, roles)) {
    throw new ApiError(
      'credit_edit_role_required',
      `the ${principal.role} role is not on the credit edit list`,
    );
  }
}

export interface StaffCreditPackagesRouteOptions extends AuthRouteOptions {
  /** Injectable clock: "today" picks the selling row, dates a successor and a change's first day. */
  now?: () => Date;
}

export function registerStaffCreditPackagesRoute(
  app: FastifyInstance,
  opts: StaffCreditPackagesRouteOptions = {},
): void {
  const authHook = resolveAuthHook(opts);
  const nowFactory = opts.now ?? ((): Date => new Date());
  const ownerOrManager = requireStaffRole('owner', 'manager');

  /**
   * The 409 `package_changed` of a refused DELETE (the midnight straddle, §2.4), with the
   * pack as it now reads: `today` is read again, so a pack whose scheduled change began
   * selling while the request ran reads that change selling.
   */
  async function packChanged(tx: Tx, key: string): Promise<never> {
    const today = bucketChicagoToday(nowFactory());
    const rows = await creditPackagesRepository.rowsOfKey(tx, key, today);
    if (rows.selling === undefined) {
      throw new ApiError('not_found', `credit package ${key} not found or retired`);
    }
    const details: PackageChangedDetails = {
      kind: 'package_changed',
      package: toStaffWire({ ...rows, selling: rows.selling }, today),
    };
    throw new ApiError(
      'package_changed',
      `credit package ${key}: its scheduled change began selling`,
      details,
    );
  }

  // --- GET /staff/credit-packages ----------------------------------------
  app.get(
    '/staff/credit-packages',
    { preHandler: [authHook] },
    async (request): Promise<StaffCreditPackageWire[]> => {
      const principal = requirePrincipal(request);
      requireStaff(principal, 'read the offerings');
      const { location } = parseOrThrow(staffQuerySchema, request.query, 'query');
      return creditPackagesRepository.findStaffCatalog(
        db,
        location,
        bucketChicagoToday(nowFactory()),
      );
    },
  );

  // --- POST /staff/credit-packages ---------------------------------------
  app.post(
    '/staff/credit-packages',
    { preHandler: [authHook, ownerOrManager] },
    async (request, reply): Promise<StaffCreditPackageWire> => {
      const principal = requirePrincipal(request);
      requireStaff(principal, 'create a credit package');
      const body = parseOrThrow(createBodySchema, request.body, 'body');
      const idempotencyKey = requireIdempotencyKey(request.headers['idempotency-key']);
      if (body.tier === 'alumni' && body.mode === 'school') {
        throw new ApiError('pool_not_bookable', 'alumni credits pay for day care only');
      }

      const outcome = await withMutation<StaffCreditPackageWire>(
        {
          principal,
          idempotencyKey,
          endpoint: 'POST /staff/credit-packages',
          requestHash: hashRequestBody(body),
          patternsToInvalidate: (wire) => [creditPackagesInvalidationPattern(wire.location)],
        },
        async (tx) =>
          withCreditCatalogLock(tx, body.location, async () => {
            const today = bucketChicagoToday(nowFactory());
            assertProgramOffered(
              await settingsRepository.dayCampus(body.location, tx),
              body.mode === 'school' ? 'day-school' : 'day-care',
            );
            await assertLabelFree(tx, body.location, body.label, today);
            const key = await creditPackagesRepository.nextFreeKey(tx, body.label, body.location);
            await creditPackagesRepository.insertRow(tx, {
              key,
              location: body.location,
              mode: body.mode,
              tier: body.tier,
              single_day: false,
              credits: body.credits,
              price_cents: body.price_cents,
              label: body.label,
              is_popular: body.is_popular ?? false,
              expiry_months: body.expiry_months,
              effective_from: today,
              effective_to: null,
              created_by_staff_id: principal.staffId,
            });
            const rows = await creditPackagesRepository.rowsOfKey(tx, key, today);
            if (rows.selling === undefined) throw new Error(`created pack ${key} does not read back`);
            return { status: 201, body: toStaffWire({ ...rows, selling: rows.selling }, today) };
          }),
      );

      reply.code(outcome.status);
      return outcome.body;
    },
  );

  // --- PATCH /staff/credit-packages/:key ---------------------------------
  app.patch(
    '/staff/credit-packages/:key',
    { preHandler: [authHook, requireCatalogEditor] },
    async (request): Promise<StaffCreditPackageWire> => {
      const principal = requirePrincipal(request);
      requireStaff(principal, 'edit a credit package');
      const { key } = parseOrThrow(keyParamSchema, request.params, 'path');
      const body = parseOrThrow(patchBodySchema, request.body, 'body');
      const idempotencyKey = requireIdempotencyKey(request.headers['idempotency-key']);
      // The roles by field, after the body parses and before any read (§2.9).
      if (hasOwnerOrManagerField(body) && !OWNER_OR_MANAGER.has(principal.role)) {
        throw new ApiError(
          'forbidden',
          'a name, Popular, price, credit or start day change needs the owner or manager role',
        );
      }
      if (body.expiry_months !== undefined) await assertCreditEditRole(principal);

      const outcome = await withMutation<StaffCreditPackageWire>(
        {
          principal,
          idempotencyKey,
          endpoint: 'PATCH /staff/credit-packages/:key',
          requestHash: hashRequestBody({ key, ...body }),
          patternsToInvalidate: (wire) => [creditPackagesInvalidationPattern(wire.location)],
        },
        async (tx) => {
          const location = await creditPackagesRepository.keyLocation(tx, key);
          if (location === undefined) {
            throw new ApiError('not_found', `credit package ${key} not found or retired`);
          }
          return withCreditCatalogLock(tx, location, async () => {
            // Read after the lock, once: every write below dates from this day.
            const today = bucketChicagoToday(nowFactory());
            const rows = await creditPackagesRepository.rowsOfKey(tx, key, today);
            const { selling, scheduled } = rows;
            if (selling === undefined) {
              throw new ApiError('not_found', `credit package ${key} not found or retired`);
            }
            if (body.expected_version !== undefined && body.expected_version !== versionOf(rows)) {
              const details: PackageChangedDetails = {
                kind: 'package_changed',
                package: toStaffWire({ ...rows, selling }, today),
              };
              throw new ApiError(
                'package_changed',
                `credit package ${key} changed after it was read`,
                details,
              );
            }
            if (selling.single_day && body.credits !== undefined) {
              throw new ApiError('invalid_payload', 'a single day is one credit: its credits stay 1');
            }
            const plan = planCatalogEdit({
              selling,
              ...(scheduled !== undefined ? { scheduled } : {}),
              body,
              today,
            });
            // Her #114: a start day before this change's floor, before any label check or write.
            if ('refused' in plan) {
              const details: PackageStartNotAllowedDetails = {
                kind: 'package_start_not_allowed',
                earliest: plan.refused.earliest,
                package: toStaffWire({ ...rows, selling }, today),
              };
              throw new ApiError(
                'package_start_not_allowed',
                `credit package ${key}: ${body.starts_on ?? 'the start day'} is before ${plan.refused.earliest}`,
                details,
              );
            }
            if (plan.atOnce.label !== undefined) {
              await assertLabelFree(tx, location, plan.atOnce.label, today, key);
            }
            try {
              // A savepoint: a refused DELETE (23503) fails its statement's transaction.
              await tx.transaction(async (sp) =>
                runWrites(sp, { ...rows, selling }, plan.writes, principal.staffId),
              );
            } catch (err) {
              if (!(err instanceof ScheduledRowReferencedError)) throw err;
              return packChanged(tx, key);
            }
            const after = await creditPackagesRepository.rowsOfKey(tx, key, today);
            if (after.selling === undefined) throw new Error(`edited pack ${key} does not read back`);
            return { status: 200, body: toStaffWire({ ...after, selling: after.selling }, today) };
          });
        },
      );

      return outcome.body;
    },
  );

  // --- POST /staff/credit-packages/:key/retire ---------------------------
  app.post(
    '/staff/credit-packages/:key/retire',
    { preHandler: [authHook, ownerOrManager] },
    async (request): Promise<RetiredStaffCreditPackageWire> => {
      const principal = requirePrincipal(request);
      requireStaff(principal, 'stop selling a credit package');
      const { key } = parseOrThrow(keyParamSchema, request.params, 'path');
      parseOrThrow(retireBodySchema, request.body ?? {}, 'body');
      const idempotencyKey = requireIdempotencyKey(request.headers['idempotency-key']);

      const outcome = await withMutation<RetiredStaffCreditPackageWire>(
        {
          principal,
          idempotencyKey,
          endpoint: 'POST /staff/credit-packages/:key/retire',
          requestHash: hashRequestBody({ key }),
          patternsToInvalidate: (wire) => [creditPackagesInvalidationPattern(wire.location)],
        },
        async (tx) => {
          const location = await creditPackagesRepository.keyLocation(tx, key);
          if (location === undefined) {
            throw new ApiError('not_found', `credit package ${key} not found or retired`);
          }
          return withCreditCatalogLock(tx, location, async () => {
            const today = bucketChicagoToday(nowFactory());
            const { selling, scheduled } = await creditPackagesRepository.rowsOfKey(tx, key, today);
            if (selling === undefined) {
              throw new ApiError('not_found', `credit package ${key} not found or retired`);
            }
            if (selling.single_day) {
              throw new ApiError('invalid_payload', 'a single day is not stopped here');
            }
            try {
              // A savepoint, as the PATCH's: the scheduled change first, then the selling row.
              await tx.transaction(async (sp) => {
                if (scheduled !== undefined) {
                  await creditPackagesRepository.deleteScheduled(sp, scheduled.id);
                }
                await creditPackagesRepository.closeAt(sp, selling.id, today);
              });
            } catch (err) {
              if (!(err instanceof ScheduledRowReferencedError)) throw err;
              return packChanged(tx, key);
            }
            const body: RetiredStaffCreditPackageWire = {
              key,
              location,
              stopped_on: today,
              ...(scheduled !== undefined
                ? {
                    cancelled_upcoming: {
                      price_cents: scheduled.price_cents,
                      credits: scheduled.credits,
                      starts_on: scheduled.effective_from,
                    },
                  }
                : {}),
            };
            return { status: 200, body };
          });
        },
      );

      return outcome.body;
    },
  );
}

/** 409 `package_label_taken` when another pack selling or scheduled at the campus has the label. */
async function assertLabelFree(
  tx: Tx,
  location: LocationKey,
  label: string,
  today: string,
  exceptKey?: string,
): Promise<void> {
  if (await creditPackagesRepository.labelTaken(tx, location, label, today, exceptKey)) {
    throw new ApiError('package_label_taken', `another package at ${location} is named "${label}"`);
  }
}

/** A row's columns for an INSERT that copies it, its id left behind. */
function copyOf(row: CatalogKeyRow): Omit<CatalogKeyRow, 'id'> {
  return {
    key: row.key,
    location: row.location,
    mode: row.mode,
    tier: row.tier,
    single_day: row.single_day,
    credits: row.credits,
    price_cents: row.price_cents,
    label: row.label,
    is_popular: row.is_popular,
    expiry_months: row.expiry_months,
    effective_from: row.effective_from,
    effective_to: row.effective_to,
  };
}

/** Runs the planner's writes in order (`lib/catalogEdit.ts`), each INSERT with its staffer. */
async function runWrites(
  tx: Tx,
  rows: KeyRows & { selling: CatalogKeyRow },
  writes: readonly CatalogWrite[],
  staffId: string,
): Promise<void> {
  let selling: CatalogKeyRow = rows.selling;
  let scheduled: CatalogKeyRow | undefined = rows.scheduled;
  for (const write of writes) {
    switch (write.op) {
      case 'correct-selling':
        await creditPackagesRepository.updateAtOnce(tx, selling.id, write.fields);
        selling = { ...selling, ...write.fields };
        break;
      case 'end-selling':
        if (write.at === null) await creditPackagesRepository.reopen(tx, selling.id);
        else await creditPackagesRepository.closeAt(tx, selling.id, write.at);
        selling = { ...selling, effective_to: write.at };
        break;
      case 'open-selling': {
        const next = {
          ...copyOf(selling),
          ...write.fields,
          effective_from: write.from,
          effective_to: write.to,
        };
        const id = await creditPackagesRepository.insertRow(tx, {
          ...next,
          created_by_staff_id: staffId,
        });
        selling = { ...next, id };
        break;
      }
      case 'correct-scheduled':
        if (scheduled === undefined) throw new Error('correct-scheduled with no scheduled row');
        await creditPackagesRepository.updateAtOnce(tx, scheduled.id, write.fields);
        scheduled = { ...scheduled, ...write.fields };
        break;
      case 'delete-scheduled':
        if (scheduled === undefined) throw new Error('delete-scheduled with no scheduled row');
        await creditPackagesRepository.deleteScheduled(tx, scheduled.id);
        scheduled = undefined;
        break;
      case 'schedule': {
        const next = {
          ...copyOf(selling),
          price_cents: write.price_cents,
          credits: write.credits,
          effective_from: write.from,
          effective_to: null,
        };
        const id = await creditPackagesRepository.insertRow(tx, {
          ...next,
          created_by_staff_id: staffId,
        });
        scheduled = { ...next, id };
        break;
      }
    }
  }
}
