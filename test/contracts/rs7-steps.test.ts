import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { schema } from '../../src/db/client.js';
import { parseStep } from '../../src/db/migrate.js';
import { creditPackagesRepository } from '../../src/db/repositories/creditPackagesRepository.js';
import type { Tx } from '../../src/db/tx.js';
import { CATALOG_SEED_KEYS, FIXTURE_IDS } from './_fixture.js';
import { SKIP_WHEN_NO_DB, registerFixtureHooks } from './_harness.js';
import type { OfferingsDocument } from './_seedOfferings.js';

/**
 * M5.35 (plan one-off O-FAY-ALUMNI, her bug #73; build DECISIONS 871, 881, 902): the alumni
 * Fayetteville Day Care 10-pack, "Alumni Fayetteville Day Care 10 Visits", $320.00 for 10,
 * Bentonville's alumni day care pack with the campus changed
 * (`designs/fayetteville-daycare.md`, Amendment A1.2, A3). The rehearsal proves the step's
 * row against `schema.sql` (`credit_packages` is one of its reference-data tables); its
 * guard, a second run, its reversal and the order of the two Fayetteville day care
 * reversals are proven here, each in one transaction that is rolled back.
 */

registerFixtureHooks();

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const M535 = 'M5.35_alumni_pack_fayetteville_daycare.sql';
const STEP = fs.readFileSync(path.join(REPO_ROOT, 'migrations', 'rs7', M535));
const STEP_SQL = STEP.toString('utf8');
const M534_SQL = fs.readFileSync(
  path.join(REPO_ROOT, 'migrations', 'rs6', 'M5.34_fayetteville_day_care.sql'),
  'utf8',
);
const REVERSAL_SQL = fs.readFileSync(
  path.join(REPO_ROOT, 'test', 'fixtures', 'm535-reversal.sql'),
  'utf8',
);

const KEY = 'daycare-alumni-10-fayetteville';
const M534_KEYS = ['daycare-10-fayetteville', 'single-day-daycare-fayetteville'];
const FAYETTEVILLE_CARE_KEYS = [...M534_KEYS, KEY];
/** Every seed key, live and closed: the rows the step must leave equal to the volume's. */
const ALL_SEED_KEYS = [...new Set([...CATALOG_SEED_KEYS, 'school-alumni-10-fayetteville', KEY])];

/** The row, as A1.2's table gives it. */
const THE_ROW = {
  key: KEY,
  location: 'fayetteville',
  mode: 'daycare',
  tier: 'alumni',
  credits: 10,
  price_cents: 32000,
  label: 'Alumni Fayetteville Day Care 10 Visits',
  is_popular: false,
  single_day: false,
  expiry_months: 1,
  effective_from: '2026-01-01',
  effective_to: null,
};

const CATALOG_ROWS = `
  SELECT key, location, mode, tier, credits, price_cents, label, is_popular, single_day,
         expiry_months, effective_from::text, effective_to::text
    FROM credit_packages
   WHERE key = ANY($1)
   ORDER BY key, effective_from`;
const EVERY_CATALOG_ROW = `
  SELECT key, location, mode, tier, credits, price_cents, label, is_popular, single_day,
         expiry_months, effective_from::text, effective_to::text
    FROM credit_packages
   ORDER BY key, effective_from`;
const OFFERINGS = `
  SELECT location, offerings FROM day_program_settings
   WHERE location IN ('fayetteville', 'bentonville') ORDER BY location`;

async function withClient(run: (client: pg.Client) => Promise<void>): Promise<void> {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query('BEGIN');
    await run(client);
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end();
  }
}

/** M5.34's world, the database before the step: the seed without M5.35's row. */
async function beforeTheStep(client: pg.Client): Promise<void> {
  await client.query('DELETE FROM credit_packages WHERE key = $1', [KEY]);
}

async function offerings(client: pg.Client): Promise<Record<string, OfferingsDocument>> {
  const { rows } = await client.query<{ location: string; offerings: OfferingsDocument }>(
    OFFERINGS,
  );
  return Object.fromEntries(rows.map((r) => [r.location, r.offerings]));
}

