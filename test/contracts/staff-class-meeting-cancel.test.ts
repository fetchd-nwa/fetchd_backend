import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { and, eq, sql } from 'drizzle-orm';
import type { BookingWire, EnrollmentWithdrawResultWire } from '../../src/contracts/wire.js';
import { db } from '../../src/db/client.js';
import { bookingsRepository } from '../../src/db/repositories/bookingsRepository.js';
import { cohorts, notifications, scheduledNotifications } from '../../src/db/schema/schema.js';
import { withActor } from '../../src/db/tx.js';
import { cancelClassMeetingInTx } from '../../src/lib/cancelClassMeeting.js';
import { chargeBelongsToEnrollment, enrollmentIdentityOf } from '../../src/lib/enrollmentIdentity.js';
import { ApiError } from '../../src/lib/errors.js';
import { registerBookingsRoute } from '../../src/routes/bookings.js';
import { FIXTURE_IDS } from './_fixture.js';
import {
  FIXTURE_MANAGER_PRINCIPAL,
  FIXTURE_OWNER_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  makeContractApp,
  registerFixtureHooks,
} from './_harness.js';
import * as rs from './_requestServices.js';
import {
  DOG_A,
  MON_15_JUN,
  TUE_2_JUN,
  TUE_2_JUN_EVENING,
  WED_17_JUN_6PM,
  classRowState,
  dogName,
  moneyTablesWhole,
  seedClassRun,
  staffCancel,
  staffServiceApp,
  withdrawDogA,
  type ClassRun,
} from './_staffServiceBook.js';
import { makeStripeStub } from './_stripeStub.js';

/**
 * Item 85 part 2 (wire 9.3.0-pre.9; designs/o-staff-book-2.md §2.5, §4 C1–C5): the staff cancel
 * of ONE class meeting through `POST /staff/bookings/:id/cancel`. This dog misses this week and
 * stays in the class: nothing goes back (s26 (a) and (b), "Nothing back: no money, no credit"),
 * her seat is kept, and the dog's first meeting, which the class's payment is filed under, is
 * refused. Her own `POST /bookings/:id/cancel` still refuses every class row (R23).
 *
 * Seeded through the real routes: a six-week run of Class A, Dog A enrolled through `POST
 * /enrollments` on the Stripe stub, so the charge carries its anchor as production writes it.
 */

registerFixtureHooks();

const portalAt = (now: Date) => staffServiceApp(FIXTURE_MANAGER_PRINCIPAL, () => now);

function ok(res: { statusCode: number; body: string }): BookingWire {
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body) as BookingWire;
}

function refused(res: { statusCode: number; body: string }, status: number, code: string, message?: string): void {
  assert.equal(res.statusCode, status, res.body);
  assert.equal(rs.errorCode(res), code, res.body);
  if (message !== undefined) assert.equal(rs.errorMessage(res), message);
}

async function filled(cohortId: string): Promise<number> {
  const [row] = await db.select({ filled: cohorts.filled }).from(cohorts).where(eq(cohorts.id, cohortId));
  return row?.filled ?? -1;
}

/** Her feed rows for one booking. */
async function feedOf(bookingId: string) {
  return db
    .select({ type: notifications.type, title: notifications.title, body: notifications.body })
    .from(notifications)
    .where(and(eq(notifications.ownerId, FIXTURE_IDS.ownerId), eq(notifications.deepLinkId, bookingId)));
}

async function remindersOf(bookingId: string) {
  return db
    .select({ status: scheduledNotifications.status })
    .from(scheduledNotifications)
    .where(
      and(
        eq(scheduledNotifications.bookingId, bookingId),
        eq(scheduledNotifications.type, 'booking-reminder'),
      ),
    );
}

/** Her invoices for Dog A in one run, as filed, oldest first. */
async function invoicesOf(cohortId: string): Promise<Record<string, unknown>[]> {
  const { rows } = await db.execute(
    sql`SELECT amount_cents, status, purpose, booking_id, due_at, paid_charge_id, payment_expected
          FROM invoices WHERE cohort_id = ${cohortId} AND dog_id = ${DOG_A} ORDER BY issued_at`,
  );
  return rows as Record<string, unknown>[];
}

