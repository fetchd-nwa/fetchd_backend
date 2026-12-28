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
 * O-REQ-EDIT-ORDER's one step (wire 9.3.0-pre.17; designs/req-edit-order.md Revision 3 §2, 3a's B11,
 * 3c §3), shaped as `rs14-approval-s2-steps.test.ts`. It runs inside the runner's transaction; its
 * bytes are replayed onto a database without it, after the reverse its own header writes, in one
 * transaction rolled back: what it leaves is schema.sql's, name for name. Its CHECK is then tripped.
 * And no other file under `migrations/` carries its step id: the runner keys on the id alone.
 */

registerFixtureHooks();

/**
 * The group this file is the steps test of, named here once as a literal: the landing kit refuses a
 * target whose steps test does not name its group, and a relabel edits this line and the two below.
 */
const GROUP = 'rs16';
const STEP = 'M5.52_request_revision.sql';
const STEP_ID = 'M5.52';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const MIGRATIONS = path.join(REPO_ROOT, 'migrations');
const stepBytes = (): Buffer => fs.readFileSync(path.join(MIGRATIONS, GROUP, STEP));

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

/** Everything the step makes, each named. */
async function stepShape(client: pg.Client): Promise<string[]> {
  const columns = await client.query<{ line: string }>(
    `SELECT 'column ' || table_name || '.' || column_name || ' ' || udt_name || ' null=' || is_nullable
            || ' default=' || coalesce(column_default, '-') AS line
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'pending_requests' AND column_name = 'revision'`,
  );
  const constraints = await client.query<{ line: string }>(
    `SELECT 'constraint ' || conname || ': ' || pg_get_constraintdef(oid) AS line FROM pg_constraint
      WHERE conname = 'pending_requests_revision_check'`,
  );
  return [...columns.rows, ...constraints.rows].map((r) => r.line);
}

/** The reverse the step's header writes, read from the file itself so the two cannot drift. */
function headerReverse(): string {
  const lines = stepBytes().toString('utf8').split('\n');
  const start = lines.findIndex((l) => l.startsWith('-- Rev.'));
  assert.ok(start >= 0, `${STEP}'s header names its reverse`);
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith('--   ')) break;
    body.push(line.slice(2));
  }
  assert.ok(body.length > 0, `${STEP}'s reverse has statements`);
  return body.join('\n');
}

test("the step parses, runs inside the runner's transaction, and names its label", () => {
  const parsed = parseStep(STEP, stepBytes());
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.reason);
  assert.equal(parsed.step.stepId, STEP_ID);
  assert.equal(parsed.step.directives.size, 0, "it runs in the runner's transaction");
  assert.deepEqual(parsed.step.censusEmpty, []);
  assert.match(parsed.step.sql, /wire 9\.3\.0-pre\.17;/);
  assert.match(parsed.step.sql, /^SET LOCAL lock_timeout = '5s';$/m);
  assert.doesNotMatch(parsed.step.sql, /^\s*CREATE TABLE/im, 'it creates no table');
});

test('no other file under migrations/ carries its step id', () => {
  const files = fs
    .readdirSync(MIGRATIONS, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.sql'));
  assert.ok(files.length > 1, 'the walk found the steps');
  const holders = files
    .filter((name) => {
      const parsed = parseStep(path.basename(name), fs.readFileSync(path.join(MIGRATIONS, name)));
      assert.ok(parsed.ok, parsed.ok ? '' : parsed.reason);
      return parsed.step.stepId === STEP_ID;
    })
    .map((name) => `migrations/${name.split(path.sep).join('/')}`);
  assert.deepEqual(holders, [`migrations/${GROUP}/${STEP}`], `more than one step is ${STEP_ID}`);
});

test(
  "the step replayed onto a database without it, after its header's own reverse, gives back schema.sql's column and CHECK, name for name; every request there takes 0",
  SKIP_WHEN_NO_DB,
  async () => {
    await withClient(async (client) => {
      const born = await stepShape(client);
      assert.deepEqual(born, [
        'column pending_requests.revision int4 null=NO default=0',
        'constraint pending_requests_revision_check: CHECK ((revision >= 0))',
      ]);
      await client.query('UPDATE pending_requests SET revision = 7 WHERE owner_id = $1', [FIXTURE_IDS.ownerId]);
      await client.query(headerReverse());
      assert.deepEqual(await stepShape(client), [], 'the reverse left part of the step');
      await client.query(stepBytes().toString('utf8'));
      assert.deepEqual(await stepShape(client), born);
      const rows = await client.query<{ revision: number }>('SELECT DISTINCT revision FROM pending_requests');
      assert.deepEqual(rows.rows, [{ revision: 0 }]);
    });
  },
);

test('its CHECK refuses -1 (23514 naming it) and takes 0 and 1', SKIP_WHEN_NO_DB, async () => {
  await withClient(async (client) => {
    const trips = async (revision: number): Promise<string | null> => {
      await client.query('SAVEPOINT probe');
      try {
        const { rowCount } = await client.query('UPDATE pending_requests SET revision = $2 WHERE id = $1', [
          FIXTURE_IDS.pendingRequest1Id,
          revision,
        ]);
        assert.equal(rowCount, 1);
        await client.query('RELEASE SAVEPOINT probe');
        return null;
      } catch (error) {
        await client.query('ROLLBACK TO SAVEPOINT probe');
        const { code, constraint } = error as { code?: string; constraint?: string };
        return `${code ?? '?'} ${constraint ?? '-'}`;
      }
    };
    assert.deepEqual(
      [await trips(-1), await trips(0), await trips(1)],
      ['23514 pending_requests_revision_check', null, null],
    );
  });
});
