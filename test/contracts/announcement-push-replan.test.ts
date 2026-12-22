import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { scheduledNotificationsRepository } from '../../src/db/repositories/scheduledNotificationsRepository.js';
import { withActor } from '../../src/db/tx.js';
import type { AnnouncementForPush } from '../../src/lib/announcementPush.js';
import { runSchedulerTickOnce } from '../../src/workers/scheduler.js';
import {
  AT,
  WED_0801_ISO,
  assertNoOtherPhones,
  book,
  cleanAnnouncementPush,
  clearFixtureOwnerQueue,
  idsOf,
  makeFamilies,
  makeFamily,
  markCancelled,
  markParked,
  markSent,
  ownersWith,
  patchAnnouncement,
  postAnnouncement,
  rowOf,
  rowsOf,
  setEventsEnabled,
  staffApp,
  type Clock,
  type Family,
  type PostAnswer,
  type QueueRow,
} from './_announcementPush.js';
import { makeExpoPushStub } from './_expoPushStub.js';
import { SKIP_WHEN_NO_DB, registerFixtureHooks } from './_harness.js';
import { makeStripeStub } from './_stripeStub.js';

/**
 * Item 115, part 1: an edit's effect on an announcement's notification (design
 * `designs/o-announce-fixes.md` §4.6, the whole state machine; §13 P-S1-5, P-S1-11, P-S1-12, and
 * the carried clauses of the 3.3 re-read). The pin's clock is Tue 12 Jan 2027 (CST) unless said:
 * a post made at night waits for Wed 13 Jan 08:01 (14:01Z), its own send time `H`.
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

/** The pilot's five app families, all home Fayetteville (§4.6's examples). */
function five(): Promise<Family[]> {
  return makeFamilies(5, { home: 'fayetteville' });
}

function byOwner(rows: QueueRow[]): Map<string, QueueRow> {
  return new Map(rows.map((row) => [row.ownerId, row]));
}

/** The parts of a queue row a re-plan may move. */
function moving(row: QueueRow | undefined) {
  return row === undefined
    ? undefined
    : {
        status: row.status,
        scheduledFor: row.scheduledFor,
        trigger: row.trigger,
        title: row.title,
        body: row.body,
        attempts: row.attempts,
        parked: row.failedAt !== null,
      };
}

// ---- P-S1-5: the re-plan while rows wait (gate (i)) ---------------------------------------

