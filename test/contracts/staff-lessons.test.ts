import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, test } from 'node:test';
import { and, asc, eq, like, ne, sql } from 'drizzle-orm';
import pg from 'pg';
import type { BookingWire } from '../../src/contracts/wire.js';
import { db } from '../../src/db/client.js';
import {
  agreementDocuments,
  bookingDogs,
  bookings,
  deviceTokens,
  dogVaccines,
  owners,
  requiredVaccines,
  scheduledNotifications,
} from '../../src/db/schema/schema.js';
import { lessonBookedNotice } from '../../src/lib/requestNotices.js';
import { runSchedulerTickOnce } from '../../src/workers/scheduler.js';
import { makeExpoPushStub } from './_expoPushStub.js';
import { FIXTURE_IDS, FIXTURE_TODAY, setRequestServicesOffered } from './_fixture.js';
import {
  FIXTURE_MANAGER_PRINCIPAL,
  FIXTURE_OWNER_PRINCIPAL,
  FIXTURE_STAFF_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  registerFixtureHooks,
  registerRequestServicesOn,
} from './_harness.js';
import { waitForBlockedBackends } from './_poolFixture.js';
import * as rs from './_requestServices.js';
import { makeStripeStub } from './_stripeStub.js';
import {
  BEYOND_HORIZON,
  DOG_A,
  DOG_B,
  FAMILY_A,
  PLACE,
  SAT_10,
  SAT_1030,
  SAT_9,
  TRAINER_A,
  TRAINER_B,
  TRAINER_C,
  clearGatedFamilies,
  dogName,
  errorDetails,
  gatedFamily,
  lessonBody,
  moneyTableCounts,
  plantLesson,
  postLesson,
  removeDogUnderItsLock,
  restoreDog,
  staffName,
  staffServiceApp,
} from './_staffServiceBook.js';

/**
 * Item 85 part 2 (wire 9.3.0-pre.9; designs/o-staff-book-2.md §2.3, §4 L1–L13, §13 AM3, N1, N2):
 * `POST /staff/owners/:id/lessons`, a private lesson staff book at once for a family. It books
 * through her yes's own core (`lib/lessonBooking.ts`), at the trainer's price fixed at booking,
 * charges nothing, refuses a clash with the trainer's other lessons and with the dogs' own, and
 * tells her at once, queued to her phone.
 */

registerFixtureHooks();
registerRequestServicesOn();

const N2_MARKER = 'sb2-n2-insert-mapping-pin';

afterEach(async () => {
  await db.execute(sql`DROP TRIGGER IF EXISTS sb2_refuse_booking ON bookings`);
  await db.execute(sql`DROP FUNCTION IF EXISTS sb2_refuse_booking()`);
  await db.delete(deviceTokens).where(like(deviceTokens.expoPushToken, 'ExponentPushToken[sb2-%'));
  await clearGatedFamilies();
  await rs.clearRequestServiceRows();
});

const app = (principal = FIXTURE_MANAGER_PRINCIPAL) => staffServiceApp(principal).app;

function booked(res: { statusCode: number; body: string }): BookingWire {
  assert.equal(res.statusCode, 201, res.body);
  return JSON.parse(res.body) as BookingWire;
}

function refused(res: { statusCode: number; body: string }, status: number, code: string): void {
  assert.equal(res.statusCode, status, res.body);
  assert.equal(rs.errorCode(res), code, res.body);
}

/** The queued notices of one booking by this route's key. */
async function staffLessonNotices(bookingId: string) {
  return db
    .select()
    .from(scheduledNotifications)
    .where(eq(scheduledNotifications.dedupeKey, `staff-booked-lesson:${bookingId}`));
}

/** Every queued row this route keys, for any booking. */
async function anyStaffLessonNotice() {
  return db
    .select({ key: scheduledNotifications.dedupeKey })
    .from(scheduledNotifications)
    .where(like(scheduledNotifications.dedupeKey, 'staff-booked-lesson:%'));
}

async function bookingRow(id: string) {
  const [row] = await db.select().from(bookings).where(eq(bookings.id, id));
  assert.ok(row !== undefined, `booking ${id}`);
  return row;
}

