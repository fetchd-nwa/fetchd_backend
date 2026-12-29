import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import type { Principal } from '../../src/auth/principal.js';
import type {
  BookingWire,
  PostBookingsResponse,
  PostRequestsConfirmResponse,
  PostStaffBookingsRebookResponse,
  PostStaffOwnerBookingOrdersResponse,
} from '../../src/contracts/wire.js';
import { restoreDaySeeds } from './_dayFixture.js';
import { FIXTURE_IDS } from './_fixture.js';
import { SKIP_WHEN_NO_DB, registerFixtureHooks, registerRequestServicesOn } from './_harness.js';
import * as rs from './_requestServices.js';
import {
  DAY,
  L2_ENDS,
  clearFill,
  dayPart,
  fillCell,
  forgetFiller,
  herOrder,
  newKey,
  ok,
  plantFamily,
  rebook,
  removeLeftoverFamilies,
  removePlantedFamilies,
  stampsOf,
  staffBookApp,
  staffCreate,
  type Family,
} from './_staffBookFixture.js';
import { lessonBody, postLesson, staffServiceApp } from './_staffServiceBook.js';
import {
  AMBER,
  DONAVAN,
  SHANTHI,
  clearSeen,
  look,
  lookedJustNow,
  madeBy,
  newFor,
} from './_staffSeen.js';

/**
 * O-PORTAL-BADGES M1 (designs/o-portal-badges.md §3.2, §6 R1-R8): `bookings.made_by_staff_id`, the
 * staffer whose act inserted the row, on every road that inserts one; NULL when a family's act did.
 * Each road runs through its own route, and each result is read twice: the stored stamp, and whose
 * bell calls the booking new. The money these roads move is their own suites', run unedited.
 */

// First: a crashed earlier run's families would refuse the fixture's re-seed (their signatures).
before(removeLeftoverFamilies);
registerFixtureHooks();
registerRequestServicesOn();
beforeEach(lookedJustNow);
afterEach(async () => {
  await clearSeen();
  await clearFill();
  await removePlantedFamilies();
  forgetFiller();
  await rs.clearRequestServiceRows();
});
after(restoreDaySeeds);

const B = 'bentonville';
const NOBODY = [0, 0, 0];

/** The Hendersons, with Biscuit and credits enough at Bentonville day care. */
async function hendersons(): Promise<Family> {
  const family = await plantFamily({ name: 'The Hendersons', dogNames: ['Biscuit'] });
  await family.lot({ credits: 6, expiresAt: L2_ENDS });
  return family;
}

const partOn = (family: Family, dates: readonly string[]) =>
  dayPart({ dogs: family.dogIds, dates, category: 'day-care' });

/** The staffer's order for `family`, its session ids. */
async function staffOrder(
  staff: Principal,
  family: Family,
  dates: readonly string[],
  over: Record<string, unknown> = {},
): Promise<string[]> {
  const res = await staffCreate(staffBookApp(staff).app, family.ownerId, {
    parts: [partOn(family, dates)],
    ...over,
  });
  return ok<PostStaffOwnerBookingOrdersResponse>(res, 201).sessions.map((s) => s.id);
}

/** The staffer changes `bookingId` to `date`: the new session's id. */
async function change(
  staff: Principal,
  bookingId: string,
  part: ReturnType<typeof dayPart>,
): Promise<string> {
  const res = await rebook(staffBookApp(staff).app, bookingId, { part });
  const [session] = ok<PostStaffBookingsRebookResponse>(res).sessions;
  assert.ok(session !== undefined);
  return session.id;
}

/** Whose bell calls something new, over both campuses: Amber's, Shanthi's and Donavan's. */
async function newForEach(): Promise<Record<'amber' | 'shanthi' | 'donavan', unknown>> {
  return {
    amber: (await newFor(AMBER)).all,
    shanthi: (await newFor(SHANTHI)).all,
    donavan: (await newFor(DONAVAN)).all,
  };
}

/** The one booking a request road made for the fixture family. */
async function onlyBooking(but: readonly string[] = []): Promise<string> {
  const made = (await rs.testBookings()).filter((b) => !but.includes(b.id));
  assert.equal(made.length, 1, 'one booking made');
  return made[0]?.id as string;
}

