import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { and, asc, eq, like, sql } from 'drizzle-orm';
import type { ApiErrorEnvelope, PendingRequestWire, StaffRequestWire } from '../../src/contracts/wire.js';
import { db } from '../../src/db/client.js';
import { pendingRequests, scheduledNotifications } from '../../src/db/schema/schema.js';
import { runRequestLapseOnce } from '../../src/workers/requestLapse.js';
import { FIXTURE_IDS, FIXTURE_TODAY } from './_fixture.js';
import { SKIP_WHEN_NO_DB, registerFixtureHooks, registerRequestServicesOn } from './_harness.js';
import * as rs from './_requestServices.js';

/**
 * Item 103 Slice 2, the request clock and the lapse tick (designs/approval-system-103.md R5.1.5,
 * R5.1a.4; pins B1-B8). Every instant is injected: her app, the portal and the tick each take the
 * clock the test names. The fixture clock is Tue 19 May 2026 12:00 PM Chicago; a lesson request
 * she sends then runs out 48 hours later, Thu 21 May 12:00 PM (the seeded `msg.request_expiry_hours`).
 */

registerFixtureHooks();
registerRequestServicesOn();
afterEach(rs.clearRequestServiceRows);

const HOUR = 3_600_000;
const MINUTE = 60_000;
const at = (base: Date, ms: number): Date => new Date(base.getTime() + ms);
const clock = (d: Date) => (): Date => d;
const T0 = FIXTURE_TODAY;
const REPLY_BY = at(T0, 48 * HOUR);
const RAN_OUT = 'This request ran out at Thu May 21, 12:00 PM and is closed.';
const NO_LOG = { info: () => undefined, warn: () => undefined, error: () => undefined };

type Res = { statusCode: number; body: string };
const error = (res: Res) => (JSON.parse(res.body) as ApiErrorEnvelope).error;

/** Her lesson request for Waffles, sent through her app at `now`. */
async function sendLesson(
  now: Date = T0,
  over: Record<string, unknown> = {},
): Promise<PendingRequestWire> {
  const res = await rs.post(rs.ownerApp(clock(now)), '/requests', {
    category: 'private-lesson',
    lead_dog_id: FIXTURE_IDS.dog1Id,
    preferred_dates: [...rs.LESSON_TIMES],
    focus: { staff_preference: FIXTURE_IDS.staffRachelId },
    ...over,
  });
  assert.equal(res.statusCode, 201, res.body);
  return JSON.parse(res.body) as PendingRequestWire;
}

async function herRead(id: string, now: Date): Promise<PendingRequestWire> {
  const res = await rs.ownerApp(clock(now)).inject({ method: 'GET', url: `/requests/${id}` });
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body) as PendingRequestWire;
}

async function staffList(now: Date, status?: string): Promise<StaffRequestWire[]> {
  const res = await rs
    .staffApp(clock(now))
    .inject({ method: 'GET', url: `/staff/requests${status === undefined ? '' : `?status=${status}`}` });
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body) as StaffRequestWire[];
}

async function staffRead(id: string, now: Date): Promise<StaffRequestWire | undefined> {
  return (await staffList(now)).find((r) => r.id === id);
}

/** Her queued notices on one request, oldest first, as the queue holds them. */
async function queued(id: string) {
  return db
    .select({
      key: scheduledNotifications.dedupeKey,
      status: scheduledNotifications.status,
      type: scheduledNotifications.type,
      title: scheduledNotifications.title,
      body: scheduledNotifications.body,
      link: scheduledNotifications.deepLinkPath,
    })
    .from(scheduledNotifications)
    .where(like(scheduledNotifications.dedupeKey, `staff-approve:${id}%`))
    .orderBy(asc(scheduledNotifications.dedupeKey));
}

const tick = (now: Date) => runRequestLapseOnce({ now, log: NO_LOG });

