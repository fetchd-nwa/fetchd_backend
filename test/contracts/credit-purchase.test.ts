import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, test } from 'node:test';
import { and, eq, isNotNull } from 'drizzle-orm';
import { db } from '../_poolBoundDb.js';
import { chargesRepository } from '../../src/db/repositories/chargesRepository.js';
import {
  charges,
  creditLedger,
  creditPackages,
  creditSettings,
  orders,
  stripeCustomers,
} from '../../src/db/schema/schema.js';
import { invalidatePattern } from '../../src/lib/cache.js';
import { registerCreditPackagesRoute } from '../../src/routes/creditPackages.js';
import { registerStaffCreditPackagesRoute } from '../../src/routes/staffCreditPackages.js';
import { registerStripeWebhookRoute } from '../../src/routes/stripeWebhook.js';
import { FIXTURE_IDS, FIXTURE_NOW, resetCatalogSeed } from './_fixture.js';
import {
  FIXTURE_MANAGER_PRINCIPAL,
  FIXTURE_OWNER_PRINCIPAL,
  FIXTURE_STAFF_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  makeContractApp,
  makeLogCapture,
  registerFixtureHooks,
} from './_harness.js';
import { clearOrderRows } from './_orderFixture.js';
import { signedIntentEvent, verifyingSignatures } from './_signedEvents.js';
import { makeStripeStub, type StripeStub } from './_stripeStub.js';
import type { Principal } from '../../src/auth/principal.js';
import type {
  ApiErrorEnvelope,
  CreditPackageWire,
  PackageTermsChangedDetails,
  StaffCreditPackageWire,
} from '../../src/contracts/wire.js';
import type { StripePaymentIntentStatus } from '../../src/lib/stripe.js';

/**
 * The credit-purchase write surface, `POST /credit-packages/:key/purchase`: the route's own
 * refusals, `count`, and what each way a card can stop answers. It rides the order engine,
 * and what the engine owes a pack is `pack-on-engine.test.ts`.
 *
 * Stripe is stubbed via `_stripeStub.ts`. The fixture seeds the stripe_customers row and a
 * default payment_methods row, both needed before a card can be tried.
 */

registerFixtureHooks();

function buildApp(principal: Principal = FIXTURE_OWNER_PRINCIPAL): {
  app: ReturnType<typeof makeContractApp>['app'];
  stripe: ReturnType<typeof makeStripeStub>;
} {
  const { app, authenticate } = makeContractApp(principal);
  const stripe = makeStripeStub();
  registerCreditPackagesRoute(app, { authenticate, stripe, now: FIXTURE_NOW });
  return { app, stripe };
}

afterEach(async () => {
  await db.delete(creditLedger).where(isNotNull(creditLedger.chargeId));
  await clearOrderRows();
  await db.delete(orders).where(eq(orders.ownerId, FIXTURE_IDS.ownerId));
  // Item 81's tests write catalog rows (a pack made, a price scheduled): after the rows that
  // point at them, and with the shop's cache, which would serve them for 300 s more.
  await resetCatalogSeed();
  for (const location of ['fayetteville', 'bentonville']) {
    await invalidatePattern(`creditpackages:${location}:*`);
  }
});

/** Every lot a charge bought: the fixture's own lots carry no charge. */
async function boughtLots() {
  return db.select().from(creditLedger).where(isNotNull(creditLedger.chargeId));
}

// ──────────────────────────────────────────────────────────────────────────

