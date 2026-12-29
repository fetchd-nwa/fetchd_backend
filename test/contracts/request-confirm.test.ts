import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, describe, test } from 'node:test';
import { and, eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Principal } from '../../src/auth/principal.js';
import type {
  BookingWire,
  PendingRequestWire,
  PostRequestsConfirmResponse,
} from '../../src/contracts/wire.js';
import { db } from '../../src/db/client.js';
import {
  agreementDocuments,
  bookingDogs,
  bookings,
  dogVaccines,
  idempotencyKeys,
  owners,
  pendingRequests,
  scheduledNotifications,
} from '../../src/db/schema/schema.js';
import { buildApp } from '../../src/server.js';
import { FIXTURE_IDS, FIXTURE_TODAY, setRequestServicesOffered } from './_fixture.js';
import {
  FIXTURE_STAFF_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  registerFixtureHooks,
} from './_harness.js';
import { waitForBlockedBackends } from './_poolFixture.js';
import {
  BT_PICKUP,
  BT_STARTS,
  B_AND_T_PRICE_CENTS,
  LESSON_TIMES,
  SUGGESTED_PICKUP,
  SUGGESTED_START,
  SUGGESTED_TIME,
  WILSON_PARK,
  answered,
  approveBoardTrain,
  approveLesson,
  clearRequestServiceRows,
  confirm,
  counterBoardTrain,
  counterLesson,
  deny,
  editRequest,
  errorCode,
  errorMessage,
  holdRequestLock,
  moneyRows,
  movesNothing,
  ownerApp,
  plantBooking,
  plantRequest,
  requestRow,
  staffApp,
  testBookings,
  trapDefaultStripe,
  withStaff,
  withdraw,
  withoutCard,
} from './_requestServices.js';

/**
 * Plan unit P49, contract item A2 (wire 9.0.0; design request-services-v1 §2.2, §3.2):
 * `POST /requests/:id/confirm`, the family's **Yes, book it** to a Board & Train staff
 * approved. Her yes books it, and it moves $0: no Stripe call, no order, no invoice, no
 * charge (Shanthi #6.4: "Board and train is not paid for until the service is over"). It
 * replaces `POST /requests/:id/confirm-payment` (A1, BUG-6), which now answers 404.
 *
 * Refusals, in the contract's order: 404, then 409 on state, then 409 once the approved
 * drop-off has passed, then 409 when the approved trainer is no longer live or eligible
 * (DECISIONS 466), then the 422 gates.
 */

registerFixtureHooks();
afterEach(clearRequestServiceRows);

/** A Board & Train for Waffles that Shanthi approved with Rachel, waiting on the yes. */
async function approvedBoardTrain(): Promise<string> {
  const id = await plantRequest({ category: 'board-and-train' });
  const res = await approveBoardTrain(id);
  assert.equal(res.statusCode, 200, res.body);
  assert.equal((res.json() as PendingRequestWire).status, 'approved-awaiting-payment');
  return id;
}

function yes(res: { statusCode: number; body: string }): PostRequestsConfirmResponse {
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body) as PostRequestsConfirmResponse;
}

function refused(res: { statusCode: number; body: string }, status: number, code: string): void {
  assert.equal(res.statusCode, status, res.body);
  assert.equal(errorCode(res), code, res.body);
}

test(
  'a yes moves $0 and makes 0 Stripe calls, and books the stay at the approved dates, trainer and quote',
  SKIP_WHEN_NO_DB,
  async () => {
    const id = await approvedBoardTrain();
    const before = await moneyRows();
    const trap = trapDefaultStripe();
    let body: PostRequestsConfirmResponse;
    try {
      body = yes(await confirm(id));
    } finally {
      trap.restore();
    }
    assert.deepEqual(trap.calls, [], 'the yes reached Stripe');
    assert.deepEqual(await moneyRows(), before, 'the yes wrote a charge, an invoice or a ledger row');

    const booking: BookingWire = body.booking;
    assert.equal(booking.category, 'board-and-train');
    assert.equal(booking.status, 'upcoming');
    assert.equal(booking.date, BT_STARTS[0]);
    assert.equal(booking.dropoff_at, BT_STARTS[0]);
    assert.equal(booking.pickup_at, BT_PICKUP);
    assert.equal(booking.trainer, 'Rachel');
    assert.equal(booking.quoted_price_cents, B_AND_T_PRICE_CENTS);
    assert.equal(booking.location, 'fayetteville', "her home campus (owners.location)");
    assert.equal(booking.can_cancel, true, 'cancellable until the drop-off');

    const [row] = await db.select().from(bookings).where(eq(bookings.id, booking.id));
    assert.equal(row?.trainerStaffId, FIXTURE_IDS.staffRachelId);
    assert.equal(row?.quotedPriceCents, B_AND_T_PRICE_CENTS);
    assert.equal(row?.orderId, null, 'no order');
  },
);

