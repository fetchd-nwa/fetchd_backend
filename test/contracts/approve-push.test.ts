import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, test } from 'node:test';
import { and, asc, desc, eq, inArray, like } from 'drizzle-orm';
import { db } from '../_poolBoundDb.js';
import { deepLinkToPath } from '../../src/contracts/wire.js';
import {
  deviceTokens,
  notificationDogs,
  notifications,
  owners,
  scheduledNotifications,
} from '../../src/db/schema/schema.js';
import { enqueueApprovalNotice } from '../../src/lib/enqueueApprovalNotice.js';
import type { ExpoPushMessage } from '../../src/lib/expoPush.js';
import { runSchedulerTickOnce } from '../../src/workers/scheduler.js';
import { makeExpoPushStub, type ExpoPushStub } from './_expoPushStub.js';
import { FIXTURE_IDS, FIXTURE_TODAY } from './_fixture.js';
import { SKIP_WHEN_NO_DB, registerFixtureHooks, registerRequestServicesOn } from './_harness.js';
import * as rs from './_requestServices.js';
import { makeStripeStub } from './_stripeStub.js';

/**
 * Her #50 (PLAYGROUND-BUGS row 50; DECISIONS 834 (2), default 713): "once staff approves
 * requests, does mobile get a notification?" When staff approve her Board & Train, private
 * lesson or boarding request, her phone gets a push, under her push settings, and her feed
 * keeps exactly one notice. Every approve road in `routes/staffRequests.ts` goes through the
 * route, then through the minute tick the receipt's own test uses
 * (`order-engine-settle.test.ts`, "the receipt push is queued for the next tick"): the Expo stub
 * records what her phone would have been sent.
 */

registerFixtureHooks();
registerRequestServicesOn();

/** The minute after the fixture clock: the tick that carries anything due now. */
const TICK_AT = new Date(FIXTURE_TODAY.getTime() + 60_000);

/** The fixture owner's push settings as `_fixture.ts` seeds them (scheduler-worker.test.ts). */
const OWNER_PUSH_DEFAULTS = {
  pushNotificationsEnabled: true,
  pushNotificationCategories: { booking: true, message: true },
} as const;

const TOKEN_PREFIX = 'ExponentPushToken[b50-';

afterEach(async () => {
  await db.update(owners).set(OWNER_PUSH_DEFAULTS).where(eq(owners.id, FIXTURE_IDS.ownerId));
  await db.delete(deviceTokens).where(like(deviceTokens.expoPushToken, `${TOKEN_PREFIX}%`));
  await rs.clearRequestServiceRows();
});

/** Her phone: one live device token on the fixture owner. */
async function herPhone(): Promise<string> {
  const token = `${TOKEN_PREFIX}${randomUUID()}]`;
  await db.insert(deviceTokens).values({
    ownerId: FIXTURE_IDS.ownerId,
    expoPushToken: token,
    platform: 'ios',
  });
  return token;
}

async function tick(expoPush: ExpoPushStub): Promise<void> {
  await runSchedulerTickOnce({ expoPush, stripe: makeStripeStub(), now: TICK_AT });
}

function pushesTo(expoPush: ExpoPushStub, token: string): ExpoPushMessage[] {
  return expoPush.calls.flatMap((call) => call.messages).filter((m) => m.to === token);
}

/** Her feed rows that point at `deepLinkId` (the request, or the booking it became). */
async function feedFor(deepLinkId: string) {
  return db
    .select({
      id: notifications.id,
      type: notifications.type,
      title: notifications.title,
      body: notifications.body,
    })
    .from(notifications)
    .where(
      and(eq(notifications.ownerId, FIXTURE_IDS.ownerId), eq(notifications.deepLinkId, deepLinkId)),
    );
}

type Road = 'board-and-train' | 'private-lesson' | 'boarding';

/** Each approve road, with its notice in her #103's words (R4.3 rows 1 to 3). */
const ROADS: Record<
  Road,
  {
    plant: () => Promise<string>;
    approve: (id: string, key?: string) => ReturnType<typeof rs.approve>;
    type: 'request-approved' | 'booking-confirmed';
    title: string;
    body: string;
  }