test(
  'POST /credit-packages/:key/purchase — succeeded PI → charges row + credit_ledger row + Stripe-confirmed',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app, stripe } = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/credit-packages/${FIXTURE_IDS.creditPackageSchool5Key}/purchase`,
      headers: { 'idempotency-key': `cp-${randomUUID()}` },
      payload: {
        payment_method_id: FIXTURE_IDS.paymentMethod1Id,
      },
    });
    assert.equal(res.statusCode, 201, res.body);
    const body = res.json() as {
      charge_id: string;
      charge_status: string;
      stripe_payment_intent_id: string;
      credits_granted: number;
    };
    assert.equal(body.charge_status, 'succeeded');
    assert.ok(body.credits_granted > 0);
    assert.match(body.stripe_payment_intent_id, /^pi_test_[0-9a-f]{8}$/);

    // One intent, created and then confirmed.
    const creates = stripe.calls.filter((c) => c.method === 'createUnconfirmedPaymentIntent');
    assert.equal(creates.length, 1);

    // DB writes landed.
    const [charge] = await db.select().from(charges).where(eq(charges.id, body.charge_id));
    assert.ok(charge);
    assert.equal(charge.status, 'succeeded');
    assert.equal(charge.purpose, 'package');
    const ledger = await db
      .select()
      .from(creditLedger)
      .where(and(eq(creditLedger.chargeId, charge.id), eq(creditLedger.reason, 'purchase')));
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0]!.delta, body.credits_granted);
  },
);

test(
  'POST /credit-packages/:key/purchase — PI requires_action → a 402, the charge failed, NO ledger row',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app, stripe } = buildApp();
    stripe.setNextIntentStatus('requires_action');
    const res = await app.inject({
      method: 'POST',
      url: `/credit-packages/${FIXTURE_IDS.creditPackageSchool5Key}/purchase`,
      headers: { 'idempotency-key': `cp-3ds-${randomUUID()}` },
      payload: {
        payment_method_id: FIXTURE_IDS.paymentMethod1Id,
      },
    });
    assert.equal(res.statusCode, 402, res.body);
    assert.equal(res.json().error.code, 'payment_failed');
    const rows = await db
      .select({ status: charges.status })
      .from(charges)
      .where(eq(charges.ownerId, FIXTURE_IDS.ownerId));
    assert.deepEqual(rows, [{ status: 'failed' }]);
    assert.deepEqual(await boughtLots(), [], 'nothing is granted before the money');
  },
);

test(
  'POST /credit-packages/:key/purchase — replay with same key returns identical body, no extra DB rows',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app } = buildApp();
    const key = `cp-replay-${randomUUID()}`;
    const first = await app.inject({
      method: 'POST',
      url: `/credit-packages/${FIXTURE_IDS.creditPackageSchool5Key}/purchase`,
      headers: { 'idempotency-key': key },
      payload: {
        payment_method_id: FIXTURE_IDS.paymentMethod1Id,
      },
    });
    assert.equal(first.statusCode, 201);
    const firstBody = first.json();
    const replay = await app.inject({
      method: 'POST',
      url: `/credit-packages/${FIXTURE_IDS.creditPackageSchool5Key}/purchase`,
      headers: { 'idempotency-key': key },
      payload: {
        payment_method_id: FIXTURE_IDS.paymentMethod1Id,
      },
    });
    assert.equal(replay.statusCode, 201);
    assert.deepEqual(replay.json(), firstBody);
    // Only ONE charges + ledger row should exist for the fixture dog.
    const chargesRows = await db
      .select()
      .from(charges)
      .where(eq(charges.ownerId, FIXTURE_IDS.ownerId));
    assert.equal(chargesRows.length, 1, 'replay did not write a second charges row');
  },
);

test(
  'POST /credit-packages/:key/purchase — unknown package key → 404',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app } = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: '/credit-packages/not-a-real-package/purchase',
      headers: { 'idempotency-key': `cp-404-${randomUUID()}` },
      payload: {
        payment_method_id: FIXTURE_IDS.paymentMethod1Id,
      },
    });
    assert.equal(res.statusCode, 404);
  },
);

test(
  'POST /credit-packages/:key/purchase — payment_method not owned → 404',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app } = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/credit-packages/${FIXTURE_IDS.creditPackageSchool5Key}/purchase`,
      headers: { 'idempotency-key': `cp-pm-404-${randomUUID()}` },
      payload: {
        payment_method_id: '00000000-0000-4000-8000-000000000000',
      },
    });
    assert.equal(res.statusCode, 404);
  },
);

test(
  'POST /credit-packages/:key/purchase — owner with no stripe_customers row → 422',
  SKIP_WHEN_NO_DB,
  async () => {
    // Drop the fixture's stripe_customers row temporarily.
    await db.delete(stripeCustomers).where(eq(stripeCustomers.ownerId, FIXTURE_IDS.ownerId));
    const { app } = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/credit-packages/${FIXTURE_IDS.creditPackageSchool5Key}/purchase`,
      headers: { 'idempotency-key': `cp-422-${randomUUID()}` },
      payload: {
        payment_method_id: FIXTURE_IDS.paymentMethod1Id,
      },
    });
    assert.equal(res.statusCode, 422);
    // Restore.
    await db.insert(stripeCustomers).values({
      ownerId: FIXTURE_IDS.ownerId,
      stripeCustomerId: FIXTURE_IDS.stripeCustomerId,
    });
  },
);

test('POST /credit-packages/:key/purchase — staff principal → 403', SKIP_WHEN_NO_DB, async () => {
  const { app } = buildApp(FIXTURE_STAFF_PRINCIPAL);
  const res = await app.inject({
    method: 'POST',
    url: `/credit-packages/${FIXTURE_IDS.creditPackageSchool5Key}/purchase`,
    headers: { 'idempotency-key': `cp-staff-${randomUUID()}` },
    payload: {
      payment_method_id: FIXTURE_IDS.paymentMethod1Id,
    },
  });
  assert.equal(res.statusCode, 403);
});

// ──────────────────────────────────────────────────────────────────────────
// chargesRepository.markStatus — pre-positioned for Day-15 webhook
// (`payment_intent.succeeded` / `.payment_failed` event handlers).
// Day-14 exercises only `succeeded` synchronously via the purchase route;
// this test pins the contract for the webhook's first caller so a future
// schema rename or status-mapping drift surfaces here, not at Day-15
// integration time.
// ──────────────────────────────────────────────────────────────────────────

test(
  'chargesRepository.markStatus flips requires_payment → succeeded and stamps updated_at',
  SKIP_WHEN_NO_DB,
  async () => {
    // Use db.transaction to scope the test in a tx the repo can accept
    // (the same shape the Day-15 webhook handler will pass in).
    const result = await db.transaction(async (tx) => {
      const charge = await chargesRepository.create(tx, {
        ownerId: FIXTURE_IDS.ownerId,
        amountCents: 4500,
        status: 'requires_payment',
        purpose: 'package',
        stripePaymentIntentId: `pi_test_markstatus_${randomUUID().slice(0, 8)}`,
      });
      const beforeUpdatedAt = (
        await tx
          .select({ updatedAt: charges.updatedAt })
          .from(charges)
          .where(eq(charges.id, charge.id))
      )[0]!.updatedAt;

      // Sleep a beat so `updated_at = now()` advances visibly.
      await new Promise((r) => setTimeout(r, 5));
      await chargesRepository.markStatus(tx, { id: charge.id, status: 'succeeded' });

      const after = (
        await tx
          .select({ status: charges.status, updatedAt: charges.updatedAt })
          .from(charges)
          .where(eq(charges.id, charge.id))
      )[0]!;
      return { chargeId: charge.id, beforeUpdatedAt, after };
    });

    assert.equal(result.after.status, 'succeeded');
    assert.ok(
      new Date(result.after.updatedAt).getTime() >= new Date(result.beforeUpdatedAt).getTime(),
      'updated_at advanced after markStatus',
    );

    // Cleanup — the transaction committed inside db.transaction, so the
    // charges row persists; drop it so downstream tests see a clean owner.
    await db.delete(charges).where(eq(charges.id, result.chargeId));
  },
);

// ── count: single days in one charge / one lot (CRED-U04; `quantity` left with
// CRED-U30) ───────────────────────────────────────────────────────────────

const SINGLE_DAY_KEY = 'single-day-school-fayetteville';

test(
  'POST /credit-packages/:key/purchase — count 3 on a single-day row → 3× charge amount, 3 credits, one ledger lot WITH expiry',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app, stripe } = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/credit-packages/${SINGLE_DAY_KEY}/purchase`,
      headers: { 'idempotency-key': `cp-count-${randomUUID()}` },
      payload: {
        payment_method_id: FIXTURE_IDS.paymentMethod1Id,
        count: 3,
      },
    });
    assert.equal(res.statusCode, 201, res.body);
    const body = res.json() as { charge_status: string; credits_granted: number };
    assert.equal(body.charge_status, 'succeeded');
    assert.equal(body.credits_granted, 3);

    const creates = stripe.calls.filter((c) => c.method === 'createUnconfirmedPaymentIntent');
    assert.equal(creates.length, 1);
    assert.equal(creates[0]?.args.amountCents, 18_000, 'charged count × price_cents');

    // ONE ledger lot for the whole count.
    const ledger = await boughtLots();
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0]!.delta, 3);
    assert.equal(ledger[0]!.location, 'fayetteville');
    assert.ok(ledger[0]!.expiresAt !== null, 'the lot carries an expiry');
  },
);

