import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { and, eq, sql } from 'drizzle-orm';
import type {
  BookingWire,
  DayCapacityWire,
  PostBookingOrdersCheckResponse,
  PostBookingOrdersResponse,
  PostStaffOwnerBookingOrdersResponse,
} from '../../src/contracts/wire.js';
import { deepLinkToPath } from '../../src/contracts/wire.js';
import { db } from '../../src/db/client.js';
import { dayCapacity, dogs, owners } from '../../src/db/schema/schema.js';
import { orderCheckThrottleKey } from '../../src/lib/orderCheckThrottle.js';
import { memoryThrottle } from './_bookingOrderFixture.js';
import { restoreDaySeeds } from './_dayFixture.js';
import { FIXTURE_IDS } from './_fixture.js';
import {
  FIXTURE_MANAGER_PRINCIPAL,
  FIXTURE_OWNER_ROLE_PRINCIPAL,
  FIXTURE_STAFF_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  registerFixtureHooks,
} from './_harness.js';
import {
  DAY,
  FRI_4_MORNING,
  L1_ENDS,
  L2_ENDS,
  at,
  clearFill,
  dayPart,
  familyRows,
  feedOf,
  fillCell,
  forgetFiller,
  herCheck,
  herOrder,
  ledgerRowsOf,
  makeClock,
  newKey,
  ok,
  plantFamily,
  refusedWith,
  removeLeftoverFamilies,
  removePlantedFamilies,
  stampsOf,
  staffBookApp,
  staffCreate,
  staffCreateCheck,
  type Family,
} from './_staffBookFixture.js';

/**
 * O-STAFF-BOOK part 1, the create (items 85 and 60; designs/o-staff-book.md §4 SB1-SB4, SB6-SB10,
 * SB12, SB16, SB17, with §13 AM1-AM6): `POST /staff/owners/:id/booking-orders` and its check run
 * HER order core for the family `:id`. The rebook's arms are `staff-rebook.test.ts`'s.
 */

// First: a crashed earlier run's families would refuse the fixture's re-seed (their signatures).
before(removeLeftoverFamilies);
registerFixtureHooks();

const MANAGER = FIXTURE_MANAGER_PRINCIPAL;
const TRAINER = FIXTURE_STAFF_PRINCIPAL;
const OWNER_ROLE = FIXTURE_OWNER_ROLE_PRINCIPAL;
const MANAGER_ID = FIXTURE_IDS.staffAmberId;
const TRAINER_ID = FIXTURE_IDS.staffDonavanId;

const capOverrides: { location: 'bentonville' | 'fayetteville'; date: string }[] = [];

afterEach(async () => {
  await clearFill();
  await removePlantedFamilies();
  forgetFiller();
  for (const cell of capOverrides.splice(0)) {
    await db
      .delete(dayCapacity)
      .where(and(eq(dayCapacity.location, cell.location), eq(dayCapacity.date, cell.date)));
  }
  await db.execute(sql`DROP TRIGGER IF EXISTS sb_refuse_notice ON notifications`);
  await db.execute(sql`DROP FUNCTION IF EXISTS sb_refuse_notice()`);
  await restoreDaySeeds();
});

async function staffName(id: string): Promise<string> {
  const { rows } = await db.execute(sql`SELECT name FROM staff WHERE id = ${id}`);
  return (rows[0] as { name: string }).name;
}

/** Jordan Blake with Brodie and Ollie and the worked example's two lots. */
async function jordan(
  args: { name?: string; l1?: number; l2?: number; alumniBrodie?: boolean } = {},
): Promise<Family & { l1: string; l2: string }> {
  const family = await plantFamily({
    name: args.name ?? 'Jordan Blake',
    dogNames: ['Brodie', 'Ollie'],
    alumni: [args.alumniBrodie === true, false],
  });
  const l1 = await family.lot({ credits: args.l1 ?? 2, expiresAt: L1_ENDS });
  const l2 = await family.lot({ credits: args.l2 ?? 4, expiresAt: L2_ENDS });
  return { ...family, l1, l2 };
}

/** One part: Brodie and Ollie, day care at Bentonville. */
function both(family: Family, dates: string[], extra: Record<string, unknown> = {}) {
  return { parts: [dayPart({ dogs: family.dogIds, dates })], ...extra };
}

/** Swap every id in `json` for its name, so twin families compare. */
function anonymize(json: string, names: Record<string, string>): string {
  let out = json;
  for (const [id, name] of Object.entries(names)) out = out.split(id).join(name);
  return out;
}

async function closeDate(location: 'bentonville' | 'fayetteville', date: string): Promise<void> {
  capOverrides.push({ location, date });
  await db.insert(dayCapacity).values({ location, date, capacityDogs: 0 });
}

async function availabilityOf(
  app: ReturnType<typeof staffBookApp>['app'],
  date: string,
  location: 'bentonville' | 'fayetteville' = 'bentonville',
): Promise<DayCapacityWire> {
  const res = await app.inject({
    method: 'GET',
    url: `/availability?from=${date}&to=${date}&location=${location}`,
  });
  const [day] = ok<DayCapacityWire[]>(res);
  assert.ok(day !== undefined, res.body);
  return day;
}

// ---- SB1 ----------------------------------------------------------------------------------------

