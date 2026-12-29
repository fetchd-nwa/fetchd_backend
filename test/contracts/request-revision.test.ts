import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { eq, like } from 'drizzle-orm';
import type {
  ApiErrorEnvelope,
  PendingRequestWire,
  PostRequestsConfirmResponse,
  StaffRequestWire,
} from '../../src/contracts/wire.js';
import { db } from '../../src/db/client.js';
import { bookings, scheduledNotifications } from '../../src/db/schema/schema.js';
import { runRequestLapseOnce } from '../../src/workers/requestLapse.js';
import { FIXTURE_IDS, FIXTURE_TODAY } from './_fixture.js';
import { SKIP_WHEN_NO_DB, registerFixtureHooks, registerRequestServicesOn } from './_harness.js';
import * as rs from './_requestServices.js';
import { postBoardTrain, staffServiceApp } from './_staffServiceBook.js';

/**
 * A request's `revision` (O-REQ-EDIT-ORDER; wire 9.3.0-pre.19; designs/req-edit-order.md Revision 3
 * §1.2 and §4, pins B1, B2, B12 and B14). It moves when what a person decides on moves: what she
 * asked, the school's answer, or the status; bookkeeping no reader decides on does not. A verb or an
 * edit that names another is 409 `stale_revision`, and nothing is written.
 *
 * The design's Mon Dec 28, 9:00 AM is the fixture clock here (Tue 19 May 2026, noon Chicago); her
 * times are Sat Jun 6, 10:00 AM and 2:00 PM, and Sun Jun 7, 10:00 AM.
 */

registerFixtureHooks();
registerRequestServicesOn();
afterEach(rs.clearRequestServiceRows);

const HOUR = 3_600_000;
const MINUTE = 60_000;
const T0 = FIXTURE_TODAY;
const at = (base: Date, ms: number): Date => new Date(base.getTime() + ms);
const clock = (d: Date) => (): Date => d;
const RACHEL = FIXTURE_IDS.staffRachelId;
const WAFFLES = FIXTURE_IDS.dog1Id;
const NO_LOG = { info: () => undefined, warn: () => undefined, error: () => undefined };
const tick = (now: Date) => runRequestLapseOnce({ now, log: NO_LOG });
/** The lesson she moves: Wed Jun 10, 3:00 PM. */
const LESSON_AT = '2026-06-10T20:00:00.000Z';
/** Thu Jun 4, 4:00 PM: a second desk's own suggestion, not one of hers. */
const OTHER_TIME = '2026-06-04T21:00:00.000Z';

type Res = { statusCode: number; body: string };
const error = (res: Res) => (JSON.parse(res.body) as ApiErrorEnvelope).error;

function changed(res: Res, details: Record<string, unknown>): void {
  assert.equal(res.statusCode, 409, res.body);
  assert.deepEqual(error(res), {
    code: 'stale_revision',
    message: 'This request changed after you opened it, so nothing was done. Read it again.',
    details: { kind: 'request_changed', ...details },
  });
}

/** Her request, sent through her app at `now`. */
async function send(now: Date = T0, over: Record<string, unknown> = {}): Promise<PendingRequestWire> {
  const res = await rs.post(rs.ownerApp(clock(now)), '/requests', {
    category: 'private-lesson',
    lead_dog_id: WAFFLES,
    preferred_dates: [...rs.LESSON_TIMES],
    focus: { staff_preference: RACHEL },
    ...over,
  });
  assert.equal(res.statusCode, 201, res.body);
  return JSON.parse(res.body) as PendingRequestWire;
}

const sendBoardTrain = () =>
  send(T0, { category: 'board-and-train', preferred_dates: [...rs.BT_STARTS], length_weeks: 2 });

/** Her move of a booked lesson of Waffles's with Rachel, and that lesson. */
async function sendMove(now: Date = T0): Promise<{ move: PendingRequestWire; lessonId: string }> {
  const lessonId = await rs.plantBooking({
    category: 'private-lesson',
    dogIds: [WAFFLES],
    scheduledAt: LESSON_AT,
  });
  const move = await send(now, { focus: undefined, reschedules_booking_id: lessonId });
  return { move, lessonId };
}

