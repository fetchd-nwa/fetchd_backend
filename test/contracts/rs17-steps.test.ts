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
import { LOCATIONS, STAFF_SEEN_SCREENS } from '../../src/contracts/wire.js';
import { parseStep } from '../../src/db/migrate.js';
import { FIXTURE_IDS } from './_fixture.js';
import { SKIP_WHEN_NO_DB, registerFixtureHooks } from './_harness.js';
import { headerReverse, reverseDropsColumns, stepBytes } from './_stepReverse.js';

/**
 * O-PORTAL-BADGES' own steps test for its group `rs17` (her #132; designs/o-portal-badges.md §5; the
 * shape of rs15's P-S3-10 (c)). M5.53 gives `bookings` the staffer who made each row and an index on
 * `created_at`, and adds `staff_seen` with every staffer on file marked as having looked just now,
 * one who has left included: a rehire clears `expired_at` on the same row (`staffProvision.ts`), so
 * without a mark every booking since their first day would be new to them.
 *
 * It is replayed in one transaction rolled back: born from schema.sql → a stamped booking, a mark, an
 * expired staffer planted → M5.53's reverse, read from its header (`_stepReverse.ts`): schema.sql's
 * structure less one table and one column, every booking kept → M5.53's bytes, as production receives
 * them: born's fingerprint (`scripts/db/fingerprint.sql`) and shapes, every booking kept and made by
 * no staffer, the marks exactly every staffer's but the school's → the reverse again: the base,
 * object for object.
 */

registerFixtureHooks();

/** The group and the step are proposals: main names both at landing, and renames these with the file. */
const GROUP = 'rs17';
const STEP_ID = 'M5.53';
const STEP_FILE = 'M5.53_staff_seen.sql';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCHEMA_PATH = path.join(REPO_ROOT, '.claude', 'backend', 'schema.sql');
const FINGERPRINT_PATH = path.join(REPO_ROOT, 'scripts', 'db', 'fingerprint.sql');

/** M5.53's objects as the catalog prints them, one literal line each. */
const BORN_STAFF_SEEN = [
  'CREATE UNIQUE INDEX staff_seen_pkey ON public.staff_seen USING btree (staff_id, screen, location)',
  'column location text null=NO default=',
  'column screen text null=NO default=',
  'column seen_at timestamp with time zone null=NO default=now()',
  'column staff_id uuid null=NO default=',
  'staff_seen_location_fkey: FOREIGN KEY (location) REFERENCES locations(slug)',
  'staff_seen_pkey: PRIMARY KEY (staff_id, screen, location)',
  "staff_seen_screen_check: CHECK ((screen = ANY (ARRAY['bookings'::text, 'lodging'::text, 'lessons'::text])))",
  'staff_seen_staff_id_fkey: FOREIGN KEY (staff_id) REFERENCES staff(id) ON DELETE CASCADE',
];
const BORN_BOOKINGS = [
  'CREATE INDEX bookings_created_at_idx ON public.bookings USING btree (created_at)',
  'bookings_made_by_staff_id_fkey: FOREIGN KEY (made_by_staff_id) REFERENCES staff(id) ON DELETE SET NULL',
  'column made_by_staff_id uuid null=YES default=',
];
const isOurBookingsLine = (line: string): boolean =>
  line.includes(' bookings_created_at_idx ') || line.includes('made_by_staff_id');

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

async function lines(client: pg.Client, text: string, params: unknown[] = []): Promise<string[]> {
  const { rows } = await client.query<{ line: string }>(text, params);
  return rows.map((r) => r.line);
}

/** The database's fingerprint, one line per object. */
async function fingerprint(client: pg.Client): Promise<string[]> {
  const { rows } = await client.query<{ kind: string; name: string; n: number; md5: string }>(
    fs.readFileSync(FINGERPRINT_PATH, 'utf8'),
  );
  return rows.map((r) => `${r.kind} ${r.name} ${r.n} ${r.md5}`);
}

/** The table's columns, constraints, indexes and API-role grants as the catalog holds them. */
async function tableShape(client: pg.Client, table: string): Promise<string[]> {
  const shape = await lines(
    client,
    `SELECT 'column ' || column_name || ' ' || data_type || ' null=' || is_nullable || ' default='
            || coalesce(column_default, '') AS line
       FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1
     UNION ALL
     SELECT conname || ': ' || pg_get_constraintdef(oid) FROM pg_constraint
      WHERE conrelid = to_regclass('public.' || $1)
     UNION ALL
     SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = $1
     UNION ALL
     SELECT 'grant ' || grantee || ' ' || privilege_type FROM information_schema.role_table_grants
      WHERE table_schema = 'public' AND table_name = $1 AND grantee IN ('anon', 'authenticated', 'PUBLIC')`,
    [table],
  );
  return shape.sort();
}

function schemaStructure(): SchemaStructure {
  return parseSchemaStructure(fs.readFileSync(SCHEMA_PATH, 'utf8'));
}

/** schema.sql's structure less `staff_seen` and the columns the reverse drops from `bookings`: what M5.53 meets. */
function baseStructure(dropped: readonly string[]): SchemaStructure {
  const born = schemaStructure();
  const tables = new Map(born.tables);
  assert.ok(tables.delete('staff_seen'), 'schema.sql gives staff_seen');
  const bookings = new Set(tables.get('bookings'));
  for (const column of dropped) {
    assert.ok(bookings.delete(column), `schema.sql gives bookings.${column}`);
  }
  tables.set('bookings', bookings);
  return { tables, enums: born.enums };
}

async function differencesFrom(client: pg.Client, expected: SchemaStructure): Promise<string[]> {
  return structureDifferences(expected, await readDatabaseStructure((text) => client.query(text)));
}

