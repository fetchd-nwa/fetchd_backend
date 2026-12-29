import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { and, asc, eq, like, sql } from 'drizzle-orm';
import type {
  ApiErrorEnvelope,
  BookingWire,
  PendingRequestWire,
  StaffRequestWire,
} from '../../src/contracts/wire.js';
import { db } from '../../src/db/client.js';
import {
  bookings,
  idempotencyKeys,
  notifications,
  owners,
  pendingRequests,
  scheduledNotifications,
} from '../../src/db/schema/schema.js';
import { pgTimestampToIso } from '../../src/lib/pgTimestamp.js';
import { runRequestLapseOnce } from '../../src/workers/requestLapse.js';
import { FIXTURE_IDS, FIXTURE_TODAY, setRequestServicesOffered } from './_fixture.js';
import { SKIP_WHEN_NO_DB, registerFixtureHooks, registerRequestServicesOn } from './_harness.js';
import * as rs from './_requestServices.js';

/**
 * Item 103 Slice 2, "move my lesson" (designs/approval-system-103.md R3.2, R4.1, R4.2, Revision 5,
 * R5.1.5, R5.1a.4; pins B11-B17, B20, B21, B24, B25, and 5.9's rows for this file). Every instant
 * is injected. The fixture clock is Tue 19 May 2026 12:00 PM Chicago. Waffles's lesson with Rachel
 * is Wed Jun 10, 3:00 PM, 60 minutes, $150 (Rachel's catalog price is $150 too, so the money pins
 * move her catalog price away from the lesson's quote and show the quote is what the move keeps).
 *
 * **The money pins come first** (R3.2 1-3, R4.1 1-4, the moved lesson's $0, the removed card):
 * a move keeps the lesson's trainer and its price, and moves no money.
 */

registerFixtureHooks();
registerRequestServicesOn();
afterEach(rs.clearRequestServiceRows);

const HOUR = 3_600_000;
const MINUTE = 60_000;
const at = (base: Date, ms: number): Date => new Date(base.getTime() + ms);
const clock = (d: Date) => (): Date => d;
const T0 = FIXTURE_TODAY;
const NO_LOG = { info: () => undefined, warn: () => undefined, error: () => undefined };
const RACHEL = FIXTURE_IDS.staffRachelId;
const SHANTHI = FIXTURE_IDS.staffShanthiId;
const WAFFLES = FIXTURE_IDS.dog1Id;
const LOLA = FIXTURE_IDS.dog2Id;

/** Wed Jun 10, 3:00 PM Chicago: the lesson she moves. */
const LESSON_AT = '2026-06-10T20:00:00.000Z';
const FROM = 'Wed Jun 10, 3:00 PM';

type Res = { statusCode: number; body: string };
const error = (res: Res) => (JSON.parse(res.body) as ApiErrorEnvelope).error;
const tick = (now: Date) => runRequestLapseOnce({ now, log: NO_LOG });

function refused(res: Res, status: number, code: string, message: string): void {
  assert.equal(res.statusCode, status, res.body);
  const e = error(res);
  assert.equal(e.code, code, res.body);
  assert.equal(e.message, message);
}

/**
 * Waffles's booked lesson, as an approve or a staff book leaves it: Rachel, $150, 60 minutes,
 * Fayetteville, unless `over` changes a column.
 */
async function plantLesson(
  over: {
    scheduledAt?: string;
    trainerStaffId?: string | null;
    quotedPriceCents?: number | null;
    durationMinutes?: number | null;
    location?: 'fayetteville' | 'bentonville' | null;
    dogIds?: readonly string[];
    category?: 'private-lesson' | 'board-and-train';
  } = {},
): Promise<string> {
  const id = await rs.plantBooking({
    category: over.category ?? 'private-lesson',
    dogIds: over.dogIds ?? [WAFFLES],
    scheduledAt: over.scheduledAt ?? LESSON_AT,
    ...(over.category === 'board-and-train' ? { pickupAt: '2026-06-26T20:00:00.000Z' } : {}),
  });
  const set: Record<string, unknown> = {};
  if (over.trainerStaffId !== undefined) set.trainerStaffId = over.trainerStaffId;
  if (over.quotedPriceCents !== undefined) set.quotedPriceCents = over.quotedPriceCents;
  if (over.durationMinutes !== undefined) set.durationMinutes = over.durationMinutes;
  if (over.location !== undefined) set.location = over.location;
  if (Object.keys(set).length > 0) await db.update(bookings).set(set).where(eq(bookings.id, id));
  return id;
}

/** Her move of `bookingId`, sent from her app at `now`. */
function sendMove(bookingId: string, now: Date = T0, over: Record<string, unknown> = {}) {
  return rs.post(rs.ownerApp(clock(now)), '/requests', {
    category: 'private-lesson',
    lead_dog_id: WAFFLES,
    preferred_dates: [...rs.LESSON_TIMES],
    reschedules_booking_id: bookingId,
    ...over,
  });
}

async function sentMove(
  bookingId: string,
  now: Date = T0,
  over: Record<string, unknown> = {},
): Promise<PendingRequestWire> {
  const res = await sendMove(bookingId, now, over);
  assert.equal(res.statusCode, 201, res.body);
  return JSON.parse(res.body) as PendingRequestWire;
}

async function herRead(id: string, now: Date = T0): Promise<PendingRequestWire> {
  const res = await rs.ownerApp(clock(now)).inject({ method: 'GET', url: `/requests/${id}` });
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body) as PendingRequestWire;
}

async function staffRead(id: string, now: Date = T0): Promise<StaffRequestWire> {
  const res = await rs.staffApp(clock(now)).inject({ method: 'GET', url: '/staff/requests' });
  assert.equal(res.statusCode, 200, res.body);
  const row = (JSON.parse(res.body) as StaffRequestWire[]).find((r) => r.id === id);
  assert.ok(row, `staff read has no ${id}`);
  return row;
}

async function herBooking(id: string, now: Date = T0): Promise<BookingWire> {
  const res = await rs.ownerApp(clock(now)).inject({ method: 'GET', url: `/bookings/${id}` });
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body) as BookingWire;
}

async function bookingRow(id: string) {
  const [row] = await db.select().from(bookings).where(eq(bookings.id, id));
  assert.ok(row, `no booking ${id}`);
  return row;
}

/** Her live lessons with any trainer: the moved one, the one it became, or both. */
async function liveLessons() {
  return (await rs.testBookings()).filter(
    (b) => b.category === 'private-lesson' && b.status !== 'cancelled' && b.expiredAt === null,
  );
}

