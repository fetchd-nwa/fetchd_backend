import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { parseStep } from '../../src/db/migrate.js';
import { FIXTURE_IDS } from './_fixture.js';
import { SKIP_WHEN_NO_DB, registerFixtureHooks } from './_harness.js';
import { RS91, RS91_M592, headerReverse, withCommittedPhoto } from './_stepReverse.js';

/**
 * Item 110 Slice 2's three steps (wire 9.3.0-pre.11;
 * designs/group-class-weeks-110.md R3.3, written as the first lander of DECISIONS 1518; pins B15
 * and B21's header half). M5.43 and M5.44 each add one enum value in their own bracket: their
 * bytes carry `BEGIN … COMMIT`, so a replay would commit into the test database, which already
 * holds both values (`schema.sql`); the migration rehearsal proves them, and here their headers and
 * the enums' order are pinned. M5.45's bytes are replayed onto a database without it, after the
 * reverse its own header writes, in one transaction rolled back: what it leaves is schema.sql's,
 * name for name. B15 runs each CHECK on rows written straight into the tables.
 */

registerFixtureHooks();

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const GROUP = 'rs12';
const STEPS = path.join(REPO_ROOT, 'migrations', GROUP);
const M543 = 'M5.43_media_purpose_class_week.sql';
const M544 = 'M5.44_notification_type_class_meeting_moved.sql';
const M545 = 'M5.45_class_weeks_slice2.sql';
const stepBytes = (name: string): Buffer => fs.readFileSync(path.join(STEPS, name));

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

/** Everything M5.45 makes, each named, in one sorted list. */
async function stepShape(client: pg.Client): Promise<string[]> {
  const columns = await client.query<{ line: string }>(
    `SELECT 'column ' || table_name || '.' || column_name || ' ' || udt_name || ' null=' || is_nullable AS line
       FROM information_schema.columns
      WHERE table_schema = 'public'
        AND ((table_name = 'bookings' AND column_name = 'class_attendance')
          OR (table_name = 'media_assets' AND column_name IN ('class_meeting_id', 'owner_id')))`,
  );
  const constraints = await client.query<{ line: string }>(
    `SELECT 'constraint ' || conname || ': ' || pg_get_constraintdef(oid) AS line FROM pg_constraint
      WHERE conname IN ('bookings_class_attendance_check', 'media_assets_owner_purpose_check',
                        'media_assets_class_week_check', 'media_assets_class_meeting_id_fkey')`,
  );
  const indexes = await client.query<{ line: string }>(
    `SELECT 'index ' || indexdef AS line FROM pg_indexes WHERE indexname = 'media_assets_class_meeting_idx'`,
  );
  const types = await client.query<{ line: string }>(
    `SELECT 'type ' || t.typname || ' ' || string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) AS line
       FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid
      WHERE t.typname = 'class_attendance_mark' GROUP BY t.typname`,
  );
  return [...columns.rows, ...constraints.rows, ...indexes.rows, ...types.rows]
    .map((r) => r.line)
    .sort();
}

/**
 * The later step that changes what M5.45 made, undone first, so M5.45 is replayed onto the database
 * it met (the replay below compares against the shape M5.45 left): O-ANNOUNCE-FIXES S3's M5.92
 * (`migrations/rs91/`, DECISIONS 1518 (2), the second lander), by the Rev. its header writes, read
 * through `_stepReverse.ts` (Revision 3.10b item 3.2, P-S3-9): every announcement photo row deleted,
 * its two `announcements` columns gone, the shared owner CHECK back to `'class-week'` alone and S3's
 * own CHECK gone. M5.91's enum value has no reverse (the enum test below names it). M5.45's own
 * reverse is read the same way, so neither can drift from its file.
 */
const LATER_REVERSE = headerReverse(RS91, RS91_M592);

/**
 * A class row of Allison's at the puppy run's first week. The fixture has none, and the booking
 * gates' triggers ask for a card and vaccines this probe is not about, so it is written past them
 * (the `requests.test.ts` seam), inside the probe's own rolled-back transaction, every key valid.
 */