test(
  'the converted request keeps the approver and the four approved fields; the stay has its reminder',
  SKIP_WHEN_NO_DB,
  async () => {
    const id = await approvedBoardTrain();
    const body = yes(await confirm(id));
    const request = body.request;
    assert.equal(request.status, 'converted');
    assert.equal(request.converted_booking_id, body.booking.id);
    assert.equal(request.approved_by_staff_id, FIXTURE_IDS.staffShanthiId, 'the approver, never ""');
    assert.deepEqual(request.approved_trainer, {
      staff_id: FIXTURE_IDS.staffRachelId,
      name: 'Rachel',
    });
    assert.equal(request.approved_dropoff_at, BT_STARTS[0]);
    assert.equal(request.approved_pickup_at, BT_PICKUP);
    assert.equal(request.approved_price_cents, B_AND_T_PRICE_CENTS);

    const reminders = await db
      .select({ type: scheduledNotifications.type })
      .from(scheduledNotifications)
      .where(eq(scheduledNotifications.bookingId, body.booking.id));
    assert.ok(
      reminders.some((r) => r.type === 'booking-reminder'),
      `the stay's reminder is queued: ${JSON.stringify(reminders)}`,
    );
  },
);

test('no card on file → 422 payment_required, and the request stays waiting', SKIP_WHEN_NO_DB, async () => {
  const id = await approvedBoardTrain();
  await withoutCard(async () => {
    const res = await confirm(id);
    refused(res, 422, 'payment_required');
    // The pre-check's details (Fable b1 L4(d)).
    assert.deepEqual((JSON.parse(res.body) as { error: { details?: unknown } }).error.details, {
      kind: 'payment_required',
    });
  });
  assert.equal((await requestRow(id))?.status, 'approved-awaiting-payment');
  assert.equal((await testBookings()).length, 0);
});

// Fable b1 L4(d): the yes's other two gates. Each asserts the pre-check's structured
// `missing[]`, which the trigger floor under it cannot produce (it answers `missing: []`).
test(
  "a required vaccine lapsed → 422 vaccine_missing naming Waffles' rabies, and the request stays waiting with 0 bookings",
  SKIP_WHEN_NO_DB,
  async () => {
    const id = await approvedBoardTrain();
    await db
      .update(dogVaccines)
      .set({ expiredAt: sql`now()` })
      .where(eq(dogVaccines.id, FIXTURE_IDS.vaccine1Id));
    try {
      const res = await confirm(id);
      refused(res, 422, 'vaccine_missing');
      const details = (
        JSON.parse(res.body) as {
          error: { details: { kind: string; missing: { dog_id: string; requirement_key: string }[] } };
        }
      ).error.details;
      assert.equal(details.kind, 'vaccine_missing');
      assert.ok(
        details.missing.some(
          (m) => m.dog_id === FIXTURE_IDS.dog1Id && m.requirement_key === FIXTURE_IDS.requiredVaccineRabiesKey,
        ),
        res.body,
      );
    } finally {
      await db
        .update(dogVaccines)
        .set({ expiredAt: null })
        .where(eq(dogVaccines.id, FIXTURE_IDS.vaccine1Id));
    }
    assert.equal((await requestRow(id))?.status, 'approved-awaiting-payment');
    assert.equal((await testBookings()).length, 0);
  },
);

test(
  'a required agreement unsigned → 422 agreement_unsigned naming it, and the request stays waiting with 0 bookings',
  SKIP_WHEN_NO_DB,
  async () => {
    const id = await approvedBoardTrain();
    const docKey = `p49-bt-extra-${randomUUID().slice(0, 8)}`;
    await db.insert(agreementDocuments).values({
      key: docKey,
      label: 'Board & Train Extra Waiver (test)',
      currentVersion: 1,
      required: true,
      appliesTo: ['board-and-train'],
    });
    try {
      const res = await confirm(id);
      refused(res, 422, 'agreement_unsigned');
      const details = (
        JSON.parse(res.body) as { error: { details: { kind: string; missing: { document_key: string }[] } } }
      ).error.details;
      assert.equal(details.kind, 'agreement_unsigned');
      assert.ok(
        details.missing.some((m) => m.document_key === docKey),
        res.body,
      );
    } finally {
      await db.delete(agreementDocuments).where(eq(agreementDocuments.key, docKey));
    }
    assert.equal((await requestRow(id))?.status, 'approved-awaiting-payment');
    assert.equal((await testBookings()).length, 0);
  },
);

test(
  'a yes at the approved drop-off or after it → 409, and the request stays waiting',
  SKIP_WHEN_NO_DB,
  async () => {
    const id = await approvedBoardTrain();
    const atDropoff = ownerApp(() => new Date(BT_STARTS[0]));
    refused(await confirm(id, { app: atDropoff }), 409, 'conflict');
    const after = ownerApp(() => new Date('2026-06-09T00:00:00.000Z'));
    refused(await confirm(id, { app: after }), 409, 'conflict');
    assert.equal((await requestRow(id))?.status, 'approved-awaiting-payment');
    assert.equal((await testBookings()).length, 0);
  },
);

test(
  'the refusal order: a passed drop-off answers 409 before the card gate would 422',
  SKIP_WHEN_NO_DB,
  async () => {
    const id = await approvedBoardTrain();
    await withoutCard(async () => {
      refused(
        await confirm(id, { app: ownerApp(() => new Date('2026-06-09T00:00:00.000Z')) }),
        409,
        'conflict',
      );
    });
  },
);