describe('L1, AM3, N1: a lesson booked at once, at the trainer’s price, and her notice', () => {
  test('L1: Dog A with Trainer A, Sat 13 Jun 10:00, at home: 201, $0, the reminder, her notice in AM3’s words', SKIP_WHEN_NO_DB, async () => {
    const before = await moneyTableCounts();
    const wire = booked(await rs.movesNothing(() => postLesson(app(), FAMILY_A, lessonBody())));
    const trainer = await staffName(TRAINER_A);
    const dog = await dogName(DOG_A);
    assert.equal(wire.category, 'private-lesson');
    assert.equal(wire.status, 'upcoming');
    assert.equal(wire.date, SAT_10);
    assert.equal(wire.dog_id, DOG_A);
    assert.equal(wire.trainer, trainer);
    assert.equal(wire.duration_minutes, 60, 'omitted ⇒ 60 (N1)');
    assert.equal(wire.quoted_price_cents, 15000);
    assert.equal(wire.location, 'fayetteville');
    assert.equal(wire.lesson_setting, 'home');
    assert.deepEqual(wire.lesson_address, PLACE);
    assert.equal(wire.notes, 'Bring the long line.');
    assert.equal(wire.can_cancel, true);
    assert.deepEqual(wire.booked_by_staff, {
      staff_id: FIXTURE_IDS.staffAmberId,
      name: await staffName(FIXTURE_IDS.staffAmberId),
    });

    const row = await bookingRow(wire.id);
    assert.deepEqual(
      [row.ownerId, row.trainerStaffId, row.durationMinutes, row.quotedPriceCents, row.bookedByStaffId, row.orderId],
      [FAMILY_A, TRAINER_A, 60, 15000, FIXTURE_IDS.staffAmberId, null],
    );
    assert.deepEqual(await moneyTableCounts(), before, 'no order, charge, invoice, refund or ledger row');

    const reminders = await db
      .select({ key: scheduledNotifications.dedupeKey })
      .from(scheduledNotifications)
      .where(like(scheduledNotifications.dedupeKey, `booking-reminder:${wire.id}%`));
    // Item 103 Slice 2 (5.7): a private lesson queues the 24 h row and the second one.
    assert.deepEqual(reminders.map((r) => r.key).sort(), [
      `booking-reminder:${wire.id}`,
      `booking-reminder:${wire.id}:second`,
    ]);

    const [notice, ...more] = await staffLessonNotices(wire.id);
    assert.deepEqual(more, []);
    assert.ok(notice !== undefined, 'her notice is queued');
    assert.equal(notice.trigger, 'staff-approve');
    assert.equal(notice.type, 'booking-confirmed');
    assert.equal(notice.status, 'pending');
    assert.equal(notice.title, "You're booked!");
    assert.equal(
      notice.body,
      `Private lesson for ${dog}, Sat Jun 13, 10:00 AM with ${trainer} · $150, paid after.`,
    );
    assert.equal(notice.bookingId, wire.id);
    assert.equal(notice.dogId, DOG_A);
    assert.equal(notice.ownerId, FAMILY_A);
    assert.deepEqual([notice.deepLinkKind, notice.deepLinkId], ['booking', wire.id]);
    assert.equal(
      new Date(notice.scheduledFor.replace(' ', 'T').replace(/\+00$/, 'Z')).getTime(),
      FIXTURE_TODAY.getTime(),
      'due now',
    );
  });

  test('AM3: the staff confirm’s own body did not move', () => {
    const notice = lessonBookedNotice({
      bookingId: randomUUID(),
      at: new Date(SAT_10),
      trainer: 'Trainer A',
      priceCents: 15000,
    });
    assert.equal(notice.title, "You're booked!");
    assert.equal(notice.body, 'Sat Jun 13, 10:00 AM with Trainer A · $150, paid after.');
  });

  test('AM3: two dogs are named in the body, lead first', SKIP_WHEN_NO_DB, async () => {
    const wire = booked(await postLesson(app(), FAMILY_A, lessonBody({ additional_dog_ids: [DOG_B] })));
    assert.deepEqual(wire.additional_dog_ids, [DOG_B]);
    const [notice] = await staffLessonNotices(wire.id);
    assert.equal(
      notice?.body,
      `Private lesson for ${await dogName(DOG_A)} and ${await dogName(DOG_B)}, Sat Jun 13, 10:00 AM with ${await staffName(TRAINER_A)} · $150, paid after.`,
    );
    const shares = await db
      .select({ dogId: bookingDogs.dogId, isLead: bookingDogs.isLead })
      .from(bookingDogs)
      .where(eq(bookingDogs.bookingId, wire.id))
      .orderBy(asc(bookingDogs.isLead));
    assert.deepEqual(shares, [
      { dogId: DOG_B, isLead: false },
      { dogId: DOG_A, isLead: true },
    ]);
  });

  test('N1: a length sent is the row’s, and the trainer’s clash reads it', SKIP_WHEN_NO_DB, async () => {
    const wire = booked(await postLesson(app(), FAMILY_A, lessonBody({ duration_minutes: 90 })));
    assert.equal((await bookingRow(wire.id)).durationMinutes, 90);
    // 10:00–11:30 is over 11:00 for the same trainer, though an hour would not be.
    const other = await gatedFamily();
    const res = await postLesson(
      app(),
      other.ownerId,
      lessonBody({ lead_dog_id: other.dogId, scheduled_at: '2026-06-13T16:00:00.000Z' }),
    );
    refused(res, 409, 'trainer_unavailable');
    assert.equal(errorDetails(res)?.ends_at, '2026-06-13T16:30:00.000Z');
  });
});

