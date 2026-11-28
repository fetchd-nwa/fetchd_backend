import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, test } from 'node:test';
import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import type pg from 'pg';
import { db } from '../../src/db/client.js';
import { pool } from '../../src/db/pool.js';
import { dogsRepository } from '../../src/db/repositories/dogsRepository.js';
import {
  bookingDogs,
  bookings,
  charges,
  creditLedger,
  dogCompletedPrograms,
  dogs as dogsTable,
  refunds,
  scheduledNotifications,
} from '../../src/db/schema/schema.js';
import { withTransaction } from '../../src/db/tx.js';
import { redis } from '../../src/redis.js';
import { CURRICULUM_PROGRAMS } from '../../src/lib/alumni.js';
import { bucketToChicagoDate } from '../../src/lib/chicagoDate.js';
import { enqueueBookingReminders } from '../../src/lib/enqueueBookingReminders.js';
import { registerStaffAlumniRoute } from '../../src/routes/staffAlumni.js';
import { D, ENDS_31_DEC, WED_18_NOV, clearOrderWorld, orderApp, part, post } from './_bookingOrderFixture.js';
import {
  at,
  boardApp,
  cancelNotices,
  createSession,
  makeClock,
  removeSessions,
  verb,
  type Clock,
} from './_checkinFixture.js';
import { createAlumniDog, createBookableDog, removeDogs } from './_dayFixture.js';
import { FIXTURE_IDS } from './_fixture.js';
import {
  FIXTURE_OWNER_ROLE_PRINCIPAL,
  FIXTURE_STAFF_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  makeContractApp,
  registerFixtureHooks,
} from './_harness.js';
import { clearPlantedPools, plantLot, waitForBlockedBackends } from './_poolFixture.js';
import { SAT, appOf, lotP, postRefund, world } from './_refundWorld.js';

/**
 * Her #43 (wire 9.3.0-pre.2; designs/alumni-leftover-days.md §4.1 B1-B9, B11, B13, B14; B10 is
 * in `checkin-lock-order.test.ts`, B12 in `staff-owner-credits.test.ts`; build DECISIONS 788,
 * 789, 1061): the save that records a dog's fifth course cancels her leftover day-school days,
 * each through the staff one-dog cancel inside the record's transaction, and each credit comes
 * back as on any cancel. No money moves.
 *
 * Fix 1 (both round-1 seats' M1; DECISIONS 1182): B15 and B16, a staff-owned dog has her
 * courses recorded and becomes alumni, and nothing of hers is cancelled. B17 (the Fable seat's
 * L1, its C1): the save's cache wipe (§2.4 step 7).
 *
 * `lot_is_live` reads Postgres `now()`, so every lot here expires after the REAL clock, and the
 * route's injected clock sits inside that window (§4's note). Sessions are planted on weekdays
 * after the real today.
 */

registerFixtureHooks();

const LAST = CURRICULUM_PROGRAMS[CURRICULUM_PROGRAMS.length - 1] as string;
const dogs: string[] = [];
const sessions: string[] = [];
const restorers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const restore of restorers.splice(0).reverse()) await restore();
  await removeSessions(sessions.splice(0));
  await clearOrderWorld();
  await clearPlantedPools();
});
after(async () => {
  if (dogs.length > 0) await db.delete(dogCompletedPrograms).where(inArray(dogCompletedPrograms.dogId, dogs));
  await removeDogs(dogs);
});

/** The n weekdays after the real Chicago today, `YYYY-MM-DD`. */
function weekdaysAhead(count: number): string[] {
  const out: string[] = [];
  for (let n = 1; out.length < count; n += 1) {
    const day = bucketToChicagoDate(new Date(Date.now() + n * 86_400_000));
    const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
    if (weekday !== 0 && weekday !== 6) out.push(day);
  }
  return out;
}
const DAYS = weekdaysAhead(6);
const TODAY = DAYS[0] as string; // the record's day ("Thu 10 Dec")
const MON = DAYS[1] as string;
const TUE = DAYS[2] as string;
const WED = DAYS[3] as string;
/** The pack's own date ("Sun 20 Dec 09:10"): weeks after every day here, and the real clock. */
const PACK_EXPIRES = at(bucketToChicagoDate(new Date(Date.now() + 40 * 86_400_000)), '09:10');

