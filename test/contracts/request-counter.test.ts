import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, test } from 'node:test';
import { eq } from 'drizzle-orm';
import type { ApiErrorEnvelope, PendingRequestWire } from '../../src/contracts/wire.js';
import { db } from '../../src/db/client.js';
import { dogs, pendingRequests } from '../../src/db/schema/schema.js';
import { FIXTURE_IDS, FIXTURE_TODAY } from './_fixture.js';
import {
  FIXTURE_OWNER_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  registerFixtureHooks,
  registerRequestServicesOn,
} from './_harness.js';
import * as rs from './_requestServices.js';

/**
 * `POST /staff/requests/:id/counter` (wire 9.3.0-pre.3; her #55, #98 and #103;
 * designs/request-approve-check-and-counter.md §9.3 as amended by approval-system-103.md R4.5):
 * staff answer a request with their own time, place or dates. It books nothing and moves $0; the
 * family answers it (`request-confirm.test.ts`).
 */

registerFixtureHooks();
registerRequestServicesOn();
afterEach(rs.clearRequestServiceRows);

type Res = { statusCode: number; body: string };
const error = (res: Res) => (JSON.parse(res.body) as ApiErrorEnvelope).error;

/** Refused, and nothing written: the row as it was, and no booking. */
async function refused(
  id: string,
  road: () => Promise<Res>,
  status: number,
  code: string,
  message?: string,
): Promise<void> {
  const before = await rs.requestRow(id);
  const res = await road();
  assert.equal(res.statusCode, status, res.body);
  assert.equal(error(res).code, code, res.body);
  if (message !== undefined) assert.equal(error(res).message, message);
  assert.deepEqual(await rs.requestRow(id), before, 'the refusal wrote something');
  assert.equal((await rs.testBookings()).length, 0);
}

const HERS =
  "scheduled_at is one of the family's own times: confirm it instead, or suggest another place with it";