describe('SB1: her core, twice', () => {
  test(
    'one body through her route and the staff route on twin families: the same sessions, plan and ledger rows, but for the two staff stamps',
    SKIP_WHEN_NO_DB,
    async () => {
      const twins: (Family & { l1: string; l2: string; alumniLot: string })[] = [];
      for (const name of ['Jordan Blake', 'Riley Stone']) {
        const family = await jordan({ name, alumniBrodie: true });
        const alumniLot = await family.lot({ credits: 3, expiresAt: L2_ENDS, tier: 'alumni' });
        twins.push({ ...family, alumniLot });
      }
      const [staffs, hers] = twins as [(typeof twins)[0], (typeof twins)[0]];
      const body = (f: Family) => both(f, [DAY.TUE_8, DAY.WED_9]);

      const staffAnswer = ok<PostStaffOwnerBookingOrdersResponse>(
        await staffCreate(staffBookApp(MANAGER).app, staffs.ownerId, body(staffs)),
        201,
      );
      const herAnswer = ok<PostBookingOrdersResponse>(
        await herOrder(staffBookApp(hers.principal).app, body(hers)),
        201,
      );

      const namesOf = (f: (typeof twins)[0], answer: PostBookingOrdersResponse) => ({
        [f.ownerId]: 'FAMILY',
        [f.dogIds[0] as string]: 'BRODIE',
        [f.dogIds[1] as string]: 'OLLIE',
        [f.l1]: 'L1',
        [f.l2]: 'L2',
        [f.alumniLot]: 'ALUMNI',
        [answer.order.id]: 'ORDER',
        ...Object.fromEntries(answer.sessions.map((s, i) => [s.id, `SESSION${i}`])),
      });
      const staffNames = namesOf(staffs, staffAnswer);
      const herNames = namesOf(hers, herAnswer);

      const bookerName = await staffName(MANAGER_ID);
      const stripStaff = (s: BookingWire): BookingWire => {
        assert.deepEqual(s.booked_by_staff, { staff_id: MANAGER_ID, name: bookerName });
        const rest: Partial<BookingWire> = { ...s };
        delete rest.booked_by_staff;
        return rest as BookingWire;
      };
      assert.equal(
        anonymize(JSON.stringify(staffAnswer.sessions.map(stripStaff)), staffNames),
        anonymize(JSON.stringify(herAnswer.sessions), herNames),
      );
      assert.equal(
        anonymize(JSON.stringify(staffAnswer.plan), staffNames),
        anonymize(JSON.stringify(herAnswer.plan), herNames),
      );
      // Brodie (alumni) on her alumni lot, Ollie on L1 (it pays both days and dies first).
      assert.deepEqual(
        anonymize(JSON.stringify(staffAnswer.plan), staffNames),
        JSON.stringify([
          { dog_id: 'BRODIE', location: 'bentonville', mode: 'daycare', tier: 'alumni', count: 2 },
          { dog_id: 'OLLIE', location: 'bentonville', mode: 'daycare', tier: 'regular', count: 2 },
        ]),
      );

      const ledger = async (f: Family, names: Record<string, string>, staffId: string | null) =>
        (await ledgerRowsOf(f.ownerId))
          .map((row) => {
            assert.equal(row.createdByStaffId, staffId, 'the debit names its writer');
            const rest: Partial<typeof row> = { ...row };
            delete rest.createdByStaffId;
            return anonymize(JSON.stringify(rest), names);
          })
          .sort();
      assert.deepEqual(await ledger(staffs, staffNames, MANAGER_ID), await ledger(hers, herNames, null));
      assert.equal((await ledgerRowsOf(staffs.ownerId)).length, 4);

      for (const session of staffAnswer.sessions) {
        assert.equal((await stampsOf(session.id)).bookedBy, MANAGER_ID);
      }
      for (const session of herAnswer.sessions) {
        assert.equal((await stampsOf(session.id)).bookedBy, null);
      }
    },
  );
});

// ---- SB2 ----------------------------------------------------------------------------------------

describe('SB2: roles', () => {
  test('a family principal is 403 forbidden on all four routes', SKIP_WHEN_NO_DB, async () => {
    const family = await jordan();
    const { app } = staffBookApp(family.principal);
    const body = both(family, [DAY.TUE_8]);
    refusedWith(await staffCreate(app, family.ownerId, body), 403, 'forbidden');
    refusedWith(await staffCreateCheck(app, family.ownerId, body), 403, 'forbidden');
    const anyBooking = '00000000-0000-4000-8000-000000000001';
    for (const url of [`/staff/bookings/${anyBooking}/rebook`, `/staff/bookings/${anyBooking}/rebook/check`]) {
      refusedWith(
        await app.inject({ method: 'POST', url, headers: { 'idempotency-key': newKey() }, payload: { part: body.parts[0] } }),
        403,
        'forbidden',
      );
    }
  });

  test('a trainer books with no list and with []: 201', SKIP_WHEN_NO_DB, async () => {
    const family = await jordan();
    const { app } = staffBookApp(TRAINER);
    ok(await staffCreate(app, family.ownerId, both(family, [DAY.TUE_8])), 201);
    ok(await staffCreate(app, family.ownerId, both(family, [DAY.WED_9], { override_capacity: [] })), 201);
  });

  test(
    'a trainer listing one cell: 403 capacity_override_role_required on the write and the check, nothing written',
    SKIP_WHEN_NO_DB,
    async () => {
      const family = await jordan();
      const { app } = staffBookApp(TRAINER);
      const body = both(family, [DAY.TUE_8], {
        override_capacity: [{ location: 'bentonville', date: DAY.TUE_8 }],
      });
      const before = await familyRows(family.ownerId);
      refusedWith(await staffCreate(app, family.ownerId, body), 403, 'capacity_override_role_required');
      refusedWith(await staffCreateCheck(app, family.ownerId, body), 403, 'capacity_override_role_required');
      assert.equal(await familyRows(family.ownerId), before);
    },
  );

  test('owner and manager may list a cell', SKIP_WHEN_NO_DB, async () => {
    const family = await jordan();
    for (const [principal, date] of [
      [OWNER_ROLE, DAY.TUE_8],
      [MANAGER, DAY.WED_9],
    ] as const) {
      const { app } = staffBookApp(principal);
      ok(
        await staffCreate(app, family.ownerId, both(family, [date], {
          override_capacity: [{ location: 'bentonville', date }],
        })),
        201,
      );
    }
  });
});

