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
 * Her #103's two steps (wire 9.3.0-pre.3; designs/approval-system-103.md R4.5 B). M5.37's bytes
 * are replayed onto a database without its twelve columns and seven CHECKs, in one transaction
 * rolled back. M5.38's are not: they carry their own `BEGIN … COMMIT`, so a replay would commit
 * into the test database, which already holds both values (`schema.sql`). The migration
 * rehearsal proves that step; here its header and the enum's order are pinned.
 */

registerFixtureHooks();

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const STEPS = path.join(REPO_ROOT, 'migrations', 'rs9');
const M537 = 'M5.37_request_answers.sql';
const M538 = 'M5.38_request_notice_types.sql';
const stepBytes = (name: string): Buffer => fs.readFileSync(path.join(STEPS, name));

const COLUMNS = [
  'countered_at',
  'approved_scheduled_at',
  'approved_duration_minutes',
  'approved_location',
  'approved_lesson_address_line1',
  'approved_lesson_address_line2',
  'approved_lesson_address_city',
  'approved_lesson_address_state',
  'approved_lesson_address_zip',
  'staff_note',
  'closed_by',
  'notice_seq',
] as const;

/** Every constraint the step makes, its foreign key included. */
const CONSTRAINTS = [
  'pending_requests_approved_duration_check',
  'pending_requests_approved_location_fkey',
  'pending_requests_staff_note_check',
  'pending_requests_closed_by_check',
  'pending_requests_closed_by_state_check',
  'pending_requests_counter_state_check',
  'pending_requests_lesson_terms_pair_check',
  'pending_requests_approved_address_whole_check',
] as const;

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

/** What the table holds of the step: each column's type, nullability and default, each constraint's text. */
async function stepShape(client: pg.Client): Promise<string[]> {
  const columns = await client.query<{ c: string; d: string; n: string; def: string | null }>(
    `SELECT column_name AS c, data_type AS d, is_nullable AS n, column_default AS def
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'pending_requests' AND column_name = ANY($1)
      ORDER BY 1`,
    [[...COLUMNS]],
  );
  const constraints = await client.query<{ name: string; def: string }>(
    `SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conname = ANY($1) ORDER BY 1`,
    [[...CONSTRAINTS]],
  );
  return [
    ...columns.rows.map((r) => `${r.c} ${r.d} null=${r.n} default=${r.def}`),
    ...constraints.rows.map((r) => `${r.name}: ${r.def}`),
  ];
}

/** The constraint an UPDATE of one request trips, or null when it succeeds. */
async function trips(client: pg.Client, id: string, set: string): Promise<string | null> {
  await client.query('SAVEPOINT probe');
  try {
    await client.query(`UPDATE pending_requests SET ${set} WHERE id = $1`, [id]);
    await client.query('ROLLBACK TO SAVEPOINT probe');
    return null;
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT probe');
    return (error as { constraint?: string }).constraint ?? 'no-constraint';
  }
}

test("M5.37 runs inside the runner's transaction; M5.38 outside it, in its own bracket", () => {
  const m537 = parseStep(M537, stepBytes(M537));
  assert.ok(m537.ok, m537.ok ? '' : m537.reason);
  assert.equal(m537.step.stepId, 'M5.37');
  assert.equal(m537.step.directives.size, 0);
  const m538 = parseStep(M538, stepBytes(M538));
  assert.ok(m538.ok, m538.ok ? '' : m538.reason);
  assert.equal(m538.step.stepId, 'M5.38');
  assert.deepEqual([...m538.step.directives], ['no-transaction']);
  assert.match(m538.step.sql, /\bBEGIN;[\s\S]*request-declined[\s\S]*request-expired[\s\S]*\bCOMMIT;/);
});

test(
  "M5.38's two values follow request-approved, in the wire's order, with only later appends after them",
  SKIP_WHEN_NO_DB,
  async () => {
    await withClient(async (client) => {
      const { rows } = await client.query<{ label: string }>(
        `SELECT e.enumlabel AS label FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
          WHERE t.typname = 'notification_type' ORDER BY e.enumsortorder`,
      );
      const labels = rows.map((r) => r.label);
      const at = labels.indexOf('request-approved');
      assert.deepEqual(labels.slice(at), [
        'request-approved',
        'request-declined',
        'request-expired',
        // wire 9.3.0-pre.90 (placeholder; main assigns) (M5.91): appended after M5.38.
        'class-meeting-moved',
      ]);
    });
  },
);

test(
  "M5.37 replayed onto a database without its twelve columns gives back schema.sql's own, name for name",
  SKIP_WHEN_NO_DB,
  async () => {
    await withClient(async (client) => {
      const born = await stepShape(client);
      assert.equal(born.length, COLUMNS.length + CONSTRAINTS.length, born.join('\n'));
      // Dropping a column takes the CHECKs that name it with it.
      await client.query(
        `ALTER TABLE pending_requests ${COLUMNS.map((c) => `DROP COLUMN ${c} CASCADE`).join(', ')}`,
      );
      assert.deepEqual(await stepShape(client), [], 'the reversal left part of the step');
      await client.query(stepBytes(M537).toString('utf8'));
      assert.deepEqual(await stepShape(client), born);
    });
  },
);

test(
  'M5.37: each CHECK refuses its own impossible row, and the rows the routes write pass',
  SKIP_WHEN_NO_DB,
  async () => {
    await withClient(async (client) => {
      const id = randomUUID();
      await client.query(
        `INSERT INTO pending_requests (id, owner_id, lead_dog_id, category, status)
         VALUES ($1, $2, $3, 'private-lesson', 'submitted')`,
        [id, FIXTURE_IDS.ownerId, FIXTURE_IDS.dog1Id],
      );
      const terms = `approved_scheduled_at = '2026-06-05T21:00:00Z', approved_location = 'fayetteville'`;
      const waiting = `status = 'approved-awaiting-payment', countered_at = '2026-05-19T17:00:00Z'`;
      const place = `approved_lesson_address_line1 = '1 Wilson Park Dr'`;
      const cases: [string, string | null][] = [
        [`approved_duration_minutes = 14`, 'pending_requests_approved_duration_check'],
        [`approved_duration_minutes = 241`, 'pending_requests_approved_duration_check'],
        [`approved_duration_minutes = 15`, null],
        [`staff_note = repeat('x', 2001)`, 'pending_requests_staff_note_check'],
        [`staff_note = repeat('x', 2000)`, null],
        [`status = 'cancelled', closed_by = 'trainer'`, 'pending_requests_closed_by_check'],
        [`closed_by = 'school'`, 'pending_requests_closed_by_state_check'],
        [`status = 'cancelled', closed_by = 'school'`, null],
        [`status = 'cancelled', closed_by = 'family'`, null],
        [`status = 'cancelled', closed_by = 'clock'`, null],
        [`countered_at = now()`, 'pending_requests_counter_state_check'],
        [`${waiting}, ${terms}`, null],
        [`approved_scheduled_at = now()`, 'pending_requests_lesson_terms_pair_check'],
        [`approved_location = 'fayetteville'`, 'pending_requests_lesson_terms_pair_check'],
        // A place with no time, and a part with no line 1.
        [place, 'pending_requests_approved_address_whole_check'],
        [`${terms}, approved_lesson_address_city = 'Fayetteville'`, 'pending_requests_approved_address_whole_check'],
        [`${terms}, ${place}`, null],
      ];
      for (const [set, expected] of cases) {
        assert.equal(await trips(client, id, set), expected, set);
      }
    });
  },
);