/** Her queued answers on one request, oldest first. */
async function queued(id: string) {
  return db
    .select({
      key: scheduledNotifications.dedupeKey,
      status: scheduledNotifications.status,
      type: scheduledNotifications.type,
      title: scheduledNotifications.title,
      body: scheduledNotifications.body,
      link: scheduledNotifications.deepLinkPath,
      deepLinkId: scheduledNotifications.deepLinkId,
    })
    .from(scheduledNotifications)
    .where(like(scheduledNotifications.dedupeKey, `staff-approve:${id}%`))
    .orderBy(asc(scheduledNotifications.dedupeKey));
}

/** Her `booking-cancelled` feed rows: a move's cancel of the old lesson writes none. */
async function cancelledFeedRows(bookingId: string) {
  return db
    .select({ id: notifications.id })
    .from(notifications)
    .where(and(eq(notifications.type, 'booking-cancelled'), eq(notifications.deepLinkId, bookingId)));
}

async function herCancel(bookingId: string, now: Date = T0) {
  return rs.post(rs.ownerApp(clock(now)), `/bookings/${bookingId}/cancel`, {});
}

/** The B2 a move's accept or yes made. */
async function movedTo(oldId: string) {
  const old = await bookingRow(oldId);
  assert.equal(old.status, 'cancelled');
  assert.equal(old.cancelledBy, 'moved');
  assert.ok(old.movedToBookingId, 'the moved lesson names the one it became');
  return bookingRow(old.movedToBookingId);
}

/** Lessons switched off at every campus for `body`, then on again. */
async function withLessonsOff(body: () => Promise<void>): Promise<void> {
  await setRequestServicesOffered(false, { services: ['private-lesson'] });
  try {
    await body();
  } finally {
    await setRequestServicesOffered(true, { services: ['private-lesson'] });
  }
}

/** `notif.lesson_second_reminder_lead_hours` stored as `hours` for `body`, then 2 again. */
async function withLead(hours: number, body: () => Promise<void>): Promise<void> {
  await db.execute(sql`UPDATE notification_settings SET lesson_second_reminder_lead_hours = ${hours}`);
  try {
    await body();
  } finally {
    await db.execute(sql`UPDATE notification_settings SET lesson_second_reminder_lead_hours = 2`);
  }
}

const SHANTHI_REFUSED = 'A move keeps Shanthi. To see another trainer, cancel and ask again.';
const RACHEL_KEPT = 'A move keeps Rachel. To see another trainer, cancel and ask again.';

// ---------------------------------------------------------------------------------------------
// Money first: the move keeps her quote, and moves $0.
// ---------------------------------------------------------------------------------------------

describe('R3.2 1: a changed catalog price never reaches the move (money)', () => {
  test('lowered to $140: move.price_cents is 15000, and the accept books 15000; $0 moved', SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    await rs.withStaff(RACHEL, { lessonPriceCents: 14000 }, async () => {
      const move = await sentMove(lessonId);
      assert.equal(move.move?.price_cents, 15000);
      const accepted = await rs.movesNothing(() => rs.approveLesson(move.id));
      assert.equal(accepted.statusCode, 200, accepted.body);
      const b2 = await movedTo(lessonId);
      assert.equal(b2.quotedPriceCents, 15000);
      assert.equal(b2.trainerStaffId, RACHEL);
    });
  });

  test('raised to $160, with a suggestion: approved_price_cents is 15000, and her yes books 15000; $0 moved', SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    await rs.withStaff(RACHEL, { lessonPriceCents: 16000 }, async () => {
      const move = await sentMove(lessonId);
      const suggested = rs.answered(await rs.movesNothing(() => rs.counterLesson(move.id)));
      assert.equal(suggested.approved_price_cents, 15000);
      const yes = await rs.movesNothing(() =>
        rs.confirm(move.id, { payload: { countered_at: suggested.countered_at } }),
      );
      assert.equal(yes.statusCode, 200, yes.body);
      assert.equal((await movedTo(lessonId)).quotedPriceCents, 15000);
    });
  });
});

describe('R3.2 2: a lesson with no quote, or no trainer, cannot be moved (money)', () => {
  for (const [name, over] of [
    ['no quote', { quotedPriceCents: null }],
    ['no trainer', { trainerStaffId: null }],
  ] as const) {
    test(`${name}: 422 in words, nothing written, can_reschedule false`, SKIP_WHEN_NO_DB, async () => {
      const lessonId = await plantLesson(over);
      const before = (await db.select().from(pendingRequests)).length;
      refused(await sendMove(lessonId), 422, 'invalid_payload', 'Ask the school to move this one.');
      assert.equal((await db.select().from(pendingRequests)).length, before);
      assert.equal((await herBooking(lessonId)).can_reschedule, false);
    });
  }

  test('a trainer with no lesson price: 422 in words, nothing written, can_reschedule false', SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    await rs.withStaff(RACHEL, { lessonPriceCents: null }, async () => {
      const before = (await db.select().from(pendingRequests)).length;
      refused(await sendMove(lessonId), 422, 'invalid_payload', 'Ask the school to move this one.');
      assert.equal((await db.select().from(pendingRequests)).length, before);
      assert.equal((await herBooking(lessonId)).can_reschedule, false);
    });
  });
});

describe("R3.2 3: the request's price is the booking's, on both reads (money)", () => {
  test('move.price_cents is B1\'s quote at the send and B2\'s after the accept, staff read and hers', SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson({ quotedPriceCents: 17500 });
    const move = await sentMove(lessonId);
    assert.equal(move.move?.price_cents, 17500);
    assert.equal((await staffRead(move.id)).move?.price_cents, 17500);
    assert.equal(rs.answered(await rs.approveLesson(move.id)).move?.price_cents, 17500);
    const b2 = await movedTo(lessonId);
    assert.equal(b2.quotedPriceCents, 17500);
    assert.equal((await herRead(move.id)).move?.price_cents, b2.quotedPriceCents);
  });
});

describe("R4.1 1 (C2): her edit cannot change a move's trainer (money)", () => {
  for (const [way, trainer, other, keptWords] of [
    ['15000 -> 20000', RACHEL, SHANTHI, RACHEL_KEPT],
    ['20000 -> 15000', SHANTHI, RACHEL, SHANTHI_REFUSED],
  ] as const) {
    test(`${way}: the other id, 'any', '' and focus null are 422, nothing saved; the same trainer with new times is 200`, SKIP_WHEN_NO_DB, async () => {
      const lessonId = await plantLesson({
        trainerStaffId: trainer,
        quotedPriceCents: trainer === RACHEL ? 15000 : 20000,
      });
      const move = await sentMove(lessonId);
      const before = await rs.requestRow(move.id);
      for (const focus of [{ staff_preference: other }, { staff_preference: 'any' }, { staff_preference: '' }, null]) {
        refused(
          await rs.editRequest(move.id, { focus, preferred_dates: [rs.LESSON_TIMES[2]] }),
          422,
          'invalid_payload',
          keptWords,
        );
      }
      assert.deepEqual(await rs.requestRow(move.id), before, 'a refused edit wrote something');
      assert.deepEqual((await herRead(move.id)).preferred_dates, move.preferred_dates);
      const edited = rs.answered(
        await rs.editRequest(move.id, {
          focus: { staff_preference: trainer.toUpperCase() },
          preferred_dates: [rs.LESSON_TIMES[2]],
        }),
      );
      assert.deepEqual(edited.preferred_dates, [rs.LESSON_TIMES[2]]);
      assert.equal((await rs.requestRow(move.id))?.staffPreference, trainer);
      assert.equal(edited.move?.price_cents, trainer === RACHEL ? 15000 : 20000);
    });
  }
});