function alumniApp(clock: Clock, principal = FIXTURE_STAFF_PRINCIPAL) {
  const { app, authenticate } = makeContractApp(principal);
  registerStaffAlumniRoute(app, { authenticate, now: clock.now });
  return app;
}

function record(app: ReturnType<typeof alumniApp>, dogId: string, program = LAST, key = `b43-${randomUUID()}`) {
  return app.inject({
    method: 'POST',
    url: `/staff/dogs/${dogId}/completed-programs`,
    headers: { 'idempotency-key': key },
    payload: { program },
  });
}

/** A family dog with four live courses: the next save of the fifth makes her alumni. */
async function fourCourses(name: string): Promise<string> {
  const dogId = await createBookableDog(dogs);
  await db.update(dogsTable).set({ name }).where(eq(dogsTable.id, dogId));
  await db.insert(dogCompletedPrograms).values(
    CURRICULUM_PROGRAMS.slice(0, -1).map((program) => ({
      dogId,
      program,
      completedByStaffId: FIXTURE_IDS.staffRachelId,
    })),
  );
  return dogId;
}

/** Every other live dog of the family is set aside (removed), so `dogId` is her only dog. */
async function onlyDog(dogId: string): Promise<void> {
  const others = await db
    .update(dogsTable)
    .set({ expiredAt: new Date().toISOString() })
    .where(
      and(eq(dogsTable.ownerId, FIXTURE_IDS.ownerId), ne(dogsTable.id, dogId), isNull(dogsTable.expiredAt)),
    )
    .returning({ id: dogsTable.id });
  restorers.push(async () => {
    if (others.length === 0) return;
    await db
      .update(dogsTable)
      .set({ expiredAt: null })
      .where(inArray(dogsTable.id, others.map((o) => o.id)));
  });
}

async function statusOf(bookingId: string): Promise<string | undefined> {
  const [row] = await db.select({ status: bookings.status }).from(bookings).where(eq(bookings.id, bookingId));
  return row?.status;
}

/** Is her share of this booking still live? */
async function shareLive(bookingId: string, dogId: string): Promise<boolean> {
  const [row] = await db
    .select({ expiredAt: bookingDogs.expiredAt })
    .from(bookingDogs)
    .where(and(eq(bookingDogs.bookingId, bookingId), eq(bookingDogs.dogId, dogId)));
  return row !== undefined && row.expiredAt === null;
}

async function lotRemaining(lotId: string): Promise<number> {
  const { rows } = await db.execute(
    sql`SELECT (lot.delta + COALESCE((SELECT SUM(a.delta) FROM credit_ledger a WHERE a.lot_id = lot.id), 0))::int AS r
          FROM credit_ledger lot WHERE lot.id = ${lotId}`,
  );
  return (rows[0] as { r: number }).r;
}

async function ledgerRowsOf(bookingIds: readonly string[]) {
  return db.select().from(creditLedger).where(inArray(creditLedger.bookingId, [...bookingIds]));
}

/** "Mon 14 Dec", as every who-line names a session's day (`orderRows.ts`, en-GB). */
function sessionDay(date: string): string {
  return at(date, '07:30').toLocaleDateString('en-GB', {
    timeZone: 'America/Chicago',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  });
}
function shownDate(instant: Date): string {
  return instant.toLocaleDateString('en-GB', { timeZone: 'America/Chicago', day: 'numeric', month: 'short' });
}

