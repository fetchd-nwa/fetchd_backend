import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { parseStep } from '../../src/db/migrate.js';
import { FIXTURE_IDS } from './_fixture.js';
import { SKIP_WHEN_NO_DB, registerFixtureHooks } from './_harness.js';

/**
 * Item 103 Slice 2's three steps (wire 9.3.0-pre.81, a placeholder main relabels at landing;
 * designs/approval-system-103.md R5.1.4 and 5.4). Each runs inside the runner's transaction. Their
 * bytes are replayed onto a database without them, after the reverses their own headers write (last
 * step first), in one transaction rolled back: what they leave is schema.sql's, name for name. The
 * CHECKs and the one-open-move index are then tripped on rows written straight into the tables.
 */

registerFixtureHooks();

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const STEPS = path.join(REPO_ROOT, 'migrations', 'rs81');
const M581 = 'M5.81_request_clock_and_move.sql';
const M582 = 'M5.82_booking_moved.sql';
const M583 = 'M5.83_request_clock_settings.sql';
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

const NEW_COLUMNS: ReadonlyArray<[string, string]> = [
  ['pending_requests', 'reply_by'],
  ['pending_requests', 'waiting_since'],
  ['pending_requests', 'lapsed_at'],
  ['pending_requests', 'reschedules_booking_id'],
  ['pending_requests', 'move_price_cents'],
  ['bookings', 'moved_to_booking_id'],
  ['messaging_settings', 'request_staff_reminder_hours'],
  ['messaging_settings', 'request_expiry_hours'],
  ['notification_settings', 'lesson_second_reminder_lead_hours'],
  ['notification_settings', 'lesson_prep_text'],
];

const NEW_CONSTRAINTS = [
  'pending_requests_move_price_cents_check',
  'pending_requests_lapsed_check',
  'pending_requests_move_pair_check',
  'pending_requests_move_lesson_check',
  'pending_requests_reschedules_booking_id_fkey',
  'bookings_cancelled_by_check',
  'bookings_moved_to_check',
  'bookings_moved_to_booking_id_fkey',
  'messaging_settings_request_staff_reminder_hours_check',
  'messaging_settings_request_expiry_hours_check',
  'notification_settings_lesson_second_reminder_lead_hours_check',
  'notification_settings_lesson_prep_text_check',
];

const NEW_INDEXES = ['pending_requests_one_open_move_uidx', 'pending_requests_reply_by_idx'];

/** Everything the three steps make or change, each named, in one sorted list. */
async function stepShape(client: pg.Client): Promise<string[]> {
  const columns = await client.query<{ line: string }>(
    `SELECT 'column ' || table_name || '.' || column_name || ' ' || udt_name || ' null=' || is_nullable
            || ' default=' || coalesce(column_default, '-') AS line
       FROM information_schema.columns
      WHERE table_schema = 'public'
        AND (table_name, column_name) IN (SELECT * FROM unnest($1::text[], $2::text[]))`,
    [NEW_COLUMNS.map(([t]) => t), NEW_COLUMNS.map(([, c]) => c)],
  );
  const constraints = await client.query<{ line: string }>(
    `SELECT 'constraint ' || conname || ': ' || pg_get_constraintdef(oid) AS line FROM pg_constraint
      WHERE conname = ANY($1::text[])`,
    [NEW_CONSTRAINTS],
  );
  const indexes = await client.query<{ line: string }>(
    `SELECT 'index ' || indexdef AS line FROM pg_indexes WHERE indexname = ANY($1::text[])`,
    [NEW_INDEXES],
  );
  return [...columns.rows, ...constraints.rows, ...indexes.rows].map((r) => r.line).sort();
}

/** The reverse a step's header writes, read from the file itself so the two cannot drift. */
function headerReverse(name: string): string {
  const lines = stepBytes(name).toString('utf8').split('\n');
  const start = lines.findIndex((l) => l.startsWith('-- Rev.'));
  assert.ok(start >= 0, `${name}'s header names its reverse`);
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith('--   ')) break;
    body.push(line.slice(2));
  }
  assert.ok(body.length > 0, `${name}'s reverse has statements`);
  return body.join('\n');
}

