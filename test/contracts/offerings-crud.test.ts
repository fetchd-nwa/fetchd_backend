import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, test } from 'node:test';
import { and, asc, eq, gt, inArray, isNotNull, sql } from 'drizzle-orm';
import pg from 'pg';
import { db } from '../_poolBoundDb.js';
import type { Principal } from '../../src/auth/principal.js';
import type {
  ApiErrorEnvelope,
  CreditPackageWire,
  PackageChangedDetails,
  PackageTermsChangedDetails,
  RetiredStaffCreditPackageWire,
  StaffCreditPackageWire,
  StaffMeWire,
} from '../../src/contracts/wire.js';
import {
  auditLog,
  charges,
  creditLedger,
  creditPackages,
  orders,
  staffSettings,
} from '../../src/db/schema/schema.js';
import { invalidatePattern } from '../../src/lib/cache.js';
import { registerCreditPackagesRoute } from '../../src/routes/creditPackages.js';
import { registerMeRoute } from '../../src/routes/me.js';
import { registerStaffCreditPackagesRoute } from '../../src/routes/staffCreditPackages.js';
import { FIXTURE_IDS, FIXTURE_NOW, resetCatalogSeed } from './_fixture.js';
import {
  FIXTURE_MANAGER_PRINCIPAL,
  FIXTURE_OWNER_PRINCIPAL,
  FIXTURE_OWNER_ROLE_PRINCIPAL,
  FIXTURE_STAFF_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  makeContractApp,
  makeLogCapture,
  registerFixtureHooks,
  type LogCapture,
} from './_harness.js';
import { clearOrderRows } from './_orderFixture.js';
import { waitForBlockedBackends } from './_poolFixture.js';
import { makeStripeStub } from './_stripeStub.js';

/**
 * Her item 81 (designs/o-offerings-crud.md §2.5–§2.10, §4.1): the staff create, edit and stop
 * of a credit package, the 30-day price, and the staff read. The fixture day is Tue 19 May
 * 2026 (FIXTURE_NOW, 12:00 CDT), so a terms change made on it sells from Thu 18 Jun 2026,
 * 00:00 CDT (05:00Z). Every purchase here sends the three `expected_*` the app sends.
 * The purchase guard and the old-build rule are `credit-purchase.test.ts` (B5–B7, B18, B22).
 */

registerFixtureHooks();

afterEach(async () => {
  // The FK order: what a purchase wrote, then the rows it points at.
  await db.delete(creditLedger).where(isNotNull(creditLedger.chargeId));
  await clearOrderRows();
  await db.delete(orders).where(eq(orders.ownerId, FIXTURE_IDS.ownerId));
  await resetCatalogSeed();
  // The shop's cache outlives a test: a row this test wrote and the reset deleted would
  // still be served to the next one for up to 300 s.
  for (const location of ['fayetteville', 'bentonville']) {
    await invalidatePattern(`creditpackages:${location}:*`);
  }
});

const TODAY = '2026-05-19';
const D = '2026-06-18';
const KEY = 'school-2x-weekly-fayetteville';
/** 12:00 CDT on a day of the fixture's summer. */
const noonOf = (day: string): (() => Date) => {
  const at = new Date(`${day}T17:00:00.000Z`);
  return () => at;
};
const instant = (iso: string): (() => Date) => {
  const at = new Date(iso);
  return () => at;
};

const FOUR_X = {
  location: 'fayetteville',
  mode: 'school',
  tier: 'regular',
  label: 'Fayetteville 4x Weekly',
  credits: 16,
  price_cents: 86_400,
  expiry_months: 1,
} as const;
const FOUR_X_KEY = 'fayetteville-4x-weekly-fayetteville';

type App = ReturnType<typeof makeContractApp>['app'];
type Response = Awaited<ReturnType<App['inject']>>;

function staffApp(principal: Principal = FIXTURE_MANAGER_PRINCIPAL, now = FIXTURE_NOW): App {
  const { app, authenticate } = makeContractApp(principal);
  registerStaffCreditPackagesRoute(app, { authenticate, now });
  return app;
}

function shopApp(now = FIXTURE_NOW): App {
  const { app, authenticate } = makeContractApp(FIXTURE_STAFF_PRINCIPAL);
  registerCreditPackagesRoute(app, { authenticate, now });
  return app;
}

function ownerApp(now = FIXTURE_NOW, capture?: LogCapture) {
  const { app, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL, capture);
  const stripe = makeStripeStub();
  stripe.setIntentsCreatedAt(now());
  registerCreditPackagesRoute(app, { authenticate, stripe, now });
  return { app, stripe };
}

const idem = (): string => `oc-${randomUUID()}`;

function create(app: App, body: Record<string, unknown>, key: string | null = idem()) {
  return app.inject({
    method: 'POST',
    url: '/staff/credit-packages',
    headers: key === null ? {} : { 'idempotency-key': key },
    payload: body,
  });
}

function patch(app: App, key: string, body: Record<string, unknown>, idemKey: string = idem()) {
  return app.inject({
    method: 'PATCH',
    url: `/staff/credit-packages/${key}`,
    headers: { 'idempotency-key': idemKey },
    payload: body,
  });
}

function retire(app: App, key: string, idemKey: string = idem()) {
  return app.inject({
    method: 'POST',
    url: `/staff/credit-packages/${key}/retire`,
    headers: { 'idempotency-key': idemKey },
    payload: {},
  });
}

async function staffRead(
  location: 'fayetteville' | 'bentonville' = 'fayetteville',
  now = FIXTURE_NOW,
): Promise<StaffCreditPackageWire[]> {
  const res = await staffApp(FIXTURE_MANAGER_PRINCIPAL, now).inject({
    method: 'GET',
    url: `/staff/credit-packages?location=${location}`,
  });
  assert.equal(res.statusCode, 200, res.body);
  return res.json() as StaffCreditPackageWire[];
}

async function staffPack(
  key: string,
  location: 'fayetteville' | 'bentonville' = 'fayetteville',
  now = FIXTURE_NOW,
): Promise<StaffCreditPackageWire> {
  const pack = (await staffRead(location, now)).find((p) => p.key === key);
  assert.ok(pack, `${key} is not on sale at ${location}`);
  return pack;
}

const versionOf = async (key: string, location: 'fayetteville' | 'bentonville' = 'fayetteville') =>
  (await staffPack(key, location)).version;

async function shopRead(
  location: 'fayetteville' | 'bentonville' = 'fayetteville',
  now = FIXTURE_NOW,
  app: App = shopApp(now),
): Promise<CreditPackageWire[]> {
  const res = await app.inject({ method: 'GET', url: `/credit-packages?location=${location}` });
  assert.equal(res.statusCode, 200, res.body);
  return res.json() as CreditPackageWire[];
}

async function rowsOf(key: string) {
  return db
    .select()
    .from(creditPackages)
    .where(eq(creditPackages.key, key))
    .orderBy(asc(creditPackages.effectiveFrom));
}

async function catalogCount(): Promise<number> {
  const { rows } = await db.execute(sql`SELECT count(*)::int AS n FROM credit_packages`);
  return (rows[0] as { n: number }).n;
}