test(
  'P-S1-5 gate (i), the audience branch: Where → Bentonville cancels the Fayetteville-only rows (a parked one too), adds Bentonville’s at the same 08:01, rewrites the families in both; back to Fayetteville revives them clean; a title change rewrites the pending rows only; a sent row is never touched',
  SKIP_WHEN_NO_DB,
  async () => {
    const clock: Clock = { at: AT.tue2152 };
    const app = staffApp(clock);
    const [f1, f2] = await makeFamilies(2, { home: 'fayetteville' });
    const [b1, b2] = await makeFamilies(2, { home: 'bentonville' });
    const both = await makeFamily({ home: null });
    const alreadySent = await makeFamily({ home: null });
    assert.ok(f1 && f2 && b1 && b2);

    const post = await postAnnouncement(app, {
      ...GENERAL,
      body: 'Back Friday.',
      target_location: 'fayetteville',
    });
    assert.deepStrictEqual(post.push, { families: 4, held_until: WED_0801_ISO, events_off: false });
    const rows = byOwner(await rowsOf(post.id));
    await markSent([rows.get(alreadySent.id)?.id ?? '']);
    await markParked([rows.get(f2.id)?.id ?? '']);

    clock.at = AT.tue2154;
    const toBentonville = await patchAnnouncement(app, post.id, { target_location: 'bentonville' });
    assert.deepStrictEqual(toBentonville.push, {
      families: 3,
      held_until: WED_0801_ISO,
      events_off: false,
    });
    const atBentonville = byOwner(await rowsOf(post.id));
    const waiting = (body: string, attempts = 0, parked = false) => ({
      status: 'pending',
      scheduledFor: WED_0801_ISO,
      trigger: 'announcement',
      title: 'Pool closed Thursday for cleaning',
      body,
      attempts,
      parked,
    });
    assert.deepStrictEqual(moving(atBentonville.get(b1.id)), waiting('Bentonville · Back Friday.'));
    assert.deepStrictEqual(moving(atBentonville.get(b2.id)), waiting('Bentonville · Back Friday.'));
    assert.deepStrictEqual(moving(atBentonville.get(both.id)), waiting('Bentonville · Back Friday.'));
    assert.equal(atBentonville.get(f1.id)?.status, 'cancelled');
    assert.equal(atBentonville.get(f2.id)?.status, 'cancelled', 'a parked row of a family now out');
    assert.deepStrictEqual(moving(atBentonville.get(alreadySent.id)), {
      ...waiting('Fayetteville · Back Friday.'),
      status: 'sent',
    });

    clock.at = AT.tue2155;
    const back = await patchAnnouncement(app, post.id, { target_location: 'fayetteville' });
    assert.deepStrictEqual(back.push, { families: 3, held_until: WED_0801_ISO, events_off: false });
    const atFayetteville = byOwner(await rowsOf(post.id));
    for (const family of [f1, f2, both]) {
      assert.deepStrictEqual(
        moving(atFayetteville.get(family.id)),
        waiting('Fayetteville · Back Friday.'),
        'revived clean: pending, attempts 0, not parked',
      );
      assert.equal(atFayetteville.get(family.id)?.id, rows.get(family.id)?.id, 'the same row');
    }
    assert.equal(atFayetteville.get(b1.id)?.status, 'cancelled');
    assert.equal(atFayetteville.get(b2.id)?.status, 'cancelled');
    assert.equal(atFayetteville.get(alreadySent.id)?.status, 'sent');

    clock.at = AT.tue2156;
    const retitled = await patchAnnouncement(app, post.id, { title: 'Pool closed Thursday' });
    assert.deepStrictEqual(retitled.push, { families: 3, held_until: WED_0801_ISO, events_off: false });
    const titles = Object.fromEntries(
      (await rowsOf(post.id)).map((row) => [row.ownerId, [row.status, row.title]]),
    );
    assert.deepStrictEqual(titles, {
      [f1.id]: ['pending', 'Pool closed Thursday'],
      [f2.id]: ['pending', 'Pool closed Thursday'],
      [both.id]: ['pending', 'Pool closed Thursday'],
      [b1.id]: ['cancelled', 'Pool closed Thursday for cleaning'],
      [b2.id]: ['cancelled', 'Pool closed Thursday for cleaning'],
      [alreadySent.id]: ['sent', 'Pool closed Thursday for cleaning'],
    });
  },
);

