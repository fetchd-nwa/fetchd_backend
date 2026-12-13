import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, test } from 'node:test';
import { asc, eq, isNotNull, sql } from 'drizzle-orm';
import pg from 'pg';
import { db } from '../_poolBoundDb.js';
import type {
  ApiErrorEnvelope,
  InsufficientCreditsDetails,
  StaffCreditPackageWire,
} from '../../src/contracts/wire.js';
import * as catalog from '../../src/db/repositories/creditPackagesRepository.js';
import {
  bookings,
  charges,
  creditLedger,
  creditPackages,
  orders,
  stripeEvents,
} from '../../src/db/schema/schema.js';
import { invalidatePattern } from '../../src/lib/cache.js';
import { registerBookingsRoute } from '../../src/routes/bookings.js';
import { registerCreditPackagesRoute } from '../../src/routes/creditPackages.js';
import { registerStaffCreditPackagesRoute } from '../../src/routes/staffCreditPackages.js';
import { registerStripeWebhookRoute } from '../../src/routes/stripeWebhook.js';
import { createBookableDog, removeDogs } from './_dayFixture.js';
import {
  FIXTURE_IDS,
  FIXTURE_LOT_EXPIRES_AT,
  FIXTURE_NOW,
  futureWeekday,
  resetCatalogSeed,
} from './_fixture.js';
import {
  FIXTURE_MANAGER_PRINCIPAL,
  FIXTURE_OWNER_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  makeContractApp,
  makeLogCapture,
  registerFixtureHooks,
  type LogCapture,
} from './_harness.js';
import { clearOrderRows } from './_orderFixture.js';
import { clearPlantedPools, plantLot, waitForBlockedBackends } from './_poolFixture.js';
import { verifyingSignatures } from './_signedEvents.js';
import { makeStripeStub, type StripeStub } from './_stripeStub.js';

/**
 * Her item 81 at the selling instant (designs/o-offerings-crud.md §17 OF7, OF8): a catalog write that
 * DELETEs a scheduled row, crossed by a purchase, its settle, or a booking's top-up.
 *
 * - OF7: the DELETE runs under a 100 ms `lock_timeout`, so it never waits long and never takes part in a
 *   deadlock; a wait answers 409 `package_changed` and writes nothing. Pins: the deterministic arm (a
 *   charge on the scheduled row held `FOR UPDATE`, as a settle holds it), its twin (the row itself held
 *   `FOR KEY SHARE`, as a purchase's tx1 holds it), `deadlock_timeout` above the DELETE's timeout, the
 *   restore at the repository level, and R4c (the Opus seat r2's race), at 240 rounds.
 * - OF8: the top-up inside `POST /bookings` takes the row it chose `FOR KEY SHARE`; a row gone by then is a
 *   422 `insufficient_credits` built from one fresh read. Pins: the Fable seat r2's R2-B6, the Opus seat
 *   r2's R5/R5b with its outcome rewritten, the cancel held mid-commit after its DELETE, and (§18) a stop
 *   between the top-up's read and its lock: the Opus seat r3's OO3-A through the route, the Fable seat
 *   r3's R3-B at the repository.
 *
 * Family: the fixture owner (Maria). Staff: the fixture manager (Shanthi). Fayetteville 2x Weekly sells at
 * $456.00 (8 credits, 1 month); $480.00 saved Tue 19 May 2026 sells from Thu 18 Jun 2026, 00:00 CDT.
 */

registerFixtureHooks();

const createdDogs: string[] = [];
after(async () => {
  await clearPlantedPools();
  await clearOrderRows();
  await removeDogs(createdDogs);
});

async function clean(): Promise<void> {
  // The FK order: what a purchase wrote, then the rows it points at.
  await db.delete(creditLedger).where(isNotNull(creditLedger.chargeId));
  await clearOrderRows();
  await db.delete(charges).where(eq(charges.ownerId, FIXTURE_IDS.ownerId));
  await db.delete(orders).where(eq(orders.ownerId, FIXTURE_IDS.ownerId));
  await resetCatalogSeed();
  for (const location of ['fayetteville', 'bentonville']) {
    await invalidatePattern(`creditpackages:${location}:*`);
  }
}

afterEach(async () => {
  await clearPlantedPools();
  await clean();
  await db.delete(stripeEvents);
});

const KEY2X = 'school-2x-weekly-fayetteville';
const DC10B = 'daycare-10-bentonville';
const SINGLE_BEN = 'single-day-school-bentonville';
const at = (iso: string): (() => Date) => {
  const d = new Date(iso);
  return () => d;
};
/** 23:59:59 CDT Wed 17 Jun 2026: the staff clock. */
const LAST_SECOND = at('2026-06-18T04:59:59.000Z');
/** 00:00:0s CDT Thu 18 Jun 2026: a family's clock, the first seconds the $480.00 change sells. */
const FIRST_SECONDS = (s: number) => at(`2026-06-18T05:00:0${s}.000Z`);

type Terms = { total: number; credits: number; months: number };
const AT_480: Terms = { total: 48_000, credits: 8, months: 1 };
const AT_456: Terms = { total: 45_600, credits: 8, months: 1 };

