import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { LightMyRequestResponse } from 'fastify';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../../src/db/client.js';
import {
  bookings as bookingsTable,
  bookingDogs as bookingDogsTable,
  dogs as dogsTable,
  notificationDogs as notificationDogsTable,
  notifications as notificationsTable,
  owners as ownersTable,
  pendingRequestDogs as pendingRequestDogsTable,
  pendingRequestPreferredDates as pendingRequestPreferredDatesTable,
  pendingRequests as pendingRequestsTable,
} from '../../src/db/schema/schema.js';
import { POST_REQUESTS_ERROR_DETAIL_KINDS } from '../../src/contracts/wire.js';
import { registerRequestsRoute } from '../../src/routes/requests.js';
import { registerStaffRequestsRoute } from '../../src/routes/staffRequests.js';
import type { Principal } from '../../src/auth/principal.js';
import { FIXTURE_IDS, FIXTURE_NOW } from './_fixture.js';
import {
  FIXTURE_OWNER_PRINCIPAL,
  FIXTURE_STAFF_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  makeContractApp,
  registerFixtureHooks,
  registerRequestServicesOn,
} from './_harness.js';
import { deliverQueuedNotices } from './_requestServices.js';
import { FAMILY_A, TRAINER_A, lessonBody as staffLessonBody, postBoardTrain, postLesson, staffServiceApp } from './_staffServiceBook.js';
import {
  DICKSON_APT_5,
  WILSON_PARK,
  addressColumnsOf,
  columnsOf,
} from './_lessonAddress.js';

/**
 * Day 12 contract tests for the request-and-approval surface
 * (DATA-CONTRACT §C.1 Model 3). Covers:
 *
 *   - Owner side (`routes/requests.ts`):
 *     - POST /requests (PL / B&T / boarding bodies)
 *     - PATCH /requests/:id (preferred_dates / notes / focus / length_weeks)
 *     - POST /requests/:id/cancel (owner self-withdrawal)
 *
 *   - Staff side (`routes/staffRequests.ts` — portal verb 1):
 *     - POST /staff/requests/:id/approve (PL/boarding → converted + booking
 *       + notification; B&T → approved-awaiting-payment, no booking yet)
 *     - POST /staff/requests/:id/deny (staff cancellation, distinguished
 *       from owner self-cancel by `approved_by_staff_id`)
 *
 * Each test creates its own pending_request rows (via direct INSERT or
 * via the POST endpoint) so cross-test bleed-through is avoided. The
 * fixture's teardown wipes by owner_id, catching everything by the end
 * of the file.
 */

registerFixtureHooks();
registerRequestServicesOn();

// The requests route takes the injected FIXTURE_NOW clock (Δ 2026-07-15 —
// the old Date.now() validation made these hardcoded dates a time bomb).
// Relative to FIXTURE_TODAY (2026-05-19) these sit ~57-71 days out, inside
// the 3-month horizon.
const PREFERRED_1 = '2026-07-15T15:00:00Z';
const PREFERRED_2 = '2026-07-22T15:00:00Z';
const PREFERRED_3 = '2026-07-29T15:00:00Z';
const APPROVE_SCHEDULED_AT = '2026-07-20T15:00:00Z';
/** 9.0.0 (A3): a lesson is confirmed at one of her times, with a priced trainer. */
const LESSON_APPROVAL = {
  scheduled_at: PREFERRED_1,
  location: 'fayetteville',
  trainer_staff_id: FIXTURE_IDS.staffRachelId,
} as const;
const APPROVE_PICKUP_AT = '2026-07-23T17:00:00Z';

/** Build a Fastify app with both Day-12 routes mounted. */
function requestsApp(principal: Principal = FIXTURE_OWNER_PRINCIPAL): {
  app: ReturnType<typeof makeContractApp>['app'];
} {
  const { app, authenticate } = makeContractApp(principal);
  registerRequestsRoute(app, { authenticate, now: FIXTURE_NOW });
  registerStaffRequestsRoute(app, { authenticate, now: FIXTURE_NOW });
  return { app };
}

/** Inject a POST /requests call with sensible defaults. */
async function postRequest(opts: {
  app: ReturnType<typeof makeContractApp>['app'];
  payload: Record<string, unknown>;
  idempotencyKey?: string;
}): Promise<LightMyRequestResponse> {
  const headers: Record<string, string> = {};
  if (opts.idempotencyKey !== undefined) headers['idempotency-key'] = opts.idempotencyKey;
  return opts.app.inject({
    method: 'POST',
    url: '/requests',
    headers,
    payload: opts.payload,
  });
}

async function patchRequest(opts: {
  app: ReturnType<typeof makeContractApp>['app'];
  id: string;
  payload: Record<string, unknown>;
  idempotencyKey?: string;
}): Promise<LightMyRequestResponse> {
  const headers: Record<string, string> = {};
  if (opts.idempotencyKey !== undefined) headers['idempotency-key'] = opts.idempotencyKey;
  return opts.app.inject({
    method: 'PATCH',
    url: `/requests/${opts.id}`,
    headers,
    payload: opts.payload,
  });
}

async function cancelRequest(opts: {
  app: ReturnType<typeof makeContractApp>['app'];
  id: string;
  idempotencyKey?: string;
}): Promise<LightMyRequestResponse> {
  const headers: Record<string, string> = {};
  if (opts.idempotencyKey !== undefined) headers['idempotency-key'] = opts.idempotencyKey;
  return opts.app.inject({
    method: 'POST',
    url: `/requests/${opts.id}/cancel`,
    headers,
    payload: {},
  });
}

async function approveRequest(opts: {
  app: ReturnType<typeof makeContractApp>['app'];
  id: string;
  payload: Record<string, unknown>;
  idempotencyKey?: string;
}): Promise<LightMyRequestResponse> {
  const headers: Record<string, string> = {};
  if (opts.idempotencyKey !== undefined) headers['idempotency-key'] = opts.idempotencyKey;
  return opts.app.inject({
    method: 'POST',
    url: `/staff/requests/${opts.id}/approve`,
    headers,
    payload: opts.payload,
  });
}

async function denyRequest(opts: {
  app: ReturnType<typeof makeContractApp>['app'];
  id: string;
  idempotencyKey?: string;
}): Promise<LightMyRequestResponse> {
  const headers: Record<string, string> = {};
  if (opts.idempotencyKey !== undefined) headers['idempotency-key'] = opts.idempotencyKey;
  return opts.app.inject({
    method: 'POST',
    url: `/staff/requests/${opts.id}/deny`,
    headers,
    payload: {},
  });
}

/**
 * Direct DB insertion of a `submitted` pending_request. Used by tests
 * that exercise the staff approve verb — bypasses POST /requests so the
 * test isn't coupled to the submission validator. Returns the inserted
 * id.
 */
async function seedSubmittedRequest(args: {
  category: 'private-lesson' | 'board-and-train' | 'boarding';
  additionalDogIds?: string[];
  lengthWeeks?: number;
}): Promise<string> {
  const id = randomUUID();
  await db.insert(pendingRequestsTable).values({
    id,
    ownerId: FIXTURE_IDS.ownerId,
    leadDogId: FIXTURE_IDS.dog1Id,
    category: args.category,
    status: 'submitted',
    lengthWeeks: args.lengthWeeks ?? null,
  });
  const dogRows: { requestId: string; dogId: string; isLead: boolean }[] = [
    { requestId: id, dogId: FIXTURE_IDS.dog1Id, isLead: true },
  ];
  for (const dogId of args.additionalDogIds ?? []) {
    dogRows.push({ requestId: id, dogId, isLead: false });
  }
  await db.insert(pendingRequestDogsTable).values(dogRows);
  await db.insert(pendingRequestPreferredDatesTable).values([
    { requestId: id, ordinal: 1, preferredAt: PREFERRED_1 },
    { requestId: id, ordinal: 2, preferredAt: PREFERRED_2 },
  ]);
  return id;
}

