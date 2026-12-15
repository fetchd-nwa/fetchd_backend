import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { asc, eq, like, sql } from 'drizzle-orm';
import type { PendingRequestWire } from '../../src/contracts/wire.js';
import { db } from '../../src/db/client.js';
import { bookings, scheduledNotifications } from '../../src/db/schema/schema.js';
import { withActor } from '../../src/db/tx.js';
import { enqueueBookingReminders } from '../../src/lib/enqueueBookingReminders.js';
import { pgTimestampToIso } from '../../src/lib/pgTimestamp.js';
import { FIXTURE_IDS, FIXTURE_TODAY } from './_fixture.js';
import { SKIP_WHEN_NO_DB, registerFixtureHooks, registerRequestServicesOn } from './_harness.js';
import * as rs from './_requestServices.js';

/**
 * Item 103 Slice 2, a private lesson's two reminders (designs/approval-system-103.md 5.7
 * `:2534-2537`, `:2513-2516`, R5.1a.2; pins B18, B26). The 24 h row and the second row
 * (`booking-reminder:<id>:second`, `notif.lesson_second_reminder_lead_hours` before the start) both
 * end with her prep line (`notif.lesson_prep_text`), each skipped once its time has passed; a lead
 * of 0 queues no second row. A lesson's cancel or move tears both down. Other categories are as
 * built: a day-school row inside 24 h still gets its 24 h row.
 */

registerFixtureHooks();
registerRequestServicesOn();
afterEach(rs.clearRequestServiceRows);

const clock = (d: Date) => (): Date => d;
const T0 = FIXTURE_TODAY;
const PREP = 'Bring treats and a 6 ft leash.';
const BODY = `Your Private Lesson is coming up — we'll see you soon. ${PREP}`;
/** Sat Jun 6, 10:00 AM Chicago: her first lesson time. */
const START = rs.LESSON_TIMES[0];

async function reminders(bookingId: string) {
  return db
    .select({
      key: scheduledNotifications.dedupeKey,
      status: scheduledNotifications.status,
      title: scheduledNotifications.title,
      body: scheduledNotifications.body,
      at: scheduledNotifications.scheduledFor,
    })
    .from(scheduledNotifications)
    .where(like(scheduledNotifications.dedupeKey, `booking-reminder:${bookingId}%`))
    .orderBy(asc(scheduledNotifications.dedupeKey));
}

/** Her lesson request, accepted by staff at `now` for Sat Jun 6, 10:00 AM: the booking it made. */
async function bookedAt(now: Date): Promise<string> {
  const sent = await rs.post(rs.ownerApp(clock(now)), '/requests', {
    category: 'private-lesson',
    lead_dog_id: FIXTURE_IDS.dog1Id,
    preferred_dates: [...rs.LESSON_TIMES],
  });
  assert.equal(sent.statusCode, 201, sent.body);
  const id = (JSON.parse(sent.body) as PendingRequestWire).id;
  const approved = rs.answered(await rs.approveLesson(id, {}, { app: rs.staffApp(clock(now)) }));
  assert.ok(approved.converted_booking_id);
  return approved.converted_booking_id;
}

async function withLead(hours: number, body: () => Promise<void>): Promise<void> {
  await db.execute(sql`UPDATE notification_settings SET lesson_second_reminder_lead_hours = ${hours}`);
  try {
    await body();
  } finally {
    await db.execute(sql`UPDATE notification_settings SET lesson_second_reminder_lead_hours = 2`);
  }
}

