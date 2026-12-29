import { eq, sql } from 'drizzle-orm';
import { LOCATIONS, type LocationKey, type StaffSeenScreen } from '../../contracts/wire.js';
import type { db } from '../client.js';
import { staff, staffSeen } from '../schema/schema.js';
import type { Tx } from '../tx.js';

/**
 * Data-access seam for `staff_seen` (M5.95; her #132; designs/o-portal-badges.md §3.3, §5): when
 * each staffer last looked at a portal screen, per campus. Every instant here is the database's,
 * the clock `bookings.created_at` is written by, and stays Postgres text, which keeps the
 * microseconds a `Date` would drop.
 */

/** Per screen and campus, the instant since when a booking is new to one staffer. */
export type SeenThresholds = Readonly<
  Record<StaffSeenScreen, Readonly<Record<LocationKey, string>>>
>;

export const staffSeenRepository = {
  /** The staffer's own marks; for a screen and campus never looked at, when their row was created. */
  async thresholds(runner: Tx | typeof db, staffId: string): Promise<SeenThresholds> {
    const rows = await runner
      .select({
        since: staff.createdAt,
        screen: staffSeen.screen,
        location: staffSeen.location,
        seenAt: staffSeen.seenAt,
      })
      .from(staff)
      .leftJoin(staffSeen, eq(staffSeen.staffId, staff.id))
      .where(eq(staff.id, staffId));
    const since = rows[0]?.since;
    if (since === undefined) throw new Error(`staffSeen.thresholds: no staff row ${staffId}`);
    const at = (screen: StaffSeenScreen, location: LocationKey): string =>
      rows.find((r) => r.screen === screen && r.location === location)?.seenAt ?? since;
    const campuses = (screen: StaffSeenScreen): Record<LocationKey, string> => ({
      fayetteville: at(screen, 'fayetteville'),
      bentonville: at(screen, 'bentonville'),
    });
    return {
      bookings: campuses('bookings'),
      lodging: campuses('lodging'),
      lessons: campuses('lessons'),
    };
  },

  /**
   * The staffer looked at `screen` for `locations`, now by the database's clock. A mark never
   * moves back. The rows are written in `LOCATIONS`' order whatever order was sent, so two looks
   * at both campuses at once never deadlock.
   */
  async markSeen(
    tx: Tx,
    args: { staffId: string; screen: StaffSeenScreen; locations: readonly LocationKey[] },
  ): Promise<void> {
    const { staffId, screen } = args;
    await tx
      .insert(staffSeen)
      .values(
        LOCATIONS.filter((location) => args.locations.includes(location)).map((location) => ({
          staffId,
          screen,
          location,
          seenAt: sql`now()`,
        })),
      )
      .onConflictDoUpdate({
        target: [staffSeen.staffId, staffSeen.screen, staffSeen.location],
        set: { seenAt: sql`GREATEST(${staffSeen.seenAt}, EXCLUDED.seen_at)` },
      });
  },
};