describe('a lesson suggestion', () => {
  test(
    'Rachel suggests Fri 5 Jun 16:00: the terms and her quote are stored, nothing is booked, $0',
    SKIP_WHEN_NO_DB,
    async () => {
      const id = await rs.plantRequest({ category: 'private-lesson', staffPreference: 'any' });
      const wire = rs.answered(
        await rs.movesNothing(() => rs.counterLesson(id, { notes: '  Bring treats. ' })),
      );
      assert.deepEqual(
        {
          status: wire.status,
          countered_at: wire.countered_at,
          approved_scheduled_at: wire.approved_scheduled_at,
          approved_duration_minutes: wire.approved_duration_minutes,
          approved_location: wire.approved_location,
          approved_trainer: wire.approved_trainer,
          approved_price_cents: wire.approved_price_cents,
          approved_by_staff_id: wire.approved_by_staff_id,
          staff_note: wire.staff_note,
        },
        {
          status: 'approved-awaiting-payment',
          countered_at: FIXTURE_TODAY.toISOString(),
          approved_scheduled_at: rs.SUGGESTED_TIME,
          approved_duration_minutes: 60,
          approved_location: 'fayetteville',
          approved_trainer: { staff_id: FIXTURE_IDS.staffRachelId, name: 'Rachel' },
          approved_price_cents: 15000,
          approved_by_staff_id: FIXTURE_IDS.staffShanthiId,
          staff_note: 'Bring treats.',
        },
      );
      for (const absent of ['approved_lesson_address', 'approved_dropoff_at', 'closed_by'] as const) {
        assert.equal(absent in wire, false, absent);
      }
      assert.equal((await rs.testBookings()).length, 0, 'nothing is booked before her yes');
      // The queue the portal reads, and her own read, carry the same suggestion.
      for (const [app, url] of [
        [rs.staffApp(), '/staff/requests?status=approved-awaiting-payment'],
        [rs.ownerApp(), '/requests'],
      ] as const) {
        const rows = (await app.inject({ method: 'GET', url })).json() as PendingRequestWire[];
        const row = rows.find((r) => r.id === id);
        assert.deepEqual(
          [row?.countered_at, row?.approved_scheduled_at, row?.staff_note],
          [wire.countered_at, wire.approved_scheduled_at, wire.staff_note],
          url,
        );
      }
    },
  );

  test('a length staff give is kept; outside 15..240, an unknown key or an owner → refused', SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({ category: 'private-lesson' });
    await refused(id, () => rs.counterLesson(id, { duration_minutes: 14 }), 400, 'bad_request');
    await refused(id, () => rs.counterLesson(id, { price_cents: 1 }), 400, 'bad_request');
    await refused(id, () => rs.counterLesson(id, { notes: 'x'.repeat(2001) }), 400, 'bad_request');
    const asOwner = rs.staffApp(undefined, FIXTURE_OWNER_PRINCIPAL);
    await refused(id, () => rs.counterLesson(id, {}, { app: asOwner }), 403, 'forbidden');
    const wire = rs.answered(await rs.counterLesson(id, { duration_minutes: 90 }));
    assert.equal(wire.approved_duration_minutes, 90);
  });

  test('one of her own times → 422; a past time → 422; past the horizon → 422', SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({ category: 'private-lesson' });
    await refused(id, () => rs.counterLesson(id, { scheduled_at: rs.LESSON_TIMES[1] }), 422, 'invalid_payload', HERS);
    // The same instant, spelled with Chicago's offset.
    await refused(id, () => rs.counterLesson(id, { scheduled_at: '2026-06-06T14:00:00-05:00' }), 422, 'invalid_payload', HERS);
    await refused(
      id,
      () => rs.counterLesson(id, { scheduled_at: rs.PAST_TIME }),
      422,
      'invalid_payload',
      `scheduled_at ${rs.PAST_TIME} is in the past`,
    );
    await refused(
      id,
      () => rs.counterLesson(id, { scheduled_at: '2027-06-05T21:00:00.000Z' }),
      422,
      'beyond_booking_horizon',
    );
  });

  test('a missing time, campus or trainer, and a stay window → 422', SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({ category: 'private-lesson' });
    for (const over of [
      { scheduled_at: undefined },
      { location: undefined },
      { trainer_staff_id: undefined },
      { dropoff_at: rs.SUGGESTED_START },
      { pickup_at: rs.SUGGESTED_PICKUP },
    ]) {
      await refused(id, () => rs.counterLesson(id, over), 422, 'invalid_payload');
    }
  });

  test('a trainer other than the one she named, and one with no lesson price → 422', SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({
      category: 'private-lesson',
      staffPreference: FIXTURE_IDS.staffRachelId,
    });
    await refused(
      id,
      () => rs.counterLesson(id, { trainer_staff_id: FIXTURE_IDS.staffShanthiId }),
      422,
      'invalid_payload',
      'this family asked for Rachel: suggest a time with Rachel, or ask them to edit the request',
    );
    const anyone = await rs.plantRequest({ category: 'private-lesson' });
    await refused(
      anyone,
      () => rs.counterLesson(anyone, { trainer_staff_id: FIXTURE_IDS.staffDonavanId }),
      422,
      'invalid_payload',
    );
  });

  test('a dog she has removed → 422', SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({ category: 'private-lesson' });
    await db.update(dogs).set({ expiredAt: '2026-05-18T12:00:00Z' }).where(eq(dogs.id, FIXTURE_IDS.dog1Id));
    try {
      await refused(id, () => rs.counterLesson(id), 422, 'invalid_payload');
    } finally {
      await db.update(dogs).set({ expiredAt: null }).where(eq(dogs.id, FIXTURE_IDS.dog1Id));
    }
  });

  test(
    'Rachel already teaches then → 409 trainer_unavailable, naming that lesson; one ending at 4:00 does not block 4:00',
    SKIP_WHEN_NO_DB,
    async () => {
      // Fri 5 Jun 15:30 for an hour overlaps 16:00.
      const busy = await rs.plantBooking({
        category: 'private-lesson',
        dogIds: [FIXTURE_IDS.dog2Id],
        scheduledAt: '2026-06-05T20:30:00.000Z',
      });
      const id = await rs.plantRequest({ category: 'private-lesson' });
      const res = await rs.counterLesson(id);
      assert.equal(res.statusCode, 409, res.body);
      assert.deepEqual(error(res), {
        ...error(res),
        code: 'trainer_unavailable',
        message: 'Rachel has a private lesson Fri 5 Jun 15:30–16:30, so nothing was booked.',
        details: {
          kind: 'trainer_unavailable',
          booking_id: busy,
          starts_at: '2026-06-05T20:30:00.000Z',
          ends_at: '2026-06-05T21:30:00.000Z',
        },
      });
      assert.equal((await rs.requestRow(id))?.status, 'submitted');
      // It ends at 16:30, so 16:30 is free; and 14:30 to 15:30 ends where it starts.
      rs.answered(await rs.counterLesson(id, { scheduled_at: '2026-06-05T21:30:00.000Z' }));
      rs.answered(await rs.counterLesson(id, { scheduled_at: '2026-06-05T19:30:00.000Z' }));
      // Shanthi is free then, and so is Rachel once the lesson is cancelled.
      rs.answered(await rs.counterLesson(id, { trainer_staff_id: FIXTURE_IDS.staffShanthiId }));
      const cancelled = await rs.post(rs.staffApp(), `/staff/bookings/${busy}/cancel`, {});
      assert.equal(cancelled.statusCode, 200, cancelled.body);
      rs.answered(await rs.counterLesson(id));
    },
  );

  test("a place staff suggest (her #98): kept, even at one of her own times; incomplete → 422", SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({ category: 'private-lesson', lessonSetting: 'home' });
    await refused(
      id,
      () => rs.counterLesson(id, { lesson_address: { ...rs.WILSON_PARK, zip: ' ' } }),
      422,
      'invalid_payload',
    );
    const wire = rs.answered(
      await rs.counterLesson(id, {
        scheduled_at: rs.LESSON_TIMES[0],
        lesson_address: { ...rs.WILSON_PARK, line1: ' 1 Wilson Park Dr ', line2: ' ' },
      }),
    );
    assert.deepEqual(wire.approved_lesson_address, rs.WILSON_PARK);
    assert.equal(wire.lesson_setting, 'home', 'her own setting stands on the request');
  });

  // Code r1 M2 (Fable): staff type what they like here, her home with its "Apt 2" left out included.
  test('a suggested place: staff read it only while the suggestion waits; she always does', SKIP_WHEN_NO_DB, async () => {
    const readBy = async (who: 'staff' | 'her', id: string) => {
      const [app, url] =
        who === 'staff' ? ([rs.staffApp(), '/staff/requests'] as const) : ([rs.ownerApp(), '/requests'] as const);
      const rows = (await app.inject({ method: 'GET', url })).json() as PendingRequestWire[];
      return rows.find((r) => r.id === id)?.approved_lesson_address;
    };
    for (const [end, close] of [
      ['taken back', (id: string) => rs.deny(id)],
      ['withdrawn', (id: string) => rs.withdraw(id)],
      ['booked', (id: string, countered_at: string | undefined) => rs.confirm(id, { payload: { countered_at } })],
    ] as const) {
      const id = await rs.plantRequest({ category: 'private-lesson' });
      const { countered_at } = rs.answered(await rs.counterLesson(id, { lesson_address: rs.WILSON_PARK }));
      assert.deepEqual(await readBy('staff', id), rs.WILSON_PARK, 'while it waits');
      const closed = await close(id, countered_at);
      assert.equal(closed.statusCode, 200, closed.body);
      if (end === 'taken back') assert.equal('approved_lesson_address' in rs.answered(closed), false, 'the deny’s answer');
      assert.equal(await readBy('staff', id), undefined, end);
      assert.deepEqual(await readBy('her', id), rs.WILSON_PARK, end);
      await rs.clearRequestServiceRows();
    }
  });

  test('her home retyped is still her home; another house on her street is not', SKIP_WHEN_NO_DB, async () => {
    const home = { line1: '12-14 Oak St', line2: "O'Neil House, Apt 2", city: 'Fayetteville', state: 'AR', zip: '72701' };
    const id = await rs.plantRequest({ category: 'private-lesson', lessonSetting: 'home', lessonAddress: home });
    const suggest = (part: Partial<typeof home>) =>
      rs.counterLesson(id, { scheduled_at: rs.LESSON_TIMES[0], lesson_address: { ...home, ...part } });
    for (const retyped of [
      { line1: '12-14 oak st.' },
      { line1: '12-14  Oak   St,', city: 'FAYETTEVILLE', state: 'A.R.' },
      { line2: 'ONeil House apt. 2' },
    ]) {
      await refused(id, () => suggest(retyped), 422, 'invalid_payload', HERS);
    }
    const other = rs.answered(await suggest({ line1: '1214 Oak St' }));
    assert.equal(other.approved_lesson_address?.line1, '1214 Oak St');
  });

  // Code r1 L3 (Fable): Postgres text holds no NUL. O-ANNOUNCE-FIXES S6 (designs/o-announce-fixes.md
  // §9; main DECISIONS 1497): the NUL was dropped and the rest saved, and a part of only a NUL was
  // 422 `invalid_payload`. The hook now refuses each before the handler, naming the part.
  test('a NUL in a place is 400 naming the part, on a suggestion and on her own request; a part of only a NUL too', SKIP_WHEN_NO_DB, async () => {
    const nul = { ...rs.WILSON_PARK, line1: '1 Wil\0son Park Dr\0' };
    const at = (part: string) => `invalid body: lesson_address.${part}: must not hold a NUL character`;
    const id = await rs.plantRequest({ category: 'private-lesson' });
    await refused(id, () => rs.counterLesson(id, { lesson_address: { ...rs.WILSON_PARK, zip: '\0' } }), 400, 'bad_request', at('zip'));
    await refused(id, () => rs.counterLesson(id, { lesson_address: nul }), 400, 'bad_request', at('line1'));
    await rs.clearRequestServiceRows();
    const hers = () =>
      db.select({ id: pendingRequests.id }).from(pendingRequests).where(eq(pendingRequests.ownerId, FIXTURE_IDS.ownerId));
    const before = await hers();
    const sent = await rs.post(rs.ownerApp(), '/requests', {
      lead_dog_id: FIXTURE_IDS.dog1Id,
      category: 'private-lesson',
      preferred_dates: [rs.LESSON_TIMES[0]],
      lesson_setting: 'public',
      lesson_address: nul,
    });
    assert.equal(sent.statusCode, 400, sent.body);
    assert.deepEqual(error(sent), { code: 'bad_request', message: at('line1') });
    assert.deepEqual(await hers(), before, 'no request was written');
  });

  test('her own place sent back is no place: at her own time it is the approve’s job (r6 L3)', SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({
      category: 'private-lesson',
      lessonSetting: 'home',
      lessonAddress: rs.WILSON_PARK,
    });
    const same = { lesson_address: { ...rs.WILSON_PARK, city: ' Fayetteville ' } };
    await refused(
      id,
      () => rs.counterLesson(id, { ...same, scheduled_at: rs.LESSON_TIMES[0] }),
      422,
      'invalid_payload',
      HERS,
    );
    const wire = rs.answered(await rs.counterLesson(id, same));
    assert.equal('approved_lesson_address' in wire, false, 'hers stands');
  });

  test('a second suggestion replaces every term, and is strictly later on a frozen clock', SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({ category: 'private-lesson' });
    const first = rs.answered(
      await rs.counterLesson(id, { lesson_address: rs.WILSON_PARK, notes: 'One', duration_minutes: 90 }),
    );
    const second = rs.answered(
      await rs.counterLesson(id, { trainer_staff_id: FIXTURE_IDS.staffShanthiId, location: 'bentonville' }),
    );
    assert.equal(Date.parse(second.countered_at ?? ''), Date.parse(first.countered_at ?? '') + 1);
    assert.equal(second.approved_price_cents, 20000, "the new trainer's price");
    assert.equal(second.approved_duration_minutes, 60);
    assert.equal(second.approved_location, 'bentonville');
    assert.equal('approved_lesson_address' in second, false);
    assert.equal('staff_note' in second, false);
    // A clock that moved on is used as it stands.
    const later = new Date(FIXTURE_TODAY.getTime() + 60_000);
    const third = rs.answered(await rs.counterLesson(id, {}, { app: rs.staffApp(() => later) }));
    assert.equal(third.countered_at, later.toISOString());
  });
});