type App = ReturnType<typeof makeContractApp>['app'];
type Response = Awaited<ReturnType<App['inject']>>;

function staffApp(now: () => Date = FIXTURE_NOW, capture?: LogCapture): App {
  const { app, authenticate } = makeContractApp(FIXTURE_MANAGER_PRINCIPAL, capture);
  registerStaffCreditPackagesRoute(app, { authenticate, now });
  return app;
}

/** The family's app: the shop's purchase, the booking (and its top-up), and Stripe's webhook. */
function ownerApp(now: () => Date, capture?: LogCapture) {
  const { app, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL, capture);
  const stripe: StripeStub = verifyingSignatures(makeStripeStub());
  stripe.setIntentsCreatedAt(now());
  registerCreditPackagesRoute(app, { authenticate, stripe, now });
  registerBookingsRoute(app, { authenticate, stripe, now });
  registerStripeWebhookRoute(app, { stripe });
  return { app, stripe };
}

async function staffPack(
  key: string,
  now: () => Date,
  location: 'fayetteville' | 'bentonville' = 'fayetteville',
): Promise<StaffCreditPackageWire> {
  const res = await staffApp(now).inject({
    method: 'GET',
    url: `/staff/credit-packages?location=${location}`,
  });
  assert.equal(res.statusCode, 200, res.body);
  const pack = (res.json() as StaffCreditPackageWire[]).find((p) => p.key === key);
  assert.ok(pack, `${key} is not on sale at ${now().toISOString()}`);
  return pack;
}

function patch(app: App, key: string, body: Record<string, unknown>): Promise<Response> {
  return app.inject({
    method: 'PATCH',
    url: `/staff/credit-packages/${key}`,
    headers: { 'idempotency-key': `os-edit-${randomUUID()}` },
    payload: body,
  });
}

function stop(app: App, key: string): Promise<Response> {
  return app.inject({
    method: 'POST',
    url: `/staff/credit-packages/${key}/retire`,
    headers: { 'idempotency-key': `os-stop-${randomUUID()}` },
    payload: {},
  });
}

function buy(app: App, key: string, terms: Terms): Promise<Response> {
  return app.inject({
    method: 'POST',
    url: `/credit-packages/${key}/purchase`,
    headers: { 'idempotency-key': `os-buy-${randomUUID()}` },
    payload: {
      payment_method_id: FIXTURE_IDS.paymentMethod1Id,
      expected_total_cents: terms.total,
      expected_credits: terms.credits,
      expected_expiry_months: terms.months,
    },
  });
}

function codeOf(res: { body: string }): string | undefined {
  try {
    return (JSON.parse(res.body) as ApiErrorEnvelope).error?.code;
  } catch {
    return undefined;
  }
}

const rowsOf = (key: string) =>
  db
    .select()
    .from(creditPackages)
    .where(eq(creditPackages.key, key))
    .orderBy(asc(creditPackages.effectiveFrom));
const ownerCharges = () =>
  db
    .select()
    .from(charges)
    .where(eq(charges.ownerId, FIXTURE_IDS.ownerId))
    .orderBy(asc(charges.createdAt));
const creates = (s: StripeStub) =>
  s.calls.filter((c) => c.method === 'createUnconfirmedPaymentIntent');
const window = (r: { priceCents: number; effectiveFrom: string; effectiveTo: string | null }) =>
  `${r.priceCents}[${r.effectiveFrom},${r.effectiveTo ?? '∞'})`;

/** Every error-level line (a page to a human), with its Postgres code when it has one. */
function errs(capture: LogCapture): string[] {
  return capture.lines
    .filter((l) => (l.level as number) >= 50)
    .map((l) => {
      const e = (l.err ?? {}) as { code?: string; message?: string };
      return `${String(l.msg)} [${e.code ?? '-'}] ${e.message ?? ''}`;
    });
}

/** Whether `p` settles within `ms`. */
async function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  let done = false;
  void p.then(
    () => (done = true),
    () => (done = true),
  );
  const until = Date.now() + ms;
  while (!done && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  return done;
}

async function rawClient(): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  return client;
}

/** A raw connection holding the fixture card's row: a purchase or a top-up waits there, still in tx1. */
async function holdCard(): Promise<pg.Client> {
  const client = await rawClient();
  await client.query('BEGIN');
  await client.query('SELECT id FROM payment_methods WHERE id = $1 FOR UPDATE', [
    FIXTURE_IDS.paymentMethod1Id,
  ]);
  return client;
}

async function release(client: pg.Client): Promise<void> {
  await client.query('ROLLBACK').catch(() => undefined);
  await client.end().catch(() => undefined);
}

/** Tue 19 May 12:00 CDT: Shanthi saves `cents` on `key`; it sells 30 days on. Answers [selling, scheduled]. */
async function scheduleChange(
  key: string,
  cents: number,
  location: 'fayetteville' | 'bentonville',
  now: () => Date = FIXTURE_NOW,
) {
  const version = (await staffPack(key, now, location)).version;
  const res = await patch(staffApp(now), key, { price_cents: cents, expected_version: version });
  assert.equal(res.statusCode, 200, res.body);
  const [l, s] = await rowsOf(key);
  assert.ok(l && s, JSON.stringify(await rowsOf(key)));
  return { l, s };
}

