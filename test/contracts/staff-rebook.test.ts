import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, before, describe, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { and, eq, sql } from 'drizzle-orm';
import type {
  BookingWire,
  CreditMoveWire,
  DayCapacityWire,
  PostBookingOrdersResponse,
  PostStaffBookingsRebookCheckResponse,
  PostStaffBookingsRebookResponse,
  PostStaffOwnerBookingOrdersResponse,
} from '../../src/contracts/wire.js';
import { deepLinkToPath } from '../../src/contracts/wire.js';
import { db } from '../../src/db/client.js';
import { bookingDogs, bookings, dayCapacity } from '../../src/db/schema/schema.js';
import { verb } from './_checkinFixture.js';
import { restoreDaySeeds } from './_dayFixture.js';
import { FIXTURE_IDS } from './_fixture.js';
import {
  FIXTURE_MANAGER_PRINCIPAL,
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
  herOrder,
  ledgerRowsOf,
  lotBalance,
  makeClock,
  newKey,
  ok,
  pendingReminders,
  plantFamily,
  rebook,
  rebookCheck,
  refusedWith,
  removeLeftoverFamilies,
  removePlantedFamilies,
  stampsOf,
  staffBookApp,
  staffCreate,
  type Family,
} from './_staffBookFixture.js';

/**
 * O-STAFF-BOOK part 1, the change (items 85 and 60; designs/o-staff-book.md §4 SB3 g-h, SB5,
 * SB6b, SB9, SB10, SB11, SB14-SB17, with §13 AM1-AM6): `POST /staff/bookings/:id/rebook` and its
 * check cancel ONE upcoming day session and book its replacement through her order core, in one
 * transaction. The worked example (§1) runs here as rows 2 to 4.
 */

// First: a crashed earlier run's families would refuse the fixture's re-seed (their signatures).
before(removeLeftoverFamilies);
registerFixtureHooks();

const MANAGER = FIXTURE_MANAGER_PRINCIPAL;
const TRAINER = FIXTURE_STAFF_PRINCIPAL;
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
  await db.execute(sql`
    UPDATE credit_settings
       SET booking_outlives_lot_expiry_enabled = false, expiry_enforced_enabled = true,
           returned_credit_expiry_months = 1, updated_by_staff_id = NULL`);
  await restoreDaySeeds();
});

/** One clock; the manager's, the trainer's and (per family) her own app on it. */
function world(start: Date = FRI_4_MORNING) {
  const clock = makeClock(start);
  return {
    clock,
    manager: staffBookApp(MANAGER, { clock }).app,
    trainer: staffBookApp(TRAINER, { clock }).app,
    hers: (family: Family) => staffBookApp(family.principal, { clock }).app,
  };
}

async function staffName(id: string): Promise<string> {
  const { rows } = await db.execute(sql`SELECT name FROM staff WHERE id = ${id}`);
  return (rows[0] as { name: string }).name;
}

/** Jordan Blake with Brodie and Ollie and two lots in one pool (the worked example's, by default). */
async function jordan(
  args: {
    name?: string;
    l1?: number;
    l2?: number;
    mode?: 'school' | 'daycare';
    alumniBrodie?: boolean;
  } = {},
): Promise<Family & { l1: string; l2: string }> {
  const family = await plantFamily({
    name: args.name ?? 'Jordan Blake',
    dogNames: ['Brodie', 'Ollie'],
    alumni: [args.alumniBrodie === true, false],
  });
  const mode = args.mode ?? 'daycare';
  const l1 = await family.lot({ credits: args.l1 ?? 2, expiresAt: L1_ENDS, mode });
  const l2 = await family.lot({ credits: args.l2 ?? 4, expiresAt: L2_ENDS, mode });
  return { ...family, l1, l2 };
}

/** Brodie and Ollie, one program at Bentonville on `dates`. */
function both(
  family: Family,
  dates: string[],
  extra: Record<string, unknown> = {},
  category: 'day-school' | 'day-care' = 'day-care',
) {
  return { parts: [dayPart({ dogs: family.dogIds, dates, category })], ...extra };
}

/** A rebook body: the session's dogs to one date. */
function moveTo(
  family: Family,
  date: string,
  args: {
    extra?: Record<string, unknown>;
    category?: 'day-school' | 'day-care';
    location?: 'bentonville' | 'fayetteville';
    afterSchool?: Record<string, string[]>;
    dogs?: readonly string[];
  } = {},
) {
  return {
    part: dayPart({
      dogs: args.dogs ?? family.dogIds,
      dates: [date],
      ...(args.category !== undefined ? { category: args.category } : {}),
      ...(args.location !== undefined ? { location: args.location } : {}),
      ...(args.afterSchool !== undefined ? { after_school: args.afterSchool } : {}),
    }),
    ...(args.extra ?? {}),
  };
}

/** A staff create that must land; answers its one session's id. */
async function booked(
  app: FastifyInstance,
  family: Family,
  body: Record<string, unknown>,
): Promise<string> {
  const answer = ok<PostStaffOwnerBookingOrdersResponse>(
    await staffCreate(app, family.ownerId, body),
    201,
  );
  const [session] = answer.sessions;
  assert.ok(session !== undefined);
  return session.id;
}

