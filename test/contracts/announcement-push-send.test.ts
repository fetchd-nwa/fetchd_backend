import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, test } from 'node:test';
import { eq, inArray } from 'drizzle-orm';
import { db } from '../_poolBoundDb.js';
import { scheduledNotificationsRepository } from '../../src/db/repositories/scheduledNotificationsRepository.js';
import { notifications } from '../../src/db/schema/schema.js';
import { withActor } from '../../src/db/tx.js';
import {
  makeExpoPushClient,
  type ExpoPushClient,
  type ExpoPushMessage,
} from '../../src/lib/expoPush.js';
import { runSchedulerTickOnce } from '../../src/workers/scheduler.js';
import {
  AT,
  assertNoOtherPhones,
  cleanAnnouncementPush,
  clearFixtureOwnerQueue,
  makeFamilies,
  makeFamily,
  postAnnouncement,
  staffApp,
  type Family,
} from './_announcementPush.js';
import { makeExpoPushStub, type ExpoPushStub } from './_expoPushStub.js';
import { SKIP_WHEN_NO_DB, registerFixtureHooks } from './_harness.js';
import { makeStripeStub } from './_stripeStub.js';

/**
 * Item 115, part 1: an announcement's notification at send (design
 * `designs/o-announce-fixes.md` §4.4 prefs, §4.7 the chunked send; §13 P-S1-7, P-S1-8). The
 * rows are queued as the producer writes them (type `announcement`, trigger `announcement` or
 * `announcement-urgent`), then a tick sends them.
 */

registerFixtureHooks();

beforeEach(async () => {
  await assertNoOtherPhones();
  await clearFixtureOwnerQueue();
});
afterEach(async () => {
  await cleanAnnouncementPush();
  await clearFixtureOwnerQueue();
});

/** A tick at `now` that claims up to 50 due rows. */
async function tick(expoPush: ExpoPushClient, now: Date) {
  return runSchedulerTickOnce({ expoPush, stripe: makeStripeStub(), now });
}

/** Queue one announcement row for `family`, as the producer writes it, due at `AT.tue1400`. */
async function queue(family: Family, trigger: 'announcement' | 'announcement-urgent'): Promise<void> {
  const announcementId = randomUUID();
  const row = await withActor('test:s1', (tx) =>
    scheduledNotificationsRepository.enqueueIdempotent(tx, {
      ownerId: family.id,
      type: 'announcement',
      trigger,
      dedupeKey: `announcement:${announcementId}:${family.id}`,
      scheduledFor: AT.tue1400,
      title: trigger === 'announcement' ? 'Holiday hours' : 'Fayetteville closed tomorrow (ice)',
      body: 'Fayetteville',
      deepLinkPath: `/announcement/${announcementId}`,
      deepLinkKind: 'announcement',
      deepLinkId: announcementId,
    }),
  );
  assert.ok(row);
}

function pushedTo(expoPush: ExpoPushStub, family: Family): ExpoPushMessage[] {
  return expoPush.calls
    .flatMap((call) => call.messages)
    .filter((message) => family.tokens.includes(message.to));
}

async function bellRows(family: Family): Promise<number> {
  return (
    await db.select({ id: notifications.id }).from(notifications).where(eq(notifications.ownerId, family.id))
  ).length;
}

// ---- P-S1-7 ------------------------------------------------------------------------------

test(
  'P-S1-7 her switches: Announcements off mutes an announcement (the bell row stays); Urgent updates off mutes an Urgent one; Announcements off does not mute an Urgent one',
  SKIP_WHEN_NO_DB,
  async () => {
    const mutedNews = await makeFamily({ home: 'fayetteville', categories: { announcements: false } });
    const mutedUrgent = await makeFamily({
      home: 'fayetteville',
      categories: { 'urgent-updates': false },
    });
    const urgentDespiteNews = await makeFamily({
      home: 'fayetteville',
      categories: { announcements: false },
    });
    const everything = await makeFamily({ home: 'fayetteville' });
    await queue(mutedNews, 'announcement');
    await queue(mutedUrgent, 'announcement-urgent');
    await queue(urgentDespiteNews, 'announcement-urgent');
    await queue(everything, 'announcement');

    const expoPush = makeExpoPushStub();
    const result = await tick(expoPush, AT.tue1400);
    assert.equal(result.scheduledNotifications.sent, 4);

    assert.equal(pushedTo(expoPush, mutedNews).length, 0, 'Announcements off: no push');
    assert.equal(pushedTo(expoPush, mutedUrgent).length, 0, 'Urgent updates off: no push');
    assert.equal(pushedTo(expoPush, urgentDespiteNews).length, 1, 'an Urgent one reads Urgent updates');
    assert.equal(pushedTo(expoPush, everything).length, 1);
    for (const family of [mutedNews, mutedUrgent, urgentDespiteNews, everything]) {
      assert.equal(await bellRows(family), 1, 'the bell row is written whatever the switches say');
    }
  },
);