describe('R4.1 2 (C3, C4): staff cannot change it either (money)', () => {
  for (const [way, trainer, other, name] of [
    ['Rachel 15000', RACHEL, SHANTHI, 'Rachel'],
    ['Shanthi 20000', SHANTHI, RACHEL, 'Shanthi'],
  ] as const) {
    test(`${way}: the approve and the counter naming the other trainer are 422; with the right one B2 and the suggestion keep the pair; $0 moved`, SKIP_WHEN_NO_DB, async () => {
      const quote = trainer === RACHEL ? 15000 : 20000;
      const lessonId = await plantLesson({ trainerStaffId: trainer, quotedPriceCents: quote });
      const move = await sentMove(lessonId);
      const words = `This moves a lesson with ${name}, so only ${name} can take it.`;
      refused(await rs.approveLesson(move.id, { trainer_staff_id: other }), 422, 'invalid_payload', words);
      refused(await rs.counterLesson(move.id, { trainer_staff_id: other }), 422, 'invalid_payload', words);

      const suggested = rs.answered(
        await rs.movesNothing(() => rs.counterLesson(move.id, { trainer_staff_id: trainer })),
      );
      assert.equal(suggested.approved_price_cents, quote);
      assert.equal(suggested.approved_trainer?.staff_id, trainer);

      // Staff take the suggestion back and accept one of her times instead.
      const second = await sentMove(await plantLesson({ trainerStaffId: trainer, quotedPriceCents: quote, scheduledAt: '2026-06-11T20:00:00.000Z' }));
      const accepted = await rs.movesNothing(() => rs.approveLesson(second.id, { trainer_staff_id: trainer }));
      assert.equal(accepted.statusCode, 200, accepted.body);
      const b2 = await movedTo(second.move?.booking_id as string);
      assert.equal(b2.trainerStaffId, trainer);
      assert.equal(b2.quotedPriceCents, quote);
    });
  }
});

describe('R4.1 3 (C5): the pair is read under the lock (money)', () => {
  test("B1's trainer changed after the send: the accept is 409, one live lesson, nothing written", SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    const move = await sentMove(lessonId);
    await db.update(bookings).set({ trainerStaffId: SHANTHI }).where(eq(bookings.id, lessonId));
    refused(
      await rs.approveLesson(move.id),
      409,
      'conflict',
      'This lesson changed after the move was asked. Decline this move: the lesson stays as booked.',
    );
    assert.deepEqual((await liveLessons()).map((b) => b.id), [lessonId]);
    assert.equal((await rs.requestRow(move.id))?.status, 'submitted');
  });

  test("B1's quote changed after a suggestion: her yes is 409, one live lesson", SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    const move = await sentMove(lessonId);
    const suggested = rs.answered(await rs.counterLesson(move.id));
    await db.update(bookings).set({ quotedPriceCents: 20000 }).where(eq(bookings.id, lessonId));
    refused(
      await rs.confirm(move.id, { payload: { countered_at: suggested.countered_at } }),
      409,
      'conflict',
      'This lesson changed after the move was asked. Decline this move: the lesson stays as booked.',
    );
    assert.deepEqual((await liveLessons()).map((b) => b.id), [lessonId]);
  });
});

describe('R4.1 4: the trainer lost her price', () => {
  test('a times-only edit is 200; the approve and the counter are 422 in the words; can_reschedule false', SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    const move = await sentMove(lessonId);
    await rs.withStaff(RACHEL, { lessonPriceCents: null }, async () => {
      assert.equal(
        (await rs.editRequest(move.id, { preferred_dates: [rs.LESSON_TIMES[2]] })).statusCode,
        200,
      );
      const words = 'Rachel no longer teaches private lessons. Decline this move: the lesson stays as booked.';
      refused(
        await rs.approveLesson(move.id, { scheduled_at: rs.LESSON_TIMES[2] }),
        422,
        'invalid_payload',
        words,
      );
      refused(await rs.counterLesson(move.id), 422, 'invalid_payload', words);
      assert.deepEqual((await liveLessons()).map((b) => b.id), [lessonId]);
    });
  });
});

describe('the moved lesson: cancelled as moved, $0, no cancel notice (money)', () => {
  test("the accept: cancelled_by 'moved', moved_to, no Booking cancelled row, row 11; 0 Stripe calls", SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    const move = await sentMove(lessonId);
    const accepted = await rs.movesNothing(() => rs.approveLesson(move.id));
    assert.equal(accepted.statusCode, 200, accepted.body);
    const b2 = await movedTo(lessonId);
    assert.equal(b2.status, 'upcoming');
    const old = await herBooking(lessonId);
    assert.equal(old.cancelled_by, 'moved');
    assert.deepEqual(old.moved_to, { booking_id: b2.id, at: rs.LESSON_TIMES[0] });
    assert.equal(old.can_reschedule, false, 'a cancelled lesson offers no Reschedule');
    assert.deepEqual(await cancelledFeedRows(lessonId), []);
    const told = await queued(move.id);
    assert.equal(told.length, 1);
    assert.equal(told[0]?.type, 'booking-confirmed');
    assert.equal(told[0]?.title, 'Moved');
    assert.equal(told[0]?.body, 'Your lesson with Rachel is now Sat Jun 6, 10:00 AM.');
    assert.equal(told[0]?.deepLinkId, b2.id);
    // The old lesson's reminders are torn down; the new one's are queued.
    const reminders = await db
      .select({ key: scheduledNotifications.dedupeKey, status: scheduledNotifications.status })
      .from(scheduledNotifications)
      .where(like(scheduledNotifications.dedupeKey, `booking-reminder:${lessonId}%`));
    assert.ok(reminders.every((r) => r.status === 'cancelled'), JSON.stringify(reminders));
  });

  test('her yes: moved, and it queues nothing (L1); 0 Stripe calls', SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    const move = await sentMove(lessonId);
    const suggested = rs.answered(await rs.counterLesson(move.id));
    const yes = await rs.movesNothing(() =>
      rs.confirm(move.id, { payload: { countered_at: suggested.countered_at } }),
    );
    assert.equal(yes.statusCode, 200, yes.body);
    const b2 = await movedTo(lessonId);
    assert.equal(pgTimestampToIso(b2.scheduledAt), rs.SUGGESTED_TIME);
    assert.deepEqual(await cancelledFeedRows(lessonId), []);
    const told = await queued(move.id);
    assert.ok(told.every((r) => r.status === 'cancelled'), `her yes buzzes her: ${JSON.stringify(told)}`);
  });

  test('a removed card: the accept is 422 payment_required, and Wednesday stands', SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    const move = await sentMove(lessonId);
    await rs.withoutCard(async () => {
      const res = await rs.approveLesson(move.id);
      assert.equal(res.statusCode, 422, res.body);
      assert.equal(error(res).code, 'payment_required');
    });
    assert.deepEqual((await liveLessons()).map((b) => b.id), [lessonId]);
    assert.equal((await bookingRow(lessonId)).status, 'upcoming');
    assert.equal((await rs.requestRow(move.id))?.status, 'submitted');
  });
});