const schedule480 = () => scheduleChange(KEY2X, 48_000, 'fayetteville');

// ── OF7: the scheduled row's DELETE never waits long ─────────────────────────────────

test(
  'OF7 deterministic arm: a settle holds Maria`s $480.00 charge on the scheduled row FOR UPDATE; Shanthi`s Stop at 23:59:59 CDT Wed 17 Jun answers 409 package_changed within 1 s, writes nothing and pages no one; the settle`s ledger INSERT on that row then commits',
  SKIP_WHEN_NO_DB,
  async () => {
    const { s } = await schedule480();
    const [charge] = await db
      .insert(charges)
      .values({
        ownerId: FIXTURE_IDS.ownerId,
        amountCents: 48_000,
        purpose: 'package',
        packageId: s.id,
        creditsCount: 8,
      })
      .returning({ id: charges.id });
    assert.ok(charge);
    const before = await rowsOf(KEY2X);
    const capture = makeLogCapture();

    const settle = await rawClient();
    let ledgerError: unknown;
    let answered = false;
    let stopped: Promise<Response> | undefined;
    try {
      await settle.query('BEGIN');
      await settle.query('SELECT id FROM charges WHERE id = $1 FOR UPDATE', [charge.id]);
      stopped = stop(staffApp(LAST_SECOND, capture), KEY2X);
      answered = await settlesWithin(stopped, 1_000);
      // The settle's grant: one lot of the charge, on the package row it bought (`grantChargeLot`).
      try {
        await settle.query(
          `INSERT INTO credit_ledger (owner_id, location, mode, tier, delta, reason, package_id, charge_id, expires_at)
           SELECT c.owner_id, p.location, p.mode, p.tier, c.credits_count, 'purchase', c.package_id, c.id, $2::timestamptz
             FROM charges c JOIN credit_packages p ON p.id = c.package_id
            WHERE c.id = $1`,
          [charge.id, FIXTURE_LOT_EXPIRES_AT],
        );
        await settle.query('COMMIT');
      } catch (err) {
        ledgerError = err;
      }
    } finally {
      await release(settle);
    }
    const res = await stopped!;
    const lots = await db.select().from(creditLedger).where(eq(creditLedger.chargeId, charge.id));
    console.log(
      `OF7 arm: stop answered within 1 s=${answered}; stop ${res.statusCode} ${res.body.slice(0, 120)}; ledger ${ledgerError === undefined ? `committed, lots ${lots.length}` : String(ledgerError)}; errors ${JSON.stringify(errs(capture))}`,
    );
    assert.equal(answered, true, 'the Stop answered within 1 s while the charge was held');
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(codeOf(res), 'package_changed');
    assert.deepEqual(errs(capture), [], 'no error-level line');
    assert.deepEqual(await rowsOf(KEY2X), before, 'the Stop wrote nothing');
    assert.equal(ledgerError, undefined, 'the settle`s ledger INSERT went through');
    assert.equal(lots.length, 1, 'one lot, on the row that sells');
  },
);

test(
  'OF7 twin: a purchase`s tx1 holds the scheduled $480.00 row FOR KEY SHARE; Shanthi`s Stop at 23:59:59 CDT Wed 17 Jun answers 409 package_changed within 1 s and writes nothing',
  SKIP_WHEN_NO_DB,
  async () => {
    const { s } = await schedule480();
    const before = await rowsOf(KEY2X);
    const capture = makeLogCapture();
    const purchase = await rawClient();
    let answered = false;
    let stopped: Promise<Response> | undefined;
    try {
      await purchase.query('BEGIN');
      await purchase.query('SELECT id FROM credit_packages WHERE id = $1 FOR KEY SHARE', [s.id]);
      stopped = stop(staffApp(LAST_SECOND, capture), KEY2X);
      answered = await settlesWithin(stopped, 1_000);
    } finally {
      await release(purchase);
    }
    const res = await stopped!;
    console.log(
      `OF7 twin: stop answered within 1 s=${answered}; stop ${res.statusCode} ${res.body.slice(0, 120)}`,
    );
    assert.equal(answered, true, 'the Stop answered within 1 s while the row was held');
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(codeOf(res), 'package_changed');
    assert.deepEqual(errs(capture), [], 'no error-level line');
    assert.deepEqual(await rowsOf(KEY2X), before, 'the Stop wrote nothing');
  },
);

