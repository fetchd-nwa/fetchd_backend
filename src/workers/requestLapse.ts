import { bookingsRepository } from '../db/repositories/bookingsRepository.js';
import { dogsRepository } from '../db/repositories/dogsRepository.js';
import {
  requestsRepository,
  type PendingRequestFullRow,
} from '../db/repositories/requestsRepository.js';
import { withActor, type Tx } from '../db/tx.js';
import { enqueueApprovalNotice } from '../lib/enqueueApprovalNotice.js';
import { pgTimestampToDate } from '../lib/pgTimestamp.js';
import { groupRequestDogs } from '../lib/requestWire.js';
import { lessonRequestExpiredNotice, moveExpiredNotice } from '../lib/requestNotices.js';
import type { WorkerLogger } from './workerLogger.js';

/**
 * The request lapse tick (item 103 Slice 2; designs/approval-system-103.md R5.1.5, R5.1a.2,
 * R5.1b.3). The scheduler runs it first, in its own log-and-swallow boundary. One transaction, a
 * savepoint per row, two passes **in this order**:
 *
 *  1. **Orphan moves.** Open moves whose old lesson is cancelled, removed or missing, the request
 *     claimed `FOR UPDATE OF pending_requests SKIP LOCKED`. Each closes with `closed_by` from the
 *     lesson (`owner` -> `family`, anyone else -> `school`), no notice, its pending one cancelled
 *     (`closeOrphanMove`). A cancel that skipped a held move (`closeOpenMoveOf`) leaves it here.
 *  2. **Lapses.** Open rows past `reply_by`, `FOR UPDATE SKIP LOCKED`, oldest first. A move first
 *     reads its old lesson `FOR SHARE SKIP LOCKED`. **No row back means another transaction holds
 *     the lesson, never that it is gone. The row's savepoint is rolled back, so nothing is written
 *     for it; its request row stays locked until the tick commits (the batch locked it before the
 *     savepoint, and `ROLLBACK TO SAVEPOINT` keeps that lock). It is counted nowhere, and the next
 *     tick takes it.** The skip writes nothing, not even a notice cancel. A lesson gone: pass 1's
 *     close. Otherwise `markLapsed` (`lapsed_at = reply_by`), then her notice: row 10 for a lesson
 *     request, unless she has since sent a newer lesson request, not a move, sharing a dog
 *     (`hasNewerLessonRequest`); row 14 for a move nobody answered, row 15 for a suggestion on a
 *     move she did not confirm. Rows 14 and 15 are always told.
 *
 * It moves no money and books nothing.
 */

const WORKER_ACTOR = 'system:scheduler';

export interface RequestLapseTickResult {
  /** Rows the two passes claimed this tick (held moves left for the next tick included). */
  scanned: number;
  /** Requests closed by the clock, `lapsed_at` stamped. */
  lapsed: number;
  /** Moves closed because their lesson was cancelled, removed or missing. */
  movesClosed: number;
}

export interface RequestLapseOpts {
  /** The tick's clock. */
  now: Date;
  log: WorkerLogger;
  /** Per pass. Default 50. */
  limit?: number;
}

/** A savepoint body that asks for its own rollback, writing nothing, without failing the tick. */
class SkipRow extends Error {}

const closedByOf = (cancelledBy: string | null): 'family' | 'school' =>
  cancelledBy === 'owner' ? 'family' : 'school';