async function refusedWith(client: pg.Client, sql: string, pattern: RegExp): Promise<void> {
  await assert.rejects(client.query(sql), (err: { code?: string; message?: string }) => {
    assert.equal(err.code, 'P0001', err.message);
    assert.match(err.message ?? '', pattern);
    // Keys and dates only: the guard reads no lot, so it names no owner.
    assert.equal((err.message ?? '').includes(FIXTURE_IDS.ownerId), false, err.message);
    return true;
  });
}

/** The step refused, and nothing of it applied: no row of its key. */
async function refusedAndNothingApplied(client: pg.Client, pattern: RegExp): Promise<void> {
  const rowsBefore = (await client.query(CATALOG_ROWS, [[KEY]])).rows;
  await client.query('SAVEPOINT before_step');
  await refusedWith(client, STEP_SQL, pattern);
  await client.query('ROLLBACK TO SAVEPOINT before_step');
  assert.deepEqual((await client.query(CATALOG_ROWS, [[KEY]])).rows, rowsBefore, 'nothing applied');
}

/** What the desk's first check and the order plan read (`findLiveForProgram`), on this transaction. */
async function liveFayettevilleDayCare(client: pg.Client): Promise<string[]> {
  const { rows } = await client.query<{ today: string }>(
    `SELECT ((now() AT TIME ZONE 'America/Chicago')::date)::text AS today`,
  );
  const tx = drizzle({ client, schema }) as unknown as Tx;
  const live = await creditPackagesRepository.findLiveForProgram(tx, {
    location: 'fayetteville',
    mode: 'daycare',
    today: rows[0]!.today,
  });
  return live.map((row) => row.key).sort();
}

/** Fayetteville day care switched off as M5.34's header's `Rev.:` spells it, flags only. */
const DAY_CARE_OFF = `
  UPDATE day_program_settings
     SET offerings = jsonb_set(offerings, '{day-care}',
           (offerings -> 'day-care') || '{"offered": false, "client_visible": false}'::jsonb)
   WHERE location = 'fayetteville'`;

test("M5.35 parses as a step that runs inside the runner's transaction: its lock timeout first, then the catalog locked against writers; no ledger lock (the guard reads no lot); its header states the reversal", () => {
  const parsed = parseStep(M535, STEP);
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.reason);
  assert.equal(parsed.step.stepId, 'M5.35');
  assert.equal(parsed.step.directives.has('no-transaction'), false);
  const statements = STEP_SQL.split('\n').filter((line) => line !== '' && !line.startsWith('--'));
  assert.deepEqual(statements.slice(0, 2), [
    "SET LOCAL lock_timeout = '5s';",
    'LOCK TABLE credit_packages IN SHARE ROW EXCLUSIVE MODE;',
  ]);
  const code = STEP_SQL.replace(/^--.*$/gm, '');
  assert.equal(/LOCK TABLE[^;]*credit_ledger/i.test(code), false, 'no ledger lock');
  assert.equal(/\bDELETE\b/i.test(code), false, 'no DELETE');
  assert.match(STEP_SQL, /^-- Rev\.: .*effective_to = effective_from/m);
});

test(
  "M5.35 seed equals step: from M5.34's world (the seed without M5.35's row), the step's own text leaves every seed catalog row exactly as schema.sql seeds them; the new row is Bentonville's alumni day care pack but its key, campus and label, and no offering moves",
  SKIP_WHEN_NO_DB,
  async () => {
    await withClient(async (client) => {
      const volume = (await client.query(CATALOG_ROWS, [ALL_SEED_KEYS])).rows;
      assert.equal(
        volume.length,
        14,
        'the volume holds the thirteen live seed rows and the closed one',
      );
      const documents = await offerings(client);
      await beforeTheStep(client);
      assert.equal((await client.query(CATALOG_ROWS, [[KEY]])).rows.length, 0);

      await client.query(STEP_SQL);

      assert.deepEqual(
        (await client.query(CATALOG_ROWS, [ALL_SEED_KEYS])).rows,
        volume,
        "the step's rows are the seed's",
      );
      assert.deepEqual((await client.query(CATALOG_ROWS, [[KEY]])).rows, [THE_ROW]);
      const [bentonville] = (await client.query(CATALOG_ROWS, [['daycare-alumni-10-bentonville']]))
        .rows;
      const butKeyCampusLabel = (row: Record<string, unknown>) =>
        Object.fromEntries(
          Object.entries(row).filter(([column]) => !['key', 'location', 'label'].includes(column)),
        );
      assert.deepEqual(butKeyCampusLabel(THE_ROW), butKeyCampusLabel(bentonville));
      assert.deepEqual(await offerings(client), documents, 'no offering moves');
    });
  },
);