/** Soft-expire only the OPEN (submitted/approved/awaiting-payment) requests
 * these dogs are on, so the Day-19d duplicate guard doesn't trip a fresh
 * same-category submit against fixture-seeded requests. Leaves converted /
 * cancelled requests intact (they don't trip the guard and other tests depend
 * on them). Test-only isolation (mirrors the booking tests' clear helpers). */
async function clearOpenRequestsForDogs(dogIds: string[]): Promise<void> {
  const idRows = await db
    .select({ requestId: pendingRequestDogsTable.requestId })
    .from(pendingRequestDogsTable)
    .where(inArray(pendingRequestDogsTable.dogId, dogIds));
  const ids = [...new Set(idRows.map((r) => r.requestId))];
  if (ids.length === 0) return;
  await db
    .update(pendingRequestsTable)
    .set({ expiredAt: new Date().toISOString() })
    .where(
      and(
        inArray(pendingRequestsTable.id, ids),
        inArray(pendingRequestsTable.status, [
          'submitted',
          'approved',
          'approved-awaiting-payment',
        ]),
      ),
    );
}

// ──────────────────────────────────────────────────────────────────────────
// POST /requests (owner-side submission)
// ──────────────────────────────────────────────────────────────────────────

test('POST /requests — private-lesson multi-dog → 201 + wire shape', SKIP_WHEN_NO_DB, async () => {
  await clearOpenRequestsForDogs([FIXTURE_IDS.dog1Id, FIXTURE_IDS.dog2Id]);
  const { app } = requestsApp();
  const res = await postRequest({
    app,
    idempotencyKey: `pr-pl-${randomUUID()}`,
    payload: {
      category: 'private-lesson',
      lead_dog_id: FIXTURE_IDS.dog1Id,
      additional_dog_ids: [FIXTURE_IDS.dog2Id],
      preferred_dates: [PREFERRED_1, PREFERRED_2, PREFERRED_3],
      notes: { per_dog: 'Waffles needs leash polish', joint: 'walk best together' },
      // 9.0.0 (A4): Rachel by her staff id; the slug 'rachel' is 422 (requests.test.ts).
      focus: {
        staff_preference: FIXTURE_IDS.staffRachelId,
        descriptor_keys: ['nervous', 'reactive-on-leash'],
      },
    },
  });
  assert.equal(res.statusCode, 201, res.body);
  const body = res.json() as {
    id: string;
    dog_id: string;
    additional_dog_ids?: string[];
    category: string;
    status: string;
    preferred_dates: string[];
    notes?: { per_dog?: string; joint?: string };
    focus: { staff_preference?: string; descriptor_keys?: string[] };
  };
  assert.equal(body.category, 'private-lesson');
  assert.equal(body.status, 'submitted');
  assert.equal(body.dog_id, FIXTURE_IDS.dog1Id);
  assert.deepEqual(body.additional_dog_ids, [FIXTURE_IDS.dog2Id]);
  assert.equal(body.preferred_dates.length, 3);
  assert.equal(body.notes?.per_dog, 'Waffles needs leash polish');
  assert.equal(body.notes?.joint, 'walk best together');
  assert.equal(body.focus.staff_preference, FIXTURE_IDS.staffRachelId);
  assert.deepEqual(body.focus.descriptor_keys, ['nervous', 'reactive-on-leash']);
});

test(
  'POST /requests — private-lesson lesson_setting round-trips on the wire (Δ 2026-07-14)',
  SKIP_WHEN_NO_DB,
  async () => {
    await clearOpenRequestsForDogs([FIXTURE_IDS.dog1Id]);
    const { app } = requestsApp();
    const res = await postRequest({
      app,
      idempotencyKey: `pr-pl-setting-${randomUUID()}`,
      payload: {
        category: 'private-lesson',
        lead_dog_id: FIXTURE_IDS.dog1Id,
        preferred_dates: [PREFERRED_1, PREFERRED_2, PREFERRED_3],
        lesson_setting: 'home',
      },
    });
    assert.equal(res.statusCode, 201, res.body);
    const body = res.json() as { lesson_setting?: string };
    assert.equal(body.lesson_setting, 'home');
  },
);

test(
  'POST /requests — lesson_setting on a non-private category → 422 (private-lesson-only field)',
  SKIP_WHEN_NO_DB,
  async () => {
    await clearOpenRequestsForDogs([FIXTURE_IDS.dog1Id]);
    const { app } = requestsApp();
    const res = await postRequest({
      app,
      idempotencyKey: `pr-boarding-setting-${randomUUID()}`,
      payload: {
        category: 'boarding',
        lead_dog_id: FIXTURE_IDS.dog1Id,
        preferred_dates: [PREFERRED_1],
        lesson_setting: 'public',
      },
    });
    assert.equal(res.statusCode, 422, res.body);
  },
);

test(
  'POST /requests — private-lesson requests STACK; residential stays are one-at-a-time (Day-19d guard, scoped Δ 2026-07-09)',
  SKIP_WHEN_NO_DB,
  async () => {
    await clearOpenRequestsForDogs([FIXTURE_IDS.dog1Id]);
    const { app } = requestsApp();

    // Private lessons are short, staff-scheduled slots — a dog may keep several
    // open requests at once, so a second one still 201s (no duplicate guard).
    const firstPrivate = await postRequest({
      app,
      idempotencyKey: `pr-dup-1-${randomUUID()}`,
      payload: {
        category: 'private-lesson',
        lead_dog_id: FIXTURE_IDS.dog1Id,
        preferred_dates: [PREFERRED_1, PREFERRED_2],
      },
    });
    assert.equal(firstPrivate.statusCode, 201, firstPrivate.body);
    const secondPrivate = await postRequest({
      app,
      idempotencyKey: `pr-dup-2-${randomUUID()}`,
      payload: {
        category: 'private-lesson',
        lead_dog_id: FIXTURE_IDS.dog1Id,
        preferred_dates: [PREFERRED_3],
      },
    });
    assert.equal(secondPrivate.statusCode, 201, secondPrivate.body);

    // Residential is different: a dog can't have two overlapping multi-week
    // stays in flight, so a second OPEN board-and-train request 422s.
    const firstStay = await postRequest({
      app,
      idempotencyKey: `pr-dup-bnt-1-${randomUUID()}`,
      payload: {
        category: 'board-and-train',
        lead_dog_id: FIXTURE_IDS.dog1Id,
        preferred_dates: [PREFERRED_1, PREFERRED_2],
        length_weeks: 2,
      },
    });
    assert.equal(firstStay.statusCode, 201, firstStay.body);
    const secondStay = await postRequest({
      app,
      idempotencyKey: `pr-dup-bnt-2-${randomUUID()}`,
      payload: {
        category: 'board-and-train',
        lead_dog_id: FIXTURE_IDS.dog1Id,
        preferred_dates: [PREFERRED_3],
        length_weeks: 2,
      },
    });
    assert.equal(secondStay.statusCode, 422, secondStay.body);
    const dup = secondStay.json() as {
      error: { code: string; details: { kind: string; category: string; dog_ids: string[] } };
    };
    assert.equal(dup.error.code, 'already_requested');
    // §3.5 alias pin: the emitted arm must be a member of THIS endpoint's
    // declared 422 vocabulary (`PostRequestsErrorDetails`, runtime twin
    // POST_REQUESTS_ERROR_DETAIL_KINDS). Asserted at runtime, not by tsc —
    // backend `test/` is type-ERASED (rulebook §14.5).
    assert.ok(
      (POST_REQUESTS_ERROR_DETAIL_KINDS as readonly string[]).includes(dup.error.details.kind),
      `${dup.error.details.kind} is not an arm of PostRequestsErrorDetails`,
    );
    assert.equal(dup.error.details.category, 'board-and-train');
    assert.deepEqual(dup.error.details.dog_ids, [FIXTURE_IDS.dog1Id]);

    // Clean up so later tests for this dog aren't tripped.
    await clearOpenRequestsForDogs([FIXTURE_IDS.dog1Id]);
  },
);