export async function runRequestLapseOnce(opts: RequestLapseOpts): Promise<RequestLapseTickResult> {
  const { now, log } = opts;
  const limit = opts.limit ?? 50;
  return withActor(WORKER_ACTOR, async (tx) => {
    const result: RequestLapseTickResult = { scanned: 0, lapsed: 0, movesClosed: 0 };

    // 1. Orphan moves first.
    const orphans = await requestsRepository.findOrphanMoves(tx, limit);
    result.scanned += orphans.length;
    for (const orphan of orphans) {
      await inSavepoint(tx, log, orphan.id, async (sp) => {
        await requestsRepository.closeOrphanMove(sp, orphan.id, {
          closedBy: closedByOf(orphan.bookingCancelledBy),
        });
        result.movesClosed += 1;
      });
    }

    // 2. Then lapses.
    const due = await requestsRepository.findDueLapses(tx, now, limit);
    result.scanned += due.length;
    for (const row of due) {
      await inSavepoint(tx, log, row.id, async (sp) => {
        const outcome = await lapseOne(sp, row, now);
        if (outcome === 'lapsed') result.lapsed += 1;
        if (outcome === 'move-closed') result.movesClosed += 1;
      });
    }
    return result;
  });
}

async function lapseOne(
  tx: Tx,
  row: PendingRequestFullRow,
  now: Date,
): Promise<'lapsed' | 'move-closed'> {
  const dogIds = groupRequestDogs(await requestsRepository.findDogsByRequestIds([row.id], tx)).get(row.id);
  const allDogIds = dogIds === undefined ? [row.leadDogId] : [dogIds.lead, ...dogIds.additional];

  if (row.reschedulesBookingId !== null) {
    const lesson = await bookingsRepository.lockByIdForShare(tx, row.reschedulesBookingId, {
      skipLocked: true,
    });
    if (lesson === 'held') throw new SkipRow();
    if (lesson === undefined || lesson.status === 'cancelled' || lesson.expiredAt !== null) {
      await requestsRepository.closeOrphanMove(tx, row.id, {
        closedBy: closedByOf(lesson?.cancelledBy ?? null),
      });
      return 'move-closed';
    }
    await requestsRepository.markLapsed(tx, row.id);
    await enqueueApprovalNotice(tx, {
      ...moveExpiredNotice({
        requestId: row.id,
        dogNames: await namesInOrder(tx, allDogIds),
        from: pgTimestampToDate(lesson.scheduledAt),
        suggested: row.status === 'approved-awaiting-payment',
      }),
      requestId: row.id,
      ownerId: row.ownerId,
      dogId: row.leadDogId,
      now,
    });
    return 'lapsed';
  }

  await requestsRepository.markLapsed(tx, row.id);
  if (row.category !== 'private-lesson') return 'lapsed';
  const answered = await requestsRepository.hasNewerLessonRequest(tx, {
    ownerId: row.ownerId,
    dogIds: allDogIds,
    since: row.replyBy as string,
    excludeId: row.id,
  });
  if (!answered) {
    await enqueueApprovalNotice(tx, {
      ...lessonRequestExpiredNotice({ requestId: row.id, dogNames: await namesInOrder(tx, allDogIds) }),
      requestId: row.id,
      ownerId: row.ownerId,
      dogId: row.leadDogId,
      now,
    });
  }
  return 'lapsed';
}

async function namesInOrder(tx: Tx, dogIds: readonly string[]): Promise<string[]> {
  const names = await dogsRepository.findNamesByIds(dogIds, tx);
  return dogIds.map((id) => names.get(id)).filter((name): name is string => name !== undefined);
}

/**
 * One row in its own savepoint. A held move asks for a rollback ({@link SkipRow}) and is counted
 * nowhere; any other throw rolls back that row alone, is logged, and the tick goes on.
 */
async function inSavepoint(
  tx: Tx,
  log: WorkerLogger,
  requestId: string,
  body: (sp: Tx) => Promise<void>,
): Promise<void> {
  try {
    await tx.transaction(async (sp) => {
      await body(sp as Tx);
    });
  } catch (err) {
    if (err instanceof SkipRow) return;
    log.error(
      {
        workerTick: 'scheduler',
        phase: 'request-lapse',
        requestId,
        err: err instanceof Error ? err.message : String(err),
      },
      'request-lapse row threw and was rolled back alone; the next tick retries it',
    );
  }
}