async function plantClassRow(client: pg.Client): Promise<string> {
  await client.query('SET LOCAL session_replication_role = replica');
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO bookings (owner_id, lead_dog_id, category, status, scheduled_at, duration_minutes, cohort_id, location)
     SELECT $1, $2, 'group-class', 'upcoming', starts_at, 50, cohort_id, location
       FROM class_meetings WHERE cohort_id = $3 ORDER BY starts_at LIMIT 1
     RETURNING id`,
    [FIXTURE_IDS.ownerId, FIXTURE_IDS.dog1Id, FIXTURE_IDS.cohortPuppyId],
  );
  await client.query('SET LOCAL session_replication_role = origin');
  const id = rows[0]?.id;
  assert.ok(id !== undefined, 'a class row');
  return id;
}

/** The constraint a statement trips (23514), or null when it succeeds. */
async function trips(client: pg.Client, statement: string, values: unknown[] = []): Promise<string | null> {
  await client.query('SAVEPOINT probe');
  try {
    await client.query(statement, values);
    await client.query('ROLLBACK TO SAVEPOINT probe');
    return null;
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT probe');
    const { code, constraint } = error as { code?: string; constraint?: string };
    return code === '23514' ? (constraint ?? 'no-constraint') : `error ${code ?? '?'}`;
  }
}

test("B21: M5.43 and M5.44 run outside the runner's transaction, each in its own bracket; M5.45 inside it", () => {
  for (const [name, id, value] of [
    [M543, 'M5.43', "ALTER TYPE media_purpose ADD VALUE 'class-week'"],
    [M544, 'M5.44', "ALTER TYPE notification_type ADD VALUE 'class-meeting-moved'"],
  ] as const) {
    const parsed = parseStep(name, stepBytes(name));
    assert.ok(parsed.ok, parsed.ok ? '' : parsed.reason);
    assert.equal(parsed.step.stepId, id);
    assert.deepEqual([...parsed.step.directives], ['no-transaction']);
    const sql = parsed.step.sql
      .split('\n')
      .filter((l) => !l.startsWith('--') && l.trim() !== '')
      .join('\n');
    assert.equal(sql, `BEGIN;\n${value};\nCOMMIT;`, `${name} adds its one value and nothing else`);
    assert.match(parsed.step.sql, /wire 9\.3\.0-pre\.11;/);
  }
  const m545 = parseStep(M545, stepBytes(M545));
  assert.ok(m545.ok, m545.ok ? '' : m545.reason);
  assert.equal(m545.step.stepId, 'M5.45');
  assert.equal(m545.step.directives.size, 0);
  assert.deepEqual(m545.step.censusEmpty, []);
  assert.match(m545.step.sql, /wire 9\.3\.0-pre\.11;/);
  assert.match(m545.step.sql, /^SET LOCAL lock_timeout = '5s';$/m);
});

test(
  "B21: each new value is its enum's last, in the wire's order (media_purpose's then followed only by S3's M5.91 value); the mark's type is ('present', 'absent')",
  SKIP_WHEN_NO_DB,
  async () => {
    await withClient(async (client) => {
      const labels = async (type: string): Promise<string[]> =>
        (
          await client.query<{ label: string }>(
            `SELECT e.enumlabel AS label FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
              WHERE t.typname = $1 ORDER BY e.enumsortorder`,
            [type],
          )
        ).rows.map((r) => r.label);
      // O-ANNOUNCE-FIXES S3's M5.91 appended 'announcement-image' after it (migrations/rs91/).
      const purposes = await labels('media_purpose');
      assert.deepEqual(purposes.slice(purposes.indexOf('class-week')), ['class-week', 'announcement-image']);
      assert.equal((await labels('notification_type')).at(-1), 'class-meeting-moved');
      assert.deepEqual(await labels('class_attendance_mark'), ['present', 'absent']);
    });
  },
);

test(
  "B21: M5.45 replayed onto a database without it, after its header's own reverse, gives back schema.sql's columns, CHECKs, foreign key, index and type, name for name; rows already there pass",
  SKIP_WHEN_NO_DB,
  async (t) => {
    // One announcement photo committed beforehand, as a test or a seed could leave one: the reverse's
    // DELETE meets it inside the transaction, and the rollback keeps it.
    const counts = await withCommittedPhoto(() => withClient(async (client) => {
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

      // The database as M5.45 left it: the later step undone (LATER_REVERSE).
      await client.query(LATER_REVERSE);
      const { rows: photos } = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM media_assets WHERE purpose::text = 'announcement-image'`,
      );
      assert.deepEqual(photos, [{ n: 0 }], "the later step's reverse deletes every photo row first");
      const born = await stepShape(client);
      assert.deepEqual(born, [
        'column bookings.class_attendance class_attendance_mark null=YES',
        'column media_assets.class_meeting_id uuid null=YES',
        'column media_assets.owner_id uuid null=YES',
        "constraint bookings_class_attendance_check: CHECK (((category = 'group-class'::service_category) OR (class_attendance IS NULL)))",
        'constraint media_assets_class_meeting_id_fkey: FOREIGN KEY (class_meeting_id) REFERENCES class_meetings(id) ON DELETE CASCADE',
        "constraint media_assets_class_week_check: CHECK ((((class_meeting_id IS NOT NULL) = (purpose = 'class-week'::media_purpose)) AND ((purpose <> 'class-week'::media_purpose) OR ((created_by = 'staff'::sender_kind) AND (dog_id IS NULL) AND (report_id IS NULL)))))",
        "constraint media_assets_owner_purpose_check: CHECK (((owner_id IS NULL) = (purpose = 'class-week'::media_purpose)))",
        'index CREATE INDEX media_assets_class_meeting_idx ON public.media_assets USING btree (class_meeting_id) WHERE (class_meeting_id IS NOT NULL)',
        'type class_attendance_mark present,absent',
      ]);

      // What a revert meets: a class file, a pending place notice and a mark.
      const week = await client.query<{ id: string }>(
        'SELECT id FROM class_meetings WHERE cohort_id = $1 ORDER BY starts_at LIMIT 1',
        [FIXTURE_IDS.cohortPuppyId],
      );
      await client.query(
        `INSERT INTO media_assets (owner_id, kind, purpose, object_key, content_type, bytes, created_by, class_meeting_id)
         VALUES (NULL, 'image', 'class-week', 'class-week/staff-x/a.jpg', 'image/jpeg', 1, 'staff', $1)`,
        [week.rows[0]?.id],
      );
      const notice = await client.query<{ id: string }>(
        `INSERT INTO scheduled_notifications (owner_id, type, trigger, dedupe_key, scheduled_for, title, body)
         VALUES ($1, 'class-meeting-moved', 'class-meeting-moved', 'class-meeting-moved:rs12-probe', now(), 't', 'b')
         RETURNING id`,
        [FIXTURE_IDS.ownerId],
      );
      const marked = await plantClassRow(client);
      await client.query(`UPDATE bookings SET class_attendance = 'present' WHERE id = $1`, [marked]);

      await client.query(headerReverse(GROUP, M545));
      assert.deepEqual(
        await stepShape(client),
        ['column media_assets.owner_id uuid null=NO'],
        'the reverse left part of the step',
      );
      const cancelled = await client.query<{ status: string }>(
        'SELECT status FROM scheduled_notifications WHERE id = $1',
        [notice.rows[0]?.id],
      );
      assert.equal(cancelled.rows[0]?.status, 'cancelled', 'the reverse cancels a pending place notice first');

      // A row written before the step: an owner's photo, which every CHECK must pass.
      await client.query(
        `INSERT INTO media_assets (owner_id, kind, purpose, object_key, content_type, bytes, created_by)
         VALUES ($1, 'image', 'dog-profile', 'dog-profile/owner-x/b.jpg', 'image/jpeg', 1, 'owner')`,
        [FIXTURE_IDS.ownerId],
      );
      await client.query(stepBytes(M545).toString('utf8'));
      assert.deepEqual(await stepShape(client), born);
    }));
    assert.equal(counts.after, counts.before, 'the replay rolled back: the committed photo stands');
    t.diagnostic(`announcement-image rows committed: before ${counts.before}, after ${counts.after}`);
  },
);