// Code r1 M1 (both seats): staff correct an answer that waits for her. The approve takes only a
// submitted request, so refusing her own time here left a take-back as the only way out.
describe('a suggestion on a request already waiting for her takes one of her own times', () => {
  test('a lesson: her own Sat 6 Jun 10:00, at her own place, replaces the suggestion; she still says yes', SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({
      category: 'private-lesson',
      lessonSetting: 'home',
      lessonAddress: rs.WILSON_PARK,
    });
    const first = rs.answered(await rs.counterLesson(id));
    const hers = { scheduled_at: rs.LESSON_TIMES[0], lesson_address: rs.WILSON_PARK };
    const second = rs.answered(await rs.movesNothing(() => rs.counterLesson(id, hers)));
    assert.equal(second.approved_scheduled_at, rs.LESSON_TIMES[0]);
    assert.equal('approved_lesson_address' in second, false, 'her own place stands');
    assert.equal(Date.parse(second.countered_at ?? ''), Date.parse(first.countered_at ?? '') + 1);
    await rs.deliverQueuedNotices();
    const told = (await rs.answersTold(id)).filter((n) => n.status === 'sent');
    assert.deepEqual(
      told.map((n) => [n.title, n.body]),
      [['New time suggested', 'Rachel can do Sat Jun 6, 10:00 AM for Waffles. Tap to answer.']],
    );
    const stale = await rs.confirm(id, { payload: { countered_at: first.countered_at } });
    assert.equal(stale.statusCode, 409, stale.body);
    const yes = await rs.confirm(id, { payload: { countered_at: second.countered_at } });
    assert.equal(yes.statusCode, 200, yes.body);
    const [lesson] = await rs.testBookings();
    assert.deepEqual([lesson?.lessonSetting, lesson?.lessonAddressLine1], ['home', rs.WILSON_PARK.line1]);
  });

  test('a Board & Train: the start staff approved, with the hand-back put right', SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({ category: 'board-and-train' });
    rs.answered(await rs.approveBoardTrain(id));
    const right = { dropoff_at: rs.BT_STARTS[0], pickup_at: '2026-06-13T20:00:00.000Z' };
    const { countered_at } = rs.answered(
      await rs.movesNothing(() => rs.counterBoardTrain(id, right)),
    );
    assert.equal(countered_at, FIXTURE_TODAY.toISOString());
    // The yes to the approval it replaced books nothing.
    const stale = await rs.confirm(id);
    assert.equal(stale.statusCode, 409, stale.body);
    const yes = await rs.confirm(id, { payload: { countered_at } });
    assert.equal(yes.statusCode, 200, yes.body);
    const [stay] = await rs.testBookings();
    assert.equal(Date.parse(stay?.pickupAt ?? ''), Date.parse(right.pickup_at));
    assert.equal(stay?.quotedPriceCents, rs.B_AND_T_PRICE_CENTS);
  });

  test('once her edit returns it to the school, her own times are the approve’s again', SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({ category: 'private-lesson' });
    rs.answered(await rs.counterLesson(id));
    rs.answered(await rs.editRequest(id, { notes: { joint: 'Gate code 4412' } }));
    await refused(id, () => rs.counterLesson(id, { scheduled_at: rs.LESSON_TIMES[0] }), 422, 'invalid_payload', HERS);
  });
});

