import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, test } from 'node:test';
import { eq, inArray, like } from 'drizzle-orm';
import { db } from '../../src/db/client.js';
import {
  deviceTokens,
  notificationDogs,
  owners,
  pendingRequestDogs,
  pendingRequestPreferredDates,
  pendingRequests,
  scheduledNotifications,
} from '../../src/db/schema/schema.js';
import type { ExpoPushMessage } from '../../src/lib/expoPush.js';
import { runSchedulerTickOnce } from '../../src/workers/scheduler.js';
import { makeExpoPushStub } from './_expoPushStub.js';
import { FIXTURE_IDS, FIXTURE_TODAY } from './_fixture.js';
import { SKIP_WHEN_NO_DB, registerFixtureHooks, registerRequestServicesOn } from './_harness.js';
import * as rs from './_requestServices.js';
import { makeStripeStub } from './_stripeStub.js';

/**
 * Her #103, Slice 1: every answer the school gives reaches her, in these words
 * (designs/approval-system-103.md R3.1, and R4.3 rows 1–9 with r6 M1's two place rows). Each
 * answer goes through its real route, then through the minute tick, and is pinned twice: the row
 * in her feed and the push to her phone. Every road here moves $0 (`rs.movesNothing`).
 *
 * The fixture's times read in America/Chicago: Sat 6 Jun 10:00 is one of her lesson times, Fri 5
 * Jun 16:00 is not; Mon 1 Jun is one of her Board & Train starts, Wed 3 Jun is not.
 */

registerFixtureHooks();
registerRequestServicesOn();

const OWNER_PUSH_DEFAULTS = {
  pushNotificationsEnabled: true,
  pushNotificationCategories: { booking: true, message: true },
} as const;
const TOKEN_PREFIX = 'ExponentPushToken[a103-';

afterEach(async () => {
  await db.update(owners).set(OWNER_PUSH_DEFAULTS).where(eq(owners.id, FIXTURE_IDS.ownerId));
  await db.delete(deviceTokens).where(like(deviceTokens.expoPushToken, `${TOKEN_PREFIX}%`));
  await rs.clearRequestServiceRows();
});

/** Her phone: one live device token on the fixture owner. */
async function herPhone(): Promise<string> {
  const token = `${TOKEN_PREFIX}${randomUUID()}]`;
  await db
    .insert(deviceTokens)
    .values({ ownerId: FIXTURE_IDS.ownerId, expoPushToken: token, platform: 'ios' });
  return token;
}

/** One minute tick; what it pushed to her phone. */
async function tick(token: string): Promise<ExpoPushMessage[]> {
  const expoPush = makeExpoPushStub();
  await runSchedulerTickOnce({
    expoPush,
    stripe: makeStripeStub(),
    now: new Date(FIXTURE_TODAY.getTime() + 60_000),
  });
  return expoPush.calls.flatMap((c) => c.messages).filter((m) => m.to === token);
}

interface Told {
  type: string;
  title: string;
  body: string;
  path: string | null;
}

/** The tick told her exactly one answer, the request's latest: in her feed and on her phone. */
async function assertTold(requestId: string, token: string, expected: Told): Promise<void> {
  const pushes = await tick(token);
  const told = (await rs.answersTold(requestId)).filter((r) => r.status === 'sent');
  const last = told.at(-1);
  assert.ok(last !== undefined, 'nothing was told');
  assert.deepEqual(
    { type: last.type, title: last.title, body: last.body, path: last.deepLinkPath },
    expected,
    'her feed',
  );
  assert.equal(pushes.length, 1, `one push: ${JSON.stringify(pushes.map((p) => p.title))}`);
  assert.deepEqual(
    { type: pushes[0]?.data?.type, title: pushes[0]?.title, body: pushes[0]?.body },
    { type: expected.type, title: expected.title, body: expected.body },
    'her phone',
  );
  assert.equal(pushes[0]?.data?.deep_link_path ?? null, expected.path, 'where a tap goes');
}