test(
  "B1 #43: the fifth course's save → 201 in today's shape; her two booked days are cancelled; two settlement-returns name their debits, back into the pack's lot with its date unchanged; no refunds row",
  SKIP_WHEN_NO_DB,
  async () => {
    const dogId = await fourCourses('Juniper');
    const lotId = await plantLot({ credits: 2, expiresAt: PACK_EXPIRES, location: 'fayetteville' });
    const mon = await createSession({ dogIds: [dogId], date: MON, lotId, location: 'fayetteville', ledger: sessions });
    const tue = await createSession({ dogIds: [dogId], date: TUE, lotId, location: 'fayetteville', ledger: sessions });
    assert.equal(await lotRemaining(lotId), 0);
    const refundsBefore = (await db.select({ id: refunds.id }).from(refunds)).length;

    const res = await record(alumniApp(makeClock(at(TODAY, '15:12'))), dogId);
    assert.equal(res.statusCode, 201, res.body);
    const body = res.json() as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), ['completed_programs', 'dog_id', 'is_alumni']);
    assert.equal(body.is_alumni, true);

    for (const session of [mon, tue]) {
      assert.equal(await statusOf(session.bookingId), 'cancelled');
      const rows = await ledgerRowsOf([session.bookingId]);
      const returns = rows.filter((r) => r.reason === 'settlement-return');
      assert.equal(returns.length, 1, JSON.stringify(rows));
      assert.equal(returns[0]?.reversesEntryId, session.debitIds.get(dogId));
      assert.equal(returns[0]?.lotId, lotId, 'the credit went to another lot');
    }
    assert.equal(await lotRemaining(lotId), 2);
    const [lot] = await db.select({ expiresAt: creditLedger.expiresAt }).from(creditLedger).where(eq(creditLedger.id, lotId));
    assert.equal(Date.parse(lot?.expiresAt ?? ''), PACK_EXPIRES.getTime(), "the lot's date moved");
    assert.equal((await db.select({ id: refunds.id }).from(refunds)).length, refundsBefore);
  },
);

test(
  "B2 #43: today's day cancels while she is still expected and the day has not ended; checked in at 08:05 it stands; recorded after pickup close it stands",
  SKIP_WHEN_NO_DB,
  async () => {
    const lotId = await plantLot({ credits: 3, expiresAt: PACK_EXPIRES, location: 'fayetteville' });
    const cases: [string, string, boolean, boolean][] = [
      ['not checked in, 15:12', '15:12', false, true],
      ['checked in at 08:05', '15:12', true, false],
      ['recorded after pickup close', '23:30', false, false],
    ];
    for (const [name, recordedAt, checkedIn, cancels] of cases) {
      const dogId = await fourCourses(`Today ${name.slice(0, 6)}`);
      const today = await createSession({ dogIds: [dogId], date: TODAY, lotId, location: 'fayetteville', ledger: sessions });
      if (checkedIn) {
        const board = boardApp(FIXTURE_STAFF_PRINCIPAL, makeClock(at(TODAY, '08:05')));
        const inRes = await verb(board, { bookingId: today.bookingId, dogId, verb: 'check-in' });
        assert.equal(inRes.statusCode, 200, inRes.body);
      }
      const res = await record(alumniApp(makeClock(at(TODAY, recordedAt))), dogId);
      assert.equal(res.statusCode, 201, `${name}: ${res.body}`);
      assert.equal(await statusOf(today.bookingId), cancels ? 'cancelled' : 'upcoming', name);
    }
  },
);

test(
  "B3 #43: a day she shares with another dog: her share alone is stamped cancelled, the day stays upcoming for him, its queued reminder names him, and her one credit comes back",
  SKIP_WHEN_NO_DB,
  async () => {
    const dogId = await fourCourses('Juniper');
    const brother = await createBookableDog(dogs);
    const lotId = await plantLot({ credits: 2, expiresAt: PACK_EXPIRES, location: 'fayetteville' });
    const shared = await createSession({ dogIds: [dogId, brother], date: MON, lotId, location: 'fayetteville', ledger: sessions });
    await withTransaction((tx) =>
      enqueueBookingReminders(tx, {
        bookingId: shared.bookingId,
        ownerId: FIXTURE_IDS.ownerId,
        leadDogId: dogId,
        category: 'day-school',
        scheduledAt: at(MON, '07:30'),
      }),
    );
    const res = await record(alumniApp(makeClock(at(TODAY, '15:12'))), dogId);
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(await statusOf(shared.bookingId), 'upcoming');
    assert.equal(await shareLive(shared.bookingId, dogId), false, 'her share stands');
    assert.equal(await shareLive(shared.bookingId, brother), true, "his share went too");
    const reminders = await db
      .select({ dogId: scheduledNotifications.dogId, status: scheduledNotifications.status })
      .from(scheduledNotifications)
      .where(eq(scheduledNotifications.dedupeKey, `booking-reminder:${shared.bookingId}`));
    assert.deepEqual(reminders.map((r) => r.dogId), [brother]);
    assert.equal(await lotRemaining(lotId), 1, 'her one credit is back, his is still spent');
  },
);