async function closeDate(location: 'bentonville' | 'fayetteville', date: string): Promise<void> {
  capOverrides.push({ location, date });
  await db.insert(dayCapacity).values({ location, date, capacityDogs: 0 });
}

async function availabilityOf(app: FastifyInstance, date: string): Promise<DayCapacityWire> {
  const res = await app.inject({
    method: 'GET',
    url: `/availability?from=${date}&to=${date}&location=bentonville`,
  });
  const [day] = ok<DayCapacityWire[]>(res);
  assert.ok(day !== undefined, res.body);
  return day;
}

/** One session as the staff read of the family's bookings has it. */
async function staffRead(app: FastifyInstance, ownerId: string, id: string): Promise<BookingWire> {
  const rows = ok<BookingWire[]>(
    await app.inject({ method: 'GET', url: `/staff/owners/${ownerId}/bookings?from=2037-12-01` }),
  );
  const row = rows.find((r) => r.id === id);
  assert.ok(row !== undefined, `the staff read has ${id}`);
  return row;
}

/** One session as her own read has it. */
async function herRead(app: FastifyInstance, id: string): Promise<BookingWire> {
  return ok<BookingWire>(await app.inject({ method: 'GET', url: `/bookings/${id}` }));
}

const STAMP_KEYS = ['booked_by_staff', 'over_capacity', 'over_capacity_by_staff'] as const;

function noStamps(wire: BookingWire, what: string): void {
  for (const key of STAMP_KEYS) assert.equal(key in wire, false, `${what}: no ${key}`);
}

const move = (
  count: number,
  expiresOn: string,
  args: { live?: boolean; tier?: 'regular' | 'alumni' } = {},
): CreditMoveWire => ({
  location: 'bentonville',
  mode: 'daycare',
  tier: args.tier ?? 'regular',
  count,
  expires_on: expiresOn,
  live: args.live ?? true,
});

/** The rows a refusal must leave as they were, and the old session's reminders. */
async function untouched(family: Family, sessionId: string) {
  const rows = await familyRows(family.ownerId);
  const reminders = await pendingReminders(sessionId);
  return async (what: string): Promise<void> => {
    assert.equal(await familyRows(family.ownerId), rows, `${what}: nothing written`);
    assert.equal(await pendingReminders(sessionId), reminders, `${what}: the reminders stand`);
    assert.equal((await stampsOf(sessionId)).cancelReason, null, `${what}: the old session stands`);
  };
}

// ---- the worked example, rows 2 to 4 (SB10, SB11 a-b, SB17) ---------------------------------------