test('POST /requests — board-and-train single-dog → 201', SKIP_WHEN_NO_DB, async () => {
  const { app } = requestsApp();
  const res = await postRequest({
    app,
    idempotencyKey: `pr-bnt-${randomUUID()}`,
    payload: {
      category: 'board-and-train',
      lead_dog_id: FIXTURE_IDS.dog1Id,
      preferred_dates: [PREFERRED_1, PREFERRED_2],
      length_weeks: 2,
    },
  });
  assert.equal(res.statusCode, 201, res.body);
  const body = res.json() as {
    category: string;
    length_weeks?: number;
    additional_dog_ids?: string[];
  };
  assert.equal(body.category, 'board-and-train');
  assert.equal(body.length_weeks, 2);
  assert.equal(body.additional_dog_ids, undefined, 'B&T is single-dog — no additional_dog_ids');
});

test('POST /requests — boarding → 201', SKIP_WHEN_NO_DB, async () => {
  const { app } = requestsApp();
  const res = await postRequest({
    app,
    idempotencyKey: `pr-boarding-${randomUUID()}`,
    payload: {
      category: 'boarding',
      lead_dog_id: FIXTURE_IDS.dog1Id,
      preferred_dates: [PREFERRED_1, PREFERRED_2],
      notes: { per_dog: '5-night stay' },
    },
  });
  assert.equal(res.statusCode, 201, res.body);
  const body = res.json() as { category: string; length_weeks?: number };
  assert.equal(body.category, 'boarding');
  assert.equal(body.length_weeks, undefined);
});

test(
  'POST /requests — B&T with additional_dog_ids → 422 (single-dog only)',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app } = requestsApp();
    const res = await postRequest({
      app,
      idempotencyKey: `pr-bnt-multi-${randomUUID()}`,
      payload: {
        category: 'board-and-train',
        lead_dog_id: FIXTURE_IDS.dog1Id,
        additional_dog_ids: [FIXTURE_IDS.dog2Id],
        preferred_dates: [PREFERRED_1],
        length_weeks: 2,
      },
    });
    assert.equal(res.statusCode, 422, res.body);
    const body = res.json() as { error: { code: string } };
    assert.equal(body.error.code, 'invalid_payload');
  },
);

test('POST /requests — B&T without length_weeks → 422 (required)', SKIP_WHEN_NO_DB, async () => {
  const { app } = requestsApp();
  const res = await postRequest({
    app,
    idempotencyKey: `pr-bnt-nolen-${randomUUID()}`,
    payload: {
      category: 'board-and-train',
      lead_dog_id: FIXTURE_IDS.dog1Id,
      preferred_dates: [PREFERRED_1],
    },
  });
  assert.equal(res.statusCode, 422, res.body);
});

test('POST /requests — PL with length_weeks → 422 (B&T-only field)', SKIP_WHEN_NO_DB, async () => {
  const { app } = requestsApp();
  const res = await postRequest({
    app,
    idempotencyKey: `pr-pl-withlen-${randomUUID()}`,
    payload: {
      category: 'private-lesson',
      lead_dog_id: FIXTURE_IDS.dog1Id,
      preferred_dates: [PREFERRED_1],
      length_weeks: 2,
    },
  });
  assert.equal(res.statusCode, 422, res.body);
});

test('POST /requests — dog not owned by principal → 404', SKIP_WHEN_NO_DB, async () => {
  const { app } = requestsApp();
  const otherDogId = randomUUID();
  const res = await postRequest({
    app,
    idempotencyKey: `pr-baddog-${randomUUID()}`,
    payload: {
      category: 'private-lesson',
      lead_dog_id: otherDogId,
      preferred_dates: [PREFERRED_1],
    },
  });
  assert.equal(res.statusCode, 404, res.body);
});

test('POST /requests — staff principal → 403', SKIP_WHEN_NO_DB, async () => {
  const { app } = requestsApp(FIXTURE_STAFF_PRINCIPAL);
  const res = await postRequest({
    app,
    idempotencyKey: `pr-staff-${randomUUID()}`,
    payload: {
      category: 'private-lesson',
      lead_dog_id: FIXTURE_IDS.dog1Id,
      preferred_dates: [PREFERRED_1],
    },
  });
  assert.equal(res.statusCode, 403, res.body);
});

test('POST /requests — missing Idempotency-Key → 400', SKIP_WHEN_NO_DB, async () => {
  const { app } = requestsApp();
  const res = await postRequest({
    app,
    payload: {
      category: 'private-lesson',
      lead_dog_id: FIXTURE_IDS.dog1Id,
      preferred_dates: [PREFERRED_1],
    },
  });
  assert.equal(res.statusCode, 400, res.body);
});

// ──────────────────────────────────────────────────────────────────────────
// PATCH /requests/:id (owner-side edit)
// ──────────────────────────────────────────────────────────────────────────

test('PATCH /requests/:id — edit preferred_dates → 200', SKIP_WHEN_NO_DB, async () => {
  const id = await seedSubmittedRequest({ category: 'private-lesson' });
  const { app } = requestsApp();
  const res = await patchRequest({
    app,
    id,
    idempotencyKey: `pr-patch-${randomUUID()}`,
    payload: { preferred_dates: [PREFERRED_2, PREFERRED_3] },
  });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json() as { preferred_dates: string[] };
  assert.equal(body.preferred_dates.length, 2);
});

test('PATCH /requests/:id — change category → 422 (identity locked)', SKIP_WHEN_NO_DB, async () => {
  const id = await seedSubmittedRequest({ category: 'private-lesson' });
  const { app } = requestsApp();
  const res = await patchRequest({
    app,
    id,
    idempotencyKey: `pr-patch-cat-${randomUUID()}`,
    payload: { category: 'boarding' },
  });
  assert.equal(res.statusCode, 422, res.body);
  const body = res.json() as { error: { code: string; message: string } };
  assert.equal(body.error.code, 'invalid_payload');
  assert.ok(body.error.message.includes('category'));
});

test(
  'PATCH /requests/:id — patch a converted request → 409 conflict',
  SKIP_WHEN_NO_DB,
  async () => {
    // The fixture's pendingRequest2 has status='converted' — perfect for this test.
    const { app } = requestsApp();
    const res = await patchRequest({
      app,
      id: FIXTURE_IDS.pendingRequest2Id,
      idempotencyKey: `pr-patch-conv-${randomUUID()}`,
      payload: { length_weeks: 3 },
    });
    assert.equal(res.statusCode, 409, res.body);
    const body = res.json() as { error: { code: string } };
    assert.equal(body.error.code, 'conflict');
  },
);

// ──────────────────────────────────────────────────────────────────────────
// POST /requests/:id/cancel (owner-side withdrawal)
// ──────────────────────────────────────────────────────────────────────────

test('POST /requests/:id/cancel — happy → status=cancelled', SKIP_WHEN_NO_DB, async () => {
  const id = await seedSubmittedRequest({ category: 'private-lesson' });
  const { app } = requestsApp();
  const res = await cancelRequest({
    app,
    id,
    idempotencyKey: `pr-cancel-${randomUUID()}`,
  });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json() as { status: string; approved_by_staff_id?: string };
  assert.equal(body.status, 'cancelled');
  // Wire 1.13.0: omit-on-null. An owner self-cancel has no staff actor, so the
  // key must be ABSENT — not null, not empty string. Absence is the signal.
  assert.ok(
    !('approved_by_staff_id' in body),
    'owner self-cancel must not emit approved_by_staff_id',
  );

  // approved_by_staff_id stays NULL (owner self-cancel, not staff deny)
  const [row] = await db
    .select({ approvedByStaffId: pendingRequestsTable.approvedByStaffId })
    .from(pendingRequestsTable)
    .where(eq(pendingRequestsTable.id, id));
  assert.equal(row?.approvedByStaffId, null);
});

test('POST /requests/:id/cancel — already-converted → 409 conflict', SKIP_WHEN_NO_DB, async () => {
  const { app } = requestsApp();
  const res = await cancelRequest({
    app,
    id: FIXTURE_IDS.pendingRequest2Id, // status='converted'
    idempotencyKey: `pr-cancel-conv-${randomUUID()}`,
  });
  assert.equal(res.statusCode, 409, res.body);
});

