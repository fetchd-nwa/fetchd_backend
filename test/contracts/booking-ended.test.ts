import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { eq } from 'drizzle-orm';
import type { BookingWire } from '../../src/contracts/wire.js';
import { db } from '../../src/db/client.js';
import { bookings } from '../../src/db/schema/schema.js';
import { FIXTURE_IDS } from './_fixture.js';
import { SKIP_WHEN_NO_DB, registerFixtureHooks, registerRequestServicesOn } from './_harness.js';
import * as rs from './_requestServices.js';

/**
 * Item 103 Slice 2, `BookingWire.ended` (designs/approval-system-103.md R5.1b.1, R5.1b.2; pin
 * B27). "Over" is the server's Past bucket (`isInView(row, 'past', now, …)`): not cancelled, and
 * the start plus `duration_minutes` (60 when absent) at or before the read's now. `status` never
 * says it: the server leaves a lesson `'upcoming'` after it ends. Private lessons only.
 *
 * Waffles's lesson with Rachel is Wed Dec 23, 3:00 PM Chicago (CST), 90 minutes, $150.
 */

registerFixtureHooks();
registerRequestServicesOn();
afterEach(rs.clearRequestServiceRows);

const clock = (d: Date) => (): Date => d;
const START = '2026-12-23T21:00:00.000Z';
const BEFORE = new Date('2026-12-23T20:59:00.000Z'); // 2:59 PM
const UNDER_WAY = new Date('2026-12-23T21:30:00.000Z'); // 3:30 PM
const AFTER = new Date('2026-12-23T22:30:00.000Z'); // 4:30 PM

async function plant(over: {
  dogIds?: readonly string[];
  scheduledAt?: string;
  durationMinutes?: number | null;
  trainerStaffId?: string;
  quotedPriceCents?: number;
  cancelledByHer?: boolean;
}): Promise<string> {
  const id = await rs.plantBooking({
    category: 'private-lesson',
    dogIds: over.dogIds ?? [FIXTURE_IDS.dog1Id],
    scheduledAt: over.scheduledAt ?? START,
    ...(over.cancelledByHer === true ? { cancelled: true } : {}),
  });
  await db
    .update(bookings)
    .set({
      durationMinutes: over.durationMinutes === undefined ? 90 : over.durationMinutes,
      ...(over.trainerStaffId !== undefined ? { trainerStaffId: over.trainerStaffId } : {}),
      ...(over.quotedPriceCents !== undefined ? { quotedPriceCents: over.quotedPriceCents } : {}),
      ...(over.cancelledByHer === true ? { cancelledBy: 'owner' as const } : {}),
    })
    .where(eq(bookings.id, id));
  return id;
}

async function list(view: 'upcoming' | 'past', now: Date): Promise<BookingWire[]> {
  const res = await rs.ownerApp(clock(now)).inject({ method: 'GET', url: `/bookings?view=${view}` });
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body) as BookingWire[];
}

async function one(id: string, now: Date): Promise<BookingWire> {
  const res = await rs.ownerApp(clock(now)).inject({ method: 'GET', url: `/bookings/${id}` });
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body) as BookingWire;
}

async function staffRow(id: string, now: Date): Promise<BookingWire | undefined> {
  const res = await rs.staffApp(clock(now)).inject({ method: 'GET', url: '/staff/bookings' });
  assert.equal(res.statusCode, 200, res.body);
  return (JSON.parse(res.body) as BookingWire[]).find((b) => b.id === id);
}

describe('B27: ended is the Past bucket (M1)', () => {
  test('2:59 PM: Upcoming, ended false', SKIP_WHEN_NO_DB, async () => {
    const id = await plant({});
    const row = (await list('upcoming', BEFORE)).find((b) => b.id === id);
    assert.equal(row?.ended, false);
    assert.equal((await one(id, BEFORE)).ended, false);
    assert.equal((await staffRow(id, BEFORE))?.ended, false);
  });

  test('3:30 PM, under way: still Upcoming, ended false, can_cancel false', SKIP_WHEN_NO_DB, async () => {
    const id = await plant({});
    const row = (await list('upcoming', UNDER_WAY)).find((b) => b.id === id);
    assert.ok(row, 'under way is Upcoming');
    assert.equal(row.ended, false);
    assert.equal(row.can_cancel, false);
    assert.equal((await one(id, UNDER_WAY)).ended, false);
  });

  test("4:30 PM: Past, ended true, and status still 'upcoming'; the staff read says the same", SKIP_WHEN_NO_DB, async () => {
    const id = await plant({});
    assert.equal((await list('upcoming', AFTER)).find((b) => b.id === id), undefined);
    const row = (await list('past', AFTER)).find((b) => b.id === id);
    assert.equal(row?.ended, true);
    assert.equal(row?.status, 'upcoming');
    const read = await one(id, AFTER);
    assert.equal(read.ended, true);
    assert.equal(read.status, 'upcoming');
    assert.equal((await staffRow(id, AFTER))?.ended, true);
  });

  test("Lola's lesson with Shanthi ($200) at the same hour, cancelled by Allison: ended false at 4:30 PM, in neither list", SKIP_WHEN_NO_DB, async () => {
    const id = await plant({
      dogIds: [FIXTURE_IDS.dog2Id],
      trainerStaffId: FIXTURE_IDS.staffShanthiId,
      quotedPriceCents: 20000,
      cancelledByHer: true,
    });
    assert.equal((await one(id, AFTER)).ended, false);
    assert.equal((await list('past', AFTER)).find((b) => b.id === id), undefined);
    assert.equal((await list('upcoming', AFTER)).find((b) => b.id === id), undefined);
  });

  test('a lesson stored with no length ends at its start plus 60 minutes', SKIP_WHEN_NO_DB, async () => {
    const id = await plant({ durationMinutes: null });
    assert.equal((await one(id, new Date('2026-12-23T21:59:00.000Z'))).ended, false);
    assert.equal((await one(id, new Date('2026-12-23T22:00:00.000Z'))).ended, true);
  });

  test('a day-school row carries no ended', SKIP_WHEN_NO_DB, async () => {
    await plant({});
    const rows = await list('past', AFTER);
    const others = rows.filter((b) => b.category !== 'private-lesson');
    assert.ok(others.some((b) => b.category === 'day-school'), 'the fixture has a past day-school row');
    assert.ok(others.every((b) => !('ended' in b)), JSON.stringify(others.map((b) => b.ended)));
    assert.ok(rows.filter((b) => b.category === 'private-lesson').every((b) => typeof b.ended === 'boolean'));
  });
});