// ---------------------------------------------------------------------------------------------
// The send, and its refusals.
// ---------------------------------------------------------------------------------------------

describe('the send: what it stores and what it refuses', () => {
  test('201: the pair from the booking, the clock by row 2, the move on her read and the staff read', SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson({ durationMinutes: 90 });
    const move = await sentMove(lessonId);
    const row = await rs.requestRow(move.id);
    assert.equal(row?.staffPreference, RACHEL);
    assert.equal(row?.movePriceCents, 15000);
    assert.equal(row?.reschedulesBookingId, lessonId);
    assert.equal(move.reply_by, at(T0, 48 * HOUR).toISOString());
    assert.deepEqual(move.move, {
      booking_id: lessonId,
      from_at: LESSON_AT,
      trainer: { staff_id: RACHEL, name: 'Rachel' },
      price_cents: 15000,
      duration_minutes: 90,
      location: 'fayetteville',
    });
    assert.deepEqual((await staffRead(move.id)).move, move.move);
    const booking = await herBooking(lessonId);
    assert.equal(booking.move_request_id, move.id);
    assert.equal(booking.move_waiting_on, 'school');
    assert.equal(booking.can_reschedule, false, 'an open move offers no second one');
  });

  test("another family's lesson, a removed one, or no such booking, is 404", SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    const otherOwnerId = randomUUID();
    await db.insert(owners).values({
      id: otherOwnerId,
      supabaseUid: randomUUID(),
      name: 'Someone Else',
      email: `someone-else-${otherOwnerId}@example.test`,
      phone: '555-0100',
      location: 'bentonville',
    });
    await db.update(bookings).set({ ownerId: otherOwnerId }).where(eq(bookings.id, lessonId));
    try {
      assert.equal(error(await sendMove(lessonId)).code, 'not_found');
    } finally {
      await db.update(bookings).set({ ownerId: FIXTURE_IDS.ownerId }).where(eq(bookings.id, lessonId));
      await db.delete(idempotencyKeys).where(eq(idempotencyKeys.ownerId, otherOwnerId));
      await db.delete(owners).where(eq(owners.id, otherOwnerId));
    }
    await db.update(bookings).set({ expiredAt: sql`now()` }).where(eq(bookings.id, lessonId));
    assert.equal(error(await sendMove(lessonId)).code, 'not_found');
    assert.equal(error(await sendMove(randomUUID())).code, 'not_found');
    assert.equal((await db.select().from(pendingRequests)).filter((r) => r.reschedulesBookingId !== null).length, 0);
  });

  test("the second move of one lesson is 409; a Board & Train is 422 (L5); other dogs are 422; another trainer is 422", SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    await sentMove(lessonId);
    refused(await sendMove(lessonId), 409, 'conflict', "You've already asked to move this lesson.");

    const stayId = await plantLesson({ category: 'board-and-train', scheduledAt: '2026-06-22T13:00:00.000Z' });
    refused(
      await sendMove(stayId),
      422,
      'invalid_payload',
      'A Board & Train is moved by a message to the school.',
    );
    const other = await plantLesson({ scheduledAt: '2026-06-12T20:00:00.000Z' });
    refused(
      await sendMove(other, T0, { additional_dog_ids: [LOLA] }),
      422,
      'invalid_payload',
      'A move keeps the same dogs. To change dogs, cancel and ask again.',
    );
    refused(
      await sendMove(other, T0, { focus: { staff_preference: SHANTHI } }),
      422,
      'invalid_payload',
      RACHEL_KEPT,
    );
    assert.equal((await sendMove(other, T0, { focus: { staff_preference: RACHEL } })).statusCode, 201);
  });

  test('a cancelled or started lesson is 409 with RequestMoveGoneDetails', SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    const gone = 'This lesson was cancelled or has started, so it can\'t be moved.';
    const started = await sendMove(lessonId, at(new Date(LESSON_AT), MINUTE), {
      preferred_dates: ['2026-06-12T15:00:00.000Z'],
    });
    refused(started, 409, 'conflict', gone);
    assert.deepEqual(error(started).details, { kind: 'conflict', reason: 'moved_booking_gone', booking_id: lessonId });
    assert.equal((await herCancel(lessonId)).statusCode, 200);
    refused(await sendMove(lessonId), 409, 'conflict', gone);
  });

  test('B14: with lessons switched off at her campus, a move is 201 and a new lesson request is 422', SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    await withLessonsOff(async () => {
      const fresh = await rs.post(rs.ownerApp(), '/requests', {
        category: 'private-lesson',
        lead_dog_id: WAFFLES,
        preferred_dates: [...rs.LESSON_TIMES],
      });
      assert.equal(fresh.statusCode, 422, fresh.body);
      assert.equal(error(fresh).code, 'service_not_offered');
      assert.equal((await sendMove(lessonId)).statusCode, 201);
    });
  });

  test('B25: move.location is the lesson\'s campus, never hers; a lesson with no campus has none', SKIP_WHEN_NO_DB, async () => {
    const benton = await plantLesson({ location: 'bentonville' });
    const move = await sentMove(benton);
    assert.equal(move.move?.location, 'bentonville');
    assert.equal((await staffRead(move.id)).move?.location, 'bentonville');
    const nowhere = await plantLesson({ location: null, scheduledAt: '2026-06-12T20:00:00.000Z' });
    const second = await sentMove(nowhere);
    assert.equal(second.move?.location, undefined);
    assert.ok(!('location' in (second.move ?? {})));
  });
});

// ---------------------------------------------------------------------------------------------
// The clock on a move.
// ---------------------------------------------------------------------------------------------