// ──────────────────────────────────────────────────────────────────────────
// POST /staff/requests/:id/approve (portal verb 1)
// ──────────────────────────────────────────────────────────────────────────

test(
  'POST /staff/requests/:id/approve — PL happy: converted + booking + notification',
  SKIP_WHEN_NO_DB,
  async () => {
    const id = await seedSubmittedRequest({ category: 'private-lesson' });
    const { app } = requestsApp(FIXTURE_STAFF_PRINCIPAL);
    const res = await approveRequest({
      app,
      id,
      idempotencyKey: `pr-approve-pl-${randomUUID()}`,
      payload: LESSON_APPROVAL,
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json() as {
      id: string;
      status: string;
      approved_at?: string;
      converted_booking_id?: string;
    };
    assert.equal(body.status, 'converted');
    assert.ok(body.approved_at, 'approved_at stamped');
    assert.ok(body.converted_booking_id, 'converted_booking_id set');

    // Booking row exists with the right shape.
    const [booking] = await db
      .select({
        id: bookingsTable.id,
        category: bookingsTable.category,
        leadDogId: bookingsTable.leadDogId,
        location: bookingsTable.location,
        scheduledAt: bookingsTable.scheduledAt,
        cancelDeadlineAt: bookingsTable.cancelDeadlineAt,
      })
      .from(bookingsTable)
      .where(eq(bookingsTable.id, body.converted_booking_id!));
    assert.ok(booking, 'booking row created');
    assert.equal(booking?.category, 'private-lesson');
    // P21 (M5.08; contract notes D3): no cancel window exists, so the approval stamps none.
    assert.equal(booking?.cancelDeadlineAt, null);
    assert.equal(booking?.leadDogId, FIXTURE_IDS.dog1Id);
    assert.equal(booking?.location, 'fayetteville');

    // booking_dogs has the lead row.
    const links = await db
      .select({ dogId: bookingDogsTable.dogId, isLead: bookingDogsTable.isLead })
      .from(bookingDogsTable)
      .where(eq(bookingDogsTable.bookingId, body.converted_booking_id!));
    assert.equal(links.length, 1);
    assert.equal(links[0]?.isLead, true);

    // Notification was enqueued: queued (#50), so the tick writes her feed row.
    await deliverQueuedNotices();
    const notifs = await db
      .select({
        id: notificationsTable.id,
        type: notificationsTable.type,
        deepLinkPath: notificationsTable.deepLinkPath,
        deepLinkKind: notificationsTable.deepLinkKind,
        deepLinkId: notificationsTable.deepLinkId,
      })
      .from(notificationsTable)
      .where(
        and(
          eq(notificationsTable.ownerId, FIXTURE_IDS.ownerId),
          eq(notificationsTable.type, 'booking-confirmed'),
          eq(notificationsTable.deepLinkPath, `/bookings/${body.converted_booking_id!}`),
        ),
      );
    assert.equal(notifs.length, 1, 'one booking-confirmed notification enqueued');
    assert.equal(notifs[0]?.deepLinkKind, 'booking');
    assert.equal(notifs[0]?.deepLinkId, body.converted_booking_id);

    // pending_requests.approved_by_staff_id stamped with the staff actor.
    const [pr] = await db
      .select({ approvedByStaffId: pendingRequestsTable.approvedByStaffId })
      .from(pendingRequestsTable)
      .where(eq(pendingRequestsTable.id, id));
    assert.equal(pr?.approvedByStaffId, FIXTURE_IDS.staffDonavanId);
  },
);

test(
  'POST /staff/requests/:id/approve — B&T two-step: parks at approved-awaiting-payment',
  SKIP_WHEN_NO_DB,
  async () => {
    const id = await seedSubmittedRequest({ category: 'board-and-train', lengthWeeks: 2 });
    const { app } = requestsApp(FIXTURE_STAFF_PRINCIPAL);
    const res = await approveRequest({
      app,
      id,
      idempotencyKey: `pr-approve-bnt-${randomUUID()}`,
      // 9.0.0 (A3): one of her starts, a hand-back after it, an eligible trainer.
      payload: {
        dropoff_at: PREFERRED_1,
        pickup_at: APPROVE_PICKUP_AT,
        trainer_staff_id: FIXTURE_IDS.staffRachelId,
      },
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json() as {
      status: string;
      approved_at?: string;
      converted_booking_id?: string;
    };
    assert.equal(body.status, 'approved-awaiting-payment');
    assert.ok(body.approved_at, 'approved_at stamped');
    assert.equal(body.converted_booking_id, undefined, 'no booking insert at this step');

    // Confirm DB state directly: approved_by_staff_id is set; no
    // booking exists for this request.
    const [pr] = await db
      .select({
        status: pendingRequestsTable.status,
        approvedByStaffId: pendingRequestsTable.approvedByStaffId,
        convertedBookingId: pendingRequestsTable.convertedBookingId,
      })
      .from(pendingRequestsTable)
      .where(eq(pendingRequestsTable.id, id));
    assert.equal(pr?.status, 'approved-awaiting-payment');
    assert.equal(pr?.approvedByStaffId, FIXTURE_IDS.staffDonavanId);
    assert.equal(pr?.convertedBookingId, null);
  },
);

test(
  'POST /staff/requests/:id/approve — boarding happy: dropoff_at + pickup_at on booking',
  SKIP_WHEN_NO_DB,
  async () => {
    const id = await seedSubmittedRequest({ category: 'boarding' });
    const { app } = requestsApp(FIXTURE_STAFF_PRINCIPAL);
    const res = await approveRequest({
      app,
      id,
      idempotencyKey: `pr-approve-boarding-${randomUUID()}`,
      payload: {
        scheduled_at: APPROVE_SCHEDULED_AT,
        pickup_at: APPROVE_PICKUP_AT,
        location: 'fayetteville',
      },
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json() as { converted_booking_id?: string };
    assert.ok(body.converted_booking_id);
    const [booking] = await db
      .select({
        dropoffAt: bookingsTable.dropoffAt,
        pickupAt: bookingsTable.pickupAt,
        category: bookingsTable.category,
      })
      .from(bookingsTable)
      .where(eq(bookingsTable.id, body.converted_booking_id!));
    assert.equal(booking?.category, 'boarding');
    assert.ok(booking?.dropoffAt, 'dropoff_at set');
    assert.ok(booking?.pickupAt, 'pickup_at set');
  },
);

test(
  'POST /staff/requests/:id/approve — already-converted → 409 conflict',
  SKIP_WHEN_NO_DB,
  async () => {
    // The fixture's pendingRequest2 is already 'converted'.
    const { app } = requestsApp(FIXTURE_STAFF_PRINCIPAL);
    const res = await approveRequest({
      app,
      id: FIXTURE_IDS.pendingRequest2Id,
      idempotencyKey: `pr-approve-conv-${randomUUID()}`,
      payload: { scheduled_at: APPROVE_SCHEDULED_AT, location: 'fayetteville' },
    });
    assert.equal(res.statusCode, 409, res.body);
    const body = res.json() as { error: { code: string } };
    assert.equal(body.error.code, 'conflict');
  },
);

test('POST /staff/requests/:id/approve — unknown id → 404', SKIP_WHEN_NO_DB, async () => {
  const { app } = requestsApp(FIXTURE_STAFF_PRINCIPAL);
  const res = await approveRequest({
    app,
    id: randomUUID(),
    idempotencyKey: `pr-approve-404-${randomUUID()}`,
    payload: { scheduled_at: APPROVE_SCHEDULED_AT, location: 'fayetteville' },
  });
  assert.equal(res.statusCode, 404, res.body);
});

test('POST /staff/requests/:id/approve — owner principal → 403', SKIP_WHEN_NO_DB, async () => {
  const id = await seedSubmittedRequest({ category: 'private-lesson' });
  const { app } = requestsApp(); // owner
  const res = await approveRequest({
    app,
    id,
    idempotencyKey: `pr-approve-owner-${randomUUID()}`,
    payload: { scheduled_at: APPROVE_SCHEDULED_AT, location: 'fayetteville' },
  });
  assert.equal(res.statusCode, 403, res.body);
});

test(
  'POST /staff/requests/:id/approve — idempotency replay returns stored body',
  SKIP_WHEN_NO_DB,
  async () => {
    const id = await seedSubmittedRequest({ category: 'private-lesson' });
    const { app } = requestsApp(FIXTURE_STAFF_PRINCIPAL);
    const key = `pr-approve-idem-${randomUUID()}`;
    const payload = LESSON_APPROVAL;
    const first = await approveRequest({ app, id, idempotencyKey: key, payload });
    assert.equal(first.statusCode, 200, first.body);
    const replay = await approveRequest({ app, id, idempotencyKey: key, payload });
    assert.equal(replay.statusCode, 200, replay.body);
    assert.deepEqual(replay.json(), first.json(), 'replay body byte-identical');

    // The replay returned the SAME converted_booking_id as the first
    // call (per the idempotency contract). Confirm exactly one booking
    // row exists for that id — replay didn't insert a second one.
    const firstBody = first.json() as { converted_booking_id?: string };
    assert.ok(firstBody.converted_booking_id, 'first call returned a booking id');
    const matching = await db
      .select({ id: bookingsTable.id })
      .from(bookingsTable)
      .where(eq(bookingsTable.id, firstBody.converted_booking_id!));
    assert.equal(matching.length, 1, 'exactly one booking row for the converted id');

    // Also confirm pending_requests is in the converted terminal
    // state — replay didn't re-run the txn (the markConverted state
    // change would have raised a 409 the second time if the body had
    // actually executed against the row).
    const [pr] = await db
      .select({
        status: pendingRequestsTable.status,
        convertedBookingId: pendingRequestsTable.convertedBookingId,
      })
      .from(pendingRequestsTable)
      .where(eq(pendingRequestsTable.id, id));
    assert.equal(pr?.status, 'converted');
    assert.equal(pr?.convertedBookingId, firstBody.converted_booking_id);
  },
);

test(
  'POST /staff/requests/:id/approve — race: two concurrent approves → exactly one converts',
  SKIP_WHEN_NO_DB,
  async () => {
    const id = await seedSubmittedRequest({ category: 'private-lesson' });
    const { app: app1 } = requestsApp(FIXTURE_STAFF_PRINCIPAL);
    const { app: app2 } = requestsApp(FIXTURE_STAFF_PRINCIPAL);
    const payload = LESSON_APPROVAL;
    const [resA, resB] = await Promise.all([
      approveRequest({
        app: app1,
        id,
        idempotencyKey: `pr-race-a-${randomUUID()}`,
        payload,
      }),
      approveRequest({
        app: app2,
        id,
        idempotencyKey: `pr-race-b-${randomUUID()}`,
        payload,
      }),
    ]);
    const codes = [resA.statusCode, resB.statusCode].sort();
    assert.deepEqual(
      codes,
      [200, 409],
      `expected exactly one 200 and one 409, got ${codes.join(', ')}`,
    );

    // Exactly one booking exists for this request.
    const [pr] = await db
      .select({
        status: pendingRequestsTable.status,
        convertedBookingId: pendingRequestsTable.convertedBookingId,
      })
      .from(pendingRequestsTable)
      .where(eq(pendingRequestsTable.id, id));
    assert.equal(pr?.status, 'converted');
    assert.ok(pr?.convertedBookingId);
  },
);

// ──────────────────────────────────────────────────────────────────────────
// POST /staff/requests/:id/deny (portal verb 1 — denial)
// ──────────────────────────────────────────────────────────────────────────

test(
  'POST /staff/requests/:id/deny — happy: status=cancelled + approvedByStaffId stamped',
  SKIP_WHEN_NO_DB,
  async () => {
    const id = await seedSubmittedRequest({ category: 'private-lesson' });
    const { app } = requestsApp(FIXTURE_STAFF_PRINCIPAL);
    const res = await denyRequest({
      app,
      id,
      idempotencyKey: `pr-deny-${randomUUID()}`,
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json() as { status: string; approved_by_staff_id?: string };
    assert.equal(body.status, 'cancelled');
    // Wire 1.13.0 (digest bookings/S; closes DRIFT-8 @ DISCREPANCIES.md:291):
    // the discriminator is on the WIRE now, not only in the DB. Without it a
    // client cannot tell a staff denial from an owner self-cancel, because
    // `request_status` has no 'denied' member (DATA-CONTRACT.md:1217-1222).
    assert.equal(
      body.approved_by_staff_id,
      FIXTURE_IDS.staffDonavanId,
      'staff deny must surface the staff actor on the wire',
    );
    const [pr] = await db
      .select({ approvedByStaffId: pendingRequestsTable.approvedByStaffId })
      .from(pendingRequestsTable)
      .where(eq(pendingRequestsTable.id, id));
    assert.equal(
      pr?.approvedByStaffId,
      FIXTURE_IDS.staffDonavanId,
      'staff actor stamped to discriminate from owner self-cancel',
    );
  },
);

test('POST /staff/requests/:id/deny — already-converted → 409', SKIP_WHEN_NO_DB, async () => {
  const { app } = requestsApp(FIXTURE_STAFF_PRINCIPAL);
  const res = await denyRequest({
    app,
    id: FIXTURE_IDS.pendingRequest2Id,
    idempotencyKey: `pr-deny-conv-${randomUUID()}`,
  });
  assert.equal(res.statusCode, 409, res.body);
});

// ──────────────────────────────────────────────────────────────────────────
// GET /staff/requests?status= (portal verb 1 — the triage queue read)
// ──────────────────────────────────────────────────────────────────────────

/** Inject a staff queue read; status omitted → all live. */
async function getStaffRequests(opts: {
  app: ReturnType<typeof makeContractApp>['app'];
  status?: string;
}): Promise<LightMyRequestResponse> {
  const url =
    opts.status !== undefined ? `/staff/requests?status=${opts.status}` : '/staff/requests';
  return opts.app.inject({ method: 'GET', url });
}

/**
 * Seed a single fixture-owner request with an explicit status (and
 * optionally submitted_at, for ordering assertions). Sibling of
 * `seedSubmittedRequest` — kept separate because that one's name promises
 * 'submitted' and the queue tests need other terminal states too.
 */
async function seedRequestRow(args: { status: string; submittedAt?: string }): Promise<string> {
  const id = randomUUID();
  await db.insert(pendingRequestsTable).values({
    id,
    ownerId: FIXTURE_IDS.ownerId,
    leadDogId: FIXTURE_IDS.dog1Id,
    category: 'private-lesson',
    status: args.status as 'submitted',
    ...(args.submittedAt !== undefined ? { submittedAt: args.submittedAt } : {}),
  });
  await db
    .insert(pendingRequestDogsTable)
    .values([{ requestId: id, dogId: FIXTURE_IDS.dog1Id, isLead: true }]);
  await db
    .insert(pendingRequestPreferredDatesTable)
    .values([{ requestId: id, ordinal: 1, preferredAt: PREFERRED_1 }]);
  return id;
}

test(
  'GET /staff/requests?status=submitted — staff sees a submitted request with the §B wire shape',
  SKIP_WHEN_NO_DB,
  async () => {
    const id = await seedSubmittedRequest({ category: 'private-lesson' });
    const { app } = requestsApp(FIXTURE_STAFF_PRINCIPAL);
    const res = await getStaffRequests({ app, status: 'submitted' });
    assert.equal(res.statusCode, 200, res.body);
    const rows = res.json() as {
      id: string;
      category: string;
      status: string;
      dog_id: string;
      preferred_dates: string[];
    }[];
    const mine = rows.find((r) => r.id === id);
    assert.ok(mine, 'seeded submitted request is present in the staff queue');
    assert.equal(mine.category, 'private-lesson');
    assert.equal(mine.status, 'submitted');
    assert.equal(mine.dog_id, FIXTURE_IDS.dog1Id);
    assert.ok(mine.preferred_dates.length >= 1, 'preferred_dates denormalized onto the wire');
  },
);

test(
  'GET /staff/requests?status=submitted — excludes non-submitted rows',
  SKIP_WHEN_NO_DB,
  async () => {
    const submittedId = await seedRequestRow({ status: 'submitted' });
    const convertedId = await seedRequestRow({ status: 'converted' });
    const { app } = requestsApp(FIXTURE_STAFF_PRINCIPAL);
    const res = await getStaffRequests({ app, status: 'submitted' });
    assert.equal(res.statusCode, 200, res.body);
    const ids = (res.json() as { id: string }[]).map((r) => r.id);
    assert.ok(ids.includes(submittedId), 'submitted request present');
    assert.ok(!ids.includes(convertedId), 'converted request filtered out by status=submitted');
  },
);

test(
  'GET /staff/requests — no status filter returns all live states',
  SKIP_WHEN_NO_DB,
  async () => {
    const submittedId = await seedRequestRow({ status: 'submitted' });
    const convertedId = await seedRequestRow({ status: 'converted' });
    const { app } = requestsApp(FIXTURE_STAFF_PRINCIPAL);
    const res = await getStaffRequests({ app });
    assert.equal(res.statusCode, 200, res.body);
    const ids = (res.json() as { id: string }[]).map((r) => r.id);
    assert.ok(ids.includes(submittedId), 'submitted present without a filter');
    assert.ok(ids.includes(convertedId), 'converted present without a filter');
  },
);

test('GET /staff/requests — newest submitted_at first', SKIP_WHEN_NO_DB, async () => {
  const olderId = await seedRequestRow({
    status: 'submitted',
    submittedAt: '2026-05-01T12:00:00Z',
  });
  const newerId = await seedRequestRow({
    status: 'submitted',
    submittedAt: '2026-05-02T12:00:00Z',
  });
  const { app } = requestsApp(FIXTURE_STAFF_PRINCIPAL);
  const res = await getStaffRequests({ app, status: 'submitted' });
  assert.equal(res.statusCode, 200, res.body);
  const ids = (res.json() as { id: string }[]).map((r) => r.id);
  assert.ok(ids.indexOf(newerId) < ids.indexOf(olderId), 'newer request sorts ahead of older');
});

test('GET /staff/requests — owner principal → 403', SKIP_WHEN_NO_DB, async () => {
  const { app } = requestsApp(); // owner
  const res = await getStaffRequests({ app, status: 'submitted' });
  assert.equal(res.statusCode, 403, res.body);
});

test(
  "GET /staff/requests — cross-owner: staff sees a different owner's request",
  SKIP_WHEN_NO_DB,
  async () => {
    const owner2Id = randomUUID();
    const dog2bId = randomUUID();
    const requestId = randomUUID();
    try {
      await db.insert(ownersTable).values({
        id: owner2Id,
        supabaseUid: randomUUID(),
        name: 'Second Owner',
        email: `owner2-${owner2Id}@example.com`,
        phone: '555-0003',
        location: 'fayetteville',
        avatarImagePath: '',
        emergencyName: 'EC',
        emergencyRelationship: 'friend',
        emergencyPhone: '555-0004',
        pushNotificationsEnabled: true,
        pushNotificationCategories: { booking: true, message: true },
        emailNotificationsEnabled: true,
        emailNotificationCategories: { booking: true, message: true },
      });
      await db.insert(dogsTable).values({
        id: dog2bId,
        ownerId: owner2Id,
        name: 'Cross Dog',
        breed: 'Mixed',
        birthdate: '2022-01-01',
        specialNotes: '',
        evaluationStatus: 'passed',
        evaluationDate: '2024-01-01T15:00:00Z',
        profileImagePath: null,
      });
      await db.insert(pendingRequestsTable).values({
        id: requestId,
        ownerId: owner2Id,
        leadDogId: dog2bId,
        category: 'private-lesson',
        status: 'submitted',
      });
      await db
        .insert(pendingRequestDogsTable)
        .values([{ requestId, dogId: dog2bId, isLead: true }]);
      await db
        .insert(pendingRequestPreferredDatesTable)
        .values([{ requestId, ordinal: 1, preferredAt: PREFERRED_1 }]);

      const { app } = requestsApp(FIXTURE_STAFF_PRINCIPAL);
      const res = await getStaffRequests({ app, status: 'submitted' });
      assert.equal(res.statusCode, 200, res.body);
      const ids = (res.json() as { id: string }[]).map((r) => r.id);
      assert.ok(ids.includes(requestId), 'staff queue spans owners (cross-owner read)');
    } finally {
      // Teardown wipes by the fixture owner only — clean up owner2's rows
      // here (reverse FK order) so they don't bleed into later tests.
      await db
        .delete(pendingRequestPreferredDatesTable)
        .where(eq(pendingRequestPreferredDatesTable.requestId, requestId));
      await db
        .delete(pendingRequestDogsTable)
        .where(eq(pendingRequestDogsTable.requestId, requestId));
      await db.delete(pendingRequestsTable).where(eq(pendingRequestsTable.id, requestId));
      await db.delete(dogsTable).where(eq(dogsTable.id, dog2bId));
      await db.delete(ownersTable).where(eq(ownersTable.id, owner2Id));
    }
  },
);

// Suppress unused-import lint warnings — these tables are referenced
// by the schema helpers but not directly by the assertions above.
void notificationDogsTable;
void pendingRequestPreferredDatesTable;
void inArray;

// ──────────────────────────────────────────────────────────────────────────
// Her #45 (wire 9.3.0-pre.2; designs/private-lesson-where.md §4.1 B1-B4, B9): where a
// private lesson happens, sent with the request and edited while it waits.
// ──────────────────────────────────────────────────────────────────────────

/** A private-lesson body for Waffles, with whatever the case adds. */
function lessonBody(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    category: 'private-lesson',
    lead_dog_id: FIXTURE_IDS.dog1Id,
    preferred_dates: [PREFERRED_1, PREFERRED_2],
    ...extra,
  };
}

/** Live requests of the fixture owner: a refused POST writes none. */
async function liveRequestCount(): Promise<number> {
  const rows = await db
    .select({ id: pendingRequestsTable.id })
    .from(pendingRequestsTable)
    .where(eq(pendingRequestsTable.ownerId, FIXTURE_IDS.ownerId));
  return rows.length;
}

test(
  'B1 #45: a private-lesson POST with an address → 201; parts trimmed, a blank or zero-width line2 stored as none; GET /requests/:id the same',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app } = requestsApp();
    for (const line2 of ['   ', '\u200b']) {
      const res = await postRequest({
        app,
        idempotencyKey: `b1-${randomUUID()}`,
        payload: lessonBody({
          lesson_setting: 'public',
          lesson_address: {
            line1: '  Wilson Park ',
            line2,
            city: 'Fayetteville ',
            state: ' AR',
            zip: '72701  ',
          },
        }),
      });
      assert.equal(res.statusCode, 201, res.body);
      const body = res.json() as { id: string; lesson_setting?: string; lesson_address?: unknown };
      const expected = { line1: 'Wilson Park', city: 'Fayetteville', state: 'AR', zip: '72701' };
      assert.equal(body.lesson_setting, 'public');
      assert.deepEqual(body.lesson_address, expected, `line2 ${JSON.stringify(line2)}`);
      assert.deepEqual(await addressColumnsOf('pending_requests', body.id), {
        ...expected,
        line2: null,
      });
      const read = await app.inject({ method: 'GET', url: `/requests/${body.id}` });
      assert.equal(read.statusCode, 200, read.body);
      assert.deepEqual((read.json() as { lesson_address?: unknown }).lesson_address, expected);
    }
    const withLine2 = await postRequest({
      app,
      idempotencyKey: `b1-l2-${randomUUID()}`,
      payload: lessonBody({ lesson_setting: 'public', lesson_address: WILSON_PARK }),
    });
    assert.equal(withLine2.statusCode, 201, withLine2.body);
    assert.deepEqual((withLine2.json() as { lesson_address?: unknown }).lesson_address, WILSON_PARK);
  },
);

test(
  'B2 #45: an address part with no visible character → 422; a missing key, a key it does not know (a map pin) or a part over 200 characters as sent → 400; nothing written',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app } = requestsApp();
    const before = await liveRequestCount();
    const cases: [string, Record<string, unknown>, number][] = [
      ['a blank city', { ...WILSON_PARK, city: '   ' }, 422],
      ['a zero-width zip', { ...WILSON_PARK, zip: '\u200b' }, 422],
      ['no state key', { line1: 'Wilson Park', city: 'Fayetteville', zip: '72701' }, 400],
      // The strict parse (wire: "no map"), the Fable seat's r1 L3: extras are refused, never dropped.
      ['a map pin inside it', { ...WILSON_PARK, lat: 36.0627, lng: -94.1606, place_id: 'b2-pin' }, 400],
      ['a 201-character line1', { ...WILSON_PARK, line1: 'x'.repeat(201) }, 400],
      ['200 characters and a trailing space', { ...WILSON_PARK, line1: `${'x'.repeat(200)} ` }, 400],
    ];
    for (const [name, address, status] of cases) {
      const res = await postRequest({
        app,
        idempotencyKey: `b2-${randomUUID()}`,
        payload: lessonBody({ lesson_setting: 'public', lesson_address: address }),
      });
      assert.equal(res.statusCode, status, `${name}: ${res.body}`);
      if (status === 422) {
        assert.equal(
          (res.json() as { error: { code: string } }).error.code,
          'invalid_payload',
          name,
        );
      }
    }
    // 200 characters exactly is the cap, and it is accepted.
    const atCap = await postRequest({
      app,
      idempotencyKey: `b2-cap-${randomUUID()}`,
      payload: lessonBody({
        lesson_setting: 'public',
        lesson_address: { ...WILSON_PARK, line1: 'x'.repeat(200) },
      }),
    });
    assert.equal(atCap.statusCode, 201, atCap.body);
    assert.equal(await liveRequestCount(), before + 1, 'a refused POST wrote a row');
  },
);

test(
  'B3 #45: the address on a board-and-train or boarding POST → 422; on a private-lesson POST without lesson_setting → 422',
  SKIP_WHEN_NO_DB,
  async () => {
    await clearOpenRequestsForDogs([FIXTURE_IDS.dog1Id]);
    const { app } = requestsApp();
    const before = await liveRequestCount();
    const bodies: [string, Record<string, unknown>][] = [
      [
        'board-and-train',
        {
          category: 'board-and-train',
          lead_dog_id: FIXTURE_IDS.dog1Id,
          preferred_dates: [PREFERRED_1],
          length_weeks: 2,
          lesson_address: WILSON_PARK,
        },
      ],
      [
        'boarding',
        {
          category: 'boarding',
          lead_dog_id: FIXTURE_IDS.dog1Id,
          preferred_dates: [PREFERRED_1],
          lesson_address: WILSON_PARK,
        },
      ],
      ['a lesson with no setting', lessonBody({ lesson_address: WILSON_PARK })],
    ];
    for (const [name, payload] of bodies) {
      const res = await postRequest({ app, idempotencyKey: `b3-${randomUUID()}`, payload });
      assert.equal(res.statusCode, 422, `${name}: ${res.body}`);
      assert.equal((res.json() as { error: { code: string } }).error.code, 'invalid_payload');
    }
    assert.equal(await liveRequestCount(), before, 'a refused POST wrote a row');
  },
);

test(
  'B4 #45: PATCH replaces the address while submitted; a null setting clears both; a different setting alone clears the address; the same setting keeps it; no setting anywhere → 422; after the approve → 409',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app } = requestsApp();
    const sent = await postRequest({
      app,
      idempotencyKey: `b4-${randomUUID()}`,
      payload: lessonBody({ lesson_setting: 'home', lesson_address: DICKSON_APT_5 }),
    });
    assert.equal(sent.statusCode, 201, sent.body);
    const id = (sent.json() as { id: string }).id;
    type Wire = { lesson_setting?: string; lesson_address?: unknown };
    const patch = async (payload: Record<string, unknown>) =>
      patchRequest({ app, id, payload, idempotencyKey: `b4-${randomUUID()}` });

    // Replace the whole address.
    const moved = await patch({ lesson_address: WILSON_PARK, lesson_setting: 'public' });
    assert.equal(moved.statusCode, 200, moved.body);
    assert.deepEqual((moved.json() as Wire).lesson_address, WILSON_PARK);
    assert.deepEqual(await addressColumnsOf('pending_requests', id), columnsOf(WILSON_PARK));

    // The same setting again, alone: the address stays.
    const same = await patch({ lesson_setting: 'public' });
    assert.equal(same.statusCode, 200, same.body);
    assert.deepEqual((same.json() as Wire).lesson_address, WILSON_PARK);

    // A different setting, alone: no request carries one setting's place under the other's name.
    const flipped = await patch({ lesson_setting: 'home' });
    assert.equal(flipped.statusCode, 200, flipped.body);
    assert.equal((flipped.json() as Wire).lesson_setting, 'home');
    assert.equal('lesson_address' in (flipped.json() as Wire), false, flipped.body);
    assert.deepEqual(await addressColumnsOf('pending_requests', id), {
      line1: null,
      line2: null,
      city: null,
      state: null,
      zip: null,
    });

    // An address again, then a null setting: both go, and a re-read says so.
    assert.equal((await patch({ lesson_address: DICKSON_APT_5 })).statusCode, 200);
    const cleared = await patch({ lesson_setting: null });
    assert.equal(cleared.statusCode, 200, cleared.body);
    const reread = await app.inject({ method: 'GET', url: `/requests/${id}` });
    assert.equal(reread.statusCode, 200, reread.body);
    assert.equal('lesson_setting' in (reread.json() as Wire), false, reread.body);
    assert.equal('lesson_address' in (reread.json() as Wire), false, reread.body);

    // No setting on the row and none in the body: 422, and nothing written.
    const orphan = await patch({ lesson_address: WILSON_PARK });
    assert.equal(orphan.statusCode, 422, orphan.body);
    const orphanNull = await patch({ lesson_address: WILSON_PARK, lesson_setting: null });
    assert.equal(orphanNull.statusCode, 422, orphanNull.body);
    assert.equal((await addressColumnsOf('pending_requests', id)).line1, null);

    // After the approve the request is closed to edits, as today.
    assert.equal((await patch({ lesson_setting: 'home', lesson_address: DICKSON_APT_5 })).statusCode, 200);
    const staff = requestsApp(FIXTURE_STAFF_PRINCIPAL);
    const approved = await approveRequest({
      app: staff.app,
      id,
      idempotencyKey: `b4-approve-${randomUUID()}`,
      payload: LESSON_APPROVAL,
    });
    assert.equal(approved.statusCode, 200, approved.body);
    const late = await patch({ lesson_address: WILSON_PARK });
    assert.equal(late.statusCode, 409, late.body);
  },
);

test(
  'B4 #45: the address on a board-and-train or boarding PATCH → 422',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app } = requestsApp();
    for (const category of ['board-and-train', 'boarding'] as const) {
      const id = await seedSubmittedRequest({
        category,
        ...(category === 'board-and-train' ? { lengthWeeks: 2 } : {}),
      });
      const res = await patchRequest({
        app,
        id,
        payload: { lesson_address: WILSON_PARK },
        idempotencyKey: `b4-cat-${randomUUID()}`,
      });
      assert.equal(res.statusCode, 422, `${category}: ${res.body}`);
    }
  },
);