test('L2: the price is fixed at booking: a later price for the trainer moves neither the row nor the staff read', SKIP_WHEN_NO_DB, async () => {
  const { app: portal } = staffServiceApp();
  const wire = booked(await postLesson(portal, FAMILY_A, lessonBody()));
  await rs.withStaff(TRAINER_A, { lessonPriceCents: 17500 }, async () => {
    assert.equal((await bookingRow(wire.id)).quotedPriceCents, 15000);
    const read = (await portal.inject({ method: 'GET', url: '/staff/bookings?category=private-lesson' })).json() as BookingWire[];
    assert.equal(read.find((b) => b.id === wire.id)?.quoted_price_cents, 15000);
  });
});

test('L2: a price saved at another desk while Book is pressed is the one booked: the 201, the row and her notice say $175.50, nothing charged', SKIP_WHEN_NO_DB, async () => {
  // Adopted from the Opus r3 seat's OR3-1 (N-so3-1; Endpoints branch 1.15). The only arm red when the quote is a
  // constant $150 (MO2, `staffServiceBookings.ts:123`) or when the trainer's row is read without its `FOR SHARE`
  // (MO3, `:88`). The desk holds `UPDATE staff` open on Trainer A's row: the book waits on the row (the real code)
  // or, reading it unlocked, answers at once with the $150 being replaced; either way the desk then commits.
  await rs.withStaff(TRAINER_A, { lessonPriceCents: 15000 }, async () => {
    const before = await moneyTableCounts();
    const desk = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await desk.connect();
    let open = true;
    let pressed: Promise<{ statusCode: number; body: string }> | undefined;
    try {
      await desk.query('BEGIN');
      await desk.query('UPDATE staff SET lesson_price_cents = 17550 WHERE id = $1', [TRAINER_A]);
      pressed = postLesson(app(), FAMILY_A, lessonBody());
      await rs.blockedOrAnswered(1, pressed);
      await desk.query('COMMIT');
      open = false;
      const wire = booked(await pressed);
      assert.equal(wire.quoted_price_cents, 17550, 'the 201 names the price saved before the book read it');
      const live = await db
        .select({ quoted: bookings.quotedPriceCents })
        .from(bookings)
        .where(
          and(
            eq(bookings.leadDogId, DOG_A),
            eq(bookings.category, 'private-lesson'),
            eq(bookings.scheduledAt, SAT_10),
            ne(bookings.status, 'cancelled'),
          ),
        );
      assert.deepEqual(live.map((l) => l.quoted), [17550], 'one lesson, quoted at the saved price');
      const [notice] = await staffLessonNotices(wire.id);
      assert.equal(notice?.title, "You're booked!");
      assert.equal(
        notice?.body,
        `Private lesson for ${await dogName(DOG_A)}, Sat Jun 13, 10:00 AM with ${await staffName(TRAINER_A)} · $175.50, paid after.`,
      );
      assert.deepEqual(await moneyTableCounts(), before, 'nothing charged at booking');
    } finally {
      if (open) await desk.query('ROLLBACK').catch(() => undefined);
      await desk.end();
      if (pressed !== undefined) await pressed.catch(() => undefined);
    }
  });
});