test(
  'P-S1-5 parked rows: one parked row alone never opens a re-plan (a Where or a title change moves nothing, no push); beside a waiting row, a parked family still in gets the new words and stays parked, one now out is cancelled, and the count leaves both out',
  SKIP_WHEN_NO_DB,
  async () => {
    const clock: Clock = { at: AT.tue2152 };
    const app = staffApp(clock);

    // Every row sent but one, which parked.
    const [s1, s2, parked] = await five();
    const bentonvilleFamily = await makeFamily({ home: 'bentonville' });
    assert.ok(s1 && s2 && parked);
    const post = await postAnnouncement(app, { ...GENERAL, target_location: 'fayetteville' });
    const rows = byOwner(await rowsOf(post.id));
    assert.equal(rows.size, 5, 'the Post queued the five');
    const others = [...rows.values()].filter((row) => row.ownerId !== parked.id).map((row) => row.id);
    await markSent(others);
    await markParked([rows.get(parked.id)?.id ?? '']);
    const before = await rowsOf(post.id);

    clock.at = AT.tue2154;
    const where = await patchAnnouncement(app, post.id, { target_location: 'bentonville' });
    assert.equal(where.push, undefined, 'no push');
    clock.at = AT.tue2155;
    const titled = await patchAnnouncement(app, post.id, { title: 'Pool closed Thursday' });
    assert.equal(titled.push, undefined, 'no push');
    assert.deepStrictEqual(await rowsOf(post.id), before, 'nothing inserted, cancelled or rewritten');
    assert.equal(await rowOf(post.id, bentonvilleFamily), undefined);

    // One waiting row, two parked: one family still in after the change, one now out.
    clock.at = AT.tue2152;
    const stillWaiting = await makeFamily({ home: null });
    const parkedIn = await makeFamily({ home: null });
    const second = await postAnnouncement(app, {
      ...GENERAL,
      title: 'Agility starts Monday',
      target_location: 'fayetteville',
    });
    const secondRows = byOwner(await rowsOf(second.id));
    const parkedOut = parked; // home Fayetteville
    await markParked([secondRows.get(parkedIn.id)?.id ?? '', secondRows.get(parkedOut.id)?.id ?? '']);
    // The other four Fayetteville families' rows are not part of this arm: cancelled first.
    await markCancelled(
      [...secondRows.values()]
        .filter((row) => ![stillWaiting.id, parkedIn.id, parkedOut.id].includes(row.ownerId))
        .map((row) => row.id),
    );

    clock.at = AT.tue2154;
    const moved = await patchAnnouncement(app, second.id, { target_location: 'bentonville' });
    assert.deepStrictEqual(
      moved.push,
      { families: 2, held_until: WED_0801_ISO, events_off: false },
      'the waiting rows only: the family still waiting and Bentonville’s, never a parked one',
    );
    const after = byOwner(await rowsOf(second.id));
    assert.deepStrictEqual(moving(after.get(parkedIn.id)), {
      status: 'pending',
      scheduledFor: WED_0801_ISO,
      trigger: 'announcement',
      title: 'Agility starts Monday',
      body: 'Bentonville',
      attempts: 3,
      parked: true,
    });
    assert.equal(after.get(parkedOut.id)?.status, 'cancelled', 'a parked family now out');
    assert.equal(after.get(stillWaiting.id)?.status, 'pending');
    assert.equal(after.get(bentonvilleFamily.id)?.status, 'pending');
  },
);

test(
  'P-S1-5 words only: a title change rewrites the waiting rows and recomputes no audience (a family reached through a booking that has ended keeps its row; one that booked overnight gains none)',
  SKIP_WHEN_NO_DB,
  async () => {
    const clock: Clock = { at: AT.tue2152 };
    const app = staffApp(clock);
    const home = await makeFamily({ home: 'fayetteville' });
    const lees = await makeFamily({ home: 'bentonville' });
    await book(lees, { location: 'fayetteville', scheduledAt: new Date(AT.tue1400.getTime() - 5 * 3_600_000) }); // Tue 09:00
    const post = await postAnnouncement(app, { ...GENERAL, target_location: 'fayetteville' });
    assert.deepStrictEqual(await ownersWith(post.id), idsOf(home, lees));
    const before = byOwner(await rowsOf(post.id));

    // Tue 23:00: another Bentonville family books Fayetteville for Thursday.
    const lateBooker = await makeFamily({ home: 'bentonville' });
    await book(lateBooker, { location: 'fayetteville', scheduledAt: new Date(AT.wed0730.getTime() + 86_400_000) }); // Thu 07:30

    clock.at = AT.wed0730;
    const retitled = await patchAnnouncement(app, post.id, { title: 'Pool closed Thursday' });
    assert.deepStrictEqual(retitled.push, { families: 2, held_until: WED_0801_ISO, events_off: false });
    const after = byOwner(await rowsOf(post.id));
    for (const family of [home, lees]) {
      assert.deepStrictEqual(moving(after.get(family.id)), {
        ...moving(before.get(family.id)),
        title: 'Pool closed Thursday',
      });
    }
    assert.equal(after.get(lateBooker.id), undefined, 'nobody added because the clock moved');
    assert.equal(after.size, 2, 'nobody cancelled');
  },
);

// ---- P-S1-5: gate (ii), the way back before the send time --------------------------------