/** A Board & Train the school set up for her, on its own dates. */
async function schoolSetsUp(): Promise<PendingRequestWire> {
  const res = await postBoardTrain(staffServiceApp().app, FIXTURE_IDS.ownerId, {
    dog_id: WAFFLES,
    dropoff_at: rs.BT_STARTS[0],
    pickup_at: rs.BT_PICKUP,
    trainer_staff_id: RACHEL,
  });
  assert.equal(res.statusCode, 201, res.body);
  return JSON.parse(res.body) as PendingRequestWire;
}

const staffDeny = (id: string, body: Record<string, unknown> = {}, now: Date = T0) =>
  rs.post(rs.staffApp(clock(now)), `/staff/requests/${id}/deny`, body);

const lessonGoneUnder = (lessonId: string) =>
  db
    .update(bookings)
    .set({ status: 'cancelled', cancelledBy: 'owner', cancelledAt: T0.toISOString() })
    .where(eq(bookings.id, lessonId));

async function stored(id: string): Promise<number> {
  const row = await rs.requestRow(id);
  assert.ok(row, `no request ${id}`);
  return row.revision;
}

/** The three reads of one request at `now`, each with its `revision`. */
async function reads(id: string, now: Date = T0): Promise<(number | undefined)[]> {
  const owner = rs.ownerApp(clock(now));
  const one = await owner.inject({ method: 'GET', url: `/requests/${id}` });
  const list = await owner.inject({ method: 'GET', url: '/requests' });
  const desk = await rs.staffApp(clock(now)).inject({ method: 'GET', url: '/staff/requests' });
  for (const res of [one, list, desk]) assert.equal(res.statusCode, 200, res.body);
  return [
    (JSON.parse(one.body) as PendingRequestWire).revision,
    (JSON.parse(list.body) as PendingRequestWire[]).find((r) => r.id === id)?.revision,
    (JSON.parse(desk.body) as StaffRequestWire[]).find((r) => r.id === id)?.revision,
  ];
}

describe('B1: an older save landing last', () => {
  test('save B lands; save A, sent before it and arriving after, is 409 and the row keeps B', SKIP_WHEN_NO_DB, async () => {
    const sent = await send();
    assert.equal(sent.revision, 0);
    const saveB = rs.answered(
      await rs.editRequest(sent.id, { revision: 0, preferred_dates: [rs.LESSON_TIMES[1]] }),
    );
    assert.ok(saveB.revision > 0);
    const before = await rs.requestRow(sent.id);
    changed(await rs.editRequest(sent.id, { revision: 0, preferred_dates: [rs.LESSON_TIMES[2]] }), {
      revision: saveB.revision,
      status: 'submitted',
    });
    assert.deepEqual(await rs.requestRow(sent.id), before);
    assert.deepEqual(rs.answered(await rs.editRequest(sent.id, {})).preferred_dates, [rs.LESSON_TIMES[1]]);
  });
});

/**
 * One road of B2: `plant` leaves the request, `act` runs the road and answers the request as the
 * verb gave it (or nothing, when the road answers something else). `by` is how far it moves.
 */
interface Road {
  name: string;
  plant: () => Promise<{ id: string; lessonId?: string }>;
  act: (r: { id: string; revision: number; lessonId?: string }) => Promise<PendingRequestWire | void>;
  by: number;
  /** The clock of the reads after it. */
  readAt?: Date;
}

const lesson = async () => ({ id: (await send()).id });
const boardTrain = async () => ({ id: (await sendBoardTrain()).id });
const suggestedLesson = async () => {
  const { id } = await send();
  rs.answered(await rs.counterLesson(id));
  return { id };
};
const movePlanted = async () => {
  const { move, lessonId } = await sendMove();
  return { id: move.id, lessonId };
};
const REPLY_BY = at(T0, 48 * HOUR);