describe('L3: every refusal, in the contract’s order, writes nothing', () => {
  test('each refusal in turn, under one key that then books', SKIP_WHEN_NO_DB, async () => {
    const key = `sb2-l3-${randomUUID()}`;
    const portal = app();
    const before = await rs.testBookings();
    const nothingWritten = async (label: string) => {
      assert.deepEqual(
        (await rs.testBookings()).map((b) => b.id),
        before.map((b) => b.id),
        `${label}: no booking`,
      );
      assert.deepEqual(await anyStaffLessonNotice(), [], `${label}: no queued notice`);
    };

    refused(await postLesson(app(FIXTURE_OWNER_PRINCIPAL), FAMILY_A, lessonBody(), key), 403, 'forbidden');
    refused(await postLesson(portal, 'not-a-uuid', lessonBody(), key), 400, 'bad_request');
    refused(await postLesson(portal, FAMILY_A, lessonBody(), null), 400, 'bad_request');
    refused(
      await postLesson(portal, FAMILY_A, lessonBody({ price_cents: 100 }), key),
      400,
      'bad_request',
    );
    refused(
      await postLesson(portal, FAMILY_A, lessonBody({ additional_dog_ids: [DOG_A] }), key),
      422,
      'invalid_payload',
    );
    refused(
      await postLesson(portal, FAMILY_A, lessonBody({ additional_dog_ids: [DOG_B, DOG_B] }), key),
      422,
      'invalid_payload',
    );
    const spaces = await postLesson(
      portal,
      FAMILY_A,
      lessonBody({ lesson_address: { ...PLACE, line1: '   ' } }),
      key,
    );
    refused(spaces, 422, 'invalid_payload');
    assert.equal(rs.errorMessage(spaces), 'lesson_address needs a street, city, state and ZIP');
    await nothingWritten('the bounds');

    const closed = await gatedFamily('Family closed');
    await db.update(owners).set({ expiredAt: sql`now()` }).where(eq(owners.id, closed.ownerId));
    refused(
      await postLesson(portal, closed.ownerId, lessonBody({ lead_dog_id: closed.dogId }), key),
      404,
      'not_found',
    );
    const familyB = await gatedFamily();
    refused(
      await postLesson(portal, FAMILY_A, lessonBody({ additional_dog_ids: [familyB.dogId] }), key),
      404,
      'not_found',
    );
    refused(await postLesson(portal, FAMILY_A, lessonBody({ scheduled_at: rs.PAST_TIME }), key), 422, 'invalid_payload');
    refused(
      await postLesson(portal, FAMILY_A, lessonBody({ scheduled_at: BEYOND_HORIZON }), key),
      422,
      'beyond_booking_horizon',
    );
    const unpriced = await postLesson(portal, FAMILY_A, lessonBody({ trainer_staff_id: TRAINER_B }), key);
    refused(unpriced, 422, 'invalid_payload');
    assert.equal(rs.errorMessage(unpriced), 'trainer_staff_id must be a live staffer with a lesson price');
    await nothingWritten('before the dogs');

    // The dog's own lesson: Dog A with Trainer C, 10:30–11:30.
    const dogsLesson = await plantLesson({ dogIds: [DOG_A], trainerStaffId: TRAINER_C, scheduledAt: SAT_1030 });
    // O-REQ-EDIT-ORDER (9.3.0-pre.82): a price the desk showed that is not Trainer A's now is
    // refused before the dogs are looked at (designs/req-edit-order.md 3b §3.2, 3d §2 row 7).
    const oldPrice = await postLesson(portal, FAMILY_A, lessonBody({ quoted_price_cents: 100 }), key);
    refused(oldPrice, 409, 'lesson_price_changed');
    assert.deepEqual(errorDetails(oldPrice), {
      kind: 'lesson_price_changed',
      trainer_staff_id: TRAINER_A,
      price_cents: 15000,
    });
    const dogClash = await postLesson(portal, FAMILY_A, lessonBody(), key);
    refused(dogClash, 409, 'conflict');
    assert.equal(errorDetails(dogClash), undefined, 'no details');
    assert.equal(
      rs.errorMessage(dogClash),
      `${await dogName(DOG_A)} already has a private lesson Sat 13 Jun 10:30–11:30 with ${await staffName(TRAINER_C)}, so nothing was booked.`,
    );
    await db.delete(bookings).where(eq(bookings.id, dogsLesson));

    // The trainer's other lesson: Trainer A teaching Dog C, 10:30–11:30.
    const trainersLesson = await plantLesson({
      ownerId: familyB.ownerId,
      dogIds: [familyB.dogId],
      trainerStaffId: TRAINER_A,
      scheduledAt: SAT_1030,
    });
    const busy = await postLesson(portal, FAMILY_A, lessonBody(), key);
    refused(busy, 409, 'trainer_unavailable');
    assert.deepEqual(errorDetails(busy), {
      kind: 'trainer_unavailable',
      booking_id: trainersLesson,
      starts_at: SAT_1030,
      ends_at: '2026-06-13T16:30:00.000Z',
    });
    assert.equal(
      rs.errorMessage(busy),
      `${await staffName(TRAINER_A)} has a private lesson Sat 13 Jun 10:30–11:30, so nothing was booked.`,
    );
    await db.delete(bookings).where(eq(bookings.id, trainersLesson));

    await rs.withoutCard(async () => {
      refused(await postLesson(portal, FAMILY_A, lessonBody(), key), 422, 'payment_required');
    });
    // The fixture's catalog gates no lesson on a vaccine: for this arm, Rabies gates lessons too,
    // and Dog A's Rabies record has lapsed.
    const [rabies] = await db
      .select({ gates: requiredVaccines.gatesCategories })
      .from(requiredVaccines)
      .where(eq(requiredVaccines.key, FIXTURE_IDS.requiredVaccineRabiesKey));
    assert.ok(rabies !== undefined, 'the fixture catalog holds Rabies');
    await db
      .update(requiredVaccines)
      .set({ gatesCategories: [...rabies.gates, 'private-lesson'] })
      .where(eq(requiredVaccines.key, FIXTURE_IDS.requiredVaccineRabiesKey));
    await db.update(dogVaccines).set({ expiredAt: sql`now()` }).where(eq(dogVaccines.id, FIXTURE_IDS.vaccine1Id));
    try {
      refused(await postLesson(portal, FAMILY_A, lessonBody(), key), 422, 'vaccine_missing');
    } finally {
      await db.update(dogVaccines).set({ expiredAt: null }).where(eq(dogVaccines.id, FIXTURE_IDS.vaccine1Id));
      await db
        .update(requiredVaccines)
        .set({ gatesCategories: rabies.gates })
        .where(eq(requiredVaccines.key, FIXTURE_IDS.requiredVaccineRabiesKey));
    }
    const docKey = `sb2-lesson-waiver-${randomUUID().slice(0, 8)}`;
    await db.insert(agreementDocuments).values({
      key: docKey,
      label: 'Lesson waiver (test)',
      currentVersion: 1,
      required: true,
      appliesTo: ['private-lesson'],
    });
    try {
      refused(await postLesson(portal, FAMILY_A, lessonBody(), key), 422, 'agreement_unsigned');
    } finally {
      await db.delete(agreementDocuments).where(eq(agreementDocuments.key, docKey));
    }
    await nothingWritten('after every refusal');

    // Nothing was stored under the key: it books now.
    booked(await postLesson(portal, FAMILY_A, lessonBody(), key));
  });

  test('the order: Dog A in a lesson with Trainer A over the hour answers the dog’s 409, not the trainer’s', SKIP_WHEN_NO_DB, async () => {
    await plantLesson({ dogIds: [DOG_A], trainerStaffId: TRAINER_A, scheduledAt: SAT_1030 });
    const res = await postLesson(app(), FAMILY_A, lessonBody());
    refused(res, 409, 'conflict');
    assert.equal(
      rs.errorMessage(res),
      `${await dogName(DOG_A)} already has a private lesson Sat 13 Jun 10:30–11:30 with ${await staffName(TRAINER_A)}, so nothing was booked.`,
    );
  });

  test('the order: a past time with an unpriced trainer answers the time; a stranger’s dog in the past answers the dog', SKIP_WHEN_NO_DB, async () => {
    refused(
      await postLesson(app(), FAMILY_A, lessonBody({ scheduled_at: rs.PAST_TIME, trainer_staff_id: TRAINER_B })),
      422,
      'invalid_payload',
    );
    const familyB = await gatedFamily();
    refused(
      await postLesson(app(), FAMILY_A, lessonBody({ lead_dog_id: familyB.dogId, scheduled_at: rs.PAST_TIME })),
      404,
      'not_found',
    );
  });
});