describe('B20: a move\'s clock has no cliff (Fable L2)', () => {
  // Wed Jun 10, 3:00 PM lesson; E 48, L 2.
  const WED = (h: number, m = 0) => new Date(Date.UTC(2026, 5, 10, h + 5, m));
  for (const [sent, closes] of [
    [WED(11), WED(13)],
    [WED(11, 1), WED(15)],
    [WED(12, 59), WED(15)],
    [WED(13), WED(15)],
  ] as const) {
    test(`sent ${sent.toISOString()} closes ${closes.toISOString()}`, SKIP_WHEN_NO_DB, async () => {
      const lessonId = await plantLesson();
      assert.equal((await sentMove(lessonId, sent, { preferred_dates: ['2026-06-12T15:00:00.000Z'] })).reply_by, closes.toISOString());
    });
  }
  test('at lead 0, sent 12:59 PM closes at 3:00 PM, and a move sent the day before closes at its start', SKIP_WHEN_NO_DB, async () => {
    await withLead(0, async () => {
      const lessonId = await plantLesson();
      assert.equal(
        (await sentMove(lessonId, WED(12, 59), { preferred_dates: ['2026-06-12T15:00:00.000Z'] })).reply_by,
        WED(15).toISOString(),
      );
      const other = await plantLesson({ scheduledAt: '2026-06-11T20:00:00.000Z' });
      assert.equal(
        (await sentMove(other, WED(15), { preferred_dates: ['2026-06-12T15:00:00.000Z'] })).reply_by,
        '2026-06-11T20:00:00.000Z',
      );
    });
  });
});

describe("R4.2's four, and L2's: a move's clock closes it in time", () => {
  test('reply_by is the start less two hours when that is sooner, and the lapse words (row 14)', SKIP_WHEN_NO_DB, async () => {
    // Sent Mon Jun 8, 6:00 PM for Wed 3:00 PM: 48 h would be Wed 6:00 PM; it closes Wed 1:00 PM.
    const sent = new Date('2026-06-08T23:00:00.000Z');
    const lessonId = await plantLesson();
    const move = await sentMove(lessonId, sent, { preferred_dates: ['2026-06-12T15:00:00.000Z'] });
    assert.equal(move.reply_by, '2026-06-10T18:00:00.000Z');
    assert.deepEqual(await tick(new Date('2026-06-10T18:00:00.000Z')), { scanned: 1, lapsed: 1, movesClosed: 0 });
    const told = await queued(move.id);
    assert.equal(told.length, 1);
    assert.equal(told[0]?.type, 'request-expired');
    assert.equal(told[0]?.title, "Your lesson wasn't moved");
    assert.equal(told[0]?.body, `We didn't answer in time, so Waffles's lesson was not moved from ${FROM}.`);
  });

  test('B16 and R4.2: a suggestion later than the lesson closes at the lesson\'s start with the tick never run; the tick then records it with row 15', SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    const move = await sentMove(lessonId);
    const later = '2026-06-12T15:00:00.000Z';
    const suggested = rs.answered(await rs.counterLesson(move.id, { scheduled_at: later }));
    assert.equal(suggested.reply_by, LESSON_AT);
    assert.equal(suggested.status, 'approved-awaiting-payment');
    const after = await herRead(move.id, new Date(LESSON_AT));
    assert.equal(after.status, 'cancelled');
    assert.equal(after.closed_by, 'clock');
    assert.equal(after.lapsed_at, LESSON_AT);
    assert.deepEqual(await tick(new Date(LESSON_AT)), { scanned: 1, lapsed: 1, movesClosed: 0 });
    const told = (await queued(move.id)).filter((r) => r.type === 'request-expired');
    assert.equal(told.length, 1);
    assert.equal(
      told[0]?.body,
      `Waffles's lesson was not moved from ${FROM}. The new time wasn't confirmed in time.`,
    );
  });

  test('B16: a suggestion earlier than the lesson closes at the suggested start, with row 15', SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    const move = await sentMove(lessonId);
    const suggested = rs.answered(await rs.counterLesson(move.id));
    assert.equal(suggested.reply_by, rs.SUGGESTED_TIME);
    assert.deepEqual(await tick(new Date(rs.SUGGESTED_TIME)), { scanned: 1, lapsed: 1, movesClosed: 0 });
    const told = (await queued(move.id)).filter((r) => r.type === 'request-expired');
    assert.equal(told[0]?.title, "Your lesson wasn't moved");
    assert.equal(
      told[0]?.body,
      `Waffles's lesson was not moved from ${FROM}. The new time wasn't confirmed in time.`,
    );
  });

  test('the orphan pass takes both statuses, before reply_by, and leaves no pending notice', SKIP_WHEN_NO_DB, async () => {
    const one = await plantLesson();
    const two = await plantLesson({ scheduledAt: '2026-06-11T20:00:00.000Z' });
    const waiting = await sentMove(one);
    const answeredMove = await sentMove(two);
    rs.answered(await rs.counterLesson(answeredMove.id));
    // Staff cancel both lessons (no move closed: the moves are held while they do).
    for (const id of [waiting.id, answeredMove.id]) {
      const held = await rs.holdRequestLock(id);
      try {
        const lesson = id === waiting.id ? one : two;
        const res = await rs.post(rs.staffApp(), `/staff/bookings/${lesson}/cancel`, {});
        assert.equal(res.statusCode, 200, res.body);
      } finally {
        await held.release();
      }
    }
    assert.deepEqual(await tick(at(T0, MINUTE)), { scanned: 2, lapsed: 0, movesClosed: 2 });
    for (const id of [waiting.id, answeredMove.id]) {
      const row = await rs.requestRow(id);
      assert.equal(row?.status, 'cancelled');
      assert.equal(row?.closedBy, 'school');
      assert.equal(row?.lapsedAt, null);
      assert.ok((await queued(id)).every((r) => r.status === 'cancelled'), JSON.stringify(await queued(id)));
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Her cancel, the tick and the staff verbs on a move whose lesson is gone.
// ---------------------------------------------------------------------------------------------

describe("L2: her cancel closes the move", () => {
  test("closed_by 'family', no request notice queued, her Booking cancelled as built", SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    const move = await sentMove(lessonId);
    rs.answered(await rs.counterLesson(move.id));
    assert.equal((await herCancel(lessonId)).statusCode, 200);
    const row = await rs.requestRow(move.id);
    assert.equal(row?.status, 'cancelled');
    assert.equal(row?.closedBy, 'family');
    assert.ok((await queued(move.id)).every((r) => r.status === 'cancelled'));
    assert.equal((await cancelledFeedRows(lessonId)).length, 1);
  });
});

describe('B11: the orphan order (Fable L3, Opus L2)', () => {
  test("her cancel skips a held move; past its reply_by the tick closes it 'family', no row 14, no pending notice", SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    const move = await sentMove(lessonId);
    const held = await rs.holdRequestLock(move.id);
    try {
      assert.equal((await herCancel(lessonId)).statusCode, 200);
    } finally {
      await held.release();
    }
    assert.equal((await rs.requestRow(move.id))?.status, 'submitted', 'the cancel skipped the held move');
    assert.deepEqual(await tick(at(T0, 49 * HOUR)), { scanned: 1, lapsed: 0, movesClosed: 1 });
    const row = await rs.requestRow(move.id);
    assert.equal(row?.closedBy, 'family');
    assert.equal(row?.lapsedAt, null);
    assert.deepEqual(
      (await queued(move.id)).filter((r) => r.status !== 'cancelled'),
      [],
      'no row 14 and no pending notice',
    );
  });
});

describe('B12: a decline or take-back of a move whose lesson is gone', () => {
  test("her lesson cancelled under a held move: the decline is 200, closed_by 'family', staffer and reason kept, no row 13", SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    const move = await sentMove(lessonId);
    rs.answered(await rs.counterLesson(move.id));
    const held = await rs.holdRequestLock(move.id);
    try {
      assert.equal((await herCancel(lessonId)).statusCode, 200);
    } finally {
      await held.release();
    }
    const res = await rs.deny(move.id, rs.staffApp(), 'Fully booked then');
    assert.equal(res.statusCode, 200, res.body);
    const row = await rs.requestRow(move.id);
    assert.equal(row?.closedBy, 'family');
    assert.equal(row?.staffNote, 'Fully booked then');
    assert.ok(row?.approvedByStaffId);
    assert.deepEqual((await queued(move.id)).filter((r) => r.status !== 'cancelled'), []);
  });

  test('on a live lesson the decline tells her, row 13, with and without a reason', SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    const move = await sentMove(lessonId);
    assert.equal((await rs.deny(move.id, rs.staffApp(), 'Fully booked then')).statusCode, 200);
    const told = await queued(move.id);
    assert.equal(told.length, 1);
    assert.equal(told[0]?.type, 'request-declined');
    assert.equal(told[0]?.title, "We can't move this lesson");
    assert.equal(told[0]?.body, `Waffles's lesson was not moved from ${FROM}: Fully booked then`);

    const other = await sentMove(await plantLesson({ scheduledAt: '2026-06-11T20:00:00.000Z' }));
    rs.answered(await rs.counterLesson(other.id));
    assert.equal((await rs.deny(other.id)).statusCode, 200);
    const back = (await queued(other.id)).filter((r) => r.type === 'request-declined');
    assert.equal(back[0]?.body, "Waffles's lesson was not moved from Thu Jun 11, 3:00 PM.");
  });
});