test('a yes on a request still submitted → 409', SKIP_WHEN_NO_DB, async () => {
  const id = await plantRequest({ category: 'board-and-train' });
  refused(await confirm(id), 409, 'conflict');
  assert.equal((await testBookings()).length, 0);
});

test('a yes on another family\'s request → 404, and nothing is written', SKIP_WHEN_NO_DB, async () => {
  const id = await approvedBoardTrain();
  const otherOwnerId = randomUUID();
  await db.insert(owners).values({
    id: otherOwnerId,
    supabaseUid: randomUUID(),
    name: 'Someone Else',
    email: `someone-else-${otherOwnerId}@example.test`,
    phone: '555-0100',
    location: 'bentonville',
  });
  try {
    const other: Principal = { kind: 'owner', ownerId: otherOwnerId, supabaseUid: randomUUID() };
    refused(await confirm(id, { app: ownerApp(undefined, other) }), 404, 'not_found');
  } finally {
    await db.delete(idempotencyKeys).where(eq(idempotencyKeys.ownerId, otherOwnerId));
    await db.delete(owners).where(eq(owners.id, otherOwnerId));
  }
  assert.equal((await requestRow(id))?.status, 'approved-awaiting-payment');
  assert.equal((await testBookings()).length, 0);
});

test("another family's Withdraw and edit → 404, and the request is unchanged", SKIP_WHEN_NO_DB, async () => {
  const id = await plantRequest({ category: 'board-and-train' });
  const otherOwnerId = randomUUID();
  await db.insert(owners).values({
    id: otherOwnerId,
    supabaseUid: randomUUID(),
    name: 'Someone Else',
    email: `someone-else-${otherOwnerId}@example.test`,
    phone: '555-0100',
    location: 'bentonville',
  });
  try {
    const other: Principal = { kind: 'owner', ownerId: otherOwnerId, supabaseUid: randomUUID() };
    const theirs = ownerApp(undefined, other);
    const gone = await withdraw(id, theirs);
    assert.equal(gone.statusCode, 404, gone.body);
    assert.equal(errorCode(gone), 'not_found');
    const edit = await theirs.inject({
      method: 'PATCH',
      url: `/requests/${id}`,
      headers: { 'idempotency-key': `p49-${randomUUID()}` },
      payload: { preferred_dates: [BT_STARTS[1]] },
    });
    assert.equal(edit.statusCode, 404, edit.body);
    assert.equal(errorCode(edit), 'not_found');
  } finally {
    await db.delete(idempotencyKeys).where(eq(idempotencyKeys.ownerId, otherOwnerId));
    await db.delete(owners).where(eq(owners.id, otherOwnerId));
  }
  assert.equal((await requestRow(id))?.status, 'submitted');
});

// Fable b1 L4(a): the builder's gap 4, pinned.
test('the yes keeps approved_at as staff stamped it', SKIP_WHEN_NO_DB, async () => {
  const id = await plantRequest({ category: 'board-and-train' });
  const waiting = (await approveBoardTrain(id)).json() as PendingRequestWire;
  await new Promise((r) => setTimeout(r, 25));
  const body = yes(await confirm(id));
  assert.equal(body.request.approved_at, waiting.approved_at);
});

// Fable b1 N2: an old-flow row (approved before 9.0.0, no approved fields) is answered in words
// that name the road that works: the approve answers 409 on it, Take back does not.
test(
  'an old-flow waiting row with no approved fields → 409: the school takes it back, and she sends it again',
  SKIP_WHEN_NO_DB,
  async () => {
    const id = await plantRequest({ category: 'board-and-train' });
    await db
      .update(pendingRequests)
      .set({ status: 'approved-awaiting-payment' })
      .where(eq(pendingRequests.id, id));
    const res = await confirm(id);
    refused(res, 409, 'conflict');
    assert.equal(
      errorMessage(res),
      `pending request ${id} was approved without dates, a trainer and a price; the school takes it back, and you send it again`,
    );
    assert.equal((await testBookings()).length, 0);
  },
);

test('an unknown request id → 404', SKIP_WHEN_NO_DB, async () => {
  refused(await confirm(randomUUID()), 404, 'not_found');
});

test('a staff principal → 403', SKIP_WHEN_NO_DB, async () => {
  const id = await approvedBoardTrain();
  refused(await confirm(id, { app: ownerApp(undefined, FIXTURE_STAFF_PRINCIPAL) }), 403, 'forbidden');
});

test('a body carrying any key → 400 bad_request (the body is .strict() and empty)', SKIP_WHEN_NO_DB, async () => {
  const id = await approvedBoardTrain();
  refused(await confirm(id, { payload: { pickup_at: BT_PICKUP } }), 400, 'bad_request');
  assert.equal((await requestRow(id))?.status, 'approved-awaiting-payment');
});