test(
  'POST /credit-packages/:key/purchase — count 0 / non-integer → 400, no Stripe call',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app, stripe } = buildApp();
    for (const count of [0, 1.5]) {
      const res = await app.inject({
        method: 'POST',
        url: `/credit-packages/${SINGLE_DAY_KEY}/purchase`,
        headers: { 'idempotency-key': `cp-count-bad-${randomUUID()}` },
        payload: {
          payment_method_id: FIXTURE_IDS.paymentMethod1Id,
          count,
        },
      });
      assert.equal(res.statusCode, 400, `count ${count} must 400`);
    }
    assert.equal(
      stripe.calls.filter((c) => c.method === 'createUnconfirmedPaymentIntent').length,
      0,
      'validation rejects before Stripe',
    );
  },
);

test(
  'POST /credit-packages/:key/purchase — count past cred.single_day_purchase_max_count → 422 count_not_allowed, the limit read at runtime',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app, stripe } = buildApp();
    const buy = (count: number) =>
      app.inject({
        method: 'POST',
        url: `/credit-packages/${SINGLE_DAY_KEY}/purchase`,
        headers: { 'idempotency-key': `cp-count-max-${randomUUID()}` },
        payload: {
          payment_method_id: FIXTURE_IDS.paymentMethod1Id,
          count,
        },
      });

    const atSeed = await buy(31);
    assert.equal(atSeed.statusCode, 422, atSeed.body);
    assert.equal(atSeed.json().error.code, 'count_not_allowed');

    await db.update(creditSettings).set({ singleDayPurchaseMaxCount: 2 });
    try {
      const refused = await buy(3);
      assert.equal(refused.statusCode, 422, refused.body);
      assert.equal(refused.json().error.code, 'count_not_allowed');
      assert.equal(
        stripe.calls.filter((c) => c.method === 'createUnconfirmedPaymentIntent').length,
        0,
        'refused before Stripe',
      );
      const atLimit = await buy(2);
      assert.equal(atLimit.statusCode, 201, atLimit.body);
    } finally {
      await db.update(creditSettings).set({ singleDayPurchaseMaxCount: 30 });
    }
  },
);

test(
  'POST /credit-packages/:key/purchase — any count on a pack → 422 count_not_allowed, count 1 included, no Stripe call',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app, stripe } = buildApp();
    for (const count of [1, 3]) {
      const res = await app.inject({
        method: 'POST',
        url: `/credit-packages/${FIXTURE_IDS.creditPackageSchool5Key}/purchase`,
        headers: { 'idempotency-key': `cp-count-pack-${randomUUID()}` },
        payload: {
          payment_method_id: FIXTURE_IDS.paymentMethod1Id,
          count,
        },
      });
      assert.equal(res.statusCode, 422, res.body);
      assert.equal(res.json().error.code, 'count_not_allowed');
    }
    assert.equal(stripe.calls.length, 0, 'a pack is bought one at a time');
  },
);

for (const [field, value] of [
  ['dog_id', FIXTURE_IDS.dog1Id],
  ['quantity', 3],
  ['location', 'fayetteville'],
] as const) {
  test(
    `POST /credit-packages/:key/purchase — a body still sending ${field} → 400, no Stripe call`,
    SKIP_WHEN_NO_DB,
    async () => {
      const { app, stripe } = buildApp();
      const res = await app.inject({
        method: 'POST',
        url: `/credit-packages/${FIXTURE_IDS.creditPackageSchool5Key}/purchase`,
        headers: { 'idempotency-key': `cp-strict-${randomUUID()}` },
        payload: {
          payment_method_id: FIXTURE_IDS.paymentMethod1Id,
          [field]: value,
        },
      });
      assert.equal(res.statusCode, 400, res.body);
      assert.equal(stripe.calls.length, 0);
    },
  );
}

