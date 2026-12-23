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
import { FIXTURE_IDS } from './_fixture.js';
import { SKIP_WHEN_NO_DB, registerFixtureHooks } from './_harness.js';
import {
  RS91_M591,
  RS91_M592,
  headerReverse,
  reverseDropsColumns,
  stepBytes,
  withCommittedPhoto,
} from './_stepReverse.js';

/**
 * S3's own steps test for its group `rs91` (O-ANNOUNCE-FIXES, Revision 3.10b item 3A, P-S3-10; the
 * shape of rs12's B21 and rs13's P-S2-2). M5.91 adds `media_purpose`'s 'announcement-image' in its
 * own bracket; M5.92 re-forms the shared owner CHECK with both no-owner purposes, adds the photo's
 * own CHECK, and gives `announcements` its photo and its own time.
 *
 * M5.91 is not replayed here: the test database is born from schema.sql, which already holds the
 * value, so `ADD VALUE` fails (42710); Postgres has no `DROP VALUE` to undo it first; and the step's
 * own `BEGIN … COMMIT` would commit into the shared test database. rs12 met the same wall with
 * M5.43 and M5.44 and pinned their headers and their enums' order instead; (a) and (b) do the same.
 * The migration rehearsal runs M5.91 bare, as the runner does (P-S3-5).
 *
 * M5.92 is replayed in one transaction rolled back:
 *
 *   born from schema.sql (nothing later than M5.92 to undo) → a photo row, a post showing it and
 *   an Event post with its own time planted → M5.92's reverse, read from its header
 *   (`_stepReverse.ts`): the photo row gone, the posts kept, schema.sql's structure less the
 *   reverse's columns → there a no-owner photo row is refused, and the rows that can exist are
 *   written → M5.92's bytes, as production receives them: schema.sql's structure, born's
 *   fingerprint (`scripts/db/fingerprint.sql`) and both tables' shapes, the rows standing →
 *   the reverse again: the base's fingerprint, object for object.
 *
 * One announcement photo is COMMITTED before the transaction, as a test or a seed could leave one
 * (`withCommittedPhoto`): the reverse's DELETE meets it inside the transaction, and the rollback
 * keeps it (the committed counts before and after are equal). Never `db:introspect` (it reads
 * `.env`, which is production). No arm reads the clock: every time here is a fixed instant.
 */

registerFixtureHooks();

/**
 * The group this file is the steps test of, named here as a literal: the landing kit refuses a
 * target whose `test/contracts/<group>-steps.test.ts` does not name its group
 * (`announce-branch/landing-s3/land-s3b.sh`). Its two file names are `_stepReverse.ts`'s.
 */
const GROUP = 'rs91';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCHEMA_PATH = path.join(REPO_ROOT, '.claude', 'backend', 'schema.sql');
const FINGERPRINT_PATH = path.join(REPO_ROOT, 'scripts', 'db', 'fingerprint.sql');

/** M5.92's objects as the catalog prints them: the born form, one literal line each. */
const BORN_MEDIA = [
  "media_assets_announcement_image_check: CHECK (((purpose <> 'announcement-image'::media_purpose) OR ((created_by = 'staff'::sender_kind) AND (kind = 'image'::media_kind) AND (dog_id IS NULL) AND (report_id IS NULL) AND (class_meeting_id IS NULL))))",
  "media_assets_owner_purpose_check: CHECK (((owner_id IS NULL) = (purpose = ANY (ARRAY['class-week'::media_purpose, 'announcement-image'::media_purpose]))))",
];
const BORN_ANNOUNCEMENTS = [
  'CREATE INDEX announcements_image_media_idx ON public.announcements USING btree (image_media_id) WHERE (image_media_id IS NOT NULL)',
  'announcements_image_media_id_fkey: FOREIGN KEY (image_media_id) REFERENCES media_assets(id) ON DELETE SET NULL',
  "announcements_starts_check: CHECK (((starts_at IS NULL) OR ((category = 'event'::announcement_category) AND (event_id IS NULL))))",
];
const isOurMediaLine = (line: string): boolean =>
  line.startsWith('media_assets_owner_purpose_check:') ||
  line.startsWith('media_assets_announcement_image_check:');
const isOurAnnouncementsLine = (line: string): boolean =>
  line.startsWith('announcements_starts_check:') ||
  line.startsWith('announcements_image_media_id_fkey:') ||
  line.includes(' announcements_image_media_idx ');

/** An instant, never the clock. */
const EVENT_STARTS = '2027-01-30T22:00:00Z';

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

/** The table as the catalog holds it: columns, constraints, indexes, triggers, comment, grants (rs13's). */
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

/** schema.sql's structure less the columns M5.92's reverse drops from `announcements`: the base M5.92 meets. */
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

