import type { MediaWire } from '../contracts/wire.js';
import { db } from '../db/client.js';
import { mediaAssetsRepository } from '../db/repositories/mediaAssetsRepository.js';
import type { Tx } from '../db/tx.js';
import type { R2Client } from './r2.js';
import { signMediaUrls } from '../routes/media.js';

/**
 * The photos and videos of these class weeks (item 110 Slice 2, R3.5): live files only, oldest
 * first, in one query, each signed as `GET /media/:id` signs (a 5-minute link), grouped by week.
 * A week with none answers `[]`. Called by `GET /cohorts/:id/weeks`, `GET /staff/cohorts/:id`,
 * and by `PATCH /staff/class-meetings/:id` with its one week AFTER its transaction, on the first
 * answer and on a replay alike (r1 M1): a link is signed at each answer and never stored.
 */
export async function classWeekMedia(
  meetingIds: readonly string[],
  r2: R2Client,
  runner: Tx | typeof db = db,
): Promise<Map<string, MediaWire[]>> {
  const byWeek = new Map<string, MediaWire[]>(meetingIds.map((id) => [id, []]));
  const rows = await mediaAssetsRepository.findLiveByMeetingIds(meetingIds, runner);
  const signed = await Promise.all(rows.map((row) => signMediaUrls(row, r2)));
  rows.forEach((row, i) => {
    const wire = signed[i];
    if (row.classMeetingId === null || wire === undefined) return;
    byWeek.get(row.classMeetingId)?.push(wire);
  });
  return byWeek;
}
