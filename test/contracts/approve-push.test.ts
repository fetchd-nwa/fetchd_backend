import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, test } from 'node:test';
import { and, eq, like } from 'drizzle-orm';
import { db } from '../_poolBoundDb.js';
import { deepLinkToPath } from '../../src/contracts/wire.js';
import {
  deviceTokens,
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

/** Each approve road, with the notice it has always written (titles and bodies unchanged). */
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
    body: 'Rachel can take Waffles Mon 1 Jun – Sun 14 Jun. Tap to confirm.',
  },
  'private-lesson': {
    plant: () => rs.plantRequest({ category: 'private-lesson' }),
    approve: (id, key) => rs.approveLesson(id, {}, key === undefined ? {} : { key }),
    type: 'booking-confirmed',
    title: 'Booking confirmed!',
    body: 'Booked: Sat 6 Jun 10:00 with Rachel, $150, paid after.',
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
    title: 'Booking confirmed!',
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

describe('#50: one notice per request, held at the queue itself', () => {
  // The route never runs its enqueue twice for one request (the row lock, the `submitted`
  // guard, the Idempotency-Key replay: the double-tap tests above), so only a direct call can
  // pin the queue's own key. Written with the change, not before it: the helper is new.
  test('the approval notice queued twice for one request → one queue row, one push, one feed row', SKIP_WHEN_NO_DB, async () => {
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
      .select({ dedupeKey: scheduledNotifications.dedupeKey })
      .from(scheduledNotifications)
      .where(eq(scheduledNotifications.deepLinkId, id));
    assert.deepEqual(queued, [{ dedupeKey: `staff-approve:${id}` }], 'one queue row per request');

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