test(
  'P-S1-5 (1) reached nobody at 21:52; the 21:54 Where fix queues the five, due 08:01',
  SKIP_WHEN_NO_DB,
  async () => {
    const clock: Clock = { at: AT.tue2152 };
    const app = staffApp(clock);
    const families = await five();
    const post = await postAnnouncement(app, { ...GENERAL, target_location: 'bentonville' });
    assert.deepStrictEqual(post.push, { families: 0, held_until: WED_0801_ISO, events_off: false });
    assert.equal(post.published_at, AT.tue2152.toISOString(), 'published at the Post’s own instant');

    clock.at = AT.tue2154;
    const fixed = await patchAnnouncement(app, post.id, { target_location: 'fayetteville' });
    assert.deepStrictEqual(fixed.push, { families: 5, held_until: WED_0801_ISO, events_off: false });
    const rows = await rowsOf(post.id);
    assert.deepStrictEqual(rows.map((row) => row.ownerId).sort(), idsOf(...families));
    for (const row of rows) {
      assert.deepStrictEqual(
        [row.status, row.scheduledFor, row.trigger],
        ['pending', WED_0801_ISO, 'announcement'],
      );
    }
  },
);

test(
  'P-S1-5 (2) emptied, then fixed back: the same five rows revive (pending, attempts 0, not parked, due 08:01)',
  SKIP_WHEN_NO_DB,
  async () => {
    const clock: Clock = { at: AT.tue2152 };
    const app = staffApp(clock);
    await five();
    const post = await postAnnouncement(app, { ...GENERAL, target_location: 'fayetteville' });
    const first = await rowsOf(post.id);
    assert.equal(first.length, 5);

    clock.at = AT.tue2155;
    const emptied = await patchAnnouncement(app, post.id, { target_location: 'bentonville' });
    assert.deepStrictEqual(emptied.push, { families: 0, held_until: WED_0801_ISO, events_off: false });
    assert.deepStrictEqual(
      (await rowsOf(post.id)).map((row) => row.status),
      ['cancelled', 'cancelled', 'cancelled', 'cancelled', 'cancelled'],
    );

    clock.at = AT.tue2156;
    const fixed = await patchAnnouncement(app, post.id, { target_location: 'fayetteville' });
    assert.deepStrictEqual(fixed.push, { families: 5, held_until: WED_0801_ISO, events_off: false });
    const revived = await rowsOf(post.id);
    assert.deepStrictEqual(
      revived.map((row) => row.id),
      first.map((row) => row.id),
      'the same rows, no new id',
    );
    for (const row of revived) {
      assert.deepStrictEqual(
        [row.status, row.scheduledFor, row.attempts, row.failedAt],
        ['pending', WED_0801_ISO, 0, null],
      );
    }
  },
);

test(
  'P-S1-5 (3) events off (S3 · #128: rewritten): General → Event keeps the five rows at 08:01 (events_off false); Event → General keeps them too',
  SKIP_WHEN_NO_DB,
  async () => {
    const clock: Clock = { at: AT.tue2150 };
    const app = staffApp(clock);
    const families = await five();
    const post = await postAnnouncement(app, { ...GENERAL, target_location: 'fayetteville' });
    assert.equal(post.push?.families, 5);

    clock.at = AT.tue2153;
    const toEvent = await patchAnnouncement(app, post.id, { category: 'event' });
    assert.deepStrictEqual(toEvent.push, { families: 5, held_until: WED_0801_ISO, events_off: false });
    assert.deepStrictEqual(await ownersWith(post.id), idsOf(...families));
    for (const row of await rowsOf(post.id)) {
      assert.deepStrictEqual([row.status, row.scheduledFor], ['pending', WED_0801_ISO]);
    }

    clock.at = AT.tue2155;
    const back = await patchAnnouncement(app, post.id, { category: 'team' });
    assert.deepStrictEqual(back.push, { families: 5, held_until: WED_0801_ISO, events_off: false });
    for (const row of await rowsOf(post.id)) {
      assert.deepStrictEqual([row.status, row.scheduledFor], ['pending', WED_0801_ISO]);
    }
  },
);

test(
  'P-S1-5 (4) too late: the same Where fix Wed 09:00, and a night later at 21:30, each on a fresh post → no row, push {0, null, events_off false}',
  SKIP_WHEN_NO_DB,
  async () => {
    const clock: Clock = { at: AT.tue2152 };
    const app = staffApp(clock);
    await five();
    for (const late of [AT.wed0900, AT.wed2130]) {
      clock.at = AT.tue2152;
      const post = await postAnnouncement(app, { ...GENERAL, target_location: 'bentonville' });
      clock.at = late;
      const fixed = await patchAnnouncement(app, post.id, { target_location: 'fayetteville' });
      assert.deepStrictEqual(
        fixed.push,
        { families: 0, held_until: null, events_off: false },
        `closed at ${late.toISOString()}, nothing ever sent`,
      );
      assert.deepStrictEqual(await rowsOf(post.id), [], 'no row');
    }
  },
);