describe('B18: the second reminder', () => {
  test('booked weeks ahead: the 24 h row and the second row, their keys, times and words, both with the prep line', SKIP_WHEN_NO_DB, async () => {
    const id = await bookedAt(T0);
    const rows = await reminders(id);
    assert.deepEqual(
      rows.map((r) => ({ ...r, at: pgTimestampToIso(r.at) })),
      [
        {
          key: `booking-reminder:${id}`,
          status: 'pending',
          title: 'Reminder: Private Lesson tomorrow',
          body: BODY,
          at: '2026-06-05T15:00:00.000Z',
        },
        {
          key: `booking-reminder:${id}:second`,
          status: 'pending',
          title: 'Reminder: Private Lesson in 2 hours',
          body: BODY,
          at: '2026-06-06T13:00:00.000Z',
        },
      ],
    );
  });

  test('the prep line and the lead are read at the booking; at lead 1 the title says "in 1 hour"', SKIP_WHEN_NO_DB, async () => {
    await db.execute(sql`UPDATE notification_settings SET lesson_prep_text = 'Bring her harness.'`);
    try {
      await withLead(1, async () => {
        const rows = await reminders(await bookedAt(T0));
        assert.equal(rows[1]?.title, 'Reminder: Private Lesson in 1 hour');
        assert.equal(pgTimestampToIso(rows[1]?.at ?? ''), '2026-06-06T14:00:00.000Z');
        assert.ok(rows.every((r) => r.body.endsWith(' Bring her harness.')), JSON.stringify(rows));
      });
    } finally {
      await db.execute(sql`UPDATE notification_settings SET lesson_prep_text = ${PREP}`);
    }
  });

  test('booked inside 24 h: no 24 h row, the second row still; inside the lead: neither', SKIP_WHEN_NO_DB, async () => {
    // Sat Jun 6, 6:00 AM Chicago: four hours before.
    const early = await bookedAt(new Date('2026-06-06T11:00:00.000Z'));
    assert.deepEqual((await reminders(early)).map((r) => r.key), [`booking-reminder:${early}:second`]);
    await rs.clearRequestServiceRows();
    // 9:00 AM: one hour before, inside the two-hour lead.
    const late = await bookedAt(new Date('2026-06-06T14:00:00.000Z'));
    assert.deepEqual(await reminders(late), []);
  });

  test('a day-school session inside 24 h keeps its 24 h row (as built)', SKIP_WHEN_NO_DB, async () => {
    const [day] = await db
      .select({ id: bookings.id, ownerId: bookings.ownerId, leadDogId: bookings.leadDogId, at: bookings.scheduledAt })
      .from(bookings)
      .where(eq(bookings.category, 'day-school'))
      .limit(1);
    assert.ok(day, 'the fixture seeds a day-school row');
    const scheduledAt = new Date(pgTimestampToIso(day.at));
    const existed = (await reminders(day.id)).length > 0;
    await withActor('test', (tx) =>
      enqueueBookingReminders(tx, {
        bookingId: day.id,
        ownerId: day.ownerId,
        leadDogId: day.leadDogId,
        category: 'day-school',
        scheduledAt,
        now: new Date(scheduledAt.getTime() - 3_600_000),
      }),
    );
    try {
      const rows = await reminders(day.id);
      assert.deepEqual(rows.map((r) => r.key), [`booking-reminder:${day.id}`]);
      assert.equal(rows[0]?.body, 'Your Day School session is coming up — we\'ll see you soon.');
    } finally {
      if (!existed) {
        await db
          .delete(scheduledNotifications)
          .where(like(scheduledNotifications.dedupeKey, `booking-reminder:${day.id}%`));
      }
    }
  });

  test('at lead 0: no second row', SKIP_WHEN_NO_DB, async () => {
    await withLead(0, async () => {
      const id = await bookedAt(T0);
      assert.deepEqual((await reminders(id)).map((r) => r.key), [`booking-reminder:${id}`]);
    });
  });

  test("her cancel tears both rows down", SKIP_WHEN_NO_DB, async () => {
    const id = await bookedAt(T0);
    const res = await rs.post(rs.ownerApp(clock(T0)), `/bookings/${id}/cancel`, {});
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual((await reminders(id)).map((r) => r.status), ['cancelled', 'cancelled']);
  });

  test("a move tears the old lesson's rows down and queues the new one's", SKIP_WHEN_NO_DB, async () => {
    const id = await bookedAt(T0);
    const move = await rs.post(rs.ownerApp(clock(T0)), '/requests', {
      category: 'private-lesson',
      lead_dog_id: FIXTURE_IDS.dog1Id,
      preferred_dates: [rs.LESSON_TIMES[2]],
      reschedules_booking_id: id,
    });
    assert.equal(move.statusCode, 201, move.body);
    const moveId = (JSON.parse(move.body) as PendingRequestWire).id;
    rs.answered(await rs.approveLesson(moveId, { scheduled_at: rs.LESSON_TIMES[2] }));
    assert.deepEqual((await reminders(id)).map((r) => r.status), ['cancelled', 'cancelled']);
    const [old] = await db.select().from(bookings).where(eq(bookings.id, id));
    assert.ok(old?.movedToBookingId);
    assert.deepEqual(
      (await reminders(old.movedToBookingId)).map((r) => r.status),
      ['pending', 'pending'],
    );
  });
});

describe('B26: no now, no throw (Fable N8)', () => {
  test('a private lesson with no now: the 24 h row with the prep line, no second row, and it returns', SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantBooking({
      category: 'private-lesson',
      dogIds: [FIXTURE_IDS.dog1Id],
      scheduledAt: START,
    });
    await withActor('test', (tx) =>
      enqueueBookingReminders(tx, {
        bookingId: id,
        ownerId: FIXTURE_IDS.ownerId,
        leadDogId: FIXTURE_IDS.dog1Id,
        category: 'private-lesson',
        scheduledAt: new Date(START),
      }),
    );
    const rows = await reminders(id);
    assert.deepEqual(rows.map((r) => [r.key, r.body]), [[`booking-reminder:${id}`, BODY]]);
  });
});