const week = (run: ClassRun, n: number) => {
  const row = run.rows[n - 1];
  assert.ok(row !== undefined, `week ${n}`);
  return row.id;
};

test('C1: Mon 15 Jun, staff cancel Dog A’s Wed 17 Jun with a reason: cancelled, nothing back, her seat kept, her notice', SKIP_WHEN_NO_DB, async () => {
  const run = await seedClassRun();
  const target = week(run, 3);
  const seats = await filled(run.cohortId);
  const money = await moneyTablesWhole();
  assert.deepEqual((await remindersOf(target)).map((r) => r.status), ['pending']);
  const { app, stripe } = portalAt(MON_15_JUN);
  const trap = rs.trapDefaultStripe();
  let wire: BookingWire;
  try {
    wire = ok(await staffCancel(app, target, 'Vet visit'));
  } finally {
    trap.restore();
  }
  assert.deepEqual(trap.calls, []);
  assert.deepEqual(stripe.calls, [], 'the Stripe stub was not called');
  assert.equal(wire.status, 'cancelled');
  assert.equal(wire.cancelled_by, 'staff');
  assert.equal(wire.cancel_reason, 'Vet visit');
  assert.equal(wire.can_cancel, false);
  assert.equal(await filled(run.cohortId), seats, 'cohorts.filled unchanged');
  for (const n of [1, 2, 4, 5, 6]) {
    assert.equal((await classRowState(week(run, n))).status, 'upcoming', `week ${n} live`);
  }
  assert.deepEqual(await moneyTablesWhole(), money, 'every charge, refund, invoice and ledger row as it was');
  const dog = await dogName(DOG_A);
  assert.deepEqual(await feedOf(target), [
    {
      type: 'booking-cancelled',
      title: 'Booking cancelled',
      body: `The school cancelled ${dog}'s ${run.className} on Wed 17 Jun only: "Vet visit". ${dog} is still in the class.`,
    },
  ]);
  assert.deepEqual((await remindersOf(target)).map((r) => r.status), ['cancelled']);
});

test('C1, pay later: Tue 2 Jun, staff cancel week 3 of a run she pays later: her open invoice byte-equal; her withdraw then settles it as on a twin', SKIP_WHEN_NO_DB, async () => {
  // Adopted from the Opus r3 seat's OR3-5 (N-so3-2; Endpoints branch 1.15). C1's run is paid by card, so its invoice
  // arm is vacuous for her; this is the only arm red when a meeting cancel pro-rates her open invoice (MO6,
  // `cancelClassMeeting.ts`, before step 6).
  const run = await seedClassRun({ payLater: true });
  const invoice = await invoicesOf(run.cohortId);
  assert.equal(invoice.length, 1, 'one invoice for the pay-later enrolment');
  assert.equal(invoice[0]?.status, 'open');
  const money = await moneyTablesWhole();

  const target = week(run, 3);
  ok(await staffCancel(portalAt(TUE_2_JUN).app, target, 'Vet visit'));
  assert.deepEqual(await classRowState(target), { status: 'cancelled', cancelledBy: 'staff' });
  assert.deepEqual(await invoicesOf(run.cohortId), invoice, 'her invoice, byte-equal');
  assert.deepEqual(await moneyTablesWhole(), money, 'every charge, refund, invoice and ledger row as it was');

  const twin = await seedClassRun({ payLater: true });
  const withdraw = async (r: ClassRun) => {
    r.setNow(TUE_2_JUN_EVENING);
    const res = await withdrawDogA(r);
    assert.equal(res.statusCode, 200, res.body);
    return JSON.parse(res.body) as EnrollmentWithdrawResultWire;
  };
  const plain = await withdraw(twin);
  assert.deepEqual(await withdraw(run), plain);
  const mine = (await invoicesOf(run.cohortId)).map((r) => r.status);
  const theirs = (await invoicesOf(twin.cohortId)).map((r) => r.status);
  assert.deepEqual(mine, theirs, 'her invoice ends as the twin’s does');
  assert.notEqual(mine[0], 'open', 'the withdraw settled the invoice');
});

