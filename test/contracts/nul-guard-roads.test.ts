import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, test } from 'node:test';
import { eq, inArray } from 'drizzle-orm';
import {
  bookings,
  charges,
  cohorts as cohortsTable,
  idempotencyKeys,
  invoices,
  orders,
} from '../../src/db/schema/schema.js';
import { db } from '../../src/db/client.js';
import { db as poolDb } from '../_poolBoundDb.js';
import { invoicesRepository } from '../../src/db/repositories/invoicesRepository.js';
import { registerDogsRoute } from '../../src/routes/dogs.js';
import { registerEnrollmentsRoute } from '../../src/routes/enrollments.js';
import { registerInvoicesRoute } from '../../src/routes/invoices.js';
import { registerVetsRoute } from '../../src/routes/vets.js';
import { at, boardApp, createSession, makeClock, removeSessions, verb } from './_checkinFixture.js';
import { createBookableDog, removeDogs } from './_dayFixture.js';
import { FIXTURE_IDS, FIXTURE_NOW } from './_fixture.js';
import {
  FIXTURE_OWNER_PRINCIPAL,
  FIXTURE_STAFF_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  makeContractApp,
  registerFixtureHooks,
  registerRequestServicesOn,
} from './_harness.js';
import {
  MONEY_TABLES,
  assertNothingWritten,
  idempotencyRows,
  movedTables,
  nulMessage,
  tableSnapshot,
} from './_nulGuard.js';
import { clearPlantedPools, plantLot } from './_poolFixture.js';
import * as rs from './_requestServices.js';
import { makeStripeStub } from './_stripeStub.js';
import {
  DOG_A,
  FAMILY_A,
  PLACE,
  TRAINER_A,
  clearGatedFamilies,
  lessonBody,
  postBoardTrain,
  postLesson,
  staffServiceApp,
} from './_staffServiceBook.js';

/**
 * O-ANNOUNCE-FIXES S6 (designs/o-announce-fixes.md §9 (3), §13 P-S6-4; main DECISIONS 1497, AN-18
 * F4; the two staff-book roads confirmed by main DECISIONS 1522 (1)). Before S6 these roads dropped
 * a NUL and saved the rest (`noteOrNone`, `src/lib/requestServices.ts`; `kept`,
 * `src/lib/lessonAddress.ts`): a staff note or decline reason, and a private-lesson address. After
 * it the hook answers 400 naming the field, before the handler, so nothing is written: no domain
 * row, no `audit_log` row, no `idempotency_keys` row, and on the staff-book roads no booking, no
 * request and no money or credit row (every table is counted, the money ones named).
 */

registerFixtureHooks();
registerRequestServicesOn();

afterEach(async () => {
  await clearGatedFamilies();
  await rs.clearRequestServiceRows();
});

type Res = { statusCode: number; body: string };

function refusedNaming(res: Res, path: string): void {
  assert.equal(res.statusCode, 400, `expected the hook's 400, got ${res.statusCode}: ${res.body}`);
  assert.deepEqual(JSON.parse(res.body), {
    error: { code: 'bad_request', message: nulMessage('body', path) },
  });
}