test(
  'B15: each CHECK refuses its own rows (23514 naming it), and the rows the design allows are written',
  SKIP_WHEN_NO_DB,
  async () => {
    await withClient(async (client) => {
      const week = (
        await client.query<{ id: string }>(
          'SELECT id FROM class_meetings WHERE cohort_id = $1 ORDER BY starts_at LIMIT 1',
          [FIXTURE_IDS.cohortPuppyId],
        )
      ).rows[0]?.id;
      assert.ok(week !== undefined, 'a fixture week');
      const media = (over: Record<string, string | null>): [string, unknown[]] => {
        const row: Record<string, string | null> = {
          owner_id: null,
          dog_id: null,
          report_id: null,
          purpose: 'class-week',
          created_by: 'staff',
          class_meeting_id: week,
          ...over,
        };
        const keys = Object.keys(row);
        return [
          `INSERT INTO media_assets (kind, object_key, content_type, bytes, ${keys.join(', ')})
           VALUES ('image', 'probe/x.jpg', 'image/jpeg', 1, ${keys.map((_, i) => `$${i + 1}`).join(', ')})`,
          Object.values(row),
        ];
      };
      const owner = FIXTURE_IDS.ownerId;
      const cases: Array<[string, [string, unknown[]], string | null]> = [
        ['a class file as the staff arm writes it', media({}), null],
        ["an owner's dog photo", media({ owner_id: owner, purpose: 'dog-profile', created_by: 'owner', class_meeting_id: null, dog_id: FIXTURE_IDS.dog1Id }), null],
        ['a NULL owner on dog-profile', media({ purpose: 'dog-profile', created_by: 'owner', class_meeting_id: null, dog_id: FIXTURE_IDS.dog1Id }), 'media_assets_owner_purpose_check'],
        ['an owner on class-week', media({ owner_id: owner }), 'media_assets_owner_purpose_check'],
        ['class-week without a week', media({ class_meeting_id: null }), 'media_assets_class_week_check'],
        ['a week on dog-profile', media({ owner_id: owner, purpose: 'dog-profile', created_by: 'owner', dog_id: FIXTURE_IDS.dog1Id }), 'media_assets_class_week_check'],
        ["class-week with created_by 'owner'", media({ created_by: 'owner' }), 'media_assets_class_week_check'],
        ['class-week with a dog_id', media({ dog_id: FIXTURE_IDS.dog1Id }), 'media_assets_class_week_check'],
        ['class-week with a report_id', media({ report_id: FIXTURE_IDS.reportFoundationId }), 'media_assets_class_week_check'],
      ];
      const wrong: string[] = [];
      for (const [name, [statement, values], expected] of cases) {
        const got = await trips(client, statement, values);
        if (got !== expected) wrong.push(`${name}: expected ${expected ?? 'written'}, got ${got ?? 'written'}`);
      }

      const dayRow = await client.query<{ id: string }>(
        `SELECT id FROM bookings WHERE category = 'day-school' ORDER BY id LIMIT 1`,
      );
      const classRow = await plantClassRow(client);
      assert.ok(dayRow.rows[0] !== undefined);
      const markDay = await trips(client, `UPDATE bookings SET class_attendance = 'present' WHERE id = $1`, [dayRow.rows[0].id]);
      if (markDay !== 'bookings_class_attendance_check') wrong.push(`a mark on a day-school row: ${markDay ?? 'written'}`);
      const markClass = await trips(client, `UPDATE bookings SET class_attendance = 'absent' WHERE id = $1`, [classRow]);
      if (markClass !== null) wrong.push(`a mark on a class row: ${markClass}`);
      assert.deepEqual(wrong, []);
    });
  },
);