function codeOf(res: Response): string | undefined {
  return (res.json() as ApiErrorEnvelope).error?.code;
}

function refused(res: Response, status: number, code: string): void {
  assert.equal(res.statusCode, status, res.body);
  assert.equal(codeOf(res), code, res.body);
}

function withoutVersion(pack: StaffCreditPackageWire): Omit<StaffCreditPackageWire, 'version'> {
  const { version, ...rest } = pack;
  assert.match(version, /^[0-9a-f]{16}$/);
  return rest;
}

/** Buys `key` once with the terms she was shown; answers the charge id. */
async function buy(
  app: App,
  key: string,
  terms: { total: number; credits: number; months: number },
): Promise<Response> {
  return app.inject({
    method: 'POST',
    url: `/credit-packages/${key}/purchase`,
    headers: { 'idempotency-key': `oc-buy-${randomUUID()}` },
    payload: {
      payment_method_id: FIXTURE_IDS.paymentMethod1Id,
      expected_total_cents: terms.total,
      expected_credits: terms.credits,
      expected_expiry_months: terms.months,
    },
  });
}

async function auditMark(): Promise<number> {
  const { rows } = await db.execute(sql`SELECT coalesce(max(id), 0)::int AS id FROM audit_log`);
  return (rows[0] as { id: number }).id;
}

async function auditSince(mark: number, rowPks: string[]) {
  return db
    .select({ rowPk: auditLog.rowPk, op: auditLog.op, before: auditLog.before, actor: auditLog.actor })
    .from(auditLog)
    .where(
      and(
        gt(auditLog.id, mark),
        eq(auditLog.tableName, 'credit_packages'),
        inArray(auditLog.rowPk, rowPks),
      ),
    )
    .orderBy(asc(auditLog.id));
}

const AMBER = `staff:${FIXTURE_IDS.staffAmberId}`;
const SHANTHI = `staff:${FIXTURE_IDS.staffShanthiId}`;

/** Schedules `price_cents` on `key` at the fixture's day (T4); answers the pack after. */
async function schedule(
  key: string,
  body: Record<string, unknown>,
  location: 'fayetteville' | 'bentonville' = 'fayetteville',
): Promise<StaffCreditPackageWire> {
  const res = await patch(staffApp(), key, {
    ...body,
    expected_version: await versionOf(key, location),
  });
  assert.equal(res.statusCode, 200, res.body);
  return res.json() as StaffCreditPackageWire;
}

// ── B1 ───────────────────────────────────────────────────────────────────────────────

test(
  'B1: a new pack sells at once: 201, on the shop at the same clock, and a purchase charges its price on its row',
  SKIP_WHEN_NO_DB,
  async () => {
    const res = await create(staffApp(), FOUR_X);
    assert.equal(res.statusCode, 201, res.body);
    const pack = res.json() as StaffCreditPackageWire;
    assert.deepEqual(withoutVersion(pack), {
      key: FOUR_X_KEY,
      location: 'fayetteville',
      mode: 'school',
      tier: 'regular',
      credits: 16,
      price_cents: 86_400,
      label: 'Fayetteville 4x Weekly',
      is_popular: false,
      single_day: false,
      expiry_months: 1,
      // Her #114 (9.3.0-pre.13): every staff answer says when new terms may start.
      start_window: { earliest: D },
    });
    const [row, ...more] = await rowsOf(FOUR_X_KEY);
    assert.equal(more.length, 0);
    assert.ok(row);
    assert.equal(row.effectiveFrom, TODAY, 'on sale from today');
    assert.equal(row.effectiveTo, null);
    assert.equal(row.singleDay, false);
    assert.equal(row.createdByStaffId, FIXTURE_IDS.staffAmberId, 'the row names its staffer');

    const listed = (await shopRead()).find((p) => p.key === FOUR_X_KEY);
    assert.equal(listed?.price_cents, 86_400, 'the shop at the same clock lists it');

    const { app } = ownerApp();
    const bought = await buy(app, FOUR_X_KEY, { total: 86_400, credits: 16, months: 1 });
    assert.equal(bought.statusCode, 201, bought.body);
    const [charge] = await db
      .select({ amountCents: charges.amountCents, packageId: charges.packageId })
      .from(charges)
      .where(eq(charges.id, (bought.json() as { charge_id: string }).charge_id));
    assert.deepEqual(charge, { amountCents: 86_400, packageId: row.id });
  },
);

// ── B2 ───────────────────────────────────────────────────────────────────────────────

async function setFayettevilleDayCareOffered(offered: boolean): Promise<void> {
  await db.execute(sql`
    UPDATE day_program_settings
       SET offerings = jsonb_set(offerings, '{day-care,offered}', ${JSON.stringify(offered)}::jsonb)
     WHERE location = 'fayetteville'`);
}

test(
  'B2: a create is refused, and writes nothing, for an alumni day-school pack, a program the campus does not offer, a bad body, a taken name, a trainer or a family, and no key',
  SKIP_WHEN_NO_DB,
  async () => {
    const before = await catalogCount();
    const app = staffApp();

    refused(await create(app, { ...FOUR_X, tier: 'alumni' }), 422, 'pool_not_bookable');

    await setFayettevilleDayCareOffered(false);
    try {
      refused(
        await create(app, { ...FOUR_X, mode: 'daycare', label: 'Fayetteville Care 20' }),
        422,
        'program_not_offered',
      );
    } finally {
      await setFayettevilleDayCareOffered(true);
    }

    for (const body of [
      { ...FOUR_X, credits: 1 },
      { ...FOUR_X, credits: 101 },
      { ...FOUR_X, credits: 2.5 },
      { ...FOUR_X, price_cents: 99 },
      { ...FOUR_X, price_cents: 1_000_001 },
      { ...FOUR_X, expiry_months: 0 },
      { ...FOUR_X, expiry_months: 121 },
      { ...FOUR_X, label: 'x'.repeat(61) },
      { ...FOUR_X, label: '   ' },
      { ...FOUR_X, key: 'my-own-key' },
      { ...FOUR_X, location: 'rogers' },
    ]) {
      refused(await create(app, body), 400, 'bad_request');
    }

    refused(
      await create(app, { ...FOUR_X, label: '  fayetteville 2X weekly ' }),
      409,
      'package_label_taken',
    );

    refused(await create(staffApp(FIXTURE_STAFF_PRINCIPAL), FOUR_X), 403, 'forbidden');
    refused(await create(staffApp(FIXTURE_OWNER_PRINCIPAL), FOUR_X), 403, 'forbidden');
    refused(await create(app, FOUR_X, null), 400, 'bad_request');

    assert.equal(await catalogCount(), before, 'nothing written');
  },
);

// ── B3 ───────────────────────────────────────────────────────────────────────────────