describe('a Board & Train suggestion', () => {
  test('dates that are not her starts: stored with the flat price, and they replace an approval', SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({ category: 'board-and-train' });
    rs.answered(await rs.approveBoardTrain(id));
    const wire = rs.answered(
      await rs.movesNothing(() => rs.counterBoardTrain(id, { notes: 'Two days later.' })),
    );
    assert.equal(wire.status, 'approved-awaiting-payment');
    assert.equal(wire.countered_at, FIXTURE_TODAY.toISOString());
    assert.equal(wire.approved_dropoff_at, rs.SUGGESTED_START);
    assert.equal(wire.approved_pickup_at, rs.SUGGESTED_PICKUP);
    assert.equal(wire.approved_price_cents, rs.B_AND_T_PRICE_CENTS);
    assert.equal(wire.staff_note, 'Two days later.');
    assert.equal('approved_scheduled_at' in wire, false);
    assert.equal((await rs.testBookings()).length, 0);
  });

  test("one of her starts, a past one, a same-day hand-back, a lesson's keys → 422", SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({ category: 'board-and-train' });
    await refused(
      id,
      () => rs.counterBoardTrain(id, { dropoff_at: rs.BT_STARTS[1] }),
      422,
      'invalid_payload',
      "dropoff_at is one of the family's own starts: approve it instead",
    );
    for (const over of [
      { dropoff_at: rs.PAST_TIME },
      { dropoff_at: undefined },
      { pickup_at: undefined },
      { pickup_at: '2026-06-03T22:00:00.000Z' },
      { trainer_staff_id: FIXTURE_IDS.staffDonavanId },
      { scheduled_at: rs.SUGGESTED_TIME },
      { location: 'fayetteville' },
      { duration_minutes: 60 },
      { lesson_address: rs.WILSON_PARK },
    ]) {
      await refused(id, () => rs.counterBoardTrain(id, over), 422, 'invalid_payload');
    }
  });

  test("another of the dog's stays over the dates → 422: suggest others", SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({ category: 'board-and-train' });
    // The fixture's boarding stay for Waffles: Mon 15 – Sat 20 Jun.
    await refused(
      id,
      () => rs.counterBoardTrain(id, { pickup_at: '2026-06-16T20:00:00.000Z' }),
      422,
      'invalid_payload',
      'Waffles already has a stay booked Mon 15 Jun – Sat 20 Jun. Suggest other dates.',
    );
  });
});