describe('B13: the counter on a move whose lesson is cancelled', () => {
  test('409 RequestMoveGoneDetails, nothing written, no row 12; the accept the same', SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    const move = await sentMove(lessonId);
    const held = await rs.holdRequestLock(move.id);
    try {
      assert.equal((await herCancel(lessonId)).statusCode, 200);
    } finally {
      await held.release();
    }
    const before = await rs.requestRow(move.id);
    const words = 'The lesson this would move was cancelled.';
    const counter = await rs.counterLesson(move.id);
    refused(counter, 409, 'conflict', words);
    assert.deepEqual(error(counter).details, { kind: 'conflict', reason: 'moved_booking_gone', booking_id: lessonId });
    refused(await rs.approveLesson(move.id), 409, 'conflict', words);
    assert.deepEqual(await rs.requestRow(move.id), before);
    assert.deepEqual(await queued(move.id), []);
    assert.deepEqual(await liveLessons(), []);
  });

  test("her yes on a suggested move whose lesson is gone: 409 in her words", SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    const move = await sentMove(lessonId);
    const suggested = rs.answered(await rs.counterLesson(move.id));
    const held = await rs.holdRequestLock(move.id);
    try {
      assert.equal((await herCancel(lessonId)).statusCode, 200);
    } finally {
      await held.release();
    }
    const yes = await rs.confirm(move.id, { payload: { countered_at: suggested.countered_at } });
    refused(yes, 409, 'conflict', "This lesson was cancelled, so it can't be moved.");
    assert.deepEqual(error(yes).details, { kind: 'conflict', reason: 'moved_booking_gone', booking_id: lessonId });
    assert.deepEqual(await liveLessons(), []);
  });
});

describe('B15: moveBookingInTx converts nothing (Fable L2)', () => {
  test('her yes keeps approved_at and the stored approver; the accept stores the principal; one converted row each', SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    const move = await sentMove(lessonId);
    const suggested = rs.answered(
      await rs.counterLesson(move.id, {}, { app: rs.staffApp(clock(T0), rs.AMBER) }),
    );
    const before = await rs.requestRow(move.id);
    const yes = await rs.confirm(move.id, { payload: { countered_at: suggested.countered_at } });
    assert.equal(yes.statusCode, 200, yes.body);
    assert.equal((JSON.parse(yes.body) as { request: { status: string } }).request.status, 'converted');
    const after = await rs.requestRow(move.id);
    assert.equal(after?.approvedByStaffId, FIXTURE_IDS.staffAmberId);
    assert.equal(after?.approvedAt, before?.approvedAt);
    assert.equal(after?.convertedBookingId, (await bookingRow(lessonId)).movedToBookingId);

    const second = await sentMove(await plantLesson({ scheduledAt: '2026-06-11T20:00:00.000Z' }));
    rs.answered(await rs.approveLesson(second.id, {}, { app: rs.staffApp(clock(T0), rs.AMBER) }));
    const accepted = await rs.requestRow(second.id);
    assert.equal(accepted?.status, 'converted');
    assert.equal(accepted?.approvedByStaffId, FIXTURE_IDS.staffAmberId);
  });
});

describe('B24: a new send closes an expired move and cancels its pending notice (Fable N5)', () => {
  test('a suggested move past reply_by, unticked, its row 12 pending: her new send closes it, row 12 cancelled, no row 15', SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    const move = await sentMove(lessonId);
    rs.answered(await rs.counterLesson(move.id));
    assert.equal((await queued(move.id))[0]?.status, 'pending');
    const later = at(new Date(rs.SUGGESTED_TIME), MINUTE);
    const fresh = await sentMove(lessonId, later, { preferred_dates: ['2026-06-12T15:00:00.000Z'] });
    const closed = await rs.requestRow(move.id);
    assert.equal(closed?.status, 'cancelled');
    assert.equal(closed?.closedBy, 'clock');
    assert.equal(pgTimestampToIso(closed?.lapsedAt ?? ''), rs.SUGGESTED_TIME);
    const told = await queued(move.id);
    assert.deepEqual(told.map((r) => r.status), ['cancelled']);
    assert.equal((await rs.requestRow(fresh.id))?.status, 'submitted');
  });
});

// ---------------------------------------------------------------------------------------------
// The booking roads: the clash, the length and the place.
// ---------------------------------------------------------------------------------------------