> = {
  'board-and-train': {
    plant: () => rs.plantRequest({ category: 'board-and-train' }),
    approve: (id, key) => rs.approveBoardTrain(id, {}, key === undefined ? {} : { key }),
    type: 'request-approved',
    title: 'Board & Train approved',
    body: 'Rachel can take Waffles Mon Jun 1 – Sun Jun 14. Would you like to book?',
  },
  'private-lesson': {
    plant: () => rs.plantRequest({ category: 'private-lesson' }),
    approve: (id, key) => rs.approveLesson(id, {}, key === undefined ? {} : { key }),
    type: 'booking-confirmed',
    title: "You're booked!",
    body: 'Sat Jun 6, 10:00 AM with Rachel · $150, paid after.',
  },
  boarding: {
    plant: () => rs.plantRequest({ category: 'boarding', preferredDates: [rs.BT_STARTS[0]] }),
    approve: (id, key) =>
      rs.approve(
        id,
        { scheduled_at: rs.BT_STARTS[0], pickup_at: rs.BT_PICKUP, location: 'fayetteville' },
        key === undefined ? {} : { key },
      ),
    type: 'booking-confirmed',
    title: "You're booked!",
    body: 'Your boarding stay starting Jun 1 is confirmed.',
  },
};

/** What her notice points at: the request (Board & Train) or the booking it became. */
function noticeTarget(road: Road, id: string, wire: { converted_booking_id?: string }): string {
  if (road === 'board-and-train') return id;
  assert.ok(wire.converted_booking_id, 'the approve booked it');
  return wire.converted_booking_id;
}

describe('#50: an approval buzzes her phone, once, and leaves one notice in her feed', () => {
  for (const road of Object.keys(ROADS) as Road[]) {
    const r = ROADS[road];

    test(`${road}: approved → the next tick pushes "${r.title}" to her phone once; one feed row`, SKIP_WHEN_NO_DB, async () => {
      const token = await herPhone();
      const id = await r.plant();
      const res = await r.approve(id);
      assert.equal(res.statusCode, 200, res.body);
      const target = noticeTarget(road, id, res.json());

      const expoPush = makeExpoPushStub();
      await tick(expoPush);

      const pushes = pushesTo(expoPush, token);
      assert.equal(pushes.length, 1, 'exactly one push to her phone');
      assert.equal(pushes[0]?.title, r.title);
      assert.equal(pushes[0]?.body, r.body);
      assert.equal(pushes[0]?.data?.type, r.type);

      const feed = await feedFor(target);
      assert.equal(feed.length, 1, 'exactly one notice in her feed, not two');
      assert.deepEqual(
        { type: feed[0]?.type, title: feed[0]?.title, body: feed[0]?.body },
        { type: r.type, title: r.title, body: r.body },
      );
      assert.equal(pushes[0]?.data?.notification_id, feed[0]?.id, 'the push announces that row');
    });

    test(`${road}: a retried approve (same key) and a double tap (new key) buzz once`, SKIP_WHEN_NO_DB, async () => {
      const token = await herPhone();
      const id = await r.plant();
      const key = `b50-double-${randomUUID()}`;
      const first = await r.approve(id, key);
      assert.equal(first.statusCode, 200, first.body);
      const retried = await r.approve(id, key);
      assert.equal(retried.statusCode, 200, retried.body);
      const tapped = await r.approve(id, `b50-tap-${randomUUID()}`);
      assert.equal(tapped.statusCode, 409, tapped.body);
      const target = noticeTarget(road, id, first.json());

      const expoPush = makeExpoPushStub();
      await tick(expoPush);
      await tick(expoPush);

      assert.equal(pushesTo(expoPush, token).length, 1, 'one push across both ticks');
      assert.equal((await feedFor(target)).length, 1, 'one notice in her feed');
    });
  }
});