test(
  'B9 #45, the additive claim: a private-lesson POST with lesson_setting and no address → 201 with no lesson_address, as on 9.3.0-pre.1',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app } = requestsApp();
    const res = await postRequest({
      app,
      idempotencyKey: `b9-${randomUUID()}`,
      payload: lessonBody({ lesson_setting: 'home' }),
    });
    assert.equal(res.statusCode, 201, res.body);
    const body = res.json() as { id: string; lesson_setting?: string };
    assert.equal(body.lesson_setting, 'home');
    assert.equal('lesson_address' in body, false, res.body);
  },
);

// ──────────────────────────────────────────────────────────────────────────
// O-REQ-EDIT-ORDER (wire 9.3.0-pre.19; designs/req-edit-order.md §4, pins B7 and B9)
// ──────────────────────────────────────────────────────────────────────────

/** The error envelope of a refusal. */
const errorOf = (res: { body: string }) =>
  (JSON.parse(res.body) as { error: { code: string; message: string; details?: unknown } }).error;

async function suggestLesson(id: string, payload: Record<string, unknown>) {
  return requestsApp(FIXTURE_STAFF_PRINCIPAL).app.inject({
    method: 'POST',
    url: `/staff/requests/${id}/counter`,
    headers: { 'idempotency-key': `pr-counter-${randomUUID()}` },
    payload: {
      scheduled_at: APPROVE_SCHEDULED_AT,
      location: 'fayetteville',
      trainer_staff_id: FIXTURE_IDS.staffRachelId,
      ...payload,
    },
  });
}

