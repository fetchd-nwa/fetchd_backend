import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import {
  parseSchemaStructure,
  readDatabaseStructure,
  structureDifferences,
  type SchemaStructure,
} from '../../scripts/schema-structure.js';
import { parseStep } from '../../src/db/migrate.js';
import { FIXTURE_IDS } from './_fixture.js';
import { SKIP_WHEN_NO_DB, registerFixtureHooks } from './_harness.js';

/**
 * SU13 (item 66; designs/o-announce-signup.md §2.6, §4 SU13): M5.42 gives `announcements` its
 * sign-up columns, its author and three CHECKs, and creates `announcement_signups`. The step's
 * bytes are replayed on a database holding announcements of every seeded kind (a pinned Team row,
 * a Class row with a `route` button, a `report` row with its deep link, a removed Urgent row, the
 * fixture's four), in one transaction rolled back:
 *
 *   born from schema.sql → the reverse step → the base (the structure check: schema.sql's less this
 *   step's delta) → rows planted → the step → schema.sql's structure exactly (the structure check,
 *   and every column, constraint, index, trigger, comment and grant of the two tables as born) →
 *   every row reads `none` → one sign-up → the CHECKs refuse → the reverse step → the base again.
 *
 * Since M5.43 (items 115-121) schema.sql is a step further on: its `announcements_one_action_check`
 * reads `signup_state`, so this step's reverse would drop it too. The transaction first undoes
 * M5.43 (its header's reverse), and this step is checked against its own head: schema.sql less
 * M5.43's five columns (`headStructure`), its shapes read there.
 *
 * Never `db:introspect` (it reads `.env`, which is production): the structure is
 * `scripts/schema-structure.ts`, the same check `db:dev:check` runs.
 */

registerFixtureHooks();

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const STEP = 'M5.42_announcement_signups.sql';
const STEP_PATH = path.join(REPO_ROOT, 'migrations', 'rs11', STEP);
const SCHEMA_PATH = path.join(REPO_ROOT, '.claude', 'backend', 'schema.sql');

const NEW_COLUMNS = ['signup_state', 'signup_capacity', 'created_by_staff_id'];

/** M5.43's columns and its reverse (its header's): the later step, undone first. */
const LATER_COLUMNS = ['subtype', 'links', 'cohort_ids', 'event_id', 'offer_package_key'];
const LATER_REVERSE = `
  ALTER TABLE announcements
    DROP CONSTRAINT announcements_one_action_check,
    DROP CONSTRAINT announcements_offer_check,
    DROP CONSTRAINT announcements_event_check,
    DROP CONSTRAINT announcements_runs_check,
    DROP CONSTRAINT announcements_links_check,
    DROP CONSTRAINT announcements_subtype_check,
    DROP COLUMN offer_package_key,
    DROP COLUMN event_id,
    DROP COLUMN cohort_ids,
    DROP COLUMN links,
    DROP COLUMN subtype;
`;

/** The step's reverse, as its header gives it. */
const REVERSE = `
  DROP TABLE announcement_signups;
  ALTER TABLE announcements
    DROP CONSTRAINT announcements_signup_kind_check,
    DROP CONSTRAINT announcements_signup_capacity_check,
    DROP CONSTRAINT announcements_signup_state_check,
    DROP COLUMN created_by_staff_id,
    DROP COLUMN signup_capacity,
    DROP COLUMN signup_state;
`;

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

/** A table as the catalog holds it: columns, constraints, indexes, triggers, comment, grants. */
async function tableShape(client: pg.Client, table: string): Promise<string[]> {
  const { rows } = await client.query<{ line: string }>(
    `SELECT 'column ' || column_name || ' ' || data_type || ' null=' || is_nullable || ' default='
            || coalesce(column_default, '') AS line
       FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1
     UNION ALL
     SELECT conname || ': ' || pg_get_constraintdef(oid) FROM pg_constraint
      WHERE conrelid = to_regclass('public.' || $1)
     UNION ALL
     SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = $1
     UNION ALL
     SELECT pg_get_triggerdef(oid) FROM pg_trigger
      WHERE tgrelid = to_regclass('public.' || $1) AND NOT tgisinternal
     UNION ALL
     SELECT 'comment ' || coalesce(obj_description(to_regclass('public.' || $1), 'pg_class'), '')
     UNION ALL
     SELECT 'grant ' || grantee || ' ' || privilege_type FROM information_schema.role_table_grants
      WHERE table_schema = 'public' AND table_name = $1 AND grantee IN ('anon', 'authenticated', 'PUBLIC')
     ORDER BY 1`,
    [table],
  );
  return rows.map((r) => r.line);
}

