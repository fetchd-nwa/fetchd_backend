import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { parseStep } from '../../src/db/migrate.js';
import { SKIP_WHEN_NO_DB, registerFixtureHooks } from './_harness.js';

/**
 * SB18 (items 85 and 60; designs/o-staff-book.md §3.1, §4 SB18, §13 AM6): M5.40 gives `bookings`
 * who on staff booked a day session, whether it went over its date's cap, and who booked it over.
 * The step's bytes are replayed on a database without the three columns, in one transaction rolled
 * back: the catalog it leaves is schema.sql's own, and every row that was already there reads
 * (NULL, false, NULL).
 */

registerFixtureHooks();

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const STEP = 'M5.40_staff_booking_columns.sql';
const STEP_PATH = path.join(REPO_ROOT, 'migrations', 'rs11', STEP);

async function inRolledBackTx(run: (client: pg.Client) => Promise<void>): Promise<void> {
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

/** The three columns and every constraint that names one of them, as the catalog holds them. */
async function stepShape(client: pg.Client): Promise<string[]> {
  const { rows } = await client.query<{ line: string }>(
    `SELECT 'column ' || column_name || ' ' || data_type || ' null=' || is_nullable || ' default='
            || coalesce(column_default, '') AS line
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'bookings'
        AND column_name IN ('booked_by_staff_id', 'over_capacity', 'over_capacity_by_staff_id')
     UNION ALL
     SELECT conname || ': ' || pg_get_constraintdef(oid) FROM pg_constraint
      WHERE conrelid = 'public.bookings'::regclass
        AND (pg_get_constraintdef(oid) LIKE '%booked_by_staff_id%'
             OR pg_get_constraintdef(oid) LIKE '%over_capacity%')
     ORDER BY 1`,
  );
  return rows.map((r) => r.line);
}

const DROP_THE_STEP = `ALTER TABLE bookings DROP CONSTRAINT bookings_over_capacity_by_check,
  DROP COLUMN over_capacity_by_staff_id, DROP COLUMN over_capacity, DROP COLUMN booked_by_staff_id`;

test("M5.40 runs inside the runner's transaction (no header directive)", () => {
  const parsed = parseStep(STEP, fs.readFileSync(STEP_PATH));
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.reason);
  assert.equal(parsed.step.stepId, 'M5.40');
  assert.equal(parsed.step.directives.size, 0);
  assert.deepEqual(parsed.step.censusEmpty, []);
});

