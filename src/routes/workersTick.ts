import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { env } from '../env.js';
import { ApiError } from '../lib/errors.js';
import { defaultExpoPushClient, type ExpoPushClient } from '../lib/expoPush.js';
import { defaultR2Client, type R2Client } from '../lib/r2.js';
import {
  recordParkedTotal,
  recordQueueOk,
  recordSchedulerTick,
} from '../lib/schedulerHeartbeat.js';
import { runSchedulerTickOnce, type SchedulerTickResult } from '../workers/scheduler.js';
import type { WorkerLogger } from '../workers/workerLogger.js';

/**
 * `POST /workers/tick` `[public, signed]` — production scheduler trigger.
 *
 * Production wiring: `pg_cron` runs a `SELECT net.http_post(...)` SQL on
 * a cadence (every minute by default), POSTing here with
 * `Authorization: Bearer <SCHEDULER_WEBHOOK_SECRET>`. The route's
 * constant-time compare on that header is the only gate — no JWT path,
 * no owner principal, no Supabase verify. Same shape as
 * `/auth/webhook` and `/webhooks/stripe`: a signed public endpoint.
 *
 * Body is intentionally empty (no JSON parser registered). The tick is
 * a heartbeat — no per-request payload to pass. Optional Day-20+
 * extension: a `tick_id` from pg_cron's `cron.job_run_details` for
 * observability tracing.
 *
 * Failures inside `runSchedulerTickOnce` are logged-and-swallowed at the
 * worker boundary; this route always returns 200 on a valid auth so a
 * partial failure doesn't trigger pg_cron's own retry loop (pg_cron's
 * retry isn't aware of per-phase semantics; the worker is).
 *
 * Day-20 (D20-A2 §A2.3): after the completion log line, the route stamps a
 * Redis heartbeat that `GET /health/watchdog` reads. A tick that RAN records
 * it even when phases errored — phase failures raise their own alarms; that
 * key answers only "did the tick happen at all", which is the question
 * production could not answer on 2026-08-24 and the reason nobody knew.
 */

