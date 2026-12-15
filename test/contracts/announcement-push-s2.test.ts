import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import {
  AT,
  WED_0801_ISO,
  assertNoOtherPhones,
  book,
  cleanAnnouncementPush,
  clearFixtureOwnerQueue,
  idsOf,
  makeEvent,
  makeFamily,
  makeRun,
  ownersWith,
  patchAnnouncement,
  postAnnouncement,
  rowOf,
  rsvp,
  setEventsEnabled,
  staffApp,
  type Clock,
} from './_announcementPush.js';
import { SKIP_WHEN_NO_DB, registerFixtureHooks } from './_harness.js';

/**
 * S2's part of an announcement's notification (items 115-121; design `designs/o-announce-fixes.md`
 * §4.2 clauses d and e, §4.3's class by Type, §4.6's targeting fields; §13 P-S2-7). The S1 helper's
 * families and clock; every family here is at Bentonville unless said, so a Fayetteville post
 * reaches it only through the clause under test.
 */

registerFixtureHooks();

beforeEach(async () => {
  await assertNoOtherPhones();
});
afterEach(async () => {
  await cleanAnnouncementPush();
  await clearFixtureOwnerQueue();
});

/** A Fayetteville class whose meetings are all past the audience's eight days (clause c never reaches it). */
const FAR_RUN_START = new Date('2027-02-06T15:00:00Z'); // Sat 6 Feb 2027, 9:00 am CST

// ---- P-S2-7: clauses d and e ------------------------------------------------------------------

test(
  'P-S2-7 (d) a Class post reaches every family in a class it names, at any date and whatever its home campus; never one whose booking in it is cancelled, nor one in another class',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: AT.tue1400 });
    const named = await makeRun({ location: 'fayetteville', startDate: FAR_RUN_START });
    const other = await makeRun({ location: 'fayetteville', startDate: new Date('2027-03-06T15:00:00Z') });

    const enrolled = await makeFamily({ home: 'bentonville' });
    await book(enrolled, { location: null, category: 'group-class', cohortId: named, scheduledAt: FAR_RUN_START });
    const paying = await makeFamily({ home: 'bentonville' });
    await book(paying, {
      location: null,
      category: 'group-class',
      cohortId: named,
      scheduledAt: FAR_RUN_START,
      status: 'payment-pending',
    });
    const cancelled = await makeFamily({ home: 'bentonville' });
    await book(cancelled, {
      location: null,
      category: 'group-class',
      cohortId: named,
      scheduledAt: FAR_RUN_START,
      status: 'cancelled',
    });
    const otherClass = await makeFamily({ home: 'bentonville' });
    await book(otherClass, { location: null, category: 'group-class', cohortId: other, scheduledAt: new Date('2027-03-06T15:00:00Z') });
    await makeFamily({ home: 'bentonville' }); // no class at all

    const post = await postAnnouncement(app, {
      category: 'class',
      title: 'Group Manners 1: new date',
      target_location: 'fayetteville',
      subtype: 'schedule-change',
      run_ids: [named],
    });
    assert.deepStrictEqual(await ownersWith(post.id), idsOf(enrolled, paying));
    assert.deepStrictEqual(post.push, { families: 2, held_until: null, events_off: false });
  },
);

test(
  'P-S2-7 (e) (events on) an Event post reaches every family with a live RSVP to the event it links, whatever its home campus; never one who withdrew',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp({ at: AT.tue1400 });
    await setEventsEnabled(true);
    const event = await makeEvent({ name: 'Yappy Hour', startsAt: new Date('2027-01-30T22:00:00Z') });
    const elsewhere = await makeEvent({ name: 'Puppy social', startsAt: new Date('2027-01-23T16:00:00Z') });
    const going = await makeFamily({ home: 'bentonville' });
    await rsvp(going, event);
    const withdrew = await makeFamily({ home: 'bentonville' });
    await rsvp(withdrew, event, true);
    const otherEvent = await makeFamily({ home: 'bentonville' });
    await rsvp(otherEvent, elsewhere);

    const post = await postAnnouncement(app, {
      category: 'event',
      title: 'Yappy Hour moves inside',
      target_location: 'fayetteville',
      event_id: event,
    });
    assert.deepStrictEqual(await ownersWith(post.id), idsOf(going));
    assert.equal(post.push?.families, 1);
  },
);

// ---- P-S2-7: the quiet class follows the Type (r3.1 · L5, moved from P-S1-3) -------------------

