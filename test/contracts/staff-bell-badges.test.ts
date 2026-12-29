import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import type { Principal } from '../../src/auth/principal.js';
import type {
  ApiErrorEnvelope,
  BookingWire,
  LocationKey,
  PostBookingOrdersResponse,
} from '../../src/contracts/wire.js';
import { db } from '../../src/db/client.js';
import { registerStaffBookingsRoute } from '../../src/routes/staffBookings.js';
import { restoreDaySeeds } from './_dayFixture.js';
import { FIXTURE_NOW } from './_fixture.js';
import {
  FIXTURE_OWNER_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  makeContractApp,
  plantFamily as plantContactFamily,
  registerFixtureHooks,
  removeFamilies,
} from './_harness.js';
import { ownerApp, removeSchoolThreads, startThread } from './_messaging.js';
import { waitForBlockedBackends } from './_poolFixture.js';
import { plantRequest } from './_requestServices.js';
import {
  DAY,
  L2_ENDS,
  dayPart,
  herOrder,
  ok,
  plantFamily,
  removeLeftoverFamilies,
  removePlantedFamilies,
  staffBookApp,
} from './_staffBookFixture.js';
import {
  AMBER,
  SHANTHI,
  bellOf,
  clearSeen,
  look,
  lookedJustNow,
  marksOf,
  newFor,
  plant,
  plantOrder,
  postSeen,
  seenKey,
} from './_staffSeen.js';

/**
 * O-PORTAL-BADGES, the server's half (her #132: *"numbers on the titles tab"*;
 * designs/o-portal-badges.md §3, §4.2, §5, §6 B1-B15): the staff bell's three `new_*` counts and
 * `all`, and `POST /staff/seen`, the look that clears them. Who made each row is
 * `bookings-made-by.test.ts`'s. A count triple below is `[new_bookings, new_lodging, new_lessons]`.
 */

// First: a crashed earlier run's families would refuse the fixture's re-seed (their signatures).
before(removeLeftoverFamilies);
registerFixtureHooks();

const F = 'fayetteville';
const B = 'bentonville';
const plantedRequests: string[] = [];
const plantedStaff: string[] = [];

beforeEach(lookedJustNow);
afterEach(async () => {
  await clearSeen();
  await removePlantedFamilies();
  await removeSchoolThreads();
  for (const id of plantedRequests.splice(0)) {
    await db.execute(sql`DELETE FROM pending_requests WHERE id = ${id}`);
  }
  for (const id of plantedStaff.splice(0))
    await db.execute(sql`DELETE FROM staff WHERE id = ${id}`);
});
after(async () => {
  await removeFamilies();
  await restoreDaySeeds();
});

/** A family that lives in no campus, with one dog. */
async function noCampusFamily() {
  const family = await plantContactFamily('The Campusless');
  await db.execute(sql`UPDATE owners SET location = NULL WHERE id = ${family.ownerId}`);
  return family;
}

/** The ids in `rows`, in the order they were answered. */
const idsOf = (rows: readonly BookingWire[]): string[] => rows.map((row) => row.id);

describe('GET /staff/notifications/summary: `all`, each row once', () => {
  test(
    'B1 a no-campus family’s request: +1 at each campus, +1 in `all`',
    SKIP_WHEN_NO_DB,
    async () => {
      const was = await bellOf(AMBER);
      const family = await noCampusFamily();
      plantedRequests.push(
        await plantRequest({
          category: 'boarding',
          ownerId: family.ownerId,
          dogIds: [family.dogId],
        }),
      );
      const now = await bellOf(AMBER);
      assert.equal(now.by_location[F].pending_requests - was.by_location[F].pending_requests, 1);
      assert.equal(now.by_location[B].pending_requests - was.by_location[B].pending_requests, 1);
      assert.equal(now.all?.pending_requests, was.all?.pending_requests + 1, 'once in `all`');
      // The fixture's own waiting request is Fayetteville's alone, so `all` is no campus's number.
      assert.equal(
        now.all.pending_requests,
        now.by_location[F].pending_requests + now.by_location[B].pending_requests - 1,
      );
    },
  );

  test(
    'B2 a no-campus family’s unread thread: +1 at each campus, +1 in `all`',
    SKIP_WHEN_NO_DB,
    async () => {
      const was = await bellOf(AMBER);
      const family = await noCampusFamily();
      const start = await startThread(ownerApp(family.principal), {
        category: 'billing',
        text: 'Is my invoice right?',
      });
      assert.equal(start.statusCode, 201, start.body);
      const now = await bellOf(AMBER);
      for (const campus of [F, B] as const) {
        assert.equal(
          now.by_location[campus].unread_client_threads -
            was.by_location[campus].unread_client_threads,
          1,
          campus,
        );
      }
      assert.equal(
        now.all?.unread_client_threads,
        was.all?.unread_client_threads + 1,
        'once in `all`',
      );
    },
  );
});

