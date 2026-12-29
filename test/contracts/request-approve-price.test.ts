import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { eq, like } from 'drizzle-orm';
import pg from 'pg';
import type {
  ApiErrorEnvelope,
  BookingWire,
  PendingRequestWire,
  TrainerWire,
} from '../../src/contracts/wire.js';
import { db } from '../../src/db/client.js';
import { bookings, scheduledNotifications } from '../../src/db/schema/schema.js';
import { FIXTURE_IDS, FIXTURE_TODAY } from './_fixture.js';
import { SKIP_WHEN_NO_DB, registerFixtureHooks, registerRequestServicesOn } from './_harness.js';
import * as rs from './_requestServices.js';
import { lessonBody, postLesson, staffServiceApp } from './_staffServiceBook.js';

/**
 * A lesson is booked only at the price the desk showed (O-REQ-EDIT-ORDER; wire 9.3.0-pre.82;
 * designs/req-edit-order.md Revision 3b §3, 3c §2.1; build DECISIONS 1691): pins B18 and B19 and
 * guard G5. The body's `quoted_price_cents` is compared with the price the road would store on the
 * booking; another is 409 `lesson_price_changed`, before anything is written.
 *
 * The design's Tue Dec 29, 9:30 AM is the fixture clock here (Tue 19 May 2026, noon Chicago), and
 * its Sat Jan 2, 10:00 AM is Sat Jun 6, 10:00 AM: the weekdays and the minutes between are kept.
 */

registerFixtureHooks();
registerRequestServicesOn();
afterEach(rs.clearRequestServiceRows);

const MINUTE = 60_000;
/** The design's 9:30 AM plus `n` minutes. */
const after = (n: number) => (): Date => new Date(FIXTURE_TODAY.getTime() + n * MINUTE);
const RACHEL = FIXTURE_IDS.staffRachelId;

type Res = { statusCode: number; body: string };
const error = (res: Res) => (JSON.parse(res.body) as ApiErrorEnvelope).error;

/**
 * The roster write's own statement (`src/auth/staffProvision.ts`, its `ON CONFLICT … DO UPDATE`),
 * typed by hand with every column of Rachel's row as it stands but the price ($2): the one writer
 * of a lesson price in production.
 */
const ROSTER_WRITE = `
  INSERT INTO staff (supabase_uid, name, role, home_locations, expired_at,
                     lesson_price_cents, board_train_eligible)
  SELECT supabase_uid, name, role, home_locations, NULL, $2::int, board_train_eligible
    FROM staff WHERE id = $1
  ON CONFLICT (supabase_uid) DO UPDATE
     SET name = EXCLUDED.name, role = EXCLUDED.role, home_locations = EXCLUDED.home_locations,
         lesson_price_cents = EXCLUDED.lesson_price_cents,
         board_train_eligible = EXCLUDED.board_train_eligible
   WHERE staff.expired_at IS NULL
     AND (staff.name, staff.role, staff.home_locations, staff.lesson_price_cents,
          staff.board_train_eligible)
         IS DISTINCT FROM (EXCLUDED.name, EXCLUDED.role, EXCLUDED.home_locations,
                           EXCLUDED.lesson_price_cents, EXCLUDED.board_train_eligible)`;

/** That write on a connection of its own, open until `commit`; committing twice is a no-op. */
async function openRosterWrite(cents: number): Promise<{ commit: () => Promise<void> }> {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  await client.query('BEGIN');
  const res = await client.query(ROSTER_WRITE, [RACHEL, cents]);
  let open = true;
  const commit = async (): Promise<void> => {
    if (!open) return;
    open = false;
    await client.query('COMMIT').catch(() => undefined);
    await client.end();
  };
  if (res.rowCount !== 1) await commit();
  assert.equal(res.rowCount, 1, 'the roster write wrote no row');
  return { commit };
}

async function rosterWrite(cents: number): Promise<void> {
  await (await openRosterWrite(cents)).commit();
}

/** Rachel's price moved to $175 at 9:31 for `body`, and her $150 given back. */
async function afterHerPriceMoves(body: () => Promise<void>): Promise<void> {
  await rosterWrite(17500);
  try {
    await body();
  } finally {
    await rosterWrite(15000);
  }
}

/**
 * `tap`, sent at $150 while the roster holds Rachel at $175 and has not committed: it waits for the
 * roster (the trainer's row is read `FOR SHARE`), then is refused at $175. Without that lock it answers at
 * once and books $150 beside a price being saved.
 */
async function waitsForTheRoster(tap: () => Promise<Res>): Promise<void> {
  const roster = await openRosterWrite(17500);
  try {
    const answer = tap();
    await rs.blockedOrAnswered(1, answer);
    const waiting = await rs.lockWaits();
    assert.equal(waiting.length, 1, 'the tap did not wait for the roster write');
    await roster.commit();
    refusedOnPrice(await answer);
  } finally {
    await roster.commit();
    await rosterWrite(15000);
  }
}