test(
  'P-S1-7 through the Post: an Urgent post reaches a family with Announcements off; a General one does not push to her, and her bell row is written',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: AT.tue1400 });
    const mutedNews = await makeFamily({ home: 'fayetteville', categories: { announcements: false } });
    await postAnnouncement(app, {
      category: 'urgent',
      title: 'Fayetteville closed tomorrow (ice)',
      target_location: 'fayetteville',
    });
    await postAnnouncement(app, {
      category: 'team',
      title: 'Holiday hours',
      target_location: 'fayetteville',
    });

    const expoPush = makeExpoPushStub();
    await tick(expoPush, AT.tue1400);
    const pushed = pushedTo(expoPush, mutedNews);
    assert.deepStrictEqual(
      pushed.map((message) => [message.title, message.body]),
      [['Fayetteville closed tomorrow (ice)', 'Fayetteville']],
    );
    assert.equal(pushed[0]?.data?.['type'], 'announcement');
    assert.match(pushed[0]?.data?.['deep_link_path'] ?? '', /^\/announcement\/[0-9a-f-]{36}$/);
    assert.equal(await bellRows(mutedNews), 2);
  },
);

// ---- P-S1-8 ------------------------------------------------------------------------------

/**
 * Expo's endpoint, faked at `fetch` under the real client (`makeExpoPushClient`): it answers
 * Expo's real envelope, `{data: [{status, id}]}`, after 50 ms, and HTTP 429 to the request
 * numbered `failOn` (Expo's TOO_MANY_REQUESTS).
 */
function fakeExpo(failOn: number) {
  const requests: Array<Array<{ to: string }>> = [];
  const fetchFake = (async (_url: string, init?: { body?: unknown }) => {
    const messages = JSON.parse(String(init?.body)) as Array<{ to: string }>;
    requests.push(messages);
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (requests.length === failOn) {
      return { ok: false, status: 429, statusText: 'Too Many Requests', json: async () => ({}) };
    }
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({
        data: messages.map((_, i) => ({ status: 'ok', id: `ticket-${requests.length}-${i}` })),
      }),
    };
  }) as unknown as typeof fetch;
  return {
    requests,
    client: makeExpoPushClient({ url: 'https://expo.invalid/--/api/v2/push/send', fetch: fetchFake }),
  };
}

test(
  'P-S1-8 one tick of 50 families × 5 phones (250 messages) goes in three requests of 100, 100 and 50; a 429 on the second counts its 100 as errors and the third is still sent',
  SKIP_WHEN_NO_DB,
  async () => {
    const families = await makeFamilies(50, { home: 'fayetteville', phones: 5 });
    for (const family of families) await queue(family, 'announcement');
    const expo = fakeExpo(2);

    const result = await tick(expo.client, AT.tue1400);

    assert.equal(result.scheduledNotifications.sent, 50);
    assert.deepStrictEqual(
      expo.requests.map((request) => request.length),
      [100, 100, 50],
      'three requests, each at most EXPO_PUSH_MAX_PER_REQUEST',
    );
    const tokens = new Set(families.flatMap((family) => family.tokens));
    const sentTo = expo.requests.flat().map((message) => message.to);
    assert.equal(new Set(sentTo).size, 250, 'every phone once');
    assert.ok(sentTo.every((token) => tokens.has(token)));
    assert.equal(result.scheduledNotifications.pushTicketsOk, 150);
    assert.equal(result.scheduledNotifications.pushTicketsError, 100);
    const bell = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(inArray(notifications.ownerId, families.map((family) => family.id)));
    assert.equal(bell.length, 50, 'every family has its bell row');
  },
);