test(
  'POST /credit-packages/:key/purchase — count 3 + unactioned card → 402, ZERO credits, no ledger lot',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app, stripe } = buildApp();
    stripe.setNextIntentStatus('requires_action');
    const res = await app.inject({
      method: 'POST',
      url: `/credit-packages/${SINGLE_DAY_KEY}/purchase`,
      headers: { 'idempotency-key': `cp-count-declined-${randomUUID()}` },
      payload: {
        payment_method_id: FIXTURE_IDS.paymentMethod1Id,
        count: 3,
      },
    });
    assert.equal(res.statusCode, 402, res.body);
    assert.deepEqual(await boughtLots(), [], 'no ledger lot until the charge settles');
  },
);

test(
  'POST /credit-packages/:key/purchase — count replay with same key → identical body, ONE charge, ONE 3-credit lot',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app, stripe } = buildApp();
    const key = `cp-count-replay-${randomUUID()}`;
    const payload = {
      payment_method_id: FIXTURE_IDS.paymentMethod1Id,
      count: 3,
    };
    const first = await app.inject({
      method: 'POST',
      url: `/credit-packages/${SINGLE_DAY_KEY}/purchase`,
      headers: { 'idempotency-key': key },
      payload,
    });
    assert.equal(first.statusCode, 201, first.body);
    const replay = await app.inject({
      method: 'POST',
      url: `/credit-packages/${SINGLE_DAY_KEY}/purchase`,
      headers: { 'idempotency-key': key },
      payload,
    });
    assert.equal(replay.statusCode, 201);
    assert.deepEqual(replay.json(), first.json());
    // The claim answered, so the second send never reached Stripe.
    const creates = stripe.calls.filter((c) => c.method === 'createUnconfirmedPaymentIntent');
    assert.equal(creates.length, 1);
    const chargesRows = await db
      .select()
      .from(charges)
      .where(eq(charges.ownerId, FIXTURE_IDS.ownerId));
    assert.equal(chargesRows.length, 1);
    const ledger = await boughtLots();
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0]!.delta, 3);
  },
);

// ──────────────────────────────────────────────────────────────────────────
// `charge_blocker` — WHY the confirm stopped (wire 1.8.0)
//
// Same field, same union, same reason as `POST /invoices/:id/pay`. An intent that can
// still move answers a 201 and stays live; one that stopped is the committed 402.
// ──────────────────────────────────────────────────────────────────────────

for (const rawStatus of ['processing', 'requires_capture'] as const) {
  test(
    `POST /credit-packages/:key/purchase — ${rawStatus} answers 201 with charge_blocker 'processing'`,
    SKIP_WHEN_NO_DB,
    async () => {
      const { app, stripe } = buildApp();
      stripe.setNextIntentStatus(rawStatus);
      const res = await app.inject({
        method: 'POST',
        url: `/credit-packages/${FIXTURE_IDS.creditPackageSchool5Key}/purchase`,
        headers: { 'idempotency-key': `cp-blocker-${randomUUID()}` },
        payload: {
          payment_method_id: FIXTURE_IDS.paymentMethod1Id,
        },
      });
      assert.equal(res.statusCode, 201, res.body);
      const body = res.json() as {
        charge_status: string;
        credits_granted: number;
        charge_blocker?: string;
      };
      // Beside the collapsed status, and beside the un-granted credits.
      assert.equal(body.charge_status, 'requires_payment');
      assert.equal(body.credits_granted, 0);
      assert.equal(body.charge_blocker, 'processing');
    },
  );
}

const STOPPED: ReadonlyArray<readonly [StripePaymentIntentStatus, string | undefined]> = [
  ['requires_action', 'authentication_required'],
  ['requires_payment_method', undefined],
  ['requires_confirmation', undefined],
  ['canceled', undefined],
];

for (const [rawStatus, blocker] of STOPPED) {
  test(
    `POST /credit-packages/:key/purchase — ${rawStatus} is a 402 naming ${blocker ?? 'no blocker'}`,
    SKIP_WHEN_NO_DB,
    async () => {
      const { app, stripe } = buildApp();
      stripe.setNextIntentStatus(rawStatus);
      const res = await app.inject({
        method: 'POST',
        url: `/credit-packages/${FIXTURE_IDS.creditPackageSchool5Key}/purchase`,
        headers: { 'idempotency-key': `cp-blocker-${randomUUID()}` },
        payload: {
          payment_method_id: FIXTURE_IDS.paymentMethod1Id,
        },
      });
      assert.equal(res.statusCode, 402, res.body);
      const details = res.json().error.details as { charge_blocker?: string };
      assert.equal(details.charge_blocker, blocker);
      assert.deepEqual(await boughtLots(), []);
    },
  );
}

test(
  'POST /credit-packages/:key/purchase — a settled purchase omits charge_blocker entirely',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app } = buildApp();
    const res = await app.inject({
      method: 'POST',
      url: `/credit-packages/${FIXTURE_IDS.creditPackageSchool5Key}/purchase`,
      headers: { 'idempotency-key': `cp-noblocker-${randomUUID()}` },
      payload: {
        payment_method_id: FIXTURE_IDS.paymentMethod1Id,
      },
    });
    assert.equal(res.statusCode, 201, res.body);
    const body = res.json() as Record<string, unknown>;
    assert.equal(body.charge_status, 'succeeded');
    // Omitted, not null — presence alone means "this did not settle".
    assert.equal(
      'charge_blocker' in body,
      false,
      'a settled purchase must not carry a reason it stopped',
    );
  },
);