test('L4: idempotency: the same key replays; the same key for Family B is a mismatch; a new key meets the first booking', SKIP_WHEN_NO_DB, async () => {
  const key = `sb2-l4-${randomUUID()}`;
  const portal = app();
  const first = await postLesson(portal, FAMILY_A, lessonBody(), key);
  const wire = booked(first);
  const replay = await postLesson(portal, FAMILY_A, lessonBody(), key);
  assert.equal(replay.statusCode, 201, replay.body);
  assert.deepEqual(JSON.parse(replay.body), JSON.parse(first.body));
  assert.equal((await rs.testBookings()).length, 1);

  const familyB = await gatedFamily();
  refused(await postLesson(portal, familyB.ownerId, lessonBody(), key), 422, 'idempotency_mismatch');

  const again = await postLesson(portal, FAMILY_A, lessonBody());
  refused(again, 409, 'conflict');
  assert.equal(
    rs.errorMessage(again),
    `${await dogName(DOG_A)} already has a private lesson Sat 13 Jun 10:00–11:00 with ${await staffName(TRAINER_A)}, so nothing was booked.`,
  );
  assert.deepEqual((await rs.testBookings()).map((b) => b.id), [wire.id]);
  assert.equal((await staffLessonNotices(wire.id)).length, 1);
});