test('B4 #43, guard: her day care stays (a category filter too wide)', SKIP_WHEN_NO_DB, async () => {
  const dogId = await fourCourses('Juniper');
  const lotId = await plantLot({ credits: 1, expiresAt: PACK_EXPIRES, location: 'fayetteville', mode: 'daycare' });
  const care = await createSession({
    dogIds: [dogId],
    date: WED,
    lotId,
    location: 'fayetteville',
    category: 'day-care',
    ledger: sessions,
  });
  const res = await record(alumniApp(makeClock(at(TODAY, '15:12'))), dogId);
  assert.equal(res.statusCode, 201, res.body);
  assert.equal(await statusOf(care.bookingId), 'upcoming');
});

test(
  "B5 #43: one booking-cancelled feed row per day, quoting the school: '<Name> is alumni now' while another dog can use day school; with a Message-us sentence when she is the family's only dog",
  SKIP_WHEN_NO_DB,
  async () => {
    for (const only of [false, true]) {
      const dogId = await fourCourses(only ? 'Solo' : 'Juniper');
      if (only) await onlyDog(dogId);
      const lotId = await plantLot({ credits: 2, expiresAt: PACK_EXPIRES, location: 'fayetteville' });
      const mon = await createSession({ dogIds: [dogId], date: MON, lotId, location: 'fayetteville', ledger: sessions });
      const tue = await createSession({ dogIds: [dogId], date: TUE, lotId, location: 'fayetteville', ledger: sessions });
      const res = await record(alumniApp(makeClock(at(TODAY, '15:12'))), dogId);
      assert.equal(res.statusCode, 201, res.body);
      const name = only ? 'Solo' : 'Juniper';
      const quote = only ? `${name} is alumni now. Message us about your unused days` : `${name} is alumni now`;
      // One transaction writes both, so their `created_at` ties: compare them as a set.
      const rows = await cancelNotices([mon.bookingId, tue.bookingId]);
      assert.deepEqual(
        rows.map((r) => r.body).sort(),
        [MON, TUE].map(
          (date) =>
            `The school cancelled ${name}'s day school on ${sessionDay(date)}: "${quote}". +1 credit, back to your Fayetteville day-school credits (expires ${shownDate(PACK_EXPIRES)}).`,
        ).sort(),
      );
      for (const restore of restorers.splice(0).reverse()) await restore();
    }
  },
);

test(
  'B6 #43, guard: (a) a replay with the same key answers the first body and writes nothing; (b) a re-save with a new key flips nothing and cancels nothing',
  SKIP_WHEN_NO_DB,
  async () => {
    const dogId = await fourCourses('Juniper');
    const lotId = await plantLot({ credits: 1, expiresAt: PACK_EXPIRES, location: 'fayetteville' });
    const mon = await createSession({ dogIds: [dogId], date: MON, lotId, location: 'fayetteville', ledger: sessions });
    const app = alumniApp(makeClock(at(TODAY, '15:12')));
    const key = `b6-${randomUUID()}`;
    const first = await record(app, dogId, LAST, key);
    assert.equal(first.statusCode, 201, first.body);
    const counts = async () => ({
      shares: (await db.select().from(bookingDogs).where(eq(bookingDogs.dogId, dogId))).length,
      ledger: (await db.select().from(creditLedger).where(eq(creditLedger.ownerId, FIXTURE_IDS.ownerId))).length,
    });
    const before = await counts();
    const replay = await record(app, dogId, LAST, key);
    assert.equal(replay.statusCode, 201);
    assert.equal(replay.body, first.body);
    assert.deepEqual(await counts(), before);

    // (b) A day-school share seeded after the flip (as an import or POST /bookings could).
    const later = await createSession({ dogIds: [dogId], date: TUE, location: 'fayetteville', ledger: sessions });
    const again = await record(app, dogId);
    assert.equal(again.statusCode, 201, again.body);
    assert.equal(await statusOf(later.bookingId), 'upcoming');
    assert.equal(await statusOf(mon.bookingId), 'cancelled');
    assert.equal((await ledgerRowsOf([later.bookingId])).length, 0);
  },
);