test(
  'SB18: the step adds both stamps and the over-cap flag with schema.sql\'s types, default, ON DELETE SET NULL and CHECK; rows already there read NULL, false, NULL',
  SKIP_WHEN_NO_DB,
  async () => {
    await inRolledBackTx(async (client) => {
      const born = await stepShape(client);
      assert.deepEqual(born, [
        'bookings_booked_by_staff_id_fkey: FOREIGN KEY (booked_by_staff_id) REFERENCES staff(id) ON DELETE SET NULL',
        'bookings_over_capacity_by_check: CHECK (((over_capacity_by_staff_id IS NULL) OR over_capacity))',
        'bookings_over_capacity_by_staff_id_fkey: FOREIGN KEY (over_capacity_by_staff_id) REFERENCES staff(id) ON DELETE SET NULL',
        'column booked_by_staff_id uuid null=YES default=',
        'column over_capacity boolean null=NO default=false',
        'column over_capacity_by_staff_id uuid null=YES default=',
      ]);

      await client.query(DROP_THE_STEP);
      // A booking written before the step: the fixture's own rows, and one planted now.
      const planted = await client.query<{ id: string }>(
        `INSERT INTO bookings (owner_id, lead_dog_id, category, scheduled_at, location)
         SELECT owner_id, id, 'day-care', '2037-12-08T14:00:00Z', 'bentonville'
           FROM dogs WHERE owner_id IS NOT NULL AND expired_at IS NULL ORDER BY id LIMIT 1
         RETURNING id`,
      );
      assert.equal(planted.rows.length, 1, 'a dog to plant the booking on');
      const before = await client.query<{ n: string }>('SELECT count(*)::text AS n FROM bookings');

      await client.query(fs.readFileSync(STEP_PATH, 'utf8'));

      assert.deepEqual(await stepShape(client), born);
      const after = await client.query<{ n: string; untouched: string }>(
        `SELECT count(*)::text AS n,
                count(*) FILTER (WHERE booked_by_staff_id IS NULL AND over_capacity = false
                                   AND over_capacity_by_staff_id IS NULL)::text AS untouched
           FROM bookings`,
      );
      assert.equal(after.rows[0]?.n, before.rows[0]?.n);
      assert.equal(after.rows[0]?.untouched, before.rows[0]?.n, 'every row already there: NULL, false, NULL');

      // AM6's CHECK: an overrider's id only on a row stamped over the cap.
      const staff = await client.query<{ id: string }>('SELECT id FROM staff ORDER BY id LIMIT 1');
      const staffId = staff.rows[0]?.id;
      assert.ok(staffId, 'a staff row');
      await client.query('SAVEPOINT refused');
      await assert.rejects(
        client.query('UPDATE bookings SET over_capacity_by_staff_id = $1 WHERE id = $2', [
          staffId,
          planted.rows[0]?.id,
        ]),
        (err: { code?: string; constraint?: string }) =>
          err.code === '23514' && err.constraint === 'bookings_over_capacity_by_check',
      );
      await client.query('ROLLBACK TO SAVEPOINT refused');
      const stamped = await client.query<{ over: boolean; by: string | null }>(
        `UPDATE bookings SET booked_by_staff_id = $1, over_capacity = true, over_capacity_by_staff_id = $1
          WHERE id = $2 RETURNING over_capacity AS over, over_capacity_by_staff_id AS by`,
        [staffId, planted.rows[0]?.id],
      );
      assert.deepEqual(stamped.rows[0], { over: true, by: staffId });
    });
  },
);

/**
 * Her item 81's step (designs/o-offerings-crud.md §3.1, §4.1 B19): who wrote each catalog row,
 * one open row per key, a row's terms written once, and a purchase's months frozen on its
 * charge. The id is a proposal: the orchestrator rules it at landing and renames the file and
 * this test together (three branch notes propose M5.40). The rehearsal of record proves the
 * step against `schema.sql`; here the step's bytes are replayed onto a database without them,
 * in one transaction rolled back, and must give back what `schema.sql` made, name for name.
 */

const OFFERINGS_STEP = 'M5.41_offerings.sql';
const OFFERINGS_STEP_PATH = path.join(REPO_ROOT, 'migrations', 'rs11', OFFERINGS_STEP);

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

/** Everything the step makes, each named, in one sorted list. */
async function offeringsStepShape(client: pg.Client): Promise<string[]> {
  const columns = await client.query<{ t: string; c: string; d: string; n: string; def: string | null }>(
    `SELECT table_name AS t, column_name AS c, data_type AS d, is_nullable AS n, column_default AS def
       FROM information_schema.columns
      WHERE table_schema = 'public'
        AND ((table_name = 'credit_packages' AND column_name = 'created_by_staff_id')
          OR (table_name = 'charges' AND column_name = 'expiry_months'))
      ORDER BY 1, 2`,
  );
  const constraints = await client.query<{ name: string; def: string }>(
    `SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conname IN ('credit_packages_created_by_staff_id_fkey', 'charges_expiry_months_check')
      ORDER BY 1`,
  );
  const indexes = await client.query<{ def: string }>(
    `SELECT indexdef AS def FROM pg_indexes WHERE indexname = 'credit_packages_one_open_row_uidx'`,
  );
  const functions = await client.query<{ name: string; body: string }>(
    `SELECT proname AS name, md5(prosrc) AS body FROM pg_proc WHERE proname = 'credit_packages_terms_fixed'`,
  );
  const triggers = await client.query<{ def: string }>(
    `SELECT pg_get_triggerdef(oid) AS def FROM pg_trigger WHERE tgname = 'credit_packages_terms_fixed'`,
  );
  // §16 OF1: the rehearsal's privilege step (no function the group creates is EXECUTE-able by an
  // API role, PUBLIC's default grant included) and the table comment its fingerprint reads.
  const execute = await client.query<{ role: string; can: boolean }>(
    `SELECT r AS role, has_function_privilege(r, p.oid, 'EXECUTE') AS can
       FROM pg_proc p, unnest(ARRAY['anon', 'authenticated', 'public']) AS r
      WHERE p.proname = 'credit_packages_terms_fixed'
      ORDER BY 1`,
  );
  const comment = await client.query<{ text: string | null }>(
    `SELECT obj_description('public.credit_packages'::regclass, 'pg_class') AS text`,
  );
  return [
    ...columns.rows.map((r) => `column ${r.t}.${r.c} ${r.d} null=${r.n} default=${r.def}`),
    ...constraints.rows.map((r) => `constraint ${r.name}: ${r.def}`),
    ...indexes.rows.map((r) => `index ${r.def}`),
    ...functions.rows.map((r) => `function ${r.name} ${r.body}`),
    ...execute.rows.map((r) => `execute ${r.role}=${r.can}`),
    ...triggers.rows.map((r) => `trigger ${r.def}`),
    `comment ${comment.rows[0]?.text ?? '<none>'}`,
  ];
}