/** Her yes to what waits on `id`, as her app sends it. */
async function yes(id: string): Promise<PendingRequestWire> {
  const read = await rs.ownerApp().inject({ method: 'GET', url: `/requests/${id}` });
  const { countered_at } = rs.answered(read);
  const res = await rs.confirm(id, { payload: countered_at === undefined ? {} : { countered_at } });
  assert.equal(res.statusCode, 200, res.body);
  return (JSON.parse(res.body) as PostRequestsConfirmResponse).request;
}

const MOVES: Road[] = [
  { name: 'her PATCH of her times only (the clock, and the times)', plant: lesson, by: 2,
    act: async ({ id }) => rs.answered(await rs.editRequest(id, { preferred_dates: [rs.LESSON_TIMES[1]] })) },
  { name: 'her PATCH of a note', plant: lesson, by: 1,
    act: async ({ id }) => rs.answered(await rs.editRequest(id, { notes: { joint: 'Gate code 4412' } })) },
  { name: 'her PATCH of equal values (notes)', by: 1,
    plant: async () => ({ id: (await send(T0, { notes: { joint: 'Same' } })).id }),
    act: async ({ id }) => rs.answered(await rs.editRequest(id, { notes: { joint: 'Same' } })) },
  { name: 'her PATCH of equal values (her times)', plant: lesson, by: 2,
    act: async ({ id }) => rs.answered(await rs.editRequest(id, { preferred_dates: [...rs.LESSON_TIMES] })) },
  { name: 'PATCH {notes: {}} on New (the clock restarts)', plant: lesson, by: 1,
    act: async ({ id }) => rs.answered(await rs.editRequest(id, { notes: {} })) },
  { name: 'PATCH {focus: {}} on New (the clock restarts)', plant: lesson, by: 1,
    act: async ({ id }) => rs.answered(await rs.editRequest(id, { focus: {} })) },
  { name: 'her PATCH of her times on a suggestion (it is cleared too)', plant: suggestedLesson, by: 3,
    act: async ({ id }) => rs.answered(await rs.editRequest(id, { preferred_dates: [rs.LESSON_TIMES[1]] })) },
  { name: 'a suggestion', plant: lesson, by: 1,
    act: async ({ id }) => rs.answered(await rs.counterLesson(id)) },
  { name: 'a changed suggestion', plant: suggestedLesson, by: 1,
    act: async ({ id }) => rs.answered(await rs.counterLesson(id, { scheduled_at: OTHER_TIME })) },
  { name: 'the approve of a lesson', plant: lesson, by: 1,
    act: async ({ id }) => rs.answered(await rs.approveLesson(id)) },
  { name: 'the approve of a Board & Train', plant: boardTrain, by: 1,
    act: async ({ id }) => rs.answered(await rs.approveBoardTrain(id)) },
  { name: 'the approve of a Board & Train again, after her edit', by: 1,
    plant: async () => {
      const { id } = await boardTrain();
      rs.answered(await rs.counterBoardTrain(id));
      rs.answered(await rs.editRequest(id, { notes: { joint: 'Other dates please' } }));
      return { id };
    },
    act: async ({ id }) => rs.answered(await rs.approveBoardTrain(id)) },
  { name: 'a decline', plant: lesson, by: 1, act: async ({ id }) => rs.answered(await staffDeny(id)) },
  { name: 'a take-back', plant: suggestedLesson, by: 1, act: async ({ id }) => rs.answered(await staffDeny(id)) },
  { name: 'her withdraw', plant: lesson, by: 1, act: async ({ id }) => rs.answered(await rs.withdraw(id)) },
  { name: 'her yes to a suggested lesson', plant: suggestedLesson, by: 1, act: ({ id }) => yes(id) },
  { name: 'her yes to an approved Board & Train', by: 1,
    plant: async () => {
      const { id } = await boardTrain();
      rs.answered(await rs.approveBoardTrain(id));
      return { id };
    },
    act: ({ id }) => yes(id) },
  { name: "a move's accept", plant: movePlanted, by: 1,
    act: async ({ id }) => rs.answered(await rs.approveLesson(id)) },
  { name: 'her yes to a suggested move', by: 1,
    plant: async () => {
      const planted = await movePlanted();
      rs.answered(await rs.counterLesson(planted.id));
      return planted;
    },
    act: ({ id }) => yes(id) },
  { name: "the tick's lapse", plant: lesson, by: 1, readAt: at(REPLY_BY, MINUTE),
    act: async () => {
      assert.equal((await tick(at(REPLY_BY, MINUTE))).lapsed, 1);
    } },
  { name: "a lesson's cancel closing its move", plant: movePlanted, by: 1,
    act: async ({ lessonId }) => {
      const res = await rs.post(rs.ownerApp(), `/bookings/${lessonId}/cancel`, {});
      assert.equal(res.statusCode, 200, res.body);
    } },
  { name: 'her new send closing an expired move, unticked', plant: movePlanted, by: 1, readAt: at(REPLY_BY, MINUTE),
    act: async ({ lessonId }) => {
      await send(at(REPLY_BY, MINUTE), { focus: undefined, reschedules_booking_id: lessonId });
    } },
  { name: 'the decline of a move whose lesson is gone', by: 1,
    plant: async () => {
      const planted = await movePlanted();
      await lessonGoneUnder(planted.lessonId);
      return planted;
    },
    act: async ({ id }) => rs.answered(await staffDeny(id)) },
];

