import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, test } from 'node:test';
import { asc, eq, like, sql } from 'drizzle-orm';
import type { PendingRequestWire } from '../../src/contracts/wire.js';
import { db } from '../../src/db/client.js';
import { bookings, owners, pendingRequests, scheduledNotifications } from '../../src/db/schema/schema.js';
import { FIXTURE_IDS, setRequestServicesOffered } from './_fixture.js';
import {
  FIXTURE_OWNER_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  registerFixtureHooks,
  registerRequestServicesOn,
} from './_harness.js';
import { waitForBlockedBackends } from './_poolFixture.js';
import * as rs from './_requestServices.js';
import {
  BEYOND_HORIZON,
  DOG_A,
  FAMILY_A,
  TRAINER_A,
  TRAINER_B,
  clearGatedFamilies,
  dogName,
  gatedFamily,
  moneyTableCounts,
  postBoardTrain,
  removeDogUnderItsLock,
  restoreDog,
  staffName,
  staffServiceApp,
} from './_staffServiceBook.js';

/**
 * Item 85 part 2 (wire 9.3.0-pre.9; designs/o-staff-book-2.md §2.4, §4 E1–E8):
 * `POST /staff/owners/:id/board-and-train`, a Board & Train the school sets up for a family.
 * It books nothing: it writes a request shaped as the school's suggestion, which her app
 * answers, and tells her at once. The design's Mon 14 Dec 8:00 AM → Sun 27 Dec 3:00 PM is
 * Mon 1 Jun 08:00 → Sun 14 Jun 15:00 here (`BT_STARTS[0]`, `BT_PICKUP`), clear of every
 * fixture stay.
 */

registerFixtureHooks();
registerRequestServicesOn();

afterEach(async () => {
  await clearGatedFamilies();
  await rs.clearRequestServiceRows();
});

const DROPOFF = rs.BT_STARTS[0];
const PICKUP = rs.BT_PICKUP;
const NOTE = 'Bring her crate pad.';

const app = (principal?: Parameters<typeof staffServiceApp>[0]) => staffServiceApp(principal).app;

function entryBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { dog_id: DOG_A, dropoff_at: DROPOFF, pickup_at: PICKUP, trainer_staff_id: TRAINER_A, notes: NOTE, ...over };
}

function entered(res: { statusCode: number; body: string }): PendingRequestWire {
  assert.equal(res.statusCode, 201, res.body);
  return JSON.parse(res.body) as PendingRequestWire;
}

function refused(res: { statusCode: number; body: string }, status: number, code: string): void {
  assert.equal(res.statusCode, status, res.body);
  assert.equal(rs.errorCode(res), code, res.body);
}

/** Every open request of the fixture family this suite made. */
async function openRequests(): Promise<string[]> {
  const rows = await db
    .select({ id: pendingRequests.id, status: pendingRequests.status })
    .from(pendingRequests)
    .where(eq(pendingRequests.ownerId, FAMILY_A));
  return rows
    .filter((r) => r.id !== FIXTURE_IDS.pendingRequest1Id && r.id !== FIXTURE_IDS.pendingRequest2Id)
    .filter((r) => ['submitted', 'approved', 'approved-awaiting-payment'].includes(r.status))
    .map((r) => r.id);
}

/** The queued answers on one request, by key. */
async function queued(requestId: string) {
  return db
    .select({
      key: scheduledNotifications.dedupeKey,
      status: scheduledNotifications.status,
      type: scheduledNotifications.type,
      title: scheduledNotifications.title,
      body: scheduledNotifications.body,
      trigger: scheduledNotifications.trigger,
      deepLinkKind: scheduledNotifications.deepLinkKind,
      deepLinkId: scheduledNotifications.deepLinkId,
    })
    .from(scheduledNotifications)
    .where(like(scheduledNotifications.dedupeKey, `staff-approve:${requestId}:%`))
    .orderBy(asc(scheduledNotifications.dedupeKey));
}