// ---- SB3 ----------------------------------------------------------------------------------------

describe('SB3: the family binds', () => {
  test("(a) another family's dog: 404, nothing written", SKIP_WHEN_NO_DB, async () => {
    const family = await jordan();
    const other = await plantFamily({ name: 'Casey Moore', dogNames: ['Pip'] });
    const before = await familyRows(family.ownerId);
    const beforeOther = await familyRows(other.ownerId);
    const res = await staffCreate(staffBookApp(MANAGER).app, family.ownerId, {
      parts: [dayPart({ dogs: [family.dogIds[0] as string, other.dogIds[0] as string], dates: [DAY.TUE_8] })],
    });
    refusedWith(res, 404, 'not_found');
    assert.equal(await familyRows(family.ownerId), before);
    assert.equal(await familyRows(other.ownerId), beforeOther);
  });

  test('(b) a staff-owned dog: 404', SKIP_WHEN_NO_DB, async () => {
    const family = await jordan();
    const { rows } = await db.execute(sql`
      INSERT INTO dogs (owner_id, staff_owner_id, name, breed, birthdate, evaluation_status)
      VALUES (NULL, ${TRAINER_ID}, 'Desk Dog', 'Test Breed', '2023-01-01', 'passed') RETURNING id`);
    const staffDog = (rows[0] as { id: string }).id;
    try {
      refusedWith(
        await staffCreate(staffBookApp(MANAGER).app, family.ownerId, {
          parts: [dayPart({ dogs: [staffDog], dates: [DAY.TUE_8] })],
        }),
        404,
        'not_found',
      );
    } finally {
      await db.delete(dogs).where(eq(dogs.id, staffDog));
    }
  });

  test('(c) an expired dog: 404', SKIP_WHEN_NO_DB, async () => {
    const family = await jordan();
    await db.update(dogs).set({ expiredAt: new Date().toISOString() }).where(eq(dogs.id, family.dogIds[1] as string));
    refusedWith(
      await staffCreate(staffBookApp(MANAGER).app, family.ownerId, both(family, [DAY.TUE_8])),
      404,
      'not_found',
    );
  });

  test('(d) an expired family whose dog is live: 404, nothing written', SKIP_WHEN_NO_DB, async () => {
    const family = await jordan();
    await db.update(owners).set({ expiredAt: new Date().toISOString() }).where(eq(owners.id, family.ownerId));
    const before = await familyRows(family.ownerId);
    const res = await staffCreate(staffBookApp(MANAGER).app, family.ownerId, both(family, [DAY.TUE_8]));
    refusedWith(res, 404, 'not_found');
    assert.match(res.body, /family/);
    assert.equal(await familyRows(family.ownerId), before);
  });

  test('(e) a body naming owner_id: 400', SKIP_WHEN_NO_DB, async () => {
    const family = await jordan();
    refusedWith(
      await staffCreate(staffBookApp(MANAGER).app, family.ownerId, both(family, [DAY.TUE_8], { owner_id: family.ownerId })),
      400,
      'bad_request',
    );
  });

  test('(f) a non-UUID :id: 400', SKIP_WHEN_NO_DB, async () => {
    const family = await jordan();
    const { app } = staffBookApp(MANAGER);
    refusedWith(await staffCreate(app, 'not-a-uuid', both(family, [DAY.TUE_8])), 400, 'bad_request');
    refusedWith(await staffCreateCheck(app, 'not-a-uuid', both(family, [DAY.TUE_8])), 400, 'bad_request');
  });
});

// ---- SB4 ----------------------------------------------------------------------------------------

