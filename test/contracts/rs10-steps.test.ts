import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { parseStep } from '../../src/db/migrate.js';
import { computeCohortSessionDates } from '../../src/lib/cohortSchedule.js';
import { pgTimestampToDate } from '../../src/lib/pgTimestamp.js';
import { SKIP_WHEN_NO_DB, registerFixtureHooks } from './_harness.js';

/**
 * B1 (her #110; designs/group-class-weeks-110.md §3): M5.39 creates `class_meetings` and gives
 * every run that already exists its weeks, at the instants its families' bookings carry. The
 * step's bytes are replayed on a database without the table, in one transaction rolled back.
 */

registerFixtureHooks();

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const STEP = 'M5.39_class_meetings.sql';
const STEP_PATH = path.join(REPO_ROOT, 'migrations', 'rs10', STEP);
/** M5.92's key from a class file to its week (item 110 Slice 2), as the catalog prints it. */
const CLASS_WEEK_FK = 'media_assets_class_meeting_id_fkey';
const CLASS_WEEK_FK_DEF =
  'FOREIGN KEY (class_meeting_id) REFERENCES class_meetings(id) ON DELETE CASCADE';

/** Runs whose weeks cross a clock change, one with seconds, one expired, one of a single week. */
const PLANTED_RUNS = [
  { starts: '2026-10-10T15:00:00Z', weeks: 6, expired: false }, // Saturdays 10 AM, across Nov 1
  { starts: '2027-02-20T16:00:00Z', weeks: 6, expired: false }, // Saturdays 10 AM, across Mar 14
  { starts: '2026-10-27T23:00:45Z', weeks: 3, expired: false },
  { starts: '2026-03-03T00:30:00Z', weeks: 4, expired: true },
  { starts: '2026-12-05T23:00:00Z', weeks: 1, expired: false },
];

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

/** The table as the catalog holds it: columns, constraints, indexes, triggers, comment, grants. */
async function tableShape(client: pg.Client): Promise<string[]> {
  const { rows } = await client.query<{ line: string }>(
    `SELECT 'column ' || column_name || ' ' || data_type || ' null=' || is_nullable || ' default='
            || coalesce(column_default, '') AS line
       FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'class_meetings'
     UNION ALL
     SELECT conname || ': ' || pg_get_constraintdef(oid) FROM pg_constraint
      WHERE conrelid = to_regclass('public.class_meetings')
     UNION ALL
     SELECT indexdef FROM pg_indexes WHERE tablename = 'class_meetings'
     UNION ALL
     SELECT pg_get_triggerdef(oid) FROM pg_trigger
      WHERE tgrelid = to_regclass('public.class_meetings') AND NOT tgisinternal
     UNION ALL
     SELECT 'comment ' || obj_description(to_regclass('public.class_meetings'), 'pg_class')
     UNION ALL
     SELECT 'grant ' || grantee || ' ' || privilege_type FROM information_schema.role_table_grants
      WHERE table_name = 'class_meetings' AND grantee IN ('anon', 'authenticated', 'PUBLIC')
     ORDER BY 1`,
  );
  return rows.map((r) => r.line);
}

/** Every run's weeks as `starts_at · location · minutes`, by run. */
async function weeksByRun(client: pg.Client): Promise<Map<string, string[]>> {
  const { rows } = await client.query<{ cohort_id: string; week: string }>(
    `SELECT cohort_id, to_char(starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            || ' · ' || location || ' · ' || duration_minutes AS week
       FROM class_meetings ORDER BY cohort_id, starts_at`,
  );
  const byRun = new Map<string, string[]>();
  for (const row of rows) byRun.set(row.cohort_id, [...(byRun.get(row.cohort_id) ?? []), row.week]);
  return byRun;
}

test("M5.39 runs inside the runner's transaction (no header directive)", () => {
  const parsed = parseStep(STEP, fs.readFileSync(STEP_PATH));
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.reason);
  assert.equal(parsed.step.stepId, 'M5.39');
  assert.equal(parsed.step.directives.size, 0);
  assert.deepEqual(parsed.step.censusEmpty, []);
});

test(
  "B1: the step gives every run its weeks at computeCohortSessionDates' instants, across a clock change, and schema.sql's own table",
  SKIP_WHEN_NO_DB,
  async () => {
    await inRolledBackTx(async (client) => {
      const born = await tableShape(client);
      const bornWeeks = await weeksByRun(client);
      assert.equal(bornWeeks.size, 2, "the fixture's two runs were born with weeks");

      for (const run of PLANTED_RUNS) {
        await client.query(
          `INSERT INTO cohorts (id, class_key, location, start_date, weekly_time, weeks, capacity, expired_at)
           VALUES ($1, 'puppy', 'bentonville', $2, 'x', $3, 6, $4)`,
          [randomUUID(), run.starts, run.weeks, run.expired ? run.starts : null],
        );
      }
      // Item 110 Slice 2 (M5.92): media_assets.class_meeting_id references the table. Its one
      // foreign key is named and dropped (never CASCADE), so a second dependent fails here by
      // name, and is put back after the step: schema.sql's key binds to the step's table.
      const { rows: refs } = await client.query<{ ref: string }>(
        `SELECT conrelid::regclass::text || '.' || conname || ': ' || pg_get_constraintdef(oid) AS ref
           FROM pg_constraint WHERE confrelid = 'public.class_meetings'::regclass ORDER BY 1`,
      );
      assert.deepEqual(
        refs.map((r) => r.ref),
        [`media_assets.${CLASS_WEEK_FK}: ${CLASS_WEEK_FK_DEF}`],
        "the only key that references class_meetings is M5.92's",
      );
      await client.query(`ALTER TABLE media_assets DROP CONSTRAINT ${CLASS_WEEK_FK}`);
      await client.query('DROP TABLE class_meetings');
      await client.query(fs.readFileSync(STEP_PATH, 'utf8'));
      await client.query(
        `ALTER TABLE media_assets ADD CONSTRAINT ${CLASS_WEEK_FK} ${CLASS_WEEK_FK_DEF}`,
      );

      assert.deepEqual(await tableShape(client), born);
      const runs = await client.query<{
        id: string;
        location: string;
        start_date: string;
        weeks: number;
      }>(`SELECT id, location, start_date::text AS start_date, weeks FROM cohorts`);
      assert.equal(runs.rows.length, PLANTED_RUNS.length + bornWeeks.size);
      const stepped = await weeksByRun(client);
      for (const run of runs.rows) {
        assert.deepEqual(
          stepped.get(run.id),
          computeCohortSessionDates(pgTimestampToDate(run.start_date), run.weeks).map(
            (at) => `${at.toISOString()} · ${run.location} · 50`,
          ),
          `the run starting ${run.start_date}`,
        );
      }
      // A new run's weeks (`createForCohort`, which the fixture calls) are the step's own.
      for (const [run, weeks] of bornWeeks) assert.deepEqual(stepped.get(run), weeks);
    });
  },
);