/** Every booking whole, less who made it: what neither direction may change. */
const BOOKINGS_BUT_THE_STAMP = `
  SELECT (to_jsonb(b) - 'made_by_staff_id')::text AS line FROM bookings b ORDER BY b.id`;

test("M5.53 (a) runs inside the runner's transaction: its id, no directive, no census, its lock timeout on its own line; its header writes its reverse, which drops the one column", () => {
  const parsed = parseStep(STEP_FILE, stepBytes(GROUP, STEP_FILE));
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.reason);
  assert.equal(parsed.step.stepId, STEP_ID);
  assert.equal(parsed.step.directives.size, 0);
  assert.deepEqual(parsed.step.censusEmpty, []);
  assert.match(parsed.step.sql, /^SET LOCAL lock_timeout = '5s';$/m);
  assert.deepEqual(reverseDropsColumns(headerReverse(GROUP, STEP_FILE), 'bookings'), [
    'made_by_staff_id',
  ]);
});

test(
  "M5.53 (b) on the database it meets, in one rolled-back transaction: its reverse gives schema.sql's structure less its table and column, every booking kept; its bytes give born's fingerprint and shapes, every booking kept and made by no staffer, and a mark at now() for every staffer but the school's row, one who has left too, at each screen and campus; the reverse again gives the base",
  SKIP_WHEN_NO_DB,
  async () => {
    await inRolledBackTx(async (client) => {
      // 1. Born: schema.sql's structure, nothing later than M5.53 to undo.
      assert.deepEqual(
        await differencesFrom(client, schemaStructure()),
        [],
        'born from schema.sql',
      );
      const born = await fingerprint(client);
      const bornSeen = await tableShape(client, 'staff_seen');
      const bornBookings = await tableShape(client, 'bookings');
      assert.deepEqual(
        bornSeen,
        [...BORN_STAFF_SEEN].sort(),
        'staff_seen as born, no API-role grant',
      );
      assert.deepEqual(
        bornBookings.filter(isOurBookingsLine),
        [...BORN_BOOKINGS].sort(),
        'bookings as born',
      );

      // 2. What a revert meets: a stamped booking and a mark. And a staffer who has left.
      await client.query('UPDATE bookings SET made_by_staff_id = $1 WHERE id = $2', [
        FIXTURE_IDS.staffAmberId,
        FIXTURE_IDS.booking1Id,
      ]);
      await client.query(
        `INSERT INTO staff_seen (staff_id, screen, location) VALUES ($1, 'bookings', 'fayetteville')
         ON CONFLICT DO NOTHING`,
        [FIXTURE_IDS.staffAmberId],
      );
      await client.query('UPDATE staff SET expired_at = now() WHERE id = $1', [
        FIXTURE_IDS.staffRachelId,
      ]);
      const bookings = await lines(client, BOOKINGS_BUT_THE_STAMP);
      assert.ok(bookings.length > 0, 'the fixture has bookings');

      const reverse = headerReverse(GROUP, STEP_FILE);
      await client.query(reverse);
      assert.deepEqual(
        await differencesFrom(client, baseStructure(reverseDropsColumns(reverse, 'bookings'))),
        [],
        "schema.sql's structure less M5.53's table and column",
      );
      const base = await fingerprint(client);
      assert.notDeepEqual(base, born);
      assert.deepEqual(
        (await tableShape(client, 'bookings')).filter(isOurBookingsLine),
        [],
        'its three are gone',
      );
      assert.deepEqual(
        await lines(client, BOOKINGS_BUT_THE_STAMP),
        bookings,
        'every booking as it stood',
      );

      // 3. M5.53's bytes, as production receives them.
      await client.query(stepBytes(GROUP, STEP_FILE).toString('utf8'));
      assert.deepEqual(
        await differencesFrom(client, schemaStructure()),
        [],
        "schema.sql's structure",
      );
      assert.deepEqual(
        await fingerprint(client),
        born,
        'the database as born from schema.sql, every object',
      );
      assert.deepEqual(await tableShape(client, 'staff_seen'), bornSeen, 'staff_seen as born');
      assert.deepEqual(await tableShape(client, 'bookings'), bornBookings, 'bookings as born');
      assert.deepEqual(
        await lines(client, BOOKINGS_BUT_THE_STAMP),
        bookings,
        'every booking as it stood',
      );
      assert.deepEqual(
        await lines(client, 'SELECT id AS line FROM bookings WHERE made_by_staff_id IS NOT NULL'),
        [],
        'no row on file is stamped',
      );

      // Every staffer × screen × campus, at the step's now(): Rachel too, who left and may be rehired
      // on this row; not the school's row.
      const marked = [
        FIXTURE_IDS.staffAmberId,
        FIXTURE_IDS.staffDonavanId,
        FIXTURE_IDS.staffRachelId,
        FIXTURE_IDS.staffShanthiId,
      ];
      assert.deepEqual(
        await lines(
          client,
          `SELECT staff_id || ' ' || screen || ' ' || location || CASE WHEN seen_at = now() THEN '' ELSE ' not now()' END
                  AS line FROM staff_seen ORDER BY 1`,
        ),
        marked
          .flatMap((id) =>
            STAFF_SEEN_SCREENS.flatMap((s) => LOCATIONS.map((l) => `${id} ${s} ${l}`)),
          )
          .sort(),
      );
      assert.equal(
        (await lines(client, 'SELECT id AS line FROM staff WHERE is_system_account')).length,
        1,
        "the school's own row was there to be left out",
      );

      // 4. The reverse again: the base, object for object.
      await client.query(reverse);
      assert.deepEqual(await fingerprint(client), base, "step 2's fingerprint, object for object");
    });
  },
);