test(
  'B7 #43, guard: an imported alumni dog (no levels, one day-school day) has her five levels ticked: nothing is cancelled (the trigger is the flip, not five live levels)',
  SKIP_WHEN_NO_DB,
  async () => {
    const dogId = await createAlumniDog(dogs);
    const lotId = await plantLot({ credits: 1, expiresAt: PACK_EXPIRES, location: 'fayetteville' });
    const mon = await createSession({ dogIds: [dogId], date: MON, lotId, location: 'fayetteville', ledger: sessions });
    const app = alumniApp(makeClock(at(TODAY, '15:12')));
    for (const program of CURRICULUM_PROGRAMS) {
      const res = await record(app, dogId, program);
      assert.equal(res.statusCode, 201, res.body);
    }
    assert.equal(await statusOf(mon.bookingId), 'upcoming');
    assert.equal(await lotRemaining(lotId), 0);
  },
);

test(
  'B8 #43: a candidate day waiting on a card payment → 409 conflict, and nothing is written: no level, not alumni, nothing cancelled',
  SKIP_WHEN_NO_DB,
  async () => {
    const dogId = await fourCourses('Juniper');
    const lotId = await plantLot({ credits: 2, expiresAt: PACK_EXPIRES, location: 'fayetteville' });
    const mon = await createSession({ dogIds: [dogId], date: MON, lotId, location: 'fayetteville', ledger: sessions });
    await createSession({ dogIds: [dogId], date: TUE, location: 'fayetteville', status: 'payment-pending', ledger: sessions });
    const res = await record(alumniApp(makeClock(at(TODAY, '15:12'))), dogId);
    assert.equal(res.statusCode, 409, res.body);
    const error = (res.json() as { error: { code: string; message: string } }).error;
    assert.equal(error.code, 'conflict');
    assert.equal(
      error.message,
      'Juniper has a day-school day waiting on a card payment. Save this again in a few minutes.',
    );
    const levels = await db
      .select()
      .from(dogCompletedPrograms)
      .where(and(eq(dogCompletedPrograms.dogId, dogId), isNull(dogCompletedPrograms.expiredAt)));
    assert.equal(levels.length, CURRICULUM_PROGRAMS.length - 1);
    const [dog] = await db.select({ isAlumni: dogsTable.isAlumni }).from(dogsTable).where(eq(dogsTable.id, dogId));
    assert.equal(dog?.isAlumni, false);
    assert.equal(await statusOf(mon.bookingId), 'upcoming');
  },
);

test('B9 #43: markAlumni reports the flip: true once, then false', SKIP_WHEN_NO_DB, async () => {
  const dogId = await createBookableDog(dogs);
  const first = await withTransaction((tx) => dogsRepository.markAlumni(tx, dogId));
  const second = await withTransaction((tx) => dogsRepository.markAlumni(tx, dogId));
  assert.equal(first, true);
  assert.equal(second, false);
});

/** Her live, upcoming day-school shares, by any road. */
async function liveDaySchoolShares(dogId: string): Promise<string[]> {
  const rows = await db
    .select({ id: bookings.id })
    .from(bookings)
    .innerJoin(bookingDogs, eq(bookingDogs.bookingId, bookings.id))
    .where(
      and(
        eq(bookingDogs.dogId, dogId),
        isNull(bookingDogs.expiredAt),
        eq(bookings.category, 'day-school'),
        eq(bookings.status, 'upcoming'),
        isNull(bookings.expiredAt),
      ),
    );
  return rows.map((r) => r.id);
}

