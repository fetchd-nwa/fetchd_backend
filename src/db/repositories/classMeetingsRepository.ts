import { and, asc, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm';
import type { ClassTutorialWire, PatchStaffClassMeetingsRequest } from '../../contracts/wire.js';
import { GROUP_CLASS_MINUTES } from '../../lib/bookingBucket.js';
import { computeCohortSessionDates } from '../../lib/cohortSchedule.js';
import { pgTimestampToDate } from '../../lib/pgTimestamp.js';
import { db } from '../client.js';
import { bookings, classMeetings, cohorts, type LocationKey } from '../schema/schema.js';
import { live } from '../softExpire.js';
import type { Tx } from '../tx.js';
import type { GroupClassKey } from './groupClassesRepository.js';

/** One weekly meeting of a run, with what staff posted for it (her #110, M5.39). */
export interface ClassWeekRow {
  id: string;
  cohortId: string;
  classKey: GroupClassKey;
  startsAt: string;
  durationMinutes: number;
  location: LocationKey;
  placeLabel: string | null;
  learned: string;
  homework: string;
  tutorials: ClassTutorialWire[];
  revision: number;
}

const MEETING_PROJECTION = {
  id: classMeetings.id,
  cohortId: classMeetings.cohortId,
  startsAt: classMeetings.startsAt,
  durationMinutes: classMeetings.durationMinutes,
  location: classMeetings.location,
  placeLabel: classMeetings.placeLabel,
  learned: classMeetings.learned,
  homework: classMeetings.homework,
  tutorials: classMeetings.tutorials,
  revision: classMeetings.revision,
} as const;
const WEEK_PROJECTION = { ...MEETING_PROJECTION, classKey: cohorts.classKey } as const;

export const classMeetingsRepository = {
  /**
   * A new run's weeks, at the instants its families' bookings will carry. M5.39 wrote the same
   * rows, in SQL, for the runs that existed before it (`rs10-steps.test.ts` holds them equal).
   */
  async createForCohort(
    runner: Tx | typeof db,
    cohort: Pick<typeof cohorts.$inferSelect, 'id' | 'location' | 'startDate' | 'weeks'>,
  ): Promise<void> {
    const starts = computeCohortSessionDates(pgTimestampToDate(cohort.startDate), cohort.weeks);
    await runner.insert(classMeetings).values(
      starts.map((startsAt) => ({
        cohortId: cohort.id,
        location: cohort.location,
        startsAt: startsAt.toISOString(),
        durationMinutes: GROUP_CLASS_MINUTES,
      })),
    );
  },

  /** A run's live weeks, first to last. */
  async findByCohort(cohortId: string): Promise<ClassWeekRow[]> {
    return db
      .select(WEEK_PROJECTION)
      .from(classMeetings)
      .innerJoin(cohorts, eq(cohorts.id, classMeetings.cohortId))
      .where(and(eq(classMeetings.cohortId, cohortId), live(classMeetings)))
      .orderBy(asc(classMeetings.startsAt));
  },

  /**
   * One live week of a live run, its row locked until the transaction ends, so two saves from one
   * `revision` are judged one after the other. The save takes no other lock (`db/locks.ts`).
   */
  async lockLive(tx: Tx, id: string): Promise<ClassWeekRow | undefined> {
    const [row] = await tx
      .select(WEEK_PROJECTION)
      .from(classMeetings)
      .innerJoin(cohorts, eq(cohorts.id, classMeetings.cohortId))
      .where(and(eq(classMeetings.id, id), live(classMeetings), live(cohorts)))
      .for('no key update', { of: classMeetings });
    return row;
  },

  /** Write the boxes `edit` names on a week `lockLive` returned. An omitted one is unchanged. */
  async save(
    tx: Tx,
    week: ClassWeekRow,
    edit: Omit<PatchStaffClassMeetingsRequest, 'revision'>,
  ): Promise<ClassWeekRow> {
    const [saved] = await tx
      .update(classMeetings)
      .set({
        placeLabel: edit.place_label,
        learned: edit.learned,
        homework: edit.homework,
        tutorials: edit.tutorials,
        revision: sql`${classMeetings.revision} + 1`,
      })
      .where(eq(classMeetings.id, week.id))
      .returning(MEETING_PROJECTION);
    if (saved === undefined) throw new Error(`class meeting ${week.id}: the locked row is gone`);
    return { ...saved, classKey: week.classKey };
  },

  /**
   * The class bookings among these that meet at a place of their own that week, by booking id.
   * A cancelled one is left out: a place is for the class's families.
   */
  async findPlaceLabels(
    bookingIds: readonly string[],
    runner: Tx | typeof db = db,
  ): Promise<Map<string, string>> {
    if (bookingIds.length === 0) return new Map();
    const rows = await runner
      .select({ bookingId: bookings.id, placeLabel: sql<string>`${classMeetings.placeLabel}` })
      .from(bookings)
      .innerJoin(
        classMeetings,
        and(
          eq(classMeetings.cohortId, bookings.cohortId),
          eq(classMeetings.startsAt, bookings.scheduledAt),
          live(classMeetings),
        ),
      )
      .where(
        and(
          inArray(bookings.id, [...bookingIds]),
          ne(bookings.status, 'cancelled'),
          isNotNull(classMeetings.placeLabel),
        ),
      );
    return new Map(rows.map((r) => [r.bookingId, r.placeLabel]));
  },
};