// ──────────────────────────────────────────────────────────────────────────
// Item 81: what she was shown rides the purchase (designs/o-offerings-crud.md §2.3, §4.1
// B5–B7, B18, B22). A price saved on the fixture's day, Tue 19 May 2026, sells from Thu 18
// Jun 2026 at 00:00 CDT (05:00Z). `expected_*` present must equal the row on sale at tx1; a
// body missing any is refused while that row took effect today or yesterday (Chicago).
// ──────────────────────────────────────────────────────────────────────────

const ITEM81_KEY = 'school-2x-weekly-fayetteville';
const TURNOVER_DAY = '2026-06-18';
const clockAt = (iso: string): (() => Date) => {
  const at = new Date(iso);
  return () => at;
};
const noonOf = (day: string): (() => Date) => clockAt(`${day}T17:00:00.000Z`);

function staffApp(now: () => Date = FIXTURE_NOW) {
  const { app, authenticate } = makeContractApp(FIXTURE_MANAGER_PRINCIPAL);
  registerStaffCreditPackagesRoute(app, { authenticate, now });
  return app;
}

async function staffVersion(key: string, now: () => Date = FIXTURE_NOW): Promise<string> {
  const res = await staffApp(now).inject({
    method: 'GET',
    url: '/staff/credit-packages?location=fayetteville',
  });
  assert.equal(res.statusCode, 200, res.body);
  const pack = (res.json() as StaffCreditPackageWire[]).find((p) => p.key === key);
  assert.ok(pack, `${key} is not on sale`);
  return pack.version;
}

/** A manager's PATCH of `key` at `now`, with the version read at the same clock. */
async function editPack(
  key: string,
  body: Record<string, unknown>,
  now: () => Date = FIXTURE_NOW,
): Promise<StaffCreditPackageWire> {
  const versioned = Object.keys(body).some((field) => field !== 'expiry_months');
  const res = await staffApp(now).inject({
    method: 'PATCH',
    url: `/staff/credit-packages/${key}`,
    headers: { 'idempotency-key': `cp81-edit-${randomUUID()}` },
    payload: versioned ? { ...body, expected_version: await staffVersion(key, now) } : body,
  });
  assert.equal(res.statusCode, 200, res.body);
  return res.json() as StaffCreditPackageWire;
}