describe('the worked example: change over a full day, change with credits moving, then the built one-dog cancel', () => {
  test(
    'rows 2 to 4: the checks write nothing, the moves and her notices are exact, the pool reads 4, 4, 4, then 5',
    SKIP_WHEN_NO_DB,
    async () => {
      const w = world();
      const family = await jordan();
      const [brodie, ollie] = family.dogIds as [string, string];
      const s1 = await booked(w.manager, family, both(family, [DAY.TUE_8]));
      assert.deepEqual([await lotBalance(family.l1), await lotBalance(family.l2)], [0, 4]);
      await fillCell('bentonville', DAY.WED_9, 15);

      // Row 2: Mon 7 Dec 16:10, Tue -> Wed over a full day.
      w.clock.set(at(DAY.MON_7, '16:10'));
      const beforeChecks = await familyRows(family.ownerId);
      assert.deepEqual(
        refusedWith(await rebookCheck(w.manager, s1, moveTo(family, DAY.WED_9)), 422, 'insufficient_capacity'),
        {
          kind: 'insufficient_capacity',
          location: 'bentonville',
          date: DAY.WED_9,
          openings_remaining: 0,
          requested: 2,
        },
      );
      const wed = await availabilityOf(w.manager, DAY.WED_9);
      assert.deepEqual([wed.capacity_dogs, wed.booked_dogs], [15, 15]);
      const listed = { override_capacity: [{ location: 'bentonville', date: DAY.WED_9 }] };
      const check = ok<PostStaffBookingsRebookCheckResponse>(
        await rebookCheck(w.manager, s1, moveTo(family, DAY.WED_9, { extra: listed })),
      );
      assert.deepEqual(check.returned, [
        { dog_id: brodie, location: 'bentonville', mode: 'daycare', tier: 'regular', count: 1 },
        { dog_id: ollie, location: 'bentonville', mode: 'daycare', tier: 'regular', count: 1 },
      ]);
      assert.deepEqual(check.plan, check.returned);
      assert.deepEqual(check.credit_moves, [], 'SB11 (a): the same lot');
      // SB10: both checks, refused and accepted, wrote nothing.
      assert.equal(await familyRows(family.ownerId), beforeChecks);

      // The trainer may not list it; without it the full day refuses. A closed day refuses listed.
      refusedWith(
        await rebook(w.trainer, s1, moveTo(family, DAY.WED_9, { extra: listed })),
        403,
        'capacity_override_role_required',
      );
      refusedWith(await rebook(w.trainer, s1, moveTo(family, DAY.WED_9)), 422, 'insufficient_capacity');
      refusedWith(
        await rebook(
          w.manager,
          s1,
          moveTo(family, DAY.SAT_12, { extra: { override_capacity: [{ location: 'bentonville', date: DAY.SAT_12 }] } }),
        ),
        422,
        'insufficient_capacity',
      );
      assert.equal(await familyRows(family.ownerId), beforeChecks, 'the refused writes wrote nothing');

      const k2 = newKey('k2');
      const row2 = ok<PostStaffBookingsRebookResponse>(
        await rebook(w.manager, s1, moveTo(family, DAY.WED_9, { extra: listed }), k2),
      );
      assert.equal(row2.cancelled.id, s1);
      assert.equal(row2.cancelled.status, 'cancelled');
      assert.equal(row2.cancelled.cancelled_by, 'staff');
      assert.equal(row2.cancelled.cancel_reason, 'Moved to Wed 9 Dec');
      assert.equal(row2.order.owner_id, family.ownerId);
      assert.equal(row2.order.charge_status, 'none');
      assert.deepEqual(row2.credit_moves, []);
      assert.equal(row2.family_told, true);
      const [s2wire] = row2.sessions;
      assert.ok(s2wire !== undefined);
      const s2 = s2wire.id;
      const managerName = await staffName(MANAGER_ID);
      assert.deepEqual(s2wire.booked_by_staff, { staff_id: MANAGER_ID, name: managerName });
      assert.equal(s2wire.over_capacity, true);
      assert.deepEqual(await stampsOf(s2), {
        status: 'upcoming',
        bookedBy: MANAGER_ID,
        over: true,
        overBy: MANAGER_ID,
        cancelReason: null,
        cancelledBy: null,
      });
      assert.deepEqual([await lotBalance(family.l1), await lotBalance(family.l2)], [0, 4]);
      const wedAfter = await availabilityOf(w.manager, DAY.WED_9);
      assert.deepEqual([wedAfter.remaining_dogs, wedAfter.booked_dogs], [0, 17]);
      // SB17: one row for the change, none for the old session's cancel.
      const feed2 = await feedOf(family.ownerId);
      assert.deepEqual(feed2.slice(1), [
        {
          type: 'booking-confirmed',
          title: 'Booking moved',
          body: "The school moved Brodie and Ollie's day care at Bentonville on Tue 8 Dec to Wed 9 Dec. Your credits didn't change.",
          deepLinkPath: deepLinkToPath({ kind: 'booking', id: s2 }),
          deepLinkId: s2,
        },
      ]);
      assert.equal(feed2.filter((n) => n.type === 'booking-cancelled').length, 0);
      // SB9: the new debits carry the changer; the cancel's UPDATE is the manager's in the audit log.
      const debits = (await ledgerRowsOf(family.ownerId)).filter(
        (r) => r.bookingId === s2 && r.reason === 'booking-debit',
      );
      const byDog = (rows: (string | null)[][]) =>
        [...rows].sort((a, b) => String(a[0]).localeCompare(String(b[0])));
      assert.deepEqual(
        byDog(debits.map((r) => [r.dogId, r.lotId, r.createdByStaffId])),
        byDog([
          [brodie, family.l1, MANAGER_ID],
          [ollie, family.l1, MANAGER_ID],
        ]),
      );
      const audit = await db.execute(sql`
        SELECT actor FROM audit_log WHERE table_name = 'bookings' AND row_pk = ${s1} AND op = 'UPDATE'`);
      assert.ok(
        (audit.rows as { actor: string }[]).some((r) => r.actor === `staff:${MANAGER_ID}`),
        JSON.stringify(audit.rows),
      );

      // A replay answers as stored and writes nothing; a NEW key meets the cancelled row.
      const afterRow2 = await familyRows(family.ownerId);
      const replay = await rebook(w.manager, s1, moveTo(family, DAY.WED_9, { extra: listed }), k2);
      assert.deepEqual(ok<PostStaffBookingsRebookResponse>(replay), row2);
      assert.equal(await familyRows(family.ownerId), afterRow2);
      refusedWith(await rebook(w.manager, s1, moveTo(family, DAY.WED_9, { extra: listed })), 409, 'conflict');
      assert.equal(await familyRows(family.ownerId), afterRow2);

      // Row 3: Tue 8 Dec 09:00, Wed -> Mon 14 Dec: the returns land in L1, which cannot pay 14 Dec.
      w.clock.set(at(DAY.TUE_8, '09:00'));
      const row3 = ok<PostStaffBookingsRebookResponse>(
        await rebook(w.manager, s2, moveTo(family, DAY.MON_14)),
      );
      assert.deepEqual(row3.credit_moves, [move(2, '2037-12-10'), move(-2, '2037-12-31')]);
      assert.deepEqual([await lotBalance(family.l1), await lotBalance(family.l2)], [2, 2]);
      assert.equal((await availabilityOf(w.manager, DAY.WED_9)).booked_dogs, 15);
      const [s3wire] = row3.sessions;
      assert.ok(s3wire !== undefined);
      // Booked by the manager (carried), on a day with room: no over-cap stamp.
      assert.deepEqual(await stampsOf(s3wire.id), {
        status: 'upcoming',
        bookedBy: MANAGER_ID,
        over: false,
        overBy: null,
        cancelReason: null,
        cancelledBy: null,
      });
      const feed3 = await feedOf(family.ownerId);
      assert.deepEqual(feed3.at(-1), {
        type: 'booking-confirmed',
        title: 'Booking moved',
        body: "The school moved Brodie and Ollie's day care at Bentonville on Wed 9 Dec to Mon 14 Dec. +2 credits, back to your Bentonville daycare credits (expires 10 Dec). 2 credits used from your Bentonville daycare credits that expire 31 Dec.",
        deepLinkPath: deepLinkToPath({ kind: 'booking', id: s3wire.id }),
        deepLinkId: s3wire.id,
      });
      assert.equal(feed3.length, 3);

      // Row 4: Fri 11 Dec 18:05, the built one-dog cancel: +1 into L2, her debit's lot.
      w.clock.set(at(DAY.FRI_11, '18:05'));
      const mon14Before = (await availabilityOf(w.manager, DAY.MON_14)).booked_dogs ?? -1;
      assert.ok(mon14Before >= 2, 'Mon 14 Dec counts her two dogs');
      const res = await w.manager.inject({
        method: 'POST',
        url: `/staff/bookings/${s3wire.id}/dogs/${ollie}/cancel`,
        headers: { 'idempotency-key': newKey('ollie') },
        payload: { reason: 'Ollie is sick' },
      });
      ok<BookingWire>(res);
      assert.deepEqual([await lotBalance(family.l1), await lotBalance(family.l2)], [2, 3]);
      assert.equal((await availabilityOf(w.manager, DAY.MON_14)).booked_dogs, mon14Before - 1);
    },
  );
});

