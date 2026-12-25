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
import { SKIP_WHEN_NO_DB, registerFixtureHooks } from './_harness.js';
import { RS15, RS15_M551, headerReverse, reverseDropsColumns, withCommittedPhoto } from './_stepReverse.js';

/**
 * P-S2-2 and the step itself (items 115-121; design `designs/o-announce-fixes.md` §5.2, M-a): M5.46
 * gives `announcements` its Type, links, classes, event and package, with six CHECKs and the
 * event's FK. The step's bytes are replayed on a database holding announcements of every kind on
 * file, including the shapes only a pre-S2 write could leave (a button beside an open sign-up, a
 * button on Urgent, a button beside a closed list), in one transaction rolled back:
 *
 *   born from schema.sql → the reverse step → the base (the structure check: schema.sql's less
 *   the five columns) → rows planted → the step → schema.sql's structure exactly AND the whole
 *   database's fingerprint (`scripts/db/fingerprint.sql`: every table's columns, constraints,
 *   indexes, triggers and comment, every enum, view and function) equal to the one born from
 *   schema.sql → every row on file passes and reads none → the CHECKs refuse what §5.1 and §5.4
 *   name → the reverse step → the base again, fingerprint for fingerprint.
 *
 * Never `db:introspect` (it reads `.env`, which is production).
 */

registerFixtureHooks();

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const STEP = 'M5.46_announcement_actions.sql';
const STEP_PATH = path.join(REPO_ROOT, 'migrations', 'rs13', STEP);
const SCHEMA_PATH = path.join(REPO_ROOT, '.claude', 'backend', 'schema.sql');
const FINGERPRINT_PATH = path.join(REPO_ROOT, 'scripts', 'db', 'fingerprint.sql');

const NEW_COLUMNS = ['subtype', 'links', 'cohort_ids', 'event_id', 'offer_package_key'];