describe('SB4: the double click', () => {
  test('the same key and body replays the stored 201, family_told included: one order, two debits', SKIP_WHEN_NO_DB, async () => {
    const family = await jordan();
    const { app } = staffBookApp(MANAGER);
    const key = newKey('dbl');
    const first = await staffCreate(app, family.ownerId, both(family, [DAY.TUE_8]), key);
    const second = await staffCreate(app, family.ownerId, both(family, [DAY.TUE_8]), key);
    assert.equal(first.statusCode, 201, first.body);
    assert.equal(second.statusCode, 201, second.body);
    assert.deepEqual(JSON.parse(second.body), JSON.parse(first.body));
    assert.equal((JSON.parse(first.body) as PostStaffOwnerBookingOrdersResponse).family_told, true);
    const { rows } = await db.execute(sql`SELECT count(*)::int AS n FROM orders WHERE owner_id = ${family.ownerId}`);
    assert.equal((rows[0] as { n: number }).n, 1);
    assert.equal((await ledgerRowsOf(family.ownerId)).length, 2);
    assert.equal((await feedOf(family.ownerId)).length, 1, 'a replay writes no second notice');
  });

  test(
    'two sends at once with one key: one order and two debits; the second waits on the claim and answers the stored 201',
    SKIP_WHEN_NO_DB,
    async () => {
      const family = await jordan();
      const { app } = staffBookApp(MANAGER);
      const key = newKey('race');
      const [a, b] = await Promise.all([
        staffCreate(app, family.ownerId, both(family, [DAY.TUE_8]), key),
        staffCreate(app, family.ownerId, both(family, [DAY.TUE_8]), key),
      ]);
      const answers = [a, b].map((res) => [res.statusCode, res.body] as const);
      for (const [status, body] of answers) {
        assert.ok(
          status === 201 || (status === 409 && /idempotency_inflight/.test(body)),
          `${status} ${body}`,
        );
      }
      assert.ok(answers.some(([status]) => status === 201));
      const { rows } = await db.execute(sql`SELECT count(*)::int AS n FROM orders WHERE owner_id = ${family.ownerId}`);
      assert.equal((rows[0] as { n: number }).n, 1);
      assert.equal((await ledgerRowsOf(family.ownerId)).length, 2);
    },
  );

  test(
    "one key, the same body, another family: 422 idempotency_mismatch, nothing written for the second family",
    SKIP_WHEN_NO_DB,
    async () => {
      const family = await jordan();
      const other = await jordan({ name: 'Riley Stone' });
      const { app } = staffBookApp(MANAGER);
      const key = newKey('fam');
      const body = both(family, [DAY.TUE_8]);
      ok(await staffCreate(app, family.ownerId, body, key), 201);
      const before = await familyRows(other.ownerId);
      refusedWith(await staffCreate(app, other.ownerId, body, key), 422, 'idempotency_mismatch');
      assert.equal(await familyRows(other.ownerId), before);
    },
  );

  test('a new key after landing: 422 already_booked, nothing written', SKIP_WHEN_NO_DB, async () => {
    const family = await jordan();
    const { app } = staffBookApp(MANAGER);
    ok(await staffCreate(app, family.ownerId, both(family, [DAY.TUE_8])), 201);
    const before = await familyRows(family.ownerId);
    refusedWith(await staffCreate(app, family.ownerId, both(family, [DAY.TUE_8])), 422, 'already_booked');
    assert.equal(await familyRows(family.ownerId), before);
  });
});

// ---- SB6 ----------------------------------------------------------------------------------------

