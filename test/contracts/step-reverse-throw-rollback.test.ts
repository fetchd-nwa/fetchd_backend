import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { SKIP_WHEN_NO_DB, registerFixtureHooks } from '../contracts/_harness.js';
import { RS15, RS15_M551, headerReverse, withCommittedPhoto } from '../contracts/_stepReverse.js';

/**
 * S3 code round 2, Fable seat, probe 2 (the orchestrator's addition 2): does `withCommittedPhoto`
 * (`_stepReverse.ts`) always take its committed photo row back when the replay THROWS, and is the
 * replay's rollback whole when it throws after M5.51's reverse has run (the DELETE and both ALTERs)?
 *
 *   R2.5  a replay that throws at once: the call rejects with the replay's error, and the committed
 *         count of announcement-image rows is what it was before the call.
 *   R2.6  a replay that runs the header's reverse inside BEGIN, sees no photo row, then throws: the
 *         same, and the database still holds M5.51's two columns and both CHECKs (nothing committed).
 */

registerFixtureHooks();

async function onOwn<T>(run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}
const committedPhotos = () =>
  onOwn(async (c) => {
    const { rows } = await c.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM media_assets WHERE purpose::text = 'announcement-image'`,
    );
    return rows[0]?.n ?? -1;
  });
const ourObjects = () =>
  onOwn(async (c) => {
    const { rows } = await c.query<{ name: string }>(
      `SELECT column_name AS name FROM information_schema.columns
        WHERE table_name = 'announcements' AND column_name IN ('image_media_id', 'starts_at')
       UNION ALL
       SELECT conname FROM pg_constraint
        WHERE conname IN ('media_assets_announcement_image_check', 'announcements_starts_check')
       ORDER BY 1`,
    );
    return rows.map((r) => r.name);
  });

test('R2.5 a replay that throws at once: withCommittedPhoto rejects with its error and leaves no committed photo row', SKIP_WHEN_NO_DB, async () => {
  const before = await committedPhotos();
  let sawInside = -1;
  await assert.rejects(
    withCommittedPhoto(async () => {
      sawInside = await committedPhotos();
      throw new Error('the replay failed');
    }),
    /the replay failed/,
  );
  assert.equal(sawInside, before + 1, 'the photo was committed while the replay ran');
  assert.equal(await committedPhotos(), before, 'and is gone after it threw');
});

test("R2.6 a replay that runs M5.92's reverse in a transaction and then throws: rolled back whole, the committed photo row taken back, M5.92's columns and CHECKs still there", SKIP_WHEN_NO_DB, async () => {
  const before = await committedPhotos();
  const objects = await ourObjects();
  assert.equal(objects.length, 4, objects.join(','));
  await assert.rejects(
    withCommittedPhoto(async () => {
      const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
      await client.connect();
      try {
        await client.query('BEGIN');
        await client.query(headerReverse(RS15, RS15_M551));
        const { rows } = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM media_assets WHERE purpose::text = 'announcement-image'`,
        );
        assert.deepEqual(rows, [{ n: 0 }], 'the reverse reached the committed row');
        throw new Error('the replay failed after the reverse');
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        await client.end();
      }
    }),
    /the replay failed after the reverse/,
  );
  assert.equal(await committedPhotos(), before, 'no committed photo row is left');
  assert.deepEqual(await ourObjects(), objects, "M5.92's objects stand: nothing of the reverse committed");
});