describe('a staffer’s act: stamped with that staffer, new to everyone else', () => {
  test('R1 Amber books two days for a family: every row is Amber’s', SKIP_WHEN_NO_DB, async () => {
    const family = await hendersons();
    const sessions = await staffOrder(AMBER, family, [DAY.TUE_8, DAY.WED_9]);
    assert.equal(sessions.length, 2);
    for (const id of sessions) {
      assert.deepEqual(await madeBy(id), { madeBy: AMBER.staffId, bookedBy: AMBER.staffId });
    }
    assert.deepEqual(await newForEach(), { amber: NOBODY, shanthi: [1, 0, 0], donavan: [1, 0, 0] });
  });

  test(
    'R1 booked over a full day’s cap, and changed on that same day: Amber’s, then the changer’s',
    SKIP_WHEN_NO_DB,
    async () => {
      await fillCell(B, DAY.WED_9, 15, { category: 'day-school' });
      await lookedJustNow();
      const family = await plantFamily({ name: 'The Hills', dogNames: ['Clover'] });
      await family.lot({ credits: 2, expiresAt: L2_ENDS, mode: 'school' });
      const school = (over: Partial<Parameters<typeof dayPart>[0]> = {}) =>
        dayPart({ dogs: family.dogIds, dates: [DAY.WED_9], category: 'day-school', ...over });
      const booked = ok<PostStaffOwnerBookingOrdersResponse>(
        await staffCreate(staffBookApp(AMBER).app, family.ownerId, {
          parts: [school()],
          override_capacity: [{ location: B, date: DAY.WED_9 }],
        }),
        201,
      );
      const first = booked.sessions[0]?.id as string;
      assert.equal((await stampsOf(first)).over, true, 'booked over the cap');
      assert.deepEqual(await madeBy(first), { madeBy: AMBER.staffId, bookedBy: AMBER.staffId });

      const [clover] = family.dogIds as [string];
      const second = await change(
        SHANTHI,
        first,
        school({ after_school: { [clover]: [DAY.WED_9] } }),
      );
      assert.equal((await stampsOf(second)).over, true, 'the same full day, its stamp kept');
      assert.deepEqual(await madeBy(second), { madeBy: SHANTHI.staffId, bookedBy: AMBER.staffId });
      assert.deepEqual(await newForEach(), {
        amber: [1, 0, 0],
        shanthi: NOBODY,
        donavan: [1, 0, 0],
      });
    },
  );

  test(
    'R2 Amber changes a day the family booked: the new row is Amber’s, still booked by no staffer',
    SKIP_WHEN_NO_DB,
    async () => {
      const family = await hendersons();
      const order = await herOrder(staffBookApp(family.principal).app, {
        parts: [partOn(family, [DAY.TUE_8])],
      });
      const hers = ok<PostBookingsResponse>(order, 201).sessions[0]?.id as string;
      assert.deepEqual(await newForEach(), {
        amber: [1, 0, 0],
        shanthi: [1, 0, 0],
        donavan: [1, 0, 0],
      });
      const moved = await change(AMBER, hers, partOn(family, [DAY.THU_10]));
      assert.deepEqual(await madeBy(moved), { madeBy: AMBER.staffId, bookedBy: null });
      assert.deepEqual(await newForEach(), {
        amber: NOBODY,
        shanthi: [1, 0, 0],
        donavan: [1, 0, 0],
      });
    },
  );

  test(
    'R3 Shanthi changes a day Amber booked: the changer’s, still booked by Amber, and news to Amber',
    SKIP_WHEN_NO_DB,
    async () => {
      const family = await hendersons();
      const [booked] = (await staffOrder(AMBER, family, [DAY.TUE_8])) as [string];
      const moved = await change(SHANTHI, booked, partOn(family, [DAY.THU_10]));
      assert.deepEqual(await madeBy(moved), { madeBy: SHANTHI.staffId, bookedBy: AMBER.staffId });
      assert.deepEqual(await newForEach(), {
        amber: [1, 0, 0],
        shanthi: NOBODY,
        donavan: [1, 0, 0],
      });
    },
  );

  test('R4 Amber books a lesson for a family', SKIP_WHEN_NO_DB, async () => {
    const res = await postLesson(staffServiceApp(AMBER).app, FIXTURE_IDS.ownerId, lessonBody());
    const lesson = ok<BookingWire>(res, 201);
    assert.deepEqual(await madeBy(lesson.id), { madeBy: AMBER.staffId, bookedBy: AMBER.staffId });
    assert.deepEqual(await newForEach(), { amber: NOBODY, shanthi: [0, 0, 1], donavan: [0, 0, 1] });
  });

  test('R5 Amber confirms a lesson request', SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({ category: 'private-lesson' });
    rs.answered(await rs.approveLesson(id, {}, { app: rs.staffApp(undefined, AMBER) }));
    assert.deepEqual(await madeBy(await onlyBooking()), { madeBy: AMBER.staffId, bookedBy: null });
    assert.deepEqual(await newForEach(), { amber: NOBODY, shanthi: [0, 0, 1], donavan: [0, 0, 1] });
  });

  test('R6 Amber confirms a boarding request', SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({ category: 'boarding', preferredDates: [rs.BT_STARTS[0]] });
    const terms = {
      scheduled_at: rs.BT_STARTS[0],
      pickup_at: rs.BT_PICKUP,
      location: 'fayetteville',
    };
    rs.answered(await rs.approve(id, terms, { app: rs.staffApp(undefined, AMBER) }));
    assert.deepEqual(await madeBy(await onlyBooking()), { madeBy: AMBER.staffId, bookedBy: null });
    assert.deepEqual(await newForEach(), { amber: NOBODY, shanthi: [0, 1, 0], donavan: [0, 1, 0] });
  });

  test(
    'R7 Amber accepts a family’s move of a lesson: the moved lesson is Amber’s',
    SKIP_WHEN_NO_DB,
    async () => {
      const { lessonId, moveId } = await sentMove();
      rs.answered(await rs.approveLesson(moveId, {}, { app: rs.staffApp(undefined, AMBER) }));
      const moved = await onlyBooking([lessonId]);
      assert.deepEqual(await madeBy(moved), { madeBy: AMBER.staffId, bookedBy: null });
      assert.deepEqual(await newForEach(), {
        amber: NOBODY,
        shanthi: [0, 0, 1],
        donavan: [0, 0, 1],
      });
    },
  );
});