/** The constraint a statement trips (23514 or 23505), or null when it succeeds. */
async function trips(client: pg.Client, statement: string, values: unknown[] = []): Promise<string | null> {
  await client.query('SAVEPOINT probe');
  try {
    await client.query(statement, values);
    await client.query('RELEASE SAVEPOINT probe');
    return null;
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT probe');
    const { code, constraint } = error as { code?: string; constraint?: string };
    return code === '23514' || code === '23505' ? (constraint ?? 'no-constraint') : `error ${code ?? '?'}`;
  }
}

test('each of the three steps parses, runs inside the runner\'s transaction, and names its placeholder label', () => {
  for (const [name, id] of [
    [M581, 'M5.81'],
    [M582, 'M5.82'],
    [M583, 'M5.83'],
  ] as const) {
    const parsed = parseStep(name, stepBytes(name));
    assert.ok(parsed.ok, parsed.ok ? '' : parsed.reason);
    assert.equal(parsed.step.stepId, id);
    assert.equal(parsed.step.directives.size, 0, `${name} runs in the runner's transaction`);
    assert.deepEqual(parsed.step.censusEmpty, []);
    assert.match(parsed.step.sql, /wire 9\.3\.0-pre\.81 \(placeholder; main assigns\)/);
    assert.match(parsed.step.sql, /^SET LOCAL lock_timeout = '5s';$/m);
    assert.doesNotMatch(parsed.step.sql, /^\s*CREATE TABLE/im, `${name} creates no table`);
  }
});

test(
  "the three steps replayed onto a database without them, after their headers' own reverses, give back schema.sql's columns, CHECKs, foreign keys and indexes, name for name",
  SKIP_WHEN_NO_DB,
  async () => {
    await withClient(async (client) => {
      const born = await stepShape(client);
      assert.deepEqual(born, [
        'column bookings.moved_to_booking_id uuid null=YES default=-',
        "column messaging_settings.request_expiry_hours int4 null=NO default=48",
        "column messaging_settings.request_staff_reminder_hours int4 null=NO default=12",
        "column notification_settings.lesson_prep_text text null=NO default='Bring treats and a 6 ft leash.'::text",
        "column notification_settings.lesson_second_reminder_lead_hours int4 null=NO default=2",
        'column pending_requests.lapsed_at timestamptz null=YES default=-',
        'column pending_requests.move_price_cents int4 null=YES default=-',
        'column pending_requests.reply_by timestamptz null=YES default=-',
        'column pending_requests.reschedules_booking_id uuid null=YES default=-',
        'column pending_requests.waiting_since timestamptz null=YES default=-',
        "constraint bookings_cancelled_by_check: CHECK ((cancelled_by = ANY (ARRAY['owner'::text, 'staff'::text, 'moved'::text])))",
        'constraint bookings_moved_to_booking_id_fkey: FOREIGN KEY (moved_to_booking_id) REFERENCES bookings(id)',
        "constraint bookings_moved_to_check: CHECK (((NOT (cancelled_by IS DISTINCT FROM 'moved'::text)) = (moved_to_booking_id IS NOT NULL)))",
        'constraint messaging_settings_request_expiry_hours_check: CHECK (((request_expiry_hours >= 24) AND (request_expiry_hours <= 48)))',
        'constraint messaging_settings_request_staff_reminder_hours_check: CHECK (((request_staff_reminder_hours >= 1) AND (request_staff_reminder_hours <= 48)))',
        'constraint notification_settings_lesson_prep_text_check: CHECK (((char_length(lesson_prep_text) >= 1) AND (char_length(lesson_prep_text) <= 120)))',
        'constraint notification_settings_lesson_second_reminder_lead_hours_check: CHECK (((lesson_second_reminder_lead_hours >= 0) AND (lesson_second_reminder_lead_hours <= 12)))',
        "constraint pending_requests_lapsed_check: CHECK (((lapsed_at IS NULL) OR ((status = 'cancelled'::request_status) AND (closed_by = 'clock'::text))))",
        "constraint pending_requests_move_lesson_check: CHECK (((reschedules_booking_id IS NULL) OR ((category = 'private-lesson'::service_category) AND (staff_preference IS NOT NULL) AND (staff_preference <> 'any'::text))))",
        'constraint pending_requests_move_pair_check: CHECK (((reschedules_booking_id IS NULL) = (move_price_cents IS NULL)))',
        'constraint pending_requests_move_price_cents_check: CHECK ((move_price_cents > 0))',
        'constraint pending_requests_reschedules_booking_id_fkey: FOREIGN KEY (reschedules_booking_id) REFERENCES bookings(id)',
        "index CREATE INDEX pending_requests_reply_by_idx ON public.pending_requests USING btree (reply_by) WHERE ((reply_by IS NOT NULL) AND (status = ANY (ARRAY['submitted'::request_status, 'approved-awaiting-payment'::request_status])) AND (expired_at IS NULL))",
        "index CREATE UNIQUE INDEX pending_requests_one_open_move_uidx ON public.pending_requests USING btree (reschedules_booking_id) WHERE ((reschedules_booking_id IS NOT NULL) AND (status = ANY (ARRAY['submitted'::request_status, 'approved-awaiting-payment'::request_status])) AND (expired_at IS NULL))",
      ]);

      // Last step first, as the headers say.
      for (const name of [M583, M582, M581]) await client.query(headerReverse(name));
      assert.deepEqual(
        await stepShape(client),
        ["constraint bookings_cancelled_by_check: CHECK ((cancelled_by = ANY (ARRAY['owner'::text, 'staff'::text])))"],
        "the reverses left part of a step, or did not give back the old cancel CHECK under its name",
      );

      for (const name of [M581, M582, M583]) await client.query(stepBytes(name).toString('utf8'));
      assert.deepEqual(await stepShape(client), born);
    });
  },
);