test('the same key replayed → the same body; a second yes under a new key → 409', SKIP_WHEN_NO_DB, async () => {
  const id = await approvedBoardTrain();
  const key = `p49-yes-${randomUUID()}`;
  const first = await confirm(id, { key });
  const replay = await confirm(id, { key });
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(replay.json(), first.json());
  refused(await confirm(id), 409, 'conflict');
  assert.equal((await testBookings()).length, 1, 'one stay');
});

for (const [label, set] of [
  ['expired', { expiredAt: '2026-05-18T12:00:00.000Z' }],
  ['no longer Board & Train eligible', { boardTrainEligible: false }],
] as const) {
  test(
    `the approved trainer ${label} before the yes → 409, 0 bookings, and the request stays waiting (DECISIONS 466)`,
    SKIP_WHEN_NO_DB,
    async () => {
      const id = await approvedBoardTrain();
      await withStaff(FIXTURE_IDS.staffRachelId, set, async () => {
        refused(await confirm(id), 409, 'conflict');
        // The trainer 409 comes before the card gate.
        await withoutCard(async () => {
          refused(await confirm(id), 409, 'conflict');
        });
        // The screen the 409 is read from still names her (Opus b1 F6, X19).
        const list = await ownerApp().inject({ method: 'GET', url: '/requests' });
        assert.equal(list.statusCode, 200, list.body);
        const mine = (list.json() as PendingRequestWire[]).find((r) => r.id === id);
        assert.deepEqual(mine?.approved_trainer, {
          staff_id: FIXTURE_IDS.staffRachelId,
          name: 'Rachel',
        });
      });
      assert.equal((await requestRow(id))?.status, 'approved-awaiting-payment');
      assert.equal((await testBookings()).length, 0);
    },
  );
}

test(
  'Board & Train switched off after the approval: her yes still books (DECISIONS 463(3))',
  SKIP_WHEN_NO_DB,
  async () => {
    const id = await approvedBoardTrain();
    await setRequestServicesOffered(false, { services: ['board-and-train'] });
    const body = yes(await confirm(id));
    assert.equal(body.booking.category, 'board-and-train');
    assert.equal(body.request.status, 'converted');
  },
);

describe('a yes racing her Withdraw, on two real connections', () => {
  for (const order of ['yes first', 'withdraw first'] as const) {
    test(
      `${order}: exactly one wins; either the stay is booked and converted, or the request is cancelled with 0 bookings`,
      SKIP_WHEN_NO_DB,
      async () => {
        const id = await approvedBoardTrain();
        const held = await holdRequestLock(id);
        const fired: Promise<{ statusCode: number; body: string }>[] = [];
        try {
          const first = order === 'yes first' ? () => confirm(id) : () => withdraw(id);
          const second = order === 'yes first' ? () => withdraw(id) : () => confirm(id);
          fired.push(first());
          await waitForBlockedBackends(1);
          fired.push(second());
          await waitForBlockedBackends(2);
          await held.release();
          const answers = await Promise.all(fired);
          const codes = answers.map((a) => a.statusCode).sort();
          assert.deepEqual(codes, [200, 409], answers.map((a) => a.body).join('\n'));
        } finally {
          await held.release();
          await Promise.allSettled(fired);
        }
        const row = await requestRow(id);
        const stays = await testBookings();
        if (order === 'yes first') {
          assert.equal(row?.status, 'converted');
          assert.equal(stays.length, 1);
        } else {
          assert.equal(row?.status, 'cancelled');
          assert.equal(stays.length, 0);
        }
      },
    );
  }
});

// Opus b1 F5: a Take back racing the yes, both orders (A13's "one winner").
describe('a yes racing a Take back, on two real connections', () => {
  for (const order of ['yes first', 'take back first'] as const) {
    test(
      `${order}: exactly one wins; either the stay is booked and converted, or the request is cancelled with 0 bookings`,
      SKIP_WHEN_NO_DB,
      async () => {
        const id = await approvedBoardTrain();
        const held = await holdRequestLock(id);
        const fired: Promise<{ statusCode: number; body: string }>[] = [];
        try {
          const first = order === 'yes first' ? () => confirm(id) : () => deny(id);
          const second = order === 'yes first' ? () => deny(id) : () => confirm(id);
          fired.push(first());
          await waitForBlockedBackends(1);
          fired.push(second());
          await waitForBlockedBackends(2);
          await held.release();
          const answers = await Promise.all(fired);
          const codes = answers.map((a) => a.statusCode).sort();
          assert.deepEqual(codes, [200, 409], answers.map((a) => a.body).join('\n'));
        } finally {
          await held.release();
          await Promise.allSettled(fired);
        }
        const row = await requestRow(id);
        const stays = await testBookings();
        if (order === 'yes first') {
          assert.equal(row?.status, 'converted');
          assert.equal(stays.length, 1);
        } else {
          assert.equal(row?.status, 'cancelled');
          assert.equal(stays.length, 0);
        }
      },
    );
  }
});