/** What the desk's trainers list says a lesson with Rachel costs. */
async function listedPrice(): Promise<number | undefined> {
  const res = await rs.staffApp(after(0)).inject({ method: 'GET', url: '/trainers' });
  assert.equal(res.statusCode, 200, res.body);
  return (JSON.parse(res.body) as TrainerWire[]).find((t) => t.staff_id === RACHEL)
    ?.private_lesson_price_cents;
}

/** Allison's request for Waffles with Rachel, sent through her app. */
async function herRequest(over: Record<string, unknown> = {}): Promise<PendingRequestWire> {
  const res = await rs.post(rs.ownerApp(), '/requests', {
    category: 'private-lesson',
    lead_dog_id: FIXTURE_IDS.dog1Id,
    preferred_dates: [...rs.LESSON_TIMES],
    focus: { staff_preference: RACHEL },
    ...over,
  });
  assert.equal(res.statusCode, 201, res.body);
  return JSON.parse(res.body) as PendingRequestWire;
}

/** Every answer queued to her about this request. */
const toldOf = (id: string) =>
  db
    .select({ key: scheduledNotifications.dedupeKey })
    .from(scheduledNotifications)
    .where(like(scheduledNotifications.dedupeKey, `staff-approve:${id}%`));

const staffLessonNotices = () =>
  db
    .select({ key: scheduledNotifications.dedupeKey })
    .from(scheduledNotifications)
    .where(like(scheduledNotifications.dedupeKey, 'staff-booked-lesson:%'));

/** 409 `lesson_price_changed`, whole: its words, and what the road would book now. */
function refusedOnPrice(res: Res, dollars = 175): void {
  assert.equal(res.statusCode, 409, res.body);
  assert.deepEqual(error(res), {
    code: 'lesson_price_changed',
    message: `The trainer's lesson price changed to $${dollars} after this was opened, so nothing was booked.`,
    details: {
      kind: 'lesson_price_changed',
      trainer_staff_id: RACHEL,
      price_cents: dollars * 100,
    },
  });
}

/** A refusal that wrote nothing: the row byte for byte, no booking, nothing queued. */
async function wroteNothing(id: string, road: () => Promise<Res>): Promise<Res> {
  const before = await rs.requestRow(id);
  const bookedBefore = (await rs.testBookings()).map((b) => b.id).sort();
  const res = await rs.movesNothing(road);
  assert.deepEqual(await rs.requestRow(id), before, 'the refusal wrote on the request');
  assert.deepEqual((await rs.testBookings()).map((b) => b.id).sort(), bookedBefore);
  assert.deepEqual(await toldOf(id), [], 'the refusal queued a notice');
  return res;
}

describe('B18: the approve books at the price the desk showed, or not at all (money)', () => {
  test('case 1: opened at $150, the price moves to $175: 409, nothing written; at $175 it books $175', SKIP_WHEN_NO_DB, async () => {
    const request = await herRequest();
    assert.equal(await listedPrice(), 15000);
    await afterHerPriceMoves(async () => {
      refusedOnPrice(
        await wroteNothing(request.id, () =>
          rs.approveLesson(
            request.id,
            { revision: 0, quoted_price_cents: 15000 },
            { app: rs.staffApp(after(2)) },
          ),
        ),
      );
      const row = await rs.requestRow(request.id);
      assert.equal(row?.status, 'submitted');
      assert.equal(row?.revision, 0);

      const again = rs.answered(
        await rs.movesNothing(() =>
          rs.approveLesson(
            request.id,
            { revision: 0, quoted_price_cents: 17500 },
            { app: rs.staffApp(after(3)) },
          ),
        ),
      );
      assert.equal(again.status, 'converted');
      const [booked, ...more] = await rs.testBookings();
      assert.deepEqual(more, []);
      assert.equal(booked?.id, again.converted_booking_id);
      assert.equal(booked?.quotedPriceCents, 17500);
    });
  });

  test("case 2: her note at 9:31:30 too: the request's change is answered first, not the price", SKIP_WHEN_NO_DB, async () => {
    const request = await herRequest();
    await afterHerPriceMoves(async () => {
      const edited = rs.answered(
        await rs.editRequest(
          request.id,
          { notes: { joint: 'Waffles pulls toward squirrels.' } },
          rs.ownerApp(after(1.5)),
        ),
      );
      const res = await wroteNothing(request.id, () =>
        rs.approveLesson(
          request.id,
          { revision: 0, quoted_price_cents: 15000 },
          { app: rs.staffApp(after(2)) },
        ),
      );
      assert.equal(res.statusCode, 409, res.body);
      assert.equal(error(res).code, 'stale_revision');
      assert.deepEqual(error(res).details, {
        kind: 'request_changed',
        revision: edited.revision,
        status: 'submitted',
      });
    });
  });

  test("case 3: a move is compared with its own price, not the trainer's price now", SKIP_WHEN_NO_DB, async () => {
    const lessonId = await rs.plantBooking({
      category: 'private-lesson',
      dogIds: [FIXTURE_IDS.dog1Id],
      scheduledAt: '2026-06-10T20:00:00.000Z',
    });
    const move = await herRequest({ focus: undefined, reschedules_booking_id: lessonId });
    assert.equal(move.move?.price_cents, 15000);
    await afterHerPriceMoves(async () => {
      refusedOnPrice(
        await wroteNothing(move.id, () =>
          rs.approveLesson(
            move.id,
            { revision: 0, quoted_price_cents: 17500 },
            { app: rs.staffApp(after(2)) },
          ),
        ),
        150,
      );
      const accepted = rs.answered(
        await rs.movesNothing(() =>
          rs.approveLesson(
            move.id,
            { revision: 0, quoted_price_cents: 15000 },
            { app: rs.staffApp(after(2)) },
          ),
        ),
      );
      const booked = (await rs.testBookings()).find((b) => b.id === accepted.converted_booking_id);
      assert.equal(booked?.quotedPriceCents, 15000);
    });
  });

  for (const [n, category, body, words] of [
    [
      4,
      'board-and-train',
      { dropoff_at: rs.BT_STARTS[0], pickup_at: rs.BT_PICKUP, trainer_staff_id: RACHEL },
      "quoted_price_cents is not taken when approving a board-and-train request: its price is the two-week program's",
    ],
    [
      5,
      'boarding',
      { scheduled_at: rs.BT_STARTS[0], pickup_at: rs.BT_PICKUP, location: 'fayetteville' },
      'quoted_price_cents is not taken when approving a boarding request: a boarding approve books no price',
    ],
  ] as const) {
    test(`case ${n}: a ${category} approve takes no price: 422 in words, nothing written; without the key it is approved`, SKIP_WHEN_NO_DB, async () => {
      const id = await rs.plantRequest({ category, preferredDates: [rs.BT_STARTS[0]] });
      const res = await wroteNothing(id, () =>
        rs.approve(id, { ...body, revision: 0, quoted_price_cents: 15000 }),
      );
      assert.equal(res.statusCode, 422, res.body);
      assert.deepEqual(error(res), { code: 'invalid_payload', message: words });
      rs.answered(await rs.approve(id, { ...body, revision: 0 }));
    });
  }

  test('case 6: confirmed while the roster is saving $175: it waits for the roster, then 409, nothing written', SKIP_WHEN_NO_DB, async () => {
    const request = await herRequest();
    await waitsForTheRoster(() =>
      wroteNothing(request.id, () =>
        rs.approveLesson(
          request.id,
          { revision: 0, quoted_price_cents: 15000 },
          { app: rs.staffApp(after(2)) },
        ),
      ),
    );
  });
});