test('E1: Dog A with Trainer A, Mon 1 Jun → Sun 14 Jun: a request waiting for her yes, at $2,000, her notice queued; nothing booked', SKIP_WHEN_NO_DB, async () => {
  const before = await moneyTableCounts();
  const wire = entered(await rs.movesNothing(() => postBoardTrain(app(), FAMILY_A, entryBody())));
  assert.equal(wire.category, 'board-and-train');
  assert.equal(wire.dog_id, DOG_A);
  assert.equal(wire.status, 'approved-awaiting-payment');
  assert.ok(wire.countered_at !== undefined, 'countered_at set');
  assert.deepEqual(wire.preferred_dates, []);
  assert.equal(wire.length_weeks, 2);
  assert.deepEqual(wire.approved_trainer, { staff_id: TRAINER_A, name: await staffName(TRAINER_A) });
  assert.equal(wire.approved_dropoff_at, DROPOFF);
  assert.equal(wire.approved_pickup_at, PICKUP);
  assert.equal(wire.approved_price_cents, 200000);
  assert.equal(wire.staff_note, NOTE);
  assert.equal(wire.approved_by_staff_id, FIXTURE_IDS.staffAmberId);
  assert.equal(wire.notes, undefined, 'nothing of hers is invented');

  const row = await rs.requestRow(wire.id);
  assert.deepEqual(
    [row?.staffPreference, row?.notesPerDog, row?.notesJoint, row?.descriptorKeys, row?.lessonSetting, row?.source],
    [null, null, null, [], null, 'app'],
  );
  assert.deepEqual(await rs.testBookings(), [], 'no booking');
  assert.deepEqual(await moneyTableCounts(), before);

  const [notice, ...more] = await queued(wire.id);
  assert.deepEqual(more, []);
  assert.equal(notice?.key, `staff-approve:${wire.id}:1`);
  assert.equal(notice?.status, 'pending');
  assert.equal(notice?.trigger, 'staff-approve');
  assert.equal(notice?.type, 'request-approved');
  assert.equal(notice?.title, 'Board & Train to confirm');
  assert.equal(
    notice?.body,
    `The school set up ${await dogName(DOG_A)}'s Board & Train with ${await staffName(TRAINER_A)}, Mon Jun 1 – Sun Jun 14: $2,000, paid after. Tap to answer.`,
  );
  assert.deepEqual([notice?.deepLinkKind, notice?.deepLinkId], ['request', wire.id]);
});