test(
  'P-S1-5 (5) the guard: a post all of whose rows were sent stays closed to a both-campus change (no push, no row); one parked and the rest cancelled stays closed too, with the zero answer',
  SKIP_WHEN_NO_DB,
  async () => {
    const clock: Clock = { at: AT.tue2140 };
    const app = staffApp(clock);
    await five();
    const sixth = await makeFamily({ home: 'bentonville' });

    const sent = await postAnnouncement(app, { ...GENERAL, target_location: 'fayetteville' });
    const sentRows = await rowsOf(sent.id);
    await markSent(sentRows.map((row) => row.id));
    clock.at = AT.tue2152;
    const widened = await patchAnnouncement(app, sent.id, { target_location: null });
    assert.equal(widened.push, undefined, 'a family has it: no push');
    assert.equal(await rowOf(sent.id, sixth), undefined);
    assert.deepStrictEqual(await rowsOf(sent.id), sentRows.map((row) => ({ ...row, status: 'sent' })));

    clock.at = AT.tue2140;
    const parked = await postAnnouncement(app, { ...GENERAL, target_location: 'fayetteville' });
    const [onePark, ...rest] = await rowsOf(parked.id);
    assert.ok(onePark);
    await markParked([onePark.id]);
    await markCancelled(rest.map((row) => row.id));
    const before = await rowsOf(parked.id);
    clock.at = AT.tue2152;
    const widenedToo = await patchAnnouncement(app, parked.id, { target_location: null });
    assert.deepStrictEqual(widenedToo.push, { families: 0, held_until: null, events_off: false });
    assert.equal(await rowOf(parked.id, sixth), undefined);
    assert.deepStrictEqual(await rowsOf(parked.id), before, 'nothing revived');
  },
);

test(
  'P-S1-5 (6) and P-S1-12’s title arm: a title change on a post that reached nobody opens nothing (no row, no push)',
  SKIP_WHEN_NO_DB,
  async () => {
    const clock: Clock = { at: AT.tue2152 };
    const app = staffApp(clock);
    await five();
    const post = await postAnnouncement(app, { ...GENERAL, target_location: 'bentonville' });
    assert.deepStrictEqual(post.push, { families: 0, held_until: WED_0801_ISO, events_off: false });
    clock.at = AT.tue2153;
    const titled = await patchAnnouncement(app, post.id, { title: 'Pool closed Thursday' });
    assert.equal(titled.push, undefined);
    assert.deepStrictEqual(await rowsOf(post.id), []);
  },
);

test(
  'P-S1-5 (7) made by day it went out at once to nobody: a Where fix at 14:02 → no row, the zero answer',
  SKIP_WHEN_NO_DB,
  async () => {
    const clock: Clock = { at: AT.tue1400 };
    const app = staffApp(clock);
    await five();
    const post = await postAnnouncement(app, { ...GENERAL, target_location: 'bentonville' });
    assert.deepStrictEqual(post.push, { families: 0, held_until: null, events_off: false });
    clock.at = AT.tue1402;
    const fixed = await patchAnnouncement(app, post.id, { target_location: 'fayetteville' });
    assert.deepStrictEqual(fixed.push, { families: 0, held_until: null, events_off: false });
    assert.deepStrictEqual(await rowsOf(post.id), []);
  },
);