describe('L5: her phone', () => {
  async function herPhone(): Promise<string> {
    const token = `ExponentPushToken[sb2-${randomUUID()}]`;
    await db.insert(deviceTokens).values({ ownerId: FAMILY_A, expoPushToken: token, platform: 'ios' });
    return token;
  }
  /** The minute tick after the fixture clock: it carries anything due now. */
  const tick = (expoPush: ReturnType<typeof makeExpoPushStub>) =>
    runSchedulerTickOnce({
      expoPush,
      stripe: makeStripeStub(),
      now: new Date(FIXTURE_TODAY.getTime() + 60_000),
    });

  test('a lesson not cancelled is pushed once, at the next tick', SKIP_WHEN_NO_DB, async () => {
    const token = await herPhone();
    const wire = booked(await postLesson(app(), FAMILY_A, lessonBody()));
    const expoPush = makeExpoPushStub();
    await tick(expoPush);
    const pushes = expoPush.calls.flatMap((c) => c.messages).filter((m) => m.to === token);
    assert.equal(pushes.length, 1);
    assert.equal(pushes[0]?.title, "You're booked!");
    assert.equal((await staffLessonNotices(wire.id))[0]?.status, 'sent');
  });

  test('a cancel before the tick takes her notice back: no push', SKIP_WHEN_NO_DB, async () => {
    const token = await herPhone();
    const { app: portal } = staffServiceApp();
    const wire = booked(await postLesson(portal, FAMILY_A, lessonBody()));
    const cancel = await portal.inject({
      method: 'POST',
      url: `/staff/bookings/${wire.id}/cancel`,
      headers: { 'idempotency-key': `sb2-l5-${randomUUID()}` },
      payload: {},
    });
    assert.equal(cancel.statusCode, 200, cancel.body);
    const expoPush = makeExpoPushStub();
    await tick(expoPush);
    assert.deepEqual(
      expoPush.calls.flatMap((c) => c.messages).filter((m) => m.to === token && m.title === "You're booked!"),
      [],
    );
    assert.equal((await staffLessonNotices(wire.id))[0]?.status, 'cancelled');
  });
});

