import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, test } from 'node:test';
import { eq, inArray, sql } from 'drizzle-orm';
import { db } from '../_poolBoundDb.js';
import { deepLinkToPath } from '../../src/contracts/wire.js';
import { scheduledNotificationsRepository } from '../../src/db/repositories/scheduledNotificationsRepository.js';
import { notifications, scheduledNotifications } from '../../src/db/schema/schema.js';
import { withActor } from '../../src/db/tx.js';
import { registerStaffSettingsRoute } from '../../src/routes/staffSettings.js';
import { runSchedulerTickOnce } from '../../src/workers/scheduler.js';
import {
  AT,
  WED_0801_ISO,
  assertNoOtherPhones,
  book,
  cleanAnnouncementPush,
  clearFixtureOwnerQueue,
  deleteAnnouncement,
  idsOf,
  makeFamilies,
  makeFamily,
  ownersWith,
  postAnnouncement,
  rowOf,
  rowsOf,
  setEventsEnabled,
  staffApp,
  type Clock,
} from './_announcementPush.js';
import { makeExpoPushStub } from './_expoPushStub.js';
import {
  FIXTURE_OWNER_ROLE_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  makeContractApp,
  registerFixtureHooks,
} from './_harness.js';
import { makeStripeStub } from './_stripeStub.js';

/**
 * Item 115, part 1: an announcement's notification, from the Post (design
 * `designs/o-announce-fixes.md` §4.1–§4.5, §4.6's DELETE row, §13 P-S1-1, -2, -3, -4, -6, -9,
 * -10). Every Post runs on a contract app whose clock the pin holds; the queue rows it wrote are
 * read back by their key prefix.
 */

registerFixtureHooks();

beforeEach(async () => {
  await assertNoOtherPhones();
});
afterEach(async () => {
  await cleanAnnouncementPush();
  await clearFixtureOwnerQueue();
});

const GENERAL = { category: 'team', title: 'Pool closed Thursday for cleaning' } as const;

// ---- P-S1-1 ------------------------------------------------------------------------------

test(
  'P-S1-1 a Fayetteville Post queues one row per family in its audience: home campus, none on file, a token row live or expired, booked there in the coming days (a stay begun yesterday too); never an unbooked family elsewhere, one with no token row, or a closed account',
  SKIP_WHEN_NO_DB,
  async () => {
    const clock: Clock = { at: AT.tue1400 };
    const app = staffApp(clock);

    const homeLive = await makeFamily({ home: 'fayetteville' });
    const homeSignedOut = await makeFamily({ home: 'fayetteville', phone: 'expired' });
    const noHome = await makeFamily({ home: null });
    const bookedIn3Days = await makeFamily({ home: 'bentonville' });
    await book(bookedIn3Days, {
      location: 'fayetteville',
      scheduledAt: new Date('2027-01-15T13:30:00Z'), // Fri 15 Jan 07:30
    });
    const stayBegunYesterday = await makeFamily({ home: 'bentonville' });
    await book(stayBegunYesterday, {
      location: 'fayetteville',
      category: 'boarding',
      scheduledAt: new Date('2027-01-11T22:00:00Z'), // Mon 11 Jan 16:00
      dropoffAt: new Date('2027-01-11T22:00:00Z'),
      pickupAt: new Date('2027-01-14T16:00:00Z'), // Thu 14 Jan 10:00
    });
    const unbooked = await makeFamily({ home: 'bentonville' });
    const bookedTooLate = await makeFamily({ home: 'bentonville' });
    await book(bookedTooLate, {
      location: 'fayetteville',
      scheduledAt: new Date('2027-01-20T13:30:00Z'), // Wed 20 Jan: the 9th day
    });
    const bookedButCancelled = await makeFamily({ home: 'bentonville' });
    await book(bookedButCancelled, {
      location: 'fayetteville',
      scheduledAt: new Date('2027-01-14T13:30:00Z'),
      status: 'cancelled',
    });
    const bookedAtHome = await makeFamily({ home: 'bentonville' });
    await book(bookedAtHome, {
      location: 'bentonville',
      scheduledAt: new Date('2027-01-14T13:30:00Z'),
    });
    const noPhone = await makeFamily({ home: 'fayetteville', phone: 'none' });
    const closed = await makeFamily({ home: 'fayetteville', closed: true });

    const post = await postAnnouncement(app, {
      ...GENERAL,
      body: 'Back Friday.',
      target_location: 'fayetteville',
    });

    const reached = [homeLive, homeSignedOut, noHome, bookedIn3Days, stayBegunYesterday];
    assert.deepStrictEqual(await ownersWith(post.id), idsOf(...reached), 'the audience, exactly');
    for (const left of [unbooked, bookedTooLate, bookedButCancelled, bookedAtHome, noPhone, closed]) {
      assert.equal(await rowOf(post.id, left), undefined, 'outside the audience: no row');
    }
    assert.deepStrictEqual(post.push, { families: 5, held_until: null, events_off: false });

    const path = deepLinkToPath({ kind: 'announcement', id: post.id });
    assert.equal(path, `/announcement/${post.id}`);
    for (const row of await rowsOf(post.id)) {
      assert.deepStrictEqual(
        {
          type: row.type,
          trigger: row.trigger,
          dedupeKey: row.dedupeKey,
          scheduledFor: row.scheduledFor,
          status: row.status,
          title: row.title,
          body: row.body,
          deepLinkPath: row.deepLinkPath,
          deepLinkKind: row.deepLinkKind,
          deepLinkId: row.deepLinkId,
          attempts: row.attempts,
          failedAt: row.failedAt,
        },
        {
          type: 'announcement',
          trigger: 'announcement',
          dedupeKey: `announcement:${post.id}:${row.ownerId}`,
          scheduledFor: AT.tue1400.toISOString(),
          status: 'pending',
          title: 'Pool closed Thursday for cleaning',
          body: 'Fayetteville · Back Friday.',
          deepLinkPath: path,
          deepLinkKind: 'announcement',
          deepLinkId: post.id,
          attempts: 0,
          failedAt: null,
        },
      );
    }
  },
);