/** The approve of one of her times, opened at revision 0, is 409 `stale_revision` and books nothing. */
async function staleApproveBooksNothing(id: string, details: Record<string, unknown>): Promise<void> {
  const bookingIds = async () =>
    (await db.select({ id: bookingsTable.id }).from(bookingsTable)).map((b) => b.id).sort();
  const before = await bookingIds();
  const res = await approveRequest({
    app: requestsApp(FIXTURE_STAFF_PRINCIPAL).app,
    id,
    idempotencyKey: `pr-stale-${randomUUID()}`,
    payload: { ...LESSON_APPROVAL, revision: 0 },
  });
  assert.equal(res.statusCode, 409, res.body);
  assert.deepEqual(errorOf(res), {
    code: 'stale_revision',
    message: 'This request changed after you opened it, so nothing was done. Read it again.',
    details: { kind: 'request_changed', ...details },
  });
  assert.deepEqual(await bookingIds(), before, 'a stale approve booked');
}

test('edit order B7: she adds a note while the approve is open → 409 stale_revision, nothing booked', SKIP_WHEN_NO_DB, async () => {
  const id = await seedSubmittedRequest({ category: 'private-lesson' });
  const edit = await patchRequest({
    app: requestsApp().app,
    id,
    idempotencyKey: `pr-note-${randomUUID()}`,
    payload: { notes: { joint: 'Waffles lunges at bikes' } },
  });
  assert.equal(edit.statusCode, 200, edit.body);
  await staleApproveBooksNothing(id, {
    revision: (edit.json() as { revision: number }).revision,
    status: 'submitted',
  });
});