describe('the clash: the accept books over one; her yes refuses one, but not her own old lesson', () => {
  test('a suggestion over her own lesson\'s hour is free; her yes books it', SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    const move = await sentMove(lessonId);
    // Thirty minutes after her own lesson's start: only her own lesson is in the way.
    const overlap = '2026-06-10T20:30:00.000Z';
    const suggested = rs.answered(await rs.counterLesson(move.id, { scheduled_at: overlap }));
    assert.equal(suggested.reply_by, LESSON_AT);
    const yes = await rs.confirm(move.id, { payload: { countered_at: suggested.countered_at } });
    assert.equal(yes.statusCode, 200, yes.body);
    assert.equal(pgTimestampToIso((await movedTo(lessonId)).scheduledAt), overlap);
  });

  test("another lesson of Rachel's in the way: the accept books over it, her yes is 409 trainer_unavailable", SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    // Lola's lesson with Rachel at Waffles's first time.
    await plantLesson({ dogIds: [LOLA], scheduledAt: rs.LESSON_TIMES[0] });
    const move = await sentMove(lessonId);
    assert.equal((await rs.approveLesson(move.id)).statusCode, 200);
    assert.equal(pgTimestampToIso((await movedTo(lessonId)).scheduledAt), rs.LESSON_TIMES[0]);

    // A suggestion at a free hour (not one of her times), then Lola's lesson lands on it before her yes.
    const second = await plantLesson({ scheduledAt: '2026-06-11T20:00:00.000Z' });
    const other = await sentMove(second);
    const suggested = rs.answered(await rs.counterLesson(other.id));
    await plantLesson({ dogIds: [LOLA], scheduledAt: rs.SUGGESTED_TIME });
    const yes = await rs.confirm(other.id, { payload: { countered_at: suggested.countered_at } });
    assert.equal(yes.statusCode, 409, yes.body);
    assert.equal(error(yes).code, 'trainer_unavailable');
    assert.equal((await bookingRow(second)).status, 'upcoming');
  });
});

describe('F6 and r6 L7: the length and the place', () => {
  test('a 90-minute lesson stays 90 on the accept and on a counter that names none; the place by the lesson rule', SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson({ durationMinutes: 90 });
    const move = await sentMove(lessonId, T0, {
      lesson_setting: 'public',
      lesson_address: rs.WILSON_PARK,
    });
    assert.equal((await rs.approveLesson(move.id)).statusCode, 200);
    const b2 = await movedTo(lessonId);
    assert.equal(b2.durationMinutes, 90);
    assert.equal(b2.lessonAddressLine1, rs.WILSON_PARK.line1);

    const second = await plantLesson({ durationMinutes: 90, scheduledAt: '2026-06-11T20:00:00.000Z' });
    const other = await sentMove(second);
    const suggested = rs.answered(await rs.counterLesson(other.id));
    assert.equal(suggested.approved_duration_minutes, 90);
    const yes = await rs.confirm(other.id, { payload: { countered_at: suggested.countered_at } });
    assert.equal(yes.statusCode, 200, yes.body);
    assert.equal((await movedTo(second)).durationMinutes, 90);
  });
});

// ---------------------------------------------------------------------------------------------
// Two real connections.
// ---------------------------------------------------------------------------------------------

describe('two real connections: the accept against her cancel', () => {
  test('never two live lessons; the orphan pass closes what the cancel skipped', SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    const move = await sentMove(lessonId);
    // Connection 1 is an accept holding the move's row; her cancel runs on the app's pool.
    const held = await rs.holdRequestLock(move.id);
    let cancel: Res;
    try {
      cancel = await herCancel(lessonId);
    } finally {
      await held.release();
    }
    assert.equal(cancel.statusCode, 200, cancel.body);
    // The accept now meets the cancelled lesson.
    refused(await rs.approveLesson(move.id), 409, 'conflict', 'The lesson this would move was cancelled.');
    assert.deepEqual(await liveLessons(), []);
    assert.deepEqual(await tick(at(T0, MINUTE)), { scanned: 1, lapsed: 0, movesClosed: 1 });
    assert.equal((await rs.requestRow(move.id))?.closedBy, 'family');
  });
});

// ---------------------------------------------------------------------------------------------
// O-REQ-EDIT-ORDER (wire 9.3.0-pre.19; designs/req-edit-order.md Revision 3 §4 B15 and B16, 3b
// §4.2): a verb names the `revision` the move had when it was opened. The design's Mon Dec 28,
// 10:00 AM is the fixture clock here, and its Wednesday 3:00 PM lesson is Wed Jun 10, 3:00 PM.
// ---------------------------------------------------------------------------------------------

/** 409 `stale_revision`, whole: its words and where the request stands now. */
function changed(res: Res, details: Record<string, unknown>): void {
  assert.equal(res.statusCode, 409, res.body);
  assert.deepEqual(error(res), {
    code: 'stale_revision',
    message: 'This request changed after you opened it, so nothing was done. Read it again.',
    details: { kind: 'request_changed', ...details },
  });
}

/** The desk's Decline of a request opened at `revision`. */
const denyOpenedOn = (id: string, revision: number, now: Date = T0) =>
  rs.post(rs.staffApp(clock(now)), `/staff/requests/${id}/deny`, { revision });

/** The lesson cancelled while the move stays open, as a cancel that skipped a held move leaves it. */
async function lessonGoneUnder(lessonId: string): Promise<void> {
  await db
    .update(bookings)
    .set({ status: 'cancelled', cancelledBy: 'owner', cancelledAt: T0.toISOString() })
    .where(eq(bookings.id, lessonId));
}

describe('edit order B15: a move accepted while another desk has it open (money)', () => {
  test('Rachel accepts, and Shanthi\'s decline, already waiting on another connection, is stale_revision converted; $0 moved', SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    const move = await sentMove(lessonId);
    assert.equal(move.revision, 0);
    await rs.movesNothing(async () => {
      // Both verbs are in flight at once, each on its own connection, queued on the request's row
      // in the order they came: a third connection holds the row until both wait on it.
      const held = await rs.holdRequestLock(move.id);
      const accept = rs.approveLesson(move.id, { revision: 0 }).then((r) => r);
      let decline: Promise<Res> | undefined;
      try {
        await rs.blockedOrAnswered(1, accept);
        decline = denyOpenedOn(move.id, 0).then((r) => r);
        await rs.blockedOrAnswered(2, decline);
        assert.equal((await rs.lockWaits()).length, 2, 'the two verbs were not in flight together');
      } finally {
        await held.release();
      }
      const accepted = rs.answered(await accept);
      assert.equal(accepted.status, 'converted');
      changed(await decline, { revision: 1, status: 'converted' });
      assert.equal(accepted.revision, 1);
    });
    const b2 = await movedTo(lessonId);
    assert.equal(b2.quotedPriceCents, 15000);
    assert.deepEqual((await liveLessons()).map((b) => b.id), [b2.id]);
    assert.deepEqual((await queued(move.id)).map((r) => r.type), ['booking-confirmed'], 'no decline was told');
  });
});