test(
  'M5.35 run a second time changes nothing: every credit_packages row the same, and no audit row written',
  SKIP_WHEN_NO_DB,
  async () => {
    await withClient(async (client) => {
      await beforeTheStep(client);
      await client.query(STEP_SQL);
      const once = (await client.query(EVERY_CATALOG_ROW)).rows;
      const audited = async (): Promise<number | undefined> =>
        (await client.query<{ n: number }>('SELECT count(*)::int AS n FROM audit_log')).rows[0]?.n;
      const auditedOnce = await audited();
      await client.query(STEP_SQL);
      assert.deepEqual((await client.query(EVERY_CATALOG_ROW)).rows, once);
      assert.equal(await audited(), auditedOnce, 'a run that changes nothing writes no audit row');
    });
  },
);

test(
  "M5.35's reversal (m535-reversal.sql) closes the key with effective_to = effective_from and touches nothing else; day care stays on and M5.34's rows stay live; the step run again puts the row back on sale, not left closed",
  SKIP_WHEN_NO_DB,
  async () => {
    await withClient(async (client) => {
      await beforeTheStep(client);
      await client.query(STEP_SQL);
      const applied = (await client.query(CATALOG_ROWS, [[KEY]])).rows;
      const others = (await client.query(EVERY_CATALOG_ROW)).rows.filter((r) => r.key !== KEY);
      const documents = await offerings(client);

      await client.query(REVERSAL_SQL);
      assert.deepEqual((await client.query(CATALOG_ROWS, [[KEY]])).rows, [
        { ...THE_ROW, effective_to: '2026-01-01' },
      ]);
      assert.deepEqual(
        (await client.query(EVERY_CATALOG_ROW)).rows.filter((r) => r.key !== KEY),
        others,
        'every other row untouched',
      );
      assert.deepEqual(await offerings(client), documents, 'day care stays on');
      assert.deepEqual(await liveFayettevilleDayCare(client), [...M534_KEYS].sort());

      await client.query(STEP_SQL);
      assert.deepEqual((await client.query(CATALOG_ROWS, [[KEY]])).rows, applied);
      assert.deepEqual(await liveFayettevilleDayCare(client), [...FAYETTEVILLE_CARE_KEYS].sort());
    });
  },
);

test(
  "M5.35 guard (a), M5.34's world: it refuses, and nothing applies, while Fayetteville day care is not offered (switched off, or no settings row) or single-day-daycare-fayetteville is not live today; it does NOT refuse with the regular 10-pack closed (Fable r1 N3)",
  SKIP_WHEN_NO_DB,
  async () => {
    const notOffered = /Day care at fayetteville: not offered\./;
    await withClient(async (client) => {
      await beforeTheStep(client);
      await client.query(DAY_CARE_OFF);
      await refusedAndNothingApplied(client, notOffered);
    });
    await withClient(async (client) => {
      await beforeTheStep(client);
      await client.query(`DELETE FROM day_program_settings WHERE location = 'fayetteville'`);
      await refusedAndNothingApplied(client, notOffered);
    });
    await withClient(async (client) => {
      await beforeTheStep(client);
      await client.query(
        `UPDATE credit_packages SET effective_to = effective_from
          WHERE key = 'single-day-daycare-fayetteville'`,
      );
      await refusedAndNothingApplied(
        client,
        /single-day-daycare-fayetteville: not live on \d{4}-\d{2}-\d{2}\./,
      );
    });

    await withClient(async (client) => {
      await beforeTheStep(client);
      await client.query(
        `UPDATE credit_packages SET effective_to = effective_from
          WHERE key = 'daycare-10-fayetteville'`,
      );
      await client.query(STEP_SQL);
      assert.deepEqual((await client.query(CATALOG_ROWS, [[KEY]])).rows, [THE_ROW]);
    });
  },
);

const CATALOG_ROW = `
  INSERT INTO credit_packages (key, location, mode, tier, credits, price_cents, label, is_popular,
                               single_day, expiry_months, effective_from, effective_to)
  VALUES ($1, 'fayetteville', 'daycare', 'alumni', $2, $3, 'rs7-steps: by hand', false, false, 1,
          $4, $5)`;