test('C2: Tue 2 Jun, the Wed 3 Jun row, the dog’s first: 409, nothing written', SKIP_WHEN_NO_DB, async () => {
  const run = await seedClassRun();
  const first = week(run, 1);
  const money = await moneyTablesWhole();
  refused(
    await staffCancel(portalAt(TUE_2_JUN).app, first, 'Vet visit'),
    409,
    'conflict',
    `booking ${first} is the dog's first meeting of this class, which the class's payment is filed under, so it cannot be cancelled on its own`,
  );
  assert.equal((await classRowState(first)).status, 'upcoming');
  assert.deepEqual(await feedOf(first), []);
  assert.deepEqual(await moneyTablesWhole(), money);
});

test('C3: weeks 2–6 cancelled leave the charge with its live enrolment, and her withdraw settles as on a twin with none cancelled', SKIP_WHEN_NO_DB, async () => {
  /** The reconciler's row-scoped question, asked through the same exported composition it uses. */
  async function rowEnrollmentLive(run: ClassRun): Promise<boolean> {
    const { rows } = await db.execute(sql`
      SELECT booking_id AS "bookingId",
             ((EXTRACT(EPOCH FROM created_at)::numeric * 1000000)::bigint)::text AS "createdAtUs"
        FROM charges WHERE cohort_id = ${run.cohortId} AND dog_id = ${DOG_A}`);
    assert.equal(rows.length, 1, 'one charge for the enrolment');
    const charge = rows[0] as { bookingId: string | null; createdAtUs: string };
    assert.equal(charge.bookingId, week(run, 1), 'the charge is filed under the first meeting');
    const live = await withActor(`owner:${FIXTURE_IDS.ownerId}`, (tx) =>
      bookingsRepository.findLiveBookingsForCohortDog(tx, run.cohortId, DOG_A),
    );
    return chargeBelongsToEnrollment(charge, enrollmentIdentityOf(live));
  }

  const run = await seedClassRun();
  const portal = portalAt(TUE_2_JUN).app;
  const answers: number[] = [];
  for (const n of [1, 2, 3, 4, 5, 6]) answers.push((await staffCancel(portal, week(run, n))).statusCode);
  assert.equal(await rowEnrollmentLive(run), true, 'rowEnrollmentLive');
  assert.deepEqual(answers, [409, 200, 200, 200, 200, 200]);

  const twin = await seedClassRun();
  const settle = async (r: ClassRun) => {
    r.setNow(TUE_2_JUN_EVENING);
    const from = r.stripe.calls.length;
    const res = await withdrawDogA(r);
    assert.equal(res.statusCode, 200, res.body);
    return {
      answer: JSON.parse(res.body) as EnrollmentWithdrawResultWire,
      stripe: r.stripe.calls.slice(from).map((c) => c.method),
    };
  };
  const mine = await settle(run);
  const theirs = await settle(twin);
  assert.deepEqual(mine, theirs);
  assert.equal((await classRowState(week(run, 1))).status, 'cancelled');
});