test(
  'P-S1-5 (8) a kind change across classes: General at Bentonville → Urgent at Fayetteville queues the five now (announcement-urgent); Urgent → General before 08:01 holds them to 08:01',
  SKIP_WHEN_NO_DB,
  async () => {
    const clock: Clock = { at: AT.tue2152 };
    const app = staffApp(clock);
    await five();
    const general = await postAnnouncement(app, { ...GENERAL, target_location: 'bentonville' });
    clock.at = AT.tue2154;
    const urgent = await patchAnnouncement(app, general.id, {
      category: 'urgent',
      target_location: 'fayetteville',
    });
    assert.deepStrictEqual(urgent.push, { families: 5, held_until: null, events_off: false });
    for (const row of await rowsOf(general.id)) {
      assert.deepStrictEqual(
        [row.status, row.scheduledFor, row.trigger],
        ['pending', AT.tue2154.toISOString(), 'announcement-urgent'],
      );
    }

    clock.at = AT.tue2140;
    const closure = await postAnnouncement(app, {
      category: 'urgent',
      title: 'Bentonville closed tomorrow (ice)',
      target_location: 'bentonville',
    });
    assert.deepStrictEqual(closure.push, { families: 0, held_until: null, events_off: false });
    clock.at = AT.tue2145;
    const held = await patchAnnouncement(app, closure.id, {
      category: 'team',
      target_location: 'fayetteville',
    });
    assert.deepStrictEqual(held.push, { families: 5, held_until: WED_0801_ISO, events_off: false });
    for (const row of await rowsOf(closure.id)) {
      assert.deepStrictEqual(
        [row.status, row.scheduledFor, row.trigger],
        ['pending', WED_0801_ISO, 'announcement'],
      );
    }
  },
);

test(
  'P-S1-5 (9) the tick between gate (i)’s read and the statements: every waiting row sent meanwhile → a title change changes no row and answers no push; a Where change inserts nothing and answers no push',
  SKIP_WHEN_NO_DB,
  async () => {
    // Loaded here, not at the top: on a tree without the re-plan this arm alone is red for it
    // (the verb is missing), and the file's other pins still run to their own reasons.
    const { runAnnouncementReplan } = await import('../../src/lib/announcementPush.js');
    const app = staffApp({ at: AT.thu140020 });
    await five();
    const post = await postAnnouncement(app, { ...GENERAL, target_location: 'fayetteville' });
    assert.deepStrictEqual(post.push, { families: 5, held_until: null, events_off: false });
    const stored: AnnouncementForPush = {
      id: post.id,
      category: 'team',
      title: post.title,
      body: null,
      targetLocation: 'fayetteville',
      publishedAt: post.published_at,
      // S2 (§4.6's targeting fields from S2, M5.46): no Type, no classes, no event.
      subtype: null,
      cohortIds: [],
      eventId: null,
    };
    const gateRead = await withActor('test:s1', (tx) =>
      scheduledNotificationsRepository.announcementQueueFacts(tx, post.id),
    );
    assert.equal(gateRead.waiting, 5, 'gate (i) read five waiting');
    const rows = await rowsOf(post.id);
    await markSent(rows.map((row) => row.id));
    const sentRows = await rowsOf(post.id);

    const now = new Date(AT.thu140020.getTime() + 40_000);
    const titled = await withActor('test:s1', (tx) =>
      runAnnouncementReplan(tx, {
        stored,
        merged: { ...stored, title: 'Pool closed Friday' },
        now,
        before: gateRead,
      }),
    );
    assert.equal(titled, undefined, 'words only: no row waits after the UPDATE, so no push');
    assert.deepStrictEqual(await rowsOf(post.id), sentRows, 'no row changed');

    const moved = await withActor('test:s1', (tx) =>
      runAnnouncementReplan(tx, {
        stored,
        merged: { ...stored, targetLocation: 'bentonville' },
        now,
        before: gateRead,
      }),
    );
    assert.equal(moved, undefined, 'audience: none waits and five were sent, so no push');
    assert.deepStrictEqual(await rowsOf(post.id), sentRows, 'nothing inserted or cancelled');
  },
);

// ---- P-S1-11 -----------------------------------------------------------------------------