/** Every verb she and the school have, at `now`, each refused 409 with the clock's words, nothing written. */
async function everyVerbRefuses(id: string, now: Date, words: string): Promise<void> {
  const before = await rs.requestRow(id);
  const owner = rs.ownerApp(clock(now));
  const staff = rs.staffApp(clock(now));
  const roads: Array<[string, () => Promise<Res>]> = [
    ['her edit', () => rs.editRequest(id, { preferred_dates: [rs.LESSON_TIMES[1]] }, owner)],
    ['her yes', () => rs.confirm(id, { app: owner })],
    ['her withdraw', () => rs.withdraw(id, owner)],
    ['staff approve', () => rs.approveLesson(id, {}, { app: staff })],
    ['staff suggest', () => rs.counterLesson(id, {}, { app: staff })],
    ['staff decline', () => rs.deny(id, staff)],
  ];
  const wrong: string[] = [];
  for (const [name, road] of roads) {
    const res = await road();
    const e = res.statusCode === 409 ? error(res) : undefined;
    if (e?.code !== 'conflict' || e.message !== words) wrong.push(`${name}: ${res.statusCode} ${res.body}`);
  }
  assert.deepEqual(wrong, []);
  assert.deepEqual(await rs.requestRow(id), before, 'a refusal wrote something');
  assert.equal((await rs.testBookings()).length, 0);
}

describe('B1: a lesson request runs out at its reply_by', () => {
  test(
    'her read and the staff read agree on both sides of reply_by; ?status=submitted drops it at reply_by, unticked',
    SKIP_WHEN_NO_DB,
    async () => {
      const sent = await sendLesson();
      assert.equal(sent.reply_by, REPLY_BY.toISOString());
      assert.equal(sent.status, 'submitted');

      const before = at(REPLY_BY, -MINUTE);
      for (const wire of [await herRead(sent.id, before), await staffRead(sent.id, before)]) {
        assert.equal(wire?.status, 'submitted');
        assert.equal(wire?.closed_by, undefined);
        assert.equal(wire?.lapsed_at, undefined);
      }
      assert.ok((await staffList(before, 'submitted')).some((r) => r.id === sent.id));

      for (const wire of [await herRead(sent.id, REPLY_BY), await staffRead(sent.id, REPLY_BY)]) {
        assert.equal(wire?.status, 'cancelled');
        assert.equal(wire?.closed_by, 'clock');
        assert.equal(wire?.lapsed_at, REPLY_BY.toISOString());
        assert.equal(wire?.reply_by, REPLY_BY.toISOString());
      }
      assert.equal((await staffList(REPLY_BY, 'submitted')).some((r) => r.id === sent.id), false);
      assert.ok((await staffList(REPLY_BY, 'cancelled')).some((r) => r.id === sent.id));
      const hers = await rs.ownerApp(clock(REPLY_BY)).inject({ method: 'GET', url: '/requests?status=submitted' });
      assert.equal((JSON.parse(hers.body) as PendingRequestWire[]).some((r) => r.id === sent.id), false);
      // The database still says submitted: nothing has ticked.
      assert.equal((await rs.requestRow(sent.id))?.status, 'submitted');
    },
  );

  test('every verb refuses 409 with the clock\'s words, unticked and then ticked', SKIP_WHEN_NO_DB, async () => {
    const sent = await sendLesson();
    await everyVerbRefuses(sent.id, at(REPLY_BY, MINUTE), RAN_OUT);
    assert.deepEqual(await tick(at(REPLY_BY, 2 * MINUTE)), { scanned: 1, lapsed: 1, movesClosed: 0 });
    await everyVerbRefuses(sent.id, at(REPLY_BY, 3 * MINUTE), RAN_OUT);
  });
});