test(
  'OF7: the test database`s deadlock_timeout exceeds the scheduled row DELETE`s lock_timeout',
  SKIP_WHEN_NO_DB,
  async () => {
    const { rows } = await db.execute(sql`
      SELECT setting::int AS ms FROM pg_settings WHERE name = 'deadlock_timeout' AND unit = 'ms'`);
    const deadlockMs = (rows[0] as { ms: number } | undefined)?.ms;
    const lockTimeoutMs: unknown = catalog.SCHEDULED_ROW_DELETE_LOCK_TIMEOUT_MS;
    console.log(
      `OF7: deadlock_timeout ${deadlockMs} ms; the DELETE's lock_timeout ${String(lockTimeoutMs)} ms`,
    );
    assert.equal(typeof deadlockMs, 'number');
    assert.equal(
      typeof lockTimeoutMs,
      'number',
      'the scheduled row`s DELETE runs under a lock_timeout',
    );
    assert.ok((lockTimeoutMs as number) > 0, 'a lock_timeout of 0 waits for ever');
    assert.ok(
      deadlockMs! > (lockTimeoutMs as number),
      `deadlock_timeout ${deadlockMs} ms ≤ ${String(lockTimeoutMs)} ms`,
    );
  },
);

test(
  'OF7 restore, at the repository level: BEGIN; SET LOCAL lock_timeout = 7s; a savepoint; deleteScheduled on the scheduled $480.00 row; release; the same transaction then reads lock_timeout 7s',
  SKIP_WHEN_NO_DB,
  async () => {
    const { s } = await schedule480();
    const ROLLBACK = new Error('the restore pin rolls its transaction back');
    let inside: { lockTimeout: string; left: number } | undefined;
    let thrown: unknown;
    try {
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL lock_timeout = '7s'`);
        await tx.transaction(async (sp) => {
          await catalog.creditPackagesRepository.deleteScheduled(sp, s.id);
        });
        const { rows } = await tx.execute(sql`
          SELECT current_setting('lock_timeout') AS "lockTimeout",
                 (SELECT count(*)::int FROM credit_packages WHERE id = ${s.id}) AS "left"`);
        inside = rows[0] as { lockTimeout: string; left: number };
        throw ROLLBACK;
      });
    } catch (err) {
      thrown = err;
    }
    assert.equal(thrown, ROLLBACK, String(thrown));
    console.log(`OF7 restore: inside the transaction after the release ${JSON.stringify(inside)}`);
    assert.deepEqual(
      inside,
      { lockTimeout: '7s', left: 0 },
      'the row deleted, and the transaction`s own lock_timeout back',
    );
  },
);

// ── OF8: the top-up inside POST /bookings ─────────────────────────────────────────────

/**
 * The Fable seat r2's R2-B6, ported. Bentonville's day-school single day: $60.00; a change to $65.00 saved
 * Sun 19 Apr sells from Tue 19 May (the fixture's today). Maria's short Confirm at Tue 19 May 12:00 reads the
 * $65.00 row and is held at the card; Shanthi's Cancel price change, clocked 23:59:59 CDT Mon 18 May, then
 * meets it.
 */
test(
  'OF8 R2-B6 (the Fable seat r2): the top-up inside a booking at the selling instant: a designed answer (201 on the row that sells, or a 4xx with nothing booked or charged), never a 500 with an error-level line',
  SKIP_WHEN_NO_DB,
  async () => {
    const APR_19 = at('2026-04-19T17:00:00.000Z');
    const MAY_18_LAST = at('2026-05-19T04:59:59.000Z');
    const { s } = await scheduleChange(SINGLE_BEN, 6_500, 'bentonville', APR_19);
    assert.equal(s.effectiveFrom, '2026-05-19');
    const dogId = await createBookableDog(createdDogs);
    await plantLot({ credits: 7, expiresAt: FIXTURE_LOT_EXPIRES_AT });
    const dates = Array.from({ length: 8 }, (_, i) => futureWeekday(i));
    const capture = makeLogCapture();
    const { app, stripe } = ownerApp(FIXTURE_NOW, capture);
    const version = (await staffPack(SINGLE_BEN, MAY_18_LAST, 'bentonville')).version;
    const hold = await holdCard();
    let released = false;
    let cancelRes: Response | undefined;
    let cancelWaited = false;
    let pending: Promise<Response> | undefined;
    try {
      pending = app.inject({
        method: 'POST',
        url: '/bookings',
        headers: { 'idempotency-key': `os-topup-${randomUUID()}` },
        payload: {
          category: 'day-school',
          lead_dog_id: dogId,
          dates,
          location: 'bentonville',
          payment: {
            kind: 'credits',
            top_up: {
              count: 1,
              payment_method_id: FIXTURE_IDS.paymentMethod1Id,
              expected_total_cents: 6_500,
            },
          },
        },
      });
      await waitForBlockedBackends(1);
      const cancel = patch(staffApp(MAY_18_LAST), SINGLE_BEN, {
        price_cents: 6_000,
        expected_version: version,
      });
      cancelWaited = !(await settlesWithin(cancel, 2_000));
      await release(hold);
      released = true;
      cancelRes = await cancel;
    } finally {
      if (!released) await release(hold);
    }
    const res = await pending!;
    const booked = await db
      .select({ id: bookings.id })
      .from(bookings)
      .where(eq(bookings.leadDogId, dogId));
    const all = await ownerCharges();
    console.log(
      `OF8 R2-B6: cancel waited=${cancelWaited}; cancel ${cancelRes?.statusCode} ${cancelRes?.body.slice(0, 100)}; booking ${res.statusCode} ${res.body.slice(0, 200)}; bookings ${booked.length}; charges ${all.length}; stripe creates ${creates(stripe).length}; rows ${(await rowsOf(SINGLE_BEN)).map(window).join(' ')}; errors ${JSON.stringify(errs(capture))}`,
    );
    if (res.statusCode === 201) {
      // The top-up won (the cancel waited, or was refused): it sits on the row that sells $65.00 that day.
      assert.deepEqual(
        all.map((c) => [c.amountCents, c.packageId]),
        [[6_500, s.id]],
      );
      return;
    }
    assert.equal(booked.length, 0, 'nothing booked');
    assert.equal(all.length, 0, 'nothing charged');
    assert.equal(creates(stripe).length, 0, 'no Stripe call');
    assert.ok(
      res.statusCode >= 400 && res.statusCode < 500,
      `the booking answered ${res.statusCode} ${res.body}`,
    );
    assert.deepEqual(errs(capture), [], 'no error-level (paging) line');
  },
);