describe('SB6: the override', () => {
  test(
    '(1) a manager lists full open Wed 9 Dec: books, stamped over the cap by the manager; /availability reads 17 booked, 0 left, the cap unchanged',
    SKIP_WHEN_NO_DB,
    async () => {
      const family = await jordan();
      await fillCell('bentonville', DAY.WED_9, 15);
      const { app } = staffBookApp(MANAGER);
      const answer = ok<PostStaffOwnerBookingOrdersResponse>(
        await staffCreate(app, family.ownerId, both(family, [DAY.WED_9], {
          override_capacity: [{ location: 'bentonville', date: DAY.WED_9 }],
        })),
        201,
      );
      const [session] = answer.sessions;
      assert.ok(session !== undefined);
      assert.deepEqual(
        { over: (await stampsOf(session.id)).over, overBy: (await stampsOf(session.id)).overBy },
        { over: true, overBy: MANAGER_ID },
      );
      assert.equal(session.over_capacity, true);
      assert.deepEqual(session.over_capacity_by_staff, { staff_id: MANAGER_ID, name: await staffName(MANAGER_ID) });
      const day = await availabilityOf(app, DAY.WED_9);
      assert.equal(day.capacity_dogs, 15);
      assert.equal(day.remaining_dogs, 0);
      assert.equal(day.booked_dogs, 17);
      const { rows } = await db.execute(
        sql`SELECT count(*)::int AS n FROM day_capacity WHERE location = 'bentonville' AND date = ${DAY.WED_9}`,
      );
      assert.equal((rows[0] as { n: number }).n, 0, 'the cap is never written');
    },
  );

  test('(2) a listed cell with room books within the cap, not stamped', SKIP_WHEN_NO_DB, async () => {
    const family = await jordan();
    await fillCell('bentonville', DAY.TUE_8, 12);
    const answer = ok<PostStaffOwnerBookingOrdersResponse>(
      await staffCreate(staffBookApp(MANAGER).app, family.ownerId, both(family, [DAY.TUE_8], {
        override_capacity: [{ location: 'bentonville', date: DAY.TUE_8 }],
      })),
      201,
    );
    const [session] = answer.sessions;
    assert.ok(session !== undefined);
    const stamps = await stampsOf(session.id);
    assert.deepEqual({ over: stamps.over, overBy: stamps.overBy, bookedBy: stamps.bookedBy }, {
      over: false,
      overBy: null,
      bookedBy: MANAGER_ID,
    });
    assert.equal(session.over_capacity, undefined);
  });

  test(
    '(3) a closed day listed, by weekday and by a per-date 0: 422 insufficient_capacity, nothing written',
    SKIP_WHEN_NO_DB,
    async () => {
      const family = await jordan();
      await closeDate('bentonville', DAY.THU_10);
      const { app } = staffBookApp(MANAGER);
      const before = await familyRows(family.ownerId);
      for (const date of [DAY.SAT_12, DAY.THU_10]) {
        const details = refusedWith<Record<string, unknown>>(
          await staffCreate(app, family.ownerId, both(family, [date], {
            override_capacity: [{ location: 'bentonville', date }],
          })),
          422,
          'insufficient_capacity',
        );
        assert.deepEqual(details, {
          kind: 'insufficient_capacity',
          location: 'bentonville',
          date,
          openings_remaining: 0,
          requested: 2,
        });
      }
      assert.equal(await familyRows(family.ownerId), before);
    },
  );

  test(
    '(4) an unlisted full cell refuses naming it; of two, the first by LOCATIONS then date',
    SKIP_WHEN_NO_DB,
    async () => {
      const family = await jordan();
      await family.lot({ credits: 6, expiresAt: L2_ENDS, location: 'fayetteville' });
      await fillCell('bentonville', DAY.WED_9, 15);
      await fillCell('bentonville', DAY.THU_10, 15);
      const { app } = staffBookApp(MANAGER);
      const one = refusedWith<Record<string, unknown>>(
        await staffCreate(app, family.ownerId, both(family, [DAY.THU_10, DAY.WED_9])),
        422,
        'insufficient_capacity',
      );
      assert.equal(one.date, DAY.WED_9);
      // Wed 9 listed, Thu 10 not: the answer names Thu 10.
      const two = refusedWith<Record<string, unknown>>(
        await staffCreate(app, family.ownerId, both(family, [DAY.THU_10, DAY.WED_9], {
          override_capacity: [{ location: 'bentonville', date: DAY.WED_9 }],
        })),
        422,
        'insufficient_capacity',
      );
      assert.deepEqual([two.location, two.date], ['bentonville', DAY.THU_10]);
      // Fayetteville comes first in LOCATIONS: its full Fri 11 is named before Bentonville's Wed 9.
      await fillCell('fayetteville', DAY.FRI_11, 15);
      const three = refusedWith<Record<string, unknown>>(
        await staffCreate(app, family.ownerId, {
          parts: [
            dayPart({ dogs: family.dogIds, dates: [DAY.WED_9] }),
            dayPart({ dogs: family.dogIds, dates: [DAY.FRI_11], location: 'fayetteville' }),
          ],
        }),
        422,
        'insufficient_capacity',
      );
      assert.deepEqual([three.location, three.date], ['fayetteville', DAY.FRI_11]);
    },
  );

  test('(5) after-school full on a listed cell: 422 after_school_full', SKIP_WHEN_NO_DB, async () => {
    const family = await jordan();
    await family.lot({ credits: 4, expiresAt: L2_ENDS, mode: 'school' });
    await fillCell('bentonville', DAY.WED_9, 15, { category: 'day-school', afterSchool: 5 });
    const brodie = family.dogIds[0] as string;
    const res = await staffCreate(staffBookApp(MANAGER).app, family.ownerId, {
      parts: [
        dayPart({ dogs: [brodie], dates: [DAY.WED_9], category: 'day-school', after_school: { [brodie]: [DAY.WED_9] } }),
      ],
      override_capacity: [{ location: 'bentonville', date: DAY.WED_9 }],
    });
    refusedWith(res, 422, 'after_school_full');
  });

  test('(6) a listed cell not in the order, or listed twice: 422 invalid_payload', SKIP_WHEN_NO_DB, async () => {
    const family = await jordan();
    const { app } = staffBookApp(MANAGER);
    refusedWith(
      await staffCreate(app, family.ownerId, both(family, [DAY.TUE_8], {
        override_capacity: [{ location: 'bentonville', date: DAY.WED_9 }],
      })),
      422,
      'invalid_payload',
    );
    refusedWith(
      await staffCreate(app, family.ownerId, both(family, [DAY.TUE_8], {
        override_capacity: [
          { location: 'bentonville', date: DAY.TUE_8 },
          { location: 'bentonville', date: DAY.TUE_8 },
        ],
      })),
      422,
      'invalid_payload',
    );
  });

  test('(7) two parts on one listed date: only the part whose own insert went over is stamped', SKIP_WHEN_NO_DB, async () => {
    const family = await plantFamily({ name: 'Jordan Blake', dogNames: ['Brodie', 'Ollie', 'Pip'] });
    await family.lot({ credits: 4, expiresAt: L2_ENDS, mode: 'school' });
    await family.lot({ credits: 4, expiresAt: L2_ENDS, mode: 'daycare' });
    await fillCell('bentonville', DAY.WED_9, 13);
    const [brodie, ollie, pip] = family.dogIds as [string, string, string];
    const answer = ok<PostStaffOwnerBookingOrdersResponse>(
      await staffCreate(staffBookApp(MANAGER).app, family.ownerId, {
        parts: [
          dayPart({ dogs: [brodie], dates: [DAY.WED_9], category: 'day-school' }),
          dayPart({ dogs: [ollie, pip], dates: [DAY.WED_9] }),
        ],
        override_capacity: [{ location: 'bentonville', date: DAY.WED_9 }],
      }),
      201,
    );
    const byCategory = new Map(answer.sessions.map((s) => [s.category, s]));
    assert.equal((await stampsOf(byCategory.get('day-school')!.id)).over, false, '13 + 1 fits');
    assert.equal((await stampsOf(byCategory.get('day-care')!.id)).over, true, '14 + 2 goes over');
  });
});

// ---- SB7 ----------------------------------------------------------------------------------------

describe('SB7: the cutoff and the ended day', () => {
  test(
    "(1) today at 08:15, after the 07:30 cutoff: staff book (201) while her route answers same_day_cutoff_passed",
    SKIP_WHEN_NO_DB,
    async () => {
      const family = await jordan();
      const twin = await jordan({ name: 'Riley Stone' });
      const clock = makeClock(at(DAY.FRI_4, '08:15'));
      ok(await staffCreate(staffBookApp(MANAGER, { clock }).app, family.ownerId, both(family, [DAY.FRI_4])), 201);
      refusedWith(
        await herCheck(staffBookApp(twin.principal, { clock }).app, both(twin, [DAY.FRI_4])),
        422,
        'same_day_cutoff_passed',
      );
    },
  );

  for (const [label, hhmm] of [
    ['(2) at 17:31', '17:31'],
    ['(3) at 17:30 exactly', '17:30'],
  ] as const) {
    test(`${label}: 409 session_ended {kind, date}, nothing written`, SKIP_WHEN_NO_DB, async () => {
      const family = await jordan();
      const clock = makeClock(at(DAY.FRI_4, hhmm));
      const before = await familyRows(family.ownerId);
      const { app } = staffBookApp(MANAGER, { clock });
      for (const res of [
        await staffCreate(app, family.ownerId, both(family, [DAY.FRI_4])),
        await staffCreateCheck(app, family.ownerId, both(family, [DAY.FRI_4])),
      ]) {
        assert.deepEqual(refusedWith(res, 409, 'session_ended'), { kind: 'session_ended', date: DAY.FRI_4 });
      }
      assert.equal(await familyRows(family.ownerId), before);
    });
  }
});

