import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { parseStep } from '../../src/db/migrate.js';
import { FIXTURE_IDS } from './_fixture.js';
import { SKIP_WHEN_NO_DB, registerFixtureHooks } from './_harness.js';

/**
 * Her #45's step (wire 9.3.0-pre.2; designs/private-lesson-where.md §1.2, §4.1 B8): five
 * nullable `lesson_address_*` columns and two named CHECKs on each of `pending_requests` and
 * `bookings`. The step id is a placeholder until landing (the design's DECISIONS 873 (1)); the
 * orchestrator renames the file and this test together. The rehearsal of record proves the
 * step against `schema.sql`; here the CHECKs are proven on the test database, and the step's
 * bytes are replayed onto a database without them, each in one transaction rolled back.
 */

registerFixtureHooks();

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const STEP = 'M5.36_lesson_address.sql';
const STEP_PATH = path.join(REPO_ROOT, 'migrations', 'rs8', STEP);

const TABLES = ['pending_requests', 'bookings'] as const;
type Table = (typeof TABLES)[number];
const PARTS = ['line1', 'line2', 'city', 'state', 'zip'] as const;
const columnsOf = (): string[] => PARTS.map((p) => `lesson_address_${p}`);
const checksOf = (table: Table): string[] => [
  `${table}_lesson_address_whole_check`,
  `${table}_lesson_address_lesson_check`,
];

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

/** The SQLSTATE a statement fails with inside a savepoint, or null when it succeeds. */
async function sqlstateOf(client: pg.Client, text: string, values: unknown[] = []): Promise<string | null> {
  await client.query('SAVEPOINT probe');
  try {
    await client.query(text, values);
    await client.query('RELEASE SAVEPOINT probe');
    return null;
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT probe');
    return (error as { code?: string }).code ?? 'no-code';
  }
}

/** What both tables hold of the step: each column's type and nullability, each CHECK's text. */
async function stepShape(client: pg.Client): Promise<string[]> {
  const columns = await client.query<{ t: string; c: string; d: string; n: string; def: string | null }>(
    `SELECT table_name AS t, column_name AS c, data_type AS d, is_nullable AS n, column_default AS def
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ANY($1) AND column_name LIKE 'lesson_address_%'
      ORDER BY 1, 2`,
    [[...TABLES]],
  );
  const checks = await client.query<{ name: string; def: string }>(
    `SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conname LIKE '%lesson_address%' ORDER BY 1`,
  );
  return [
    ...columns.rows.map((r) => `${r.t}.${r.c} ${r.d} null=${r.n} default=${r.def}`),
    ...checks.rows.map((r) => `${r.name}: ${r.def}`),
  ];
}

async function constraintExists(client: pg.Client, name: string): Promise<boolean> {
  const res = await client.query('SELECT 1 FROM pg_constraint WHERE conname = $1', [name]);
  return res.rowCount === 1;
}

test("M5.36 runs inside the runner's transaction (no header directive)", () => {
  const parsed = parseStep(STEP, fs.readFileSync(STEP_PATH));
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.reason);
  assert.equal(parsed.step.stepId, 'M5.36');
  assert.equal(parsed.step.directives.size, 0);
  assert.deepEqual(parsed.step.censusEmpty, []);
});

test(
  "M5.36 replayed onto a database without its ten columns and four CHECKs gives back schema.sql's own, name for name",
  SKIP_WHEN_NO_DB,
  async () => {
    await withClient(async (client) => {
      const born = await stepShape(client);
      assert.equal(born.length, 14, born.join('\n'));
      // The reversal the step's header names: drop the ten columns and four constraints.
      for (const table of TABLES) {
        await client.query(
          `ALTER TABLE ${table} ${[
            ...checksOf(table).map((c) => `DROP CONSTRAINT ${c}`),
            ...columnsOf().map((c) => `DROP COLUMN ${c}`),
          ].join(', ')}`,
        );
      }
      assert.deepEqual(await stepShape(client), [], 'the reversal left part of the step');
      await client.query(fs.readFileSync(STEP_PATH, 'utf8'));
      assert.deepEqual(await stepShape(client), born);
    });
  },
);

test(
  'B8 #45: the CHECKs refuse a place on another category, a part without line 1, and a place without a setting; each refusal is its CHECK, proven by dropping it',
  SKIP_WHEN_NO_DB,
  async () => {
    await withClient(async (client) => {
      // One lesson row and one boarding row of each table, planted in this transaction.
      const lessonRequest = randomUUID();
      const boardingRequest = randomUUID();
      for (const [id, category] of [
        [lessonRequest, 'private-lesson'],
        [boardingRequest, 'boarding'],
      ] as const) {
        await client.query(
          `INSERT INTO pending_requests (id, owner_id, lead_dog_id, category, status)
           VALUES ($1, $2, $3, $4, 'submitted')`,
          [id, FIXTURE_IDS.ownerId, FIXTURE_IDS.dog1Id, category],
        );
      }
      const rows: Record<Table, { lesson: string; other: string }> = {
        pending_requests: { lesson: lessonRequest, other: boardingRequest },
        // The fixture's lesson (booking3) and boarding stay (booking4).
        bookings: { lesson: FIXTURE_IDS.booking3Id, other: FIXTURE_IDS.booking4Id },
      };
      const whole = `lesson_address_line1 = 'x', lesson_address_city = 'c',
                     lesson_address_state = 's', lesson_address_zip = 'z'`;
      for (const table of TABLES) {
        const { lesson, other } = rows[table];
        const [wholeCheck, lessonCheck] = checksOf(table) as [string, string];
        await client.query(`UPDATE ${table} SET lesson_setting = 'home' WHERE id = $1`, [lesson]);
        const cases: { name: string; check: string; sql: string; id: string; before?: string }[] = [
          { name: '(i) a place on a boarding row', check: lessonCheck, sql: whole, id: other },
          {
            name: '(ii) a city with no line 1',
            check: wholeCheck,
            sql: `lesson_address_line1 = NULL, lesson_address_city = 'c'`,
            id: lesson,
          },
          {
            name: '(iii) a place on a lesson with no setting',
            check: lessonCheck,
            sql: whole,
            id: lesson,
            before: `UPDATE ${table} SET lesson_setting = NULL WHERE id = $1`,
          },
        ];
        for (const c of cases) {
          if (c.before !== undefined) await client.query(c.before, [c.id]);
          const update = `UPDATE ${table} SET ${c.sql} WHERE id = $1`;
          assert.equal(await sqlstateOf(client, update, [c.id]), '23514', `${table} ${c.name}`);
          await client.query('SAVEPOINT dropped');
          await client.query(`ALTER TABLE ${table} DROP CONSTRAINT ${c.check}`);
          assert.equal(await constraintExists(client, c.check), false, 'the drop did not land');
          assert.equal(await sqlstateOf(client, update, [c.id]), null, `${table} ${c.name} without ${c.check}`);
          await client.query('ROLLBACK TO SAVEPOINT dropped');
          assert.equal(await constraintExists(client, c.check), true);
          await client.query(`UPDATE ${table} SET lesson_setting = 'home' WHERE id = $1`, [lesson]);
        }
        // Line 1 with no city passes the database: which parts a place needs is the route's.
        assert.equal(
          await sqlstateOf(client, `UPDATE ${table} SET lesson_address_line1 = 'Wilson Park' WHERE id = $1`, [lesson]),
          null,
          `${table}: line 1 alone`,
        );
      }
    });
  },
);