describe('L6, N2: one core for her yes and the staff book', () => {
  /** The columns two roads to one lesson must agree on. */
  const NOT_CORE = new Set([
    'id',
    'createdAt',
    'updatedAt',
    'bookedByStaffId',
    // M5.53 (her #132): whose act the row is, asserted by name below.
    'madeByStaffId',
    'notes',
    'lessonSetting',
    'lessonAddressLine1',
    'lessonAddressLine2',
    'lessonAddressCity',
    'lessonAddressState',
    'lessonAddressZip',
  ]);
  function core(row: Awaited<ReturnType<typeof bookingRow>>) {
    return Object.fromEntries(
      Object.entries(row as Record<string, unknown>).filter(([key]) => !NOT_CORE.has(key)),
    );
  }
  async function remindersOf(id: string) {
    return db
      .select({ type: scheduledNotifications.type, scheduledFor: scheduledNotifications.scheduledFor })
      .from(scheduledNotifications)
      .where(and(eq(scheduledNotifications.bookingId, id), eq(scheduledNotifications.type, 'booking-reminder')))
      .orderBy(scheduledNotifications.scheduledFor);
  }

  test('L6: twin seeds, her yes and the staff book, write equal booking columns but the booker, the notes and the place', SKIP_WHEN_NO_DB, async () => {
    const request = await rs.plantRequest({ category: 'private-lesson', preferredDates: [rs.LESSON_TIMES[2]] });
    const { countered_at } = rs.answered(
      await rs.counterLesson(request, { scheduled_at: SAT_10, location: 'fayetteville', notes: 'From her yes.' }),
    );
    const yes = await rs.confirm(request, { payload: { countered_at } });
    assert.equal(yes.statusCode, 200, yes.body);
    const hers = await bookingRow((JSON.parse(yes.body) as { booking: { id: string } }).booking.id);
    const herReminders = await remindersOf(hers.id);
    await rs.clearRequestServiceRows();

    const wire = booked(await postLesson(app(), FAMILY_A, lessonBody()));
    const staffs = await bookingRow(wire.id);
    assert.deepEqual(core(staffs), core(hers));
    assert.equal(hers.bookedByStaffId, null);
    assert.equal(staffs.bookedByStaffId, FIXTURE_IDS.staffAmberId);
    assert.equal(hers.madeByStaffId, null);
    assert.equal(staffs.madeByStaffId, FIXTURE_IDS.staffAmberId);
    assert.deepEqual(await remindersOf(wire.id), herReminders);
    // Item 103 Slice 2 (5.7): the 24 h row and the second one, on both roads.
    assert.equal(herReminders.length, 2, 'both roads queue the two reminders');
  });

  test('N2: the core inserts through the gate mapping: a trigger’s check_violation is her 422, never a 500, on both roads', SKIP_WHEN_NO_DB, async () => {
    await db.execute(sql.raw(`CREATE FUNCTION sb2_refuse_booking() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.notes = '${N2_MARKER}' THEN
          RAISE EXCEPTION 'payment guarantee: sb2 pin' USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
      END $$`));
    await db.execute(sql`CREATE TRIGGER sb2_refuse_booking BEFORE INSERT ON bookings
                           FOR EACH ROW EXECUTE FUNCTION sb2_refuse_booking()`);
    const staffBook = await postLesson(app(), FAMILY_A, lessonBody({ notes: N2_MARKER }));
    refused(staffBook, 422, 'payment_required');
    assert.equal(rs.errorMessage(staffBook), 'A payment method on file is required before booking.');

    const request = await rs.plantRequest({ category: 'private-lesson', preferredDates: [rs.LESSON_TIMES[2]] });
    const { countered_at } = rs.answered(
      await rs.counterLesson(request, { scheduled_at: SAT_10, notes: N2_MARKER }),
    );
    const yes = await rs.confirm(request, { payload: { countered_at } });
    refused(yes, 422, 'payment_required');
    assert.equal(rs.errorMessage(yes), 'A payment method on file is required before booking.');
    assert.deepEqual(await rs.testBookings(), []);
  });
});

test('L8: any staff role books: a trainer 201; a family principal 403', SKIP_WHEN_NO_DB, async () => {
  const wire = booked(await postLesson(app(FIXTURE_STAFF_PRINCIPAL), FAMILY_A, lessonBody()));
  assert.equal((await bookingRow(wire.id)).bookedByStaffId, FIXTURE_IDS.staffDonavanId);
  refused(
    await postLesson(app(FIXTURE_OWNER_PRINCIPAL), FAMILY_A, lessonBody({ scheduled_at: SAT_1030 })),
    403,
    'forbidden',
  );
});

