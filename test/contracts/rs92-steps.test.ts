import assert from 'node:assert/strict';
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
import { SKIP_WHEN_NO_DB, registerFixtureHooks } from './_harness.js';
import { headerReverse, reverseDropsColumns, stepBytes } from './_stepReverse.js';

/**
 * S7's own steps test for its group `rs92` (O-ANNOUNCE-FIXES, her item 127, reading (A); design
 * `designs/o-announce-fixes.md` §6A migration M-d and §13 P-S7-4, Revision 3.10b; the shape of rs15's
 * P-S3-10). M5.93 gives `announcements` a place of the staff's own (`place text`) and its CHECK
 * (`announcements_place_check`: NULL, or 1-60 characters).
 *
 * M5.93 is replayed in one transaction rolled back:
 *
 *   born from schema.sql (nothing later than M5.93 to undo) → a post with a place and one without
 *   planted → M5.93's reverse, read from its header (`_stepReverse.ts`): the posts kept, schema.sql's
 *   structure less the reverse's column, the CHECK gone → M5.93's bytes, as production receives them:
 *   schema.sql's structure; there the CHECK refuses a 61-character place and an empty one (23514 naming
 *   `announcements_place_check`, P-S7-4) and takes 60; born's fingerprint (`scripts/db/fingerprint.sql`)
 *   and shape, the posts standing → the reverse again: the base's fingerprint, object for object → the
 *   bytes again: born's.
 *
 * One announcement with a place is COMMITTED before the transaction, as a test or a seed could leave
 * one: the reverse drops its column inside the transaction, and the rollback keeps it, place and all
 * (its place read on a connection of its own before and after is the same). The migration rehearsal
 * (`scripts/migrate-rehearse.sh`, and `--leave-out` M5.93) is the orchestrator's, not this file's.
 * Never `db:introspect` (it reads `.env`, which is production). No arm reads the clock.
 */

registerFixtureHooks();

/**
 * The group this file is the steps test of, named here as a literal: the landing kit refuses a target
 * whose `test/contracts/<group>-steps.test.ts` does not name its group. Both labels are proposals: main
 * names the group and the M5 number at landing and renames this file, the step and these two lines then.
 */
const GROUP = 'rs92';
const M593 = 'M5.93_announcement_place.sql';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCHEMA_PATH = path.join(REPO_ROOT, '.claude', 'backend', 'schema.sql');
const FINGERPRINT_PATH = path.join(REPO_ROOT, 'scripts', 'db', 'fingerprint.sql');

/** §6A's migration, verbatim (whitespace aside). */
const NOTE_SQL =
  "SET LOCAL lock_timeout = '5s'; ALTER TABLE announcements ADD COLUMN place text, ADD CONSTRAINT announcements_place_check CHECK (place IS NULL OR char_length(place) BETWEEN 1 AND 60);";
/** §6A's reverse, verbatim. */
const NOTE_REVERSE = 'ALTER TABLE announcements DROP COLUMN place;';

/** M5.93's objects as the catalog prints them: the born form, one literal line each. */
const BORN_PLACE = [
  'announcements_place_check: CHECK (((place IS NULL) OR ((char_length(place) >= 1) AND (char_length(place) <= 60))))',
  'column place text null=YES default=',
];
const isOurLine = (line: string): boolean =>
  line.startsWith('announcements_place_check:') || line.startsWith('column place ');

const PARK = 'Lake Fayetteville Park';
const PLACE_CHECK_REFUSAL = { constraint: 'announcements_place_check', code: '23514' };