describe('#50, #103: one notice per answer, held at the queue itself', () => {
  // One answer runs its enqueue once (the row lock, the state guard, the Idempotency-Key replay:
  // the double-tap tests above). Two answers before one tick are two calls: the first is cancelled.
  test('two answers before the tick → the first is cancelled, the second is told: one push, one feed row', SKIP_WHEN_NO_DB, async () => {
    const token = await herPhone();
    const id = await ROADS['board-and-train'].plant();
    const notice = {
      requestId: id,
      ownerId: FIXTURE_IDS.ownerId,
      type: 'request-approved',
      title: ROADS['board-and-train'].title,
      body: ROADS['board-and-train'].body,
      deepLinkPath: deepLinkToPath({ kind: 'request', id, params: { category: 'board-and-train' } }),
      deepLinkKind: 'request',
      deepLinkId: id,
      dogId: FIXTURE_IDS.dog1Id,
      now: FIXTURE_TODAY,
    } as const;
    await db.transaction((tx) => enqueueApprovalNotice(tx, notice));
    await db.transaction((tx) => enqueueApprovalNotice(tx, notice));

    const queued = await db
      .select({
        dedupeKey: scheduledNotifications.dedupeKey,
        status: scheduledNotifications.status,
      })
      .from(scheduledNotifications)
      .where(eq(scheduledNotifications.deepLinkId, id))
      .orderBy(asc(scheduledNotifications.dedupeKey));
    assert.deepEqual(
      queued,
      [
        { dedupeKey: `staff-approve:${id}:1`, status: 'cancelled' },
        { dedupeKey: `staff-approve:${id}:2`, status: 'pending' },
      ],
      'one queue row per answer',
    );

    const expoPush = makeExpoPushStub();
    await tick(expoPush);
    assert.equal(pushesTo(expoPush, token).length, 1, 'one push');
    assert.equal((await feedFor(id)).length, 1, 'one feed row');
  });
});

describe('#50 control: her push settings rule (stays green before and after)', () => {
  test('board-and-train: her "urgent updates" off → no push; the notice is still in her feed', SKIP_WHEN_NO_DB, async () => {
    await db
      .update(owners)
      .set({ pushNotificationCategories: { 'urgent-updates': false } })
      .where(eq(owners.id, FIXTURE_IDS.ownerId));
    const token = await herPhone();
    const id = await ROADS['board-and-train'].plant();
    const res = await ROADS['board-and-train'].approve(id);
    assert.equal(res.statusCode, 200, res.body);

    const expoPush = makeExpoPushStub();
    await tick(expoPush);

    assert.equal(pushesTo(expoPush, token).length, 0, 'no push with urgent updates off');
    assert.equal((await feedFor(id)).length, 1, 'her feed still has the notice');
  });

  for (const road of ['private-lesson', 'boarding'] as const) {
    // The switch her app shows for this notice (plan unit P31's G4, told to her as T7,
    // DECISIONS 731): it mutes `booking-confirmed` from the day the notice pushes.
    test(`${road}: her "booking confirmations" off → no push; the notice is still in her feed`, SKIP_WHEN_NO_DB, async () => {
      await db
        .update(owners)
        .set({ pushNotificationCategories: { 'booking-confirmations': false } })
        .where(eq(owners.id, FIXTURE_IDS.ownerId));
      const token = await herPhone();
      const id = await ROADS[road].plant();
      const res = await ROADS[road].approve(id);
      assert.equal(res.statusCode, 200, res.body);
      const target = noticeTarget(road, id, res.json());

      const expoPush = makeExpoPushStub();
      await tick(expoPush);

      assert.equal(pushesTo(expoPush, token).length, 0, 'no push with booking confirmations off');
      assert.equal((await feedFor(target)).length, 1, 'her feed still has the notice');
    });

    test(`${road}: her push switch off → no push; the notice is still in her feed`, SKIP_WHEN_NO_DB, async () => {
      await db
        .update(owners)
        .set({ pushNotificationsEnabled: false })
        .where(eq(owners.id, FIXTURE_IDS.ownerId));
      const token = await herPhone();
      const id = await ROADS[road].plant();
      const res = await ROADS[road].approve(id);
      assert.equal(res.statusCode, 200, res.body);
      const target = noticeTarget(road, id, res.json());

      const expoPush = makeExpoPushStub();
      await tick(expoPush);

      assert.equal(pushesTo(expoPush, token).length, 0, 'no push with her push switch off');
      assert.equal((await feedFor(target)).length, 1, 'her feed still has the notice');
    });
  }
});

// ---- fix round 1 (Session 12.24): both seats' probes, adapted, never weakened ----------------

/** Waffles is `dog1Id`, Lola `dog2Id` (`_fixture.ts`). */
const WAFFLES = FIXTURE_IDS.dog1Id;
const LOLA = FIXTURE_IDS.dog2Id;

/** Her feed rows for `deepLinkId`, newest first, each with the dogs it names. */
async function feedNewestFirst(deepLinkId: string) {
  const rows = await db
    .select({ id: notifications.id, type: notifications.type })
    .from(notifications)
    .where(
      and(eq(notifications.ownerId, FIXTURE_IDS.ownerId), eq(notifications.deepLinkId, deepLinkId)),
    )
    .orderBy(desc(notifications.receivedAt));
  if (rows.length === 0) return [];
  const dogs = await db
    .select({ notificationId: notificationDogs.notificationId, dogId: notificationDogs.dogId })
    .from(notificationDogs)
    .where(inArray(notificationDogs.notificationId, rows.map((r) => r.id)));
  return rows.map((r) => ({
    ...r,
    dogIds: dogs
      .filter((d) => d.notificationId === r.id)
      .map((d) => d.dogId)
      .sort(),
  }));
}