describe('B2: no clock, no lapse', () => {
  test('a request with no reply_by and her Board & Train never lapse, a month on', SKIP_WHEN_NO_DB, async () => {
    const planted = await rs.plantRequest({ category: 'private-lesson', staffPreference: 'any' });
    const bt = await rs.post(rs.ownerApp(), '/requests', {
      category: 'board-and-train',
      lead_dog_id: FIXTURE_IDS.dog1Id,
      preferred_dates: [...rs.BT_STARTS],
      length_weeks: 2,
    });
    assert.equal(bt.statusCode, 201, bt.body);
    const btWire = JSON.parse(bt.body) as PendingRequestWire;
    assert.equal(btWire.reply_by, undefined);
    const later = at(T0, 30 * 24 * HOUR);
    assert.deepEqual(await tick(later), { scanned: 0, lapsed: 0, movesClosed: 0 });
    for (const id of [planted, btWire.id]) {
      assert.equal((await herRead(id, later)).status, 'submitted');
      assert.equal((await rs.requestRow(id))?.status, 'submitted');
    }
  });
});

describe('B3: the tick records the lapse and tells her (row 10)', () => {
  test(
    "{lapsed: 1}; closed by the clock; lapsed_at is reply_by, not the tick's now; row 10 under staff-approve:<id>:1",
    SKIP_WHEN_NO_DB,
    async () => {
      const sent = await sendLesson();
      assert.deepEqual(await tick(at(REPLY_BY, -MINUTE)), { scanned: 0, lapsed: 0, movesClosed: 0 });
      assert.deepEqual(await tick(at(REPLY_BY, 7 * MINUTE)), { scanned: 1, lapsed: 1, movesClosed: 0 });
      const row = await rs.requestRow(sent.id);
      assert.equal(row?.status, 'cancelled');
      assert.equal(row?.closedBy, 'clock');
      assert.equal(new Date(row?.lapsedAt ?? '').toISOString(), REPLY_BY.toISOString());
      assert.deepEqual(await queued(sent.id), [
        {
          key: `staff-approve:${sent.id}:1`,
          status: 'pending',
          type: 'request-expired',
          title: 'No reply in time',
          body: "We didn't answer Waffles's lesson request in time. Tap to choose new times.",
          link: `/request-detail/private?id=${sent.id}`,
        },
      ]);
      // A second tick finds nothing: the row is closed.
      assert.deepEqual(await tick(at(REPLY_BY, 9 * MINUTE)), { scanned: 0, lapsed: 0, movesClosed: 0 });
    },
  );
});

describe('B4: who is told (L4 (b), Opus L3)', () => {
  test('a newer lesson request sharing a dog, sent after reply_by, silences row 10; one sent before does not', SKIP_WHEN_NO_DB, async () => {
    const quiet = await sendLesson();
    await sentAt(await sendLesson(at(REPLY_BY, MINUTE)), at(REPLY_BY, MINUTE));
    await tick(at(REPLY_BY, 2 * MINUTE));
    assert.equal((await rs.requestRow(quiet.id))?.closedBy, 'clock');
    assert.deepEqual(await queued(quiet.id), [], 'she already chose new times');

    await rs.clearRequestServiceRows();
    const told = await sendLesson();
    await sentAt(await sendLesson(at(REPLY_BY, -MINUTE)), at(REPLY_BY, -MINUTE));
    await tick(at(REPLY_BY, 2 * MINUTE));
    assert.equal((await queued(told.id)).length, 1, 'a request sent before it ran out is no answer to it');
  });

  test('a newer move does not silence row 10, and a move\'s own lapse is told despite a newer lesson request', SKIP_WHEN_NO_DB, async () => {
    const lessonId = await rs.plantBooking({
      category: 'private-lesson',
      dogIds: [FIXTURE_IDS.dog1Id],
      scheduledAt: '2026-06-10T20:00:00.000Z',
    });
    const lesson = await sendLesson();
    // Her move of the booked lesson, sent after the lesson request ran out (planted: the send is the move road's).
    const move = await plantMove(lessonId, { submittedAt: at(REPLY_BY, MINUTE), replyBy: at(REPLY_BY, 30 * MINUTE) });
    await tick(at(REPLY_BY, 2 * MINUTE));
    assert.equal((await queued(lesson.id)).length, 1, 'a move is not new times for the lapsed request');

    // The move runs out (REPLY_BY + 30 min), and after that she sends a new lesson request sharing
    // Waffles: it would silence a lesson request's row 10, never a move's row 14.
    await sentAt(await sendLesson(at(REPLY_BY, 40 * MINUTE)), at(REPLY_BY, 40 * MINUTE));
    assert.deepEqual(await tick(at(REPLY_BY, 41 * MINUTE)), { scanned: 1, lapsed: 1, movesClosed: 0 });
    const told = await queued(move);
    assert.equal(told.length, 1, "a move's lapse is always told");
    assert.equal(told[0]?.title, "Your lesson wasn't moved");
    assert.equal(
      told[0]?.body,
      "We didn't answer in time, so Waffles's lesson was not moved from Wed Jun 10, 3:00 PM.",
    );
  });
});