/** A refusal with `status` and `code`, answering nothing. */
async function refusal(road: Promise<Res>, status: number, code: string): Promise<void> {
  const res = await road;
  assert.equal(res.statusCode, status, res.body);
  assert.equal(error(res).code, code, res.body);
}

const STAYS: Road[] = [
  { name: 'PATCH {}', plant: lesson, by: 0, act: async ({ id }) => rs.answered(await rs.editRequest(id, {})) },
  { name: 'PATCH {revision}, five minutes on: her clock is not restarted either', plant: lesson, by: 0,
    act: async ({ id, revision }) => {
      const before = await rs.requestRow(id);
      const wire = rs.answered(await rs.editRequest(id, { revision }, rs.ownerApp(clock(at(T0, 5 * MINUTE)))));
      const row = await rs.requestRow(id);
      assert.deepEqual([row?.replyBy, row?.waitingSince], [before?.replyBy, before?.waitingSince]);
      return wire;
    } },
  { name: 'an approve that bounces 422', plant: lesson, by: 0,
    act: async ({ id, revision }) =>
      refusal(rs.approveLesson(id, { revision, scheduled_at: OTHER_TIME }), 422, 'invalid_payload') },
  { name: 'a stale edit', plant: suggestedLesson, by: 0,
    act: async ({ id }) =>
      refusal(rs.editRequest(id, { revision: 0, notes: { joint: 'Late' } }), 409, 'stale_revision') },
  { name: 'a stale approve', plant: suggestedLesson, by: 0,
    act: async ({ id }) => refusal(rs.approveLesson(id, { revision: 0 }), 409, 'stale_revision') },
  { name: 'a stale suggestion', plant: suggestedLesson, by: 0,
    act: async ({ id }) => refusal(rs.counterLesson(id, { revision: 0 }), 409, 'stale_revision') },
  { name: 'a stale decline', plant: suggestedLesson, by: 0,
    act: async ({ id }) => refusal(staffDeny(id, { revision: 0 }), 409, 'stale_revision') },
  { name: 'the late mark appearing', plant: lesson, by: 0, readAt: at(T0, 13 * HOUR),
    act: async ({ id }) => {
      const res = await rs.staffApp(clock(at(T0, 13 * HOUR))).inject({ method: 'GET', url: '/staff/requests' });
      const row = (JSON.parse(res.body) as StaffRequestWire[]).find((r) => r.id === id);
      assert.deepEqual(row?.overdue, { kind: 'waited', hours: 12 });
    } },
];