/** An announcement photo as the upload arm writes it: staff, an image, no owner, no link. */
const PHOTO_AS_THE_ARM_WRITES_IT = `
  INSERT INTO media_assets (owner_id, kind, purpose, object_key, content_type, bytes, created_by)
  VALUES (NULL, 'image', 'announcement-image', 'announcement-image/staff-x/p.jpg', 'image/jpeg', 1, 'staff')
  RETURNING id`;

async function photoRows(client: pg.Client): Promise<number> {
  const { rows } = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM media_assets WHERE purpose::text = 'announcement-image'`,
  );
  return rows[0]?.n ?? -1;
}

async function idsStanding(client: pg.Client, table: 'announcements' | 'media_assets', ids: string[]): Promise<string[]> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM ${table} WHERE id = ANY($1::uuid[]) ORDER BY id`,
    [ids],
  );
  return rows.map((r) => r.id);
}

test(
  "P-S3-10 (a) M5.91 runs outside the runner's transaction, in its own bracket, adding its one value; M5.92 inside it, no directive, no census, its lock timeout on its own line; M5.92's header writes its reverse",
  () => {
    const m591 = parseStep(RS91_M591, stepBytes(GROUP, RS91_M591));
    assert.ok(m591.ok, m591.ok ? '' : m591.reason);
    assert.equal(m591.step.stepId, 'M5.91');
    assert.deepEqual([...m591.step.directives], ['no-transaction']);
    const sql = m591.step.sql
      .split('\n')
      .filter((l) => !l.startsWith('--') && l.trim() !== '')
      .join('\n');
    assert.equal(
      sql,
      "BEGIN;\nALTER TYPE media_purpose ADD VALUE 'announcement-image';\nCOMMIT;",
      'M5.91 adds its one value and nothing else',
    );

    // P-S3-9 (3): the rewritten header still parses, with no directive.
    const m592 = parseStep(RS91_M592, stepBytes(GROUP, RS91_M592));
    assert.ok(m592.ok, m592.ok ? '' : m592.reason);
    assert.equal(m592.step.stepId, 'M5.92');
    assert.equal(m592.step.directives.size, 0);
    assert.deepEqual(m592.step.censusEmpty, []);
    assert.match(m592.step.sql, /^SET LOCAL lock_timeout = '5s';$/m);

    assert.notEqual(headerReverse(GROUP, RS91_M592), '', "M5.92's header writes its reverse in the block form");
  },
);

test(
  "P-S3-10 (b) media_purpose's labels end ['class-week', 'announcement-image']: M5.91's value, appended after the first lander's",
  SKIP_WHEN_NO_DB,
  async () => {
    await inRolledBackTx(async (client) => {
      const { rows } = await client.query<{ label: string }>(
        `SELECT e.enumlabel AS label FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
          WHERE t.typname = 'media_purpose' ORDER BY e.enumsortorder`,
      );
      assert.deepEqual(
        rows.map((r) => r.label).slice(-2),
        ['class-week', 'announcement-image'],
      );
    });
  },
);