test('C4: refusals: started 409, cancelled 409, an expired run 404; her own cancel keeps today’s 422', SKIP_WHEN_NO_DB, async () => {
  const run = await seedClassRun();
  const target = week(run, 3);
  refused(
    await staffCancel(portalAt(WED_17_JUN_6PM).app, target),
    409,
    'conflict',
    `booking ${target} is a class meeting that has already started, so it cannot be cancelled`,
  );
  ok(await staffCancel(portalAt(MON_15_JUN).app, target));
  refused(
    await staffCancel(portalAt(MON_15_JUN).app, target),
    409,
    'conflict',
    `booking ${target} is already cancelled`,
  );

  const { app: owner, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
  registerBookingsRoute(owner, { authenticate, now: () => MON_15_JUN, stripe: makeStripeStub() });
  const hers = await owner.inject({
    method: 'POST',
    url: `/bookings/${week(run, 4)}/cancel`,
    headers: { 'idempotency-key': `sb2-c4-${randomUUID()}` },
    payload: {},
  });
  refused(hers, 422, 'invalid_payload', 'group-class bookings cancel via cohort withdraw — not yet implemented');
  assert.equal((await classRowState(week(run, 4))).status, 'upcoming');

  await db.update(cohorts).set({ expiredAt: sql`now()` }).where(eq(cohorts.id, run.cohortId));
  try {
    refused(await staffCancel(portalAt(MON_15_JUN).app, week(run, 5)), 404, 'not_found');
    assert.equal((await classRowState(week(run, 5))).status, 'upcoming');
  } finally {
    await db.update(cohorts).set({ expiredAt: null }).where(eq(cohorts.id, run.cohortId));
  }
});

test('C4: a class row with no run (no road writes one; the schema refuses one) answers 404, never a 500', SKIP_WHEN_NO_DB, async () => {
  // The design names a hand-seeded row (booking-cancel.test.ts seeds one), but
  // `(category = 'group-class') = (cohort_id IS NOT NULL)` (schema.sql) refuses it, so the
  // branch is reached with the row as the cancel read it, its run taken away.
  const run = await seedClassRun();
  const id = week(run, 3);
  const caught = await withActor('staff:sb2-c4', async (tx) => {
    const row = await bookingsRepository.findFullByIdInTx(tx, id);
    assert.ok(row !== undefined);
    return cancelClassMeetingInTx(tx, {
      row: { ...row, cohortId: null },
      now: MON_15_JUN,
      log: { error: () => undefined, warn: () => undefined, info: () => undefined },
    }).then(
      () => undefined,
      (err: unknown) => err,
    );
  });
  assert.ok(caught instanceof ApiError, String(caught));
  assert.equal(caught.code, 'not_found');
  assert.equal(caught.message, `booking ${id} not found`);
  assert.equal((await classRowState(id)).status, 'upcoming');
});

test('C5: can_cancel on class rows, staff reads only, and no extra read for a page with none', SKIP_WHEN_NO_DB, async () => {
  const run = await seedClassRun();
  const repo = bookingsRepository as unknown as Record<string, (...args: unknown[]) => unknown>;
  const original = repo.findFirstLiveClassRowIds;
  let reads = 0;
  repo.findFirstLiveClassRowIds = (...args: unknown[]) => {
    reads += 1;
    return (original as (...a: unknown[]) => unknown).apply(bookingsRepository, args);
  };
  try {
    const read = async (now: Date, query: string) => {
      const res = await portalAt(now).app.inject({ method: 'GET', url: `/staff/bookings${query}` });
      assert.equal(res.statusCode, 200, res.body);
      return (res.json() as BookingWire[]).filter((b) => b.cohort_id === run.cohortId);
    };
    const early = await read(TUE_2_JUN, '?category=group-class');
    assert.deepEqual(
      early.map((b) => [b.id, b.can_cancel]),
      run.rows.map((r, i) => [r.id, i !== 0]),
    );
    assert.ok(reads > 0);

    const atWeek3 = await read(WED_17_JUN_6PM, '?category=group-class');
    assert.equal(atWeek3.find((b) => b.id === week(run, 3))?.can_cancel, false, 'started');
    assert.equal(atWeek3.find((b) => b.id === week(run, 4))?.can_cancel, true);

    ok(await staffCancel(portalAt(MON_15_JUN).app, week(run, 4)));
    const after = await read(MON_15_JUN, '?category=group-class');
    assert.equal(after.some((b) => b.id === week(run, 4)), false, 'a cancelled row is not listed');

    reads = 0;
    const lessons = await portalAt(TUE_2_JUN).app.inject({
      method: 'GET',
      url: '/staff/bookings?category=private-lesson',
    });
    assert.equal(lessons.statusCode, 200, lessons.body);
    const { app: owner, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
    registerBookingsRoute(owner, { authenticate, now: () => TUE_2_JUN, stripe: makeStripeStub() });
    const herRead = await owner.inject({ method: 'GET', url: '/bookings?view=upcoming' });
    assert.equal(herRead.statusCode, 200, herRead.body);
    const hers = herRead.json() as BookingWire[];
    const herClassRows = hers.filter((b) => b.cohort_id === run.cohortId);
    assert.ok(herClassRows.length > 0, 'her read lists the class rows');
    for (const row of herClassRows) assert.equal('can_cancel' in row, false, 'her read carries none');
    assert.equal(reads, 0, 'no class read for a page with no class row, nor for her read');
  } finally {
    repo.findFirstLiveClassRowIds = original as (...args: unknown[]) => unknown;
  }
});