test(
  'B3: a double create is one pack: the same key replays the stored 201; two keys and one name, released together behind the catalog lock, are one 201 and one 409',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp();
    const key = idem();
    const first = await create(app, FOUR_X, key);
    const second = await create(app, FOUR_X, key);
    assert.equal(first.statusCode, 201, first.body);
    assert.equal(second.statusCode, 201, second.body);
    assert.deepEqual(second.json(), first.json());
    assert.equal((await rowsOf(FOUR_X_KEY)).length, 1);

    const sameName = { ...FOUR_X, label: 'Fayetteville 6x Weekly', credits: 24 };
    const holder = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['credit-catalog:fayetteville']);
      const a = create(app, sameName);
      const b = create(staffApp(FIXTURE_OWNER_ROLE_PRINCIPAL), sameName);
      await waitForBlockedBackends(2);
      await holder.query('COMMIT');
      const answers = (await Promise.all([a, b])).map((r) => r.statusCode).sort();
      assert.deepEqual(answers, [201, 409]);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
    assert.equal((await rowsOf('fayetteville-6x-weekly-fayetteville')).length, 1, 'one pack');
  },
);

// ── B4 ───────────────────────────────────────────────────────────────────────────────

test(
  'B4: a price saved Tue 19 May sells from Thu 18 Jun 00:00 Chicago: 23:59:59 CDT the 17th sells the old price with the new one shown, 00:00:00 the new one alone',
  SKIP_WHEN_NO_DB,
  async () => {
    const after = await schedule(KEY, { price_cents: 48_000 });
    assert.deepEqual(after.upcoming, { price_cents: 48_000, credits: 8, starts_on: D });
    assert.equal(after.price_cents, 45_600, 'the price on sale today is unchanged');

    const lastSecond = (await shopRead('fayetteville', instant('2026-06-18T04:59:59.000Z'))).find(
      (p) => p.key === KEY,
    );
    assert.equal(lastSecond?.price_cents, 45_600);
    assert.deepEqual(lastSecond?.upcoming, { price_cents: 48_000, credits: 8, starts_on: D });

    const firstSecond = (await shopRead('fayetteville', instant('2026-06-18T05:00:00.000Z'))).find(
      (p) => p.key === KEY,
    );
    assert.equal(firstSecond?.price_cents, 48_000);
    assert.equal(firstSecond !== undefined && 'upcoming' in firstSecond, false, 'none after it starts');
  },
);

// ── B8 ───────────────────────────────────────────────────────────────────────────────

test(
  'B8 (b): a rename closes the selling row at today (its id kept) and opens its successor; a second edit today corrects that one in place; the version moves each time',
  SKIP_WHEN_NO_DB,
  async () => {
    const [seed] = await rowsOf(KEY);
    assert.ok(seed);
    const v1 = await versionOf(KEY);
    const first = await patch(staffApp(), KEY, { label: 'Fayetteville Twice Weekly', expected_version: v1 });
    assert.equal(first.statusCode, 200, first.body);
    const answer = first.json() as StaffCreditPackageWire;
    assert.equal(answer.label, 'Fayetteville Twice Weekly');
    assert.equal(answer.price_cents, 45_600);
    assert.equal('upcoming' in answer, false);
    assert.notEqual(answer.version, v1);

    const rows = await rowsOf(KEY);
    assert.deepEqual(
      rows.map((r) => [r.id === seed.id, r.label, r.effectiveFrom, r.effectiveTo, r.priceCents]),
      [
        [true, 'Fayetteville 2x Weekly', '2026-01-01', TODAY, 45_600],
        [false, 'Fayetteville Twice Weekly', TODAY, null, 45_600],
      ],
    );
    assert.equal(rows[1]?.createdByStaffId, FIXTURE_IDS.staffAmberId);

    const again = await patch(staffApp(), KEY, { is_popular: true, expected_version: answer.version });
    assert.equal(again.statusCode, 200, again.body);
    assert.notEqual((again.json() as StaffCreditPackageWire).version, answer.version);
    const corrected = await rowsOf(KEY);
    assert.equal(corrected.length, 2, 'corrected in place');
    assert.equal(corrected[1]?.id, rows[1]?.id);
    assert.equal(corrected[1]?.isPopular, true);
  },
);

test(
  'B8 T4, (b) with a change scheduled, T3, T1 and T0: the rows after each, the coming price, and whether the version moved',
  SKIP_WHEN_NO_DB,
  async () => {
    const [seed] = await rowsOf(KEY);
    assert.ok(seed);

    // T1: the selling terms, nothing scheduled: nothing written, the version stands.
    const v0 = await versionOf(KEY);
    const t1 = await patch(staffApp(), KEY, { price_cents: 45_600, expected_version: v0 });
    assert.equal(t1.statusCode, 200, t1.body);
    assert.equal((t1.json() as StaffCreditPackageWire).version, v0);
    assert.equal((await rowsOf(KEY)).length, 1);

    // T4.
    const t4 = await patch(staffApp(), KEY, { price_cents: 48_000, expected_version: v0 });
    assert.equal(t4.statusCode, 200, t4.body);
    const afterT4 = t4.json() as StaffCreditPackageWire;
    assert.deepEqual(afterT4.upcoming, { price_cents: 48_000, credits: 8, starts_on: D });
    assert.notEqual(afterT4.version, v0);
    const [l, s, ...none] = await rowsOf(KEY);
    assert.equal(none.length, 0);
    assert.equal(l?.id, seed.id, 'the selling row is kept');
    assert.equal(l?.effectiveTo, D);
    assert.deepEqual(
      [s?.priceCents, s?.credits, s?.effectiveFrom, s?.effectiveTo, s?.label],
      [48_000, 8, D, null, 'Fayetteville 2x Weekly'],
    );

    // (b) with S: the rename opens a successor to S's day, and S takes the name in place.
    const renamed = await patch(staffApp(), KEY, {
      label: 'Fayetteville Twice Weekly',
      expected_version: afterT4.version,
    });
    assert.equal(renamed.statusCode, 200, renamed.body);
    const afterRename = renamed.json() as StaffCreditPackageWire;
    assert.deepEqual(afterRename.upcoming, { price_cents: 48_000, credits: 8, starts_on: D });
    const rows = await rowsOf(KEY);
    assert.deepEqual(
      rows.map((r) => [r.label, r.effectiveFrom, r.effectiveTo, r.priceCents]),
      [
        ['Fayetteville 2x Weekly', '2026-01-01', TODAY],
        ['Fayetteville Twice Weekly', TODAY, D],
        ['Fayetteville Twice Weekly', D, null],
      ].map((r, i) => [...r, i === 2 ? 48_000 : 45_600]),
    );
    assert.equal(rows[2]?.id, s?.id, 'the scheduled row is updated in place');

    // T3: the scheduled terms again: nothing written, the change keeps its day.
    const t3 = await patch(staffApp(), KEY, { price_cents: 48_000, expected_version: afterRename.version });
    assert.equal(t3.statusCode, 200, t3.body);
    assert.equal((t3.json() as StaffCreditPackageWire).version, afterRename.version);
    assert.deepEqual(await rowsOf(KEY), rows);

    // T0 with every at-once field equal: nothing.
    const t0 = await patch(staffApp(), KEY, {
      label: 'Fayetteville Twice Weekly',
      expiry_months: 1,
      expected_version: afterRename.version,
    });
    assert.equal(t0.statusCode, 200, t0.body);
    assert.equal((t0.json() as StaffCreditPackageWire).version, afterRename.version);
    assert.deepEqual(await rowsOf(KEY), rows);
  },
);