/** The table's comment before M5.41 (base schema.sql), which the step's reversal puts back. */
const COMMENT_BEFORE_M541 =
  'Effective-dated catalog of purchasable credit packages: each row names one campus, program and tier, and a key names one campus. Repricing or retiring closes effective_to; an expiry_months edit opens a new row, or corrects a row opened that same Chicago day in place. Never edit a price.';

test("M5.41 runs inside the runner's transaction (no header directive)", () => {
  const parsed = parseStep(OFFERINGS_STEP, fs.readFileSync(OFFERINGS_STEP_PATH));
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.reason);
  assert.equal(parsed.step.stepId, 'M5.41');
  assert.equal(parsed.step.directives.size, 0);
  assert.deepEqual(parsed.step.censusEmpty, []);
});

test(
  "B19: M5.41 replayed onto a database without it gives back schema.sql's column, CHECK, index, function (EXECUTE-able by no API role, nor PUBLIC), trigger and table comment, name for name",
  SKIP_WHEN_NO_DB,
  async () => {
    await withClient(async (client) => {
      const born = await offeringsStepShape(client);
      assert.deepEqual(
        born.map((line) => line.split(' ').slice(0, 2).join(' ')),
        [
          'column charges.expiry_months',
          'column credit_packages.created_by_staff_id',
          'constraint charges_expiry_months_check:',
          'constraint credit_packages_created_by_staff_id_fkey:',
          'index CREATE',
          'function credit_packages_terms_fixed',
          'execute anon=false',
          'execute authenticated=false',
          'execute public=false',
          'trigger CREATE',
          'comment Effective-dated',
        ],
        born.join('\n'),
      );
      assert.match(born.at(-1) ?? '', /written once \(trigger credit_packages_terms_fixed\)/);
      // The reversal the step's header names.
      await client.query(`
        DROP TRIGGER credit_packages_terms_fixed ON credit_packages;
        DROP FUNCTION credit_packages_terms_fixed();
        DROP INDEX credit_packages_one_open_row_uidx;
        ALTER TABLE credit_packages DROP COLUMN created_by_staff_id;
        ALTER TABLE charges DROP COLUMN expiry_months;
        COMMENT ON TABLE credit_packages IS '${COMMENT_BEFORE_M541}'`);
      assert.deepEqual(
        await offeringsStepShape(client),
        [`comment ${COMMENT_BEFORE_M541}`],
        'the reversal left part of the step',
      );
      await client.query(fs.readFileSync(OFFERINGS_STEP_PATH, 'utf8'));
      assert.deepEqual(await offeringsStepShape(client), born);
    });
  },
);

test(
  'M5.41 on the seeded catalog: every key holds at most one open row, so the index lands (the pre-check the real run makes)',
  SKIP_WHEN_NO_DB,
  async () => {
    await withClient(async (client) => {
      const { rows } = await client.query(
        `SELECT key FROM credit_packages WHERE effective_to IS NULL GROUP BY key HAVING count(*) > 1`,
      );
      assert.deepEqual(rows, []);
    });
  },
);
