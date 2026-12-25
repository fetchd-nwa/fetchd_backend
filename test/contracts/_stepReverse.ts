import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

/**
 * A step's reverse, read once from its own header (O-ANNOUNCE-FIXES, Revision 3.10b item 3.2, P-S3-9;
 * Fable L2 = Opus L1 of S3's round 1). A step test that replays an earlier step after undoing a later
 * one reads the later step's Rev. through here, never types it out, so an edit to the header at
 * landing reaches every replay, and a replay that meets the rows a revert meets fails for the
 * header's reason, not for a stale copy's. rs12's, rs13's and rs15's step tests read M5.51's; rs12
 * reads M5.45's too.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * S3's group and its two step files, named once (the 3.10b design read's L4). The ids are proposals:
 * main names the M5 numbers at landing and renames the files then. A rename edits these lines (and
 * rs15's step ids, `rs15-steps.test.ts`); every test that reads a file through them then fails
 * loudly on a missing file until it does.
 */
export const RS15 = 'rs15';
export const RS15_M550 = 'M5.50_media_purpose_announcement_image.sql';
export const RS15_M551 = 'M5.51_announcement_image.sql';

/** A step file's absolute path: `migrations/<group>/<file>`. */
export function stepPath(group: string, file: string): string {
  return path.join(REPO_ROOT, 'migrations', group, file);
}

/** A step file's bytes, as the runner reads them. */
export function stepBytes(group: string, file: string): Buffer {
  return fs.readFileSync(stepPath(group, file));
}

/**
 * The reverse a step's header writes in M5.45's block form: the lines after `-- Rev. (1518 (5))`
 * that start `--   `, each with its first two characters cut (rs12's own parser, moved here). It
 * stops at the first line that does not start `--   `, so a header that names its reverse in prose
 * gives nothing.
 */
export function headerReverse(group: string, file: string): string {
  const lines = stepBytes(group, file).toString('utf8').split('\n');
  const start = lines.findIndex((l) => l.startsWith('-- Rev. (1518 (5))'));
  assert.ok(start >= 0, `${group}/${file}: the header names its reverse`);
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith('--   ')) break;
    body.push(line.slice(2));
  }
  return body.join('\n');
}

/** The columns that `reverse`'s `ALTER TABLE <table>` statements drop, in the order they drop them. */
export function reverseDropsColumns(reverse: string, table: string): string[] {
  const alter = new RegExp(`^\\s*ALTER\\s+TABLE\\s+(?:ONLY\\s+)?(?:public\\.)?${table}\\s`, 'i');
  const columns: string[] = [];
  for (const statement of reverse.split(';')) {
    if (!alter.test(statement)) continue;
    for (const drop of statement.matchAll(/\bDROP\s+COLUMN\s+(?:IF\s+EXISTS\s+)?([a-z_][a-z0-9_]*)/gi)) {
      if (drop[1] !== undefined) columns.push(drop[1]);
    }
  }
  return columns;
}

async function onItsOwnConnection<T>(run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

/** The committed `announcement-image` rows, counted on a connection of their own. */
async function committedPhotoRows(): Promise<number> {
  return onItsOwnConnection(async (client) => {
    const { rows } = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM media_assets WHERE purpose::text = 'announcement-image'`,
    );
    return rows[0]?.n ?? -1;
  });
}

/**
 * Runs `replay` (a step test's rolled-back transaction) with one COMMITTED announcement photo in the
 * database, as a test or a seed could leave one, and answers the committed count of
 * `announcement-image` rows before and after it. M5.51's reverse deletes every such row inside the
 * replay's transaction; the transaction rolls back, so the two counts are equal and the photo stands
 * (Revision 3.10b item 3.2's DELETE runs on test data only). The photo is removed afterwards.
 */
export async function withCommittedPhoto(
  replay: () => Promise<void>,
): Promise<{ before: number; after: number }> {
  const id = randomUUID();
  await onItsOwnConnection((client) =>
    client.query(
      `INSERT INTO media_assets (id, owner_id, kind, purpose, object_key, content_type, bytes, created_by)
       VALUES ($1, NULL, 'image', 'announcement-image', $2, 'image/jpeg', 1, 'staff')`,
      [id, `announcement-image/staff-left/${id}.jpg`],
    ),
  );
  try {
    const before = await committedPhotoRows();
    await replay();
    const after = await committedPhotoRows();
    return { before, after };
  } finally {
    await onItsOwnConnection((client) => client.query('DELETE FROM media_assets WHERE id = $1', [id]));
  }
}