test(
  'P-S2-7 at 21:40 Tue 12 Jan 2027 an Urgent Closure and an Urgent Cancellation send now; a Schedule change and Other wait to Wed 08:01 (14:01Z); no Type sends now',
  SKIP_WHEN_NO_DB,
  async () => {
    const clock: Clock = { at: AT.tue2140 };
    const app = staffApp(clock);
    const family = await makeFamily({ home: 'fayetteville' });
    const now = AT.tue2140.toISOString();
    const urgent = { category: 'urgent', target_location: 'fayetteville' } as const;

    const cases = [
      ['closure', now],
      ['cancelled', now],
      ['schedule-change', WED_0801_ISO],
      ['other', WED_0801_ISO],
      [undefined, now],
    ] as const;
    for (const [subtype, due] of cases) {
      const post = await postAnnouncement(app, {
        ...urgent,
        title: `Urgent ${subtype ?? 'no Type'}`,
        ...(subtype === undefined ? {} : { subtype }),
      });
      const row = await rowOf(post.id, family);
      assert.deepStrictEqual(
        [row?.scheduledFor, row?.trigger],
        [due, 'announcement-urgent'],
        `Urgent ${subtype ?? 'no Type'}`,
      );
      assert.deepStrictEqual(post.push, {
        families: 1,
        held_until: due === now ? null : WED_0801_ISO,
        events_off: false,
      });
    }
  },
);

// ---- §4.6: the Type, the classes and the event re-plan ------------------------------------------

test(
  'P-S2-7 §4.6 a change of the classes re-plans the rows still waiting: a family in the class added is reached, at the same held time',
  SKIP_WHEN_NO_DB,
  async () => {
    const clock: Clock = { at: AT.tue2140 };
    const app = staffApp(clock);
    const first = await makeRun({ location: 'fayetteville', startDate: FAR_RUN_START });
    const added = await makeRun({ location: 'fayetteville', startDate: new Date('2027-03-06T15:00:00Z') });
    const home = await makeFamily({ home: 'fayetteville' });
    const inAdded = await makeFamily({ home: 'bentonville' });
    await book(inAdded, { location: null, category: 'group-class', cohortId: added, scheduledAt: new Date('2027-03-06T15:00:00Z') });

    const post = await postAnnouncement(app, {
      category: 'class',
      title: 'Group Manners 1',
      target_location: 'fayetteville',
      subtype: 'new-class',
      run_ids: [first],
    });
    assert.deepStrictEqual(await ownersWith(post.id), idsOf(home));
    assert.equal((await rowOf(post.id, home))?.scheduledFor, WED_0801_ISO);

    clock.at = AT.tue2145;
    await patchAnnouncement(app, post.id, { run_ids: [first, added] });
    assert.deepStrictEqual(await ownersWith(post.id), idsOf(home, inAdded));
    assert.equal((await rowOf(post.id, inAdded))?.scheduledFor, WED_0801_ISO, 'the class unchanged: the same time');

    clock.at = AT.tue2150;
    await patchAnnouncement(app, post.id, { run_ids: [first] });
    assert.deepStrictEqual(await ownersWith(post.id), idsOf(home), 'dropped again');
  },
);

test(
  'P-S2-7 §4.6 a change of the Type across the quiet class re-plans at the edit: Schedule change (held) to Closure sends now',
  SKIP_WHEN_NO_DB,
  async () => {
    const clock: Clock = { at: AT.tue2140 };
    const app = staffApp(clock);
    const family = await makeFamily({ home: 'fayetteville' });
    const post = await postAnnouncement(app, {
      category: 'urgent',
      title: 'Bentonville opens late',
      target_location: 'fayetteville',
      subtype: 'schedule-change',
    });
    assert.equal((await rowOf(post.id, family))?.scheduledFor, WED_0801_ISO);
    clock.at = AT.tue2145;
    await patchAnnouncement(app, post.id, { subtype: 'closure' });
    assert.equal((await rowOf(post.id, family))?.scheduledFor, AT.tue2145.toISOString());
  },
);

test(
  'P-S2-7 §4.6 (events on) linking an event re-plans the rows still waiting: a family RSVP’d to it is reached',
  SKIP_WHEN_NO_DB,
  async () => {
    const clock: Clock = { at: AT.tue2140 };
    const app = staffApp(clock);
    await setEventsEnabled(true);
    const event = await makeEvent({ name: 'Yappy Hour', startsAt: new Date('2027-01-30T22:00:00Z') });
    const home = await makeFamily({ home: 'fayetteville' });
    const going = await makeFamily({ home: 'bentonville' });
    await rsvp(going, event);
    const post = await postAnnouncement(app, {
      category: 'event',
      title: 'Yappy Hour',
      target_location: 'fayetteville',
    });
    assert.deepStrictEqual(await ownersWith(post.id), idsOf(home));
    clock.at = AT.tue2145;
    await patchAnnouncement(app, post.id, { event_id: event });
    assert.deepStrictEqual(await ownersWith(post.id), idsOf(home, going));
  },
);