// ---- SB3 g-h, SB5, SB15: the refusals, in order, each writing nothing --------------------------

describe('SB15 and SB5: every rebook refusal, in the wire order, leaves every row as it was', () => {
  test(
    'parse and bounds, then the plain read, then under the lock, then her core after the cancel ran: each refused, nothing written, the old reminders pending',
    SKIP_WHEN_NO_DB,
    async () => {
      const w = world();
      const family = await jordan({ l2: 12 });
      const [brodie] = family.dogIds as [string, string];
      const s1 = await booked(w.manager, family, both(family, [DAY.TUE_8]));
      await booked(w.manager, family, both(family, [DAY.THU_10]));
      assert.ok((await pendingReminders(s1)) > 0, 'the session has a reminder to keep');
      const stranger = await plantFamily({ name: 'Casey Moss', dogNames: ['Pip'] });
      const lesson = randomUUID();
      await db.insert(bookings).values({
        id: lesson,
        ownerId: family.ownerId,
        leadDogId: brodie,
        category: 'private-lesson',
        scheduledAt: at(DAY.TUE_15, '10:00').toISOString(),
        durationMinutes: 60,
        location: 'bentonville',
      });
      await db.insert(bookingDogs).values({ bookingId: lesson, dogId: brodie, isLead: true });
      await fillCell('bentonville', DAY.WED_9, 15);
      const wed = moveTo(family, DAY.WED_9);

      const cases: [string, () => Promise<{ statusCode: number; body: string }>, number, string][] = [
        // The route: the parse and the body's bounds.
        ['a body naming owner_id', () => rebook(w.manager, s1, { ...wed, owner_id: stranger.ownerId }), 400, 'bad_request'],
        [
          'two dates',
          () => rebook(w.manager, s1, { part: dayPart({ dogs: family.dogIds, dates: [DAY.WED_9, DAY.FRI_11] }) }),
          422,
          'invalid_payload',
        ],
        [
          'two cells',
          () =>
            rebook(w.manager, s1, {
              ...wed,
              override_capacity: [
                { location: 'bentonville', date: DAY.WED_9 },
                { location: 'fayetteville', date: DAY.WED_9 },
              ],
            }),
          422,
          'invalid_payload',
        ],
        [
          "a cell other than the part's",
          () => rebook(w.manager, s1, { ...wed, override_capacity: [{ location: 'bentonville', date: DAY.FRI_11 }] }),
          422,
          'invalid_payload',
        ],
        // The plain read.
        ['no such booking', () => rebook(w.manager, randomUUID(), wed), 404, 'not_found'],
        ['a lesson', () => rebook(w.manager, lesson, wed), 422, 'invalid_payload'],
        [
          'a dog not on it',
          () => rebook(w.manager, s1, moveTo(family, DAY.WED_9, { dogs: [brodie, stranger.dogIds[0] as string] })),
          422,
          'invalid_payload',
        ],
        // Under the lock.
        ['the live dogs are not the set', () => rebook(w.manager, s1, moveTo(family, DAY.WED_9, { dogs: [brodie] })), 422, 'invalid_payload'],
        ['nothing changed', () => rebook(w.manager, s1, moveTo(family, DAY.TUE_8)), 422, 'invalid_payload'],
        // Her core, after the cancel ran inside the transaction (SB5).
        ['already booked that day', () => rebook(w.manager, s1, moveTo(family, DAY.THU_10)), 422, 'already_booked'],
        ['a full day, unlisted', () => rebook(w.trainer, s1, wed), 422, 'insufficient_capacity'],
        ['a closed day', () => rebook(w.manager, s1, moveTo(family, DAY.SAT_12)), 422, 'insufficient_capacity'],
        ['short of credits', () => rebook(w.manager, s1, moveTo(family, DAY.MON_4_JAN)), 422, 'credits_short'],
      ];
      for (const [what, send, status, code] of cases) {
        const same = await untouched(family, s1);
        refusedWith(await send(), status, code);
        await same(what);
      }

      // A create refused at the credit plan writes nothing either.
      const same = await untouched(family, s1);
      refusedWith(await staffCreate(w.manager, family.ownerId, both(family, [DAY.MON_4_JAN])), 422, 'credits_short');
      await same('a create short of credits');

      // SB3 (h): the family's account expired since, Brodie still live.
      await db.execute(sql`UPDATE owners SET expired_at = now() WHERE id = ${family.ownerId}`);
      {
        const stands = await untouched(family, s1);
        refusedWith(await rebook(w.trainer, s1, moveTo(family, DAY.FRI_11)), 404, 'not_found');
        await stands('the family expired since');
      }
      await db.execute(sql`UPDATE owners SET expired_at = NULL WHERE id = ${family.ownerId}`);

      // Its day ended.
      w.clock.set(at(DAY.TUE_8, '17:45'));
      {
        const stands = await untouched(family, s1);
        refusedWith(await rebook(w.manager, s1, moveTo(family, DAY.FRI_11)), 409, 'session_ended');
        await stands('its day ended');
      }

      // A dog checked in.
      w.clock.set(at(DAY.TUE_8, '08:00'));
      ok(await verb(w.manager, { bookingId: s1, dogId: brodie, verb: 'check-in', key: newKey('in') }));
      {
        const stands = await untouched(family, s1);
        refusedWith(await rebook(w.manager, s1, moveTo(family, DAY.FRI_11)), 409, 'session_checked_in');
        await stands('a dog checked in');
      }

      // Pending its top-up's charge, then cancelled.
      await db.execute(sql`UPDATE bookings SET status = 'payment-pending' WHERE id = ${s1}`);
      {
        const stands = await untouched(family, s1);
        refusedWith(await rebook(w.manager, s1, moveTo(family, DAY.FRI_11)), 409, 'payment_pending');
        await stands('payment pending');
      }
      await db.execute(sql`UPDATE bookings SET status = 'cancelled', cancelled_at = now() WHERE id = ${s1}`);
      {
        const stands = await untouched(family, s1);
        refusedWith(await rebook(w.manager, s1, moveTo(family, DAY.FRI_11)), 409, 'conflict');
        await stands('cancelled');
      }
    },
  );
});