describe('E2: her answers, as the family', () => {
  test('(a) her yes books it at her home campus, at $2,000, with the note; $0 moves', SKIP_WHEN_NO_DB, async () => {
    const wire = entered(await postBoardTrain(app(), FAMILY_A, entryBody()));
    const before = await moneyTableCounts();
    const yes = await rs.movesNothing(() => rs.confirm(wire.id, { payload: { countered_at: wire.countered_at } }));
    assert.equal(yes.statusCode, 200, yes.body);
    const [booking] = await rs.testBookings();
    assert.deepEqual(
      [booking?.category, booking?.location, booking?.quotedPriceCents, booking?.notes, booking?.trainerStaffId],
      ['board-and-train', 'fayetteville', 200000, NOTE, TRAINER_A],
    );
    assert.deepEqual(await moneyTableCounts(), before);
    assert.equal((await rs.requestRow(wire.id))?.status, 'converted');
  });

  test('(b) her edit with three dates of her own: submitted, the suggestion gone, its notice cancelled', SKIP_WHEN_NO_DB, async () => {
    const wire = entered(await postBoardTrain(app(), FAMILY_A, entryBody()));
    const dates = ['2026-06-01T13:00:00.000Z', '2026-06-08T13:00:00.000Z', '2026-06-22T13:00:00.000Z'];
    const edited = rs.answered(await rs.editRequest(wire.id, { preferred_dates: dates }));
    assert.equal(edited.status, 'submitted');
    assert.equal(edited.countered_at, undefined);
    assert.deepEqual(edited.preferred_dates, dates);
    assert.deepEqual((await queued(wire.id)).map((q) => q.status), ['cancelled']);
  });

  test('(c) her withdraw closes it, by the family', SKIP_WHEN_NO_DB, async () => {
    const wire = entered(await postBoardTrain(app(), FAMILY_A, entryBody()));
    const res = await rs.withdraw(wire.id);
    assert.equal(res.statusCode, 200, res.body);
    const row = await rs.requestRow(wire.id);
    assert.equal(row?.status, 'cancelled');
    assert.equal(row?.closedBy, 'family');
  });

  test('(d) an edit naming no dates on a request with none of hers: 422, and nothing moves; {} answers as it was', SKIP_WHEN_NO_DB, async () => {
    const wire = entered(await postBoardTrain(app(), FAMILY_A, entryBody()));
    const before = await rs.requestRow(wire.id);
    const res = await rs.editRequest(wire.id, { notes: { per_dog: 'She pulls on the lead.' } });
    refused(res, 422, 'invalid_payload');
    assert.equal(
      rs.errorMessage(res),
      'preferred_dates is required: the school set up this request, so it has none of yours yet',
    );
    const after = await rs.requestRow(wire.id);
    assert.deepEqual(after, before, 'the row, its countered_at and its terms unchanged');
    assert.deepEqual((await queued(wire.id)).map((q) => q.status), ['pending']);

    const same = rs.answered(await rs.editRequest(wire.id, {}));
    assert.equal(same.status, 'approved-awaiting-payment');
    assert.equal(same.countered_at, wire.countered_at);
    assert.deepEqual(same.preferred_dates, []);
    assert.deepEqual((await queued(wire.id)).map((q) => q.status), ['pending']);
  });

  test('(d) a request of hers, with her dates: the same notes-only edit is 200, as today', SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({ category: 'board-and-train' });
    const edited = rs.answered(await rs.editRequest(id, { notes: { per_dog: 'She pulls on the lead.' } }));
    assert.equal(edited.status, 'submitted');
    assert.equal(edited.notes?.per_dog, 'She pulls on the lead.');
  });
});