test(
  'B8 T5 and T2: replacing or cancelling a scheduled change deletes it, and the audit log keeps it whole with the staffer who did it',
  SKIP_WHEN_NO_DB,
  async () => {
    const [seed] = await rowsOf(KEY);
    assert.ok(seed);
    // A count and a price scheduled together, so a later price alone keeps the count.
    await schedule(KEY, { price_cents: 48_000, credits: 10 });
    const [, s1] = await rowsOf(KEY);
    assert.ok(s1);

    // T5: a field left out keeps the scheduled value (credits 10), not the selling one (8).
    let mark = await auditMark();
    const t5 = await patch(staffApp(), KEY, { price_cents: 47_000, expected_version: await versionOf(KEY) });
    assert.equal(t5.statusCode, 200, t5.body);
    assert.deepEqual((t5.json() as StaffCreditPackageWire).upcoming, {
      price_cents: 47_000,
      credits: 10,
      starts_on: D,
    });
    const afterT5 = await rowsOf(KEY);
    assert.equal(afterT5.length, 2);
    assert.equal(afterT5[0]?.id, seed.id);
    assert.equal(afterT5[0]?.effectiveTo, D);
    const s2 = afterT5[1];
    assert.ok(s2);
    assert.notEqual(s2.id, s1.id, 'a new scheduled row');
    assert.deepEqual([s2.priceCents, s2.credits, s2.effectiveFrom], [47_000, 10, D]);
    const t5Audit = await auditSince(mark, [s1.id]);
    assert.equal(t5Audit.length, 1, JSON.stringify(t5Audit));
    assert.equal(t5Audit[0]?.op, 'DELETE');
    assert.equal(t5Audit[0]?.actor, AMBER);
    const t5Before = t5Audit[0]?.before as { price_cents: number; credits: number; effective_from: string };
    assert.deepEqual(
      [t5Before.price_cents, t5Before.credits, t5Before.effective_from],
      [48_000, 10, D],
    );

    // T2: the selling terms cancel it; the selling row is re-opened.
    mark = await auditMark();
    const t2 = await patch(staffApp(FIXTURE_OWNER_ROLE_PRINCIPAL), KEY, {
      price_cents: 45_600,
      credits: 8,
      expected_version: await versionOf(KEY),
    });
    assert.equal(t2.statusCode, 200, t2.body);
    assert.equal('upcoming' in (t2.json() as StaffCreditPackageWire), false);
    const afterT2 = await rowsOf(KEY);
    assert.deepEqual(
      afterT2.map((r) => [r.id, r.effectiveTo]),
      [[seed.id, null]],
    );
    const t2Audit = (await auditSince(mark, [s2.id])).filter((r) => r.op === 'DELETE');
    assert.equal(t2Audit.length, 1);
    assert.equal(t2Audit[0]?.actor, SHANTHI);
    const t2Before = t2Audit[0]?.before as { price_cents: number; credits: number; effective_from: string };
    assert.deepEqual(
      [t2Before.price_cents, t2Before.credits, t2Before.effective_from],
      [47_000, 10, D],
    );
  },
);

// ── B9, B10 ─────────────────────────────────────────────────────────────────────────

async function sqlstateOf(statement: ReturnType<typeof sql>): Promise<string | null> {
  try {
    await db.execute(statement);
    return null;
  } catch (error) {
    const e = error as { code?: string; cause?: { code?: string } };
    return e.code ?? e.cause?.code ?? 'no-code';
  }
}

test(
  'B9: a row`s price, credits, first day and key are written once (23514); its name, Popular, months and end move',
  SKIP_WHEN_NO_DB,
  async () => {
    const { rows } = await db.execute(sql`
      INSERT INTO credit_packages (key, location, mode, credits, price_cents, label, effective_from)
      VALUES ('b9-pack-fayetteville', 'fayetteville', 'school', 4, 20000, 'B9 pack', '2026-05-01')
      RETURNING id`);
    const id = (rows[0] as { id: string }).id;
    for (const [column, set] of [
      ['price_cents', sql`price_cents = 1`],
      ['credits', sql`credits = 5`],
      ['effective_from', sql`effective_from = '2026-05-02'`],
      ['key', sql`key = 'b9-other-fayetteville'`],
      ['location', sql`location = 'bentonville'`],
      ['mode', sql`mode = 'daycare'`],
      ['tier', sql`tier = 'alumni'`],
      ['single_day', sql`single_day = true`],
    ] as const) {
      assert.equal(
        await sqlstateOf(sql`UPDATE credit_packages SET ${set} WHERE id = ${id}`),
        '23514',
        `${column} is written once`,
      );
    }
    for (const [column, set] of [
      ['label', sql`label = 'B9 renamed'`],
      ['is_popular', sql`is_popular = true`],
      ['expiry_months', sql`expiry_months = 2`],
      ['effective_to', sql`effective_to = '2026-06-01'`],
    ] as const) {
      assert.equal(
        await sqlstateOf(sql`UPDATE credit_packages SET ${set} WHERE id = ${id}`),
        null,
        `${column} may change`,
      );
    }
    const [row] = await db.select().from(creditPackages).where(eq(creditPackages.id, id));
    assert.deepEqual(
      [row?.priceCents, row?.credits, row?.effectiveFrom, row?.key, row?.label],
      [20_000, 4, '2026-05-01', 'b9-pack-fayetteville', 'B9 renamed'],
    );
  },
);

test('B10: a second open row of one key is refused by the index (23505)', SKIP_WHEN_NO_DB, async () => {
  let constraint: string | undefined;
  try {
    await db.execute(sql`
      INSERT INTO credit_packages (key, location, mode, credits, price_cents, label, effective_from)
      VALUES (${KEY}, 'fayetteville', 'school', 8, 45600, 'Fayetteville 2x Weekly', '2026-05-02')`);
  } catch (error) {
    const e = error as { code?: string; constraint?: string };
    assert.equal(e.code, '23505');
    constraint = e.constraint;
  }
  assert.equal(constraint, 'credit_packages_one_open_row_uidx');
  assert.equal((await rowsOf(KEY)).length, 1);
});

// ── B11 ─────────────────────────────────────────────────────────────────────────────