/** The step's reverse, as its header gives it. */
const REVERSE = `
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

/**
 * The later step that changes `announcements`, undone first, so this step is replayed onto the
 * database it met: O-ANNOUNCE-FIXES S3's M5.51 (`migrations/rs15/`), by the Rev. its header writes,
 * read through `_stepReverse.ts` (Revision 3.10b item 3.2, P-S3-9): every announcement photo row
 * deleted, its two columns gone, and with them its CHECK and index; the shared media owner CHECK
 * put back to `'class-week'` alone. Without it, this step's REVERSE drops `event_id` and with it
 * M5.51's `announcements_starts_check`, which this step does not add back. M5.50's enum value has
 * no reverse and touches nothing here. The columns it drops are read from the same reverse.
 */
const LATER_REVERSE = headerReverse(RS15, RS15_M551);
const LATER_COLUMNS = reverseDropsColumns(LATER_REVERSE, 'announcements');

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

/** The database's fingerprint, one line per object (`scripts/db/fingerprint.sql`). */
async function fingerprint(client: pg.Client): Promise<string[]> {
  const { rows } = await client.query<{ kind: string; name: string; n: number; md5: string }>(
    fs.readFileSync(FINGERPRINT_PATH, 'utf8'),
  );
  return rows.map((r) => `${r.kind} ${r.name} ${r.n} ${r.md5}`);
}

/** The table as the catalog holds it: columns, constraints, indexes, triggers, comment, grants. */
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

/** schema.sql's structure as this step left it: less the later step's columns (LATER_REVERSE). */
function schemaStructure(): SchemaStructure {
  const born = parseSchemaStructure(fs.readFileSync(SCHEMA_PATH, 'utf8'));
  const tables = new Map(born.tables);
  const announcements = new Set(tables.get('announcements'));
  for (const column of LATER_COLUMNS) {
    assert.ok(announcements.delete(column), `schema.sql gives announcements.${column}`);
  }
  tables.set('announcements', announcements);
  return { tables, enums: born.enums };
}

/** schema.sql's structure less this step's five columns: the base the step runs on. */
function baseStructure(): SchemaStructure {
  const born = schemaStructure();
  const tables = new Map(born.tables);
  const announcements = new Set(tables.get('announcements'));
  for (const column of NEW_COLUMNS) {
    assert.ok(announcements.delete(column), `schema.sql gives announcements.${column}`);
  }
  tables.set('announcements', announcements);
  return { tables, enums: born.enums };
}

async function differencesFrom(client: pg.Client, expected: SchemaStructure): Promise<string[]> {
  return structureDifferences(expected, await readDatabaseStructure((text) => client.query(text)));
}

/** What refuses a statement, read inside a savepoint: its constraint (or SQLSTATE); `undefined` = accepted. */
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

function checkFailure(constraint: string): { constraint: string; code: string } {
  return { constraint, code: '23514' };
}

test("P-S3-9 (2) the later step's columns, read from its header's reverse, are not empty, and each is a column of announcements in schema.sql", () => {
  assert.notDeepEqual(LATER_COLUMNS, [], "the later step's reverse drops announcements' columns");
  const announcements = parseSchemaStructure(fs.readFileSync(SCHEMA_PATH, 'utf8')).tables.get('announcements');
  for (const column of LATER_COLUMNS) {
    assert.ok(announcements?.has(column), `schema.sql gives announcements.${column}`);
  }
});

test("M5.46 runs inside the runner's transaction (no header directive) and names itself", () => {
  const parsed = parseStep(STEP, fs.readFileSync(STEP_PATH));
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.reason);
  assert.equal(parsed.step.stepId, 'M5.46');
  assert.equal(parsed.step.directives.size, 0);
  assert.deepEqual(parsed.step.censusEmpty, []);
});

test(
  "P-S2-2 M5.46 on a database holding announcements of every kind on file gives schema.sql's database exactly (fingerprint for fingerprint); every row passes and reads none; the CHECKs refuse two actions and an open sign-up beside an event or classes, and accept a closed one; the reverse gives back the base",
  SKIP_WHEN_NO_DB,
  async (t) => {
    // One announcement photo committed beforehand, as a test or a seed could leave one: the reverse's
    // DELETE meets it inside the transaction, and the rollback keeps it.
    const counts = await withCommittedPhoto(() => inRolledBackTx(async (client) => {
      // What a revert of the later step meets (P-S3-9 (1)): an announcement photo as the upload arm
      // writes it (staff, no owner, an image) and a live post that shows it.
      const photo = await client.query<{ id: string }>(
        `INSERT INTO media_assets (owner_id, kind, purpose, object_key, content_type, bytes, created_by)
         VALUES (NULL, 'image', 'announcement-image', 'announcement-image/staff-x/p.jpg', 'image/jpeg', 1, 'staff')
         RETURNING id`,
      );
      await client.query(
        `INSERT INTO announcements (category, title, image_media_id) VALUES ('team', 'Pool party Saturday', $1)`,
        [photo.rows[0]?.id],
      );

      // The database as this step left it: the later step undone (LATER_REVERSE).
      await client.query(LATER_REVERSE);
      const { rows: photos } = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM media_assets WHERE purpose::text = 'announcement-image'`,
      );
      assert.deepEqual(photos, [{ n: 0 }], "the later step's reverse deletes every photo row first");
      const born = await fingerprint(client);
      const bornShape = await tableShape(client, 'announcements');
      assert.deepEqual(await differencesFrom(client, schemaStructure()), [], 'born from schema.sql');
      for (const column of NEW_COLUMNS) {
        assert.ok(
          bornShape.some((line) => line.startsWith(`column ${column} `)),
          `schema.sql gives announcements.${column}`,
        );
      }

      // The base: this step's reverse.
      await client.query(REVERSE);
      assert.deepEqual(await differencesFrom(client, baseStructure()), [], 'the reverse gives the base');
      const base = await fingerprint(client);
      assert.notDeepEqual(base, born);

      // Rows of every kind on file, beside the fixture's four; the last three only a pre-S2
      // write could leave.
      const planted = {
        team: randomUUID(),
        classRoute: randomUUID(),
        report: randomUUID(),
        urgentRemoved: randomUUID(),
        event: randomUUID(),
        promo: randomUUID(),
        buttonAndOpenList: randomUUID(),
        urgentButton: randomUUID(),
        classButtonClosedList: randomUUID(),
      };
      const insert = (columns: string, values: string, id: string) =>
        client.query(`INSERT INTO announcements (id, ${columns}) VALUES ($1, ${values})`, [id]);
      await insert(`category, title, is_pinned`, `'team', 'Holiday hours', true`, planted.team);
      await insert(
        `category, title, cta_label, cta_kind, cta_target, target_location`,
        `'class', 'Group Manners 1', 'See dates', 'route', '/classes/manners-1', 'fayetteville'`,
        planted.classRoute,
      );
      await insert(
        `category, title, deep_link_path`,
        `'report', 'A report card is ready', '/reports/latest'`,
        planted.report,
      );
      await insert(`category, title, expired_at`, `'urgent', 'Closed Fri 11 Dec (ice)', now()`, planted.urgentRemoved);
      await insert(`category, title, target_location`, `'event', 'Puppy social Saturday', 'bentonville'`, planted.event);
      await insert(
        `category, title, cta_label, cta_kind, cta_target, target_location`,
        `'promo', '10 days of school', 'Buy', 'external', 'https://example.com/pack', 'fayetteville'`,
        planted.promo,
      );
      await insert(
        `category, title, cta_label, cta_kind, cta_target, signup_state, signup_capacity`,
        `'event', 'Yappy Hour', 'Read more', 'external', 'https://example.com/yappy', 'open', 20`,
        planted.buttonAndOpenList,
      );
      await insert(
        `category, title, cta_label, cta_kind, cta_target`,
        `'urgent', 'Closed today', 'Read more', 'external', 'https://example.com/closed'`,
        planted.urgentButton,
      );
      await insert(
        `category, title, cta_label, cta_kind, cta_target, signup_state`,
        `'class', 'Group Manners 2', 'Enroll', 'enroll', 'manners-2', 'closed'`,
        planted.classButtonClosedList,
      );
      const { rows: counted } = await client.query<{ n: string }>(`SELECT count(*)::text AS n FROM announcements`);
      assert.ok(Number(counted[0]?.n) >= 13, `rows on file: ${counted[0]?.n}`);

      // The step, as production receives it.
      await client.query(fs.readFileSync(STEP_PATH, 'utf8'));

      assert.deepEqual(await differencesFrom(client, schemaStructure()), [], "schema.sql's structure");
      assert.deepEqual(await fingerprint(client), born, "the database as born from schema.sql, every object");
      assert.deepEqual(await tableShape(client, 'announcements'), bornShape, 'announcements as born');

      const { rows: states } = await client.query<{
        subtype: string | null;
        links: unknown;
        cohort_ids: string;
        event_id: string | null;
        offer_package_key: string | null;
        n: string;
      }>(
        `SELECT subtype, links, cohort_ids::text, event_id, offer_package_key, count(*)::text AS n
           FROM announcements GROUP BY 1, 2, 3, 4, 5`,
      );
      assert.deepEqual(
        states.map((s) => [s.subtype, s.links, s.cohort_ids, s.event_id, s.offer_package_key, s.n]),
        [[null, [], '{}', null, null, counted[0]?.n]],
        'every row on file: no Type, no links, no classes, no event, no package',
      );

      // An event and a class to point at, inside the transaction.
      const { rows: ev } = await client.query<{ id: string }>(
        `INSERT INTO events (name, starts_at, duration_minutes, loc_label, loc_address, loc_latitude, loc_longitude)
         VALUES ('Yappy Hour', '2027-01-30T22:00:00Z', 60, 'Fayetteville', '1 Test Rd', 36.08, -94.17) RETURNING id`,
      );
      const eventId = ev[0]?.id as string;
      const { rows: run } = await client.query<{ id: string }>(
        `INSERT INTO cohorts (class_key, location, start_date, weekly_time, weeks, capacity)
         VALUES ('manners-1', 'fayetteville', '2027-02-06T15:00:00Z', '9:00 AM', 6, 8) RETURNING id`,
      );
      const cohortId = run[0]?.id as string;

      const update = (set: string) => `UPDATE announcements SET ${set} WHERE id = $1`;
      const ONE_ACTION = checkFailure('announcements_one_action_check');

      // P-S2-2: an event and a package together are refused (23514, whichever CHECK reads it first).
      const eventAndPackage = await refusedBy(
        client,
        `INSERT INTO announcements (category, title, target_location, event_id, offer_package_key)
         VALUES ('event', 'Two', 'fayetteville', $1, 'day-school-10')`,
        [eventId],
      );
      assert.equal(eventAndPackage?.code, '23514', JSON.stringify(eventAndPackage));
      // Two actions where each kind takes its own: the one-action CHECK.
      assert.deepEqual(
        await refusedBy(client, update(`event_id = '${eventId}'`), [planted.buttonAndOpenList]),
        ONE_ACTION,
        'an event beside a button (and an open list)',
      );
      assert.deepEqual(
        await refusedBy(
          client,
          `INSERT INTO announcements (category, title, cta_label, cta_kind, cta_target, event_id)
           VALUES ('event', 'Two', 'Read more', 'external', 'https://example.com/x', $1)`,
          [eventId],
        ),
        ONE_ACTION,
        'an event beside a button',
      );
      assert.deepEqual(
        await refusedBy(client, update(`cohort_ids = ARRAY['${cohortId}']::uuid[]`), [planted.classRoute]),
        ONE_ACTION,
        'classes beside a button',
      );
      assert.deepEqual(
        await refusedBy(client, update(`offer_package_key = 'day-school-10'`), [planted.promo]),
        ONE_ACTION,
        'a package beside a button',
      );
      // An open sign-up beside an event or classes; a closed one accepted.
      assert.deepEqual(
        await refusedBy(client, update(`signup_state = 'open', event_id = '${eventId}'`), [planted.event]),
        ONE_ACTION,
        'an open sign-up beside an event',
      );
      const plainClass = randomUUID();
      await insert(`category, title`, `'class', 'Group Manners 1'`, plainClass);
      assert.deepEqual(
        await refusedBy(client, update(`signup_state = 'open', cohort_ids = ARRAY['${cohortId}']::uuid[]`), [plainClass]),
        ONE_ACTION,
        'an open sign-up beside classes',
      );
      const closedBesideClasses = randomUUID();
      await insert(`category, title, signup_state`, `'class', 'Group Manners 1', 'closed'`, closedBesideClasses);
      assert.equal(
        await refusedBy(client, update(`cohort_ids = ARRAY['${cohortId}']::uuid[]`), [closedBesideClasses]),
        undefined,
        'classes beside a closed list are accepted',
      );
      assert.equal(
        await refusedBy(client, update(`signup_state = 'closed', event_id = '${eventId}'`), [planted.event]),
        undefined,
        'an event beside a closed list is accepted',
      );
      // A button beside an open sign-up stays the route's rule alone (legacy rows hold it).
      assert.equal(
        await refusedBy(
          client,
          `INSERT INTO announcements (category, title, cta_label, cta_kind, cta_target, signup_state)
           VALUES ('event', 'Legacy pair', 'Read more', 'external', 'https://example.com/x', 'open')`,
        ),
        undefined,
        'a button beside an open sign-up: not the CHECK',
      );

      // The kind CHECKs (each has a route 400 in front).
      assert.deepEqual(await refusedBy(client, update(`subtype = 'closure'`), [planted.classRoute]), checkFailure('announcements_subtype_check'));
      assert.deepEqual(await refusedBy(client, update(`subtype = 'new-class'`), [planted.urgentButton]), checkFailure('announcements_subtype_check'));
      assert.deepEqual(await refusedBy(client, update(`subtype = 'cancelled'`), [planted.team]), checkFailure('announcements_subtype_check'));
      assert.equal(await refusedBy(client, update(`subtype = 'general-update'`), [planted.classRoute]), undefined);
      assert.equal(await refusedBy(client, update(`subtype = 'other'`), [planted.urgentButton]), undefined);
      assert.deepEqual(
        await refusedBy(client, update(`links = '["https://a.example/","https://b.example/","https://c.example/","https://d.example/"]'`), [planted.team]),
        checkFailure('announcements_links_check'),
        'four links',
      );
      assert.deepEqual(
        await refusedBy(client, update(`links = '{"url":"https://a.example/"}'`), [planted.team]),
        checkFailure('announcements_links_check'),
        'links not an array',
      );
      assert.deepEqual(
        await refusedBy(client, update(`links = '["https://a.example/"]'`), [planted.classRoute]),
        checkFailure('announcements_links_check'),
        'links on Class',
      );
      assert.equal(await refusedBy(client, update(`links = '["https://a.example/"]'`), [planted.team]), undefined);
      assert.deepEqual(
        await refusedBy(
          client,
          update(`cohort_ids = ARRAY(SELECT gen_random_uuid() FROM generate_series(1, 11))`),
          [closedBesideClasses],
        ),
        checkFailure('announcements_runs_check'),
        'eleven classes',
      );
      // A fresh Event row (the planted one holds the event by now): its classes meet the kind CHECK.
      const plainEvent = randomUUID();
      await insert(`category, title`, `'event', 'Puppy social'`, plainEvent);
      assert.deepEqual(
        await refusedBy(client, update(`cohort_ids = ARRAY['${cohortId}']::uuid[]`), [plainEvent]),
        checkFailure('announcements_runs_check'),
        'classes on Event',
      );
      assert.deepEqual(
        await refusedBy(client, update(`event_id = '${eventId}'`), [planted.team]),
        checkFailure('announcements_event_check'),
        'an event on General',
      );
      assert.deepEqual(
        await refusedBy(
          client,
          `INSERT INTO announcements (category, title, target_location, offer_package_key) VALUES ('promo', 'Both', NULL, 'day-school-10')`,
        ),
        checkFailure('announcements_offer_check'),
        'a package for both campuses',
      );
      assert.deepEqual(
        await refusedBy(client, update(`offer_package_key = 'day-school-10'`), [planted.team]),
        checkFailure('announcements_offer_check'),
        'a package on General',
      );
      assert.deepEqual(
        await refusedBy(client, update(`event_id = gen_random_uuid()`), [planted.event]),
        { constraint: 'announcements_event_id_fkey', code: '23503' },
        'an event that does not exist',
      );
      // A removed event's row: the link is set null, the row stays.
      const linked = randomUUID();
      await insert(`category, title, event_id`, `'event', 'Linked', '${eventId}'`, linked);
      await client.query(`DELETE FROM events WHERE id = $1`, [eventId]);
      const { rows: unlinked } = await client.query<{ event_id: string | null }>(
        `SELECT event_id FROM announcements WHERE id = $1`,
        [linked],
      );
      assert.deepEqual(unlinked, [{ event_id: null }], 'ON DELETE SET NULL');

      // The reverse step drops the columns; the base again, every object.
      await client.query(REVERSE);
      assert.deepEqual(await differencesFrom(client, baseStructure()), [], 'the reverse gives the base again');
      assert.deepEqual(await fingerprint(client), base, 'the base, fingerprint for fingerprint');
    }));
    assert.equal(counts.after, counts.before, 'the replay rolled back: the committed photo stands');
    t.diagnostic(`announcement-image rows committed: before ${counts.before}, after ${counts.after}`);
  },
);