describe('E3: every refusal, in the contract’s order, writes nothing', () => {
  test('each refusal in turn, under one key that then enters it', SKIP_WHEN_NO_DB, async () => {
    const key = `sb2-e3-${randomUUID()}`;
    const portal = app();
    const nothingWritten = async (label: string) => {
      assert.deepEqual(await openRequests(), [], `${label}: no request`);
    };
    refused(await postBoardTrain(app(FIXTURE_OWNER_PRINCIPAL), FAMILY_A, entryBody(), key), 403, 'forbidden');
    refused(await postBoardTrain(portal, 'not-a-uuid', entryBody(), key), 400, 'bad_request');
    refused(await postBoardTrain(portal, FAMILY_A, entryBody(), null), 400, 'bad_request');
    refused(await postBoardTrain(portal, FAMILY_A, entryBody({ price_cents: 1 }), key), 400, 'bad_request');
    refused(
      await postBoardTrain(portal, FAMILY_A, entryBody({ additional_dog_ids: [FIXTURE_IDS.dog2Id] }), key),
      400,
      'bad_request',
    );

    const closed = await gatedFamily('Family closed');
    await db.update(owners).set({ expiredAt: sql`now()` }).where(eq(owners.id, closed.ownerId));
    refused(await postBoardTrain(portal, closed.ownerId, entryBody({ dog_id: closed.dogId }), key), 404, 'not_found');
    const familyB = await gatedFamily();
    refused(await postBoardTrain(portal, FAMILY_A, entryBody({ dog_id: familyB.dogId }), key), 404, 'not_found');
    refused(await postBoardTrain(portal, FAMILY_A, entryBody({ dropoff_at: rs.PAST_TIME }), key), 422, 'invalid_payload');
    refused(
      await postBoardTrain(
        portal,
        FAMILY_A,
        entryBody({ dropoff_at: BEYOND_HORIZON, pickup_at: '2026-09-19T20:00:00.000Z' }),
        key,
      ),
      422,
      'beyond_booking_horizon',
    );
    // Mon 1 Jun 20:00 Chicago: a later UTC date, the same Chicago day.
    const sameDay = await postBoardTrain(portal, FAMILY_A, entryBody({ pickup_at: '2026-06-02T01:00:00.000Z' }), key);
    refused(sameDay, 422, 'invalid_payload');
    assert.equal(rs.errorMessage(sameDay), 'The hand-back must be on a later day than the drop-off.');
    const noBt = await postBoardTrain(portal, FAMILY_A, entryBody({ trainer_staff_id: TRAINER_B }), key);
    refused(noBt, 422, 'invalid_payload');
    assert.equal(rs.errorMessage(noBt), 'trainer_staff_id must be a live staffer who takes Board & Train');
    await nothingWritten('before the dog');

    await rs.plantRequest({ category: 'board-and-train' });
    const open = await postBoardTrain(portal, FAMILY_A, entryBody(), key);
    refused(open, 422, 'already_requested');
    const details = (JSON.parse(open.body) as { error: { details: { dog_ids: string[] } } }).error.details;
    assert.deepEqual(details.dog_ids, [DOG_A]);
    await rs.clearRequestServiceRows();

    // The fixture's boarding stay for Dog A, Mon 15 – Sat 20 Jun.
    const overStay = await postBoardTrain(
      portal,
      FAMILY_A,
      entryBody({ dropoff_at: '2026-06-15T13:00:00.000Z', pickup_at: '2026-06-28T20:00:00.000Z' }),
      key,
    );
    refused(overStay, 422, 'invalid_payload');
    assert.equal(
      rs.errorMessage(overStay),
      `${await dogName(DOG_A)} already has a stay booked Mon 15 Jun – Sat 20 Jun. Suggest other dates.`,
    );
    await nothingWritten('after every refusal');

    entered(await postBoardTrain(portal, FAMILY_A, entryBody(), key));
  });

  test('a dog removed while the entry waits on its lock: 404, nothing written', SKIP_WHEN_NO_DB, async () => {
    const removal = await removeDogUnderItsLock(DOG_A);
    let answer: Promise<{ statusCode: number; body: string }> | undefined;
    try {
      answer = postBoardTrain(app(), FAMILY_A, entryBody());
      await waitForBlockedBackends(1);
      await removal.commit();
      refused(await answer, 404, 'not_found');
      assert.deepEqual(await openRequests(), []);
    } finally {
      await removal.commit();
      if (answer !== undefined) await answer.catch(() => undefined);
      await restoreDog(DOG_A);
    }
  });
});

describe('E4: idempotency', () => {
  test('the same key replays; a new key with the same body meets the first: already_requested', SKIP_WHEN_NO_DB, async () => {
    const key = `sb2-e4-${randomUUID()}`;
    const portal = app();
    const first = await postBoardTrain(portal, FAMILY_A, entryBody(), key);
    entered(first);
    const replay = await postBoardTrain(portal, FAMILY_A, entryBody(), key);
    assert.equal(replay.statusCode, 201, replay.body);
    assert.deepEqual(JSON.parse(replay.body), JSON.parse(first.body));
    refused(await postBoardTrain(portal, FAMILY_A, entryBody()), 422, 'already_requested');
    assert.equal((await openRequests()).length, 1);
  });

  test('two entries for Dog A in flight at once, on real connections: one 201, one already_requested', SKIP_WHEN_NO_DB, async () => {
    const held = await rs.holdDogLock(DOG_A);
    const fired: Promise<{ statusCode: number; body: string }>[] = [];
    try {
      fired.push(postBoardTrain(app(), FAMILY_A, entryBody()));
      await waitForBlockedBackends(1);
      fired.push(postBoardTrain(app(), FAMILY_A, entryBody()));
      await waitForBlockedBackends(2);
      await held.release();
      const answers = await Promise.all(fired);
      assert.deepEqual(answers.map((a) => a.statusCode).sort(), [201, 422]);
      const loser = answers.find((a) => a.statusCode === 422);
      assert.equal(rs.errorCode(loser as { body: string }), 'already_requested');
    } finally {
      await held.release();
      await Promise.allSettled(fired);
    }
    assert.equal((await openRequests()).length, 1);
  });
});