/** The approval's queue row, the request's first answer: kept as history when it is cancelled. */
async function approvalQueueRow(requestId: string) {
  const rows = await db
    .select({ status: scheduledNotifications.status })
    .from(scheduledNotifications)
    .where(eq(scheduledNotifications.dedupeKey, `staff-approve:${requestId}:1`));
  assert.equal(rows.length, 1, 'one queue row for the approval');
  return rows[0];
}

/** The approve answered 200 and booked it: the booking it made. */
function bookedId(res: { statusCode: number; body: string; json: () => unknown }): string {
  assert.equal(res.statusCode, 200, res.body);
  const id = (res.json() as { converted_booking_id?: string }).converted_booking_id;
  assert.ok(id, 'the approve booked it');
  return id;
}

describe('#50 fix 1 (F1 / M2): an approval undone before the tick does not buzz her phone', () => {
  // Fable F1a + Opus M2 (1): Amber approves Waffles' Board & Train at 10:15:05 and takes it back
  // at 10:15:40; the 10:16 tick must not buzz "Board & Train approved …". From #103 a take-back is
  // an answer of its own, so she is told that one (R4.3 row 8).
  test('Board & Train approved, then staff take it back, then the tick: the approval is cancelled, and one push says the dates are not open', SKIP_WHEN_NO_DB, async () => {
    const token = await herPhone();
    const id = await ROADS['board-and-train'].plant();
    assert.equal((await rs.approveBoardTrain(id)).statusCode, 200);
    const back = await rs.deny(id);
    assert.equal(back.statusCode, 200, back.body);
    assert.equal((await rs.requestRow(id))?.status, 'cancelled');

    const expoPush = makeExpoPushStub();
    await tick(expoPush);

    assert.deepEqual(
      pushesTo(expoPush, token).map((m) => [m.title, m.body]),
      [["Those dates aren't open anymore", 'Waffles, Mon Jun 1 – Sun Jun 14']],
      'the take-back, and no "Board & Train approved" for a request staff took back',
    );
    assert.equal((await approvalQueueRow(id))?.status, 'cancelled');
  });

  // Fable F1b + Opus M2 (2): she withdraws the approved Board & Train before the tick.
  test('Board & Train approved, then she withdraws it, then the tick: no push; the queued notice is cancelled', SKIP_WHEN_NO_DB, async () => {
    const token = await herPhone();
    const id = await ROADS['board-and-train'].plant();
    assert.equal((await rs.approveBoardTrain(id)).statusCode, 200);
    const gone = await rs.withdraw(id);
    assert.equal(gone.statusCode, 200, gone.body);

    const expoPush = makeExpoPushStub();
    await tick(expoPush);

    assert.deepEqual(pushesTo(expoPush, token).map((m) => m.title), []);
    assert.equal((await approvalQueueRow(id))?.status, 'cancelled');
  });

  // Fable F1c: Amber approves Lola's boarding stay at 10:15:05; staff cancel the booking at
  // 10:15:40. Her only buzz must not say "confirmed", and "cancelled" tops her feed for it.
  test('boarding approved, then staff cancel the booking, then the tick: no push, and her newest row for it is the cancel', SKIP_WHEN_NO_DB, async () => {
    const token = await herPhone();
    const id = await ROADS.boarding.plant();
    const bookingId = bookedId(await ROADS.boarding.approve(id));
    const cancelled = await rs.post(rs.staffApp(), `/staff/bookings/${bookingId}/cancel`, {});
    assert.equal(cancelled.statusCode, 200, cancelled.body);

    const expoPush = makeExpoPushStub();
    await tick(expoPush);

    const feed = await feedNewestFirst(bookingId);
    assert.deepEqual(
      { pushes: pushesTo(expoPush, token).map((m) => m.title), newestFeedRow: feed[0]?.type },
      { pushes: [], newestFeedRow: 'booking-cancelled' },
      'no "Booking confirmed!" buzz, and it never sits above the cancel in her feed',
    );
    assert.equal((await approvalQueueRow(id))?.status, 'cancelled');
  });

  // Opus M2 (3): the same for a private lesson.
  test('private lesson approved, then staff cancel the booking, then the tick: no push, and her feed does not end on "Booking confirmed!"', SKIP_WHEN_NO_DB, async () => {
    const token = await herPhone();
    const id = await ROADS['private-lesson'].plant();
    const bookingId = bookedId(await ROADS['private-lesson'].approve(id));
    const cancelled = await rs.post(rs.staffApp(), `/staff/bookings/${bookingId}/cancel`, {});
    assert.equal(cancelled.statusCode, 200, cancelled.body);

    const expoPush = makeExpoPushStub();
    await tick(expoPush);

    assert.deepEqual(pushesTo(expoPush, token).map((m) => m.title), []);
    const feed = await feedNewestFirst(bookingId);
    assert.notEqual(feed[0]?.type, 'booking-confirmed', 'her newest row for it is not "Booking confirmed!"');
    assert.equal((await approvalQueueRow(id))?.status, 'cancelled');
  });
});