/**
 * The Opus seat r2's R5/R5b, its outcome rewritten by §17 OF8. Bentonville Day Care Package: $350.00 → $380.00
 * from Thu 18 Jun 2026. Maria's 3-day day-care booking (Mon 22 – Wed 24 Jun) tops up at $380.00 at 00:00:05 CDT
 * and is held at her card: she holds the $380.00 row. Shanthi's Cancel price change (23:59:59 CDT Wed 17 Jun)
 * waits on that row at most 100 ms (OF7).
 */
test(
  'OF8 R5/R5b (the Opus seat r2, rewritten): a top-up held at her card holds the $380.00 row; the 23:59:59 cancel answers 409 package_changed within 1 s and writes nothing; the booking answers 201 with one $380.00 charge on the row that sells; no error line',
  SKIP_WHEN_NO_DB,
  async () => {
    const { s } = await scheduleChange(DC10B, 38_000, 'bentonville');
    assert.equal(s.effectiveFrom, '2026-06-18');
    const dogId = await createBookableDog(createdDogs);
    const capture = makeLogCapture();
    const staffCapture = makeLogCapture();
    const { app, stripe } = ownerApp(FIRST_SECONDS(5), capture);
    const version = (await staffPack(DC10B, LAST_SECOND, 'bentonville')).version;
    const before = await rowsOf(DC10B);
    const hold = await holdCard();
    let booking: Promise<Response> | undefined;
    let cancel: Promise<Response> | undefined;
    let answered = false;
    try {
      booking = app.inject({
        method: 'POST',
        url: '/bookings',
        headers: { 'idempotency-key': `os-topup-${randomUUID()}` },
        payload: {
          category: 'day-care',
          lead_dog_id: dogId,
          dates: ['2026-06-22', '2026-06-23', '2026-06-24'],
          location: 'bentonville',
          payment: {
            kind: 'credits',
            top_up: {
              count: 1,
              payment_method_id: FIXTURE_IDS.paymentMethod1Id,
              expected_total_cents: 38_000,
              package_key: DC10B,
            },
          },
        },
      });
      await waitForBlockedBackends(1);
      cancel = patch(staffApp(LAST_SECOND, staffCapture), DC10B, {
        price_cents: 35_000,
        credits: 10,
        expected_version: version,
      });
      answered = await settlesWithin(cancel, 1_000);
    } finally {
      await release(hold);
    }
    const [cancelled, res] = [await cancel!, await booking!];
    const all = await ownerCharges();
    console.log(
      `OF8 R5/R5b: cancel answered while she was held=${answered}; cancel ${cancelled.statusCode} ${cancelled.body.slice(0, 100)}; booking ${res.statusCode} ${res.body.slice(0, 160)}; charges ${JSON.stringify(all.map((c) => [c.amountCents, c.packageId === s.id ? 'S' : c.packageId]))}; stripe creates ${creates(stripe).length}; errors ${JSON.stringify([...errs(capture), ...errs(staffCapture)])}`,
    );
    assert.equal(answered, true, 'the cancel answered within 1 s, while the booking held the row');
    assert.equal(cancelled.statusCode, 409, cancelled.body);
    assert.equal(codeOf(cancelled), 'package_changed');
    assert.deepEqual(await rowsOf(DC10B), before, 'the cancel wrote nothing');
    assert.equal(res.statusCode, 201, res.body);
    assert.deepEqual(
      all.map((c) => [c.amountCents, c.packageId]),
      [[38_000, s.id]],
      'one $380.00 charge, on the row that sells',
    );
    assert.equal(creates(stripe).length, 1);
    assert.deepEqual([...errs(capture), ...errs(staffCapture)], [], 'no error-level line');
  },
);