test(
  'B11 #43: the record and POST /booking-orders for the same dog, in both orders and at once: no live upcoming day-school share is left for her',
  SKIP_WHEN_NO_DB,
  async () => {
    await plantLot({ credits: 6, expiresAt: ENDS_31_DEC, location: 'bentonville' });
    const order = orderApp({ clock: makeClock(WED_18_NOV) });
    const alumni = alumniApp(makeClock(WED_18_NOV));
    const book = (dogId: string) =>
      post(order.app, { parts: [part({ category: 'day-school', dogs: [dogId], dates: [D.FRI] })] });

    // The order first: the record then finds the day and cancels it.
    const first = await fourCourses('Ordered');
    const ordered = await book(first);
    assert.equal(ordered.statusCode, 201, ordered.body);
    assert.equal((await record(alumni, first)).statusCode, 201);
    assert.deepEqual(await liveDaySchoolShares(first), []);

    // The record first: the order reads her flag and refuses.
    const second = await fourCourses('Recorded');
    assert.equal((await record(alumni, second)).statusCode, 201);
    const refused = await book(second);
    assert.equal(refused.statusCode, 422, refused.body);
    assert.equal((refused.json() as { error: { code: string } }).error.code, 'alumni_no_day_school');
    assert.deepEqual(await liveDaySchoolShares(second), []);

    // At once: both queue behind her held `dog:` key, and whichever wins, she keeps no day.
    const third = await fourCourses('Raced');
    const held: pg.PoolClient = await pool.connect();
    await held.query('BEGIN');
    await held.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`dog:${third}`]);
    let both: Promise<{ statusCode: number; body: string }>[] = [];
    try {
      both = [book(third), record(alumni, third)];
      await waitForBlockedBackends(2);
    } finally {
      await held.query('ROLLBACK');
      held.release();
    }
    const [raceOrder, raceRecord] = await Promise.all(both);
    assert.equal(raceRecord?.statusCode, 201, raceRecord?.body);
    assert.ok(raceOrder?.statusCode === 201 || raceOrder?.statusCode === 422, raceOrder?.body);
    assert.deepEqual(await liveDaySchoolShares(third), []);
  },
);

test(
  "B13 #43: after the cancel, the pack's refund proposal pays her two returned credits at its own price; the owner's refund mints one adjustment of -2; a trainer is refused",
  SKIP_WHEN_NO_DB,
  async () => {
    const w = world();
    const bought = await lotP(w.stripe);
    const dogId = await fourCourses('Juniper');
    try {
      // Six days spent before the clock (Sat 23 Oct 2027), two booked after it.
      const spent = ['2027-10-11', '2027-10-12', '2027-10-13', '2027-10-14', '2027-10-15', '2027-10-18'];
      for (const date of spent) {
        await createSession({ dogIds: [dogId], date, lotId: bought.lotId, ledger: sessions });
      }
      for (const date of ['2027-10-25', '2027-10-26']) {
        await createSession({ dogIds: [dogId], date, lotId: bought.lotId, ledger: sessions });
      }
      const recorded = await record(alumniApp(makeClock(SAT)), dogId);
      assert.equal(recorded.statusCode, 201, recorded.body);

      const owner = appOf(FIXTURE_OWNER_ROLE_PRINCIPAL, w);
      const proposal = await owner.inject({
        method: 'GET',
        url: `/staff/payments/${bought.chargeId}/refund-proposal`,
      });
      assert.equal(proposal.statusCode, 200, proposal.body);
      const p = proposal.json() as {
        proposed_cents: number;
        per_credit_cents: number;
        unbooked_unspent_credits: number;
        booked_ahead: { count: number };
      };
      assert.deepEqual(
        {
          proposed_cents: p.proposed_cents,
          per_credit_cents: p.per_credit_cents,
          unbooked_unspent_credits: p.unbooked_unspent_credits,
          booked_ahead: p.booked_ahead.count,
        },
        { proposed_cents: 11400, per_credit_cents: 5700, unbooked_unspent_credits: 2, booked_ahead: 0 },
      );

      const trainer = await postRefund(appOf(FIXTURE_STAFF_PRINCIPAL, w), {
        payment_id: bought.chargeId,
        amount_cents: 11400,
        credits_to_remove: 2,
      });
      assert.equal(trainer.statusCode, 403, trainer.body);
      assert.equal((trainer.json() as { error: { code: string } }).error.code, 'refund_role_required');

      const refunded = await postRefund(owner, {
        payment_id: bought.chargeId,
        amount_cents: 11400,
        credits_to_remove: 2,
        reason: 'Unused day school: Juniper is alumni',
      });
      assert.equal(refunded.statusCode, 201, refunded.body);
      const adjustments = (
        await db.select().from(creditLedger).where(eq(creditLedger.lotId, bought.lotId))
      ).filter((r) => r.reason === 'adjustment');
      assert.deepEqual(adjustments.map((r) => r.delta), [-2]);
    } finally {
      await removeSessions(sessions.splice(0));
      await db.execute(sql`DELETE FROM credit_ledger WHERE lot_id = ${bought.lotId} OR id = ${bought.lotId}`);
      await db.delete(refunds).where(eq(refunds.chargeId, bought.chargeId));
      await db.delete(charges).where(eq(charges.id, bought.chargeId));
    }
  },
);