describe('the `new_*` counts', () => {
  test(
    'B3 a family’s Fayetteville order, booked in the app: new_bookings +1 there and in `all`, 0 at Bentonville',
    SKIP_WHEN_NO_DB,
    async () => {
      const family = await plantFamily({ name: 'The Garcias', dogNames: ['Biscuit'] });
      await family.lot({ credits: 1, expiresAt: L2_ENDS, location: F });
      const booked = await herOrder(staffBookApp(family.principal).app, {
        parts: [dayPart({ dogs: family.dogIds, dates: [DAY.TUE_8], location: F })],
      });
      ok<PostBookingOrdersResponse>(booked, 201);
      assert.deepEqual(await newFor(AMBER), {
        fayetteville: [1, 0, 0],
        bentonville: [0, 0, 0],
        all: [1, 0, 0],
      });
    },
  );

  test(
    'B4 a look clears the caller’s screen at that campus, and nothing else, theirs or anyone’s',
    SKIP_WHEN_NO_DB,
    async () => {
      for (const location of [F, B] as const) {
        await plant({ category: 'day-care', location });
        await plant({ category: 'boarding', location });
      }
      const both = { fayetteville: [1, 1, 0], bentonville: [1, 1, 0], all: [2, 2, 0] };
      assert.deepEqual(await newFor(AMBER), both);
      assert.deepEqual(await newFor(SHANTHI), both);

      await look(AMBER, 'bookings', [F]);

      assert.deepEqual(
        await newFor(AMBER),
        { fayetteville: [0, 1, 0], bentonville: [1, 1, 0], all: [1, 2, 0] },
        'only Bookings at Fayetteville cleared',
      );
      assert.deepEqual(await newFor(SHANTHI), both, 'Shanthi has not looked');
    },
  );

  test(
    'B5 Bookings counts orders: a five-day order is 1; a two-campus order is 1, 1 and 1 in `all`; two lessons are 2',
    SKIP_WHEN_NO_DB,
    async () => {
      const family = await plantFamily({ name: 'The Lees', dogNames: ['Pepper'] });
      await family.lot({ credits: 6, expiresAt: L2_ENDS, location: F });
      await family.lot({ credits: 1, expiresAt: L2_ENDS, location: B });
      const { app } = staffBookApp(family.principal);
      const week = [DAY.TUE_8, DAY.WED_9, DAY.THU_10, DAY.FRI_11, DAY.MON_14];
      const five = ok<PostBookingOrdersResponse>(
        await herOrder(app, {
          parts: [dayPart({ dogs: family.dogIds, dates: week, location: F })],
        }),
        201,
      );
      assert.equal(five.sessions.length, 5);
      assert.deepEqual((await newFor(AMBER))[F], [1, 0, 0], 'five days, one order');

      ok<PostBookingOrdersResponse>(
        await herOrder(app, {
          parts: [
            dayPart({ dogs: family.dogIds, dates: [DAY.TUE_15], location: F }),
            dayPart({ dogs: family.dogIds, dates: [DAY.MON_7], location: B }),
          ],
        }),
        201,
      );
      assert.deepEqual(await newFor(AMBER), {
        fayetteville: [2, 0, 0],
        bentonville: [1, 0, 0],
        all: [2, 0, 0],
      });

      await plant({ category: 'private-lesson', location: F });
      await plant({
        category: 'private-lesson',
        location: F,
        scheduledAt: '2026-06-03T15:00:00.000Z',
      });
      assert.deepEqual((await newFor(AMBER)).all, [2, 0, 2], 'a lesson has no order: each is one');
    },
  );

  test(
    'B6 a cancelled, an expired, an imported and a seeded row never count; a payment-pending one does',
    SKIP_WHEN_NO_DB,
    async () => {
      const day = { category: 'day-care', location: F } as const;
      for (const [why, over] of [
        ['cancelled', { status: 'cancelled' }],
        ['expired', { expired: true }],
        ['source gingr', { source: 'gingr' }],
        ['source seed', { source: 'seed' }],
      ] as const) {
        await plant({ ...day, ...over });
        assert.deepEqual((await newFor(AMBER)).all, [0, 0, 0], why);
      }
      await plant({ ...day, status: 'payment-pending' });
      assert.deepEqual(
        (await newFor(AMBER)).all,
        [1, 0, 0],
        'payment-pending, as its screen lists it',
      );
    },
  );

  test(
    'B7 each category’s screen: day → Bookings; boarding → Lodging; lesson → Lessons; a Board & Train → both; a class → none',
    SKIP_WHEN_NO_DB,
    async () => {
      for (const [category, counts] of [
        ['day-school', [1, 0, 0]],
        ['day-care', [1, 0, 0]],
        ['boarding', [0, 1, 0]],
        ['private-lesson', [0, 0, 1]],
        ['board-and-train', [0, 1, 1]],
        ['group-class', [0, 0, 0]],
      ] as const) {
        await plant({ category, location: B });
        assert.deepEqual(
          await newFor(AMBER),
          { fayetteville: [0, 0, 0], bentonville: counts, all: counts },
          category,
        );
        await clearSeen();
      }
    },
  );

  test(
    'B8 a Board & Train with no campus: at both, once in `all`; one look at either campus clears it at both',
    SKIP_WHEN_NO_DB,
    async () => {
      for (const campus of [F, B] as const) {
        const stay = await plant({ category: 'board-and-train', location: null });
        assert.deepEqual(await newFor(AMBER), {
          fayetteville: [0, 1, 1],
          bentonville: [0, 1, 1],
          all: [0, 1, 1],
        });
        const answer = await look(AMBER, 'lodging', [campus]);
        assert.deepEqual(idsOf(answer.bookings), [stay], `listed at ${campus}`);
        assert.deepEqual(
          await newFor(AMBER),
          { fayetteville: [0, 0, 0], bentonville: [0, 0, 0], all: [0, 0, 0] },
          `a ${campus} look clears it`,
        );
        await clearSeen();
      }
    },
  );

  test(
    'B9 one look covers a Board & Train on both screens: a Lodging look takes it off Lessons, a lesson stays; and the other way',
    SKIP_WHEN_NO_DB,
    async () => {
      await plant({ category: 'board-and-train', location: F });
      await plant({ category: 'private-lesson', location: F });
      await plant({ category: 'boarding', location: F });
      assert.deepEqual((await newFor(AMBER))[F], [0, 2, 2]);
      await look(AMBER, 'lodging', [F]);
      assert.deepEqual((await newFor(AMBER))[F], [0, 0, 1], 'the lesson alone is left');

      assert.deepEqual((await newFor(SHANTHI))[F], [0, 2, 2]);
      await look(SHANTHI, 'lessons', [F]);
      assert.deepEqual((await newFor(SHANTHI))[F], [0, 1, 0], 'the boarding stay alone is left');
    },
  );

  test(
    'B12 with no mark, a staffer counts from their staff row: added today, only what came since',
    SKIP_WHEN_NO_DB,
    async () => {
      await plant({ category: 'day-care', location: F });
      const staffId = randomUUID();
      plantedStaff.push(staffId);
      await db.execute(sql`
      INSERT INTO staff (id, supabase_uid, name, role, home_locations)
      VALUES (${staffId}, ${randomUUID()}, 'New Today', 'trainer', '{fayetteville}')`);
      const newToday: Principal = {
        kind: 'staff',
        staffId,
        role: 'trainer',
        supabaseUid: randomUUID(),
      };
      assert.deepEqual(await marksOf(staffId), {});
      assert.deepEqual((await newFor(newToday)).all, [0, 0, 0], 'booked before they were added');
      await plant({ category: 'day-care', location: F });
      assert.deepEqual((await newFor(newToday)).all, [1, 0, 0]);
      assert.deepEqual((await newFor(AMBER)).all, [2, 0, 0]);
    },
  );

  test(
    'B4 a booking made at the mark’s own instant is old, one microsecond later is new: at a campus, and with none',
    SKIP_WHEN_NO_DB,
    async () => {
      await look(AMBER, 'lodging', [F, B]);
      const marks = await marksOf(AMBER.staffId);
      const mark = marks['lodging/fayetteville'] as string;
      assert.equal(marks['lodging/bentonville'], mark, 'one look, one instant');
      await plant({ category: 'boarding', location: F, createdAt: mark });
      await plant({ category: 'boarding', location: null, createdAt: mark });
      assert.deepEqual((await newFor(AMBER)).all, [0, 0, 0], 'at the mark');

      const { rows } = await db.execute<{ at: string }>(
        sql`SELECT (${mark}::timestamptz + interval '1 microsecond')::text AS at`,
      );
      const after = rows[0]?.at as string;
      const atF = await plant({ category: 'boarding', location: F, createdAt: after });
      const noCampus = await plant({ category: 'boarding', location: null, createdAt: after });
      assert.deepEqual((await newFor(AMBER)).all, [0, 2, 0], 'one microsecond after');
      assert.deepEqual(
        idsOf((await look(AMBER, 'lodging', [F])).bookings).sort(),
        [atF, noCampus].sort(),
      );
    },
  );
});