// ---- SB3 g, SB16 after a change, AM3 and AM6 ---------------------------------------------------

describe('SB3 (g), SB16, AM3, AM6: the family is the old row, and the stamps follow who booked', () => {
  test(
    "a trainer's booking moved over the cap by a manager: the trainer still booked it, the manager is the overrider; her read shows neither",
    SKIP_WHEN_NO_DB,
    async () => {
      const w = world();
      const family = await jordan();
      const s1 = await booked(w.trainer, family, both(family, [DAY.TUE_8]));
      await fillCell('bentonville', DAY.WED_9, 15);
      const answer = ok<PostStaffBookingsRebookResponse>(
        await rebook(
          w.manager,
          s1,
          moveTo(family, DAY.WED_9, { extra: { override_capacity: [{ location: 'bentonville', date: DAY.WED_9 }] } }),
        ),
      );
      assert.equal(answer.order.owner_id, family.ownerId, 'the old row binds the family');
      const [s2] = answer.sessions;
      assert.ok(s2 !== undefined);
      assert.deepEqual(await stampsOf(s2.id), {
        status: 'upcoming',
        bookedBy: TRAINER_ID,
        over: true,
        overBy: MANAGER_ID,
        cancelReason: null,
        cancelledBy: null,
      });
      const staffWire = await staffRead(w.manager, family.ownerId, s2.id);
      assert.deepEqual(staffWire.booked_by_staff, { staff_id: TRAINER_ID, name: await staffName(TRAINER_ID) });
      assert.equal(staffWire.over_capacity, true);
      assert.deepEqual(staffWire.over_capacity_by_staff, {
        staff_id: MANAGER_ID,
        name: await staffName(MANAGER_ID),
      });
      noStamps(await herRead(w.hers(family), s2.id), 'her read');
      // SB9: the manager's cancel UPDATE, in the audit log.
      const audit = await db.execute(sql`
        SELECT actor FROM audit_log WHERE table_name = 'bookings' AND row_pk = ${s1} AND op = 'UPDATE'`);
      assert.ok((audit.rows as { actor: string }[]).some((r) => r.actor === `staff:${MANAGER_ID}`));
    },
  );
});

// ---- SB6b: the same cell on a rebook ------------------------------------------------------------