test(
  'B14 #43, guard: un-recording the fifth course after the cancel leaves her alumni and her days cancelled',
  SKIP_WHEN_NO_DB,
  async () => {
    const dogId = await fourCourses('Juniper');
    const lotId = await plantLot({ credits: 1, expiresAt: PACK_EXPIRES, location: 'fayetteville' });
    const mon = await createSession({ dogIds: [dogId], date: MON, lotId, location: 'fayetteville', ledger: sessions });
    const app = alumniApp(makeClock(at(TODAY, '15:12')));
    assert.equal((await record(app, dogId)).statusCode, 201);
    const undone = await app.inject({
      method: 'DELETE',
      url: `/staff/dogs/${dogId}/completed-programs/${LAST}`,
      headers: { 'idempotency-key': `b14-${randomUUID()}` },
    });
    assert.equal(undone.statusCode, 200, undone.body);
    assert.equal((undone.json() as { is_alumni: boolean }).is_alumni, true);
    assert.equal(await statusOf(mon.bookingId), 'cancelled');
    assert.equal(await lotRemaining(lotId), 1);
  },
);

/**
 * A staff-owned dog (`owner_id` NULL, `staff_owner_id` set: the dogs CHECK, exactly one of the
 * two). Back to the family after the test, so the fixture's teardown and this file's removal
 * take her as they take every other dog here.
 */
async function staffDog(name: string, courses: number): Promise<string> {
  const dogId = await createBookableDog(dogs);
  await db
    .update(dogsTable)
    .set({ name, ownerId: null, staffOwnerId: FIXTURE_IDS.staffDonavanId })
    .where(eq(dogsTable.id, dogId));
  restorers.push(async () => {
    await db
      .update(dogsTable)
      .set({ ownerId: FIXTURE_IDS.ownerId, staffOwnerId: null })
      .where(eq(dogsTable.id, dogId));
  });
  if (courses > 0) {
    await db.insert(dogCompletedPrograms).values(
      CURRICULUM_PROGRAMS.slice(0, courses).map((program) => ({
        dogId,
        program,
        completedByStaffId: FIXTURE_IDS.staffRachelId,
      })),
    );
  }
  return dogId;
}

test(
  'B15 #43 fix 1 (M1, the Fable seat\'s S1): a staff-owned dog has her five courses recorded one by one: the GET and every POST answer, and the fifth makes her alumni',
  SKIP_WHEN_NO_DB,
  async () => {
    const dogId = await staffDog('Staff Pup', 0);
    const app = alumniApp(makeClock(at(TODAY, '15:12')));
    const read = await app.inject({ method: 'GET', url: `/staff/dogs/${dogId}/completed-programs` });
    assert.equal(read.statusCode, 200, read.body);
    const statuses: number[] = [];
    let last = '';
    for (const program of CURRICULUM_PROGRAMS) {
      const res = await record(app, dogId, program);
      statuses.push(res.statusCode);
      last = res.body;
    }
    assert.deepEqual(statuses, CURRICULUM_PROGRAMS.map(() => 201), last);
    assert.equal((JSON.parse(last) as { is_alumni: boolean }).is_alumni, true);
    const [dog] = await db.select({ isAlumni: dogsTable.isAlumni }).from(dogsTable).where(eq(dogsTable.id, dogId));
    assert.equal(dog?.isAlumni, true);
  },
);

