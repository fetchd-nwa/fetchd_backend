import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { SKIP_WHEN_NO_DB, registerFixtureHooks } from '../contracts/_harness.js';
import { RS15, RS15_M551, headerReverse, withCommittedPhoto } from '../contracts/_stepReverse.js';

/**
 * Opus adversary seat, S3 round 2, orchestrator addition 2: `withCommittedPhoto` (`_stepReverse.ts`), which rs12,
 * rs13 and rs15 wrap their replays in, read as an instrument.
 *
 *   (a) A replay that THROWS mid-transaction, after M5.51's header reverse has run (so it holds ACCESS EXCLUSIVE on
 *       media_assets and announcements and has deleted the committed photo inside the transaction), through the same
 *       `BEGIN … ROLLBACK in finally` wrapper the three tests use: the error reaches the caller, the committed photo
 *       is cleaned up (the committed count is back to what it was), and nothing hangs (a lock_timeout on a watcher
 *       connection would surface a held lock).
 *   (b) The rollback proof can go red: a replay that COMMITS its DELETE of the photo rows gives `after !== before`.
 *   (c) The happy road, as the three tests use it: equal counts, and the photo gone afterwards.
 */

registerFixtureHooks();

async function onItsOwnConnection<T>(run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

/** rs15's wrapper, byte for byte in shape (rs12's `withClient` and rs13's `inRolledBackTx` are the same). */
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

async function committedPhotos(): Promise<number> {
  return onItsOwnConnection(async (c) => {
    const { rows } = await c.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM media_assets WHERE purpose::text = 'announcement-image'`,
    );
    return rows[0]?.n ?? -1;
  });
}

test('probe-s3r2-o3 (a) a replay that throws after the header reverse ran: the error reaches the caller, the committed photo is cleaned up, no lock is left held', SKIP_WHEN_NO_DB, async () => {
  const baseline = await committedPhotos();
  const started = Date.now();
  await assert.rejects(
    withCommittedPhoto(() =>
      inRolledBackTx(async (client) => {
        await client.query(headerReverse(RS15, RS15_M551));
        const { rows } = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM media_assets WHERE purpose::text = 'announcement-image'`,
        );
        assert.equal(rows[0]?.n, 0, 'the reverse met the committed photo inside the transaction');
        throw new Error('probe: the replay fails mid-transaction');
      }),
    ),
    /probe: the replay fails mid-transaction/,
  );
  assert.ok(Date.now() - started < 30_000, 'no hang');
  assert.equal(await committedPhotos(), baseline, 'the committed photo was cleaned up');
  // No lock left: a watcher with a short lock_timeout takes ACCESS EXCLUSIVE on both tables and lets go.
  await onItsOwnConnection(async (c) => {
    await c.query('BEGIN');
    await c.query(`SET LOCAL lock_timeout = '2s'`);
    await c.query('LOCK TABLE media_assets, announcements IN ACCESS EXCLUSIVE MODE');
    await c.query('ROLLBACK');
  });
  // The structure is M5.51's again (the reverse rolled back): the shared CHECK lists both purposes.
  const def = await onItsOwnConnection(async (c) => {
    const { rows } = await c.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'media_assets_owner_purpose_check'`,
    );
    return rows[0]?.def ?? '';
  });
  assert.match(def, /announcement-image/, 'M5.92’s CHECK stands');
});

test('probe-s3r2-o3 (b) the rollback proof can go red: a replay that COMMITS its DELETE gives after !== before', SKIP_WHEN_NO_DB, async () => {
  const counts = await withCommittedPhoto(async () => {
    await onItsOwnConnection(async (c) => {
      await c.query('BEGIN');
      await c.query(`DELETE FROM media_assets WHERE purpose = 'announcement-image'`);
      await c.query('COMMIT');
    });
  });
  assert.notEqual(counts.after, counts.before, `a committed DELETE shows: before ${counts.before}, after ${counts.after}`);
});

test('probe-s3r2-o3 (c) the happy road: equal counts, and the committed photo is gone afterwards', SKIP_WHEN_NO_DB, async (t) => {
  const baseline = await committedPhotos();
  const counts = await withCommittedPhoto(() =>
    inRolledBackTx(async (client) => {
      await client.query(headerReverse(RS15, RS15_M551));
    }),
  );
  assert.equal(counts.before, baseline + 1);
  assert.equal(counts.after, counts.before);
  assert.equal(await committedPhotos(), baseline);
  t.diagnostic(`baseline ${baseline}, before ${counts.before}, after ${counts.after}`);
});