test(
  'B11: the midnight straddle: a charge already on the scheduled row makes the PATCH that would replace it 409 package_changed, with that row selling, and nothing changes',
  SKIP_WHEN_NO_DB,
  async () => {
    await schedule(KEY, { price_cents: 48_000 });
    const [, s] = await rowsOf(KEY);
    assert.ok(s);
    // A purchase of S on its first day, as the straddle has it: its charge row points at S.
    await db.insert(charges).values({
      ownerId: FIXTURE_IDS.ownerId,
      amountCents: 48_000,
      purpose: 'package',
      packageId: s.id,
      creditsCount: 8,
    });
    const version = await versionOf(KEY);
    const before = await rowsOf(KEY);

    // The edit's transaction reads its day on the 19th; by the time it answers, the clock
    // reads Thu 18 Jun, when S sells.
    let reads = 0;
    const straddle = (): Date =>
      reads++ === 0 ? FIXTURE_NOW() : new Date(`${D}T05:00:01.000Z`);
    const res = await patch(staffApp(FIXTURE_MANAGER_PRINCIPAL, straddle), KEY, {
      price_cents: 47_000,
      expected_version: version,
    });
    refused(res, 409, 'package_changed');
    const details = (res.json() as ApiErrorEnvelope).error.details as PackageChangedDetails;
    assert.equal(details.kind, 'package_changed');
    assert.equal(details.package.key, KEY);
    assert.equal(details.package.price_cents, 48_000, 'S, selling');
    assert.equal('upcoming' in details.package, false);
    assert.deepEqual(await rowsOf(KEY), before, 'nothing changed');
  },
);

/**
 * A raw connection holding the fixture card's row `FOR UPDATE`: a purchase's tx1 reads its pack,
 * then waits at the charge INSERT's foreign key to that card, still inside tx1.
 */
async function holdCard(): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  await client.query('BEGIN');
  await client.query('SELECT id FROM payment_methods WHERE id = $1 FOR UPDATE', [
    FIXTURE_IDS.paymentMethod1Id,
  ]);
  return client;
}