test(
  'B16 #43 fix 1 (M1, the Opus seat\'s P5): a staff-owned dog with four courses has her fifth recorded → 201 and alumni; a day-school day she holds (planted by SQL: no booking road books one) is not cancelled, and no credit moves',
  SKIP_WHEN_NO_DB,
  async () => {
    const dogId = await staffDog('Staff Pup', 4);
    const lotId = await plantLot({ credits: 1, expiresAt: PACK_EXPIRES, location: 'fayetteville' });
    const mon = await createSession({ dogIds: [dogId], date: MON, lotId, location: 'fayetteville', ledger: sessions });
    assert.equal(await lotRemaining(lotId), 0);
    const app = alumniApp(makeClock(at(TODAY, '15:12')));
    const read = await app.inject({ method: 'GET', url: `/staff/dogs/${dogId}/completed-programs` });
    assert.equal(read.statusCode, 200, read.body);

    const res = await record(app, dogId);
    assert.equal(res.statusCode, 201, res.body);
    const body = res.json() as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), ['completed_programs', 'dog_id', 'is_alumni']);
    assert.equal(body.is_alumni, true);
    assert.equal((body.completed_programs as unknown[]).length, CURRICULUM_PROGRAMS.length);

    // The ruling (DECISIONS 1182): no owner, so no pool a credit could go back to; nothing cancels.
    assert.equal(await statusOf(mon.bookingId), 'upcoming');
    assert.equal(await shareLive(mon.bookingId, dogId), true);
    assert.deepEqual(
      (await ledgerRowsOf([mon.bookingId])).map((r) => r.reason),
      ['booking-debit'],
    );
    assert.equal(await lotRemaining(lotId), 0);
    assert.deepEqual(await cancelNotices([mon.bookingId]), []);
  },
);

test(
  "B17 #43 fix 1 (the Fable seat's L1, its C1): the save that cancels a Fayetteville day wipes her credits cache and Fayetteville's availability cache, and keeps Bentonville's; a save that cancels nothing wipes none of them",
  SKIP_WHEN_NO_DB,
  async () => {
    const app = alumniApp(makeClock(at(TODAY, '15:12')));
    const keys = [
      `credits:${FIXTURE_IDS.ownerId}:b17`,
      'avail:fayetteville:b17',
      'avail:bentonville:b17',
    ];
    const plant = async () => {
      for (const key of keys) await redis.set(key, '"stale"', 'EX', 300);
    };
    const present = async () => Promise.all(keys.map((key) => redis.exists(key)));
    try {
      const quiet = await fourCourses('Quiet');
      await plant();
      const nothing = await record(app, quiet);
      assert.equal(nothing.statusCode, 201, nothing.body);
      assert.equal((nothing.json() as { is_alumni: boolean }).is_alumni, true);
      assert.deepEqual(await present(), [1, 1, 1], 'a save that cancels nothing wipes nothing');

      const dogId = await fourCourses('Juniper');
      const lotId = await plantLot({ credits: 1, expiresAt: PACK_EXPIRES, location: 'fayetteville' });
      const mon = await createSession({ dogIds: [dogId], date: MON, lotId, location: 'fayetteville', ledger: sessions });
      await plant();
      const res = await record(app, dogId);
      assert.equal(res.statusCode, 201, res.body);
      assert.equal(await statusOf(mon.bookingId), 'cancelled');
      assert.deepEqual(await present(), [0, 0, 1], 'her credits and Fayetteville wiped, Bentonville kept');
    } finally {
      await redis.del(...keys);
    }
  },
);