describe('P-S6-4: one arm per road, each 400 naming the field and writing nothing', () => {
  test('the decline road: POST /staff/requests/:id/deny {reason: "Full\\u0000y booked"}', SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({ category: 'private-lesson' });
    const row = await rs.requestRow(id);
    const before = await tableSnapshot();
    refusedNaming(await rs.deny(id, rs.staffApp(), 'Full\u0000y booked'), 'reason');
    assert.deepEqual(await rs.requestRow(id), row, 'the request is still open and byte-equal');
    assert.equal(row?.status, 'submitted');
    await assertNothingWritten(before, 'a refused decline (audit_log included)');
  });

  test('the lesson-address road, an old mobile build: POST /requests as toSubmitBody built it at 0a6756f', SKIP_WHEN_NO_DB, async () => {
    // `M:src/repositories/bookingRepository.ts:1091-1114` at 0a6756f: the typed address, nothing stripped.
    const body = {
      category: 'private-lesson',
      lead_dog_id: FIXTURE_IDS.dog1Id,
      preferred_dates: [new Date(rs.LESSON_TIMES[0]).toISOString()],
      lesson_setting: 'public',
      lesson_address: { line1: '1 Wil\u0000son Park Dr', city: 'Fayetteville', state: 'AR', zip: '72701' },
    };
    const key = `s6-app-${randomUUID()}`;
    const before = await tableSnapshot();
    refusedNaming(await rs.post(rs.ownerApp(), '/requests', body, key), 'lesson_address.line1');
    await assertNothingWritten(before, 'a refused request (pending_requests included)');
    assert.equal(await idempotencyRows(key), 0, 'no idempotency_keys row for the key');
  });

  test('the staff lesson book: POST /staff/owners/:id/lessons with notes "Gate\\u0000code 4411"', SKIP_WHEN_NO_DB, async () => {
    const key = `s6-sl-${randomUUID()}`;
    const before = await tableSnapshot();
    refusedNaming(
      await postLesson(staffServiceApp().app, FAMILY_A, lessonBody({ notes: 'Gate\u0000code 4411' }), key),
      'notes',
    );
    await assertNothingWritten(before, `a refused staff lesson (bookings, ${MONEY_TABLES.join(', ')})`);
    assert.equal(await idempotencyRows(key), 0, 'no idempotency_keys row for the key');
  });

  test('the staff Board & Train: POST /staff/owners/:id/board-and-train with notes "Crate\\u0000trained"', SKIP_WHEN_NO_DB, async () => {
    const key = `s6-sbt-${randomUUID()}`;
    const before = await tableSnapshot();
    refusedNaming(
      await postBoardTrain(
        staffServiceApp().app,
        FAMILY_A,
        {
          dog_id: DOG_A,
          dropoff_at: rs.BT_STARTS[0],
          pickup_at: rs.BT_PICKUP,
          trainer_staff_id: TRAINER_A,
          notes: 'Crate\u0000trained',
        },
        key,
      ),
      'notes',
    );
    await assertNothingWritten(before, `a refused staff Board & Train (pending_requests, ${MONEY_TABLES.join(', ')})`);
    assert.equal(await idempotencyRows(key), 0, 'no idempotency_keys row for the key');
  });
});

describe('the CHANGELOG’s other roads from success to 400', () => {
  test('a Board & Train approve note (POST /staff/requests/:id/approve)', SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({ category: 'board-and-train' });
    const row = await rs.requestRow(id);
    const before = await tableSnapshot();
    refusedNaming(await rs.approveBoardTrain(id, { notes: 'Crate\u0000 pad' }), 'notes');
    assert.deepEqual(await rs.requestRow(id), row);
    await assertNothingWritten(before, 'a refused approve');
  });

  test('a suggestion note (POST /staff/requests/:id/counter)', SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({ category: 'private-lesson' });
    const row = await rs.requestRow(id);
    const before = await tableSnapshot();
    refusedNaming(await rs.counterLesson(id, { notes: 'Bring\u0000 treats.' }), 'notes');
    assert.deepEqual(await rs.requestRow(id), row);
    await assertNothingWritten(before, 'a refused suggestion');
  });

  test('her own place edited (PATCH /requests/:id)', SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({
      category: 'private-lesson',
      lessonSetting: 'public',
      lessonAddress: rs.WILSON_PARK,
    });
    const row = await rs.requestRow(id);
    const before = await tableSnapshot();
    refusedNaming(
      await rs.editRequest(id, { lesson_address: { ...rs.WILSON_PARK, line1: '2 Wil\u0000son Park Dr' } }),
      'lesson_address.line1',
    );
    assert.deepEqual(await rs.requestRow(id), row);
    await assertNothingWritten(before, 'a refused edit');
  });

  test('a staff lesson’s place (POST /staff/owners/:id/lessons)', SKIP_WHEN_NO_DB, async () => {
    const before = await tableSnapshot();
    refusedNaming(
      await postLesson(
        staffServiceApp().app,
        FAMILY_A,
        lessonBody({ lesson_address: { ...PLACE, line1: '1 Place\u0000holder Ln' } }),
      ),
      'lesson_address.line1',
    );
    await assertNothingWritten(before, 'a refused staff lesson');
  });
});

