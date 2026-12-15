import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, test } from 'node:test';
import { asc, eq, isNotNull, sql } from 'drizzle-orm';
import { db } from '../_poolBoundDb.js';
import type { Principal } from '../../src/auth/principal.js';
import type {
  ApiErrorEnvelope,
  CreditPackageWire,
  PackageChangedDetails,
  PackageStartNotAllowedDetails,
  StaffCreditPackageWire,
} from '../../src/contracts/wire.js';
import {
  charges,
  creditLedger,
  creditPackages,
  orders,
  staffSettings,
} from '../../src/db/schema/schema.js';
import { invalidatePattern } from '../../src/lib/cache.js';
import { registerCreditPackagesRoute } from '../../src/routes/creditPackages.js';
import { registerStaffCreditPackagesRoute } from '../../src/routes/staffCreditPackages.js';
import { FIXTURE_IDS, FIXTURE_NOW, resetCatalogSeed } from './_fixture.js';
import {
  FIXTURE_MANAGER_PRINCIPAL,
  FIXTURE_OWNER_PRINCIPAL,
  FIXTURE_STAFF_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  makeContractApp,
  registerFixtureHooks,
} from './_harness.js';
import { clearOrderRows } from './_orderFixture.js';
import { makeStripeStub } from './_stripeStub.js';

/**
 * Her #114 (designs/o-price-start-date.md §1.1–§1.3, §3.1 R1–R9, R11, R12; Revision 5, 5a, 5d; wire
 * 9.3.0-pre.13): staff pick the day a price or credit change starts, at least 30 days out
 * (Shanthi: "Price changes announced 30 days ahead"), with no latest day (her Q2). The fixture
 * day is Tue 19 May 2026 (FIXTURE_NOW, 12:00 CDT), so the first day new terms may start is
 * Thu 18 Jun 2026 (D). Every purchase sends the three `expected_*` the app sends, and each
 * charge is read off its row. R10 is not built (her Q1 default) and its id is not reused.
 */

registerFixtureHooks();

afterEach(async () => {
  // As offerings-crud.test.ts: what a purchase wrote, then the rows it points at.
  await db.delete(creditLedger).where(isNotNull(creditLedger.chargeId));
  await clearOrderRows();
  await db.delete(orders).where(eq(orders.ownerId, FIXTURE_IDS.ownerId));
  await resetCatalogSeed();
  for (const location of ['fayetteville', 'bentonville']) {
    await invalidatePattern(`creditpackages:${location}:*`);
  }
});

const D = '2026-06-18';
const KEY = 'school-2x-weekly-fayetteville';
const SINGLE_DAY_KEY = 'single-day-school-fayetteville';

type Location = 'fayetteville' | 'bentonville';
type App = ReturnType<typeof makeContractApp>['app'];
type Response = Awaited<ReturnType<App['inject']>>;

const instant = (iso: string): (() => Date) => {
  const at = new Date(iso);
  return () => at;
};
/** 12:00 CDT on a summer day. */
const noonOf = (day: string): (() => Date) => instant(`${day}T17:00:00.000Z`);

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

