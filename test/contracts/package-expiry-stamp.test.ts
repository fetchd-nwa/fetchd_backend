import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, test } from 'node:test';
import { eq } from 'drizzle-orm';
import type { CreditPackageWire } from '../../src/contracts/wire.js';
import { db } from '../../src/db/client.js';
import { creditLedger, orders } from '../../src/db/schema/schema.js';
import { registerCreditPackagesRoute } from '../../src/routes/creditPackages.js';
import { registerStaffCreditPackagesRoute } from '../../src/routes/staffCreditPackages.js';
import { CATALOG_SEED_KEYS, FIXTURE_IDS, FIXTURE_NOW, resetCatalogSeed } from './_fixture.js';
import {
  FIXTURE_MANAGER_PRINCIPAL,
  FIXTURE_OWNER_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  makeContractApp,
  registerFixtureHooks,
} from './_harness.js';
import { createAlumniDog, removeDogs } from './_dayFixture.js';
import { clearOrderRows } from './_orderFixture.js';
import { makeStripeStub } from './_stripeStub.js';

/**
 * What a purchase of a seeded row stamps on its lot: the row's `expiry_months`, whole
 * Chicago months, on every row, the single-day and alumni rows included (design
 * §2.4:2885-2889, CRED-U07, CRED-U08).
 *
 * The stub's intents are created at FIXTURE_NOW, so the anchor is one instant whether
 * the route's clock or Stripe's `created` (design §2.4:3003) stamps the lot.
 *
 * The household holds an alumni dog, so the alumni row sells to it (ALUM-U11).
 */

registerFixtureHooks();
afterEach(resetCatalogSeed);
// Per test, not a root `before`: root `before` hooks do not wait for each other, so one
// registered here can run before the fixture's seed has written the owner.
const alumniHousehold: string[] = [];
beforeEach(() => createAlumniDog(alumniHousehold));
afterEach(() => removeDogs(alumniHousehold.splice(0)));

// 12:00 CDT Tue 19 May 2026, and the same wall clock one and three months on.
const ONE_MONTH_ON = '2026-06-19T17:00:00.000Z';
const THREE_MONTHS_ON = '2026-08-19T17:00:00.000Z';

function buildApp() {
  const owner = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
  const stripe = makeStripeStub();
  stripe.setIntentsCreatedAt(FIXTURE_NOW());
  registerCreditPackagesRoute(owner.app, {
    authenticate: owner.authenticate,
    stripe,
    now: FIXTURE_NOW,
  });
  const staff = makeContractApp(FIXTURE_MANAGER_PRINCIPAL);
  registerStaffCreditPackagesRoute(staff.app, {
    authenticate: staff.authenticate,
    now: FIXTURE_NOW,
  });
  return { owner: owner.app, staff: staff.app };
}

/**
 * Buys one `key` and answers the `expires_at` of the lot it wrote, then clears it. It reads the
 * row on sale at the same clock, as the app does, and sends its three `expected_*` (item 81: a
 * purchase without them is refused on a row that took effect today or yesterday).
 */
async function stampOf(app: ReturnType<typeof buildApp>['owner'], key: string): Promise<string> {
  const location = key.endsWith('-bentonville') ? 'bentonville' : 'fayetteville';
  const list = await app.inject({ method: 'GET', url: `/credit-packages?location=${location}` });
  assert.equal(list.statusCode, 200, list.body);
  const row = (list.json() as CreditPackageWire[]).find((p) => p.key === key);
  assert.ok(row, `${key} is not on sale at ${location}`);
  const res = await app.inject({
    method: 'POST',
    url: `/credit-packages/${key}/purchase`,
    headers: { 'idempotency-key': `stamp-${randomUUID()}` },
    payload: {
      payment_method_id: FIXTURE_IDS.paymentMethod1Id,
      expected_total_cents: row.price_cents,
      expected_credits: row.credits,
      expected_expiry_months: row.expiry_months,
    },
  });
  assert.equal(res.statusCode, 201, res.body);
  const chargeId = (res.json() as { charge_id: string }).charge_id;
  try {
    const [lot] = await db
      .select({ expiresAt: creditLedger.expiresAt })
      .from(creditLedger)
      .where(eq(creditLedger.chargeId, chargeId));
    assert.ok(lot, 'the purchase wrote a lot');
    return lot.expiresAt === null ? 'never' : new Date(lot.expiresAt).toISOString();
  } finally {
    await db.delete(creditLedger).where(eq(creditLedger.chargeId, chargeId));
    await clearOrderRows();
    await db.delete(orders).where(eq(orders.ownerId, FIXTURE_IDS.ownerId));
  }
}

for (const key of CATALOG_SEED_KEYS) {
  test(`CRED-U07: buying ${key} stamps its lot one Chicago month on`, SKIP_WHEN_NO_DB, async () => {
    const { owner } = buildApp();
    assert.equal(await stampOf(owner, key), ONE_MONTH_ON);
  });
}

test(
  'CRED-U08: a purchase after an expiry_months edit stamps the edited months',
  SKIP_WHEN_NO_DB,
  async () => {
    const { owner, staff } = buildApp();
    const edit = await staff.inject({
      method: 'PATCH',
      url: '/staff/credit-packages/daycare-alumni-10-bentonville',
      headers: { 'idempotency-key': `stamp-edit-${randomUUID()}` },
      payload: { expiry_months: 3 },
    });
    assert.equal(edit.statusCode, 200, edit.body);
    assert.equal(await stampOf(owner, 'daycare-alumni-10-bentonville'), THREE_MONTHS_ON);
  },
);

test(
  'CRED-U08: a purchase after a same-day correction stamps the corrected months',
  SKIP_WHEN_NO_DB,
  async () => {
    const { owner, staff } = buildApp();
    for (const expiry_months of [6, 3]) {
      const edit = await staff.inject({
        method: 'PATCH',
        url: '/staff/credit-packages/single-day-school-bentonville',
        headers: { 'idempotency-key': `stamp-fix-${randomUUID()}` },
        payload: { expiry_months },
      });
      assert.equal(edit.statusCode, 200, edit.body);
    }
    assert.equal(await stampOf(owner, 'single-day-school-bentonville'), THREE_MONTHS_ON);
  },
);