/**
 * Roads from success to 400 that the 9.3.0-pre.10 CHANGELOG names in its second bullet, item (b):
 * a NUL in a query parameter a route ignores, in `retry_of` on a pay-later `POST /enrollments`, and
 * a replay under a completed `Idempotency-Key`. Found by the S6 build's §9 edge (a) inventory and
 * pinned here so the CHANGELOG rests on a run, not a read. No field here reaches Postgres, so a NUL
 * in it was accepted before S6. The check-in arm is edge (a) itself: a replay under a completed
 * key, on a money route, answers 400 instead of its stored answer.
 */
describe('roads from success to 400, as the CHANGELOG’s item (b) names them', () => {
  test('a query parameter the route never reads (GET /vets, GET /dogs)', SKIP_WHEN_NO_DB, async () => {
    const { app, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
    registerVetsRoute(app, { authenticate });
    registerDogsRoute(app, { authenticate });
    const urls = ['/vets?q=Kim&utm=%00', '/dogs?utm=%00'];
    const answers: string[] = [];
    for (const url of urls) {
      const res = await app.inject({ method: 'GET', url });
      answers.push(`${url} ${res.statusCode} ${res.body}`);
    }
    const refused = JSON.stringify({ error: { code: 'bad_request', message: nulMessage('query', 'utm') } });
    assert.deepEqual(answers, urls.map((url) => `${url} 400 ${refused}`));
  });

  test('POST /enrollments, pay later, retry_of holding a NUL (the field reaches nothing on this path)', SKIP_WHEN_NO_DB, async () => {
    const cohortId = randomUUID();
    await db.insert(cohortsTable).values({
      id: cohortId,
      classKey: 'puppy',
      location: 'fayetteville',
      startDate: '2026-07-06T23:00:00Z',
      endDate: null,
      weeklyTime: '6:00 PM',
      weeks: 4,
      capacity: 6,
      filled: 0,
    });
    const { app, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
    const stripe = makeStripeStub();
    registerEnrollmentsRoute(app, { authenticate, stripe, now: FIXTURE_NOW });
    const key = `s6-enr-${randomUUID()}`;
    const before = await tableSnapshot();
    const res = await app.inject({
      method: 'POST',
      url: '/enrollments',
      headers: { 'idempotency-key': key },
      payload: {
        cohort_id: cohortId,
        dog_ids: [FIXTURE_IDS.dog1Id],
        payment_method_id: FIXTURE_IDS.paymentMethod1Id,
        pay_later: true,
        retry_of: `prior-\u0000-${randomUUID()}`,
      },
    });
    refusedNaming(res, 'retry_of');
    await assertNothingWritten(before, `a refused enrollment (bookings, ${MONEY_TABLES.join(', ')})`);
    assert.equal(await idempotencyRows(key), 0, 'no idempotency_keys row for the key');
  });

  test('a check-in replayed under its completed key, a NUL in the body the verb never reads (D11)', SKIP_WHEN_NO_DB, async () => {
    const dogIds: string[] = [];
    const sessions: string[] = [];
    try {
      const dogId = await createBookableDog(dogIds);
      const lotId = await plantLot({
        credits: 4,
        expiresAt: '2027-12-01T18:00:00Z',
        location: 'bentonville',
        mode: 'school',
      });
      const { bookingId } = await createSession({ dogIds: [dogId], date: '2027-10-15', lotId, ledger: sessions });
      const staff = boardApp(FIXTURE_STAFF_PRINCIPAL, makeClock(at('2027-10-15', '07:40')));
      const key = `s6-ci-${randomUUID()}`;
      const first = await verb(staff, { bookingId, dogId, verb: 'check-in', key });
      assert.equal(first.statusCode, 200, `the first check-in: ${first.body}`);
      const before = await tableSnapshot();
      refusedNaming(
        await verb(staff, { bookingId, dogId, verb: 'check-in', key, body: { note: 'Gate\u0000 left open' } }),
        'note',
      );
      await assertNothingWritten(before, `a refused check-in replay (booking_events, ${MONEY_TABLES.join(', ')})`);
    } finally {
      await removeSessions(sessions);
      await clearPlantedPools();
      await removeDogs(dogIds);
    }
  });
});

/** A JSON body with every object's keys sorted: a stored answer comes back out of `jsonb`, which reorders keys. */
function canonical(body: string): string {
  const sortKeys = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(sortKeys)
      : value !== null && typeof value === 'object'
        ? Object.fromEntries(
            Object.keys(value as object)
              .sort()
              .map((k) => [k, sortKeys((value as Record<string, unknown>)[k])]),
          )
        : value;
  return JSON.stringify(sortKeys(JSON.parse(body)));
}

/**
 * Fix round 1 (main 12.68's conditions): §9 edge (a) on a money road, POST /invoices/:id/pay.
 * The base parses the body BEFORE its idempotency peek (`invoices.ts` "Parse BEFORE the peek"), so a
 * NUL in the body was its 422 `invalid_payload` there, never a replay; a NUL in the query, which the
 * route never reads, is where the base replays the stored success. Every step is recorded as one
 * line (status, body, Stripe calls made, tables moved) so a red run shows all four answers.
 */
describe('edge (a) on a money road: a completed POST /invoices/:id/pay, then a NUL', () => {
  test('400 and no Stripe call under the completed key and under a new one; without the NUL the stored success replays', SKIP_WHEN_NO_DB, async () => {
    const invoice = await poolDb.transaction(async (tx) =>
      invoicesRepository.createOpen(tx, {
        ownerId: FIXTURE_IDS.ownerId,
        amountCents: 120_000,
        purpose: 'board-train',
        paymentMethodId: FIXTURE_IDS.paymentMethod1Id,
        dueAt: '2026-06-15T00:00:00Z',
      }),
    );
    const { app, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
    const stripe = makeStripeStub();
    registerInvoicesRoute(app, { authenticate, stripe });
    const pay = (key: string, payload: Record<string, unknown>, query = '') =>
      app.inject({
        method: 'POST',
        url: `/invoices/${invoice.id}/pay${query}`,
        headers: { 'idempotency-key': key },
        payload,
      });
    const key = `s6-inv-${randomUUID()}`;
    const newKey = `s6-inv-new-${randomUUID()}`;
    let chargeId: string | undefined;
    // Only this test's rows: the invoice, its orders (and their back-references), the charge.
    const cleanup = async (): Promise<void> => {
      const orderIds = (
        await db.select({ id: orders.id }).from(orders).where(eq(orders.invoiceId, invoice.id))
      ).map((row) => row.id);
      if (orderIds.length > 0) {
        await db.update(charges).set({ orderId: null }).where(inArray(charges.orderId, orderIds));
        await db.update(invoices).set({ orderId: null }).where(inArray(invoices.orderId, orderIds));
        await db.update(bookings).set({ orderId: null }).where(inArray(bookings.orderId, orderIds));
        await db
          .update(idempotencyKeys)
          .set({ orderId: null })
          .where(inArray(idempotencyKeys.orderId, orderIds));
        await db.delete(orders).where(inArray(orders.id, orderIds));
      }
      await db.delete(invoices).where(eq(invoices.id, invoice.id));
      if (chargeId !== undefined) await db.delete(charges).where(eq(charges.id, chargeId));
    };
    let failure: unknown;
    try {
      const firstBefore = await tableSnapshot();
      const first = await pay(key, {});
      assert.equal(first.statusCode, 201, `the first payment: ${first.body}`);
      chargeId = (first.json() as { charge_id: string }).charge_id;
      assert.ok(stripe.calls.length > 0, 'the first payment called the Stripe fake');
      // Recorded, not asserted: what the payment the replays point at wrote.
      console.log(`[S6 r1] the first payment moved: ${(await movedTables(firstBefore)).join('; ')}`);

      const step = async (label: string, run: () => ReturnType<typeof pay>): Promise<string> => {
        const calls = stripe.calls.length;
        const before = await tableSnapshot();
        const res = await run();
        const moved = await movedTables(before);
        return `${label} → ${res.statusCode} ${canonical(res.body)} · Stripe calls +${stripe.calls.length - calls} · moved [${moved.join('; ')}]`;
      };
      const nulBody = { payment_method_id: `${FIXTURE_IDS.paymentMethod1Id}\u0000` };
      const refused = (where: 'body' | 'query', path: string): string =>
        canonical(JSON.stringify({ error: { code: 'bad_request', message: nulMessage(where, path) } }));

      assert.deepEqual(
        [
          await step('the completed key, a NUL added to the body', () => pay(key, nulBody)),
          await step('a new key, the same body', () => pay(newKey, nulBody)),
          await step('the completed key resent without the NUL', () => pay(key, {})),
          await step('the completed key, its own body, a NUL in the query', () => pay(key, {}, '?x=%00')),
        ],
        [
          `the completed key, a NUL added to the body → 400 ${refused('body', 'payment_method_id')} · Stripe calls +0 · moved []`,
          `a new key, the same body → 400 ${refused('body', 'payment_method_id')} · Stripe calls +0 · moved []`,
          `the completed key resent without the NUL → 201 ${canonical(first.body)} · Stripe calls +0 · moved []`,
          `the completed key, its own body, a NUL in the query → 400 ${refused('query', 'x')} · Stripe calls +0 · moved []`,
        ],
      );
      assert.equal(await idempotencyRows(newKey), 0, 'no idempotency_keys row for the new key');
    } catch (err) {
      failure = err;
    }
    // A cleanup fault never hides the test's own failure (the first red run was masked by one).
    try {
      await cleanup();
    } catch (err) {
      if (failure === undefined) throw err;
    }
    if (failure !== undefined) throw failure;
  });
});

/**
 * The instrument every "nothing written" above rests on (S6 code round 1: the Fable seat's L3,
 * the Opus seat's L2). A refused road must not have UPDATEd a row either: a status flip or a lot
 * decrement leaves every row count where it was. So the snapshot holds each table's content hash
 * beside its count, and `movedTables` names a table whose content moved under an equal count.
 * Proven here on a real UPDATE-only write: an open invoice flipped to in-person (the column
 * `POST /invoices/:id/pay-in-person` flips), then flipped back.
 */
describe('the nothing-written instrument sees an UPDATE that moves no row count', () => {
  test('an open invoice flipped to in-person: invoices named with its count unchanged; flipped back, nothing named', SKIP_WHEN_NO_DB, async () => {
    const invoice = await poolDb.transaction(async (tx) =>
      invoicesRepository.createOpen(tx, {
        ownerId: FIXTURE_IDS.ownerId,
        amountCents: 120_000,
        purpose: 'board-train',
        paymentMethodId: FIXTURE_IDS.paymentMethod1Id,
        dueAt: '2026-06-15T00:00:00Z',
      }),
    );
    const invoiceRows = async (): Promise<number> => (await db.select({ id: invoices.id }).from(invoices)).length;
    const flip = (to: 'in-person' | 'card') =>
      db.update(invoices).set({ paymentExpected: to }).where(eq(invoices.id, invoice.id));
    try {
      const before = await tableSnapshot();
      const rows = await invoiceRows();
      await flip('in-person');
      assert.equal(await invoiceRows(), rows, 'an UPDATE only: the row count is unchanged');
      assert.deepEqual(await movedTables(before), [`invoices: ${rows} rows, content changed`]);
      await flip('card');
      assert.deepEqual(await movedTables(before), [], 'the same rows again: nothing named');
    } finally {
      await db.delete(invoices).where(eq(invoices.id, invoice.id));
    }
  });
});