test(
  "P-S3-10 (c) M5.92 on the database it meets, in one rolled-back transaction: born is schema.sql's; its header's reverse deletes the photo row, keeps the posts and gives schema.sql's structure less its columns; there a no-owner photo is refused; M5.92's bytes give born's fingerprint and shapes, the rows standing; the reverse again gives the base",
  SKIP_WHEN_NO_DB,
  async (t) => {
    const counts = await withCommittedPhoto(() =>
      inRolledBackTx(async (client) => {
        // 1. Born: schema.sql's structure, nothing later than M5.92 to undo.
        assert.deepEqual(await differencesFrom(client, schemaStructure()), [], 'born from schema.sql');
        const born = await fingerprint(client);
        const bornAnnouncements = await tableShape(client, 'announcements');
        const bornMedia = await tableShape(client, 'media_assets');
        assert.deepEqual(bornMedia.filter(isOurMediaLine).sort(), [...BORN_MEDIA].sort(), 'media_assets as born');
        assert.deepEqual(
          bornAnnouncements.filter(isOurAnnouncementsLine).sort(),
          [...BORN_ANNOUNCEMENTS].sort(),
          'announcements as born',
        );

        // 2. What a revert meets: a photo row, a live General post showing it, an Event post with its own time.
        const photo = (await client.query<{ id: string }>(PHOTO_AS_THE_ARM_WRITES_IT)).rows[0]?.id as string;
        const general = (
          await client.query<{ id: string }>(
            `INSERT INTO announcements (category, title, image_media_id) VALUES ('team', 'Pool party Saturday', $1)
             RETURNING id`,
            [photo],
          )
        ).rows[0]?.id as string;
        const event = (
          await client.query<{ id: string }>(
            `INSERT INTO announcements (category, title, starts_at) VALUES ('event', 'Puppy social', $1) RETURNING id`,
            [EVENT_STARTS],
          )
        ).rows[0]?.id as string;
        assert.ok((await photoRows(client)) >= 1, 'a photo row is planted');

        const reverse = headerReverse(GROUP, RS91_M592);
        await client.query(reverse);
        assert.equal(await photoRows(client), 0, "the photo row is gone (the header's DELETE)");
        assert.deepEqual(await idsStanding(client, 'announcements', [general, event]), [general, event].sort(), 'both posts remain');
        const dropped = reverseDropsColumns(reverse, 'announcements');
        assert.deepEqual(
          await differencesFrom(client, baseStructure(dropped)),
          [],
          "schema.sql's structure less the reverse's columns",
        );
        const base = await fingerprint(client);
        assert.notDeepEqual(base, born);
        assert.deepEqual(
          (await tableShape(client, 'media_assets')).filter(isOurMediaLine),
          ["media_assets_owner_purpose_check: CHECK (((owner_id IS NULL) = (purpose = 'class-week'::media_purpose)))"],
          "the shared CHECK lists 'class-week' alone, and our CHECK is gone",
        );
        assert.deepEqual(
          (await tableShape(client, 'announcements')).filter(isOurAnnouncementsLine),
          [],
          'the index, the foreign key and the starts CHECK are gone',
        );

        // 3. The database M5.92 meets: a no-owner photo row is refused there, so none exists when M5.92 runs;
        // the rows that can exist are written.
        assert.deepEqual(
          await refusedBy(client, PHOTO_AS_THE_ARM_WRITES_IT),
          { constraint: 'media_assets_owner_purpose_check', code: '23514' },
          'a no-owner photo row before M5.92',
        );
        const week = (
          await client.query<{ id: string }>(
            'SELECT id FROM class_meetings WHERE cohort_id = $1 ORDER BY starts_at LIMIT 1',
            [FIXTURE_IDS.cohortPuppyId],
          )
        ).rows[0]?.id;
        assert.ok(week !== undefined, 'a fixture week');
        const classFile = (
          await client.query<{ id: string }>(
            `INSERT INTO media_assets (owner_id, kind, purpose, object_key, content_type, bytes, created_by, class_meeting_id)
             VALUES (NULL, 'image', 'class-week', 'class-week/staff-x/a.jpg', 'image/jpeg', 1, 'staff', $1) RETURNING id`,
            [week],
          )
        ).rows[0]?.id as string;
        const dogPhoto = (
          await client.query<{ id: string }>(
            `INSERT INTO media_assets (owner_id, dog_id, kind, purpose, object_key, content_type, bytes, created_by)
             VALUES ($1, $2, 'image', 'dog-profile', 'dog-profile/owner-x/b.jpg', 'image/jpeg', 1, 'owner') RETURNING id`,
            [FIXTURE_IDS.ownerId, FIXTURE_IDS.dog1Id],
          )
        ).rows[0]?.id as string;

        // 4. M5.92's bytes, as production receives them.
        await client.query(stepBytes(GROUP, RS91_M592).toString('utf8'));
        assert.deepEqual(await differencesFrom(client, schemaStructure()), [], "schema.sql's structure");
        assert.deepEqual(await fingerprint(client), born, 'the database as born from schema.sql, every object');
        assert.deepEqual(await tableShape(client, 'announcements'), bornAnnouncements, 'announcements as born');
        assert.deepEqual(await tableShape(client, 'media_assets'), bornMedia, 'media_assets as born');
        assert.deepEqual(await idsStanding(client, 'media_assets', [classFile, dogPhoto]), [classFile, dogPhoto].sort(), 'the media rows stand');
        assert.deepEqual(await idsStanding(client, 'announcements', [general, event]), [general, event].sort(), 'the posts stand');
        assert.equal(await refusedBy(client, PHOTO_AS_THE_ARM_WRITES_IT), undefined, 'a photo row as the arm writes it');
        assert.deepEqual(
          await refusedBy(client, `UPDATE announcements SET starts_at = $1 WHERE id = $2`, [EVENT_STARTS, general]),
          { constraint: 'announcements_starts_check', code: '23514' },
          'its own time on a General post',
        );

        // 5. The reverse again: the base, object for object.
        await client.query(reverse);
        assert.deepEqual(await fingerprint(client), base, "step 2's fingerprint, object for object");
      }),
    );
    assert.equal(counts.after, counts.before, 'the replay rolled back: the committed photo stands');
    t.diagnostic(`announcement-image rows committed: before ${counts.before}, after ${counts.after}`);
  },
);