const PRIVATE = (id: string): string => `/request-detail/private?id=${id}`;
const BOARD_TRAIN = (id: string): string => `/request-detail/boardtrain?id=${id}`;
const REASON = "Sorry, I'm out that week.";

describe('the words of every answer (R4.3, rows 1 to 9)', () => {
  test('row 1: staff accept one of her lesson times', SKIP_WHEN_NO_DB, async () => {
    const token = await herPhone();
    const id = await rs.plantRequest({ category: 'private-lesson' });
    const wire = rs.answered(await rs.movesNothing(() => rs.approveLesson(id)));
    await assertTold(id, token, {
      type: 'booking-confirmed',
      title: "You're booked!",
      body: 'Sat Jun 6, 10:00 AM with Rachel · $150, paid after.',
      path: `/bookings/${wire.converted_booking_id}`,
    });
  });

  test('row 2: staff accept a boarding stay', SKIP_WHEN_NO_DB, async () => {
    const token = await herPhone();
    const id = await rs.plantRequest({ category: 'boarding', preferredDates: [rs.BT_STARTS[0]] });
    const wire = rs.answered(
      await rs.movesNothing(() =>
        rs.approve(id, {
          scheduled_at: rs.BT_STARTS[0],
          pickup_at: rs.BT_PICKUP,
          location: 'fayetteville',
        }),
      ),
    );
    await assertTold(id, token, {
      type: 'booking-confirmed',
      title: "You're booked!",
      body: 'Your boarding stay starting Jun 1 is confirmed.',
      path: `/bookings/${wire.converted_booking_id}`,
    });
  });

  test('row 3: staff approve a Board & Train on one of her starts', SKIP_WHEN_NO_DB, async () => {
    const token = await herPhone();
    const id = await rs.plantRequest({
      category: 'board-and-train',
      dogIds: [FIXTURE_IDS.dog1Id, FIXTURE_IDS.dog2Id],
    });
    rs.answered(await rs.movesNothing(() => rs.approveBoardTrain(id)));
    await assertTold(id, token, {
      type: 'request-approved',
      title: 'Board & Train approved',
      body: 'Rachel can take Waffles and Lola Mon Jun 1 – Sun Jun 14. Would you like to book?',
      path: BOARD_TRAIN(id),
    });
  });

  test('row 4: staff suggest a lesson time', SKIP_WHEN_NO_DB, async () => {
    const token = await herPhone();
    const id = await rs.plantRequest({ category: 'private-lesson' });
    rs.answered(await rs.movesNothing(() => rs.counterLesson(id)));
    await assertTold(id, token, {
      type: 'request-approved',
      title: 'New time suggested',
      body: 'Rachel can do Fri Jun 5, 4:00 PM for Waffles. Tap to answer.',
      path: PRIVATE(id),
    });
  });

  // r6 M1, her #98: a suggestion that changes only the place never says "New time".
  test('row 4, a place at one of her own times', SKIP_WHEN_NO_DB, async () => {
    const token = await herPhone();
    const id = await rs.plantRequest({ category: 'private-lesson' });
    rs.answered(
      await rs.movesNothing(() =>
        rs.counterLesson(id, { scheduled_at: rs.LESSON_TIMES[0], lesson_address: rs.WILSON_PARK }),
      ),
    );
    await assertTold(id, token, {
      type: 'request-approved',
      title: 'New place suggested',
      body: 'Rachel can do Sat Jun 6, 10:00 AM for Waffles at 1 Wilson Park Dr. Tap to answer.',
      path: PRIVATE(id),
    });
  });

  test('row 4, a place and a new time', SKIP_WHEN_NO_DB, async () => {
    const token = await herPhone();
    const id = await rs.plantRequest({ category: 'private-lesson' });
    rs.answered(await rs.movesNothing(() => rs.counterLesson(id, { lesson_address: rs.WILSON_PARK })));
    await assertTold(id, token, {
      type: 'request-approved',
      title: 'New time and place suggested',
      body: 'Rachel can do Fri Jun 5, 4:00 PM for Waffles at 1 Wilson Park Dr. Tap to answer.',
      path: PRIVATE(id),
    });
  });

  test('row 5: staff suggest Board & Train dates', SKIP_WHEN_NO_DB, async () => {
    const token = await herPhone();
    const id = await rs.plantRequest({ category: 'board-and-train' });
    rs.answered(await rs.movesNothing(() => rs.counterBoardTrain(id)));
    await assertTold(id, token, {
      type: 'request-approved',
      title: 'New dates suggested',
      body: 'Rachel can take Waffles Wed Jun 3 – Sun Jun 14. Tap to answer.',
      path: BOARD_TRAIN(id),
    });
  });

  for (const [category, service, path] of [
    ['private-lesson', 'private lesson', PRIVATE],
    ['board-and-train', 'Board & Train', BOARD_TRAIN],
  ] as const) {
    for (const [reason, tail] of [
      ['  Fully booked then ', ': Fully booked then'],
      ['   ', ''],
      [undefined, ''],
    ] as const) {
      test(`row 6: staff decline a ${category}, reason ${JSON.stringify(reason)}`, SKIP_WHEN_NO_DB, async () => {
        const token = await herPhone();
        const id = await rs.plantRequest({ category });
        rs.answered(await rs.movesNothing(() => rs.deny(id, undefined, reason)));
        await assertTold(id, token, {
          type: 'request-declined',
          title: "We can't take this one",
          body: `Waffles's ${service}${tail}`,
          path: path(id),
        });
      });
    }
  }

  test('row 7: staff take back a suggested lesson time, with a reason and without', SKIP_WHEN_NO_DB, async () => {
    const token = await herPhone();
    for (const [reason, tail] of [
      [REASON, `: ${REASON}`],
      [undefined, ''],
    ] as const) {
      const id = await rs.plantRequest({ category: 'private-lesson' });
      rs.answered(await rs.counterLesson(id));
      rs.answered(await rs.movesNothing(() => rs.deny(id, undefined, reason)));
      await assertTold(id, token, {
        type: 'request-declined',
        title: "That time isn't open anymore",
        body: `Waffles, Fri Jun 5, 4:00 PM${tail}`,
        path: PRIVATE(id),
      });
    }
  });

  test('row 7, a suggestion that named a place', SKIP_WHEN_NO_DB, async () => {
    const token = await herPhone();
    const id = await rs.plantRequest({ category: 'private-lesson' });
    rs.answered(await rs.counterLesson(id, { lesson_address: rs.WILSON_PARK }));
    rs.answered(await rs.deny(id, undefined, REASON));
    await assertTold(id, token, {
      type: 'request-declined',
      title: "That time isn't open anymore",
      body: `Waffles, Fri Jun 5, 4:00 PM at 1 Wilson Park Dr: ${REASON}`,
      path: PRIVATE(id),
    });
  });

  // Code r1 N2 (Fable): no road leaves terms on a submitted row, so this one is planted.
  test('row 6, whatever an old row still holds: nothing waited for her, so it is a decline', SKIP_WHEN_NO_DB, async () => {
    const token = await herPhone();
    const id = await rs.plantRequest({ category: 'board-and-train' });
    await db
      .update(pendingRequests)
      .set({ approvedDropoffAt: rs.BT_STARTS[0], approvedPickupAt: rs.BT_PICKUP })
      .where(eq(pendingRequests.id, id));
    rs.answered(await rs.deny(id, undefined, REASON));
    await assertTold(id, token, {
      type: 'request-declined',
      title: "We can't take this one",
      body: `Waffles's Board & Train: ${REASON}`,
      path: BOARD_TRAIN(id),
    });
  });

  test('row 8: staff take back Board & Train dates they approved or suggested', SKIP_WHEN_NO_DB, async () => {
    const token = await herPhone();
    for (const [answer, dates] of [
      [rs.approveBoardTrain, 'Mon Jun 1 – Sun Jun 14'],
      [rs.counterBoardTrain, 'Wed Jun 3 – Sun Jun 14'],
    ] as const) {
      const id = await rs.plantRequest({ category: 'board-and-train' });
      rs.answered(await answer(id));
      rs.answered(await rs.movesNothing(() => rs.deny(id, undefined, REASON)));
      await assertTold(id, token, {
        type: 'request-declined',
        title: "Those dates aren't open anymore",
        body: `Waffles, ${dates}: ${REASON}`,
        path: BOARD_TRAIN(id),
      });
    }
  });

  // F1: `deepLinkToPath` throws for these, inside the deny's transaction. r6 L8: every service
  // the column can hold has a name, so no row is a request that cannot be declined.
  for (const [category, service] of [
    ['boarding', 'boarding stay'],
    ['day-school', 'day school'],
    ['day-care', 'day care'],
    ['group-class', 'class'],
    ['evaluation', 'evaluation'],
  ] as const) {
    test(`row 9: staff decline a ${category} request: told, with nothing to tap`, SKIP_WHEN_NO_DB, async () => {
      const token = await herPhone();
      const id = randomUUID();
      await db.insert(pendingRequests).values({
        id,
        ownerId: FIXTURE_IDS.ownerId,
        leadDogId: FIXTURE_IDS.dog1Id,
        category,
        status: 'submitted',
      });
      await db
        .insert(pendingRequestDogs)
        .values({ requestId: id, dogId: FIXTURE_IDS.dog1Id, isLead: true });
      await db
        .insert(pendingRequestPreferredDates)
        .values({ requestId: id, ordinal: 1, preferredAt: rs.BT_STARTS[0] });
      const denied = await rs.movesNothing(() => rs.deny(id, undefined, 'Fully booked then'));
      assert.equal(denied.statusCode, 200, denied.body);
      await assertTold(id, token, {
        type: 'request-declined',
        title: "We can't take this one",
        body: `Waffles's ${service}: Fully booked then`,
        path: null,
      });
      const [row] = await rs.answersTold(id);
      assert.deepEqual([row?.deepLinkKind, row?.deepLinkId], [null, null]);
    });
  }
});