describe('SB6b: the same cell on a rebook re-takes its own seats', () => {
  const tick = (dogId: string) => ({ [dogId]: [DAY.WED_9] });

  test(
    '(1) a trainer changes after-school on a full day: books, no role needed, the over-cap stamp kept; (2) back under the cap, dropped; SB16: the manager still booked it',
    SKIP_WHEN_NO_DB,
    async () => {
      const w = world();
      const family = await jordan({ mode: 'school', l1: 4, l2: 8 });
      const [brodie] = family.dogIds as [string, string];
      await fillCell('bentonville', DAY.WED_9, 15, { category: 'day-school' });
      const s = await booked(
        w.manager,
        family,
        both(family, [DAY.WED_9], { override_capacity: [{ location: 'bentonville', date: DAY.WED_9 }] }, 'day-school'),
      );
      assert.equal((await stampsOf(s)).over, true);

      const ticked = ok<PostStaffBookingsRebookResponse>(
        await rebook(w.trainer, s, moveTo(family, DAY.WED_9, { category: 'day-school', afterSchool: tick(brodie) })),
      );
      const [s2] = ticked.sessions;
      assert.ok(s2 !== undefined);
      assert.deepEqual(await stampsOf(s2.id), {
        status: 'upcoming',
        bookedBy: MANAGER_ID,
        over: true,
        overBy: MANAGER_ID,
        cancelReason: null,
        cancelledBy: null,
      });
      assert.equal(ticked.cancelled.cancel_reason, 'After-school changed');
      assert.deepEqual(ticked.credit_moves, []);
      const feed = await feedOf(family.ownerId);
      assert.deepEqual(
        [feed.at(-1)?.title, feed.at(-1)?.body],
        [
          'Booking changed',
          "The school changed after-school for Brodie and Ollie's day school at Bentonville on Wed 9 Dec. Brodie now stays for after-school. Your credits didn't change.",
        ],
      );
      assert.deepEqual((await staffRead(w.manager, family.ownerId, s2.id)).booked_by_staff, {
        staff_id: MANAGER_ID,
        name: await staffName(MANAGER_ID),
      });

      // (2) The day empties; unticking now finds room: the over-cap stamp goes, the booker stays.
      await clearFill();
      const unticked = ok<PostStaffBookingsRebookResponse>(
        await rebook(w.trainer, s2.id, moveTo(family, DAY.WED_9, { category: 'day-school' })),
      );
      const [s3] = unticked.sessions;
      assert.ok(s3 !== undefined);
      assert.deepEqual(await stampsOf(s3.id), {
        status: 'upcoming',
        bookedBy: MANAGER_ID,
        over: false,
        overBy: null,
        cancelReason: null,
        cancelledBy: null,
      });
    },
  );

  test('(3) the day closed since: 422 insufficient_capacity, the old session stands', SKIP_WHEN_NO_DB, async () => {
    const w = world();
    const family = await jordan({ mode: 'school', l1: 4, l2: 8 });
    const [brodie] = family.dogIds as [string, string];
    const s = await booked(w.manager, family, both(family, [DAY.WED_9], {}, 'day-school'));
    await closeDate('bentonville', DAY.WED_9);
    const stands = await untouched(family, s);
    refusedWith(
      await rebook(w.trainer, s, moveTo(family, DAY.WED_9, { category: 'day-school', afterSchool: tick(brodie) })),
      422,
      'insufficient_capacity',
    );
    await stands('the day closed since');
    assert.equal((await stampsOf(s)).status, 'upcoming');
  });

  test(
    '(4) never anew: her own booking on a day a manager put at 17 of 15, unticked by a trainer, stays (NULL, false, NULL); SB16: the staff read shows no stamp',
    SKIP_WHEN_NO_DB,
    async () => {
      const w = world();
      const family = await jordan({ mode: 'school', l1: 4, l2: 8 });
      const [brodie] = family.dogIds as [string, string];
      await fillCell('bentonville', DAY.WED_9, 13, { category: 'day-school' });
      const hers = ok<PostBookingOrdersResponse>(
        await herOrder(w.hers(family), {
          parts: [dayPart({ dogs: family.dogIds, dates: [DAY.WED_9], category: 'day-school', after_school: tick(brodie) })],
        }),
        201,
      );
      const [mine] = hers.sessions;
      assert.ok(mine !== undefined);
      const other = await jordan({ name: 'Riley Stone', mode: 'school', l1: 4, l2: 8 });
      await booked(
        w.manager,
        other,
        both(other, [DAY.WED_9], { override_capacity: [{ location: 'bentonville', date: DAY.WED_9 }] }, 'day-school'),
      );
      assert.equal((await availabilityOf(w.manager, DAY.WED_9)).booked_dogs, 17);

      const answer = ok<PostStaffBookingsRebookResponse>(
        await rebook(w.trainer, mine.id, moveTo(family, DAY.WED_9, { category: 'day-school' })),
      );
      const [changed] = answer.sessions;
      assert.ok(changed !== undefined);
      assert.deepEqual(await stampsOf(changed.id), {
        status: 'upcoming',
        bookedBy: null,
        over: false,
        overBy: null,
        cancelReason: null,
        cancelledBy: null,
      });
      noStamps(await staffRead(w.manager, family.ownerId, changed.id), 'the staff read of her changed booking');
      noStamps(changed, 'the rebook answer');
      assert.equal(
        (await feedOf(family.ownerId)).at(-1)?.body,
        "The school changed after-school for Brodie and Ollie's day school at Bentonville on Wed 9 Dec. Brodie no longer stays for after-school. Your credits didn't change.",
      );
    },
  );
});

// ---- SB11 c-g: credit_moves and the notices ------------------------------------------------------

