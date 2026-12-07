import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { resolveAuthHook, type AuthRouteOptions } from '../auth/plugin.js';
import { ApiError } from '../lib/errors.js';
import { formatZodIssues } from '../lib/zodIssues.js';
import { toAnnouncementWire, type AnnouncementWire } from '../lib/announcementWire.js';
import { announcementsRepository } from '../db/repositories/announcementsRepository.js';
import { LOCATION_SLUGS } from '../db/schema/schema.js';

/**
 * `GET /announcements?location=` `[auth]` — school-wide announcements
 * catalog (DATA-CONTRACT §C announcements + §B Announcement). Not
 * owner-scoped — both owners and staff see the same list (staff might
 * want to confirm what owners are seeing).
 *
 * The `?location=` query param is the location `slug` (`fayetteville` /
 * `bentonville`) — the same value `announcements.target_location` stores
 * (FK `locations(slug)`), so it filters directly with no translation.
 *
 * Filter semantics:
 *   - no param → all live announcements (every target).
 *   - param set → school-wide rows (NULL target) + rows targeting that
 *     exact location.
 *
 * Ordering: pinned first, then newest published.
 *
 * Every live row goes to every caller, family or staff, whatever campus it is
 * marked for (item 82, design o-announce-signup §2.3, ruling 1): a bare read is
 * never narrowed to a family's home campus, so a closure reaches a family booked
 * at either campus. Since wire 9.3.0-pre.5 a row marked for a campus carries
 * `location` (its `target_location`) so the app can label it; a school-wide row
 * carries none. Staff write announcements through `/staff/announcements`
 * (`staffAnnouncements.ts`), and each write bumps this read's cache generation.
 * Since 9.3.0-pre.8 a row that takes sign-ups carries `signup` (its state and
 * capacity, item 66); the count and her own sign-up are read fresh at
 * `/announcements/:id/signup` (`announcementSignups.ts`), never from this cache.
 */

const LOCATION_VALUES = LOCATION_SLUGS;
type LocationKey = (typeof LOCATION_VALUES)[number];

const listQuerySchema = z.object({
  location: z.enum(LOCATION_VALUES).optional(),
});

export function registerAnnouncementsRoute(
  app: FastifyInstance,
  opts: AuthRouteOptions = {},
): void {
  const authHook = resolveAuthHook(opts);

  app.get(
    '/announcements',
    { preHandler: [authHook] },
    async (request): Promise<AnnouncementWire[]> => {
      const { location } = parseListQuery(request.query);
      const rows = await announcementsRepository.findLive(location ?? null);
      return rows.map((row) => toAnnouncementWire(row));
    },
  );
}

// ---- query parsing -------------------------------------------------------

function parseListQuery(query: unknown): { location?: LocationKey } {
  const parsed = listQuerySchema.safeParse(query);
  if (!parsed.success) {
    throw new ApiError('bad_request', `invalid query: ${formatZodIssues(parsed.error)}`);
  }
  return parsed.data;
}