export interface WorkersTickOpts {
  /** Override the Expo push client (contract tests inject the stub). */
  expoPush?: ExpoPushClient;
  /** Override the R2 client for the media-derivatives phase (Day 17). */
  r2?: R2Client;
  /**
   * Override the worker entrypoint. Contract tests inject a fake to assert
   * the route plumbs args/auth correctly without hitting the DB worker
   * surface (which has its own dedicated test file).
   *
   * `log` is part of this shape because the tick's ALARMS are carried by it and
   * nothing else — LOST HOLD, ABANDONED ENROLLMENT HOLDS, the two refund lines.
   * Omitting the field here is what made `scheduler.ts` resolve
   * `opts.log ?? NOOP_LOG` in production and discard every one of them while
   * money moved unattended (2026-08-24). It is REQUIRED, not optional, so that
   * deleting the call-site wire-up is a compile error rather than a silent
   * repeat of that regression.
   */
  runTick?: (opts: {
    expoPush?: ExpoPushClient;
    r2?: R2Client;
    log: WorkerLogger;
  }) => Promise<SchedulerTickResult>;
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function constantTimeEqual(a: string, b: string): boolean {
  // Buffer.from of equal-length strings → equal-length Buffers; unequal-
  // length comparison short-circuits to false at the length check below
  // so the caller never reaches the unsafe early-return path inside
  // timingSafeEqual itself.
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

export function registerWorkersTickRoute(app: FastifyInstance, opts: WorkersTickOpts = {}): void {
  const runTick =
    opts.runTick ??
    ((tickOpts: { expoPush?: ExpoPushClient; r2?: R2Client; log: WorkerLogger }) =>
      runSchedulerTickOnce(tickOpts));

  // Never the NUL hook's to refuse (O-ANNOUNCE-FIXES S6, `lib/refuseNul.ts`): signed by the bearer
  // secret, and its body is pg_cron's own and unused. The tick runs the money phases (the capture
  // reconciler, refund retries), so a 400 here would stop every tick.
  app.post('/workers/tick', { config: { nulGuard: false } }, async (request, reply) => {
    const auth = firstHeader(request.headers['authorization']);
    if (auth === undefined || !auth.startsWith('Bearer ')) {
      throw new ApiError('unauthenticated', 'missing or malformed Authorization header');
    }
    const token = auth.slice('Bearer '.length);
    if (!constantTimeEqual(token, env.SCHEDULER_WEBHOOK_SECRET)) {
      throw new ApiError('unauthenticated', 'invalid scheduler webhook secret');
    }

    const result = await runTick({
      expoPush: opts.expoPush ?? defaultExpoPushClient,
      r2: opts.r2 ?? defaultR2Client,
      // The request logger IS the tick's alarm channel: `request.log` already
      // structurally satisfies `WorkerLogger`, and it is the same destination
      // the "scheduler tick complete" line below lands in.
      log: request.log,
    });
    // EVERY phase's counters (D20-A3 §A3.4.1). This line is nominated by the
    // ops SQL, the design's proof plan, and Allison's runbook as THE authority
    // on whether a tick ran — all three called it "the same counters" as the
    // JSON body while it reported five of the phases of the day, omitting
    // `captureReconciler` and `duplicateRefundRetry`: the two money phases
    // whose alarms that cycle existed to page on. (Pre-existing as
    // DISCREPANCIES NOTE-39; nominating the line as the authority made closing
    // it that cycle's job.) `test/contracts/scheduler-tick-shape.test.ts` pins
    // the keys, because they are read by name.
    //
    // "EVERY phase's counters" means every LEAF, not every phase (D20-A7.2):
    // both `abandonedTruncated` flags and all 5 `abandonedByClass` members.
    // Nothing logged understated a total — `abandoned` is the true count — but
    // this line is the nominated authority, so a leaf missing from it is a leaf
    // a human reading the log cannot get to. Making the sentence true was the
    // ruling both times it came up; weakening it was not.
    request.log.info(
      {
        workerTick: 'scheduler',
        scheduledScanned: result.scheduledNotifications.scanned,
        scheduledSent: result.scheduledNotifications.sent,
        // Poison-row isolation (2026-09-03). `scanned - sent` no longer implies
        // "still due": a row can be scanned, fail alone under its SAVEPOINT and
        // stay pending, or park out of the queue entirely. Both are leaves, so
        // both are here.
        scheduledFailed: result.scheduledNotifications.failed,
        scheduledParked: result.scheduledNotifications.parked,
        // The STANDING count, not this tick's delta (A1.6): `scheduledParked`
        // reads 0 on every tick after the one that parked, so a human reading
        // the log back an hour later cannot tell a healthy queue from one with
        // rows waiting on them. `null` means this tick did not count them.
        scheduledParkedTotal: result.scheduledNotifications.parkedTotal,
        // Did phase 1 DELIVER (A2.1)? A leaf like every other, and the one a
        // human reconstructing an outage needs: `scheduledSent: 0` is also what
        // a quiet hour looks like, and `scheduledFailed: 12` with
        // `scheduledParked: 0` is the systemic branch working as designed. This
        // says which.
        scheduledQueueOk: result.scheduledNotifications.queueOk,
        pushTicketsOk: result.scheduledNotifications.pushTicketsOk,
        pushTicketsError: result.scheduledNotifications.pushTicketsError,
        // Item 103 Slice 2: the request lapse tick (phase 0).
        requestLapseScanned: result.requestLapse.scanned,
        requestLapseLapsed: result.requestLapse.lapsed,
        requestLapseMovesClosed: result.requestLapse.movesClosed,
        orderSweeperScanned: result.orderSweeper.scanned,
        orderSweeperAbandoned: result.orderSweeper.abandoned,
        orderSweeperSettled: result.orderSweeper.settled,
        orderSweeperFailed: result.orderSweeper.failed,
        orderSweeperLateRefunded: result.orderSweeper.lateRefunded,
        orderSweeperLeft: result.orderSweeper.left,
        captureReconcilerScanned: result.captureReconciler.scanned,
        captureReconcilerCaptured: result.captureReconciler.captured,
        captureReconcilerLostHolds: result.captureReconciler.lostHolds,
        captureReconcilerWithdrawnReleased: result.captureReconciler.withdrawnReleased,
        captureReconcilerRefundedPostWithdraw: result.captureReconciler.refundedPostWithdraw,
        captureReconcilerRefundedSurplus: result.captureReconciler.refundedSurplus,
        captureReconcilerSettledInvoices: result.captureReconciler.settledInvoices,
        captureReconcilerAbandoned: result.captureReconciler.abandoned,
        captureReconcilerAbandonedUncollected: result.captureReconciler.abandonedUncollected,
        captureReconcilerAbandonedTruncated: result.captureReconciler.abandonedTruncated,
        duplicateRefundRetryScanned: result.duplicateRefundRetry.scanned,
        duplicateRefundRetrySent: result.duplicateRefundRetry.sent,
        // P22 B-7: the refund sweep's carries.
        duplicateRefundRetryPolled: result.duplicateRefundRetry.polled,
        duplicateRefundRetryLookedUp: result.duplicateRefundRetry.lookedUp,
        duplicateRefundRetryRefused: result.duplicateRefundRetry.refused,
        duplicateRefundRetryEndedFailed: result.duplicateRefundRetry.endedFailed,
        duplicateRefundRetryAbandoned: result.duplicateRefundRetry.abandoned,
        duplicateRefundRetryAbandonedTruncated: result.duplicateRefundRetry.abandonedTruncated,
        // The abandoned rows split by what a human can DO about each. `abandoned`
        // above is the true total and never understates, so these add WHICH
        // remediation is owed, not how much — and the truncation flags say
        // whether the alarm beside them could name rows or only classes.
        duplicateRefundRetryAbandonedRowKeyed:
          result.duplicateRefundRetry.abandonedByClass['row-keyed'],
        duplicateRefundRetryAbandonedClientKeyed:
          result.duplicateRefundRetry.abandonedByClass['client-keyed'],
        duplicateRefundRetryAbandonedNeverSent:
          result.duplicateRefundRetry.abandonedByClass['never-sent'],
        duplicateRefundRetryAbandonedStripeFailed:
          result.duplicateRefundRetry.abandonedByClass['stripe-failed'],
        duplicateRefundRetryAbandonedAwaitingStripe:
          result.duplicateRefundRetry.abandonedByClass['awaiting-stripe'],
        duplicateRefundRetryAbandonedFailedExceedsOwed:
          result.duplicateRefundRetry.abandonedByClass['failed-exceeds-owed'],
        duplicateRefundRetryAbandonedCovered:
          result.duplicateRefundRetry.abandonedByClass.covered,
        // P22 B-8: Stripe events received and never finished past 15 minutes (`null`
        // when the phase could not count them).
        stripeEventsUnfinished: result.unfinishedStripeEvents.count,
        mediaDerivativesScanned: result.mediaDerivatives.scanned,
        creditExpiryWarningsScanned: result.creditExpiryWarnings.scanned,
        creditExpiryWarningsEnqueued: result.creditExpiryWarnings.enqueued,
        cardExpiryScanned: result.cardExpiry.scanned,
        cardExpiryEnqueued: result.cardExpiry.enqueued,
        idempotencyKeysSwept: result.idempotencyKeysSwept,
      },
      'scheduler tick complete',
    );
    // The heartbeat the external monitor reads through `GET /health/watchdog`
    // (D20-A2 §A2.3). LAST, after the log line; it cannot fail the tick, and
    // since D20-A4 §A4.3 it cannot WEDGE it either — the write is raced against
    // a 1s timeout inside `recordSchedulerTick`, because a Redis that is
    // reachable but silent used to hold this await open indefinitely.
    await recordSchedulerTick(request.log);
    // …and the standing parked-row count the same endpoint turns into a 503
    // (A1.6). Same position, same guarantees: after the log line, raced against
    // its own 1s timeout, unable to fail or wedge the tick.
    //
    // Only when the tick actually COUNTED. `null` is "phase 1 threw at its
    // boundary, or the count query did" — publishing 0 for that would clear a
    // true standing alarm on exactly the tick that proved something is wrong,
    // and the previous value stands under its 24h TTL instead.
    const parkedTotal = result.scheduledNotifications.parkedTotal;
    if (parkedTotal !== null) {
      await recordParkedTotal(request.log, parkedTotal);
    }
    // …and the queue-freshness stamp (A2.1), same position, same guarantees.
    //
    // ONLY when phase 1 both completed and was not systemic. The write is what
    // says "the queue delivered at this instant", so a tick that took the
    // systemic branch — or whose phase 1 threw at its boundary, which is the
    // `false` in that default result — deliberately writes NOTHING and lets the
    // previous value age. `GET /health/watchdog` turns a value older than
    // `SCHEDULER_STALE_AFTER_MS` into a 503; the ageing IS the signal, and
    // refreshing the key here unconditionally would erase it.
    //
    // This restores the monitor coverage step 1's phase-1 boundary removed. A
    // throw used to answer 500, never reach `recordSchedulerTick`, and go red
    // on heartbeat staleness inside ten minutes; the boundary made it a 200 on
    // purpose (the 500 also stopped every later phase, the money phases
    // included) and the systemic branch closed the parked-row path to a red as
    // well. Without this key an all-day queue outage is pager-only.
    if (result.scheduledNotifications.queueOk) {
      await recordQueueOk(request.log);
    }
    return reply.code(200).send(result);
  });
}