// ---- P-S1-2 ------------------------------------------------------------------------------

test(
  'P-S1-2 a Post for both campuses reaches every live family with a token row, whatever its campus',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: AT.tue1400 });
    const fayetteville = await makeFamily({ home: 'fayetteville' });
    const bentonville = await makeFamily({ home: 'bentonville' });
    const noHome = await makeFamily({ home: null });
    const signedOut = await makeFamily({ home: 'bentonville', phone: 'expired' });
    const noPhone = await makeFamily({ home: 'bentonville', phone: 'none' });
    const closed = await makeFamily({ home: 'bentonville', closed: true });

    const post = await postAnnouncement(app, { ...GENERAL, target_location: null });

    assert.deepStrictEqual(
      await ownersWith(post.id),
      idsOf(fayetteville, bentonville, noHome, signedOut),
    );
    assert.equal(await rowOf(post.id, noPhone), undefined);
    assert.equal(await rowOf(post.id, closed), undefined);
    assert.deepStrictEqual(post.push, { families: 4, held_until: null, events_off: false });
  },
);

// ---- P-S1-3 ------------------------------------------------------------------------------

test(
  'P-S1-3 the quiet hours (21:00–08:00, Closure bypassed): General and Event held to 08:01, Urgent now; 21:00 is inside, 07:59 waits for 08:01 the same day, 08:00 sends now; across DST to 08:01 CDT',
  SKIP_WHEN_NO_DB,
  async () => {
    const family = await makeFamily({ home: 'fayetteville' });
    await setEventsEnabled(true);
    const clock: Clock = { at: AT.tue2140 };
    const app = staffApp(clock);
    const at = (post: { id: string }) =>
      rowOf(post.id, family).then((row) => [row?.scheduledFor, row?.trigger]);

    const general = await postAnnouncement(app, { ...GENERAL, target_location: 'fayetteville' });
    assert.deepStrictEqual(await at(general), [WED_0801_ISO, 'announcement']);
    assert.deepStrictEqual(general.push, { families: 1, held_until: WED_0801_ISO, events_off: false });

    const urgent = await postAnnouncement(app, {
      category: 'urgent',
      title: 'Fayetteville closed tomorrow (ice)',
      target_location: 'fayetteville',
    });
    assert.deepStrictEqual(await at(urgent), [AT.tue2140.toISOString(), 'announcement-urgent']);
    assert.deepStrictEqual(urgent.push, { families: 1, held_until: null, events_off: false });

    const event = await postAnnouncement(app, {
      category: 'event',
      title: 'Puppy social Saturday',
      target_location: 'fayetteville',
    });
    assert.deepStrictEqual(await at(event), [WED_0801_ISO, 'announcement']);
    assert.deepStrictEqual(event.push, { families: 1, held_until: WED_0801_ISO, events_off: false });

    clock.at = AT.tue2100;
    const atNine = await postAnnouncement(app, { ...GENERAL, target_location: 'fayetteville' });
    assert.deepStrictEqual(await at(atNine), [WED_0801_ISO, 'announcement'], '21:00 is inside');

    clock.at = AT.wed0759;
    const morning = await postAnnouncement(app, { ...GENERAL, target_location: 'fayetteville' });
    assert.deepStrictEqual(await at(morning), [WED_0801_ISO, 'announcement'], 'the same day');
    assert.equal(morning.push?.held_until, WED_0801_ISO);

    clock.at = AT.wed0800;
    const eight = await postAnnouncement(app, { ...GENERAL, target_location: 'fayetteville' });
    assert.deepStrictEqual(await at(eight), [AT.wed0800.toISOString(), 'announcement']);
    assert.deepStrictEqual(eight.push, { families: 1, held_until: null, events_off: false });

    // Sat 13 Mar 2027 21:40 CST; the clocks go forward at 02:00 Sunday.
    clock.at = new Date('2027-03-14T03:40:00Z');
    const dst = await postAnnouncement(app, { ...GENERAL, target_location: 'fayetteville' });
    assert.deepStrictEqual(await at(dst), ['2027-03-14T13:01:00.000Z', 'announcement'], '08:01 CDT');
  },
);