describe('when a request takes no suggestion', () => {
  test('boarding → 422; converted, cancelled → 409; unknown → 404', SKIP_WHEN_NO_DB, async () => {
    const boarding = await rs.plantRequest({ category: 'boarding' });
    await refused(boarding, () => rs.counterBoardTrain(boarding), 422, 'invalid_payload');
    const gone = await rs.plantRequest({ category: 'private-lesson' });
    rs.answered(await rs.deny(gone));
    await refused(gone, () => rs.counterLesson(gone), 409, 'conflict');
    const unknown = await rs.counterLesson(randomUUID());
    assert.equal(unknown.statusCode, 404, unknown.body);
    const booked = await rs.plantRequest({ category: 'private-lesson' });
    rs.answered(await rs.approveLesson(booked));
    const late = await rs.counterLesson(booked);
    assert.equal(late.statusCode, 409, late.body);
    assert.equal(error(late).code, 'conflict');
  });

  test('the approve takes only a submitted request, so a suggestion is answered by her', SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({ category: 'private-lesson' });
    rs.answered(await rs.counterLesson(id));
    await refused(id, () => rs.approveLesson(id), 409, 'conflict');
    const [row] = await db
      .select({ status: pendingRequests.status })
      .from(pendingRequests)
      .where(eq(pendingRequests.id, id));
    assert.equal(row?.status, 'approved-awaiting-payment');
  });
});