/**
 * §17 OF8's new pin. Bentonville's day-school single day: $60.00, with $65.00 saved Sun 19 Apr for Tue 19 May.
 * Shanthi's Cancel price change, clocked 23:59:59 CDT Mon 18 May, has DELETEd the $65.00 row and is held
 * mid-commit (its re-open of the $60.00 row waits on a raw `FOR NO KEY UPDATE`, the Opus seat's R2b/R3
 * holder). Maria's short Confirm at 00:00:05 CDT Tue 19 May fits the $65.00 row she read, waits at its lock,
 * and finds it gone once the cancel commits.
 */
test(
  'OF8: a cancel held mid-commit after its DELETE: Maria`s top-up waits, then answers 422 insufficient_credits whose offer is $60.00 (what sells now), with 0 bookings, 0 charges, 0 Stripe calls and no error line',
  SKIP_WHEN_NO_DB,
  async () => {
    const APR_19 = at('2026-04-19T17:00:00.000Z');
    const MAY_18_LAST = at('2026-05-19T04:59:59.000Z');
    const MAY_19_FIRST = at('2026-05-19T05:00:05.000Z');
    const { l, s } = await scheduleChange(SINGLE_BEN, 6_500, 'bentonville', APR_19);
    assert.equal(s.effectiveFrom, '2026-05-19');
    const dogId = await createBookableDog(createdDogs);
    await plantLot({ credits: 7, expiresAt: FIXTURE_LOT_EXPIRES_AT });
    const dates = Array.from({ length: 8 }, (_, i) => futureWeekday(i));
    const capture = makeLogCapture();
    const staffCapture = makeLogCapture();
    const { app, stripe } = ownerApp(MAY_19_FIRST, capture);
    const version = (await staffPack(SINGLE_BEN, MAY_18_LAST, 'bentonville')).version;

    const holder = await rawClient();
    let cancel: Promise<Response> | undefined;
    let booking: Promise<Response> | undefined;
    let bookingWaited = false;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM credit_packages WHERE id = $1 FOR NO KEY UPDATE', [l.id]);
      cancel = patch(staffApp(MAY_18_LAST, staffCapture), SINGLE_BEN, {
        price_cents: 6_000,
        expected_version: version,
      });
      await waitForBlockedBackends(1);
      booking = app.inject({
        method: 'POST',
        url: '/bookings',
        headers: { 'idempotency-key': `os-topup-${randomUUID()}` },
        payload: {
          category: 'day-school',
          lead_dog_id: dogId,
          dates,
          location: 'bentonville',
          payment: {
            kind: 'credits',
            top_up: {
              count: 1,
              payment_method_id: FIXTURE_IDS.paymentMethod1Id,
              expected_total_cents: 6_500,
            },
          },
        },
      });
      await waitForBlockedBackends(2);
      bookingWaited = !(await settlesWithin(booking, 300));
    } finally {
      await release(holder);
    }
    const [cancelled, res] = [await cancel!, await booking!];
    const booked = await db
      .select({ id: bookings.id })
      .from(bookings)
      .where(eq(bookings.leadDogId, dogId));
    const all = await ownerCharges();
    console.log(
      `OF8 mid-commit: booking waited=${bookingWaited}; cancel ${cancelled.statusCode}; booking ${res.statusCode} ${res.body.slice(0, 400)}; bookings ${booked.length}; charges ${all.length}; stripe calls ${stripe.calls.length}; rows ${(await rowsOf(SINGLE_BEN)).map(window).join(' ')}; errors ${JSON.stringify([...errs(capture), ...errs(staffCapture)])}`,
    );
    assert.equal(cancelled.statusCode, 200, cancelled.body);
    assert.equal(bookingWaited, true, 'the top-up waited on the cancel');
    assert.equal(res.statusCode, 422, res.body);
    assert.equal(codeOf(res), 'insufficient_credits');
    const details = (res.json() as ApiErrorEnvelope).error.details as InsufficientCreditsDetails;
    assert.deepEqual(
      details.top_up_offer,
      { count: 1, unit_price_cents: 6_000, total_cents: 6_000, package_key: SINGLE_BEN },
      'the offer names $60.00, what sells now',
    );
    assert.equal(booked.length, 0, 'nothing booked');
    assert.equal(all.length, 0, 'nothing charged');
    assert.equal(stripe.calls.length, 0, 'no Stripe call');
    assert.deepEqual([...errs(capture), ...errs(staffCapture)], [], 'no error-level line');
  },
);

/**
 * The Opus seat r3's OO3-A, ported (design §18 N3): OF8's `effectiveAt(today)` on the top-up's lock read.
 * Maria's 3-day Bentonville day-care booking tops up the Bentonville Day Care Package ($350.00 for 10) at
 * Tue 19 May 2026 12:00 CDT. Between her top-up's catalog read and its lock, Amber (a manager; the fixture
 * manager principal) stops selling that pack: a stop closes the row's window at today and deletes nothing,
 * so only the date clause tells the lock the row no longer sells. Her default (DECISIONS 1095) is "delete
 * = stop selling", at once, and the r1 brief's attack 2 asks that "a family mid-checkout on a stopped pack
 * is refused, never charged". The interleaving is deterministic:
 * `findLiveForProgram`'s FIRST call pauses after its read while the stop commits from the test's own
 * context (a request opened inside tx1's async context is refused by `src/db/tx.ts` as a nested
 * transaction, which is not what production does), then tx1 goes on to its lock.
 */