// ---- SB8 ----------------------------------------------------------------------------------------

describe('SB8: short of credits, each answer equal to her own on the twin family', () => {
  async function bothAnswers(
    body: (f: Family) => unknown,
    plant: (name: string) => Promise<Family & { l1?: string; l2?: string }>,
  ) {
    const staffs = await plant('Jordan Blake');
    const hers = await plant('Riley Stone');
    const staff = await staffCreate(staffBookApp(MANAGER).app, staffs.ownerId, body(staffs) as never);
    const her = await herOrder(staffBookApp(hers.principal).app, body(hers));
    const names = (f: Family & { l1?: string; l2?: string }) => ({
      [f.dogIds[0] as string]: 'BRODIE',
      [f.dogIds[1] as string]: 'OLLIE',
      ...(f.l1 !== undefined ? { [f.l1]: 'L1' } : {}),
      ...(f.l2 !== undefined ? { [f.l2]: 'L2' } : {}),
    });
    assert.equal(staff.statusCode, her.statusCode, `${staff.body} vs ${her.body}`);
    const strip = (raw: string) => {
      const parsed = JSON.parse(raw) as { error?: { message?: string } };
      if (parsed.error !== undefined) delete parsed.error.message;
      return JSON.stringify(parsed);
    };
    if (staff.statusCode !== 201) {
      assert.equal(anonymize(strip(staff.body), names(staffs)), anonymize(strip(her.body), names(hers)));
    }
    return { staff, staffs };
  }

  test("Mon 4 Jan: 422 credits_short, credits_expire_first, expires_at L2's", SKIP_WHEN_NO_DB, async () => {
    const { staff } = await bothAnswers((f) => both(f, [DAY.MON_4_JAN]), (name) => jordan({ name }));
    const details = refusedWith<{ pools: { short_dates: { reason: string; expires_at?: string }[] }[] }>(
      staff,
      422,
      'credits_short',
    );
    const dates = details.pools.flatMap((p) => p.short_dates);
    assert.ok(dates.length > 0);
    for (const short of dates) {
      assert.equal(short.reason, 'credits_expire_first');
      assert.equal(new Date(short.expires_at as string).toISOString(), L2_ENDS);
    }
  });

  test('Tue 5 Jan: 422 credit_expired_before_date', SKIP_WHEN_NO_DB, async () => {
    const { staff } = await bothAnswers((f) => both(f, [DAY.TUE_5_JAN]), (name) => jordan({ name }));
    const details = refusedWith<{ dates: string[]; location: string }>(staff, 422, 'credit_expired_before_date');
    assert.deepEqual([details.dates, details.location], [[DAY.TUE_5_JAN], 'bentonville']);
  });

  test(
    "partly paid (L1 2 to Thu 10 Dec, L2 1 to Thu 31 Dec; both dogs on Mon 14 Dec, the clock before L1's instant): credits_short, shortfall 1, one short date, credits_expire_first, expires_at L1's",
    SKIP_WHEN_NO_DB,
    async () => {
      const { staff } = await bothAnswers(
        (f) => both(f, [DAY.MON_14]),
        (name) => jordan({ name, l1: 2, l2: 1 }),
      );
      const details = refusedWith<{
        pools: { shortfall: number; short_dates: { reason: string; expires_at?: string }[] }[];
      }>(staff, 422, 'credits_short');
      assert.equal(details.pools.length, 1);
      const [pool] = details.pools;
      assert.equal(pool?.shortfall, 1);
      assert.equal(pool?.short_dates.length, 1);
      assert.equal(pool?.short_dates[0]?.reason, 'credits_expire_first');
      assert.equal(new Date(pool?.short_dates[0]?.expires_at as string).toISOString(), L1_ENDS);
    },
  );

  test(
    'an alumni dog short of alumni credits: 422 alumni_credits_short; with alumni_on_regular, 201 from regular',
    SKIP_WHEN_NO_DB,
    async () => {
      const plantAlumni = (name: string) => jordan({ name, alumniBrodie: true });
      const brodieOnly = (f: Family) => ({ parts: [dayPart({ dogs: [f.dogIds[0] as string], dates: [DAY.TUE_8] })] });
      const { staff } = await bothAnswers(brodieOnly, plantAlumni);
      refusedWith(staff, 422, 'alumni_credits_short');
      const consented = (f: Family) => ({
        ...brodieOnly(f),
        alumni_on_regular: [{ location: 'bentonville', mode: 'daycare', count: 1 }],
      });
      const { staff: yes, staffs } = await bothAnswers(consented, plantAlumni);
      const answer = ok<PostStaffOwnerBookingOrdersResponse>(yes, 201);
      assert.deepEqual(answer.plan.map((p) => p.tier), ['regular']);
      assert.deepEqual((await ledgerRowsOf(staffs.ownerId)).map((r) => r.tier), ['regular']);
    },
  );
});

// ---- SB9 ----------------------------------------------------------------------------------------