/** schema.sql's structure, as `db:dev:check` parses it. */
function schemaStructure(): SchemaStructure {
  return parseSchemaStructure(fs.readFileSync(SCHEMA_PATH, 'utf8'));
}

/** schema.sql's structure less M5.43's columns: this step's head. */
function headStructure(): SchemaStructure {
  const born = schemaStructure();
  const tables = new Map(born.tables);
  const announcements = new Set(tables.get('announcements'));
  for (const column of LATER_COLUMNS) {
    assert.ok(announcements.delete(column), `schema.sql gives announcements.${column}`);
  }
  tables.set('announcements', announcements);
  return { tables, enums: born.enums };
}

/** This step's head less its delta: the base the step runs on. */
function baseStructure(): SchemaStructure {
  const born = headStructure();
  const tables = new Map(born.tables);
  assert.ok(tables.delete('announcement_signups'), 'schema.sql creates announcement_signups');
  const announcements = new Set(tables.get('announcements'));
  for (const column of NEW_COLUMNS) {
    assert.ok(announcements.delete(column), `schema.sql gives announcements.${column}`);
  }
  tables.set('announcements', announcements);
  return { tables, enums: born.enums };
}

async function differencesFrom(client: pg.Client, expected: SchemaStructure): Promise<string[]> {
  return structureDifferences(
    expected,
    await readDatabaseStructure((text) => client.query(text)),
  );
}

/** The constraint a statement is refused by, read inside a savepoint; `undefined` when it is not. */
async function refusedBy(client: pg.Client, statement: string, params: unknown[] = []): Promise<string | undefined> {
  await client.query('SAVEPOINT attempt');
  try {
    await client.query(statement, params);
    await client.query('RELEASE SAVEPOINT attempt');
    return undefined;
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT attempt');
    const { constraint, code } = err as { constraint?: string; code?: string };
    return constraint ?? `sqlstate ${code ?? '?'}`;
  }
}

test("M5.42 runs inside the runner's transaction (no header directive) and names itself", () => {
  const parsed = parseStep(STEP, fs.readFileSync(STEP_PATH));
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.reason);
  assert.equal(parsed.step.stepId, 'M5.42');
  assert.equal(parsed.step.directives.size, 0);
  assert.deepEqual(parsed.step.censusEmpty, []);
});