describe('SB11: credit_moves at the grain her notices print', () => {
  test(
    '(c, d) mixed lots: one return into L1, one into a fresh lot (its debit\'s lot dies tonight), the new day drawing one each from L1 and L2',
    SKIP_WHEN_NO_DB,
    async () => {
      const w = world();
      const family = await plantFamily({ name: 'Jordan Blake', dogNames: ['Brodie', 'Ollie'] });
      const dying = await family.lot({ credits: 1, expiresAt: at(DAY.TUE_8, '18:00').toISOString() });
      const l1 = await family.lot({ credits: 1, expiresAt: L1_ENDS });
      const l2 = await family.lot({ credits: 4, expiresAt: L2_ENDS });
      const s = await booked(w.manager, family, both(family, [DAY.TUE_8]));
      assert.deepEqual([await lotBalance(dying), await lotBalance(l1)], [0, 0]);

      w.clock.set(at(DAY.TUE_8, '09:00'));
      const answer = ok<PostStaffBookingsRebookResponse>(
        await rebook(w.manager, s, moveTo(family, DAY.WED_9)),
      );
      const fresh = await db.execute(sql`
        SELECT to_char(expires_at AT TIME ZONE 'America/Chicago', 'YYYY-MM-DD') AS day,
               to_char(expires_at AT TIME ZONE 'America/Chicago', 'FMDD Mon') AS words
          FROM credit_ledger WHERE owner_id = ${family.ownerId} AND reason = 'settlement-return' AND lot_id IS NULL`);
      const freshLot = fresh.rows[0] as { day: string; words: string } | undefined;
      assert.ok(freshLot !== undefined, 'a return opened a fresh lot');
      assert.deepEqual(answer.credit_moves, [move(1, freshLot.day), move(-1, '2037-12-31')]);
      assert.deepEqual([await lotBalance(l1), await lotBalance(l2)], [0, 3]);
      assert.equal(
        (await feedOf(family.ownerId)).at(-1)?.body,
        `The school moved Brodie and Ollie's day care at Bentonville on Tue 8 Dec to Wed 9 Dec. +1 credit, back to your Bentonville daycare credits (expires ${freshLot.words}). 1 credit used from your Bentonville daycare credits that expire 31 Dec.`,
      );
    },
  );

  test("(e) a dead lot, enforcement on: the return lands in it (months 0) and reads live: false", SKIP_WHEN_NO_DB, async () => {
    const w = world();
    const family = await plantFamily({ name: 'Jordan Blake', dogNames: ['Brodie'] });
    const doomed = await family.lot({ credits: 1, expiresAt: L1_ENDS });
    await family.lot({ credits: 2, expiresAt: L2_ENDS });
    const s = await booked(w.manager, family, { parts: [dayPart({ dogs: family.dogIds, dates: [DAY.TUE_8] })] });
    // The lot's date passes in the database's own clock; returns now land in their debit's lot.
    await db.execute(sql`UPDATE credit_ledger SET expires_at = '2026-11-19T18:00:00Z' WHERE id = ${doomed}`);
    await db.execute(sql`UPDATE credit_settings SET returned_credit_expiry_months = 0`);
    const answer = ok<PostStaffBookingsRebookResponse>(
      await rebook(w.manager, s, moveTo(family, DAY.WED_9)),
    );
    assert.deepEqual(answer.credit_moves, [move(1, '2026-11-19', { live: false }), move(-1, '2037-12-31')]);
    assert.equal(
      (await feedOf(family.ownerId)).at(-1)?.body,
      "The school moved Brodie's day care at Bentonville on Tue 8 Dec to Wed 9 Dec. 1 credit came back, but its date, 19 Nov, has passed. Message us if you'd like it extended. 1 credit used from your Bentonville daycare credits that expire 31 Dec.",
    );
  });

  test(
    "(f, g) alumni: the moves carry the ledger's tier and the rebook's text says alumni; her cancel notices, family and staff, read as at the base",
    SKIP_WHEN_NO_DB,
    async () => {
      const w = world();
      const family = await plantFamily({ name: 'Jordan Blake', dogNames: ['Brodie'], alumni: [true] });
      await family.lot({ credits: 1, expiresAt: L1_ENDS, tier: 'alumni' });
      await family.lot({ credits: 2, expiresAt: L2_ENDS, tier: 'alumni' });
      const one = (date: string) => ({ parts: [dayPart({ dogs: family.dogIds, dates: [date] })] });
      const s = await booked(w.manager, family, one(DAY.TUE_8));

      w.clock.set(at(DAY.TUE_8, '09:00'));
      const answer = ok<PostStaffBookingsRebookResponse>(
        await rebook(w.manager, s, moveTo(family, DAY.MON_14)),
      );
      assert.deepEqual(answer.credit_moves, [
        move(1, '2037-12-10', { tier: 'alumni' }),
        move(-1, '2037-12-31', { tier: 'alumni' }),
      ]);
      assert.equal(
        (await feedOf(family.ownerId)).at(-1)?.body,
        "The school moved Brodie's day care at Bentonville on Tue 8 Dec to Mon 14 Dec. +1 credit, back to your Bentonville alumni daycare credits (expires 10 Dec). 1 credit used from your Bentonville alumni daycare credits that expire 31 Dec.",
      );
      const [mon14] = answer.sessions;
      assert.ok(mon14 !== undefined);

      // (g) Her own cancel of an alumni-paid day, then a staff cancel with a reason: her
      // `booking-cancelled` words, unchanged (no alumni word; `creditLine` is untouched).
      ok<BookingWire>(
        await w.hers(family).inject({
          method: 'POST',
          url: `/bookings/${mon14.id}/cancel`,
          headers: { 'idempotency-key': newKey('her-cancel') },
          payload: {},
        }),
      );
      const tue15 = await booked(w.manager, family, one(DAY.TUE_15));
      ok<BookingWire>(
        await w.manager.inject({
          method: 'POST',
          url: `/staff/bookings/${tue15}/cancel`,
          headers: { 'idempotency-key': newKey('staff-cancel') },
          payload: { reason: 'Closed for a burst pipe' },
        }),
      );
      const cancels = (await feedOf(family.ownerId)).filter((n) => n.type === 'booking-cancelled');
      assert.deepEqual(
        cancels.map((n) => n.body),
        [
          "You cancelled Brodie's day care, Mon 14 Dec. +1 credit, back to your Bentonville daycare credits (expires 31 Dec).",
          'The school cancelled Brodie\'s day care on Tue 15 Dec: "Closed for a burst pipe". +1 credit, back to your Bentonville daycare credits (expires 31 Dec).',
        ],
      );
    },
  );

  test(
    "(h) B-11a's quoted reason: one ending in '.', '!' or '?' takes no second stop, any other keeps the added one",
    SKIP_WHEN_NO_DB,
    async () => {
      const w = world();
      const family = await jordan();
      let session = await booked(w.manager, family, both(family, [DAY.TUE_8]));
      // Back and forth between Tue 8 and Wed 9 Dec: the same lot each way, so the credits line is fixed.
      const there = { from: 'Tue 8 Dec', to: 'Wed 9 Dec', date: DAY.WED_9 };
      const back = { from: 'Wed 9 Dec', to: 'Tue 8 Dec', date: DAY.TUE_8 };
      const steps = [
        { ...there, reason: 'Family asked.', quoted: '“Family asked.”' },
        { ...back, reason: 'Closed for a burst pipe', quoted: '“Closed for a burst pipe”.' },
        { ...there, reason: 'Can she come Wednesday?', quoted: '“Can she come Wednesday?”' },
        { ...back, reason: 'Pipe burst!', quoted: '“Pipe burst!”' },
      ];
      for (const step of steps) {
        const answer = ok<PostStaffBookingsRebookResponse>(
          await rebook(
            w.manager,
            session,
            moveTo(family, step.date, { extra: { reason: step.reason } }),
          ),
        );
        const [next] = answer.sessions;
        assert.ok(next !== undefined);
        assert.equal(
          (await feedOf(family.ownerId)).find((n) => n.deepLinkId === next.id)?.body,
          `The school moved Brodie and Ollie's day care at Bentonville on ${step.from} to ${step.to}. ${step.quoted} Your credits didn't change.`,
          step.reason,
        );
        session = next.id;
      }
    },
  );
});