test(
  'P-S1-11 a General post held at 21:40 changed to Urgent at 21:45: its waiting rows become announcement-urgent, due now; is_pinned (and a title sent with its stored value) re-plans nothing and answers no push; after every row was sent nothing re-plans',
  SKIP_WHEN_NO_DB,
  async () => {
    const clock: Clock = { at: AT.tue2140 };
    const app = staffApp(clock);
    await makeFamilies(2, { home: 'fayetteville' });
    const post = await postAnnouncement(app, { ...GENERAL, target_location: 'fayetteville' });
    for (const row of await rowsOf(post.id)) {
      assert.deepStrictEqual([row.scheduledFor, row.trigger], [WED_0801_ISO, 'announcement']);
    }

    clock.at = AT.tue2145;
    const urgent = await patchAnnouncement(app, post.id, { category: 'urgent' });
    assert.deepStrictEqual(urgent.push, { families: 2, held_until: null, events_off: false });
    const now = await rowsOf(post.id);
    for (const row of now) {
      assert.deepStrictEqual(
        [row.status, row.scheduledFor, row.trigger],
        ['pending', AT.tue2145.toISOString(), 'announcement-urgent'],
      );
    }

    // The carried clause (brief item 3): gate (i) runs only when a row waits AND the PATCH
    // changes a first-row field; a title sent with the value it holds is no change.
    const sameTitle = await patchAnnouncement(app, post.id, {
      title: 'Pool closed Thursday for cleaning',
      is_pinned: true,
    });
    assert.equal(sameTitle.push, undefined, 'a title sent with its stored value, and is_pinned: no push');
    const pinned = await patchAnnouncement(app, post.id, { is_pinned: false });
    assert.equal(pinned.push, undefined, 'is_pinned alone: no push');
    assert.deepStrictEqual(await rowsOf(post.id), now, 'nothing re-planned');

    await markSent(now.map((row) => row.id));
    const sent = await rowsOf(post.id);
    const late = await patchAnnouncement(app, post.id, {
      title: 'Pool closed Thursday',
      target_location: null,
    });
    assert.equal(late.push, undefined, 'every row sent: nothing re-plans');
    assert.deepStrictEqual(await rowsOf(post.id), sent);
  },
);

// ---- P-S1-12 -----------------------------------------------------------------------------

// S3 (item 128, design §4.1 and §13 P-S1-12, r3.10): an Event post notifies, events on or off.
// `rpt.events_enabled_flag` no longer reaches the push; every `push` says `events_off: false`.
// Each arm below was written for the landed `eventsOff` (an Event post queued nothing while the
// flag was off) and is rewritten, not deleted.

test(
  'P-S1-12 (S3 · #128) events off (the seed): an Event post queues its rows as a General post at the same clock does, held to 08:01, events_off false; events on: the same',
  SKIP_WHEN_NO_DB,
  async () => {
    const clock: Clock = { at: AT.tue2140 };
    const app = staffApp(clock);
    const families = await makeFamilies(2, { home: 'fayetteville' });
    const event = { category: 'event', title: 'Puppy social Saturday', target_location: 'fayetteville' };

    const off = await postAnnouncement(app, event);
    assert.deepStrictEqual(off.push, { families: 2, held_until: WED_0801_ISO, events_off: false });
    assert.deepStrictEqual(await ownersWith(off.id), idsOf(...families));
    for (const row of await rowsOf(off.id)) {
      assert.deepStrictEqual([row.status, row.scheduledFor], ['pending', WED_0801_ISO]);
    }
    const general = await postAnnouncement(app, { ...GENERAL, target_location: 'fayetteville' });
    assert.deepStrictEqual(general.push, { families: 2, held_until: WED_0801_ISO, events_off: false });
    assert.deepStrictEqual(await ownersWith(general.id), idsOf(...families));

    await setEventsEnabled(true);
    const on = await postAnnouncement(app, event);
    assert.deepStrictEqual(on.push, { families: 2, held_until: WED_0801_ISO, events_off: false });
    for (const row of await rowsOf(on.id)) {
      assert.deepStrictEqual([row.status, row.scheduledFor], ['pending', WED_0801_ISO]);
    }
  },
);