/**
 * `submitted_at` is the database's `now()` at the insert, and these tests run on an injected clock,
 * so a request's send instant is written to the one the test names.
 */
async function sentAt(wire: PendingRequestWire, when: Date): Promise<void> {
  await db
    .update(pendingRequests)
    .set({ submittedAt: when.toISOString() })
    .where(eq(pendingRequests.id, wire.id));
}

/** A move of `bookingId` as her send leaves it (the send is commit C's road): Rachel, $150, submitted. */
async function plantMove(
  bookingId: string,
  args: { submittedAt: Date; replyBy: Date; status?: 'submitted' | 'approved-awaiting-payment' },
): Promise<string> {
  const id = await rs.plantRequest({ category: 'private-lesson', staffPreference: FIXTURE_IDS.staffRachelId });
  await db
    .update(pendingRequests)
    .set({
      reschedulesBookingId: bookingId,
      movePriceCents: 15000,
      submittedAt: args.submittedAt.toISOString(),
      waitingSince: args.submittedAt.toISOString(),
      replyBy: args.replyBy.toISOString(),
      ...(args.status === 'approved-awaiting-payment'
        ? {
            status: 'approved-awaiting-payment' as const,
            counteredAt: args.submittedAt.toISOString(),
            approvedTrainerStaffId: FIXTURE_IDS.staffRachelId,
            approvedPriceCents: 15000,
            approvedScheduledAt: '2026-06-12T15:00:00.000Z',
            approvedLocation: 'fayetteville' as const,
          }
        : {}),
    })
    .where(eq(pendingRequests.id, id));
  return id;
}

describe('B5: the 48 hours, and her edit restarts them', () => {
  test('sent Fri 4:10 PM, it runs out Sun 4:10 PM; her edit Sat 9:00 AM moves it to Mon 9:00 AM', SKIP_WHEN_NO_DB, async () => {
    const fri = new Date('2026-05-22T21:10:00.000Z');
    const sent = await sendLesson(fri);
    assert.equal(sent.reply_by, '2026-05-24T21:10:00.000Z');
    const sat = new Date('2026-05-23T14:00:00.000Z');
    const edited = rs.answered(
      await rs.editRequest(sent.id, { preferred_dates: [rs.LESSON_TIMES[2]] }, rs.ownerApp(clock(sat))),
    );
    assert.equal(edited.reply_by, '2026-05-25T14:00:00.000Z');
    assert.equal(new Date((await rs.requestRow(sent.id))?.waitingSince ?? '').toISOString(), sat.toISOString());
    const sunLate = new Date('2026-05-24T21:11:00.000Z');
    assert.equal((await herRead(sent.id, sunLate)).status, 'submitted');
    assert.deepEqual(await tick(sunLate), { scanned: 0, lapsed: 0, movesClosed: 0 });
  });
});