async function releaseCard(client: pg.Client): Promise<void> {
  await client.query('ROLLBACK').catch(() => undefined);
  await client.end();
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

const intentsOf = (stripe: ReturnType<typeof makeStripeStub>): number =>
  stripe.calls.filter((c) => c.method === 'createUnconfirmedPaymentIntent').length;

test(
  'B11b (§16 OF2, §17 OF7; the Opus seat`s P07e): the straddle with the DELETE second: a purchase at 00:00:05 CDT Thu 18 Jun has read the $480.00 row that began selling at 00:00; a Cancel price change whose transaction reads Wed 17 Jun waits for it at most 100 ms, then answers 409 package_changed while she is still held; she pays $480.00 on that row, and nothing pages a human',
  SKIP_WHEN_NO_DB,
  async () => {
    await schedule(KEY, { price_cents: 48_000 });
    const [, s] = await rowsOf(KEY);
    assert.ok(s);
    // Shanthi's sheet, read at 23:59:59 CDT Wed 17 Jun: $456.00 selling, $480.00 from the 18th.
    const lastSecond = instant(`${D}T04:59:59.000Z`);
    const version = (await staffPack(KEY, 'fayetteville', lastSecond)).version;
    const before = await rowsOf(KEY);
    const capture = makeLogCapture();
    const { app, stripe } = ownerApp(instant(`${D}T05:00:05.000Z`), capture);

    const hold = await holdCard();
    let bought: Promise<Response> | undefined;
    let cancel: Promise<Response> | undefined;
    let cancelAnswered = false;
    try {
      bought = buy(app, KEY, { total: 48_000, credits: 8, months: 1 });
      await waitForBlockedBackends(1);
      cancel = patch(staffApp(FIXTURE_MANAGER_PRINCIPAL, lastSecond), KEY, {
        price_cents: 45_600,
        credits: 8,
        expected_version: version,
      });
      cancelAnswered = await settlesWithin(cancel, 1_000);
    } finally {
      await releaseCard(hold);
    }
    const [purchase, cancelled] = await Promise.all([bought, cancel]);

    assert.equal(purchase.statusCode, 201, `her purchase: ${purchase.body}`);
    refused(cancelled, 409, 'package_changed');
    const errorLines = capture.lines.filter((l) => (l.level as number) >= 50).map((l) => l.msg);
    assert.deepEqual(errorLines, [], 'no error-level line: nothing pages a human');
    assert.equal(
      cancelAnswered,
      true,
      'the DELETE waited at most 100 ms on the purchase that read the row, and answered while she was held (§17 OF7)',
    );
    const [charge] = await db
      .select({ amountCents: charges.amountCents, packageId: charges.packageId })
      .from(charges)
      .where(eq(charges.id, (purchase.json() as { charge_id: string }).charge_id));
    assert.deepEqual(charge, { amountCents: 48_000, packageId: s.id }, '$480.00, on the row selling on the 18th');
    assert.equal(intentsOf(stripe), 1);
    assert.deepEqual(await rowsOf(KEY), before, 'the cancel changed nothing');
  },
);

test(
  'B11c (§16 OF2; the Opus seat`s P06, P07a, P07b): the purchase`s KEY SHARE holds up no other write: while a purchase that read Fayetteville 2x Weekly at $456.00 is held in tx1, a Lasts edit, a price scheduled and Stop selling each answer at once; released, she pays the $456.00, 8 credits and 1 month she read, on that row',
  SKIP_WHEN_NO_DB,
  async () => {
    const [l] = await rowsOf(KEY);
    assert.ok(l);
    const { app, stripe } = ownerApp();
    const writes: Array<{ what: string; send: () => Promise<Response> }> = [
      { what: 'Lasts 1 → 2', send: () => patch(staffApp(), KEY, { expiry_months: 2 }) },
      {
        what: '$480.00 from 18 Jun',
        send: async () =>
          patch(staffApp(), KEY, { price_cents: 48_000, expected_version: await versionOf(KEY) }),
      },
      { what: 'Stop selling', send: () => retire(staffApp(), KEY) },
    ];

    const hold = await holdCard();
    let bought: Promise<Response> | undefined;
    try {
      bought = buy(app, KEY, { total: 45_600, credits: 8, months: 1 });
      await waitForBlockedBackends(1);
      for (const { what, send } of writes) {
        const sent = send();
        assert.equal(await settlesWithin(sent, 5_000), true, `${what} never waits on a purchase`);
        const res = await sent;
        assert.equal(res.statusCode, 200, `${what}: ${res.body}`);
      }
    } finally {
      await releaseCard(hold);
    }
    const purchase = await bought;
    assert.equal(purchase.statusCode, 201, purchase.body);
    const [charge] = await db
      .select({
        amountCents: charges.amountCents,
        creditsCount: charges.creditsCount,
        expiryMonths: charges.expiryMonths,
        packageId: charges.packageId,
      })
      .from(charges)
      .where(eq(charges.id, (purchase.json() as { charge_id: string }).charge_id));
    assert.deepEqual(charge, { amountCents: 45_600, creditsCount: 8, expiryMonths: 1, packageId: l.id });
    assert.equal(intentsOf(stripe), 1);
    refused(await buy(ownerApp().app, KEY, { total: 45_600, credits: 8, months: 2 }), 404, 'not_found');
  },
);

async function ownerChargeCount(): Promise<number> {
  const rows = await db.select({ id: charges.id }).from(charges).where(eq(charges.ownerId, FIXTURE_IDS.ownerId));
  return rows.length;
}

test(
  'B11d (§16 OF2b, EP-137): the straddle with the cancel mid-commit: its DELETE of the $480.00 row is not committed when a purchase at 00:00:05 CDT Thu 18 Jun reads by key; the read waits, finds that row gone, reads once more and finds $456.00 re-opened: shown $480.00 she is told 422 package_terms_changed with $456.00 and pays nothing; shown $456.00 she pays it on that row; never a 404 for a pack on sale',
  SKIP_WHEN_NO_DB,
  async () => {
    const atMidnight = instant(`${D}T05:00:05.000Z`);
    for (const shown of [48_000, 45_600]) {
      await schedule(KEY, { price_cents: 48_000 });
      const [l, s] = await rowsOf(KEY);
      assert.ok(l && s);
      assert.equal(s.effectiveFrom, D);
      const chargesBefore = await ownerChargeCount();
      const capture = makeLogCapture();
      const { app, stripe } = ownerApp(atMidnight, capture);
      // Shanthi's Cancel price change, written by hand so it can be held before its COMMIT: the
      // rows the planner's T2 writes (the scheduled row deleted, the selling row re-opened).
      const cancel = new pg.Client({ connectionString: process.env.DATABASE_URL });
      await cancel.connect();
      let bought: Promise<Response> | undefined;
      try {
        await cancel.query('BEGIN');
        await cancel.query('DELETE FROM credit_packages WHERE id = $1', [s.id]);
        await cancel.query('UPDATE credit_packages SET effective_to = NULL WHERE id = $1', [l.id]);
        bought = buy(app, KEY, { total: shown, credits: 8, months: 1 });
        await waitForBlockedBackends(1);
        await cancel.query('COMMIT');
      } finally {
        await cancel.end();
      }
      const res = await bought;
      const errorLines = capture.lines.filter((x) => (x.level as number) >= 50).map((x) => x.msg);
      assert.deepEqual(errorLines, [], `shown ${shown}: nothing pages a human`);

      if (shown === 48_000) {
        refused(res, 422, 'package_terms_changed');
        const details = (res.json() as ApiErrorEnvelope).error.details as PackageTermsChangedDetails;
        assert.equal(details.kind, 'package_terms_changed');
        assert.deepEqual(
          [details.package.key, details.package.price_cents, details.package.credits, details.package.expiry_months],
          [KEY, 45_600, 8, 1],
          'the terms on sale now',
        );
        assert.equal('upcoming' in details.package, false, 'the cancelled change is gone');
        assert.equal(await ownerChargeCount(), chargesBefore, 'nothing charged');
        assert.equal(stripe.calls.length, 0, 'no Stripe call');
      } else {
        assert.equal(res.statusCode, 201, res.body);
        const [charge] = await db
          .select({ amountCents: charges.amountCents, packageId: charges.packageId })
          .from(charges)
          .where(eq(charges.id, (res.json() as { charge_id: string }).charge_id));
        assert.deepEqual(charge, { amountCents: 45_600, packageId: l.id }, '$456.00 on the re-opened row');
        assert.equal(intentsOf(stripe), 1);
      }
    }
  },
);

// ── B12 ─────────────────────────────────────────────────────────────────────────────

test(
  'B12: a stale version is 409 package_changed with the pack as it is, and writes nothing; a current one is 200; an expiry-only body needs none, a name body does',
  SKIP_WHEN_NO_DB,
  async () => {
    const v1 = await versionOf(KEY);
    const current = await patch(staffApp(), KEY, { label: 'Fayetteville Two', expected_version: v1 });
    assert.equal(current.statusCode, 200, current.body);

    const before = await rowsOf(KEY);
    const stale = await patch(staffApp(FIXTURE_OWNER_ROLE_PRINCIPAL), KEY, {
      is_popular: true,
      expected_version: v1,
    });
    refused(stale, 409, 'package_changed');
    const details = (stale.json() as ApiErrorEnvelope).error.details as PackageChangedDetails;
    assert.deepEqual(details, { kind: 'package_changed', package: await staffPack(KEY) });
    assert.deepEqual(await rowsOf(KEY), before, 'nothing written');

    const expiryOnly = await patch(staffApp(), KEY, { expiry_months: 2 });
    assert.equal(expiryOnly.statusCode, 200, expiryOnly.body);

    refused(await patch(staffApp(), KEY, { label: 'No Version' }), 400, 'bad_request');
    refused(await patch(staffApp(), KEY, { price_cents: 50_000 }), 400, 'bad_request');
  },
);

test(
  'B12: a version read on Wed 17 Jun and sent on Thu 18 Jun, after the scheduled change started selling, is stale',
  SKIP_WHEN_NO_DB,
  async () => {
    await schedule(KEY, { price_cents: 48_000 });
    const onThe17th = (await staffRead('fayetteville', noonOf('2026-06-17'))).find((p) => p.key === KEY);
    assert.ok(onThe17th);
    assert.equal(onThe17th.price_cents, 45_600);
    const res = await patch(staffApp(FIXTURE_MANAGER_PRINCIPAL, noonOf(D)), KEY, {
      label: 'Fayetteville Two',
      expected_version: onThe17th.version,
    });
    refused(res, 409, 'package_changed');
    const details = (res.json() as ApiErrorEnvelope).error.details as PackageChangedDetails;
    assert.equal(details.package.price_cents, 48_000);
  },
);

// ── B13 ─────────────────────────────────────────────────────────────────────────────

test(
  'B13: Stop selling with a change scheduled: 200 naming the change it cancelled; gone from the shop, today and on that day; a purchase is 404; a lot bought before keeps its date; both writes audited with the staffer',
  SKIP_WHEN_NO_DB,
  async () => {
    const key = 'school-5x-weekly-bentonville';
    const { app: owner } = ownerApp();
    const bought = await buy(owner, key, { total: 102_000, credits: 20, months: 1 });
    assert.equal(bought.statusCode, 201, bought.body);
    const chargeId = (bought.json() as { charge_id: string }).charge_id;
    const lotBefore = await db.select().from(creditLedger).where(eq(creditLedger.chargeId, chargeId));
    assert.equal(lotBefore.length, 1);

    await schedule(key, { price_cents: 108_000 }, 'bentonville');
    const [l, s] = await rowsOf(key);
    assert.ok(l && s);

    const mark = await auditMark();
    const stopKey = idem();
    const res = await retire(staffApp(FIXTURE_OWNER_ROLE_PRINCIPAL), key, stopKey);
    assert.equal(res.statusCode, 200, res.body);
    const answer = res.json() as RetiredStaffCreditPackageWire;
    assert.deepEqual(answer, {
      key,
      location: 'bentonville',
      stopped_on: TODAY,
      cancelled_upcoming: { price_cents: 108_000, credits: 20, starts_on: D },
    });

    assert.equal((await shopRead('bentonville')).some((p) => p.key === key), false, 'gone today');
    assert.equal(
      (await shopRead('bentonville', noonOf(D))).some((p) => p.key === key),
      false,
      'and on the day the change would have started',
    );
    refused(await buy(owner, key, { total: 102_000, credits: 20, months: 1 }), 404, 'not_found');
    assert.deepEqual(
      await db.select().from(creditLedger).where(eq(creditLedger.chargeId, chargeId)),
      lotBefore,
      'the lot bought before keeps its date, its row and its balance',
    );

    const rows = await rowsOf(key);
    assert.deepEqual(
      rows.map((r) => [r.id, r.effectiveTo]),
      [[l.id, TODAY]],
      'S deleted, L closed at today',
    );
    const audit = await auditSince(mark, [l.id, s.id]);
    assert.deepEqual(
      audit.map((r) => [r.rowPk, r.op, r.actor]),
      [
        [s.id, 'DELETE', SHANTHI],
        [l.id, 'UPDATE', SHANTHI],
      ],
    );
    const sBefore = audit[0]?.before as { price_cents: number; credits: number; effective_from: string };
    assert.deepEqual([sBefore.price_cents, sBefore.credits, sBefore.effective_from], [108_000, 20, D]);
    assert.equal((audit[1]?.before as { effective_to: string }).effective_to, D);

    refused(await retire(staffApp(), 'single-day-school-bentonville'), 422, 'invalid_payload');
    refused(await retire(staffApp(), key), 404, 'not_found');
    const replay = await retire(staffApp(FIXTURE_OWNER_ROLE_PRINCIPAL), key, stopKey);
    assert.equal(replay.statusCode, 200, replay.body);
    assert.deepEqual(replay.json(), answer, 'the same key answers the stored 200');

    const plain = await retire(staffApp(), 'school-3x-weekly-bentonville');
    assert.equal(plain.statusCode, 200, plain.body);
    assert.deepEqual(plain.json(), {
      key: 'school-3x-weekly-bentonville',
      location: 'bentonville',
      stopped_on: TODAY,
    });
  },
);

// ── B14 ─────────────────────────────────────────────────────────────────────────────

type Role = 'owner' | 'manager' | 'trainer' | 'family';
const PRINCIPALS: Record<Role, Principal> = {
  owner: FIXTURE_OWNER_ROLE_PRINCIPAL,
  manager: FIXTURE_MANAGER_PRINCIPAL,
  trainer: FIXTURE_STAFF_PRINCIPAL,
  family: FIXTURE_OWNER_PRINCIPAL,
};
const LISTS: ('owner' | 'manager' | 'trainer')[][] = [
  ['owner', 'manager'],
  ['owner', 'manager', 'trainer'],
  ['owner'],
];

/** The answer a role must get, and that nothing is written when it is a refusal. */
async function expectAnswer(
  what: string,
  send: () => Promise<Response>,
  want: { status: number; code?: string },
): Promise<Response> {
  const before = await catalogCount();
  const stamp = JSON.stringify(await rowsOf(KEY));
  const res = await send();
  assert.equal(res.statusCode, want.status, `${what}: ${res.body}`);
  if (want.code !== undefined) {
    assert.equal(codeOf(res), want.code, `${what}: ${res.body}`);
    assert.equal(await catalogCount(), before, `${what}: nothing written`);
    assert.equal(JSON.stringify(await rowsOf(KEY)), stamp, `${what}: nothing written`);
  }
  return res;
}

test(
  'B14: each role under each hand-edit list: create and stop are owner and manager; a name, Popular or price PATCH is owner and manager after the editor guard; Lasts follows the list; a mixed body needs both; GET /me says the same',
  SKIP_WHEN_NO_DB,
  async () => {
    let n = 0;
    try {
      for (const [li, list] of LISTS.entries()) {
        await db.update(staffSettings).set({ creditHandEditRoles: list });
        for (const role of ['owner', 'manager', 'trainer', 'family'] as const) {
          const who = `list ${li} ${role}`;
          const app = staffApp(PRINCIPALS[role]);
          const ownerOrManager = role === 'owner' || role === 'manager';
          const onList = role === 'owner' || (role !== 'family' && list.includes(role));
          const forbiddenOrList = (): { status: number; code: string } =>
            role === 'family'
              ? { status: 403, code: 'forbidden' }
              : !onList && !ownerOrManager
                ? { status: 403, code: 'credit_edit_role_required' }
                : { status: 403, code: 'forbidden' };

          // Create and stop: `requireStaffRole('owner', 'manager')`, before the body.
          n += 1;
          const made = await expectAnswer(
            `${who} create`,
            () => create(app, { ...FOUR_X, label: `B14 pack ${n}` }),
            ownerOrManager ? { status: 201 } : { status: 403, code: 'forbidden' },
          );
          const stopKey = ownerOrManager ? (made.json() as StaffCreditPackageWire).key : KEY;
          await expectAnswer(
            `${who} stop`,
            () => retire(app, stopKey),
            ownerOrManager ? { status: 200 } : { status: 403, code: 'forbidden' },
          );

          // A price, a name and a Popular PATCH: the editor guard, then owner or manager (§16 OF5 (b):
          // a trainer on the list who sends `{is_popular}` alone is refused, as for a name).
          for (const body of [
            { price_cents: 48_000 },
            { label: `Fayetteville 2x B14 ${n}` },
            { is_popular: !(await staffPack(KEY)).is_popular },
          ]) {
            await expectAnswer(
              `${who} PATCH ${Object.keys(body)[0]}`,
              async () => patch(app, KEY, { ...body, expected_version: await versionOf(KEY) }),
              ownerOrManager ? { status: 200 } : forbiddenOrList(),
            );
          }

          // An expiry-only PATCH: the list, as before item 81.
          await expectAnswer(
            `${who} PATCH expiry_months`,
            () => patch(app, KEY, { expiry_months: 2 }),
            role === 'family'
              ? { status: 403, code: 'forbidden' }
              : onList
                ? { status: 200 }
                : { status: 403, code: 'credit_edit_role_required' },
          );

          // Both: the list for the months, owner or manager for the name.
          await expectAnswer(
            `${who} PATCH expiry_months + label`,
            async () =>
              patch(app, KEY, {
                expiry_months: 3,
                label: `Fayetteville 2x B14 mixed ${n}`,
                expected_version: await versionOf(KEY),
              }),
            role === 'family'
              ? { status: 403, code: 'forbidden' }
              : !onList
                ? { status: 403, code: 'credit_edit_role_required' }
                : ownerOrManager
                  ? { status: 200 }
                  : { status: 403, code: 'forbidden' },
          );

          if (role !== 'family') {
            const { app: meApp, authenticate } = makeContractApp(PRINCIPALS[role]);
            registerMeRoute(meApp, { authenticate });
            const me = await meApp.inject({ method: 'GET', url: '/me' });
            assert.equal(me.statusCode, 200, me.body);
            const { capabilities } = me.json() as StaffMeWire;
            assert.equal(capabilities.edit_money_policy, ownerOrManager, `${who} edit_money_policy`);
            assert.equal(capabilities.edit_credits, onList, `${who} edit_credits`);
          }
        }
      }
    } finally {
      await db.update(staffSettings).set({ creditHandEditRoles: ['owner', 'manager'] });
    }

    const trainerRead = await staffApp(FIXTURE_STAFF_PRINCIPAL).inject({
      method: 'GET',
      url: '/staff/credit-packages?location=fayetteville',
    });
    assert.equal(trainerRead.statusCode, 200, trainerRead.body);
    refused(
      await staffApp(FIXTURE_OWNER_PRINCIPAL).inject({
        method: 'GET',
        url: '/staff/credit-packages?location=fayetteville',
      }),
      403,
      'forbidden',
    );
  },
);

// ── B15 ─────────────────────────────────────────────────────────────────────────────

test(
  'B15: a name is one per campus among what sells or is scheduled, case and spaces ignored; the other campus may use it; a stopped pack`s name is free again, under key -2; renaming to its own name opens nothing',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp();
    refused(await create(app, { ...FOUR_X, label: 'fayetteville 3x WEEKLY' }), 409, 'package_label_taken');
    // test-school-5's scheduled row has its own name (the fixture's, _fixture.ts).
    refused(
      await create(app, { ...FOUR_X, label: '5 school credits (2027 PRICE)' }),
      409,
      'package_label_taken',
    );

    const otherCampus = await create(app, {
      ...FOUR_X,
      location: 'bentonville',
      label: 'Fayetteville 3x Weekly',
    });
    assert.equal(otherCampus.statusCode, 201, otherCampus.body);

    const first = await create(app, FOUR_X);
    assert.equal(first.statusCode, 201, first.body);
    assert.equal((await retire(app, FOUR_X_KEY)).statusCode, 200);
    const again = await create(app, FOUR_X);
    assert.equal(again.statusCode, 201, again.body);
    assert.equal((again.json() as StaffCreditPackageWire).key, `${FOUR_X_KEY}-2`);

    const own = await patch(app, KEY, {
      label: 'Fayetteville 2x Weekly',
      expected_version: await versionOf(KEY),
    });
    assert.equal(own.statusCode, 200, own.body);
    assert.equal((await rowsOf(KEY)).length, 1, 'no new row');
    refused(
      await patch(app, KEY, { label: 'FAYETTEVILLE 3X WEEKLY', expected_version: await versionOf(KEY) }),
      409,
      'package_label_taken',
    );
  },
);