describe('the removed route, on the real server', () => {
  let app: FastifyInstance;
  before(async () => {
    app = buildApp();
    await app.ready();
  });
  after(async () => {
    await app.close();
  });

  test('POST /requests/:id/confirm-payment → 404 (A1); POST /requests/:id/confirm is registered (401 unauthenticated)', async () => {
    const gone = await app.inject({
      method: 'POST',
      url: `/requests/${FIXTURE_IDS.pendingRequest2Id}/confirm-payment`,
      payload: {},
    });
    assert.equal(gone.statusCode, 404, gone.body);
    const held = await app.inject({
      method: 'POST',
      url: `/requests/${FIXTURE_IDS.pendingRequest2Id}/confirm`,
      payload: {},
    });
    assert.equal(held.statusCode, 401, held.body);
  });
});

// Fable b1 L1 = Opus b1 F2 (A8, wire.ts BookingWire.trainer): a lesson's or a Board & Train's
// trainer is a fact of the booking, and stays on the family's card after she leaves.
test("an expired trainer stays on the family's lesson and Board & Train card (A8)", SKIP_WHEN_NO_DB, async () => {
  const lessonRequest = await plantRequest({ category: 'private-lesson' });
  assert.equal((await approveLesson(lessonRequest)).statusCode, 200);
  const lesson = (await testBookings()).find((b) => b.category === 'private-lesson');
  assert.ok(lesson !== undefined);
  const stay = yes(await confirm(await approvedBoardTrain())).booking;
  await withStaff(FIXTURE_IDS.staffRachelId, { expiredAt: '2026-05-18T12:00:00.000Z' }, async () => {
    for (const bookingId of [lesson.id, stay.id]) {
      const res = await ownerApp().inject({ method: 'GET', url: `/bookings/${bookingId}` });
      assert.equal(res.statusCode, 200, res.body);
      assert.equal((res.json() as BookingWire).trainer, 'Rachel', res.body);
    }
  });
});

test('a Board & Train booking the yes made is the one the request points at', SKIP_WHEN_NO_DB, async () => {
  const id = await approvedBoardTrain();
  const body = yes(await confirm(id));
  const rows = await db
    .select({ id: bookings.id })
    .from(bookings)
    .where(and(eq(bookings.ownerId, FIXTURE_IDS.ownerId), eq(bookings.category, 'board-and-train')));
  assert.ok(rows.some((r) => r.id === body.booking.id));
  assert.equal((await requestRow(id))?.convertedBookingId, body.booking.id);
});

// ── her yes to a suggestion (wire 9.3.0-pre.3; her #55, #98 and #103) ────────────────────────
//
// The yes names the suggestion she read (`countered_at`), so it can never book terms she did not
// see. It books a lesson now too, at the suggested time, trainer, length, campus and price.

/** Rachel's suggestion on a lesson request; `countered_at` is what her app sends back. */
async function suggestedLesson(
  plant: Partial<Parameters<typeof plantRequest>[0]> = {},
  terms: Record<string, unknown> = {},
): Promise<{ id: string; countered_at: string }> {
  const id = await plantRequest({ ...plant, category: 'private-lesson' });
  const { countered_at } = answered(await counterLesson(id, terms));
  assert.ok(countered_at !== undefined);
  return { id, countered_at };
}