describe('B6: PATCH {} stamps nothing (Fable M1)', () => {
  test('on a suggested lesson reply_by stays NULL and it never lapses; on a submitted one nothing moves', SKIP_WHEN_NO_DB, async () => {
    const sent = await sendLesson();
    const suggested = rs.answered(await rs.counterLesson(sent.id, {}, { app: rs.staffApp(clock(at(T0, HOUR))) }));
    assert.equal(suggested.reply_by, undefined, 'a suggestion on an ordinary lesson has no clock');
    const kept = rs.answered(await rs.editRequest(sent.id, {}, rs.ownerApp(clock(at(T0, 2 * HOUR)))));
    assert.equal(kept.status, 'approved-awaiting-payment');
    assert.equal(kept.reply_by, undefined);
    const month = at(T0, 30 * 24 * HOUR);
    assert.deepEqual(await tick(month), { scanned: 0, lapsed: 0, movesClosed: 0 });
    assert.equal((await herRead(sent.id, month)).status, 'approved-awaiting-payment');

    const other = await sendLesson(at(T0, HOUR));
    const rowBefore = await rs.requestRow(other.id);
    const overdueBefore = (await staffRead(other.id, at(T0, 14 * HOUR)))?.overdue;
    rs.answered(await rs.editRequest(other.id, {}, rs.ownerApp(clock(at(T0, 3 * HOUR)))));
    const rowAfter = await rs.requestRow(other.id);
    assert.equal(rowAfter?.replyBy, rowBefore?.replyBy);
    assert.equal(rowAfter?.waitingSince, rowBefore?.waitingSince);
    assert.deepEqual((await staffRead(other.id, at(T0, 14 * HOUR)))?.overdue, overdueBefore);
    assert.deepEqual(overdueBefore, { kind: 'waited', hours: 12 });
  });
});

describe('B7 (reply_by half): the expiry hours are read at her send', () => {
  test('msg.request_expiry_hours set to 24: her send closes 24 hours on', SKIP_WHEN_NO_DB, async () => {
    // The settings PATCH is B7's other half (staff-requests-overdue.test.ts); here the stored value.
    await db.execute(sql`UPDATE messaging_settings SET request_expiry_hours = 24`);
    try {
      const sent = await sendLesson();
      assert.equal(sent.reply_by, at(T0, 24 * HOUR).toISOString());
    } finally {
      await db.execute(sql`UPDATE messaging_settings SET request_expiry_hours = 48`);
    }
  });
});

describe('B8: the staff read of a lapsed, unticked request carries no address', () => {
  test('her lesson at home: staff see the address before reply_by, and not after it, before any tick', SKIP_WHEN_NO_DB, async () => {
    const sent = await sendLesson(T0, { lesson_setting: 'home', lesson_address: rs.WILSON_PARK });
    assert.ok((await staffRead(sent.id, at(REPLY_BY, -MINUTE)))?.lesson_address !== undefined);
    const after = await staffRead(sent.id, at(REPLY_BY, MINUTE));
    assert.equal(after?.status, 'cancelled');
    assert.equal(after?.lesson_address, undefined);
    assert.deepEqual((await herRead(sent.id, at(REPLY_BY, MINUTE))).lesson_address, rs.WILSON_PARK);
    const [row] = await db
      .select({ status: pendingRequests.status })
      .from(pendingRequests)
      .where(and(eq(pendingRequests.id, sent.id)));
    assert.equal(row?.status, 'submitted', 'unticked');
  });
});

// O-REQ-EDIT-ORDER (wire 9.3.0-pre.17; designs/req-edit-order.md Revision 3 §4 B13 and B17): the clock
// is asked before the `revision` a verb was opened on, so a request that ran out says so in one
// sentence, before the tick and after it. The design's Mon Dec 28, 9:00 AM is the fixture clock here.
const stale = (id: string, verb: 'deny' | 'counter', now: Date, body: Record<string, unknown>) =>
  rs.post(rs.staffApp(clock(now)), `/staff/requests/${id}/${verb}`, body);

/** 409 `conflict`, in the clock's words, with no details. */
function ranOut(res: Res, words: string): void {
  assert.equal(res.statusCode, 409, res.body);
  assert.deepEqual(error(res), { code: 'conflict', message: words });
}