describe('L10: one dog, one lesson hour, with any trainer', () => {
  test('a dog on a lesson as lead or as an additional dog is refused another over it', SKIP_WHEN_NO_DB, async () => {
    const portal = app();
    booked(await postLesson(portal, FAMILY_A, lessonBody({ additional_dog_ids: [DOG_B] })));
    const trainerA = await staffName(TRAINER_A);
    const lead = await postLesson(portal, FAMILY_A, lessonBody({ scheduled_at: SAT_1030, trainer_staff_id: TRAINER_C }));
    refused(lead, 409, 'conflict');
    assert.equal(
      rs.errorMessage(lead),
      `${await dogName(DOG_A)} already has a private lesson Sat 13 Jun 10:00–11:00 with ${trainerA}, so nothing was booked.`,
    );
    const additional = await postLesson(
      portal,
      FAMILY_A,
      lessonBody({ lead_dog_id: DOG_B, scheduled_at: SAT_1030, trainer_staff_id: TRAINER_C }),
    );
    refused(additional, 409, 'conflict');
    assert.equal(
      rs.errorMessage(additional),
      `${await dogName(DOG_B)} already has a private lesson Sat 13 Jun 10:00–11:00 with ${trainerA}, so nothing was booked.`,
    );
    assert.equal((await rs.testBookings()).length, 1);
  });

  test('the new lesson`s additional dog is checked too: Dog B on Trainer C`s 10:00 refuses Dog A with Dog B at 10:30', SKIP_WHEN_NO_DB, async () => {
    // Added by the orchestrator (Endpoints branch 1.12): the arm above pins a booked lesson's additional dog against a new lead;
    // this pins a NEW lesson's additional dog against a booked lesson (red when T-4 checks the lead only).
    await plantLesson({ dogIds: [DOG_B], trainerStaffId: TRAINER_C, scheduledAt: SAT_10 });
    const withB = await postLesson(app(), FAMILY_A, lessonBody({ additional_dog_ids: [DOG_B], scheduled_at: SAT_1030 }));
    refused(withB, 409, 'conflict');
    assert.equal(
      rs.errorMessage(withB),
      `${await dogName(DOG_B)} already has a private lesson Sat 13 Jun 10:00–11:00 with ${await staffName(TRAINER_C)}, so nothing was booked.`,
    );
  });

  test('a lesson ending at 10:00 does not block 10:00 (half-open)', SKIP_WHEN_NO_DB, async () => {
    await plantLesson({ dogIds: [DOG_A], trainerStaffId: TRAINER_C, scheduledAt: SAT_9 });
    booked(await postLesson(app(), FAMILY_A, lessonBody()));
  });

  test('a cancelled lesson of Dog A at 10:00 does not block 10:00', SKIP_WHEN_NO_DB, async () => {
    await plantLesson({ dogIds: [DOG_A], trainerStaffId: TRAINER_C, scheduledAt: SAT_10, cancelled: true });
    booked(await postLesson(app(), FAMILY_A, lessonBody()));
  });

  test('a Board & Train stay of Dog A over the day does not block: the read is lessons only (D17)', SKIP_WHEN_NO_DB, async () => {
    await rs.plantBooking({
      category: 'board-and-train',
      dogIds: [DOG_A],
      scheduledAt: '2026-06-08T13:00:00.000Z',
      pickupAt: '2026-06-14T20:00:00.000Z',
    });
    booked(await postLesson(app(), FAMILY_A, lessonBody({ trainer_staff_id: TRAINER_C })));
  });
});

test('L12: a dog removed while the book waits on its lock: 404, nothing written', SKIP_WHEN_NO_DB, async () => {
  const removal = await removeDogUnderItsLock(DOG_A);
  let answer: Promise<{ statusCode: number; body: string }> | undefined;
  try {
    answer = postLesson(app(), FAMILY_A, lessonBody());
    await waitForBlockedBackends(1);
    await removal.commit();
    const res = await answer;
    refused(res, 404, 'not_found');
    assert.deepEqual(await rs.testBookings(), []);
    assert.deepEqual(await anyStaffLessonNotice(), []);
  } finally {
    await removal.commit();
    if (answer !== undefined) await answer.catch(() => undefined);
    await restoreDog(DOG_A);
  }
});

test('L13: the offerings switch off for lessons does not stop a staff book (D8)', SKIP_WHEN_NO_DB, async () => {
  await setRequestServicesOffered(false, { services: ['private-lesson'] });
  try {
    booked(await postLesson(app(), FAMILY_A, lessonBody()));
  } finally {
    await setRequestServicesOffered(true);
  }
});