describe('her yes to a suggested lesson', () => {
  test(
    "it books the suggestion's time, trainer, length, campus, quote and note; $0, and approved_at stands",
    SKIP_WHEN_NO_DB,
    async () => {
      const id = await plantRequest({
        category: 'private-lesson',
        dogIds: [FIXTURE_IDS.dog1Id, FIXTURE_IDS.dog2Id],
      });
      const waiting = answered(
        await counterLesson(id, { duration_minutes: 90, location: 'bentonville', notes: 'Bring treats.' }),
      );
      const body = yes(
        await movesNothing(() => confirm(id, { payload: { countered_at: waiting.countered_at } })),
      );
      assert.equal(body.request.status, 'converted');
      assert.equal(body.request.approved_at, waiting.approved_at);
      assert.equal(body.request.approved_by_staff_id, FIXTURE_IDS.staffShanthiId);
      assert.equal(body.request.converted_booking_id, body.booking.id);
      assert.equal(body.booking.category, 'private-lesson');
      assert.equal(body.booking.date, SUGGESTED_TIME);
      assert.equal(body.booking.trainer, 'Rachel');
      const [row] = await testBookings();
      assert.deepEqual(
        [row?.trainerStaffId, row?.durationMinutes, row?.location, row?.quotedPriceCents, row?.notes, row?.orderId],
        [FIXTURE_IDS.staffRachelId, 90, 'bentonville', 15000, 'Bring treats.', null],
      );
      const reminders = await db
        .select({ type: scheduledNotifications.type })
        .from(scheduledNotifications)
        .where(
          and(
            eq(scheduledNotifications.bookingId, body.booking.id),
            eq(scheduledNotifications.type, 'booking-reminder'),
          ),
        );
      assert.ok(reminders.length > 0, 'its reminder is queued');
      // The portal's Booked list shows the note (#55 B8).
      const booked = (
        await staffApp().inject({ method: 'GET', url: '/staff/service-bookings' })
      ).json() as { booking_id: string; notes?: string }[];
      assert.equal(booked.find((b) => b.booking_id === body.booking.id)?.notes, 'Bring treats.');
    },
  );

  const HOME = { line1: '12 Elm St', line2: 'Apt 3', city: 'Rogers', state: 'AR', zip: '72756' };
  for (const [label, terms, setting, place] of [
    ['no place suggested: hers', {}, 'home', HOME],
    ['a suggested place: a public spot', { lesson_address: WILSON_PARK }, 'public', WILSON_PARK],
  ] as const) {
    test(`the booking has its place: ${label} (F2, F3)`, SKIP_WHEN_NO_DB, async () => {
      const { id, countered_at } = await suggestedLesson(
        { lessonSetting: 'home', lessonAddress: HOME },
        terms,
      );
      const { booking } = yes(await confirm(id, { payload: { countered_at } }));
      assert.equal(booking.lesson_setting, setting);
      assert.deepEqual(booking.lesson_address, place);
    });
  }

  /** The yes was refused, nothing was booked, and the suggestion still waits. */
  async function stillWaiting(
    id: string,
    res: { statusCode: number; body: string },
    status: number,
    code: string,
    message?: string,
  ): Promise<void> {
    refused(res, status, code);
    if (message !== undefined) assert.equal(errorMessage(res), message);
    assert.equal((await requestRow(id))?.status, 'approved-awaiting-payment');
    assert.equal((await testBookings()).length, 0);
  }

  test('no card → 422; the time has passed → 409; the trainer has no lesson price now → 409', SKIP_WHEN_NO_DB, async () => {
    const { id, countered_at } = await suggestedLesson();
    const say = { payload: { countered_at } };
    await withoutCard(async () => stillWaiting(id, await confirm(id, say), 422, 'payment_required'));
    await stillWaiting(
      id,
      await confirm(id, { ...say, app: ownerApp(() => new Date(SUGGESTED_TIME)) }),
      409,
      'conflict',
      'This time has passed. Ask for other times, or withdraw.',
    );
    await withStaff(FIXTURE_IDS.staffRachelId, { lessonPriceCents: null }, async () =>
      stillWaiting(id, await confirm(id, say), 409, 'conflict'),
    );
    yes(await confirm(id, say));
  });

  test('her named price stands when the catalog moves after the suggestion', SKIP_WHEN_NO_DB, async () => {
    const { id, countered_at } = await suggestedLesson();
    await withStaff(FIXTURE_IDS.staffRachelId, { lessonPriceCents: 17500 }, async () => {
      yes(await confirm(id, { payload: { countered_at } }));
    });
    const [row] = await testBookings();
    assert.equal(row?.quotedPriceCents, 15000);
  });

  test("Rachel was booked then since → 409 trainer_unavailable, with no details: another family's lesson is not hers to read", SKIP_WHEN_NO_DB, async () => {
    const { id, countered_at } = await suggestedLesson();
    const busy = await plantBooking({
      category: 'private-lesson',
      dogIds: [FIXTURE_IDS.dog2Id],
      scheduledAt: SUGGESTED_TIME,
    });
    const res = await confirm(id, { payload: { countered_at } });
    refused(res, 409, 'trainer_unavailable');
    const { error } = JSON.parse(res.body) as { error: { message: string; details?: unknown } };
    assert.equal('details' in error, false, res.body);
    assert.equal(
      error.message,
      'Rachel is no longer free then, so nothing was booked. Ask for other times, or withdraw.',
    );
    assert.equal((await requestRow(id))?.status, 'approved-awaiting-payment');
    assert.deepEqual((await testBookings()).map((b) => b.id), [busy]);
  });

  test('a lesson row with no terms (planted: no road writes one) → 409, never a 500', SKIP_WHEN_NO_DB, async () => {
    const id = await plantRequest({ category: 'private-lesson' });
    await db
      .update(pendingRequests)
      .set({ status: 'approved-awaiting-payment' })
      .where(eq(pendingRequests.id, id));
    await stillWaiting(id, await confirm(id), 409, 'conflict');
  });
});