// O-REQ-EDIT-ORDER (wire 9.3.0-pre.17; designs/req-edit-order.md §4, pins B3, B4, B5 and B8): a verb or
// an edit names the `revision` the request had when it was opened, and another is 409. The design's
// Amber suggests Sat 12 Dec 11:00; here Rachel's time is Fri 5 Jun 16:00, not one of hers either.
describe('edit order: answered on the request as it was read', () => {
  const READ_AGAIN =
    'This request changed after you opened it, so nothing was done. Read it again.';

  /** 409 `stale_revision`, whole, with the row as it was. */
  async function changed(
    id: string,
    road: () => Promise<Res>,
    details: Record<string, unknown>,
  ): Promise<void> {
    const before = await rs.requestRow(id);
    const told = await rs.answersTold(id);
    const res = await rs.movesNothing(road);
    assert.equal(res.statusCode, 409, res.body);
    assert.deepEqual(error(res), {
      code: 'stale_revision',
      message: READ_AGAIN,
      details: { kind: 'request_changed', ...details },
    });
    assert.deepEqual(await rs.requestRow(id), before, 'the refusal wrote on the request');
    assert.deepEqual(await rs.answersTold(id), told, 'the refusal told her something');
  }

  test('B3: her PATCH of revision alone names nothing: the suggestion, its countered_at and its notice stand', SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({ category: 'private-lesson' });
    const suggested = rs.answered(await rs.counterLesson(id, { revision: 0 }));
    const before = await rs.requestRow(id);
    const same = rs.answered(await rs.editRequest(id, { revision: suggested.revision }));
    assert.deepEqual(same, suggested);
    assert.deepEqual(await rs.requestRow(id), before);
    assert.deepEqual((await rs.answersTold(id)).map((r) => r.status), ['pending']);
  });

  test("B4: a decline opened on New meets a suggestion sent since: 409, the suggestion still waits, no decline is told", SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({ category: 'private-lesson' });
    rs.answered(await rs.counterLesson(id, { revision: 0 }, { app: rs.staffApp(undefined, rs.AMBER) }));
    await changed(
      id,
      () => rs.post(rs.staffApp(), `/staff/requests/${id}/deny`, { revision: 0, reason: 'Fully booked then' }),
      { revision: 1, status: 'approved-awaiting-payment' },
    );
  });

  test('B5: two suggestions opened on the same revision: the first is stored, the second 409; one notice', SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({ category: 'private-lesson' });
    const first = rs.answered(
      await rs.counterLesson(id, { revision: 0 }, { app: rs.staffApp(undefined, rs.AMBER) }),
    );
    await changed(id, () => rs.counterLesson(id, { revision: 0, scheduled_at: '2026-06-04T21:00:00.000Z' }), {
      revision: 1,
      status: 'approved-awaiting-payment',
    });
    const row = await rs.requestRow(id);
    assert.equal(new Date(row?.approvedScheduledAt ?? '').toISOString(), first.approved_scheduled_at);
    assert.equal((await rs.answersTold(id)).length, 1);
  });

  test('B8: her save landed unheard, a suggestion followed: her retried save is 409, and the suggestion and its notice survive', SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({ category: 'private-lesson' });
    const save = { revision: 0, preferred_dates: [rs.LESSON_TIMES[2]] };
    const saved = rs.answered(await rs.editRequest(id, save));
    const suggested = rs.answered(await rs.counterLesson(id, { revision: saved.revision }));
    await changed(id, () => rs.editRequest(id, save), {
      revision: suggested.revision,
      status: 'approved-awaiting-payment',
    });
    const read = rs.answered(await rs.editRequest(id, {}));
    assert.equal(read.countered_at, suggested.countered_at);
    assert.deepEqual((await rs.answersTold(id)).map((r) => r.status), ['pending']);
  });
});