describe('edit order B13: a stale decline of a request that ran out', () => {
  test('the same ran-out 409 before the tick and after it; the tick moves revision to 1; no notice by either decline', SKIP_WHEN_NO_DB, async () => {
    const sent = await sendLesson();
    assert.equal(sent.revision, 0);
    const late = at(REPLY_BY, 30_000);
    ranOut(await stale(sent.id, 'deny', late, { revision: 0 }), RAN_OUT);
    assert.deepEqual(await queued(sent.id), []);

    assert.deepEqual(await tick(late), { scanned: 1, lapsed: 1, movesClosed: 0 });
    const read = await staffRead(sent.id, late);
    assert.deepEqual([read?.revision, read?.status, read?.closed_by], [1, 'cancelled', 'clock']);
    const told = await queued(sent.id);
    assert.deepEqual(told.map((r) => r.type), ['request-expired'], "the tick's own notice");

    ranOut(await stale(sent.id, 'deny', late, { revision: 0 }), RAN_OUT);
    assert.deepEqual(await queued(sent.id), told, 'a decline queued a notice');
  });

  // §1.2's order is the same on the two routes B13 and B17 do not drive.
  for (const [name, verb] of [
    ['approve', (id: string, now: Date) => rs.approveLesson(id, { revision: 0 }, { app: rs.staffApp(clock(now)) })],
    ['edit of hers', (id: string, now: Date) => rs.editRequest(id, { revision: 0, notes: { joint: 'Late' } }, rs.ownerApp(clock(now)))],
  ] as const) {
    test(`a stale ${name} reads it too, before the tick and after it, and nothing is booked`, SKIP_WHEN_NO_DB, async () => {
      const sent = await sendLesson();
      const late = at(REPLY_BY, 30_000);
      ranOut(await verb(sent.id, late), RAN_OUT);
      assert.deepEqual(await tick(late), { scanned: 1, lapsed: 1, movesClosed: 0 });
      assert.equal((await staffRead(sent.id, late))?.revision, 1);
      ranOut(await verb(sent.id, late), RAN_OUT);
      assert.deepEqual(await rs.testBookings(), []);
    });
  }
});

describe('edit order B17: a suggestion on a move that runs out', () => {
  test("the desk's change and her yes both read the ran-out 409; after the tick the change still does, at revision 2", SKIP_WHEN_NO_DB, async () => {
    const lessonId = await rs.plantBooking({
      category: 'private-lesson',
      dogIds: [FIXTURE_IDS.dog1Id],
      scheduledAt: '2026-06-10T20:00:00.000Z',
    });
    const move = await sendLesson(T0, { focus: undefined, reschedules_booking_id: lessonId });
    const terms = {
      scheduled_at: '2026-05-20T15:00:00.000Z',
      location: 'fayetteville',
      trainer_staff_id: FIXTURE_IDS.staffRachelId,
    };
    const suggested = rs.answered(
      await stale(move.id, 'counter', at(T0, HOUR), { ...terms, revision: 0 }),
    );
    assert.equal(suggested.revision, 1);
    assert.equal(suggested.reply_by, terms.scheduled_at);

    const late = at(new Date(terms.scheduled_at), 30_000);
    const words = 'This request ran out at Wed May 20, 10:00 AM and is closed.';
    const change = { ...terms, scheduled_at: rs.SUGGESTED_TIME, revision: 1 };
    ranOut(await stale(move.id, 'counter', late, change), words);
    ranOut(
      await rs.confirm(move.id, {
        app: rs.ownerApp(clock(late)),
        payload: { countered_at: suggested.countered_at },
      }),
      words,
    );
    assert.deepEqual(await tick(late), { scanned: 1, lapsed: 1, movesClosed: 0 });
    assert.equal((await staffRead(move.id, late))?.revision, 2);
    ranOut(await stale(move.id, 'counter', late, change), words);
  });
});