test(
  'the reverse of M5.81 closes an open move first and cancels its pending notice; M5.82\'s gives a moved lesson back as cancelled by her',
  SKIP_WHEN_NO_DB,
  async () => {
    await withClient(async (client) => {
      const lesson = await client.query<{ id: string }>(
        `SELECT id FROM bookings WHERE owner_id = $1 ORDER BY id LIMIT 1`,
        [FIXTURE_IDS.ownerId],
      );
      const bookingId = lesson.rows[0]?.id;
      assert.ok(bookingId !== undefined);
      const move = await client.query<{ id: string }>(
        `INSERT INTO pending_requests (owner_id, lead_dog_id, category, staff_preference, reschedules_booking_id, move_price_cents)
         VALUES ($1, $2, 'private-lesson', $3, $4, 15000) RETURNING id`,
        [FIXTURE_IDS.ownerId, FIXTURE_IDS.dog1Id, FIXTURE_IDS.staffRachelId, bookingId],
      );
      const moveId = move.rows[0]?.id;
      const notice = await client.query<{ id: string }>(
        `INSERT INTO scheduled_notifications (owner_id, type, trigger, dedupe_key, scheduled_for, title, body)
         VALUES ($1, 'request-approved', 'request-approved', $2, now(), 't', 'b') RETURNING id`,
        [FIXTURE_IDS.ownerId, `staff-approve:${moveId}:1`],
      );
      await client.query(headerReverse(M583));
      await client.query(headerReverse(M582));
      await client.query(headerReverse(M581));
      const closed = await client.query<{ status: string; closed_by: string }>(
        'SELECT status, closed_by FROM pending_requests WHERE id = $1',
        [moveId],
      );
      assert.deepEqual(closed.rows[0], { status: 'cancelled', closed_by: 'school' });
      const cancelled = await client.query<{ status: string }>(
        'SELECT status FROM scheduled_notifications WHERE id = $1',
        [notice.rows[0]?.id],
      );
      assert.equal(cancelled.rows[0]?.status, 'cancelled');
    });
    await withClient(async (client) => {
      const rows = await client.query<{ id: string }>(
        `SELECT id FROM bookings WHERE owner_id = $1 ORDER BY id LIMIT 2`,
        [FIXTURE_IDS.ownerId],
      );
      const [from, to] = rows.rows.map((r) => r.id);
      await client.query('SET LOCAL session_replication_role = replica');
      await client.query(
        `UPDATE bookings SET status = 'cancelled', cancelled_by = 'moved', moved_to_booking_id = $2 WHERE id = $1`,
        [from, to],
      );
      await client.query('SET LOCAL session_replication_role = origin');
      await client.query(headerReverse(M583));
      await client.query(headerReverse(M582));
      const back = await client.query<{ cancelled_by: string }>('SELECT cancelled_by FROM bookings WHERE id = $1', [from]);
      assert.equal(back.rows[0]?.cancelled_by, 'owner');
    });
  },
);