// ---- SB14: cancel plus book equals hers ----------------------------------------------------------

describe('SB14: a rebook is a cancel plus a book', () => {
  test(
    'twin families: a rebook Tue -> Mon 14 Dec, against a staff cancel then a staff create of the same, end with the same lots and session states',
    SKIP_WHEN_NO_DB,
    async () => {
      const w = world();
      const viaRebook = await jordan();
      const viaTwo = await jordan({ name: 'Riley Stone' });
      const a1 = await booked(w.manager, viaRebook, both(viaRebook, [DAY.TUE_8]));
      const b1 = await booked(w.manager, viaTwo, both(viaTwo, [DAY.TUE_8]));

      const a = ok<PostStaffBookingsRebookResponse>(
        await rebook(w.manager, a1, moveTo(viaRebook, DAY.MON_14)),
      );
      ok<BookingWire>(
        await w.manager.inject({
          method: 'POST',
          url: `/staff/bookings/${b1}/cancel`,
          headers: { 'idempotency-key': newKey('twin-cancel') },
          payload: {},
        }),
      );
      const b2 = await booked(w.manager, viaTwo, both(viaTwo, [DAY.MON_14]));

      const lots = async (f: { l1: string; l2: string }) => [await lotBalance(f.l1), await lotBalance(f.l2)];
      assert.deepEqual(await lots(viaRebook), await lots(viaTwo));
      assert.deepEqual(await lots(viaRebook), [2, 2]);
      const [a2] = a.sessions;
      assert.ok(a2 !== undefined);
      const state = async (id: string) => {
        const s = await stampsOf(id);
        return [s.status, s.cancelledBy, s.bookedBy, s.over];
      };
      assert.deepEqual([await state(a1), await state(a2.id)], [await state(b1), await state(b2)]);
      // Each old session's debits stay on it, each matched by its return.
      const onOld = async (ownerId: string, id: string) =>
        (await ledgerRowsOf(ownerId)).filter((r) => r.bookingId === id).map((r) => [r.reason, r.delta]).sort();
      assert.deepEqual(await onOld(viaRebook.ownerId, a1), await onOld(viaTwo.ownerId, b1));
    },
  );
});
