import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import pg from 'pg';
import { eq } from 'drizzle-orm';
import type { ApiErrorEnvelope } from '../../src/contracts/wire.js';
import { db } from '../../src/db/client.js';
import { bookings, pendingRequests } from '../../src/db/schema/schema.js';
import { FIXTURE_IDS, FIXTURE_TODAY } from './_fixture.js';
import { SKIP_WHEN_NO_DB, registerFixtureHooks, registerRequestServicesOn } from './_harness.js';
import * as rs from './_requestServices.js';

/**
 * Item 103 Slice 2, R5.1f.2 (designs/approval-system-103.md): the send's 409 "That lesson just
 * changed. Try again." (`src/routes/requests.ts` readMoveTarget), deterministic by a held lock;
 * adopted from the Opus seat's round 1 probe.
 *
 * Connection 1 holds Waffles's lesson FOR UPDATE. Her move is sent and waits at the lesson's
 * FOR SHARE (it has already read the lesson plainly and locked Rachel's staff row). Connection 1
 * moves the lesson to Shanthi and commits; her send wakes on the new row and refuses, writing
 * nothing. The database comes from the environment only; the test removes only the rows it made
 * (`rs.clearRequestServiceRows`). Mutant: the throw removed gives a 201, red.
 */

registerFixtureHooks();
registerRequestServicesOn();
afterEach(rs.clearRequestServiceRows);

const LESSON_AT = '2026-06-10T20:00:00.000Z';
const clock = (d: Date) => (): Date => d;

describe('her move against a lesson whose trainer changes under her send', () => {
  test('409 "That lesson just changed. Try again." and nothing written', SKIP_WHEN_NO_DB, async () => {
    const lessonId = await rs.plantBooking({
      category: 'private-lesson',
      dogIds: [FIXTURE_IDS.dog1Id],
      scheduledAt: LESSON_AT,
    });
    await db
      .update(bookings)
      .set({ trainerStaffId: FIXTURE_IDS.staffRachelId, quotedPriceCents: 15000 })
      .where(eq(bookings.id, lessonId));

    const c1 = new pg.Client({ connectionString: process.env.DATABASE_URL });
    const watch = new pg.Client({ connectionString: process.env.DATABASE_URL });
    try {
      await c1.connect();
      try {
        await watch.connect();
        await c1.query('BEGIN');
        await c1.query('SELECT id FROM bookings WHERE id = $1 FOR UPDATE', [lessonId]);
        const sending = rs.post(rs.ownerApp(clock(FIXTURE_TODAY)), '/requests', {
          category: 'private-lesson',
          lead_dog_id: FIXTURE_IDS.dog1Id,
          preferred_dates: [...rs.LESSON_TIMES],
          reschedules_booking_id: lessonId,
        });
        // Wait until her send is blocked on a lock (it has passed the plain read and Rachel's row).
        let waiting = 0;
        for (let i = 0; i < 100 && waiting === 0; i += 1) {
          const r = await watch.query(
            "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
          );
          waiting = (r.rows[0] as { n: number }).n;
          if (waiting === 0) await new Promise((resolve) => setTimeout(resolve, 50));
        }
        assert.equal(waiting, 1, 'her send never waited on the held lesson');
        await c1.query('UPDATE bookings SET trainer_staff_id = $2 WHERE id = $1', [
          lessonId,
          FIXTURE_IDS.staffShanthiId,
        ]);
        await c1.query('COMMIT');
        const res = await sending;
        assert.equal(res.statusCode, 409, res.body);
        const e = (JSON.parse(res.body) as ApiErrorEnvelope).error;
        assert.equal(e.code, 'conflict');
        assert.equal(e.message, 'That lesson just changed. Try again.');
        const rows = await db
          .select({ id: pendingRequests.id })
          .from(pendingRequests)
          .where(eq(pendingRequests.reschedulesBookingId, lessonId));
        assert.deepEqual(rows, []);
      } finally {
        await watch.end().catch(() => undefined);
      }
    } finally {
      await c1.query('ROLLBACK').catch(() => undefined);
      await c1.end().catch(() => undefined);
    }
  });
});