describe('edit order B16: a move closed because its lesson went', () => {
  test("case 1: her cancel closed it: the approve opened before is stale_revision, cancelled by the family, and books nothing", SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    const move = await sentMove(lessonId);
    assert.equal((await herCancel(lessonId)).statusCode, 200);
    changed(await rs.approveLesson(move.id, { revision: 0 }), {
      revision: 1,
      status: 'cancelled',
      closed_by: 'family',
    });
    const row = await rs.requestRow(move.id);
    assert.deepEqual([row?.status, row?.closedBy, row?.revision], ['cancelled', 'family', 1]);
    assert.deepEqual(await queued(move.id), []);
    assert.deepEqual(await liveLessons(), []);
  });

  test('case 2: the move still open: the approve is the lesson-gone 409, the decline closes it at revision 1, no notice', SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    const move = await sentMove(lessonId);
    await lessonGoneUnder(lessonId);
    const approve = await rs.approveLesson(move.id, { revision: 0 });
    refused(approve, 409, 'conflict', 'The lesson this would move was cancelled.');
    assert.deepEqual(error(approve).details, {
      kind: 'conflict',
      reason: 'moved_booking_gone',
      booking_id: lessonId,
    });
    assert.equal((await staffRead(move.id)).revision, 0);
    const denied = rs.answered(await denyOpenedOn(move.id, 0));
    assert.equal(denied.closed_by, 'family');
    assert.equal(denied.revision, 1);
    assert.equal((await staffRead(move.id)).revision, 1);
    assert.deepEqual(await queued(move.id), []);
  });

  test('case 3: past its reply_by it ran out until the worker closes it, and is stale_revision after', SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    const move = await sentMove(lessonId);
    const replyBy = new Date(move.reply_by ?? '');
    assert.equal(replyBy.toISOString(), at(T0, 48 * HOUR).toISOString());
    await lessonGoneUnder(lessonId);
    const late = at(replyBy, 20_000);
    const before = await denyOpenedOn(move.id, 0, late);
    refused(before, 409, 'conflict', 'This request ran out at Thu May 21, 12:00 PM and is closed.');
    assert.equal('details' in error(before), false, before.body);
    assert.deepEqual(await tick(late), { scanned: 1, lapsed: 0, movesClosed: 1 });
    changed(await denyOpenedOn(move.id, 0, late), {
      revision: 1,
      status: 'cancelled',
      closed_by: 'family',
    });
    assert.deepEqual(await queued(move.id), []);
  });
});

describe('B21: the lapse pass never waits on a lesson (Fable L3)', () => {
  test('a held lesson: the tick returns within 2 s with Lola\'s lapse only; the next tick lapses the move with row 14', SKIP_WHEN_NO_DB, async () => {
    const lessonId = await plantLesson();
    const move = await sentMove(lessonId);
    // Lola's lesson request, due at the same minute.
    const lola = await rs.post(rs.ownerApp(), '/requests', {
      category: 'private-lesson',
      lead_dog_id: LOLA,
      preferred_dates: [...rs.LESSON_TIMES],
    });
    assert.equal(lola.statusCode, 201, lola.body);
    const lolaId = (JSON.parse(lola.body) as PendingRequestWire).id;
    const due = at(T0, 48 * HOUR);

    const c1 = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await c1.connect();
    try {
      await c1.query('BEGIN');
      await c1.query('SELECT id FROM bookings WHERE id = $1 FOR UPDATE', [lessonId]);
      // A tick that waits on the held lesson would wait for ever (connection 1 commits only after
      // it): at 2 s connection 1 rolls back, and the test fails instead of hanging.
      const ticking = tick(due);
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<'late'>((resolve) => {
        timer = setTimeout(() => resolve('late'), 2000);
      });
      const first = await Promise.race([ticking, late]);
      clearTimeout(timer);
      if (first === 'late') {
        await c1.query('ROLLBACK');
        await ticking.catch(() => undefined);
        assert.fail('the tick waited on the held lesson past 2 s');
      }
      assert.deepEqual(first, { scanned: 2, lapsed: 1, movesClosed: 0 });
      assert.equal((await rs.requestRow(lolaId))?.closedBy, 'clock');
      assert.equal((await rs.requestRow(move.id))?.status, 'submitted');
      assert.deepEqual(await queued(move.id), []);
    } finally {
      await c1.query('ROLLBACK').catch(() => undefined);
      await c1.end();
    }
    assert.deepEqual(await tick(at(due, MINUTE)), { scanned: 1, lapsed: 1, movesClosed: 0 });
    assert.equal((await queued(move.id))[0]?.title, "Your lesson wasn't moved");
  });
});

describe("B10: P1's five move cases on the real overdueOf (Wed Jun 10, 3:00 PM lesson; R5.1a.4)", () => {
  const cases = [
    { sent: 'Mon 6:00 PM', at: '2026-06-08T23:00:00.000Z', replyBy: '2026-06-10T18:00:00.000Z', gold: '2026-06-09T11:00:00.000Z' },
    { sent: 'Tue 8:00 PM', at: '2026-06-10T01:00:00.000Z', replyBy: '2026-06-10T18:00:00.000Z', gold: '2026-06-10T13:00:00.000Z' },
    { sent: 'Wed 7:00 AM', at: '2026-06-10T12:00:00.000Z', replyBy: '2026-06-10T18:00:00.000Z', gold: null },
    { sent: 'Wed 11:30 AM', at: '2026-06-10T16:30:00.000Z', replyBy: LESSON_AT, gold: null },
    { sent: 'Wed 2:00 PM', at: '2026-06-10T19:00:00.000Z', replyBy: LESSON_AT, gold: null },
  ] as const;
  for (const c of cases) {
    test(`a move sent ${c.sent}: reply_by ${c.replyBy}; ${c.gold === null ? 'closing from the send' : `waited from ${c.gold}, not a minute before`}`, SKIP_WHEN_NO_DB, async () => {
      const lessonId = await plantLesson();
      const sentAt = new Date(c.at);
      const move = await sentMove(lessonId, sentAt, { preferred_dates: ['2026-06-12T15:00:00.000Z'] });
      assert.equal(move.reply_by, c.replyBy);
      if (c.gold === null) {
        assert.deepEqual((await staffRead(move.id, sentAt)).overdue, { kind: 'closing' });
        return;
      }
      const gold = new Date(c.gold);
      assert.equal((await staffRead(move.id, at(gold, -MINUTE))).overdue, undefined);
      assert.deepEqual((await staffRead(move.id, gold)).overdue, { kind: 'waited', hours: 12 });
    });
  }
});