describe('POST /staff/seen', () => {
  test(
    'B10 refusals: a family 403; an unknown screen or campus, a repeated campus, none, an extra key, no body, no Idempotency-Key 400; no mark moves',
    SKIP_WHEN_NO_DB,
    async () => {
      const was = await marksOf(AMBER.staffId);
      const good = { screen: 'bookings', locations: [F] };
      const refused = async (
        res: Awaited<ReturnType<typeof postSeen>>,
        status: number,
        code: string,
        why: string,
      ): Promise<void> => {
        assert.equal(res.statusCode, status, `${why}: ${res.body}`);
        assert.equal((JSON.parse(res.body) as ApiErrorEnvelope).error.code, code, why);
      };
      await refused(await postSeen(FIXTURE_OWNER_PRINCIPAL, good), 403, 'forbidden', 'a family');
      for (const [why, body] of [
        ['an unknown screen', { ...good, screen: 'requests' }],
        ['an unknown campus', { ...good, locations: ['tulsa'] }],
        ['a repeated campus', { ...good, locations: [F, F] }],
        ['no campus', { ...good, locations: [] }],
        ['an extra key', { ...good, staff_id: SHANTHI.staffId }],
        ['no locations', { screen: 'bookings' }],
        ['no screen', { locations: [F] }],
      ] as const) {
        await refused(await postSeen(AMBER, body), 400, 'bad_request', why);
      }
      await refused(await postSeen(AMBER, good, { key: null }), 400, 'bad_request', 'no key');
      assert.deepEqual(await marksOf(AMBER.staffId), was);
    },
  );

  test(
    'B11 a mark never moves back: one an hour ahead stays after a look, and the other campus’s moves',
    SKIP_WHEN_NO_DB,
    async () => {
      await db.execute(sql`
      UPDATE staff_seen SET seen_at = now() + interval '1 hour'
       WHERE staff_id = ${AMBER.staffId} AND screen = 'bookings' AND location = ${F}`);
      const was = await marksOf(AMBER.staffId);
      await look(AMBER, 'bookings', [F, B]);
      const now = await marksOf(AMBER.staffId);
      assert.equal(
        now['bookings/fayetteville'],
        was['bookings/fayetteville'],
        'the hour ahead stays',
      );
      assert.notEqual(
        now['bookings/bentonville'],
        was['bookings/bentonville'],
        'the look was taken',
      );
      for (const slot of Object.keys(was).filter((s) => !s.startsWith('bookings/'))) {
        assert.equal(now[slot], was[slot], slot);
      }
    },
  );

  test(
    'B13 the answer: every counted row of each order at the posted campuses, newest booked first, far dates too, the caller’s own absent; the other campus’s part at its own look; then `[]`',
    SKIP_WHEN_NO_DB,
    async () => {
      // Oldest booked first: a one-day order far past any screen's window, on the app's clock and on
      // the database's; Amber's own; a two-campus order; a week.
      const far = await plant({
        category: 'day-care',
        location: F,
        orderId: await plantOrder(),
        scheduledAt: '2037-07-07T12:30:00.000Z',
      });
      await plant({
        category: 'day-care',
        location: F,
        orderId: await plantOrder(),
        madeBy: AMBER.staffId,
      });
      const split = await plantOrder();
      const createdAt = (await db.execute<{ at: string }>(sql`SELECT now()::text AS at`)).rows[0]
        ?.at as string;
      const splitF = await plant({ category: 'day-care', location: F, orderId: split, createdAt });
      const splitB = await plant({
        category: 'day-care',
        location: B,
        orderId: split,
        createdAt,
        scheduledAt: '2026-06-03T12:30:00.000Z',
      });
      const week = await plantOrder();
      const days: string[] = [];
      for (const day of ['11', '09', '10']) {
        days.push(
          await plant({
            category: 'day-school',
            location: F,
            orderId: week,
            scheduledAt: `2026-06-${day}T12:30:00.000Z`,
          }),
        );
      }
      await plant({ category: 'day-care', location: F, orderId: week, status: 'cancelled' });
      assert.deepEqual(await newFor(AMBER), {
        fayetteville: [3, 0, 0],
        bentonville: [1, 0, 0],
        all: [3, 0, 0],
      });

      const answer = await look(AMBER, 'bookings', [F]);
      assert.deepEqual(
        idsOf(answer.bookings),
        [days[1], days[2], days[0], splitF, far],
        'the week by date, the Fayetteville part, then the far one',
      );
      assert.equal(answer.more, 0);
      assert.equal(answer.bookings[0]?.order_id, week);
      assert.deepEqual(await newFor(AMBER), {
        fayetteville: [0, 0, 0],
        bentonville: [1, 0, 0],
        all: [1, 0, 0],
      });

      assert.deepEqual(
        await look(AMBER, 'bookings', [F]),
        { bookings: [], more: 0 },
        'a second look',
      );
      const rest = await look(AMBER, 'bookings', [B]);
      assert.deepEqual(
        idsOf(rest.bookings),
        [splitB],
        'its Bentonville part, at Bentonville’s look',
      );
    },
  );

  test(
    'B13 All is one look at both campuses: a two-campus order is listed once, with every row',
    SKIP_WHEN_NO_DB,
    async () => {
      const orderId = await plantOrder();
      const atF = await plant({ category: 'day-care', location: F, orderId });
      const atB = await plant({
        category: 'day-care',
        location: B,
        orderId,
        scheduledAt: '2026-06-03T12:30:00.000Z',
      });
      const answer = await look(AMBER, 'bookings', [B, F]);
      assert.deepEqual(idsOf(answer.bookings), [atF, atB]);
      assert.equal(answer.more, 0);
      assert.deepEqual((await newFor(AMBER)).all, [0, 0, 0]);
    },
  );

  test(
    'B13 a look answers with its own screen’s rows only, each stay and lesson one',
    SKIP_WHEN_NO_DB,
    async () => {
      const boarding = await plant({ category: 'boarding', location: F });
      const training = await plant({ category: 'board-and-train', location: F });
      const lesson = await plant({ category: 'private-lesson', location: F });
      await plant({ category: 'day-care', location: F });
      assert.deepEqual(idsOf((await look(AMBER, 'lodging', [F])).bookings), [training, boarding]);
      assert.deepEqual(idsOf((await look(AMBER, 'lessons', [F])).bookings), [lesson]);
      assert.deepEqual(idsOf((await look(SHANTHI, 'lessons', [F])).bookings), [lesson, training]);
    },
  );

  test(
    'B13 the newest 20 orders, not rows: 21 counted orders answer 20 and `more` 1, 20 answer 20 and 0; all 21 are cleared',
    SKIP_WHEN_NO_DB,
    async () => {
      const twoDays = async (): Promise<{ orderId: string; rows: string[] }> => {
        const orderId = await plantOrder();
        return {
          orderId,
          rows: [
            await plant({ category: 'day-care', location: F, orderId }),
            await plant({
              category: 'day-care',
              location: F,
              orderId,
              scheduledAt: '2026-06-03T12:30:00.000Z',
            }),
          ],
        };
      };
      const booked: { orderId: string; rows: string[] }[] = [];
      for (let i = 0; i < 21; i += 1) booked.push(await twoDays());
      assert.deepEqual((await newFor(AMBER))[F], [21, 0, 0]);

      const answer = await look(AMBER, 'bookings', [F]);
      const newest20 = booked.slice(1).reverse();
      assert.deepEqual(
        idsOf(answer.bookings),
        newest20.flatMap((o) => o.rows),
        '20 orders, 40 rows',
      );
      assert.equal(answer.more, 1);
      assert.deepEqual((await newFor(AMBER))[F], [0, 0, 0], 'the 21st is cleared too');
      assert.deepEqual(await look(AMBER, 'bookings', [F]), { bookings: [], more: 0 });

      // Shanthi, with the newest cancelled since: 20 counted, and nothing more.
      await db.execute(sql`UPDATE bookings SET status = 'cancelled'
                          WHERE order_id = ${booked[20]?.orderId as string}`);
      const hers = await look(SHANTHI, 'bookings', [F]);
      assert.equal(new Set(hers.bookings.map((row) => row.order_id)).size, 20);
      assert.equal(hers.more, 0);
    },
  );

  test(
    'B13 orders booked at one instant are answered by order key, so the cut at 20 is stable (NIT R2-N1)',
    SKIP_WHEN_NO_DB,
    async () => {
      const createdAt = (await db.execute<{ at: string }>(sql`SELECT now()::text AS at`)).rows[0]
        ?.at as string;
      const orderIds: string[] = [];
      for (let i = 0; i < 24; i += 1) {
        const orderId = await plantOrder();
        await plant({ category: 'day-care', location: F, orderId, createdAt });
        orderIds.push(orderId);
      }
      const answer = await look(AMBER, 'bookings', [F]);
      assert.deepEqual(
        answer.bookings.map((row) => row.order_id),
        [...orderIds].sort().slice(0, 20),
      );
      assert.equal(answer.more, 4);
    },
  );

  test(
    'B13 a listed row is the row GET /staff/bookings gives: who booked it and a lesson’s home address with it',
    SKIP_WHEN_NO_DB,
    async () => {
      const id = await plant({
        category: 'private-lesson',
        location: F,
        madeBy: SHANTHI.staffId,
      });
      await db.execute(sql`
      UPDATE bookings
         SET booked_by_staff_id = ${SHANTHI.staffId}, lesson_setting = 'home',
             lesson_address_line1 = '1 Test Way', lesson_address_city = 'Rogers',
             lesson_address_state = 'AR', lesson_address_zip = '72756'
       WHERE id = ${id}`);
      const { app, authenticate } = makeContractApp(AMBER);
      registerStaffBookingsRoute(app, { authenticate, now: FIXTURE_NOW });
      const res = await app.inject({
        method: 'GET',
        url: '/staff/bookings?category=private-lesson',
      });
      assert.equal(res.statusCode, 200, res.body);
      const theirs = (JSON.parse(res.body) as BookingWire[]).find((row) => row.id === id);
      assert.equal(theirs?.booked_by_staff?.name, 'Shanthi');
      assert.equal(theirs?.lesson_address?.line1, '1 Test Way');
      assert.deepEqual((await look(AMBER, 'lessons', [F])).bookings, [theirs]);
    },
  );

  test(
    'B14 a replay answers the stored body and moves no mark; another staffer’s use of the key is 422, and their marks stand',
    SKIP_WHEN_NO_DB,
    async () => {
      const first = await plant({ category: 'day-care', location: F });
      const body = { screen: 'bookings', locations: [F] as LocationKey[] };
      const key = seenKey();
      const answer = await postSeen(AMBER, body, { key });
      assert.equal(answer.statusCode, 200, answer.body);
      assert.deepEqual(idsOf((JSON.parse(answer.body) as { bookings: BookingWire[] }).bookings), [
        first,
      ]);
      const marks = await marksOf(AMBER.staffId);

      await plant({ category: 'day-care', location: F });
      const replay = await postSeen(AMBER, body, { key });
      assert.equal(replay.statusCode, 200, replay.body);
      assert.deepEqual(JSON.parse(replay.body), JSON.parse(answer.body), 'the stored answer');
      assert.deepEqual(await marksOf(AMBER.staffId), marks, 'no mark moved');
      assert.deepEqual((await newFor(AMBER))[F], [1, 0, 0], 'the later booking still counts');

      const hers = await marksOf(SHANTHI.staffId);
      const stolen = await postSeen(SHANTHI, body, { key });
      assert.equal(stolen.statusCode, 422, stolen.body);
      assert.equal(
        (JSON.parse(stolen.body) as ApiErrorEnvelope).error.code,
        'idempotency_mismatch',
      );
      assert.ok(!stolen.body.includes(first), 'nothing of Amber’s answer');
      assert.deepEqual(await marksOf(SHANTHI.staffId), hers, 'Shanthi’s marks are unwritten');
      assert.deepEqual((await newFor(SHANTHI))[F], [2, 0, 0]);
    },
  );

  test(
    'B14 one key sent again for another screen or another campus is 422, never the first answer; no mark moves',
    SKIP_WHEN_NO_DB,
    async () => {
      await plant({ category: 'day-care', location: F });
      const key = seenKey();
      await look(AMBER, 'bookings', [F], { key });
      const marks = await marksOf(AMBER.staffId);
      for (const [why, body] of [
        ['another screen', { screen: 'lodging', locations: [F] }],
        ['another campus', { screen: 'bookings', locations: [B] }],
        ['both campuses', { screen: 'bookings', locations: [F, B] }],
      ] as const) {
        const res = await postSeen(AMBER, body, { key });
        assert.equal(res.statusCode, 422, `${why}: ${res.body}`);
        assert.equal(
          (JSON.parse(res.body) as ApiErrorEnvelope).error.code,
          'idempotency_mismatch',
          why,
        );
      }
      assert.deepEqual(await marksOf(AMBER.staffId), marks);
    },
  );

  test(
    'B15 the mark is the instant the look began: a booking made after its list was read, before its marks are written, still counts',
    SKIP_WHEN_NO_DB,
    async () => {
      const holder = new pg.Client({ connectionString: process.env.DATABASE_URL });
      await holder.connect();
      try {
        await holder.query('BEGIN');
        // Reads pass and the upsert waits, so the look stands between its list and its marks.
        await holder.query('LOCK TABLE staff_seen IN EXCLUSIVE MODE');
        const pending = look(AMBER, 'bookings', [F]);
        await waitForBlockedBackends(1);
        const between = await plant({ category: 'day-care', location: F });
        await holder.query('ROLLBACK');
        assert.deepEqual(await pending, { bookings: [], more: 0 }, 'the look did not list it');
        assert.deepEqual((await newFor(AMBER))[F], [1, 0, 0], 'so it still counts');
        assert.deepEqual(idsOf((await look(AMBER, 'bookings', [F])).bookings), [between]);
      } finally {
        await holder.end();
      }
    },
  );

  test(
    'B15 the mark is the database’s clock: with the app’s five minutes ahead, a booking made after the look still counts',
    SKIP_WHEN_NO_DB,
    async () => {
      const fiveAhead = (): Date => new Date(Date.now() + 5 * 60_000);
      await look(AMBER, 'bookings', [F], { now: fiveAhead });
      await plant({ category: 'day-care', location: F });
      assert.deepEqual((await newFor(AMBER))[F], [1, 0, 0]);
    },
  );
});