describe('SB9: the actor on the rows', () => {
  test("staff debits and sessions name the staffer; hers name no one", SKIP_WHEN_NO_DB, async () => {
    const family = await jordan();
    const answer = ok<PostStaffOwnerBookingOrdersResponse>(
      await staffCreate(staffBookApp(TRAINER).app, family.ownerId, both(family, [DAY.TUE_8])),
      201,
    );
    for (const row of await ledgerRowsOf(family.ownerId)) assert.equal(row.createdByStaffId, TRAINER_ID);
    assert.equal((await stampsOf(answer.sessions[0]!.id)).bookedBy, TRAINER_ID);

    const hers = await jordan({ name: 'Riley Stone' });
    const herAnswer = ok<PostBookingOrdersResponse>(
      await herOrder(staffBookApp(hers.principal).app, both(hers, [DAY.TUE_8])),
      201,
    );
    for (const row of await ledgerRowsOf(hers.ownerId)) assert.equal(row.createdByStaffId, null);
    assert.equal((await stampsOf(herAnswer.sessions[0]!.id)).bookedBy, null);
  });
});

// ---- SB10 ---------------------------------------------------------------------------------------

describe('SB10: the checks write nothing; the throttle', () => {
  test('the create check, accepted and refused: the tables row-equal before and after, no notice', SKIP_WHEN_NO_DB, async () => {
    const family = await jordan();
    const { app } = staffBookApp(MANAGER);
    const before = await familyRows(family.ownerId);
    const answer = ok<PostBookingOrdersCheckResponse>(await staffCreateCheck(app, family.ownerId, both(family, [DAY.TUE_8])));
    assert.equal(answer.bookable, true);
    assert.deepEqual(answer.draws.map((d) => [d.balance, d.draw]), [[6, 2]]);
    refusedWith(await staffCreateCheck(app, family.ownerId, both(family, [DAY.TUE_5_JAN])), 422, 'credit_expired_before_date');
    assert.equal(await familyRows(family.ownerId), before);
    assert.deepEqual(await feedOf(family.ownerId), []);
  });

  test(
    "the 61st check by one staffer in a minute, across both checks: 429 rate_limited; another staffer checking the same family still answers",
    SKIP_WHEN_NO_DB,
    async () => {
      const family = await jordan();
      const throttle = memoryThrottle();
      const clock = makeClock(FRI_4_MORNING);
      const manager = staffBookApp(MANAGER, { clock, throttle });
      const trainer = staffBookApp(TRAINER, { clock, throttle });
      const body = both(family, [DAY.TUE_8]);
      const nobody = '00000000-0000-4000-8000-0000000000aa';
      for (let i = 0; i < 30; i += 1) ok(await staffCreateCheck(manager.app, family.ownerId, body));
      for (let i = 0; i < 30; i += 1) {
        refusedWith(
          await manager.app.inject({ method: 'POST', url: `/staff/bookings/${nobody}/rebook/check`, payload: { part: body.parts[0] } }),
          404,
          'not_found',
        );
      }
      refusedWith(await staffCreateCheck(manager.app, family.ownerId, body), 429, 'rate_limited');
      ok(await staffCreateCheck(trainer.app, family.ownerId, body));
    },
  );

  test("her key's bytes are unchanged: orderCheckThrottleKey(ownerId, now) (golden)", () => {
    assert.equal(
      orderCheckThrottleKey('11111111-2222-4333-8444-555555555555', new Date('2037-12-04T16:02:30.000Z')),
      'throttle:order-check:11111111-2222-4333-8444-555555555555:35725922',
    );
  });
});

// ---- SB12 ---------------------------------------------------------------------------------------