test(
  'each CHECK refuses its own rows (23514 naming it), one open move per lesson (23505), and the rows the design allows are written',
  SKIP_WHEN_NO_DB,
  async () => {
    await withClient(async (client) => {
      const lessons = await client.query<{ id: string }>(
        `SELECT id FROM bookings WHERE owner_id = $1 ORDER BY id LIMIT 2`,
        [FIXTURE_IDS.ownerId],
      );
      const [b1, b2] = lessons.rows.map((r) => r.id);
      assert.ok(b1 !== undefined && b2 !== undefined);
      const request = (over: Record<string, unknown>): [string, unknown[]] => {
        const row: Record<string, unknown> = {
          owner_id: FIXTURE_IDS.ownerId,
          lead_dog_id: FIXTURE_IDS.dog1Id,
          category: 'private-lesson',
          staff_preference: FIXTURE_IDS.staffRachelId,
          ...over,
        };
        const keys = Object.keys(row);
        return [
          `INSERT INTO pending_requests (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`,
          Object.values(row),
        ];
      };
      const cases: Array<[string, [string, unknown[]], string | null]> = [
        ['a lesson request with a clock', request({ reply_by: '2026-12-23T21:40:00Z', waiting_since: '2026-12-21T21:40:00Z' }), null],
        ['a move at its price', request({ reschedules_booking_id: b1, move_price_cents: 15000 }), null],
        ['a second open move of the same lesson', request({ reschedules_booking_id: b1, move_price_cents: 15000 }), 'pending_requests_one_open_move_uidx'],
        ['a second move once the first is closed', request({ reschedules_booking_id: b1, move_price_cents: 15000, status: 'cancelled', closed_by: 'family' }), null],
        ['a move with no price', request({ reschedules_booking_id: b2 }), 'pending_requests_move_pair_check'],
        ['a price with no move', request({ move_price_cents: 15000 }), 'pending_requests_move_pair_check'],
        ['a move priced 0', request({ reschedules_booking_id: b2, move_price_cents: 0 }), 'pending_requests_move_price_cents_check'],
        ["a move with 'any' trainer", request({ reschedules_booking_id: b2, move_price_cents: 15000, staff_preference: 'any' }), 'pending_requests_move_lesson_check'],
        ['a move with no trainer', request({ reschedules_booking_id: b2, move_price_cents: 15000, staff_preference: null }), 'pending_requests_move_lesson_check'],
        ['a move of a day-school', request({ reschedules_booking_id: b2, move_price_cents: 15000, category: 'day-school' }), 'pending_requests_move_lesson_check'],
        ['lapsed and open', request({ lapsed_at: '2026-12-23T21:40:00Z' }), 'pending_requests_lapsed_check'],
        ['lapsed and closed by the family', request({ lapsed_at: '2026-12-23T21:40:00Z', status: 'cancelled', closed_by: 'family' }), 'pending_requests_lapsed_check'],
        ['lapsed and closed by the clock', request({ lapsed_at: '2026-12-23T21:40:00Z', status: 'cancelled', closed_by: 'clock' }), null],
      ];
      const wrong: string[] = [];
      for (const [name, [statement, values], expected] of cases) {
        const got = await trips(client, statement, values);
        if (got !== expected) wrong.push(`${name}: expected ${expected ?? 'written'}, got ${got ?? 'written'}`);
      }

      await client.query('SET LOCAL session_replication_role = replica');
      for (const [name, set, values, expected] of [
        ["cancelled by 'moved' with where", `status = 'cancelled', cancelled_by = 'moved', moved_to_booking_id = $2`, [b2], null],
        ["cancelled by 'moved' with nowhere", `status = 'cancelled', cancelled_by = 'moved', moved_to_booking_id = NULL`, [], 'bookings_moved_to_check'],
        ["cancelled by 'owner' with a where", `status = 'cancelled', cancelled_by = 'owner', moved_to_booking_id = $2`, [b2], 'bookings_moved_to_check'],
        ['a where on a live lesson', `cancelled_by = NULL, moved_to_booking_id = $2`, [b2], 'bookings_moved_to_check'],
        ["cancelled by 'clock'", `status = 'cancelled', cancelled_by = 'clock', moved_to_booking_id = NULL`, [], 'bookings_cancelled_by_check'],
        ["cancelled by 'staff'", `status = 'cancelled', cancelled_by = 'staff', moved_to_booking_id = NULL`, [], null],
      ] as const) {
        const got = await trips(client, `UPDATE bookings SET ${set} WHERE id = $1`, [b1, ...values]);
        if (got !== expected) wrong.push(`${name}: expected ${expected ?? 'written'}, got ${got ?? 'written'}`);
      }
      await client.query('SET LOCAL session_replication_role = origin');

      for (const [name, statement, expected] of [
        ['reminder 0', 'UPDATE messaging_settings SET request_staff_reminder_hours = 0', 'messaging_settings_request_staff_reminder_hours_check'],
        ['reminder 49', 'UPDATE messaging_settings SET request_staff_reminder_hours = 49', 'messaging_settings_request_staff_reminder_hours_check'],
        ['reminder 48', 'UPDATE messaging_settings SET request_staff_reminder_hours = 48', null],
        ['expiry 23', 'UPDATE messaging_settings SET request_expiry_hours = 23', 'messaging_settings_request_expiry_hours_check'],
        ['expiry 49', 'UPDATE messaging_settings SET request_expiry_hours = 49', 'messaging_settings_request_expiry_hours_check'],
        ['expiry 24', 'UPDATE messaging_settings SET request_expiry_hours = 24', null],
        ['lead 13', 'UPDATE notification_settings SET lesson_second_reminder_lead_hours = 13', 'notification_settings_lesson_second_reminder_lead_hours_check'],
        ['lead -1', 'UPDATE notification_settings SET lesson_second_reminder_lead_hours = -1', 'notification_settings_lesson_second_reminder_lead_hours_check'],
        ['lead 0', 'UPDATE notification_settings SET lesson_second_reminder_lead_hours = 0', null],
        ['an empty prep line', "UPDATE notification_settings SET lesson_prep_text = ''", 'notification_settings_lesson_prep_text_check'],
        ['a 121-character prep line', `UPDATE notification_settings SET lesson_prep_text = '${'x'.repeat(121)}'`, 'notification_settings_lesson_prep_text_check'],
        ['a 120-character prep line', `UPDATE notification_settings SET lesson_prep_text = '${'x'.repeat(120)}'`, null],
      ] as const) {
        const got = await trips(client, statement);
        if (got !== expected) wrong.push(`${name}: expected ${expected ?? 'written'}, got ${got ?? 'written'}`);
      }
      assert.deepEqual(wrong, []);
    });
  },
);