test('edit order B7 case 2: another desk suggests a time while the approve is open → stale_revision, not the state conflict', SKIP_WHEN_NO_DB, async () => {
  const id = await seedSubmittedRequest({ category: 'private-lesson' });
  const suggested = await suggestLesson(id, {});
  assert.equal(suggested.statusCode, 200, suggested.body);
  await staleApproveBooksNothing(id, { revision: 1, status: 'approved-awaiting-payment' });
});

/** Tue 19 May 2026, 11:55 AM Chicago, five minutes before the fixture clock, with its offset. */
const JUST_PASSED = '2026-05-19T11:55:00-05:00';
const JUST_PASSED_UTC = '2026-05-19T16:55:00.000Z';

/** 422 `invalid_payload` + `DatePassedDetails`, whole. */
function datePassed(
  res: { statusCode: number; body: string },
  message: string,
  details: Record<string, unknown>,
): void {
  assert.equal(res.statusCode, 422, res.body);
  assert.deepEqual(errorOf(res), {
    code: 'invalid_payload',
    message,
    details: { kind: 'date_passed', ...details },
  });
}

for (const [where, suggested] of [
  ['on New', false],
  ['on a suggestion (the Ask road)', true],
] as const) {
  test(`edit order B9: her PATCH with a passed time names which, ${where}`, SKIP_WHEN_NO_DB, async () => {
    const id = await seedSubmittedRequest({ category: 'private-lesson' });
    if (suggested) assert.equal((await suggestLesson(id, {})).statusCode, 200);
    for (const [index, dates] of [
      [0, [JUST_PASSED, PREFERRED_1, PREFERRED_2]],
      [2, [PREFERRED_1, PREFERRED_2, JUST_PASSED]],
    ] as const) {
      const res = await patchRequest({
        app: requestsApp().app,
        id,
        idempotencyKey: `pr-passed-${randomUUID()}`,
        payload: { preferred_dates: dates },
      });
      datePassed(res, `preferred_dates entry ${JUST_PASSED} is in the past`, {
        field: 'preferred_dates',
        index,
        at: JUST_PASSED_UTC,
      });
    }
  });
}