describe('SB12: no road to money', () => {
  const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
  const importsOf = (path: string): string[] =>
    [...readFileSync(join(SRC, path), 'utf8').matchAll(/^\s*(?:import|export)[^'"]*?from\s+['"]([^'"]+)['"]/gm)].map(
      (m) => m[1] as string,
    );

  test(
    'the route file, the rebook and the cut cancel import nothing from stripe, cancelOrder, pendingRefund or createDayProgramBookings',
    () => {
      for (const file of ['routes/staffBookingOrders.ts', 'lib/rebookDayProgram.ts', 'lib/cancelUpcomingDay.ts']) {
        const imports = importsOf(file);
        assert.ok(imports.length > 3, `${file}: the import read found ${imports.length}`);
        const banned = imports.filter((spec) =>
          /(^|\/)(stripe|cancelOrder|pendingRefund|createDayProgramBookings)\.js$/.test(spec),
        );
        assert.deepEqual(banned, [], file);
      }
    },
  );

  test('every create arm runs with a Stripe that throws on any call (the fixture app)', SKIP_WHEN_NO_DB, async () => {
    // The fixture registers every Stripe-taking route with `throwingStripe()`; a staff create and its
    // check, accepted and refused, never reach it.
    const family = await jordan();
    const { app } = staffBookApp(MANAGER);
    ok(await staffCreateCheck(app, family.ownerId, both(family, [DAY.TUE_8])));
    ok(await staffCreate(app, family.ownerId, both(family, [DAY.TUE_8])), 201);
    refusedWith(await staffCreate(app, family.ownerId, both(family, [DAY.TUE_5_JAN])), 422, 'credit_expired_before_date');
  });
});

// ---- SB16 ---------------------------------------------------------------------------------------

describe('SB16: who sees what (the create)', () => {
  test(
    "staff reads carry booked_by_staff, over_capacity and over_capacity_by_staff; her reads and her order's answer carry none; a lot gains no staffer",
    SKIP_WHEN_NO_DB,
    async () => {
      const family = await jordan();
      await fillCell('bentonville', DAY.WED_9, 15);
      const { app } = staffBookApp(MANAGER);
      const answer = ok<PostStaffOwnerBookingOrdersResponse>(
        await staffCreate(app, family.ownerId, both(family, [DAY.WED_9], {
          override_capacity: [{ location: 'bentonville', date: DAY.WED_9 }],
        })),
        201,
      );
      const id = answer.sessions[0]!.id;
      const manager = { staff_id: MANAGER_ID, name: await staffName(MANAGER_ID) };
      const expectStaff = (wire: BookingWire | undefined) => {
        assert.ok(wire !== undefined);
        assert.deepEqual(
          [wire.booked_by_staff, wire.over_capacity, wire.over_capacity_by_staff],
          [manager, true, manager],
        );
      };
      expectStaff(answer.sessions[0]);
      const queue = ok<BookingWire[]>(
        await app.inject({ method: 'GET', url: `/staff/bookings?from=${DAY.WED_9}&to=${DAY.WED_9}&location=bentonville` }),
      );
      expectStaff(queue.find((b) => b.id === id));
      const ofOwner = ok<BookingWire[]>(await app.inject({ method: 'GET', url: `/staff/owners/${family.ownerId}/bookings?from=2037-12-01` }));
      expectStaff(ofOwner.find((b) => b.id === id));

      const hers = staffBookApp(family.principal).app;
      const herList = ok<BookingWire[]>(await hers.inject({ method: 'GET', url: '/bookings?view=upcoming' }));
      const mine = herList.find((b) => b.id === id);
      assert.ok(mine !== undefined);
      for (const key of ['booked_by_staff', 'over_capacity', 'over_capacity_by_staff']) {
        assert.equal(key in mine, false, `her read carries ${key}`);
      }
      const herOwn = ok<PostBookingOrdersResponse>(await herOrder(hers, both(family, [DAY.TUE_8])), 201);
      for (const key of ['booked_by_staff', 'over_capacity', 'over_capacity_by_staff']) {
        assert.equal(key in (herOwn.sessions[0] as object), false, `her order's answer carries ${key}`);
      }

      const credits = await app.inject({ method: 'GET', url: `/staff/owners/${family.ownerId}/credits` });
      assert.equal(credits.statusCode, 200, credits.body);
      assert.equal(credits.body.includes(MANAGER_ID), false, "a lot shows the staffer who spent from it");
    },
  );
});

// ---- SB17 ---------------------------------------------------------------------------------------

describe('SB17: the family told (the create)', () => {
  test(
    'one booking-confirmed row, "Booked by the school", B-11 exact, linked to the first session; a replay writes no second',
    SKIP_WHEN_NO_DB,
    async () => {
      const family = await jordan({ l2: 5 });
      const { app } = staffBookApp(MANAGER);
      const key = newKey('told');
      const body = {
        parts: [
          dayPart({ dogs: family.dogIds, dates: [DAY.WED_9, DAY.TUE_8] }),
          dayPart({ dogs: [family.dogIds[1] as string], dates: [DAY.MON_14, DAY.TUE_15, DAY.THU_10] }),
        ],
      };
      const answer = ok<PostStaffOwnerBookingOrdersResponse>(await staffCreate(app, family.ownerId, body, key), 201);
      assert.equal(answer.family_told, true);
      ok(await staffCreate(app, family.ownerId, body, key), 201);
      const first = answer.sessions[0]!;
      assert.deepEqual(await feedOf(family.ownerId), [
        {
          type: 'booking-confirmed',
          title: 'Booked by the school',
          body:
            'The school booked Brodie and Ollie for day care at Bentonville on Tue 8 Dec and Wed 9 Dec. ' +
            'The school booked Ollie for day care at Bentonville on 3 days, Thu 10 Dec to Tue 15 Dec. ' +
            '7 credits used from your Bentonville daycare credits.',
          deepLinkPath: deepLinkToPath({ kind: 'booking', id: first.id }),
          deepLinkId: first.id,
        },
      ]);
    },
  );

  test('one credit, and an alumni pool, in B-11\'s words', SKIP_WHEN_NO_DB, async () => {
    const family = await jordan({ alumniBrodie: true });
    await family.lot({ credits: 2, expiresAt: L2_ENDS, tier: 'alumni' });
    ok(await staffCreate(staffBookApp(MANAGER).app, family.ownerId, both(family, [DAY.TUE_8])), 201);
    const [row] = await feedOf(family.ownerId);
    assert.equal(
      row?.body,
      'The school booked Brodie and Ollie for day care at Bentonville on Tue 8 Dec. ' +
        '1 credit used from your Bentonville daycare credits. ' +
        '1 credit used from your Bentonville alumni daycare credits.',
    );
  });

  test(
    'a notice forced to fail: 201, family_told false, the sessions and debits stand, no feed row',
    SKIP_WHEN_NO_DB,
    async () => {
      const family = await jordan();
      await db.execute(sql.raw(`
        CREATE FUNCTION sb_refuse_notice() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.owner_id = '${family.ownerId}' AND NEW.title = 'Booked by the school' THEN
            RAISE EXCEPTION 'sb: the notice is refused on purpose';
          END IF;
          RETURN NEW;
        END $$`));
      await db.execute(sql`CREATE TRIGGER sb_refuse_notice BEFORE INSERT ON notifications
                             FOR EACH ROW EXECUTE FUNCTION sb_refuse_notice()`);
      const answer = ok<PostStaffOwnerBookingOrdersResponse>(
        await staffCreate(staffBookApp(MANAGER).app, family.ownerId, both(family, [DAY.TUE_8])),
        201,
      );
      assert.equal(answer.family_told, false);
      assert.equal((await stampsOf(answer.sessions[0]!.id)).status, 'upcoming');
      assert.equal((await ledgerRowsOf(family.ownerId)).length, 2);
      assert.deepEqual(await feedOf(family.ownerId), []);
    },
  );
});