// ── B16 ─────────────────────────────────────────────────────────────────────────────

test(
  'B16: each write wipes the campus`s cached shop: a create, a rename, a price and a stop show on the next read at the same clock',
  SKIP_WHEN_NO_DB,
  async () => {
    const shop = shopApp();
    const read = async (key: string) => (await shopRead('fayetteville', FIXTURE_NOW, shop)).find((p) => p.key === key);

    assert.equal(await read(FOUR_X_KEY), undefined, 'cached without it');
    assert.equal((await create(staffApp(), FOUR_X)).statusCode, 201);
    assert.equal((await read(FOUR_X_KEY))?.price_cents, 86_400, 'the create');

    assert.equal((await read(KEY))?.label, 'Fayetteville 2x Weekly');
    assert.equal(
      (await patch(staffApp(), KEY, { label: 'Fay Two', expected_version: await versionOf(KEY) })).statusCode,
      200,
    );
    assert.equal((await read(KEY))?.label, 'Fay Two', 'the rename');
    await schedule(KEY, { price_cents: 48_000 });
    assert.deepEqual((await read(KEY))?.upcoming, { price_cents: 48_000, credits: 8, starts_on: D });

    assert.equal((await retire(staffApp(), FOUR_X_KEY)).statusCode, 200);
    assert.equal(await read(FOUR_X_KEY), undefined, 'the stop');
  },
);

