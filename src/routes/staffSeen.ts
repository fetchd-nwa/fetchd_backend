import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { resolveAuthHook, requirePrincipal, type AuthRouteOptions } from '../auth/plugin.js';
import { STAFF_SEEN_SCREENS } from '../contracts/wire.js';
import type { PostStaffSeenRequest, PostStaffSeenResponse } from '../contracts/wire.js';
import type { Equal, Expect } from '../contracts/typeAsserts.js';
import { hashRequestBody, requireIdempotencyKey, withMutation } from '../db/mutation.js';
import { bookingsRepository } from '../db/repositories/bookingsRepository.js';
import { staffSeenRepository } from '../db/repositories/staffSeenRepository.js';
import { LOCATION_SLUGS } from '../db/schema/schema.js';
import { ApiError } from '../lib/errors.js';
import { requireStaff } from '../lib/principalNarrows.js';
import { wireManyBookings } from '../lib/wireManyBookings.js';
import { formatZodIssues } from '../lib/zodIssues.js';

/**
 * `POST /staff/seen` `[staff]`, any role (9.3.0-pre.18; her #132; designs/o-portal-badges.md
 * §4.2, §5): the caller looked at Bookings, Lodging or Lessons & Board & Train for these
 * campuses. It answers what the look stopped counting, then moves the caller's own marks.
 *
 * One transaction, in this order: the marks as they stand, the list they give, the marks moved.
 * The list and the bell's counts are one predicate (`bookingsRepository`), so what is listed is
 * what was counted. No money, no booking and no other staffer's row is touched.
 */

/** The newest orders a look lists (design §4.2, R1-M1); the rest are cleared and counted in `more`. */
const LISTED_ORDERS_MAX = 20;

const seenBodySchema = z
  .object({
    screen: z.enum(STAFF_SEEN_SCREENS),
    locations: z
      .array(z.enum(LOCATION_SLUGS))
      .min(1)
      .max(LOCATION_SLUGS.length)
      .refine(
        (locations) => new Set(locations).size === locations.length,
        'names a location twice',
      ),
  })
  .strict();

/** §5.1.3 pin: see `PostBookingsBodyConformance` in `routes/bookings.ts`. */
export type PostStaffSeenBodyConformance = Expect<
  Equal<z.input<typeof seenBodySchema>, PostStaffSeenRequest>
>;

export interface StaffSeenRouteOptions extends AuthRouteOptions {
  /** The clock the listed bookings are wired by (`can_cancel`). Never the marks': those are the
   *  database's, as `bookings.created_at` is. */
  now?: () => Date;
}

export function registerStaffSeenRoute(
  app: FastifyInstance,
  opts: StaffSeenRouteOptions = {},
): void {
  const authHook = resolveAuthHook(opts);
  const nowFactory = opts.now ?? ((): Date => new Date());

  app.post(
    '/staff/seen',
    { preHandler: [authHook] },
    async (request, reply): Promise<PostStaffSeenResponse> => {
      const principal = requirePrincipal(request);
      requireStaff(principal, 'mark a portal screen seen');
      const idempotencyKey = requireIdempotencyKey(request.headers['idempotency-key']);
      const { screen, locations } = parseBody(request.body);
      const { staffId } = principal;

      // cache-noop: the bell is not cached, and a mark changes no §3-cached read.
      const outcome = await withMutation<PostStaffSeenResponse>(
        {
          principal,
          idempotencyKey,
          endpoint: 'POST /staff/seen',
          // The staff id too: every staff claim is stored with no owner, so without it another
          // staffer's key and body would replay this one's answer (design R1-L1).
          requestHash: hashRequestBody({ staff_id: staffId, screen, locations }),
        },
        async (tx) => {
          const seen = await staffSeenRepository.thresholds(tx, staffId);
          const { rows, orders } = await bookingsRepository.listNewForStaff(tx, {
            staffId,
            seen,
            screen,
            locations,
            limit: LISTED_ORDERS_MAX,
          });
          await staffSeenRepository.markSeen(tx, { staffId, screen, locations });
          const bookings = await wireManyBookings(rows, {
            now: nowFactory(),
            viewer: 'staff',
            runner: tx,
          });
          return {
            status: 200,
            body: { bookings, more: Math.max(0, orders - LISTED_ORDERS_MAX) },
          };
        },
      );
      reply.code(outcome.status);
      return outcome.body;
    },
  );
}

function parseBody(body: unknown): PostStaffSeenRequest {
  const parsed = seenBodySchema.safeParse(body);
  if (!parsed.success) {
    throw new ApiError('bad_request', `invalid body: ${formatZodIssues(parsed.error)}`);
  }
  return parsed.data;
}