test(
  'OF8 OO3-A (the Opus seat r3): Amber stops Bentonville Day Care Package between Maria`s top-up read and its lock (Tue 19 May 12:00 CDT): Maria is refused 422 from a fresh read, never charged $350.00 for a stopped pack',
  SKIP_WHEN_NO_DB,
  async () => {
    const dogId = await createBookableDog(createdDogs);
    const capture = makeLogCapture();
    const staffCapture = makeLogCapture();
    const { app, stripe } = ownerApp(FIXTURE_NOW, capture);
    const dates = [futureWeekday(0), futureWeekday(1), futureWeekday(2)];
    let stopRes: Response | undefined;
    let calls = 0;
    let readSeen!: () => void;
    const sawRead = new Promise<void>((r) => (readSeen = r));
    let goOn!: () => void;
    const gate = new Promise<void>((r) => (goOn = r));
    const original = catalog.creditPackagesRepository.findLiveForProgram;
    catalog.creditPackagesRepository.findLiveForProgram = async (...args) => {
      const rows = await original(...args);
      calls += 1;
      if (calls === 1 && args[1].location === 'bentonville' && args[1].mode === 'daycare') {
        readSeen();
        await gate;
      }
      return rows;
    };
    let res: Response;
    try {
      const booking = app.inject({
        method: 'POST',
        url: '/bookings',
        headers: { 'idempotency-key': `os-topup-${randomUUID()}` },
        payload: {
          category: 'day-care',
          lead_dog_id: dogId,
          dates,
          location: 'bentonville',
          payment: {
            kind: 'credits',
            top_up: {
              count: 1,
              payment_method_id: FIXTURE_IDS.paymentMethod1Id,
              expected_total_cents: 35_000,
              package_key: DC10B,
            },
          },
        },
      });
      const first = await Promise.race([
        sawRead.then(() => 'read'),
        booking.then(() => 'answered'),
      ]);
      if (first === 'read') stopRes = await stop(staffApp(FIXTURE_NOW, staffCapture), DC10B);
      goOn();
      res = await booking;
    } finally {
      goOn();
      catalog.creditPackagesRepository.findLiveForProgram = original;
    }
    const booked = await db
      .select({ id: bookings.id })
      .from(bookings)
      .where(eq(bookings.leadDogId, dogId));
    const all = await ownerCharges();
    console.log(
      `OF8 OO3-A: reads ${calls}; stop ${stopRes?.statusCode} ${stopRes?.body.slice(0, 120)}; booking ${res.statusCode} ${res.body.slice(0, 400)}; bookings ${booked.length}; charges ${JSON.stringify(all.map((c) => [c.amountCents, c.packageId]))}; stripe ${stripe.calls.length}; rows ${(await rowsOf(DC10B)).map(window).join(' ')}; errors ${JSON.stringify([...errs(capture), ...errs(staffCapture)])}`,
    );
    assert.equal(stopRes?.statusCode, 200, stopRes?.body);
    assert.equal(res.statusCode, 422, `a stopped pack was sold: ${res.body}`);
    assert.equal(codeOf(res), 'insufficient_credits');
    const details = (res.json() as ApiErrorEnvelope).error.details as InsufficientCreditsDetails;
    assert.notEqual(details.alternative_package_key, DC10B, 'the stopped pack is not offered');
    assert.equal(all.length, 0, 'nothing charged');
    assert.equal(booked.length, 0, 'nothing booked');
    assert.equal(stripe.calls.length, 0, 'no Stripe call');
    assert.equal(calls, 2, 'one fresh read, never two');
    assert.deepEqual([...errs(capture), ...errs(staffCapture)], []);
  },
);

/**
 * The Fable seat r3's R3-B, ported (design §18, its N1): the same clause as OO3-A, read at the repository.
 * Shanthi stops Fayetteville 2x Weekly at Tue 19 May 2026 12:00 CDT, which closes its row at that day.
 */
test(
  'OF8 R3-B (the Fable seat r3): lockLiveById answers false for a row stopped today (Fayetteville 2x Weekly stopped Tue 19 May 12:00 CDT) and true for it the day before',
  SKIP_WHEN_NO_DB,
  async () => {
    const [l] = await rowsOf(KEY2X);
    assert.ok(l);
    const res = await stop(staffApp(FIXTURE_NOW), KEY2X);
    assert.equal(res.statusCode, 200, res.body);
    const [closed] = await rowsOf(KEY2X);
    const out = await db.transaction(async (tx) => ({
      today: await catalog.creditPackagesRepository.lockLiveById(tx, l.id, '2026-05-19'),
      dayBefore: await catalog.creditPackagesRepository.lockLiveById(tx, l.id, '2026-05-18'),
      unknown: await catalog.creditPackagesRepository.lockLiveById(tx, randomUUID(), '2026-05-19'),
    }));
    console.log(`OF8 R3-B: row ${window(closed!)}; lockLiveById ${JSON.stringify(out)}`);
    assert.deepEqual(out, { today: false, dayBefore: true, unknown: false });
  },
);