describe('B2: what moves a request, and what does not', () => {
  for (const road of [...MOVES, ...STAYS]) {
    test(`${road.name}: ${road.by === 0 ? 'stays' : `moves it by ${road.by}`}`, SKIP_WHEN_NO_DB, async () => {
      const planted = await road.plant();
      const before = await stored(planted.id);
      const wire = await road.act({ ...planted, revision: before });
      const after = await stored(planted.id);
      assert.equal(after - before, road.by, `${before} became ${after}`);
      if (wire !== undefined) assert.equal(wire.revision, after, "the verb's own answer");
      assert.deepEqual(await reads(planted.id, road.readAt), [after, after, after], 'her two reads and the desk\'s');
    });
  }

  test('a request she sends is at 0; one the school sets up already holds its suggestion: 1', SKIP_WHEN_NO_DB, async () => {
    const hers = await send();
    assert.equal(hers.revision, 0);
    assert.equal(await stored(hers.id), 0);
    const schools = await schoolSetsUp();
    assert.equal(schools.revision, 1);
    assert.equal(await stored(schools.id), 1);
  });
});

/** The house's race count (DECISIONS 751): one lucky serial order cannot pass it. */
const ROUNDS = 60;

describe('B12: two desks at the same instant, on two connections', () => {
  /** The answers queued to her about one request. */
  const told = (id: string) =>
    db
      .select({ type: scheduledNotifications.type, body: scheduledNotifications.body })
      .from(scheduledNotifications)
      .where(like(scheduledNotifications.dedupeKey, `staff-approve:${id}:%`));

  /** What went wrong in one round, or undefined. */
  async function round(check: () => Promise<void>): Promise<string | undefined> {
    try {
      await check();
      return undefined;
    } catch (err) {
      return (err as Error).message.split('\n')[0];
    }
  }

  async function sixty(check: () => Promise<void>): Promise<void> {
    const wrong = new Map<string, number>();
    let red = 0;
    for (let n = 0; n < ROUNDS; n += 1) {
      const said = await round(check);
      if (said === undefined) continue;
      red += 1;
      wrong.set(said, (wrong.get(said) ?? 0) + 1);
    }
    const tally = [...wrong].map(([said, count]) => `${count} x ${said}`).join('; ');
    assert.equal(red, 0, `${red} of ${ROUNDS} rounds red: ${tally}`);
  }

  test('(a) two suggestions on one revision: one 200, one stale 409, the 200\'s terms and its one notice', SKIP_WHEN_NO_DB, async () => {
    const amber = rs.staffApp(undefined, rs.AMBER);
    const shanthi = rs.staffApp();
    await sixty(async () => {
      const id = await rs.plantRequest({ category: 'private-lesson' });
      const [a, b] = await Promise.all([
        rs.counterLesson(id, { revision: 0 }, { app: amber }),
        rs.counterLesson(id, { revision: 0, scheduled_at: OTHER_TIME }, { app: shanthi }),
      ]);
      assert.deepEqual([a.statusCode, b.statusCode].sort(), [200, 409], `answered ${a.statusCode} and ${b.statusCode}`);
      const [won, lost] = a.statusCode === 200 ? [a, b] : [b, a];
      changed(lost, { revision: 1, status: 'approved-awaiting-payment' });
      const wire = rs.answered(won);
      const row = await rs.requestRow(id);
      assert.equal(new Date(row?.approvedScheduledAt ?? '').toISOString(), wire.approved_scheduled_at);
      assert.equal(row?.approvedByStaffId, wire.approved_by_staff_id);
      const notices = await told(id);
      assert.equal(notices.length, 1);
      assert.match(
        notices[0]?.body ?? '',
        wire.approved_scheduled_at === OTHER_TIME ? /Thu Jun 4, 4:00 PM/ : /Fri Jun 5, 4:00 PM/,
      );
    });
  });

  test("(b) a decline against a suggestion: one 200, one stale 409, the winner's row and its one notice", SKIP_WHEN_NO_DB, async () => {
    const amber = rs.staffApp(undefined, rs.AMBER);
    const shanthi = rs.staffApp();
    await sixty(async () => {
      const id = await rs.plantRequest({ category: 'private-lesson' });
      const [declined, suggested] = await Promise.all([
        rs.post(shanthi, `/staff/requests/${id}/deny`, { revision: 0, reason: 'Fully booked then' }),
        rs.counterLesson(id, { revision: 0 }, { app: amber }),
      ]);
      assert.deepEqual(
        [declined.statusCode, suggested.statusCode].sort(),
        [200, 409],
        `the decline answered ${declined.statusCode}, the suggestion ${suggested.statusCode}`,
      );
      const row = await rs.requestRow(id);
      const types = (await told(id)).map((n) => n.type);
      if (declined.statusCode === 200) {
        changed(suggested, { revision: 1, status: 'cancelled', closed_by: 'school' });
        assert.deepEqual([row?.status, row?.closedBy, row?.approvedScheduledAt], ['cancelled', 'school', null]);
        assert.deepEqual(types, ['request-declined']);
      } else {
        changed(declined, { revision: 1, status: 'approved-awaiting-payment' });
        assert.equal(row?.status, 'approved-awaiting-payment');
        assert.equal(new Date(row?.approvedScheduledAt ?? '').toISOString(), rs.SUGGESTED_TIME);
        assert.deepEqual(types, ['request-approved']);
      }
    });
  });
});