describe('the yes names the suggestion she read (B6)', () => {
  const CHANGED = 'the school changed this request since you opened it; read it again';

  test('no countered_at, or an earlier one → 409 and nothing is booked; the latest, in any offset, books', SKIP_WHEN_NO_DB, async () => {
    const { id, countered_at: first } = await suggestedLesson();
    const { countered_at: second } = answered(
      await counterLesson(id, { trainer_staff_id: FIXTURE_IDS.staffShanthiId }),
    );
    for (const payload of [{}, { countered_at: first }]) {
      const res = await confirm(id, { payload });
      refused(res, 409, 'conflict');
      assert.equal(errorMessage(res), CHANGED);
    }
    assert.equal((await testBookings()).length, 0);
    const spelled = (second as string).replace(/Z$/, '+00:00');
    yes(await confirm(id, { payload: { countered_at: spelled } }));
    const [row] = await testBookings();
    assert.equal(row?.trainerStaffId, FIXTURE_IDS.staffShanthiId);
    assert.equal(row?.quotedPriceCents, 20000);
  });

  test('a Board & Train approval takes {} as before, and refuses a countered_at it does not have', SKIP_WHEN_NO_DB, async () => {
    const id = await approvedBoardTrain();
    const res = await confirm(id, { payload: { countered_at: FIXTURE_TODAY.toISOString() } });
    refused(res, 409, 'conflict');
    assert.equal(errorMessage(res), CHANGED);
    yes(await confirm(id));
  });

  // Code r1 H1 (Opus): her own phone still shows the first approval. She answered a suggestion on
  // another, and the school approved the new dates.
  test('a Board & Train approved a second time: the yes she left open books nothing; a yes naming it does', SKIP_WHEN_NO_DB, async () => {
    const id = await approvedBoardTrain();
    assert.equal((await requestRow(id))?.counteredAt, null, 'a first approval has none');
    answered(await counterBoardTrain(id));
    answered(await editRequest(id, { preferred_dates: ['2026-07-13T13:00:00.000Z'] }));
    const again = { dropoff_at: '2026-07-13T13:00:00.000Z', pickup_at: '2026-07-26T20:00:00.000Z' };
    const { countered_at, approved_price_cents } = answered(
      await movesNothing(() => approveBoardTrain(id, again)),
    );
    assert.equal(approved_price_cents, B_AND_T_PRICE_CENTS);
    const stale = await confirm(id);
    refused(stale, 409, 'conflict');
    assert.equal(errorMessage(stale), CHANGED);
    assert.equal((await testBookings()).length, 0, 'booked dates she never saw');
    assert.equal(countered_at, FIXTURE_TODAY.toISOString());
    const { booking } = yes(await movesNothing(() => confirm(id, { payload: { countered_at } })));
    assert.deepEqual([booking.dropoff_at, booking.pickup_at], [again.dropoff_at, again.pickup_at]);
  });

  test('a lesson needs none at its approve: that books it, so a yes left open finds nothing waiting', SKIP_WHEN_NO_DB, async () => {
    const { id, countered_at } = await suggestedLesson();
    answered(await editRequest(id, { preferred_dates: [LESSON_TIMES[2]] }));
    assert.equal('countered_at' in answered(await approveLesson(id, { scheduled_at: LESSON_TIMES[2] })), false);
    for (const payload of [{}, { countered_at }]) refused(await confirm(id, { payload }), 409, 'conflict');
    assert.equal((await testBookings()).length, 1);
  });

  test('a suggested Board & Train: her yes books those dates, with the school’s note on the stay', SKIP_WHEN_NO_DB, async () => {
    const id = await plantRequest({ category: 'board-and-train' });
    const { countered_at } = answered(await counterBoardTrain(id, { notes: 'Pack her own food.' }));
    const { booking } = yes(await movesNothing(() => confirm(id, { payload: { countered_at } })));
    assert.equal(booking.dropoff_at, SUGGESTED_START);
    assert.equal(booking.pickup_at, SUGGESTED_PICKUP);
    const [row] = await testBookings();
    assert.equal(row?.notes, 'Pack her own food.');
    assert.equal(row?.quotedPriceCents, B_AND_T_PRICE_CENTS);
  });

  // r4 N1: her edit clears `countered_at`, and the fixture clock is frozen, so the second
  // suggestion is made on a clock that moved on, as it does in life.
  test('a yes to the suggestion she edited away → 409, though a new one waits', SKIP_WHEN_NO_DB, async () => {
    const { id, countered_at: stale } = await suggestedLesson();
    answered(await editRequest(id, { preferred_dates: [LESSON_TIMES[2]] }));
    refused(await confirm(id, { payload: { countered_at: stale } }), 409, 'conflict');
    const later = staffApp(() => new Date(FIXTURE_TODAY.getTime() + 60_000));
    const { countered_at: fresh } = answered(await counterLesson(id, {}, { app: later }));
    refused(await confirm(id, { payload: { countered_at: stale } }), 409, 'conflict');
    assert.equal((await testBookings()).length, 0);
    yes(await confirm(id, { payload: { countered_at: fresh } }));
  });
});

describe('a yes to a suggestion racing the school, on two real connections', () => {
  for (const rival of ['a new suggestion', 'a take back'] as const) {
    for (const order of ['yes first', 'school first'] as const) {
      test(`${rival}, ${order}: one wins, and no booking is at terms she did not name`, SKIP_WHEN_NO_DB, async () => {
        const { id, countered_at } = await suggestedLesson();
        const say = () => confirm(id, { payload: { countered_at } });
        const school = () =>
          rival === 'a take back'
            ? deny(id)
            : counterLesson(id, { trainer_staff_id: FIXTURE_IDS.staffShanthiId });
        const held = await holdRequestLock(id);
        const fired: Promise<{ statusCode: number; body: string }>[] = [];
        try {
          fired.push(order === 'yes first' ? say() : school());
          await waitForBlockedBackends(1);
          fired.push(order === 'yes first' ? school() : say());
          await waitForBlockedBackends(2);
          await held.release();
          const codes = (await Promise.all(fired)).map((a) => a.statusCode);
          assert.deepEqual(codes, [200, 409]);
        } finally {
          await held.release();
          await Promise.allSettled(fired);
        }
        const booked = await testBookings();
        if (order === 'yes first') {
          assert.equal((await requestRow(id))?.status, 'converted');
          assert.deepEqual(booked.map((b) => [b.trainerStaffId, b.quotedPriceCents]), [
            [FIXTURE_IDS.staffRachelId, 15000],
          ]);
        } else {
          assert.equal(booked.length, 0);
        }
      });
    }
  }
});