test('E5: the gates run at her yes, not at the entry: no card, the entry 201 and her yes 422 payment_required', SKIP_WHEN_NO_DB, async () => {
  await rs.withoutCard(async () => {
    const wire = entered(await postBoardTrain(app(), FAMILY_A, entryBody()));
    const yes = await rs.confirm(wire.id, { payload: { countered_at: wire.countered_at } });
    refused(yes, 422, 'payment_required');
    assert.equal((await rs.requestRow(wire.id))?.status, 'approved-awaiting-payment');
  });
});

describe('E7: staff’s built answers on an entered row', () => {
  test('take back: cancelled by the school, told "Those dates aren’t open anymore"; the first notice cancelled', SKIP_WHEN_NO_DB, async () => {
    const wire = entered(await postBoardTrain(app(), FAMILY_A, entryBody()));
    const res = await rs.deny(wire.id, app());
    assert.equal(res.statusCode, 200, res.body);
    const row = await rs.requestRow(wire.id);
    assert.equal(row?.status, 'cancelled');
    assert.equal(row?.closedBy, 'school');
    const told = await queued(wire.id);
    assert.deepEqual(
      told.map((q) => [q.key, q.status]),
      [
        [`staff-approve:${wire.id}:1`, 'cancelled'],
        [`staff-approve:${wire.id}:2`, 'pending'],
      ],
    );
    assert.equal(told[1]?.title, "Those dates aren't open anymore");
  });

  test('a counter with other dates: still waiting, a later countered_at, the new window, "New dates suggested"; her yes books it', SKIP_WHEN_NO_DB, async () => {
    const wire = entered(await postBoardTrain(app(), FAMILY_A, entryBody()));
    const moved = rs.answered(await rs.counterBoardTrain(wire.id, {}, { app: app() }));
    assert.equal(moved.status, 'approved-awaiting-payment');
    assert.ok(Date.parse(moved.countered_at as string) > Date.parse(wire.countered_at as string));
    assert.equal(moved.approved_dropoff_at, rs.SUGGESTED_START);
    assert.equal(moved.approved_pickup_at, rs.SUGGESTED_PICKUP);
    const told = await queued(wire.id);
    assert.deepEqual(
      told.map((q) => [q.key, q.status]),
      [
        [`staff-approve:${wire.id}:1`, 'cancelled'],
        [`staff-approve:${wire.id}:2`, 'pending'],
      ],
    );
    assert.equal(told[1]?.title, 'New dates suggested');
    const yes = await rs.confirm(wire.id, { payload: { countered_at: moved.countered_at } });
    assert.equal(yes.statusCode, 200, yes.body);
    const [booking] = await db.select().from(bookings).where(eq(bookings.ownerId, FAMILY_A)).then((rows) =>
      rows.filter((b) => b.category === 'board-and-train' && b.status === 'upcoming'),
    );
    assert.equal(
      new Date((booking?.dropoffAt as string).replace(' ', 'T').replace(/\+00$/, 'Z')).toISOString(),
      rs.SUGGESTED_START,
    );
  });
});

test('E8: the offerings switch off for Board & Train does not stop a staff entry (D8)', SKIP_WHEN_NO_DB, async () => {
  await setRequestServicesOffered(false, { services: ['board-and-train'] });
  try {
    entered(await postBoardTrain(app(), FAMILY_A, entryBody()));
  } finally {
    await setRequestServicesOffered(true);
  }
});