test(
  "SU13 on a database holding announcements, the step gives schema.sql's structure exactly; every row takes no sign-up; the CHECKs refuse what the routes refuse; the reverse step gives back the base",
  SKIP_WHEN_NO_DB,
  async () => {
    await inRolledBackTx(async (client) => {
      assert.deepEqual(await differencesFrom(client, schemaStructure()), [], 'born from schema.sql');
      // M5.43, the later step, undone: this step's head.
      await client.query(LATER_REVERSE);
      const born = {
        announcements: await tableShape(client, 'announcements'),
        signups: await tableShape(client, 'announcement_signups'),
      };
      assert.deepEqual(await differencesFrom(client, headStructure()), [], "this step's head");
      assert.ok(born.signups.length > 0, 'schema.sql creates the table');

      // The base: this step's reverse.
      await client.query(REVERSE);
      assert.deepEqual(await differencesFrom(client, baseStructure()), [], 'the reverse gives the base');

      // Rows of every seeded kind, beside the fixture's four.
      const planted = {
        team: randomUUID(),
        classRoute: randomUUID(),
        report: randomUUID(),
        urgentRemoved: randomUUID(),
        event: randomUUID(),
      };
      await client.query(
        `INSERT INTO announcements (id, category, title, is_pinned) VALUES ($1, 'team', 'Holiday hours', true)`,
        [planted.team],
      );
      await client.query(
        `INSERT INTO announcements (id, category, title, cta_label, cta_kind, cta_target, target_location)
         VALUES ($1, 'class', 'Group Manners 1', 'See dates', 'route', '/classes/manners-1', 'fayetteville')`,
        [planted.classRoute],
      );
      await client.query(
        `INSERT INTO announcements (id, category, title, deep_link_path)
         VALUES ($1, 'report', 'A report card is ready', '/reports/latest')`,
        [planted.report],
      );
      await client.query(
        `INSERT INTO announcements (id, category, title, expired_at)
         VALUES ($1, 'urgent', 'Closed Fri 11 Dec (ice)', now())`,
        [planted.urgentRemoved],
      );
      await client.query(
        `INSERT INTO announcements (id, category, title, target_location)
         VALUES ($1, 'event', 'Puppy social Saturday', 'bentonville')`,
        [planted.event],
      );
      const { rows: counted } = await client.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM announcements`,
      );
      assert.ok(Number(counted[0]?.n) >= 9, `rows on file: ${counted[0]?.n}`);

      // The step, as production receives it.
      await client.query(fs.readFileSync(STEP_PATH, 'utf8'));

      assert.deepEqual(await differencesFrom(client, headStructure()), [], "this step's head structure");
      assert.deepEqual(await tableShape(client, 'announcements'), born.announcements, 'announcements as born');
      assert.deepEqual(await tableShape(client, 'announcement_signups'), born.signups, 'the sign-up table as born');

      const { rows: states } = await client.query<{
        signup_state: string;
        signup_capacity: number | null;
        created_by_staff_id: string | null;
        n: string;
      }>(
        `SELECT signup_state, signup_capacity, created_by_staff_id, count(*)::text AS n
           FROM announcements GROUP BY 1, 2, 3`,
      );
      assert.deepEqual(
        states.map((s) => [s.signup_state, s.signup_capacity, s.created_by_staff_id]),
        [['none', null, null]],
        'every row on file takes no sign-up, no limit, no author',
      );
      assert.equal(states[0]?.n, counted[0]?.n);

      // One sign-up, on the Event row opened for it.
      await client.query(
        `UPDATE announcements SET signup_state = 'open', signup_capacity = 3 WHERE id = $1`,
        [planted.event],
      );
      await client.query(
        `INSERT INTO announcement_signups (announcement_id, owner_id, dog_id) VALUES ($1, $2, $3)`,
        [planted.event, FIXTURE_IDS.ownerId, FIXTURE_IDS.dog1Id],
      );
      const { rows: signups } = await client.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM announcement_signups WHERE expired_at IS NULL`,
      );
      assert.equal(signups[0]?.n, '1');

      // What the CHECKs and the index refuse.
      const update = (set: string) => `UPDATE announcements SET ${set} WHERE id = $1`;
      assert.equal(
        await refusedBy(client, update(`signup_state = 'open'`), [planted.team]),
        'announcements_signup_kind_check',
        "'open' on a team row",
      );
      assert.equal(
        await refusedBy(client, update(`signup_state = 'closed'`), [planted.report]),
        'announcements_signup_kind_check',
        'a sign-up on the report row',
      );
      assert.equal(
        await refusedBy(
          client,
          `UPDATE announcements SET signup_state = 'open', category = 'class' WHERE id = $1`,
          [planted.team],
        ),
        undefined,
        'a team row made a class may take one',
      );
      assert.equal(
        await refusedBy(
          client,
          `INSERT INTO announcements (category, title, deep_link_path, signup_state)
           VALUES ('class', 'Linked', '/classes/manners-1', 'open')`,
        ),
        'announcements_signup_kind_check',
        'a sign-up on a deep-linked class row',
      );
      assert.equal(
        await refusedBy(client, update(`signup_capacity = 0`), [planted.event]),
        'announcements_signup_capacity_check',
        'capacity 0',
      );
      assert.equal(
        await refusedBy(client, update(`signup_capacity = 501`), [planted.event]),
        'announcements_signup_capacity_check',
        'capacity 501',
      );
      assert.equal(
        await refusedBy(client, update(`signup_capacity = 8`), [planted.classRoute]),
        'announcements_signup_capacity_check',
        'a capacity on a row that takes no sign-up',
      );
      assert.equal(
        await refusedBy(client, update(`signup_state = 'maybe'`), [planted.event]),
        'announcements_signup_state_check',
        "state 'maybe'",
      );
      assert.equal(
        await refusedBy(
          client,
          `INSERT INTO announcement_signups (announcement_id, owner_id, dog_id) VALUES ($1, $2, $3)`,
          [planted.event, FIXTURE_IDS.ownerId, FIXTURE_IDS.dog1Id],
        ),
        'announcement_signups_live_dog_uidx',
        'one dog twice, live',
      );
      assert.equal(
        await refusedBy(
          client,
          `INSERT INTO announcements (category, title, created_by_staff_id) VALUES ('team', 'x', $1)`,
          [randomUUID()],
        ),
        'announcements_created_by_staff_id_fkey',
        'an author who is not staff',
      );

      // The reverse step drops the lists and the columns; the base again.
      await client.query(REVERSE);
      assert.deepEqual(await differencesFrom(client, baseStructure()), [], 'the reverse gives the base again');
    });
  },
);