describe('B14: her edit restarts the 48 hours, and `revision` alone does not', () => {
  test("the approve of her old time is 409 and books nothing; PATCH {revision} five minutes on leaves her clock", SKIP_WHEN_NO_DB, async () => {
    const sent = await send();
    assert.equal(sent.reply_by, at(T0, 48 * HOUR).toISOString());
    // The design's Tue 8:00 PM, 35 hours after her send.
    const edit = at(T0, 35 * HOUR);
    const edited = rs.answered(
      await rs.editRequest(sent.id, { preferred_dates: [rs.LESSON_TIMES[1]] }, rs.ownerApp(clock(edit))),
    );
    assert.equal(edited.reply_by, at(edit, 48 * HOUR).toISOString());
    assert.ok(edited.revision > 0);
    changed(
      await rs.approveLesson(sent.id, { revision: 0 }, { app: rs.staffApp(clock(at(edit, MINUTE))) }),
      { revision: edited.revision, status: 'submitted' },
    );
    assert.deepEqual(await rs.testBookings(), []);

    const before = await rs.requestRow(sent.id);
    const same = rs.answered(
      await rs.editRequest(sent.id, { revision: edited.revision }, rs.ownerApp(clock(at(edit, 5 * MINUTE)))),
    );
    assert.equal(same.reply_by, edited.reply_by);
    assert.equal(same.revision, edited.revision);
    assert.deepEqual(await rs.requestRow(sent.id), before);
  });

  test('on a Board & Train the school set up, with no dates of hers, PATCH {revision} is 200, not 422', SKIP_WHEN_NO_DB, async () => {
    const setUp = await schoolSetsUp();
    assert.deepEqual(setUp.preferred_dates, []);
    assert.equal(setUp.revision, 1);
    const same = rs.answered(await rs.editRequest(setUp.id, { revision: setUp.revision }));
    assert.deepEqual(same, setUp);
  });
});

// §1.2's order on every route that takes `revision`: B7 case 2 and B15 pin the approve and the decline.
describe('a request that changed and closed says it changed, on all four routes', () => {
  const VERBS: [string, (id: string, revision: number) => Promise<Res>][] = [
    ['her edit', async (id, revision) => rs.editRequest(id, { revision, notes: { joint: 'Late' } })],
    ['the approve', async (id, revision) => rs.approveLesson(id, { revision })],
    ['the suggestion', async (id, revision) => rs.counterLesson(id, { revision })],
    ['the decline', async (id, revision) => staffDeny(id, { revision })],
  ];
  for (const [name, verb] of VERBS) {
    test(`${name} opened before the school declined it is stale_revision; opened after, the state's conflict`, SKIP_WHEN_NO_DB, async () => {
      const { id } = await send();
      assert.equal(rs.answered(await staffDeny(id, { revision: 0 })).revision, 1);
      const before = await rs.requestRow(id);
      changed(await verb(id, 0), { revision: 1, status: 'cancelled', closed_by: 'school' });
      const closed = await verb(id, 1);
      assert.equal(closed.statusCode, 409, closed.body);
      assert.equal(error(closed).code, 'conflict');
      assert.deepEqual(await rs.requestRow(id), before);
    });
  }
});