test('edit order B9: her send, the suggestion and the approve carry the passed date too', SKIP_WHEN_NO_DB, async () => {
  await clearOpenRequestsForDogs([FIXTURE_IDS.dog1Id]);
  datePassed(
    await postRequest({
      app: requestsApp().app,
      idempotencyKey: `pr-send-passed-${randomUUID()}`,
      payload: {
        category: 'private-lesson',
        lead_dog_id: FIXTURE_IDS.dog1Id,
        preferred_dates: [PREFERRED_1, JUST_PASSED],
      },
    }),
    `preferred_dates entry ${JUST_PASSED} is in the past`,
    { field: 'preferred_dates', index: 1, at: JUST_PASSED_UTC },
  );

  const lesson = await seedSubmittedRequest({ category: 'private-lesson' });
  datePassed(
    await suggestLesson(lesson, { scheduled_at: JUST_PASSED }),
    `scheduled_at ${JUST_PASSED} is in the past`,
    { field: 'scheduled_at', at: JUST_PASSED_UTC },
  );
  // Her own first time and start, passed since she sent them.
  const stay = await seedSubmittedRequest({ category: 'board-and-train', lengthWeeks: 2 });
  await db
    .update(pendingRequestPreferredDatesTable)
    .set({ preferredAt: JUST_PASSED_UTC })
    .where(
      and(
        inArray(pendingRequestPreferredDatesTable.requestId, [lesson, stay]),
        eq(pendingRequestPreferredDatesTable.ordinal, 1),
      ),
    );
  for (const [id, field, payload] of [
    [lesson, 'scheduled_at', { ...LESSON_APPROVAL, scheduled_at: JUST_PASSED }],
    [
      stay,
      'dropoff_at',
      { dropoff_at: JUST_PASSED, pickup_at: APPROVE_PICKUP_AT, trainer_staff_id: FIXTURE_IDS.staffRachelId },
    ],
  ] as const) {
    datePassed(
      await approveRequest({
        app: requestsApp(FIXTURE_STAFF_PRINCIPAL).app,
        id,
        idempotencyKey: `pr-approve-passed-${randomUUID()}`,
        payload,
      }),
      `${field} ${JUST_PASSED_UTC} has already passed; approve a time still ahead`,
      { field, at: JUST_PASSED_UTC },
    );
  }
});

test('edit order B9: the two staff books carry it too: a drop-off, and a lesson, five minutes gone', SKIP_WHEN_NO_DB, async () => {
  const { app } = staffServiceApp();
  datePassed(
    await postBoardTrain(app, FAMILY_A, {
      dog_id: FIXTURE_IDS.dog1Id,
      dropoff_at: JUST_PASSED,
      pickup_at: APPROVE_PICKUP_AT,
      trainer_staff_id: TRAINER_A,
    }),
    `dropoff_at ${JUST_PASSED} is in the past`,
    { field: 'dropoff_at', at: JUST_PASSED_UTC },
  );
  datePassed(
    await postLesson(app, FAMILY_A, staffLessonBody({ scheduled_at: JUST_PASSED })),
    `scheduled_at ${JUST_PASSED} is in the past`,
    { field: 'scheduled_at', at: JUST_PASSED_UTC },
  );
});
