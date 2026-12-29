/**
 * What both dev seeds end their bookings with (her #132; designs/o-portal-badges.md §5, R1-L2): every
 * live staffer has just looked at every portal screen, so no seeded booking is new to anyone and the
 * badges count only what a person books after the seed. M5.53 marks every staffer on file, those who
 * have left too.
 */
import { and, eq, isNull } from 'drizzle-orm';

import { LOCATIONS, STAFF_SEEN_SCREENS } from '../src/contracts/wire.js';
import { staffSeenRepository } from '../src/db/repositories/staffSeenRepository.js';
import { staff } from '../src/db/schema/schema.js';
import { withActor } from '../src/db/tx.js';

export async function markEveryScreenSeen(): Promise<void> {
  await withActor('system:seed', async (tx) => {
    const live = await tx
      .select({ staffId: staff.id })
      .from(staff)
      .where(and(isNull(staff.expiredAt), eq(staff.isSystemAccount, false)));
    for (const { staffId } of live) {
      for (const screen of STAFF_SEEN_SCREENS) {
        await staffSeenRepository.markSeen(tx, { staffId, screen, locations: LOCATIONS });
      }
    }
  });
}