describe('#50 fix 1 (DECISIONS 1105 (1)): her yes before the tick', () => {
  // Amber approves Waffles' Board & Train at 10:15:05; Allison sees it in the app and says yes
  // at 10:15:30. The 10:16 tick must not buzz "Board & Train approved … Tap to confirm." for a
  // stay she has already confirmed.
  test('Board & Train approved, she says yes, then the tick: no push; the queued notice is cancelled', SKIP_WHEN_NO_DB, async () => {
    const token = await herPhone();
    const id = await ROADS['board-and-train'].plant();
    assert.equal((await rs.approveBoardTrain(id)).statusCode, 200);
    const yes = await rs.confirm(id);
    assert.equal(yes.statusCode, 200, yes.body);
    assert.equal((await rs.requestRow(id))?.status, 'converted');

    const expoPush = makeExpoPushStub();
    await tick(expoPush);

    assert.deepEqual(
      pushesTo(expoPush, token).map((m) => m.title),
      [],
      'no "Tap to confirm" for a stay she has already confirmed',
    );
    assert.equal((await approvalQueueRow(id))?.status, 'cancelled');
  });
});

describe('#50 fix 1 (F2 / M1): the approval names every dog, as it did before #50', () => {
  // Fable F2 + Opus M1: Amber approves a stay or a lesson for Lola AND Waffles at 10:15; the
  // 10:16 "Booking confirmed!" row must show both (her app draws the avatars from `dog_ids`).
  test('boarding for Waffles and Lola: one feed row naming both dogs', SKIP_WHEN_NO_DB, async () => {
    await herPhone();
    const id = await rs.plantRequest({
      category: 'boarding',
      dogIds: [WAFFLES, LOLA],
      preferredDates: [rs.BT_STARTS[0]],
    });
    const bookingId = bookedId(await ROADS.boarding.approve(id));
    await tick(makeExpoPushStub());
    const feed = await feedNewestFirst(bookingId);
    assert.equal(feed.length, 1, 'one feed row');
    assert.deepEqual(feed[0]?.dogIds, [WAFFLES, LOLA].sort(), 'the row names Waffles and Lola');
  });

  test('private lesson for Waffles and Lola: one feed row naming both dogs', SKIP_WHEN_NO_DB, async () => {
    await herPhone();
    const id = await rs.plantRequest({ category: 'private-lesson', dogIds: [WAFFLES, LOLA] });
    const bookingId = bookedId(await ROADS['private-lesson'].approve(id));
    await tick(makeExpoPushStub());
    const feed = await feedNewestFirst(bookingId);
    assert.equal(feed.length, 1, 'one feed row');
    assert.deepEqual(feed[0]?.dogIds, [WAFFLES, LOLA].sort(), 'the row names Waffles and Lola');
  });

  // The fix brief's second road: a Board & Train has no booking until her yes, so its notice
  // reads the request's dogs.
  test('Board & Train for Waffles and Lola: one feed row naming both dogs', SKIP_WHEN_NO_DB, async () => {
    await herPhone();
    const id = await rs.plantRequest({ category: 'board-and-train', dogIds: [WAFFLES, LOLA] });
    assert.equal((await rs.approveBoardTrain(id)).statusCode, 200);
    await tick(makeExpoPushStub());
    const feed = await feedNewestFirst(id);
    assert.equal(feed.length, 1, 'one feed row');
    assert.deepEqual(feed[0]?.dogIds, [WAFFLES, LOLA].sort(), 'the row names Waffles and Lola');
  });
});