/** A manager's New package at Fayetteville, day school, on `now`'s Chicago day. */
async function makePack(
  label: string,
  terms: { credits: number; price_cents: number; expiry_months: number },
  now: () => Date = FIXTURE_NOW,
): Promise<StaffCreditPackageWire> {
  const res = await staffApp(now).inject({
    method: 'POST',
    url: '/staff/credit-packages',
    headers: { 'idempotency-key': `cp81-make-${randomUUID()}` },
    payload: { location: 'fayetteville', mode: 'school', tier: 'regular', label, ...terms },
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json() as StaffCreditPackageWire;
}

function purchaseApp(
  now: () => Date,
  stripe: StripeStub = verifyingSignatures(makeStripeStub()),
  capture?: ReturnType<typeof makeLogCapture>,
) {
  const { app, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL, capture);
  stripe.setIntentsCreatedAt(now());
  registerCreditPackagesRoute(app, { authenticate, stripe, now });
  registerStripeWebhookRoute(app, { stripe });
  return { app, stripe };
}

interface ShownTerms {
  total?: number;
  credits?: number;
  months?: number;
}
const shown = (total: number, credits: number, months: number): ShownTerms => ({
  total,
  credits,
  months,
});
/** An app build from before item 81: it sends none of the three. */
const OLD_BUILD: ShownTerms = {};

function purchase(
  app: ReturnType<typeof purchaseApp>['app'],
  key: string,
  terms: ShownTerms,
  idempotencyKey = `cp81-${randomUUID()}`,
) {
  return app.inject({
    method: 'POST',
    url: `/credit-packages/${key}/purchase`,
    headers: { 'idempotency-key': idempotencyKey },
    payload: {
      payment_method_id: FIXTURE_IDS.paymentMethod1Id,
      ...(terms.total !== undefined ? { expected_total_cents: terms.total } : {}),
      ...(terms.credits !== undefined ? { expected_credits: terms.credits } : {}),
      ...(terms.months !== undefined ? { expected_expiry_months: terms.months } : {}),
    },
  });
}

/** The row on sale at `now` as this owner reads it in the shop. */
async function ownerRow(key: string, now: () => Date): Promise<CreditPackageWire> {
  const { app } = purchaseApp(now);
  const res = await app.inject({ method: 'GET', url: '/credit-packages?location=fayetteville' });
  assert.equal(res.statusCode, 200, res.body);
  const row = (res.json() as CreditPackageWire[]).find((p) => p.key === key);
  assert.ok(row, `${key} is not in the shop`);
  return row;
}

function termsRefusal(res: { statusCode: number; body: string }): PackageTermsChangedDetails {
  assert.equal(res.statusCode, 422, res.body);
  const { error } = JSON.parse(res.body) as ApiErrorEnvelope;
  assert.equal(error.code, 'package_terms_changed', res.body);
  const details = error.details as PackageTermsChangedDetails;
  assert.equal(details.kind, 'package_terms_changed');
  return details;
}

async function orderCount(): Promise<number> {
  const rows = await db.select({ id: orders.id }).from(orders).where(eq(orders.ownerId, FIXTURE_IDS.ownerId));
  return rows.length;
}

function warnsFor(capture: ReturnType<typeof makeLogCapture>, key: string): number {
  return capture.lines.filter((line) => line.msg === 'purchase without expected terms' && line.key === key)
    .length;
}

async function sellingRowId(key: string, day: string): Promise<string> {
  const rows = await db.select().from(creditPackages).where(eq(creditPackages.key, key));
  const live = rows.filter(
    (r) => r.effectiveFrom <= day && (r.effectiveTo === null || r.effectiveTo > day),
  );
  assert.equal(live.length, 1, JSON.stringify(rows));
  return live[0]!.id;
}

function deliverSucceeded(
  app: ReturnType<typeof purchaseApp>['app'],
  stripe: StripeStub,
  intentId: string,
) {
  stripe.setIntentState(intentId, 'succeeded');
  const event = signedIntentEvent({
    type: 'payment_intent.succeeded',
    intentId,
    ...stripe.intentSnapshot(intentId),
  });
  return app.inject({
    method: 'POST',
    url: '/webhooks/stripe',
    headers: { 'content-type': 'application/json', 'stripe-signature': event.signature },
    payload: event.payload,
  });
}

async function chargeOf(chargeId: string) {
  const [row] = await db.select().from(charges).where(eq(charges.id, chargeId));
  assert.ok(row);
  return row;
}

async function lotOf(chargeId: string) {
  const [lot] = await db
    .select()
    .from(creditLedger)
    .where(and(eq(creditLedger.chargeId, chargeId), eq(creditLedger.reason, 'purchase')));
  assert.ok(lot, 'the purchase wrote its lot');
  return lot;
}

test(
  'B5 (item 81): no read sells a scheduled price early: the coming price sent on the 19th is 422 with the row on sale, nothing written and no Stripe call; the price on sale is 201 on that row',
  SKIP_WHEN_NO_DB,
  async () => {
    await editPack(ITEM81_KEY, { price_cents: 48_000 });
    const sellingId = await sellingRowId(ITEM81_KEY, '2026-05-19');
    const { app, stripe } = purchaseApp(FIXTURE_NOW);

    const early = termsRefusal(await purchase(app, ITEM81_KEY, shown(48_000, 8, 1)));
    assert.equal(early.package.price_cents, 45_600);
    assert.deepEqual(early.package, await ownerRow(ITEM81_KEY, FIXTURE_NOW), 'her own view of the row');
    assert.deepEqual(early.package.upcoming, { price_cents: 48_000, credits: 8, starts_on: TURNOVER_DAY });
    assert.equal(await orderCount(), 0);
    assert.equal(stripe.calls.length, 0);

    const sold = await purchase(app, ITEM81_KEY, shown(45_600, 8, 1));
    assert.equal(sold.statusCode, 201, sold.body);
    const chargeId = (sold.json() as { charge_id: string }).charge_id;
    const charge = await chargeOf(chargeId);
    assert.deepEqual([charge.amountCents, charge.packageId], [45_600, sellingId]);
    assert.equal((await lotOf(chargeId)).packageId, sellingId);
  },
);

test(
  'B6 (item 81): the turnover: at 00:00:20 on the 18th a purchase of the old price is 422 with the new; an old build that sends nothing is 422 that day and the next, logged; two days on it is sold (the residue, seen)',
  SKIP_WHEN_NO_DB,
  async () => {
    await editPack(ITEM81_KEY, { price_cents: 48_000 });
    // Her list, read at 23:59:50 CDT on Wed 17 Jun.
    const listed = await ownerRow(ITEM81_KEY, clockAt('2026-06-18T04:59:50.000Z'));
    assert.equal(listed.price_cents, 45_600);
    assert.deepEqual(listed.upcoming, { price_cents: 48_000, credits: 8, starts_on: TURNOVER_DAY });

    const capture = makeLogCapture();
    const { app, stripe } = purchaseApp(
      clockAt('2026-06-18T05:00:20.000Z'),
      verifyingSignatures(makeStripeStub()),
      capture,
    );
    const stale = termsRefusal(await purchase(app, ITEM81_KEY, shown(45_600, 8, 1)));
    assert.equal(stale.package.price_cents, 48_000);
    assert.equal('upcoming' in stale.package, false);
    assert.equal(warnsFor(capture, ITEM81_KEY), 0, 'it said what it expected');

    const oldBuild = termsRefusal(await purchase(app, ITEM81_KEY, OLD_BUILD));
    assert.equal(oldBuild.package.price_cents, 48_000);
    assert.equal(warnsFor(capture, ITEM81_KEY), 1, 'the old build is seen in the logs');
    assert.equal(await orderCount(), 0);
    assert.equal(stripe.calls.length, 0);

    const nextDay = purchaseApp(noonOf('2026-06-19'));
    termsRefusal(await purchase(nextDay.app, ITEM81_KEY, OLD_BUILD));
    assert.equal(nextDay.stripe.calls.length, 0);
    assert.equal(await orderCount(), 0);

    const twoDaysOn = purchaseApp(noonOf('2026-06-20'));
    const sold = await purchase(twoDaysOn.app, ITEM81_KEY, OLD_BUILD);
    assert.equal(sold.statusCode, 201, sold.body);
    assert.equal((await chargeOf((sold.json() as { charge_id: string }).charge_id)).amountCents, 48_000);
  },
);

test(
  'B7 (item 81): a key held across the turnover replays its own purchase whatever the retry expects, Stripe called once; a purchase still processing at midnight settles what it froze: 8 credits, its months, its row',
  SKIP_WHEN_NO_DB,
  async () => {
    await editPack(ITEM81_KEY, { price_cents: 48_000 });
    const sellingId = await sellingRowId(ITEM81_KEY, '2026-05-19');

    const stripe = verifyingSignatures(makeStripeStub());
    const key = `cp81-held-${randomUUID()}`;
    const beforeMidnight = purchaseApp(clockAt('2026-06-18T04:59:58.000Z'), stripe);
    const first = await purchase(beforeMidnight.app, ITEM81_KEY, shown(45_600, 8, 1), key);
    assert.equal(first.statusCode, 201, first.body);
    const afterMidnight = purchaseApp(clockAt('2026-06-18T05:00:30.000Z'), stripe);
    for (const terms of [shown(45_600, 8, 1), shown(48_000, 8, 1)]) {
      const replay = await purchase(afterMidnight.app, ITEM81_KEY, terms, key);
      assert.equal(replay.statusCode, 201, replay.body);
      assert.deepEqual(replay.json(), first.json());
    }
    assert.equal(stripe.calls.filter((c) => c.method === 'createUnconfirmedPaymentIntent').length, 1);
    assert.equal(
      (await chargeOf((first.json() as { charge_id: string }).charge_id)).amountCents,
      45_600,
    );

    // Case D: processing at 23:59:58, then at 00:01 S sells and its Lasts is corrected to 3.
    const slow = verifyingSignatures(makeStripeStub());
    const pendingApp = purchaseApp(clockAt('2026-06-18T04:59:58.000Z'), slow);
    slow.setNextIntentStatus('processing');
    const pending = await purchase(pendingApp.app, ITEM81_KEY, shown(45_600, 8, 1));
    assert.equal(pending.statusCode, 201, pending.body);
    const body = pending.json() as { charge_id: string; stripe_payment_intent_id: string };
    await editPack(ITEM81_KEY, { expiry_months: 3 }, clockAt('2026-06-18T05:01:00.000Z'));

    const settled = await deliverSucceeded(pendingApp.app, slow, body.stripe_payment_intent_id);
    assert.equal(settled.statusCode, 200, settled.body);
    const lot = await lotOf(body.charge_id);
    assert.equal(lot.delta, 8);
    assert.equal(lot.packageId, sellingId);
    assert.equal(new Date(lot.expiresAt ?? '').toISOString(), '2026-07-18T04:59:58.000Z', 'one month');
    assert.equal((await chargeOf(body.charge_id)).expiryMonths, 1);
  },
);

test(
  'B18 (item 81): the old-build rule, every shape: refused on a row that took effect today or yesterday, sold from the day after; a body missing only the months counts as missing; all three is never refused by it',
  SKIP_WHEN_NO_DB,
  async () => {
    const refusedOldBuild = async (
      now: () => Date,
      key: string,
      terms: ShownTerms = OLD_BUILD,
    ): Promise<PackageTermsChangedDetails> => {
      const capture = makeLogCapture();
      const { app, stripe } = purchaseApp(now, verifyingSignatures(makeStripeStub()), capture);
      const ordersBefore = await orderCount();
      const details = termsRefusal(await purchase(app, key, terms));
      assert.deepEqual(details.package, await ownerRow(key, now), 'the row on sale, her view');
      assert.equal(await orderCount(), ordersBefore, 'no order');
      assert.equal(stripe.calls.length, 0, 'no Stripe call');
      assert.equal(warnsFor(capture, key), 1, 'one warn');
      return details;
    };
    const sold = async (now: () => Date, key: string, terms: ShownTerms = OLD_BUILD) => {
      const { app } = purchaseApp(now);
      const res = await purchase(app, key, terms);
      assert.equal(res.statusCode, 201, res.body);
      return res;
    };

    // A pack made today: refused today and tomorrow, sold the day after; all three sells today.
    const made = await makePack('Fayetteville 4x Weekly', {
      credits: 16,
      price_cents: 86_400,
      expiry_months: 1,
    });
    await refusedOldBuild(FIXTURE_NOW, made.key);
    await refusedOldBuild(noonOf('2026-05-20'), made.key);
    await sold(FIXTURE_NOW, made.key, shown(86_400, 16, 1));
    await sold(noonOf('2026-05-21'), made.key);

    // A Lasts edit today opens L′ today: an old build is refused on it.
    const lasts = await editPack('school-3x-weekly-fayetteville', { expiry_months: 2 });
    assert.equal(lasts.expiry_months, 2);
    const onLasts = await refusedOldBuild(FIXTURE_NOW, 'school-3x-weekly-fayetteville');
    assert.equal(onLasts.package.expiry_months, 2);

    // A body with the total and the count but no months: refused on a row opened yesterday,
    // sold on one opened two days ago.
    const older = await makePack(
      'Fayetteville Weekend',
      { credits: 4, price_cents: 22_800, expiry_months: 1 },
      noonOf('2026-05-17'),
    );
    const noMonths: ShownTerms = { total: 22_800, credits: 4 };
    await refusedOldBuild(noonOf('2026-05-18'), older.key, noMonths);
    await sold(FIXTURE_NOW, older.key, noMonths);

    // A seed row (on sale since 2026-01-01) is sold to an old build.
    await sold(FIXTURE_NOW, ITEM81_KEY);
  },
);

test(
  'B22 (item 81): the months are frozen on the charge: a pack opened today, bought while processing, its Lasts corrected 1 → 3 in place before the settle, stamps 1 month',
  SKIP_WHEN_NO_DB,
  async () => {
    const made = await makePack('Fayetteville Trial 6', {
      credits: 6,
      price_cents: 30_000,
      expiry_months: 1,
    });
    const [row] = await db.select().from(creditPackages).where(eq(creditPackages.key, made.key));
    assert.ok(row);

    const stripe = verifyingSignatures(makeStripeStub());
    const { app } = purchaseApp(FIXTURE_NOW, stripe);
    stripe.setNextIntentStatus('processing');
    const pending = await purchase(app, made.key, shown(30_000, 6, 1));
    assert.equal(pending.statusCode, 201, pending.body);
    const body = pending.json() as { charge_id: string; stripe_payment_intent_id: string };

    await editPack(made.key, { expiry_months: 3 });
    const rows = await db.select().from(creditPackages).where(eq(creditPackages.key, made.key));
    assert.deepEqual(
      rows.map((r) => [r.id, r.expiryMonths]),
      [[row.id, 3]],
      'corrected in place',
    );

    const settled = await deliverSucceeded(app, stripe, body.stripe_payment_intent_id);
    assert.equal(settled.statusCode, 200, settled.body);
    assert.equal((await chargeOf(body.charge_id)).expiryMonths, 1);
    const lot = await lotOf(body.charge_id);
    assert.equal(new Date(lot.expiresAt ?? '').toISOString(), '2026-06-19T17:00:00.000Z', 'one month');
  },
);

test(
  'B23 (item 81; §16 OF5 (a), the Fable seat`s F-B3): a week of edits with Maria buying between them: $480.00 scheduled Mon 4 Jan 2027, Lasts 1 → 3 Tue 5 Jan, a rename Wed 6 Jan, $470.00 rescheduled Thu 14 Jan, the change cancelled Fri 15 Jan; a Confirm still showing 1 month after Lasts became 3 is refused with $0, and each purchase is charged the $456.00, credits and months she was shown',
  SKIP_WHEN_NO_DB,
  async () => {
    const bought: string[] = [];
    const sold = async (now: () => Date, terms: ShownTerms): Promise<void> => {
      const res = await purchase(purchaseApp(now).app, ITEM81_KEY, terms);
      assert.equal(res.statusCode, 201, res.body);
      bought.push((res.json() as { charge_id: string }).charge_id);
    };

    const mon = clockAt('2027-01-04T16:15:00.000Z');
    await editPack(ITEM81_KEY, { price_cents: 48_000 }, mon);
    await sold(mon, shown(45_600, 8, 1));

    // Amber sets Lasts to 3 months on Tue 5 Jan; Maria's sheet still says 1 month.
    const tue = clockAt('2027-01-05T16:00:00.000Z');
    const lasts = await editPack(ITEM81_KEY, { expiry_months: 3 }, tue);
    assert.deepEqual(lasts.upcoming, { price_cents: 48_000, credits: 8, starts_on: '2027-02-03' });
    const ordersBefore = await orderCount();
    const stale = purchaseApp(tue);
    const refused = termsRefusal(await purchase(stale.app, ITEM81_KEY, shown(45_600, 8, 1)));
    assert.deepEqual(
      [refused.package.price_cents, refused.package.credits, refused.package.expiry_months],
      [45_600, 8, 3],
      'the row on sale now: only the months moved',
    );
    assert.equal(stale.stripe.calls.length, 0, 'no Stripe call');
    assert.equal(await orderCount(), ordersBefore, 'no order');
    await sold(tue, shown(45_600, 8, 3));

    const wed = clockAt('2027-01-06T16:00:00.000Z');
    const renamed = await editPack(ITEM81_KEY, { label: 'Fayetteville Twice Weekly' }, wed);
    assert.equal(renamed.upcoming?.starts_on, '2027-02-03');

    const thu = clockAt('2027-01-14T16:00:00.000Z');
    const again = await editPack(ITEM81_KEY, { price_cents: 47_000 }, thu);
    assert.deepEqual(again.upcoming, { price_cents: 47_000, credits: 8, starts_on: '2027-02-13' });
    // Wed 3 Feb, the first change's day: $456.00 still sells (the clock restarted on the 14th).
    await sold(clockAt('2027-02-03T18:00:00.000Z'), shown(45_600, 8, 3));

    const fri = clockAt('2027-01-15T16:00:00.000Z');
    const cancelled = await editPack(ITEM81_KEY, { price_cents: 45_600, credits: 8 }, fri);
    assert.equal(cancelled.upcoming, undefined);
    // Sat 13 Feb, the cancelled change's day: $456.00, 3 months, under the new name.
    await sold(clockAt('2027-02-13T18:00:00.000Z'), shown(45_600, 8, 3));

    const paid = await Promise.all(bought.map((id) => chargeOf(id)));
    assert.deepEqual(
      paid.map((c) => [c.amountCents, c.creditsCount, c.expiryMonths]),
      [
        [45_600, 8, 1],
        [45_600, 8, 3],
        [45_600, 8, 3],
        [45_600, 8, 3],
      ],
    );
    const rows = await db.select().from(creditPackages).where(eq(creditPackages.key, ITEM81_KEY));
    assert.deepEqual([...new Set(rows.map((r) => r.priceCents))], [45_600], 'no row of the key sells another price');
    assert.equal(rows.filter((r) => r.effectiveTo === null).length, 1, 'one open row');
  },
);