describe("B19: the staff lesson book, at the price the desk showed, or not at all (money)", () => {
  test('read at $150, moved to $175: 409, no booking and no notice; at $175 it books $175', SKIP_WHEN_NO_DB, async () => {
    assert.equal(await listedPrice(), 15000);
    await afterHerPriceMoves(async () => {
      const { app } = staffServiceApp(undefined, after(2));
      refusedOnPrice(
        await rs.movesNothing(() =>
          postLesson(app, FIXTURE_IDS.ownerId, lessonBody({ quoted_price_cents: 15000 })),
        ),
      );
      assert.deepEqual(await rs.testBookings(), []);
      assert.deepEqual(await staffLessonNotices(), []);

      const res = await rs.movesNothing(() =>
        postLesson(app, FIXTURE_IDS.ownerId, lessonBody({ quoted_price_cents: 17500 })),
      );
      assert.equal(res.statusCode, 201, res.body);
      const wire = JSON.parse(res.body) as BookingWire;
      assert.equal(wire.quoted_price_cents, 17500);
      const [row] = await db.select().from(bookings).where(eq(bookings.id, wire.id));
      assert.equal(row?.quotedPriceCents, 17500);
    });
  });

  test('case 2: booked while the roster is saving $175: it waits for the roster, then 409, no booking and no notice', SKIP_WHEN_NO_DB, async () => {
    const { app } = staffServiceApp(undefined, after(2));
    await waitsForTheRoster(() =>
      rs.movesNothing(() =>
        postLesson(app, FIXTURE_IDS.ownerId, lessonBody({ quoted_price_cents: 15000 })),
      ),
    );
    assert.deepEqual(await rs.testBookings(), []);
    assert.deepEqual(await staffLessonNotices(), []);
  });
});

describe('G5 (guard): no price sent is no check, as before', () => {
  test('case 1: the approve books at the price read then', SKIP_WHEN_NO_DB, async () => {
    const request = await herRequest();
    await afterHerPriceMoves(async () => {
      const wire = rs.answered(await rs.movesNothing(() => rs.approveLesson(request.id)));
      const [booked] = await rs.testBookings();
      assert.equal(booked?.id, wire.converted_booking_id);
      assert.equal(booked?.quotedPriceCents, 17500);
    });
  });

  test('case 2: the staff book books at the price read then', SKIP_WHEN_NO_DB, async () => {
    await afterHerPriceMoves(async () => {
      const { app } = staffServiceApp(undefined, after(2));
      const res = await rs.movesNothing(() =>
        postLesson(app, FIXTURE_IDS.ownerId, lessonBody()),
      );
      assert.equal(res.statusCode, 201, res.body);
      assert.equal((JSON.parse(res.body) as BookingWire).quoted_price_cents, 17500);
    });
  });
});