/** Waffles's lesson, already on every bell's old side, and the family's request to move it. */
async function sentMove(): Promise<{ lessonId: string; moveId: string }> {
  const lessonId = await rs.plantBooking({
    category: 'private-lesson',
    dogIds: [FIXTURE_IDS.dog1Id],
    scheduledAt: '2026-06-10T20:00:00.000Z',
  });
  await lookedJustNow();
  const res = await rs.post(rs.ownerApp(), '/requests', {
    category: 'private-lesson',
    lead_dog_id: FIXTURE_IDS.dog1Id,
    preferred_dates: [...rs.LESSON_TIMES],
    reschedules_booking_id: lessonId,
  });
  assert.equal(res.statusCode, 201, res.body);
  return { lessonId, moveId: (JSON.parse(res.body) as { id: string }).id };
}

describe('R8 a family’s act: stamped with nobody, new to every staffer, the one who suggested it too', () => {
  const EVERYONE = (counts: number[]) => ({ amber: counts, shanthi: counts, donavan: counts });

  /** Amber's suggestion on `id`, and the family's yes to it. */
  async function yesTo(
    id: string,
    suggested: { statusCode: number; body: string },
  ): Promise<string> {
    const { countered_at } = rs.answered(suggested);
    const yes = await rs.confirm(id, { payload: { countered_at } });
    assert.equal(yes.statusCode, 200, yes.body);
    return (JSON.parse(yes.body) as PostRequestsConfirmResponse).booking.id;
  }

  test('POST /bookings', SKIP_WHEN_NO_DB, async () => {
    const family = await hendersons();
    const res = await staffBookApp(family.principal).app.inject({
      method: 'POST',
      url: '/bookings',
      headers: { 'idempotency-key': newKey('hers') },
      payload: {
        payment: { kind: 'credits' },
        category: 'day-care',
        location: B,
        lead_dog_id: family.dogIds[0],
        dates: [DAY.TUE_8, DAY.WED_9],
      },
    });
    for (const session of ok<PostBookingsResponse>(res, 201).sessions) {
      assert.deepEqual(await madeBy(session.id), { madeBy: null, bookedBy: null });
    }
    assert.deepEqual(await newForEach(), EVERYONE([1, 0, 0]));
  });

  test('POST /booking-orders', SKIP_WHEN_NO_DB, async () => {
    const family = await hendersons();
    const res = await herOrder(staffBookApp(family.principal).app, {
      parts: [partOn(family, [DAY.TUE_8])],
    });
    const [session] = ok<PostBookingsResponse>(res, 201).sessions;
    assert.deepEqual(await madeBy(session?.id as string), { madeBy: null, bookedBy: null });
    assert.deepEqual(await newForEach(), EVERYONE([1, 0, 0]));
  });

  test('yes to the Board & Train Amber suggested', SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({ category: 'board-and-train' });
    const stay = await yesTo(
      id,
      await rs.counterBoardTrain(id, {}, { app: rs.staffApp(undefined, AMBER) }),
    );
    assert.deepEqual(await madeBy(stay), { madeBy: null, bookedBy: null });
    assert.deepEqual(await newForEach(), EVERYONE([0, 1, 1]));
    const answer = await look(AMBER, 'lodging', ['fayetteville']);
    assert.deepEqual(
      answer.bookings.map((row) => row.id),
      [stay],
      'listed to the one who suggested it',
    );
  });

  test('yes to the lesson time Amber suggested', SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({ category: 'private-lesson' });
    const lesson = await yesTo(
      id,
      await rs.counterLesson(id, {}, { app: rs.staffApp(undefined, AMBER) }),
    );
    assert.deepEqual(await madeBy(lesson), { madeBy: null, bookedBy: null });
    assert.deepEqual(await newForEach(), EVERYONE([0, 0, 1]));
  });

  test('yes to the move Amber suggested', SKIP_WHEN_NO_DB, async () => {
    const { moveId } = await sentMove();
    const lesson = await yesTo(
      moveId,
      await rs.counterLesson(moveId, {}, { app: rs.staffApp(undefined, AMBER) }),
    );
    assert.deepEqual(await madeBy(lesson), { madeBy: null, bookedBy: null });
    assert.deepEqual(await newForEach(), EVERYONE([0, 0, 1]));
  });
});