function ownerApp(now = FIXTURE_NOW): App {
  const { app, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
  const stripe = makeStripeStub();
  stripe.setIntentsCreatedAt(now());
  registerCreditPackagesRoute(app, { authenticate, stripe, now });
  return app;
}

const idem = (): string => `psd-${randomUUID()}`;

function patch(
  app: App,
  key: string,
  body: Record<string, unknown>,
  idemKey: string = idem(),
): Promise<Response> {
  return app.inject({
    method: 'PATCH',
    url: `/staff/credit-packages/${key}`,
    headers: { 'idempotency-key': idemKey },
    payload: body,
  });
}

async function staffRead(
  location: Location = 'fayetteville',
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
  location: Location = 'fayetteville',
  now = FIXTURE_NOW,
): Promise<StaffCreditPackageWire> {
  const pack = (await staffRead(location, now)).find((p) => p.key === key);
  assert.ok(pack, `${key} is not on sale at ${location}`);
  return pack;
}

async function shopPack(
  key: string,
  location: Location = 'fayetteville',
  now = FIXTURE_NOW,
): Promise<CreditPackageWire> {
  const res = await shopApp(now).inject({
    method: 'GET',
    url: `/credit-packages?location=${location}`,
  });
  assert.equal(res.statusCode, 200, res.body);
  const pack = (res.json() as CreditPackageWire[]).find((p) => p.key === key);
  assert.ok(pack, `${key} is not in the shop at ${location}`);
  return pack;
}

/** A manager's PATCH at `now`, with the version read at the same clock. */
async function edit(
  key: string,
  body: Record<string, unknown>,
  opts: { location?: Location; now?: () => Date } = {},
): Promise<Response> {
  const now = opts.now ?? FIXTURE_NOW;
  const version = (await staffPack(key, opts.location ?? 'fayetteville', now)).version;
  return patch(staffApp(FIXTURE_MANAGER_PRINCIPAL, now), key, {
    ...body,
    expected_version: version,
  });
}

function ok(res: Response): StaffCreditPackageWire {
  assert.equal(res.statusCode, 200, res.body);
  return res.json() as StaffCreditPackageWire;
}

function codeOf(res: Response): string | undefined {
  return (res.json() as ApiErrorEnvelope).error?.code;
}

function refused(res: Response, status: number, code: string): void {
  assert.equal(res.statusCode, status, res.body);
  assert.equal(codeOf(res), code, res.body);
}

/** The 422 `package_start_not_allowed`, its details exactly `{kind, earliest, package}`. */
function startRefused(res: Response, earliest: string): PackageStartNotAllowedDetails {
  refused(res, 422, 'package_start_not_allowed');
  const details = (res.json() as ApiErrorEnvelope).error.details as PackageStartNotAllowedDetails;
  assert.deepEqual(Object.keys(details).sort(), ['earliest', 'kind', 'package']);
  assert.equal(details.kind, 'package_start_not_allowed');
  assert.equal(details.earliest, earliest, 'this change`s first allowed day');
  return details;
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

/** A purchase she makes at `now`, shown `terms`. */
function buy(
  now: () => Date,
  key: string,
  terms: { total: number; credits: number; months?: number; count?: number },
): Promise<Response> {
  return ownerApp(now).inject({
    method: 'POST',
    url: `/credit-packages/${key}/purchase`,
    headers: { 'idempotency-key': `psd-buy-${randomUUID()}` },
    payload: {
      payment_method_id: FIXTURE_IDS.paymentMethod1Id,
      expected_total_cents: terms.total,
      expected_credits: terms.credits,
      expected_expiry_months: terms.months ?? 1,
      ...(terms.count !== undefined ? { count: terms.count } : {}),
    },
  });
}

/** The amount on the charge a 201 purchase wrote. */
async function charged(res: Response): Promise<number> {
  assert.equal(res.statusCode, 201, res.body);
  const [charge] = await db
    .select({ amountCents: charges.amountCents })
    .from(charges)
    .where(eq(charges.id, (res.json() as { charge_id: string }).charge_id));
  assert.ok(charge);
  return charge.amountCents;
}

/** The amount and the credits on the charge a 201 purchase wrote. */
async function chargedTerms(res: Response): Promise<{ amount: number; credits: number | null }> {
  assert.equal(res.statusCode, 201, res.body);
  const [charge] = await db
    .select({ amount: charges.amountCents, credits: charges.creditsCount })
    .from(charges)
    .where(eq(charges.id, (res.json() as { charge_id: string }).charge_id));
  assert.ok(charge);
  return charge;
}

// ── R1 ───────────────────────────────────────────────────────────────────────────────

test(
  'R1: $480.00 picked for Wed 1 Jul sells from 00:00 CDT that day: at 23:59:59 the 30th she pays $456.00; at 00:00:00 $456.00 shown is 422 package_terms_changed and $480.00 shown is charged',
  SKIP_WHEN_NO_DB,
  async () => {
    const after = ok(await edit(KEY, { price_cents: 48_000, starts_on: '2026-07-01' }));
    assert.deepEqual(after.upcoming, { price_cents: 48_000, credits: 8, starts_on: '2026-07-01' });
    assert.equal(after.price_cents, 45_600);

    assert.equal(
      await charged(
        await buy(instant('2026-07-01T04:59:59.000Z'), KEY, { total: 45_600, credits: 8 }),
      ),
      45_600,
    );
    refused(
      await buy(instant('2026-07-01T05:00:00.000Z'), KEY, { total: 45_600, credits: 8 }),
      422,
      'package_terms_changed',
    );
    assert.equal(
      await charged(
        await buy(instant('2026-07-01T05:00:00.000Z'), KEY, { total: 48_000, credits: 8 }),
      ),
      48_000,
    );
  },
);

// ── R2 ───────────────────────────────────────────────────────────────────────────────

test(
  'R2: day 29 is 422 package_start_not_allowed naming Thu 18 Jun and the pack as it reads now; nothing is written and the version holds; a name sent with it changes nothing and a taken name is still the 422; day 30 is taken on the same Idempotency-Key',
  SKIP_WHEN_NO_DB,
  async () => {
    const before = await rowsOf(KEY);
    const read = await staffPack(KEY);
    const details = startRefused(
      await edit(KEY, { price_cents: 48_000, starts_on: '2026-06-17' }),
      D,
    );
    assert.deepEqual(details.package, await staffPack(KEY), 'the pack, fresh');
    assert.deepEqual(details.package.start_window, { earliest: D });
    assert.deepEqual(await rowsOf(KEY), before, 'nothing written');
    assert.equal((await staffPack(KEY)).version, read.version, 'the version holds');

    // The 422 comes before the name check and every write (§2): a name sent with a day below
    // the floor changes nothing, and a name another pack has is still the 422, not a 409.
    startRefused(
      await edit(KEY, {
        label: 'Fayetteville Twice Weekly',
        price_cents: 48_000,
        starts_on: '2026-06-17',
      }),
      D,
    );
    startRefused(
      await edit(KEY, {
        label: 'Fayetteville 3x Weekly',
        price_cents: 48_000,
        starts_on: '2026-06-17',
      }),
      D,
    );
    assert.deepEqual(await rowsOf(KEY), before, 'nothing written: the name is unchanged');

    // A 422 stores nothing on its Idempotency-Key: the next press may send it again with day 30.
    const pressKey = idem();
    startRefused(
      await patch(
        staffApp(),
        KEY,
        { price_cents: 48_000, starts_on: '2026-06-17', expected_version: read.version },
        pressKey,
      ),
      D,
    );
    const after = ok(
      await patch(
        staffApp(),
        KEY,
        { price_cents: 48_000, starts_on: D, expected_version: read.version },
        pressKey,
      ),
    );
    assert.deepEqual(after.upcoming, { price_cents: 48_000, credits: 8, starts_on: D });
  },
);

// ── R3 ───────────────────────────────────────────────────────────────────────────────

test(
  'R3: a drop waits as a rise does: $430.00 from tomorrow is 422; $430.00 with no day starts Thu 18 Jun, and at 23:59:59 the 17th she still pays $456.00',
  SKIP_WHEN_NO_DB,
  async () => {
    const before = await rowsOf(KEY);
    startRefused(await edit(KEY, { price_cents: 43_000, starts_on: '2026-05-20' }), D);
    assert.deepEqual(await rowsOf(KEY), before, 'nothing written');

    const after = ok(await edit(KEY, { price_cents: 43_000 }));
    assert.deepEqual(after.upcoming, { price_cents: 43_000, credits: 8, starts_on: D });
    assert.equal(
      await charged(
        await buy(instant('2026-06-18T04:59:59.000Z'), KEY, { total: 45_600, credits: 8 }),
      ),
      45_600,
    );
  },
);

// ── R4 ───────────────────────────────────────────────────────────────────────────────

test(
  'R4: a single day takes the same rule on its price: $56.00 from Thu 18 Jun is taken and three days bought today cost $180.00; Cancel price change takes it back; $56.00 from tomorrow is 422',
  SKIP_WHEN_NO_DB,
  async () => {
    const after = ok(await edit(SINGLE_DAY_KEY, { price_cents: 5_600, starts_on: D }));
    assert.deepEqual(after.upcoming, { price_cents: 5_600, credits: 1, starts_on: D });
    assert.deepEqual(after.start_window, { earliest: D, upcoming_earliest: D });

    assert.equal(
      await charged(
        await buy(FIXTURE_NOW, SINGLE_DAY_KEY, { total: 18_000, credits: 3, count: 3 }),
      ),
      18_000,
    );

    const cancelled = ok(await edit(SINGLE_DAY_KEY, { price_cents: 6_000 }));
    assert.equal('upcoming' in cancelled, false, 'Cancel price change: nothing waits');
    assert.deepEqual(cancelled.start_window, { earliest: D });

    const before = await rowsOf(SINGLE_DAY_KEY);
    startRefused(await edit(SINGLE_DAY_KEY, { price_cents: 5_600, starts_on: '2026-05-20' }), D);
    assert.deepEqual(await rowsOf(SINGLE_DAY_KEY), before, 'nothing written');
  },
);

// ── R5 ───────────────────────────────────────────────────────────────────────────────

test(
  'R5: the day is each request`s: ONE app whose clock moves takes Thu 18 Jun on Tue 19 May and, on Wed 20 May, refuses it naming Fri 19 Jun, nothing written; midnight: at 23:58 CDT Tue 19 May (Wed in UTC) the day is Tuesday`s, on the read and a save; read then, saved at 00:00:30 Wed 20 May for Thu 18 Jun: 422 naming Fri 19 Jun, nothing written; Fri 19 Jun is taken',
  SKIP_WHEN_NO_DB,
  async () => {
    // ONE app, as production runs one, whose clock moves (5d item 3): the save's day is read per
    // request, after the lock, never once when the app is built (mutant r5-today-once-per-app,
    // which a new app per clock cannot see). Tue 19 May 12:00 CDT: Thu 18 Jun is day 30, taken;
    // Cancel price change; the same app at Wed 20 May 12:00 CDT: Thu 18 Jun is day 29.
    let clock = new Date('2026-05-19T17:00:00.000Z');
    const oneApp = staffApp(FIXTURE_MANAGER_PRINCIPAL, () => clock);
    const readOne = async (): Promise<StaffCreditPackageWire> => {
      const res = await oneApp.inject({
        method: 'GET',
        url: '/staff/credit-packages?location=fayetteville',
      });
      assert.equal(res.statusCode, 200, res.body);
      const pack = (res.json() as StaffCreditPackageWire[]).find((p) => p.key === KEY);
      assert.ok(pack, `${KEY} is not on sale`);
      return pack;
    };
    const tue = await readOne();
    assert.deepEqual(tue.start_window, { earliest: D });
    const taken = ok(
      await patch(oneApp, KEY, {
        price_cents: 48_000,
        starts_on: D,
        expected_version: tue.version,
      }),
    );
    assert.deepEqual(taken.upcoming, { price_cents: 48_000, credits: 8, starts_on: D });
    const cancelled = ok(
      await patch(oneApp, KEY, { price_cents: 45_600, expected_version: taken.version }),
    );
    assert.equal('upcoming' in cancelled, false, 'Cancel price change: nothing waits');

    clock = new Date('2026-05-20T17:00:00.000Z');
    const wed = await readOne();
    assert.deepEqual(wed.start_window, { earliest: '2026-06-19' }, 'the read, Wednesday`s');
    const oneAppBefore = await rowsOf(KEY);
    const wedDetails = startRefused(
      await patch(oneApp, KEY, {
        price_cents: 48_000,
        starts_on: D,
        expected_version: wed.version,
      }),
      '2026-06-19',
    );
    assert.deepEqual(
      wedDetails.package.start_window,
      { earliest: '2026-06-19' },
      'the window, fresh',
    );
    assert.deepEqual(await rowsOf(KEY), oneAppBefore, 'nothing written');

    const readAt = instant('2026-05-20T04:58:00.000Z');
    const savedAt = instant('2026-05-20T05:00:30.000Z');
    const read = await staffPack(KEY, 'fayetteville', readAt);
    assert.deepEqual(read.start_window, { earliest: D }, 'the sheet, read before midnight');
    // A save at 23:58 CDT dates from Tuesday (Chicago), not Wednesday (UTC): Thu 18 Jun is taken.
    const sameNight = ok(
      await edit(
        'school-3x-weekly-fayetteville',
        { price_cents: 70_000, starts_on: D },
        { now: readAt },
      ),
    );
    assert.deepEqual(sameNight.upcoming, { price_cents: 70_000, credits: 12, starts_on: D });

    const before = await rowsOf(KEY);
    const late = await patch(staffApp(FIXTURE_MANAGER_PRINCIPAL, savedAt), KEY, {
      price_cents: 48_000,
      starts_on: D,
      expected_version: read.version,
    });
    const details = startRefused(late, '2026-06-19');
    assert.deepEqual(details.package.start_window, { earliest: '2026-06-19' }, 'the window, fresh');
    assert.deepEqual(await rowsOf(KEY), before, 'nothing written');

    const after = ok(
      await patch(staffApp(FIXTURE_MANAGER_PRINCIPAL, savedAt), KEY, {
        price_cents: 48_000,
        starts_on: '2026-06-19',
        expected_version: read.version,
      }),
    );
    assert.deepEqual(after.upcoming, { price_cents: 48_000, credits: 8, starts_on: '2026-06-19' });
  },
);

// ── R6a, R6b ─────────────────────────────────────────────────────────────────────────

test(
  'R6a: a waiting $480.00 moved earlier, from Thu 25 Jun: Wed 17 Jun is 422 naming Thu 18 Jun; Thu 18 Jun is taken, on the staff answer and the shop; she pays $456.00 on the 17th and $480.00 on the 18th',
  SKIP_WHEN_NO_DB,
  async () => {
    ok(await edit(KEY, { price_cents: 48_000, starts_on: '2026-06-25' }));
    const before = await rowsOf(KEY);
    startRefused(await edit(KEY, { starts_on: '2026-06-17' }), D);
    assert.deepEqual(await rowsOf(KEY), before, 'nothing written');

    const moved = ok(await edit(KEY, { starts_on: D }));
    const upcoming = { price_cents: 48_000, credits: 8, starts_on: D };
    assert.deepEqual(moved.upcoming, upcoming);
    assert.deepEqual(moved.start_window, { earliest: D, upcoming_earliest: D });
    assert.deepEqual((await shopPack(KEY)).upcoming, upcoming, 'the family`s shop says the same');

    assert.equal(
      await charged(await buy(noonOf('2026-06-17'), KEY, { total: 45_600, credits: 8 })),
      45_600,
    );
    assert.equal(await charged(await buy(noonOf(D), KEY, { total: 48_000, credits: 8 })), 48_000);
  },
);

test(
  'R6b: a waiting $480.00 moved later inside its last 30 days: on Mon 1 Jun, Mon 15 Jun is 422 naming its own day Thu 18 Jun; new terms on Sat 20 Jun are 422 naming Wed 1 Jul; the move to Sat 20 Jun is taken; she pays $456.00 on the 19th and $480.00 on the 20th',
  SKIP_WHEN_NO_DB,
  async () => {
    ok(await edit(KEY, { price_cents: 48_000 }));
    const june1 = noonOf('2026-06-01');
    assert.deepEqual((await staffPack(KEY, 'fayetteville', june1)).start_window, {
      earliest: '2026-07-01',
      upcoming_earliest: D,
    });
    const before = await rowsOf(KEY);
    startRefused(await edit(KEY, { starts_on: '2026-06-15' }, { now: june1 }), D);
    startRefused(
      await edit(KEY, { price_cents: 49_000, starts_on: '2026-06-20' }, { now: june1 }),
      '2026-07-01',
    );
    assert.deepEqual(await rowsOf(KEY), before, 'nothing written');

    const moved = ok(await edit(KEY, { starts_on: '2026-06-20' }, { now: june1 }));
    const upcoming = { price_cents: 48_000, credits: 8, starts_on: '2026-06-20' };
    assert.deepEqual(moved.upcoming, upcoming);
    assert.deepEqual(
      (await shopPack(KEY, 'fayetteville', june1)).upcoming,
      upcoming,
      'the family`s shop',
    );

    assert.equal(
      await charged(await buy(noonOf('2026-06-19'), KEY, { total: 45_600, credits: 8 })),
      45_600,
    );
    assert.equal(
      await charged(await buy(noonOf('2026-06-20'), KEY, { total: 48_000, credits: 8 })),
      48_000,
    );
  },
);

// ── R7 ───────────────────────────────────────────────────────────────────────────────

test(
  'R7: every staff answer carries start_window: the read (only a pack with a change waiting has upcoming_earliest), a 201 and a 409',
  SKIP_WHEN_NO_DB,
  async () => {
    const school5 = FIXTURE_IDS.creditPackageSchool5Key;
    const packs = await staffRead();
    assert.ok(packs.length > 1);
    for (const pack of packs) {
      if (pack.key === school5) {
        assert.ok(pack.upcoming, `${school5} has a change waiting`);
        assert.deepEqual(pack.start_window, { earliest: D, upcoming_earliest: D }, pack.key);
      } else {
        assert.equal('upcoming' in pack, false, pack.key);
        assert.deepEqual(pack.start_window, { earliest: D }, pack.key);
      }
    }
    assert.ok(
      packs.some((p) => p.key === school5),
      `${school5} is on the read`,
    );

    const made = await staffApp().inject({
      method: 'POST',
      url: '/staff/credit-packages',
      headers: { 'idempotency-key': idem() },
      payload: {
        location: 'fayetteville',
        mode: 'school',
        tier: 'regular',
        label: 'Fayetteville 4x Weekly',
        credits: 16,
        price_cents: 86_400,
        expiry_months: 1,
      },
    });
    assert.equal(made.statusCode, 201, made.body);
    assert.deepEqual((made.json() as StaffCreditPackageWire).start_window, { earliest: D });

    const stale = await patch(staffApp(), KEY, {
      price_cents: 48_000,
      expected_version: 'ffffffffffffffff',
    });
    refused(stale, 409, 'package_changed');
    const details = (stale.json() as ApiErrorEnvelope).error.details as PackageChangedDetails;
    assert.deepEqual(details.package.start_window, { earliest: D });
  },
);

// ── R8 ───────────────────────────────────────────────────────────────────────────────

test(
  'R8: a day sent alone is an owner or manager field: a trainer on the hand-edit list is 403 forbidden, a family 403; without expected_version 400; 30 Feb 400; the manager 200',
  SKIP_WHEN_NO_DB,
  async () => {
    ok(await edit(KEY, { price_cents: 48_000, starts_on: '2026-06-25' }));
    const version = (await staffPack(KEY)).version;
    const before = await rowsOf(KEY);
    const count = await catalogCount();
    try {
      await db.update(staffSettings).set({ creditHandEditRoles: ['owner', 'manager', 'trainer'] });
      refused(
        await patch(staffApp(FIXTURE_STAFF_PRINCIPAL), KEY, {
          starts_on: '2026-06-20',
          expected_version: version,
        }),
        403,
        'forbidden',
      );
    } finally {
      await db.update(staffSettings).set({ creditHandEditRoles: ['owner', 'manager'] });
    }
    refused(
      await patch(staffApp(FIXTURE_OWNER_PRINCIPAL), KEY, {
        starts_on: '2026-06-20',
        expected_version: version,
      }),
      403,
      'forbidden',
    );
    refused(await patch(staffApp(), KEY, { starts_on: '2026-06-20' }), 400, 'bad_request');
    refused(
      await patch(staffApp(), KEY, { starts_on: '2026-02-30', expected_version: version }),
      400,
      'bad_request',
    );
    assert.deepEqual(await rowsOf(KEY), before, 'nothing written');
    assert.equal(await catalogCount(), count, 'nothing written');

    const moved = ok(
      await patch(staffApp(), KEY, { starts_on: '2026-06-20', expected_version: version }),
    );
    assert.deepEqual(moved.upcoming, { price_cents: 48_000, credits: 8, starts_on: '2026-06-20' });
  },
);

// ── R9 ───────────────────────────────────────────────────────────────────────────────

test(
  'R9: the midnight straddle on a move: a move before its floor is 422 before the DELETE is tried; a charge already on the waiting row makes the move 409 package_changed, nothing written, the pack selling $480.00 with its window read on Thu 18 Jun',
  SKIP_WHEN_NO_DB,
  async () => {
    ok(await edit(KEY, { price_cents: 48_000 }));
    const [, s] = await rowsOf(KEY);
    assert.ok(s);
    await db.insert(charges).values({
      ownerId: FIXTURE_IDS.ownerId,
      amountCents: 48_000,
      purpose: 'package',
      packageId: s.id,
      creditsCount: 8,
    });
    const version = (await staffPack(KEY)).version;
    const before = await rowsOf(KEY);

    // A day before the floor is refused before any write: the 422, never the DELETE's 409.
    let earlyReads = 0;
    const early = (): Date => (earlyReads++ === 0 ? FIXTURE_NOW() : new Date(`${D}T05:00:01.000Z`));
    startRefused(
      await patch(staffApp(FIXTURE_MANAGER_PRINCIPAL, early), KEY, {
        starts_on: '2026-06-01',
        expected_version: version,
      }),
      D,
    );
    assert.deepEqual(await rowsOf(KEY), before, 'nothing written');

    // As B11: the edit reads its day on the 19th; by its answer the clock reads Thu 18 Jun.
    let reads = 0;
    const straddle = (): Date => (reads++ === 0 ? FIXTURE_NOW() : new Date(`${D}T05:00:01.000Z`));
    const res = await patch(staffApp(FIXTURE_MANAGER_PRINCIPAL, straddle), KEY, {
      starts_on: '2026-06-20',
      expected_version: version,
    });
    refused(res, 409, 'package_changed');
    const details = (res.json() as ApiErrorEnvelope).error.details as PackageChangedDetails;
    assert.equal(details.package.price_cents, 48_000, 'S, selling');
    assert.equal('upcoming' in details.package, false);
    assert.deepEqual(details.package.start_window, { earliest: '2026-07-18' });
    assert.deepEqual(await rowsOf(KEY), before, 'nothing written');
  },
);

// ── R11 ──────────────────────────────────────────────────────────────────────────────

test(
  'R11: her Q2, no latest day: day 300 (Mon 15 Mar 2027) is taken and sells from 00:00 CDT that day; two years and 31 Dec 9999 are taken on fresh packs; 10000-01-01 and 29 Feb 2027 are 400, nothing written',
  SKIP_WHEN_NO_DB,
  async () => {
    const day300 = '2027-03-15';
    const after = ok(await edit(KEY, { price_cents: 48_000, starts_on: day300 }));
    const upcoming = { price_cents: 48_000, credits: 8, starts_on: day300 };
    assert.deepEqual(after.upcoming, upcoming);
    assert.deepEqual((await shopPack(KEY)).upcoming, upcoming, 'the family`s shop');
    assert.equal(
      await charged(
        await buy(instant('2027-03-15T04:59:59.000Z'), KEY, { total: 45_600, credits: 8 }),
      ),
      45_600,
    );
    assert.equal(
      await charged(
        await buy(instant('2027-03-15T05:00:00.000Z'), KEY, { total: 48_000, credits: 8 }),
      ),
      48_000,
    );

    const twoYears = { price_cents: 48_000, credits: 8, starts_on: '2028-05-19' };
    const bentonville = 'school-2x-weekly-bentonville';
    assert.deepEqual(
      ok(
        await edit(
          bentonville,
          { price_cents: 48_000, starts_on: '2028-05-19' },
          { location: 'bentonville' },
        ),
      ).upcoming,
      twoYears,
    );
    assert.deepEqual(
      (await shopPack(bentonville, 'bentonville')).upcoming,
      twoYears,
      'the family`s shop',
    );

    const far = 'school-3x-weekly-fayetteville';
    assert.deepEqual(
      ok(await edit(far, { price_cents: 48_000, starts_on: '9999-12-31' })).upcoming,
      {
        price_cents: 48_000,
        credits: 12,
        starts_on: '9999-12-31',
      },
    );

    const fresh = 'daycare-10-fayetteville';
    const before = await rowsOf(fresh);
    const count = await catalogCount();
    for (const day of ['10000-01-01', '2027-02-29']) {
      refused(await edit(fresh, { price_cents: 36_000, starts_on: day }), 400, 'bad_request');
    }
    assert.deepEqual(await rowsOf(fresh), before, 'nothing written');
    assert.equal(await catalogCount(), count, 'nothing written');
  },
);

// ── R12 ──────────────────────────────────────────────────────────────────────────────

test(
  'R12: the count axis (5d item 2): $480.00 for 8 waits for Mon 1 Mar 2027; on Mon 22 Feb, 7 days before it, Credits 8 → 6 alone is new terms: on Mon 1 Mar it is 422 naming Wed 24 Mar, nothing written; with no day it waits for Wed 24 Mar; a family pays $456.00 for 8 on Mon 1 Mar and $480.00 for 6 on Wed 24 Mar',
  SKIP_WHEN_NO_DB,
  async () => {
    // The waiting change's own terms are its price AND its credits (§1.1, §1.2). Taken "by price
    // alone", the count-only change would sell on Mon 1 Mar, 7 days after it was made: $480.00
    // for 6 credits (X23, the planner and the net: 200 here), or the legal save would be a 500
    // (X2, the planner alone, which the net catches). Feb and early Mar 2027 are CST (midnight
    // 06:00Z); DST starts Sun 14 Mar, so Wed 24 Mar is CDT.
    const tue15Dec = instant('2026-12-15T18:00:00.000Z'); // 12:00 CST
    const mon22Feb = instant('2027-02-22T18:00:00.000Z'); // 12:00 CST
    const waiting = ok(
      await edit(KEY, { price_cents: 48_000, starts_on: '2027-03-01' }, { now: tue15Dec }),
    );
    assert.deepEqual(waiting.upcoming, {
      price_cents: 48_000,
      credits: 8,
      starts_on: '2027-03-01',
    });

    const read = await staffPack(KEY, 'fayetteville', mon22Feb);
    assert.deepEqual(read.start_window, {
      earliest: '2027-03-24',
      upcoming_earliest: '2027-03-01',
    });
    const before = await rowsOf(KEY);
    const details = startRefused(
      await edit(KEY, { credits: 6, starts_on: '2027-03-01' }, { now: mon22Feb }),
      '2027-03-24',
    );
    assert.deepEqual(details.package.upcoming, waiting.upcoming, 'the waiting change, untouched');
    assert.deepEqual(await rowsOf(KEY), before, 'nothing written');
    assert.equal(
      (await staffPack(KEY, 'fayetteville', mon22Feb)).version,
      read.version,
      'the version holds',
    );

    const six = ok(await edit(KEY, { credits: 6 }, { now: mon22Feb }));
    const upcoming = { price_cents: 48_000, credits: 6, starts_on: '2027-03-24' };
    assert.deepEqual(six.upcoming, upcoming);
    assert.deepEqual(
      (await shopPack(KEY, 'fayetteville', mon22Feb)).upcoming,
      upcoming,
      'the family`s shop',
    );

    assert.deepEqual(
      await chargedTerms(
        await buy(instant('2027-03-01T18:00:00.000Z'), KEY, { total: 45_600, credits: 8 }),
      ),
      { amount: 45_600, credits: 8 },
    );
    assert.deepEqual(
      await chargedTerms(
        await buy(instant('2027-03-24T17:00:00.000Z'), KEY, { total: 48_000, credits: 6 }),
      ),
      { amount: 48_000, credits: 6 },
    );
  },
);