// ── OF7: R4c, the race ───────────────────────────────────────────────────────────────

const R4C_ROUNDS = 240;

/**
 * The Opus seat r2's R4c, ported at a fixed 240 rounds (five times its 48). Each round: one staff write
 * (cancel, reschedule or stop) at 23:59:59 CDT 17 Jun against three purchases at 00:00:01–03 CDT 18 Jun, each
 * shown $480.00 or $456.00, on staggered delays. A probabilistic witness of the deadlock; the deterministic
 * arm above is what kills "no lock_timeout" every time.
 */
test(
  `OF7 R4c (the Opus seat r2): the selling instant raced, ${R4C_ROUNDS} rounds of {cancel, reschedule, stop} at 23:59:59 vs three purchases at 00:00:01-03: nothing answers 500; no family is charged at Stripe without a 201 and her credits`,
  SKIP_WHEN_NO_DB,
  async () => {
    const tally: Record<string, number> = {};
    const bump = (k: string) => (tally[k] = (tally[k] ?? 0) + 1);
    const failures: string[] = [];
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    for (let round = 0; round < R4C_ROUNDS; round += 1) {
      await clean();
      const kind = (['cancel', 'reschedule', 'stop'] as const)[round % 3]!;
      await schedule480();
      const v = (await staffPack(KEY2X, LAST_SECOND)).version;
      const staffCap = makeLogCapture();
      const buyers = [1, 2, 3].map((sec, i) => {
        const cap = makeLogCapture();
        const shown = (round + i) % 2 === 0 ? AT_480 : AT_456;
        return {
          ...ownerApp(FIRST_SECONDS(sec), cap),
          cap,
          shown,
          delay: (round * 7 + i * 13) % 41,
        };
      });
      const staffDelay = (round * 11) % 41;
      const app = staffApp(LAST_SECOND, staffCap);
      const send = (method: 'PATCH' | 'POST', url: string, payload: object) =>
        app.inject({
          method,
          url,
          headers: { 'idempotency-key': `os-r4c-${randomUUID()}` },
          payload,
        });
      const staffP = (async () => {
        await wait(staffDelay);
        if (kind === 'stop') return send('POST', `/staff/credit-packages/${KEY2X}/retire`, {});
        if (kind === 'cancel') {
          return send('PATCH', `/staff/credit-packages/${KEY2X}`, {
            price_cents: 45_600,
            credits: 8,
            expected_version: v,
          });
        }
        return send('PATCH', `/staff/credit-packages/${KEY2X}`, {
          price_cents: 47_000,
          expected_version: v,
        });
      })();
      const buys = buyers.map(async (b) => {
        await wait(b.delay);
        return buy(b.app, KEY2X, b.shown);
      });
      const [st, ...ps] = await Promise.all([staffP, ...buys]);
      const where = `round ${round} ${kind} staff@${staffDelay}ms buys@${buyers.map((b) => `${b.delay}:${b.shown.total}`).join(',')}`;
      bump(`${kind} staff ${st!.statusCode}`);
      const se = errs(staffCap);
      if (se.some((e) => e.includes('40P01'))) bump('staff 40P01');
      if (![200, 409].includes(st!.statusCode))
        failures.push(`${where}: STAFF ${st!.statusCode} :: ${se.join(' | ')}`);
      const ok = kind === 'stop' ? [201, 404, 422] : [201, 422];
      for (const [i, p] of ps.entries()) {
        const b = buyers[i]!;
        bump(`${kind} buy ${p.statusCode}`);
        const be = errs(b.cap);
        if (be.some((e) => e.includes('40P01'))) bump('buyer 40P01');
        const created = creates(b.stripe);
        const confirms = b.stripe.calls.filter((c) => c.method === 'confirmPaymentIntent').length;
        const chargeId = created
          .map(
            (c) => (c as { args: { metadata?: { charge_id?: string } } }).args.metadata?.charge_id,
          )
          .find(Boolean);
        const [c] = chargeId ? await db.select().from(charges).where(eq(charges.id, chargeId)) : [];
        const lots = chargeId
          ? await db.select().from(creditLedger).where(eq(creditLedger.chargeId, chargeId))
          : [];
        if (!ok.includes(p.statusCode) || be.length > 0) {
          failures.push(
            `${where}: BUYER ${i} shown ${b.shown.total} → ${p.statusCode} ${p.body.slice(0, 100)}; Stripe confirms ${confirms}; her charge ${c ? `${c.amountCents} ${c.status}` : 'none'}; lots ${lots.length} :: ${be.join(' | ')}`,
          );
        }
        if (p.statusCode === 201 && (!c || c.status !== 'succeeded' || lots.length !== 1)) {
          failures.push(`${where}: buyer ${i} 201 without a settled charge and lot`);
        }
      }
    }
    console.log(`R4c tally ${JSON.stringify(tally)}`);
    for (const f of failures) console.log(`R4c FAILURE ${f}`);
    assert.deepEqual(failures, []);
  },
);