/**
 * Item 85 part 2 (designs/o-staff-book-2.md §2.3 step 5, §4 L11a–L11c, r1 L3): her yes's lesson
 * road is cut into the core the staff lesson book shares (`lib/lessonBooking.ts`). Three things
 * the suite above did not hold, pinned before the cut and seen red under a mutation of the moved
 * code after it.
 */
describe('her yes to a suggested lesson, through the shared core', () => {
  test('L11a: a yes both over Trainer A’s other lesson and with no card answers the clash: the trainer’s check runs before the gates', SKIP_WHEN_NO_DB, async () => {
    const { id, countered_at } = await suggestedLesson();
    const busy = await plantBooking({
      category: 'private-lesson',
      dogIds: [FIXTURE_IDS.dog2Id],
      scheduledAt: SUGGESTED_TIME,
    });
    await withoutCard(async () => {
      refused(await confirm(id, { payload: { countered_at } }), 409, 'trainer_unavailable');
    });
    assert.equal((await requestRow(id))?.status, 'approved-awaiting-payment');
    assert.deepEqual((await testBookings()).map((b) => b.id), [busy]);
  });

  test('L11b: a two-dog suggestion books one booking with both dogs on its live roster', SKIP_WHEN_NO_DB, async () => {
    const { id, countered_at } = await suggestedLesson({ dogIds: [FIXTURE_IDS.dog1Id, FIXTURE_IDS.dog2Id] });
    const { booking } = yes(await confirm(id, { payload: { countered_at } }));
    assert.deepEqual(booking.additional_dog_ids, [FIXTURE_IDS.dog2Id]);
    const roster = await db
      .select({ dogId: bookingDogs.dogId, isLead: bookingDogs.isLead, expiredAt: bookingDogs.expiredAt })
      .from(bookingDogs)
      .where(eq(bookingDogs.bookingId, booking.id));
    assert.deepEqual(
      roster.sort((a, b) => Number(b.isLead) - Number(a.isLead)),
      [
        { dogId: FIXTURE_IDS.dog1Id, isLead: true, expiredAt: null },
        { dogId: FIXTURE_IDS.dog2Id, isLead: false, expiredAt: null },
      ],
    );
    assert.equal((await testBookings()).length, 1);
  });

  test('L11c: her yes’s booking names no staff booker', SKIP_WHEN_NO_DB, async () => {
    const { id, countered_at } = await suggestedLesson();
    const { booking } = yes(await confirm(id, { payload: { countered_at } }));
    const [row] = await db.select().from(bookings).where(eq(bookings.id, booking.id));
    assert.equal(row?.bookedByStaffId, null);
  });
});

// O-REQ-EDIT-ORDER (wire 9.3.0-pre.82; designs/req-edit-order.md §4 B10). An ordinary lesson's
// suggestion sets no clock, so her late yes meets the passed time and not the ran-out 409.
describe('edit order B10: her yes to a start that has passed names it', () => {
  const envelope = (res: { body: string }) =>
    (JSON.parse(res.body) as { error: Record<string, unknown> }).error;

  test('a lesson: approved_scheduled_at, in the same words', SKIP_WHEN_NO_DB, async () => {
    const { id, countered_at } = await suggestedLesson();
    const late = ownerApp(() => new Date(Date.parse(SUGGESTED_TIME) + 60_000));
    const res = await confirm(id, { app: late, payload: { countered_at } });
    assert.equal(res.statusCode, 409, res.body);
    assert.deepEqual(envelope(res), {
      code: 'conflict',
      message: 'This time has passed. Ask for other times, or withdraw.',
      details: { kind: 'date_passed', field: 'approved_scheduled_at', at: SUGGESTED_TIME },
    });
  });

  test('a Board & Train: approved_dropoff_at, in the same words', SKIP_WHEN_NO_DB, async () => {
    const id = await approvedBoardTrain();
    const late = ownerApp(() => new Date(Date.parse(BT_STARTS[0]) + 60_000));
    const res = await confirm(id, { app: late });
    assert.equal(res.statusCode, 409, res.body);
    assert.deepEqual(envelope(res), {
      code: 'conflict',
      message: `the approved drop-off of pending request ${id} has passed`,
      details: { kind: 'date_passed', field: 'approved_dropoff_at', at: BT_STARTS[0] },
    });
  });

  test('a trainer who no longer teaches is still a 409 with no details', SKIP_WHEN_NO_DB, async () => {
    const { id, countered_at } = await suggestedLesson();
    await withStaff(FIXTURE_IDS.staffRachelId, { lessonPriceCents: null }, async () => {
      const res = await confirm(id, { payload: { countered_at } });
      refused(res, 409, 'conflict');
      assert.equal('details' in envelope(res), false, res.body);
    });
  });
});