async function onItsOwnConnection<T>(run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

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

/**
 * Runs `replay` with one COMMITTED announcement holding a place, and answers that row's place read on a
 * connection of its own before and after it. The row is removed afterwards.
 */
async function withCommittedPlace(
  replay: () => Promise<void>,
): Promise<{ before: string | null | undefined; after: string | null | undefined }> {
  const placeOf = (id: string) =>
    onItsOwnConnection(async (client) => {
      const { rows } = await client.query<{ place: string | null }>(
        'SELECT place FROM announcements WHERE id = $1',
        [id],
      );
      return rows[0]?.place;
    });
  const id = await onItsOwnConnection(async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO announcements (category, title, place) VALUES ('team', 'Committed walk', $1) RETURNING id`,
      [PARK],
    );
    return rows[0]?.id as string;
  });
  try {
    const before = await placeOf(id);
    await replay();
    const after = await placeOf(id);
    return { before, after };
  } finally {
    await onItsOwnConnection((client) => client.query('DELETE FROM announcements WHERE id = $1', [id]));
  }
}

/** The database's fingerprint, one line per object (`scripts/db/fingerprint.sql`). */
async function fingerprint(client: pg.Client): Promise<string[]> {
  const { rows } = await client.query<{ kind: string; name: string; n: number; md5: string }>(
    fs.readFileSync(FINGERPRINT_PATH, 'utf8'),
  );
  return rows.map((r) => `${r.kind} ${r.name} ${r.n} ${r.md5}`);
}

/** The table as the catalog holds it: columns, constraints, indexes, triggers, comment, grants (rs15's). */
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

/** schema.sql's structure. */
function schemaStructure(): SchemaStructure {
  return parseSchemaStructure(fs.readFileSync(SCHEMA_PATH, 'utf8'));
}

/** schema.sql's structure less the columns M5.93's reverse drops from `announcements`: the base M5.93 meets. */
function baseStructure(dropped: readonly string[]): SchemaStructure {
  assert.notDeepEqual(dropped, [], "the reverse drops announcements' columns");
  const born = schemaStructure();
  const tables = new Map(born.tables);
  const announcements = new Set(tables.get('announcements'));
  for (const column of dropped) {
    assert.ok(announcements.delete(column), `schema.sql gives announcements.${column}`);
  }
  tables.set('announcements', announcements);
  return { tables, enums: born.enums };
}

async function differencesFrom(client: pg.Client, expected: SchemaStructure): Promise<string[]> {
  return structureDifferences(expected, await readDatabaseStructure((text) => client.query(text)));
}

/** What refuses a statement, read inside a savepoint: its constraint and SQLSTATE; `undefined` = accepted. */
async function refusedBy(
  client: pg.Client,
  statement: string,
  params: unknown[] = [],
): Promise<{ constraint: string | undefined; code: string | undefined } | undefined> {
  await client.query('SAVEPOINT attempt');
  try {
    await client.query(statement, params);
    await client.query('RELEASE SAVEPOINT attempt');
    return undefined;
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT attempt');
    const { constraint, code } = err as { constraint?: string; code?: string };
    return { constraint, code };
  }
}

async function placesOf(client: pg.Client, ids: string[]): Promise<Array<[string, string | null]>> {
  const { rows } = await client.query<{ id: string; place: string | null }>(
    'SELECT id, place FROM announcements WHERE id = ANY($1::uuid[]) ORDER BY id',
    [ids],
  );
  return rows.map((r) => [r.id, r.place]);
}

async function idsStanding(client: pg.Client, ids: string[]): Promise<string[]> {
  const { rows } = await client.query<{ id: string }>(
    'SELECT id FROM announcements WHERE id = ANY($1::uuid[]) ORDER BY id',
    [ids],
  );
  return rows.map((r) => r.id);
}

test(
  "rs92 (a) M5.93 runs inside the runner's transaction: no directive, no census, its lock timeout on its own line; its SQL is §6A's, and its header writes §6A's reverse, which drops place alone",
  () => {
    const parsed = parseStep(M593, stepBytes(GROUP, M593));
    assert.ok(parsed.ok, parsed.ok ? '' : parsed.reason);
    assert.equal(parsed.step.stepId, 'M5.93');
    assert.equal(parsed.step.directives.size, 0);
    assert.deepEqual(parsed.step.censusEmpty, []);
    assert.match(parsed.step.sql, /^SET LOCAL lock_timeout = '5s';$/m);
    const sql = parsed.step.sql
      .split('\n')
      .filter((l) => !l.startsWith('--') && l.trim() !== '')
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    assert.equal(sql, NOTE_SQL, "M5.93 is §6A's migration and nothing else");

    const reverse = headerReverse(GROUP, M593);
    assert.equal(reverse.trim(), NOTE_REVERSE, "M5.93's header writes §6A's reverse in the block form");
    assert.deepEqual(reverseDropsColumns(reverse, 'announcements'), ['place']);
  },
);

test(
  "P-S7-4 M5.93 on the database it meets, in one rolled-back transaction: born is schema.sql's; its header's reverse keeps the posts and gives schema.sql's structure less place; M5.93's bytes give schema.sql's structure, where the CHECK refuses a 61-character place (23514 naming announcements_place_check), and born's fingerprint and shape; the reverse again gives the base, the bytes again born",
  SKIP_WHEN_NO_DB,
  async (t) => {
    const committed = await withCommittedPlace(() =>
      inRolledBackTx(async (client) => {
        // 1. Born: schema.sql's structure, nothing later than M5.93 to undo.
        assert.deepEqual(await differencesFrom(client, schemaStructure()), [], 'born from schema.sql');
        const born = await fingerprint(client);
        const bornShape = await tableShape(client, 'announcements');
        assert.deepEqual(bornShape.filter(isOurLine).sort(), [...BORN_PLACE].sort(), 'announcements as born');

        // 2. What a revert meets: a post with a place and one without.
        const insert = async (title: string, place: string | null) =>
          (
            await client.query<{ id: string }>(
              `INSERT INTO announcements (category, title, target_location, place)
               VALUES ('team', $1, 'fayetteville', $2) RETURNING id`,
              [title, place],
            )
          ).rows[0]?.id as string;
        const walk = await insert('Pack walk Saturday 9 AM', PARK);
        const plain = await insert('Holiday hours', null);
        const posts = [walk, plain].sort();

        // 3. The reverse, read from M5.93's header.
        const reverse = headerReverse(GROUP, M593);
        await client.query(reverse);
        assert.deepEqual(await idsStanding(client, posts), posts, 'both posts remain');
        const dropped = reverseDropsColumns(reverse, 'announcements');
        assert.deepEqual(
          await differencesFrom(client, baseStructure(dropped)),
          [],
          "schema.sql's structure less the reverse's column",
        );
        assert.deepEqual(
          (await tableShape(client, 'announcements')).filter(isOurLine),
          [],
          'the column and its CHECK are gone',
        );
        const base = await fingerprint(client);
        assert.notDeepEqual(base, born);

        // 4. M5.93's bytes, as production receives them.
        await client.query(stepBytes(GROUP, M593).toString('utf8'));
        assert.deepEqual(await differencesFrom(client, schemaStructure()), [], "schema.sql's structure");
        // P-S7-4: the CHECK is the floor under the route's 400.
        assert.deepEqual(
          await refusedBy(client, 'UPDATE announcements SET place = $1 WHERE id = $2', ['P'.repeat(61), walk]),
          PLACE_CHECK_REFUSAL,
          'a 61-character place',
        );
        assert.deepEqual(
          await refusedBy(client, 'UPDATE announcements SET place = $1 WHERE id = $2', ['', walk]),
          PLACE_CHECK_REFUSAL,
          'an empty place',
        );
        assert.equal(
          await refusedBy(client, 'UPDATE announcements SET place = $1 WHERE id = $2', ['P'.repeat(60), plain]),
          undefined,
          'a 60-character place',
        );
        assert.deepEqual(await fingerprint(client), born, 'the database as born from schema.sql, every object');
        assert.deepEqual(await tableShape(client, 'announcements'), bornShape, 'announcements as born');
        assert.deepEqual(
          await placesOf(client, [walk]),
          [[walk, null]],
          "the posts stand; a revert lost the walk's place, as the header says",
        );

        // 5. The reverse again: the base, object for object; then the bytes again: born.
        await client.query(reverse);
        assert.deepEqual(await fingerprint(client), base, "step 3's fingerprint, object for object");
        await client.query(stepBytes(GROUP, M593).toString('utf8'));
        assert.deepEqual(await fingerprint(client), born, 'born again');
      }),
    );
    assert.deepEqual(committed, { before: PARK, after: PARK }, 'the replay rolled back: the committed place stands');
    await onItsOwnConnection(async (client) => {
      assert.deepEqual(await differencesFrom(client, schemaStructure()), [], "after the rollback: schema.sql's structure");
    });
    t.diagnostic(`committed place before ${JSON.stringify(committed.before)}, after ${JSON.stringify(committed.after)}`);
  },
);