type HandRow = [key: string, credits: number, priceCents: number, from: string, to: string | null];

test(
  "M5.35 guard (b): it refuses while Fayetteville day care's alumni catalog holds a row other than the step's, live or to come (another key, another date, or the step's key and date on other terms), or a closed row of the step's key on other terms that its reopen could open; a closed row of another key does not block, nor a catalog editor's successor closed by the reversal",
  SKIP_WHEN_NO_DB,
  async () => {
    const refused: Array<[HandRow, RegExp]> = [
      [
        ['daycare-alumni-5-fayetteville', 5, 17000, '2026-01-01', null],
        /daycare-alumni-5-fayetteville from 2026-01-01/,
      ],
      [[KEY, 10, 32000, '2026-06-01', null], /daycare-alumni-10-fayetteville from 2026-06-01\. /],
      [
        [KEY, 10, 35000, '2026-01-01', null],
        /daycare-alumni-10-fayetteville from 2026-01-01 \(not this step's terms\)/,
      ],
      [[KEY, 10, 32000, '2036-01-01', null], /daycare-alumni-10-fayetteville from 2036-01-01/],
      [
        [KEY, 10, 30000, '2026-03-01', '2026-03-01'],
        /daycare-alumni-10-fayetteville from 2026-03-01 to 2026-03-01 \(not this step's terms\)/,
      ],
    ];
    for (const [row, pattern] of refused) {
      await withClient(async (client) => {
        await beforeTheStep(client);
        await client.query(CATALOG_ROW, row);
        await refusedAndNothingApplied(client, pattern);
      });
    }

    // A closed row of another key, its window over before today: the step applies.
    await withClient(async (client) => {
      await beforeTheStep(client);
      await client.query(CATALOG_ROW, [
        'daycare-alumni-5-fayetteville',
        5,
        17000,
        '2025-01-01',
        '2025-06-01',
      ]);
      await client.query(STEP_SQL);
      assert.deepEqual((await client.query(CATALOG_ROWS, [[KEY]])).rows, [THE_ROW]);
    });

    // The catalog editor's road: applied, then staff change the pack's months (the row closes
    // today and its successor opens today), then the reversal closes every row of the key; the
    // step applies again and reopens the successor, staff's months kept.
    await withClient(async (client) => {
      await beforeTheStep(client);
      await client.query(STEP_SQL);
      const today = `(now() AT TIME ZONE 'America/Chicago')::date`;
      await client.query(`UPDATE credit_packages SET effective_to = ${today} WHERE key = $1`, [
        KEY,
      ]);
      await client.query(
        `INSERT INTO credit_packages (key, location, mode, tier, credits, price_cents, label, is_popular,
                                      single_day, expiry_months, effective_from)
         SELECT key, location, mode, tier, credits, price_cents, label, is_popular, single_day, 3, ${today}
           FROM credit_packages WHERE key = $1 AND effective_from = '2026-01-01'`,
        [KEY],
      );
      await client.query(REVERSAL_SQL);
      await client.query(STEP_SQL);
      const open = await client.query<{ effective_from: string; expiry_months: number }>(
        `SELECT effective_from::text, expiry_months FROM credit_packages
          WHERE key = $1 AND effective_to IS NULL`,
        [KEY],
      );
      assert.equal(open.rows.length, 1, 'one live row of the key');
      assert.equal(open.rows[0]?.expiry_months, 3, "the successor, staff's months kept");
    });
  },
);

test(
  "the two Fayetteville day care reversals have one order (Fable r1 L2): from the seeded world M5.34's re-run is refused, naming M5.35's row, and applies nothing; M5.35's reversal, then M5.34's, leave no live day care row there (so the shop lists none and the desk's first check refuses); then M5.34 runs, then M5.35, and the three rows are open, equal to the seed",
  SKIP_WHEN_NO_DB,
  async () => {
    await withClient(async (client) => {
      const seeded = (await client.query(CATALOG_ROWS, [FAYETTEVILLE_CARE_KEYS])).rows;
      assert.equal(seeded.length, 3, "the seed holds M5.34's two rows and M5.35's");
      const documents = await offerings(client);

      await client.query('SAVEPOINT before_m534');
      await refusedWith(client, M534_SQL, /daycare-alumni-10-fayetteville from 2026-01-01/);
      await client.query('ROLLBACK TO SAVEPOINT before_m534');
      assert.deepEqual((await client.query(CATALOG_ROWS, [FAYETTEVILLE_CARE_KEYS])).rows, seeded);
      assert.deepEqual(await offerings(client), documents, 'nothing applied');

      await client.query(REVERSAL_SQL);
      await client.query(DAY_CARE_OFF);
      await client.query(
        'UPDATE credit_packages SET effective_to = effective_from WHERE key = ANY($1)',
        [M534_KEYS],
      );
      assert.deepEqual(await liveFayettevilleDayCare(client), [], 'no live day care row there');
      assert.equal(
        (await offerings(client)).fayetteville?.['day-care']?.offered,
        false,
        'day care off',
      );

      await client.query(M534_SQL);
      await client.query(STEP_SQL);
      assert.deepEqual((await client.query(CATALOG_ROWS, [FAYETTEVILLE_CARE_KEYS])).rows, seeded);
      assert.deepEqual(await offerings(client), documents, 'day care on again, as seeded');
      assert.deepEqual(await liveFayettevilleDayCare(client), [...FAYETTEVILLE_CARE_KEYS].sort());
    });
  },
);

/** A connection of its own, outside the step's transaction; rolled back and ended whatever happens. */
async function withSecondClient(run: (other: pg.Client) => Promise<void>): Promise<void> {
  const other = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await other.connect();
  try {
    await run(other);
  } finally {
    await other.query('ROLLBACK').catch(() => undefined);
    await other.end();
  }
}

const ALUMNI_LOT = `
  INSERT INTO credit_ledger (id, owner_id, location, mode, tier, delta, reason, expires_at, note)
  VALUES ($1, $2, 'fayetteville', 'daycare', 'alumni', 3, 'adjustment', '2036-01-01T00:00:00Z',
          'rs7-steps: a second connection')`;

test(
  'M5.35 under a second connection, the step first: while its transaction is open no catalog row can be written past its guard, and the ledger is not locked (a lot is written at once)',
  SKIP_WHEN_NO_DB,
  async () => {
    await withClient(async (client) => {
      await beforeTheStep(client);
      await client.query(STEP_SQL);
      await withSecondClient(async (other) => {
        await other.query('BEGIN');
        await other.query(`SET LOCAL lock_timeout = '300ms'`);
        await assert.rejects(
          other.query(CATALOG_ROW, ['daycare-alumni-5-fayetteville', 5, 17000, '2026-01-01', null]),
          (err: { code?: string; message?: string }) => {
            assert.equal(err.code, '55P03', err.message);
            return true;
          },
        );
        await other.query('ROLLBACK');
        await other.query('BEGIN');
        await other.query(`SET LOCAL lock_timeout = '300ms'`);
        await other.query(ALUMNI_LOT, [randomUUID(), FIXTURE_IDS.ownerId]);
        await other.query('ROLLBACK');
      });
    });
  },
);

test(
  'M5.35 behind a writer that holds the catalog: its own lock_timeout fails it in about 5 s (55P03) and nothing applies, rather than stall the shop behind it',
  SKIP_WHEN_NO_DB,
  async () => {
    await withSecondClient(async (other) => {
      await other.query('BEGIN');
      await other.query(
        `INSERT INTO credit_packages (key, location, mode, tier, credits, price_cents, label)
         VALUES ($1, 'bentonville', 'daycare', 'regular', 1, 1, 'rs7-steps: a held writer')`,
        [`rs7-steps-held-${randomUUID()}`],
      );
      await withClient(async (client) => {
        await beforeTheStep(client);
        await client.query('SAVEPOINT before_step');
        const started = Date.now();
        await assert.rejects(client.query(STEP_SQL), (err: { code?: string; message?: string }) => {
          assert.equal(err.code, '55P03', err.message);
          return true;
        });
        const waited = Date.now() - started;
        assert.ok(waited >= 4500 && waited < 15000, `failed after ${waited} ms`);
        await client.query('ROLLBACK TO SAVEPOINT before_step');
        assert.equal((await client.query(CATALOG_ROWS, [[KEY]])).rows.length, 0, 'nothing applied');
      });
    });
  },
);