test(
  'P-S1-3 a row of the 08:00 money scan and a post held at night, both due: the scan row is claimed first',
  SKIP_WHEN_NO_DB,
  async () => {
    await clearFixtureOwnerQueue();
    const family = await makeFamily({ home: 'fayetteville' });
    const post = await postAnnouncement(staffApp({ at: AT.tue2140 }), {
      ...GENERAL,
      target_location: 'fayetteville',
    });
    const held = await rowOf(post.id, family);
    assert.equal(held?.scheduledFor, WED_0801_ISO);
    const scan = await withActor('test:s1', (tx) =>
      scheduledNotificationsRepository.enqueueIdempotent(tx, {
        ownerId: family.id,
        type: 'credits-expiring',
        trigger: 'credits-expiring',
        dedupeKey: `s1-scan:${randomUUID()}`,
        scheduledFor: AT.wed0800,
        title: 'Credits expiring soon',
        body: '2 Fayetteville day-school credits expire 20 Jan.',
      }),
    );
    assert.ok(scan);

    await runSchedulerTickOnce({
      expoPush: makeExpoPushStub(),
      stripe: makeStripeStub(),
      notificationsLimit: 1,
      now: new Date('2027-01-13T14:05:00Z'),
    });

    const statuses = await db
      .select({ id: scheduledNotifications.id, status: scheduledNotifications.status })
      .from(scheduledNotifications)
      .where(inArray(scheduledNotifications.id, [scan.id, held?.id ?? '']));
    assert.deepStrictEqual(
      Object.fromEntries(statuses.map((row) => [row.id === scan.id ? 'scan' : 'post', row.status])),
      { scan: 'sent', post: 'pending' },
    );
  },
);

// ---- P-S1-4 ------------------------------------------------------------------------------