test(
  'P-S1-12 (S3 · #128) a held General post changed to Event by an old tab while events are off re-plans as any kind change: the rows kept at 08:01, push {2, 08:01, events_off false}; at send the flag is never read, so both posts’ rows go out with it off',
  SKIP_WHEN_NO_DB,
  async () => {
    await clearFixtureOwnerQueue();
    const clock: Clock = { at: AT.tue2140 };
    const app = staffApp(clock);
    const families = await makeFamilies(2, { home: 'fayetteville' });

    const general = await postAnnouncement(app, { ...GENERAL, target_location: 'fayetteville' });
    clock.at = AT.tue2145;
    const toEvent = await patchAnnouncement(app, general.id, { category: 'event' });
    assert.deepStrictEqual(toEvent.push, { families: 2, held_until: WED_0801_ISO, events_off: false });
    assert.deepStrictEqual(await ownersWith(general.id), idsOf(...families));
    for (const row of await rowsOf(general.id)) {
      assert.deepStrictEqual([row.status, row.scheduledFor], ['pending', WED_0801_ISO]);
    }

    await setEventsEnabled(true);
    const queuedWhileOn = await postAnnouncement(app, {
      category: 'event',
      title: 'Puppy social Saturday',
      target_location: 'fayetteville',
    });
    assert.equal(queuedWhileOn.push?.families, 2);
    await setEventsEnabled(false);

    await runSchedulerTickOnce({
      expoPush: makeExpoPushStub(),
      stripe: makeStripeStub(),
      now: new Date(AT.wed0801.getTime() + 4 * 60_000),
    });
    for (const id of [general.id, queuedWhileOn.id]) {
      assert.deepStrictEqual(
        (await rowsOf(id)).map((row) => row.status),
        ['sent', 'sent'],
        'never read at send',
      );
    }
  },
);

test(
  'P-S1-12 (S3 · #128) an Event post made while events were off, then events switched on: it queued at the Post; a title change rewrites its waiting rows; a Where change before 08:01 adds the Bentonville family, due 08:01',
  SKIP_WHEN_NO_DB,
  async () => {
    const clock: Clock = { at: AT.tue2150 };
    const app = staffApp(clock);
    const fayetteville = await makeFamilies(2, { home: 'fayetteville' });
    const bentonville = await makeFamily({ home: 'bentonville' });
    const post = await postAnnouncement(app, {
      category: 'event',
      title: 'Puppy social Saturday',
      target_location: 'fayetteville',
    });
    assert.deepStrictEqual(post.push, { families: 2, held_until: WED_0801_ISO, events_off: false });

    await setEventsEnabled(true);
    clock.at = AT.tue2155;
    const titled = await patchAnnouncement(app, post.id, { title: 'Puppy social this Saturday' });
    assert.deepStrictEqual(titled.push, { families: 2, held_until: WED_0801_ISO, events_off: false });
    for (const row of await rowsOf(post.id)) {
      assert.deepStrictEqual([row.status, row.title], ['pending', 'Puppy social this Saturday']);
    }

    clock.at = AT.tue2156;
    const widened = await patchAnnouncement(app, post.id, { target_location: null });
    assert.deepStrictEqual(widened.push, { families: 3, held_until: WED_0801_ISO, events_off: false });
    assert.deepStrictEqual(await ownersWith(post.id), idsOf(...fayetteville, bentonville));
    for (const row of await rowsOf(post.id)) assert.equal(row.scheduledFor, WED_0801_ISO);
  },
);

test(
  'P-S1-12 (S3 · #128) the closed post: an Event post made by day (no H) at Bentonville → a Where change answers {0, null, events_off false}, the flag off and on alike, and queues no row',
  SKIP_WHEN_NO_DB,
  async () => {
    const clock: Clock = { at: AT.tue1400 };
    const app = staffApp(clock);
    await five();
    const event = { category: 'event', title: 'Yappy Hour Saturday', target_location: 'bentonville' };

    const off: PostAnswer = await postAnnouncement(app, event);
    assert.deepStrictEqual(off.push, { families: 0, held_until: null, events_off: false });
    clock.at = AT.tue1402;
    const offFix = await patchAnnouncement(app, off.id, { target_location: null });
    assert.deepStrictEqual(offFix.push, { families: 0, held_until: null, events_off: false });
    assert.deepStrictEqual(await rowsOf(off.id), [], 'closed: no row, though five families would be reached now');

    await setEventsEnabled(true);
    clock.at = AT.tue1400;
    const on = await postAnnouncement(app, event);
    assert.deepStrictEqual(on.push, { families: 0, held_until: null, events_off: false });
    clock.at = AT.tue1402;
    const onFix = await patchAnnouncement(app, on.id, { target_location: null });
    assert.deepStrictEqual(onFix.push, { families: 0, held_until: null, events_off: false });
    assert.deepStrictEqual(await rowsOf(on.id), [], 'closed: no row, though five families would be reached now');
  },
);