// ── B17 ─────────────────────────────────────────────────────────────────────────────

test(
  'B17: the staff read is the database`s, never the shop`s cache',
  SKIP_WHEN_NO_DB,
  async () => {
    await db.execute(sql`
      INSERT INTO credit_packages (key, location, mode, credits, price_cents, label, effective_from)
      VALUES ('b17-pack-fayetteville', 'fayetteville', 'school', 4, 20000, 'B17 pack', '2026-05-01')`);
    const shop = shopApp();
    const cached = async () =>
      (await shopRead('fayetteville', FIXTURE_NOW, shop)).find((p) => p.key === 'b17-pack-fayetteville');
    assert.equal((await cached())?.label, 'B17 pack');
    await db.execute(sql`UPDATE credit_packages SET label = 'B17 renamed' WHERE key = 'b17-pack-fayetteville'`);
    assert.equal((await staffPack('b17-pack-fayetteville')).label, 'B17 renamed');
    assert.equal((await cached())?.label, 'B17 pack', 'the shop still serves its cache');
  },
);

// ── B20 ─────────────────────────────────────────────────────────────────────────────

test(
  'B20: the server names the key from the name and the campus; made again after a stop, -2; a 60-character name gives a key of at most 64',
  SKIP_WHEN_NO_DB,
  async () => {
    const app = staffApp();
    const made = await create(app, FOUR_X);
    assert.equal((made.json() as StaffCreditPackageWire).key, FOUR_X_KEY);
    assert.equal((await retire(app, FOUR_X_KEY)).statusCode, 200);
    const again = await create(app, FOUR_X);
    assert.equal((again.json() as StaffCreditPackageWire).key, `${FOUR_X_KEY}-2`);

    const long = await create(app, { ...FOUR_X, label: `${'Fayetteville Long Name '.repeat(3)}`.slice(0, 60) });
    assert.equal(long.statusCode, 201, long.body);
    const key = (long.json() as StaffCreditPackageWire).key;
    assert.ok(key.length <= 64, `${key} (${key.length})`);
    assert.match(key, /^[a-z0-9-]+$/);
    assert.equal(key, 'fayetteville-long-name-fayetteville-long-fayetteville');
    // The key is a path param the routes accept: the pack can be read, edited and bought.
    assert.equal((await staffPack(key)).label.length, 60);

    const punctuation = await create(app, { ...FOUR_X, label: '¡¡¡' });
    assert.equal((punctuation.json() as StaffCreditPackageWire).key, 'pack-fayetteville');
  },
);

// ── B21 ─────────────────────────────────────────────────────────────────────────────

test(
  'B21: Lasts is at once with a change scheduled: the selling row and the scheduled one both take it, and a purchase on the start day stamps it',
  SKIP_WHEN_NO_DB,
  async () => {
    await schedule(KEY, { price_cents: 48_000 });
    const [, s] = await rowsOf(KEY);
    assert.ok(s);
    const res = await patch(staffApp(), KEY, { expiry_months: 2 });
    assert.equal(res.statusCode, 200, res.body);
    const rows = await rowsOf(KEY);
    assert.deepEqual(
      rows.map((r) => [r.effectiveFrom, r.effectiveTo, r.expiryMonths, r.priceCents]),
      [
        ['2026-01-01', TODAY, 1, 45_600],
        [TODAY, D, 2, 45_600],
        [D, null, 2, 48_000],
      ],
    );
    assert.equal(rows[2]?.id, s.id, 'in place');

    const startDay = noonOf(D);
    const { app } = ownerApp(startDay);
    const bought = await buy(app, KEY, { total: 48_000, credits: 8, months: 2 });
    assert.equal(bought.statusCode, 201, bought.body);
    const [lot] = await db
      .select({ expiresAt: creditLedger.expiresAt })
      .from(creditLedger)
      .where(eq(creditLedger.chargeId, (bought.json() as { charge_id: string }).charge_id));
    assert.equal(new Date(lot?.expiresAt ?? '').toISOString(), '2026-08-18T17:00:00.000Z');
  },
);