test(
  'P-S1-4 a replay of the Post adds no row and answers the same push, even after a family joined',
  SKIP_WHEN_NO_DB,
  async () => {
    const clock: Clock = { at: AT.tue1400 };
    const app = staffApp(clock);
    const first = await makeFamily({ home: 'fayetteville' });
    const second = await makeFamily({ home: null });
    const key = randomUUID();
    const payload = { ...GENERAL, target_location: 'fayetteville' };

    const posted = await postAnnouncement(app, payload, key);
    assert.deepStrictEqual(posted.push, { families: 2, held_until: null, events_off: false });
    const rowsBefore = await rowsOf(posted.id);

    const joined = await makeFamily({ home: 'fayetteville' });
    clock.at = AT.tue1402;
    const replayed = await postAnnouncement(app, payload, key);

    assert.deepStrictEqual(replayed, posted, 'the stored 201, push included');
    assert.deepStrictEqual(await rowsOf(posted.id), rowsBefore, 'no row added or changed');
    assert.deepStrictEqual(await ownersWith(posted.id), idsOf(first, second));
    assert.equal(await rowOf(posted.id, joined), undefined, 'the family that joined has none');
  },
);

// ---- P-S1-6 ------------------------------------------------------------------------------

test(
  'P-S1-6 DELETE cancels the rows still pending (a parked one too); a sent row and its bell row stay; another post, and a key that only shares the id as a prefix, are untouched',
  SKIP_WHEN_NO_DB,
  async () => {
    await clearFixtureOwnerQueue();
    const clock: Clock = { at: AT.tue1400 };
    const app = staffApp(clock);
    const [a, b, c] = await makeFamilies(3, { home: 'fayetteville' });
    assert.ok(a && b && c);
    const post = await postAnnouncement(app, { ...GENERAL, target_location: 'fayetteville' });
    const other = await postAnnouncement(app, {
      ...GENERAL,
      title: 'Another post',
      target_location: 'fayetteville',
    });

    // The tick sends the first claimed row of `post` (one row per tick).
    await db
      .update(scheduledNotifications)
      .set({ scheduledFor: '2027-01-12T19:00:00Z' })
      .where(eq(scheduledNotifications.dedupeKey, `announcement:${post.id}:${a.id}`));
    await runSchedulerTickOnce({
      expoPush: makeExpoPushStub(),
      stripe: makeStripeStub(),
      notificationsLimit: 1,
      now: AT.tue1400,
    });
    const sent = await rowOf(post.id, a);
    assert.equal(sent?.status, 'sent');
    const feed = await db
      .select({ id: notifications.id, title: notifications.title })
      .from(notifications)
      .where(eq(notifications.ownerId, a.id));
    assert.equal(feed.length, 1);

    // b's row parked (failed three times); a key that shares the id as a prefix.
    await db
      .update(scheduledNotifications)
      .set({ failedAt: sql`now()`, attempts: 3 })
      .where(eq(scheduledNotifications.dedupeKey, `announcement:${post.id}:${b.id}`));
    const decoy = await withActor('test:s1', (tx) =>
      scheduledNotificationsRepository.enqueueIdempotent(tx, {
        ownerId: c.id,
        type: 'announcement',
        trigger: 'announcement',
        dedupeKey: `announcement:${post.id}0:${c.id}`,
        scheduledFor: AT.wed0801,
        title: 'Not this post',
        body: 'A key that only shares its id as a prefix.',
      }),
    );
    assert.ok(decoy);

    await deleteAnnouncement(app, post.id);

    const after = Object.fromEntries(
      (await rowsOf(post.id)).map((row) => [row.ownerId, row.status]),
    );
    assert.deepStrictEqual(after, { [a.id]: 'sent', [b.id]: 'cancelled', [c.id]: 'cancelled' });
    assert.deepStrictEqual(
      await db
        .select({ id: notifications.id, title: notifications.title })
        .from(notifications)
        .where(eq(notifications.ownerId, a.id)),
      feed,
      'the bell row of the sent one stays',
    );
    assert.deepStrictEqual(await ownersWith(other.id), idsOf(a, b, c), 'another post untouched');
    const [decoyNow] = await db
      .select({ status: scheduledNotifications.status })
      .from(scheduledNotifications)
      .where(eq(scheduledNotifications.id, decoy.id));
    assert.equal(decoyNow?.status, 'pending', 'the prefix ends at the colon');
  },
);

// ---- P-S1-9 ------------------------------------------------------------------------------