describe('her switches: the feed always keeps the row', () => {
  for (const [label, categories, pushes] of [
    ['urgent updates off → no push', { 'urgent-updates': false }, 0],
    ['urgent updates on → a push', { 'booking-confirmations': false }, 1],
  ] as const) {
    test(`a decline, ${label}`, SKIP_WHEN_NO_DB, async () => {
      await db
        .update(owners)
        .set({ pushNotificationCategories: categories })
        .where(eq(owners.id, FIXTURE_IDS.ownerId));
      const token = await herPhone();
      const id = await rs.plantRequest({ category: 'private-lesson' });
      rs.answered(await rs.deny(id));
      assert.equal((await tick(token)).length, pushes);
      const told = await rs.answersTold(id);
      assert.deepEqual(told.map((r) => [r.status, r.type]), [['sent', 'request-declined']]);
    });
  }
});

describe('every answer reaches her (R3.1)', () => {
  const keysAndStatuses = async (id: string) =>
    (await rs.answersTold(id)).map((r) => [r.key?.split(':').slice(2).join(':'), r.status]);

  test('1. suggest, her edit, then accept: two rows, both sent, the second says booked', SKIP_WHEN_NO_DB, async () => {
    const token = await herPhone();
    const id = await rs.plantRequest({ category: 'private-lesson' });
    rs.answered(await rs.counterLesson(id));
    assert.equal((await tick(token)).length, 1);
    rs.answered(await rs.editRequest(id, { preferred_dates: [rs.LESSON_TIMES[2]] }));
    rs.answered(await rs.approveLesson(id, { scheduled_at: rs.LESSON_TIMES[2] }));
    assert.deepEqual((await tick(token)).map((p) => p.title), ["You're booked!"]);
    assert.deepEqual(await keysAndStatuses(id), [
      ['1', 'sent'],
      ['2', 'sent'],
    ]);
    assert.equal((await rs.answersTold(id))[1]?.type, 'booking-confirmed');
  });

  test('2. suggest, then suggest again: one push when no tick ran between, two when one did', SKIP_WHEN_NO_DB, async () => {
    const token = await herPhone();
    const id = await rs.plantRequest({ category: 'private-lesson' });
    const first = rs.answered(await rs.counterLesson(id));
    const second = rs.answered(await rs.counterLesson(id, { scheduled_at: '2026-06-05T22:00:00.000Z' }));
    // The fixture clock is frozen: the second suggestion is still strictly later.
    assert.ok(Date.parse(second.countered_at ?? '') > Date.parse(first.countered_at ?? ''));
    const pushes = await tick(token);
    assert.deepEqual(pushes.map((p) => p.body), [
      'Rachel can do Fri Jun 5, 5:00 PM for Waffles. Tap to answer.',
    ]);
    assert.deepEqual(await keysAndStatuses(id), [
      ['1', 'cancelled'],
      ['2', 'sent'],
    ]);
    rs.answered(await rs.counterLesson(id));
    assert.equal((await tick(token)).length, 1);
    assert.deepEqual((await keysAndStatuses(id)).at(-1), ['3', 'sent']);
  });

  test('3. a Board & Train for two dogs: suggest, her edit, then approve: told, naming both dogs', SKIP_WHEN_NO_DB, async () => {
    const token = await herPhone();
    const dogIds = [FIXTURE_IDS.dog1Id, FIXTURE_IDS.dog2Id];
    const id = await rs.plantRequest({ category: 'board-and-train', dogIds });
    rs.answered(await rs.counterBoardTrain(id));
    assert.equal((await tick(token)).length, 1);
    rs.answered(await rs.editRequest(id, { preferred_dates: [rs.BT_STARTS[0]] }));
    rs.answered(await rs.approveBoardTrain(id));
    assert.deepEqual((await tick(token)).map((p) => p.title), ['Board & Train approved']);
    const told = await rs.answersTold(id);
    assert.deepEqual(told.map((r) => [r.status, r.attempts]), [
      ['sent', 0],
      ['sent', 0],
    ]);
    const named = await db
      .select({ feedId: notificationDogs.notificationId, dogId: notificationDogs.dogId })
      .from(notificationDogs)
      .where(inArray(notificationDogs.notificationId, told.map((r) => r.feedId as string)));
    for (const row of told) {
      assert.deepEqual(
        named.filter((n) => n.feedId === row.feedId).map((n) => n.dogId).sort(),
        [...dogIds].sort(),
        'its feed row names Waffles and Lola',
      );
    }
  });

  test('4. suggest, then a take-back before the tick: only the take-back is told', SKIP_WHEN_NO_DB, async () => {
    const token = await herPhone();
    const id = await rs.plantRequest({ category: 'private-lesson' });
    rs.answered(await rs.counterLesson(id));
    rs.answered(await rs.deny(id, undefined, REASON));
    assert.deepEqual((await tick(token)).map((p) => p.title), ["That time isn't open anymore"]);
    assert.deepEqual(await keysAndStatuses(id), [
      ['1', 'cancelled'],
      ['2', 'sent'],
    ]);
  });

  test('5. one answer, replayed under its Idempotency-Key, is one row', SKIP_WHEN_NO_DB, async () => {
    const token = await herPhone();
    const id = await rs.plantRequest({ category: 'private-lesson' });
    const key = `a103-replay-${randomUUID()}`;
    rs.answered(await rs.approveLesson(id, {}, { key }));
    rs.answered(await rs.approveLesson(id, {}, { key }));
    assert.deepEqual(await keysAndStatuses(id), [['1', 'pending']]);
    assert.equal((await tick(token)).length, 1);
  });

  test('6. her edit of a suggestion before the tick: nothing buzzes', SKIP_WHEN_NO_DB, async () => {
    const token = await herPhone();
    const id = await rs.plantRequest({ category: 'private-lesson' });
    rs.answered(await rs.counterLesson(id));
    rs.answered(await rs.editRequest(id, { preferred_dates: [rs.LESSON_TIMES[2]] }));
    assert.deepEqual(await tick(token), []);
    assert.deepEqual(await keysAndStatuses(id), [['1', 'cancelled']]);
  });

  // A request answered before 9.3.0-pre.3 holds a key with no number: the tick still reads its
  // dogs from it, and its next answer still takes the place of one that was waiting.
  test('a notice queued before this change: told with both dogs, or cancelled by the next answer', SKIP_WHEN_NO_DB, async () => {
    const dogIds = [FIXTURE_IDS.dog1Id, FIXTURE_IDS.dog2Id];
    const token = await herPhone();
    const queueOld = async (): Promise<string> => {
      const id = await rs.plantRequest({ category: 'board-and-train', dogIds });
      await db.insert(scheduledNotifications).values({
        ownerId: FIXTURE_IDS.ownerId,
        type: 'request-approved',
        trigger: 'staff-approve',
        dedupeKey: `staff-approve:${id}`,
        scheduledFor: FIXTURE_TODAY.toISOString(),
        title: 'Board & Train approved',
        body: 'Tap to confirm.',
        dogId: FIXTURE_IDS.dog1Id,
      });
      return id;
    };
    const sent = await queueOld();
    assert.equal((await tick(token)).length, 1);
    const [row] = await rs.answersTold(sent);
    const named = await db
      .select({ dogId: notificationDogs.dogId })
      .from(notificationDogs)
      .where(eq(notificationDogs.notificationId, row?.feedId as string));
    assert.deepEqual(named.map((n) => n.dogId).sort(), [...dogIds].sort());

    const waiting = await queueOld();
    rs.answered(await rs.counterBoardTrain(waiting));
    assert.deepEqual((await tick(token)).map((p) => p.title), ['New dates suggested']);
    assert.deepEqual(await keysAndStatuses(waiting), [
      ['', 'cancelled'],
      ['1', 'sent'],
    ]);
  });

  // R4.4 L1: her own tap never buzzes her; staff's accept does (row 1).
  test('her own yes to a suggestion queues nothing, and cancels the notice that was waiting', SKIP_WHEN_NO_DB, async () => {
    const token = await herPhone();
    const id = await rs.plantRequest({ category: 'private-lesson' });
    const { countered_at } = rs.answered(await rs.counterLesson(id));
    const yes = await rs.confirm(id, { payload: { countered_at } });
    assert.equal(yes.statusCode, 200, yes.body);
    assert.deepEqual(await tick(token), []);
    assert.deepEqual(await keysAndStatuses(id), [['1', 'cancelled']]);
  });
});

// O-REQ-EDIT-ORDER (wire 9.3.0-pre.19; designs/req-edit-order.md §4 B6). Without `revision` the same
// road pushes twice: "2. suggest, then suggest again" above.
describe('edit order B6: one suggestion, reopened without a re-read, buzzes her once', () => {
  test('her edit outdates the first send; the second lands and is pushed; the reopened one is 409; one push in all', SKIP_WHEN_NO_DB, async () => {
    const token = await herPhone();
    const id = await rs.plantRequest({ category: 'private-lesson' });
    const edited = rs.answered(await rs.editRequest(id, { preferred_dates: [rs.LESSON_TIMES[1]] }));
    const stale = async (revision: number): Promise<void> => {
      const res = await rs.counterLesson(id, { revision });
      assert.equal(res.statusCode, 409, res.body);
      assert.equal(rs.errorCode(res), 'stale_revision', res.body);
    };
    await stale(0);
    rs.answered(await rs.counterLesson(id, { revision: edited.revision }));
    const pushes = await tick(token);
    await stale(edited.revision);
    pushes.push(...(await tick(token)));
    assert.deepEqual(pushes.map((p) => p.title), ['New time suggested']);
  });
});
