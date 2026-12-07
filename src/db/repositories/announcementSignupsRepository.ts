import { and, asc, eq, inArray, isNull, notInArray, sql, type SQL } from 'drizzle-orm';
import type {
  CountedDogRow,
  SignupCounts,
  StaffSignupListRow,
} from '../../lib/announcementWire.js';
import { db } from '../client.js';
import { announcementSignups, dogs, owners } from '../schema/schema.js';
import type { Tx } from '../tx.js';

/**
 * Data-access seam for `announcement_signups` (M5.42, item 66; design o-announce-signup §2.6,
 * §2.7). One row per signed-up dog; a withdrawal, or a dog dropped from her sign-up, expires it.
 * A sign-up moves no money, spends no credit and holds no class seat.
 *
 * **The one live rule** ({@link liveSignup}, D24): a sign-up row COUNTS only while the row, its
 * dog and its owner are all live. Every read here joins `dogs` and `owners` and filters through
 * it: the count under the lock, `full`, her `mine`, her current set in the replace, the staff
 * rows' counts and the staff list. A dog she removes from her account (a soft-expire, which
 * writes nothing here) leaves every one of them at once and its place reopens; its row is left
 * as it is, so the audit trail keeps it.
 *
 * The writes run inside the route's transaction, under `lockAnnouncement`.
 */

type Runner = Tx | typeof db;

/** A sign-up row counts: it, its dog and its owner live. Read only with both joins below. */
export const liveSignup: SQL = and(
  isNull(announcementSignups.expiredAt),
  isNull(dogs.expiredAt),
  isNull(owners.expiredAt),
) as SQL;

/** Her live rows on one announcement (the row's own liveness: what a write expires). */
function herLiveRows(announcementId: string, ownerId: string): SQL {
  return and(
    eq(announcementSignups.announcementId, announcementId),
    eq(announcementSignups.ownerId, ownerId),
    isNull(announcementSignups.expiredAt),
  ) as SQL;
}

export const announcementSignupsRepository = {
  /** Her counted dogs on one announcement, in sign-up order: `mine`, and the replace's current set. */
  async countedForOwner(
    announcementId: string,
    ownerId: string,
    runner: Runner = db,
  ): Promise<CountedDogRow[]> {
    return runner
      .select({ dogId: announcementSignups.dogId, signedUpAt: announcementSignups.signedUpAt })
      .from(announcementSignups)
      .innerJoin(dogs, eq(dogs.id, announcementSignups.dogId))
      .innerJoin(owners, eq(owners.id, announcementSignups.ownerId))
      .where(
        and(
          liveSignup,
          eq(announcementSignups.announcementId, announcementId),
          eq(announcementSignups.ownerId, ownerId),
        ),
      )
      .orderBy(asc(announcementSignups.signedUpAt), asc(announcementSignups.dogId));
  },

  /** The counted dogs on one announcement, every family. Under the lock on a write. */
  async countDogs(announcementId: string, runner: Runner = db): Promise<number> {
    const [row] = await runner
      .select({ dogs: sql<number>`count(*)::int` })
      .from(announcementSignups)
      .innerJoin(dogs, eq(dogs.id, announcementSignups.dogId))
      .innerJoin(owners, eq(owners.id, announcementSignups.ownerId))
      .where(and(liveSignup, eq(announcementSignups.announcementId, announcementId)));
    return row?.dogs ?? 0;
  },

  /** Counted dogs and families per announcement, for the staff rows; an id with none is absent. */
  async countsByAnnouncementIds(
    announcementIds: readonly string[],
    runner: Runner = db,
  ): Promise<Map<string, SignupCounts>> {
    if (announcementIds.length === 0) return new Map();
    const rows = await runner
      .select({
        announcementId: announcementSignups.announcementId,
        dogs: sql<number>`count(*)::int`,
        families: sql<number>`count(DISTINCT ${announcementSignups.ownerId})::int`,
      })
      .from(announcementSignups)
      .innerJoin(dogs, eq(dogs.id, announcementSignups.dogId))
      .innerJoin(owners, eq(owners.id, announcementSignups.ownerId))
      .where(and(liveSignup, inArray(announcementSignups.announcementId, [...announcementIds])))
      .groupBy(announcementSignups.announcementId);
    return new Map(rows.map((r) => [r.announcementId, { dogs: r.dogs, families: r.families }]));
  },

  /**
   * Her sign-up becomes exactly `dogIds`: her live rows for any other dog are expired, and a row
   * is inserted for each of `added` (the requested dogs not in her counted set). A kept dog keeps
   * its row and its `signed_up_at` (SU10). The partial unique index is the floor against one dog
   * twice.
   */
  async replaceForOwnerTx(
    tx: Tx,
    args: { announcementId: string; ownerId: string; dogIds: readonly string[]; added: readonly string[] },
  ): Promise<void> {
    await tx
      .update(announcementSignups)
      .set({ expiredAt: sql`now()` })
      .where(
        and(
          herLiveRows(args.announcementId, args.ownerId),
          notInArray(announcementSignups.dogId, [...args.dogIds]),
        ),
      );
    if (args.added.length === 0) return;
    await tx.insert(announcementSignups).values(
      args.added.map((dogId) => ({
        announcementId: args.announcementId,
        ownerId: args.ownerId,
        dogId,
      })),
    );
  },

  /** Withdraw: expire every live row of hers on this announcement. A no-op when she has none. */
  async expireForOwnerTx(tx: Tx, announcementId: string, ownerId: string): Promise<void> {
    await tx
      .update(announcementSignups)
      .set({ expiredAt: sql`now()` })
      .where(herLiveRows(announcementId, ownerId));
  },

  /** The staff list's counted rows with her name, home campus and the dog's name, in sign-up order. */
  async listCounted(announcementId: string, runner: Runner = db): Promise<StaffSignupListRow[]> {
    return runner
      .select({
        ownerId: announcementSignups.ownerId,
        ownerName: owners.name,
        ownerLocation: owners.location,
        dogId: announcementSignups.dogId,
        dogName: dogs.name,
        signedUpAt: announcementSignups.signedUpAt,
      })
      .from(announcementSignups)
      .innerJoin(dogs, eq(dogs.id, announcementSignups.dogId))
      .innerJoin(owners, eq(owners.id, announcementSignups.ownerId))
      .where(and(liveSignup, eq(announcementSignups.announcementId, announcementId)))
      .orderBy(asc(announcementSignups.signedUpAt), asc(announcementSignups.dogId));
  },
};