/** 👨‍👩‍👧‍👦: one grapheme cluster, eleven UTF-16 units (four people joined by ZWJ). */
const FAMILY_EMOJI = String.fromCodePoint(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467, 0x200d, 0x1f466);
const ELLIPSIS = String.fromCodePoint(0x2026);
const ZERO_WIDTH_SPACE = String.fromCodePoint(0x200b);

test(
  'P-S1-9 the words (§4.5): the title; the campus, then the message’s first line with visible text, cut to 180 grapheme clusters; both campuses: the line alone, or “Tap to read it.”',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: AT.tue1400 });
    const family = await makeFamily({ home: null }); // reached by every campus
    const words = async (payload: Record<string, unknown>) => {
      const post = await postAnnouncement(app, { category: 'team', title: 'Holiday hours', ...payload });
      const row = await rowOf(post.id, family);
      return [row?.title, row?.body];
    };

    assert.deepStrictEqual(
      await words({ target_location: 'fayetteville', body: '\n   \n  Closed 24–25 Dec.  \nOpen the 26th.' }),
      ['Holiday hours', 'Fayetteville · Closed 24–25 Dec.'],
    );
    assert.deepStrictEqual(await words({ target_location: 'bentonville' }), [
      'Holiday hours',
      'Bentonville',
    ]);
    assert.deepStrictEqual(
      await words({ target_location: null, body: `${ZERO_WIDTH_SPACE}\t\nClosed 24–25 Dec.` }),
      ['Holiday hours', 'Closed 24–25 Dec.'],
    );
    assert.deepStrictEqual(await words({ target_location: null }), ['Holiday hours', 'Tap to read it.']);

    const exactly180 = FAMILY_EMOJI.repeat(180);
    assert.deepStrictEqual(await words({ target_location: null, body: exactly180 }), [
      'Holiday hours',
      exactly180,
    ]);
    const cut = await words({ target_location: 'fayetteville', body: FAMILY_EMOJI.repeat(200) });
    assert.deepStrictEqual(cut, [
      'Holiday hours',
      `Fayetteville · ${FAMILY_EMOJI.repeat(179)}${ELLIPSIS}`,
    ]);
  },
);

// ---- P-S1-10 -----------------------------------------------------------------------------

test(
  'P-S1-10 the three quiet-hours keys stay read-only: a PATCH of each is 422 setting_inert, nothing written',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app, authenticate } = makeContractApp(FIXTURE_OWNER_ROLE_PRINCIPAL);
    registerStaffSettingsRoute(app, { authenticate });
    const read = async () =>
      (await app.inject({ method: 'GET', url: '/staff/settings/notif' })).json() as Record<string, unknown>;
    const before = await read();
    const edits: Array<[string, unknown]> = [
      ['quiet_hours_start_time', '22:00'],
      ['quiet_hours_end_time', '07:00'],
      ['quiet_hours_bypass_types', ['payment-failed', 'closure', 'staff-reply', 'announcement']],
    ];
    try {
      for (const [key, value] of edits) {
        const res = await app.inject({
          method: 'PATCH',
          url: '/staff/settings/notif',
          headers: { 'idempotency-key': randomUUID(), 'content-type': 'application/json' },
          payload: JSON.stringify({ [key]: value }),
        });
        assert.equal(res.statusCode, 422, `${key}: ${res.body}`);
        const error = (res.json() as { error: { code: string; details?: unknown } }).error;
        assert.equal(error.code, 'setting_inert', key);
        assert.deepStrictEqual(error.details, { kind: 'setting_inert', inert_keys: [key] }, key);
      }
      assert.deepStrictEqual(await read(), before, 'nothing written');
    } finally {
      // A mutant that lets an edit through must not leave the next pin a different window.
      await db.execute(sql`UPDATE notification_settings
        SET quiet_hours_start_time = ${before['quiet_hours_start_time'] as string}::time,
            quiet_hours_end_time = ${before['quiet_hours_end_time'] as string}::time,
            quiet_hours_bypass_types = ${sql.param(before['quiet_hours_bypass_types'] as string[])}::text[]`);
    }
  },
);
