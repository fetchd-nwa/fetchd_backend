import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, test } from 'node:test';
import type { PendingRequestWire } from '../../src/contracts/wire.js';
import { registerRequestsRoute } from '../../src/routes/requests.js';
import { FIXTURE_IDS, FIXTURE_TODAY } from './_fixture.js';
import {
  FIXTURE_OWNER_PRINCIPAL,
  FIXTURE_STAFF_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  loadSnapshot,
  makeContractApp,
  registerFixtureHooks,
  registerRequestServicesOn,
} from './_harness.js';
import { waitForBlockedBackends } from './_poolFixture.js';
import * as rs from './_requestServices.js';
import { eq, inArray, sql } from 'drizzle-orm';
import { db } from '../../src/db/client.js';
import { withTransaction } from '../../src/db/tx.js';
import { bookingDogs, bookings, pendingRequests } from '../../src/db/schema/schema.js';
import { plantFamily, removeFamilies } from './_harness.js';
import { partsOf, plantAddress, type LessonAddress } from './_lessonAddress.js';

registerFixtureHooks();

test(
  'GET /requests returns both fixture requests, newest-submitted first (R1 multi-dog + R8 structured focus on the wire)',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
    registerRequestsRoute(app, { authenticate });

    const res = await app.inject({ method: 'GET', url: '/requests' });
    if (res.statusCode !== 200) {
      throw new Error(`/requests returned ${res.statusCode}: ${res.body}`);
    }
    assert.deepStrictEqual(res.json(), loadSnapshot('requests-list'));
  },
);

test(
  'GET /requests?status=submitted filters down to the submitted fixture request',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
    registerRequestsRoute(app, { authenticate });

    const res = await app.inject({ method: 'GET', url: '/requests?status=submitted' });
    if (res.statusCode !== 200) {
      throw new Error(`/requests?status=submitted returned ${res.statusCode}: ${res.body}`);
    }
    assert.deepStrictEqual(res.json(), loadSnapshot('requests-submitted'));
  },
);

test(
  'GET /requests?status=converted filters down to the converted fixture request (with approved_at + converted_booking_id, NO notes, focus emits {})',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
    registerRequestsRoute(app, { authenticate });

    const res = await app.inject({ method: 'GET', url: '/requests?status=converted' });
    if (res.statusCode !== 200) {
      throw new Error(`/requests?status=converted returned ${res.statusCode}: ${res.body}`);
    }
    assert.deepStrictEqual(res.json(), loadSnapshot('requests-converted'));
  },
);

test(
  'GET /requests?status=cancelled returns an empty array (no cancelled requests in fixture)',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
    registerRequestsRoute(app, { authenticate });

    const res = await app.inject({ method: 'GET', url: '/requests?status=cancelled' });
    if (res.statusCode !== 200) {
      throw new Error(`/requests?status=cancelled returned ${res.statusCode}: ${res.body}`);
    }
    assert.deepStrictEqual(res.json(), []);
  },
);

test(
  'GET /requests/:id (submitted private-lesson, multi-dog) emits every optional key',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
    registerRequestsRoute(app, { authenticate });

    const res = await app.inject({
      method: 'GET',
      url: `/requests/${FIXTURE_IDS.pendingRequest1Id}`,
    });
    if (res.statusCode !== 200) {
      throw new Error(`/requests/:id returned ${res.statusCode}: ${res.body}`);
    }
    assert.deepStrictEqual(res.json(), loadSnapshot('request-1'));
  },
);

test(
  'GET /requests/:id (converted board-and-train, single-dog) emits length_weeks + approval keys + omits notes + emits focus:{}',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
    registerRequestsRoute(app, { authenticate });

    const res = await app.inject({
      method: 'GET',
      url: `/requests/${FIXTURE_IDS.pendingRequest2Id}`,
    });
    if (res.statusCode !== 200) {
      throw new Error(`/requests/:id returned ${res.statusCode}: ${res.body}`);
    }
    assert.deepStrictEqual(res.json(), loadSnapshot('request-2'));
  },
);

test(
  'GET /requests/:id for a non-existent request returns 404 not_found',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
    registerRequestsRoute(app, { authenticate });

    const res = await app.inject({
      method: 'GET',
      url: '/requests/00000000-0000-4000-8000-000000000000',
    });
    assert.equal(res.statusCode, 404);
    const body = res.json() as { error?: { code?: string } };
    assert.equal(body.error?.code, 'not_found');
  },
);

test(
  'GET /requests as a staff principal returns an empty list (owner-only resource)',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app, authenticate } = makeContractApp(FIXTURE_STAFF_PRINCIPAL);
    registerRequestsRoute(app, { authenticate });

    const res = await app.inject({ method: 'GET', url: '/requests' });
    if (res.statusCode !== 200) {
      throw new Error(`/requests (staff) returned ${res.statusCode}: ${res.body}`);
    }
    assert.deepStrictEqual(res.json(), []);
  },
);

test(
  'GET /requests/:id as a staff principal returns 404 not_found (no id enumeration)',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app, authenticate } = makeContractApp(FIXTURE_STAFF_PRINCIPAL);
    registerRequestsRoute(app, { authenticate });

    const res = await app.inject({
      method: 'GET',
      url: `/requests/${FIXTURE_IDS.pendingRequest1Id}`,
    });
    assert.equal(res.statusCode, 404);
    const body = res.json() as { error?: { code?: string } };
    assert.equal(body.error?.code, 'not_found');
  },
);

test(
  'GET /requests?status=<invalid enum value> returns 400 bad_request',
  SKIP_WHEN_NO_DB,
  async () => {
    const { app, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
    registerRequestsRoute(app, { authenticate });

    const res = await app.inject({ method: 'GET', url: '/requests?status=draft' });
    assert.equal(res.statusCode, 400);
    const body = res.json() as { error?: { code?: string } };
    assert.equal(body.error?.code, 'bad_request');
  },
);

test('GET /requests/<malformed id> returns 400 bad_request', SKIP_WHEN_NO_DB, async () => {
  const { app, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
  registerRequestsRoute(app, { authenticate });

  const res = await app.inject({ method: 'GET', url: '/requests/not-a-uuid' });
  assert.equal(res.statusCode, 400);
  const body = res.json() as { error?: { code?: string } };
  assert.equal(body.error?.code, 'bad_request');
});

// ── 9.3.0-pre.3 (her #55 and #103): her edit of a suggestion, and who closed a request ───────

describe('#103 S1: her edit of a suggestion, and who closed a request', () => {
  registerRequestServicesOn();
  afterEach(rs.clearRequestServiceRows);

  test('her edit of a suggested lesson saves, drops every part of the suggestion, and waits for the school again', SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({ category: 'private-lesson', lessonSetting: 'home' });
    rs.answered(
      await rs.counterLesson(id, { lesson_address: rs.WILSON_PARK, notes: 'Bring treats.' }),
    );
    const wire = rs.answered(
      await rs.movesNothing(() =>
        rs.editRequest(id, { preferred_dates: [rs.LESSON_TIMES[2]], notes: { joint: 'Sundays' } }),
      ),
    );
    assert.equal(wire.status, 'submitted');
    assert.deepEqual(wire.preferred_dates, [rs.LESSON_TIMES[2]]);
    assert.deepEqual(wire.notes, { joint: 'Sundays' });
    assert.equal(wire.lesson_setting, 'home');
    const row = (await rs.requestRow(id)) as Record<string, unknown>;
    const left = Object.entries(row).filter(
      ([key, value]) => /^(approved|countered|staffNote|closedBy)/.test(key) && value !== null,
    );
    assert.deepEqual(left, [], 'part of the suggestion is still on the row');
    // The school can answer again: accept her new time.
    assert.equal(rs.answered(await rs.approveLesson(id, { scheduled_at: rs.LESSON_TIMES[2] })).status, 'converted');
  });

  test('a suggested Board & Train takes her edit too; an approval of her own dates still refuses it', SKIP_WHEN_NO_DB, async () => {
    const suggested = await rs.plantRequest({ category: 'board-and-train' });
    rs.answered(await rs.counterBoardTrain(suggested));
    const wire = rs.answered(await rs.editRequest(suggested, { preferred_dates: [rs.BT_STARTS[1]] }));
    assert.equal(wire.status, 'submitted');
    assert.equal('approved_dropoff_at' in wire, false);

    const approved = await rs.plantRequest({ category: 'board-and-train' });
    rs.answered(await rs.approveBoardTrain(approved));
    const res = await rs.editRequest(approved, { preferred_dates: [rs.BT_STARTS[1]] });
    assert.equal(res.statusCode, 409, res.body);
    assert.equal((await rs.requestRow(approved))?.status, 'approved-awaiting-payment');
  });

  // Her app sends `{}` when she taps Resubmit with nothing changed (#45; code r1, Opus N1).
  test('an edit that names nothing changes nothing: a suggestion and its notice still wait', SKIP_WHEN_NO_DB, async () => {
    const queued = async (id: string) => (await rs.answersTold(id)).map((n) => [n.key, n.status]);
    for (const [category, suggest] of [
      ['private-lesson', rs.counterLesson],
      ['board-and-train', rs.counterBoardTrain],
    ] as const) {
      const id = await rs.plantRequest({ category });
      rs.answered(await suggest(id));
      const before = await rs.requestRow(id);
      const wire = rs.answered(await rs.movesNothing(() => rs.editRequest(id, {})));
      assert.equal(wire.status, 'approved-awaiting-payment');
      assert.equal(wire.countered_at, FIXTURE_TODAY.toISOString());
      assert.deepEqual(await rs.requestRow(id), before);
      assert.deepEqual(await queued(id), [[`staff-approve:${id}:1`, 'pending']]);
    }
    // A request nobody has answered: the same.
    const submitted = await rs.plantRequest({ category: 'boarding' });
    const before = await rs.requestRow(submitted);
    assert.equal(rs.answered(await rs.editRequest(submitted, {})).status, 'submitted');
    assert.deepEqual(await rs.requestRow(submitted), before);
    assert.deepEqual(await queued(submitted), []);
  });

  test('a value she sends back unchanged is still an edit', SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({ category: 'private-lesson' });
    rs.answered(await rs.counterLesson(id));
    const wire = rs.answered(await rs.editRequest(id, { preferred_dates: [...rs.LESSON_TIMES] }));
    assert.equal(wire.status, 'submitted');
    assert.equal('countered_at' in wire, false);
  });

  test('an edit the route refuses leaves the suggestion standing', SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({ category: 'private-lesson' });
    const { countered_at } = rs.answered(await rs.counterLesson(id));
    const before = await rs.requestRow(id);
    for (const payload of [{ preferred_dates: [rs.PAST_TIME] }, { length_weeks: 2 }]) {
      assert.equal((await rs.editRequest(id, payload)).statusCode, 422);
    }
    assert.deepEqual(await rs.requestRow(id), before);
    assert.equal((await rs.confirm(id, { payload: { countered_at } })).statusCode, 200);
  });

  test("closed_by and the school's note: a decline, a take-back, a withdrawal", SKIP_WHEN_NO_DB, async () => {
    const cases: [string, () => Promise<string>, string, string | undefined][] = [
      [
        'a decline with a reason',
        async () => {
          const id = await rs.plantRequest({ category: 'private-lesson' });
          rs.answered(await rs.deny(id, undefined, ' Fully booked then '));
          return id;
        },
        'school',
        'Fully booked then',
      ],
      [
        "a take-back with no reason: the suggestion's note is not its answer",
        async () => {
          const id = await rs.plantRequest({ category: 'private-lesson' });
          rs.answered(await rs.counterLesson(id, { notes: 'Bring treats.' }));
          rs.answered(await rs.deny(id));
          return id;
        },
        'school',
        undefined,
      ],
      [
        'she withdraws a suggestion',
        async () => {
          const id = await rs.plantRequest({ category: 'private-lesson' });
          rs.answered(await rs.counterLesson(id, { notes: 'Bring treats.' }));
          rs.answered(await rs.withdraw(id));
          return id;
        },
        'family',
        'Bring treats.',
      ],
      [
        'she withdraws an approved Board & Train',
        async () => {
          const id = await rs.plantRequest({ category: 'board-and-train' });
          rs.answered(await rs.approveBoardTrain(id));
          rs.answered(await rs.withdraw(id));
          return id;
        },
        'family',
        undefined,
      ],
    ];
    for (const [label, close, closedBy, note] of cases) {
      const id = await close();
      for (const [app, url] of [
        [rs.ownerApp(), '/requests'],
        [rs.staffApp(), '/staff/requests?status=cancelled'],
      ] as const) {
        const rows = (await app.inject({ method: 'GET', url })).json() as PendingRequestWire[];
        const row = rows.find((r) => r.id === id);
        assert.deepEqual([row?.status, row?.closed_by, row?.staff_note], ['cancelled', closedBy, note], `${label}: ${url}`);
      }
    }
  });

  // O-ANNOUNCE-FIXES S6 (designs/o-announce-fixes.md §9; main DECISIONS 1497): this was 200 with the
  // NUL dropped. The hook now refuses it before the handler, naming the field, and nothing moves.
  test('a decline whose reason holds a NUL is 400 naming reason, and the request is still open', SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({ category: 'private-lesson' });
    const before = await rs.requestRow(id);
    const res = await rs.deny(id, undefined, 'Full\0y booked');
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(rs.errorCode(res), 'bad_request');
    assert.equal(rs.errorMessage(res), 'invalid body: reason: must not hold a NUL character');
    assert.deepEqual(await rs.requestRow(id), before, 'nothing about the request moved');
    assert.equal(before?.status, 'submitted');
  });
});

// ── P49 (wire 9.0.0; design request-services-v1 §2.2 A4) ────────────────────
//
// A Board & Train is the two-week program, the one with a price, so `length_weeks` is 2
// (Zod still bounds 1..12: 3 is 422, 13 is 400). On a lesson or a Board & Train,
// `focus.staff_preference` is 'any' or a live staff id with a price (lesson) or Board &
// Train eligibility, as GET /trainers lists them; omitted or cleared means "anyone".

describe('P49: what a lesson or a Board & Train request may say', () => {
  registerRequestServicesOn();
  afterEach(rs.clearRequestServiceRows);

  const BT = {
    category: 'board-and-train',
    lead_dog_id: FIXTURE_IDS.dog1Id,
    preferred_dates: [rs.BT_STARTS[0]],
    length_weeks: 2,
  };
  const LESSON = {
    category: 'private-lesson',
    lead_dog_id: FIXTURE_IDS.dog1Id,
    additional_dog_ids: [FIXTURE_IDS.dog2Id],
    preferred_dates: [...rs.LESSON_TIMES],
  };
  const send = (payload: Record<string, unknown>) => rs.post(rs.ownerApp(), '/requests', payload);
  const edit = (id: string, payload: Record<string, unknown>) =>
    rs.ownerApp().inject({
      method: 'PATCH',
      url: `/requests/${id}`,
      headers: { 'idempotency-key': `p49-edit-${randomUUID()}` },
      payload,
    });
  const invalid = (res: { statusCode: number; body: string }) => {
    assert.equal(res.statusCode, 422, res.body);
    assert.equal(rs.errorCode(res), 'invalid_payload', res.body);
  };

  test('a Board & Train for 2 weeks → 201; 3 → 422; 13 → 400 (POST)', SKIP_WHEN_NO_DB, async () => {
    invalid(await send({ ...BT, length_weeks: 3 }));
    const zod = await send({ ...BT, length_weeks: 13 });
    assert.equal(zod.statusCode, 400, zod.body);
    const ok = await send(BT);
    assert.equal(ok.statusCode, 201, ok.body);
  });

  test('PATCH: a Board & Train to 3 weeks → 422, to null → 422, to 2 → 200', SKIP_WHEN_NO_DB, async () => {
    const id = await rs.plantRequest({ category: 'board-and-train' });
    invalid(await edit(id, { length_weeks: 3 }));
    invalid(await edit(id, { length_weeks: null }));
    const ok = await edit(id, { length_weeks: 2 });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal((await rs.requestRow(id))?.lengthWeeks, 2);
  });

  // Opus b1 F8: the edit keeps POST's rules for its category (wire.ts, PatchRequestsRequest),
  // so a lesson or a boarding request takes no length; clearing one (null) stays allowed.
  test('PATCH: length_weeks on a lesson or a boarding request → 422 in words, and nothing is stored', SKIP_WHEN_NO_DB, async () => {
    for (const category of ['private-lesson', 'boarding'] as const) {
      const id = await rs.plantRequest({ category });
      const res = await edit(id, { length_weeks: 2 });
      invalid(res);
      assert.equal(
        rs.errorMessage(res),
        `length_weeks is only valid for board-and-train requests, not ${category}`,
      );
      assert.equal((await rs.requestRow(id))?.lengthWeeks, null);
      const cleared = await edit(id, { length_weeks: null });
      assert.equal(cleared.statusCode, 200, cleared.body);
    }
  });

  test('a slug preference → 422 on POST (a lesson and a Board & Train)', SKIP_WHEN_NO_DB, async () => {
    invalid(await send({ ...LESSON, focus: { staff_preference: 'rachel' } }));
    invalid(await send({ ...BT, focus: { staff_preference: 'rachel' } }));
  });

  test('a slug preference → 422 on PATCH', SKIP_WHEN_NO_DB, async () => {
    const lesson = await rs.plantRequest({ category: 'private-lesson' });
    invalid(await edit(lesson, { focus: { staff_preference: 'rachel' } }));
    const bt = await rs.plantRequest({ category: 'board-and-train' });
    invalid(await edit(bt, { focus: { staff_preference: 'rachel' } }));
  });

  test(
    'a lesson names a priced trainer; a Board & Train an eligible one; an unpriced, ineligible, expired or unknown id → 422',
    SKIP_WHEN_NO_DB,
    async () => {
      invalid(await send({ ...LESSON, focus: { staff_preference: FIXTURE_IDS.staffDonavanId } }));
      invalid(await send({ ...BT, focus: { staff_preference: FIXTURE_IDS.staffAmberId } }));
      invalid(await send({ ...LESSON, focus: { staff_preference: randomUUID() } }));
      await rs.withStaff(FIXTURE_IDS.staffShanthiId, { expiredAt: '2026-05-18T12:00:00.000Z' }, async () => {
        invalid(await send({ ...LESSON, focus: { staff_preference: FIXTURE_IDS.staffShanthiId } }));
      });
      await rs.withStaff(FIXTURE_IDS.staffRachelId, { boardTrainEligible: false }, async () => {
        invalid(await send({ ...BT, focus: { staff_preference: FIXTURE_IDS.staffRachelId } }));
      });

      const lesson = await send({ ...LESSON, focus: { staff_preference: FIXTURE_IDS.staffRachelId } });
      assert.equal(lesson.statusCode, 201, lesson.body);
      const bt = await send({ ...BT, focus: { staff_preference: FIXTURE_IDS.staffShanthiId.toUpperCase() } });
      assert.equal(bt.statusCode, 201, bt.body);
      assert.equal(
        (bt.json() as { focus: { staff_preference?: string } }).focus.staff_preference,
        FIXTURE_IDS.staffShanthiId,
        'a staff id is stored as the staff row spells it',
      );
    },
  );

  test("'any', an omitted preference and a cleared one all mean anyone", SKIP_WHEN_NO_DB, async () => {
    const any = await send({ ...LESSON, focus: { staff_preference: 'any' } });
    assert.equal(any.statusCode, 201, any.body);
    const none = await send(LESSON);
    assert.equal(none.statusCode, 201, none.body);
    const id = await rs.plantRequest({
      category: 'board-and-train',
      staffPreference: FIXTURE_IDS.staffRachelId,
    });
    const cleared = await edit(id, { focus: null });
    assert.equal(cleared.statusCode, 200, cleared.body);
    const emptied = await edit(id, { focus: { staff_preference: '' } });
    assert.equal(emptied.statusCode, 200, emptied.body);
    assert.equal((await rs.requestRow(id))?.staffPreference, null);
  });

  test(
    "her edit racing a staff approve takes the request's row lock: it waits, then loses with 409, and edits nothing (Fable r2 M1)",
    SKIP_WHEN_NO_DB,
    async () => {
      const id = await rs.plantRequest({ category: 'private-lesson' });
      // The approve, held mid-transaction on another connection: it has locked the row and
      // converted it, and has not committed.
      const held = await rs.holdRequestLock(
        id,
        "UPDATE pending_requests SET status = 'converted' WHERE id = $1",
      );
      const answers: Promise<{ statusCode: number; body: string }>[] = [];
      try {
        answers.push(edit(id, { notes: { joint: 'written after the approve' } }));
        await waitForBlockedBackends(1);
        await held.release();
        const res = await (answers[0] as Promise<{ statusCode: number; body: string }>);
        assert.equal(res.statusCode, 409, res.body);
        assert.equal(rs.errorCode(res), 'conflict');
      } finally {
        await held.release();
        await Promise.allSettled(answers);
      }
      const row = await rs.requestRow(id);
      assert.equal(row?.status, 'converted');
      assert.equal(row?.notesJoint, null, 'the edit landed on an approved request');
    },
  );

  test('boarding keeps its free-text preference', SKIP_WHEN_NO_DB, async () => {
    const res = await send({
      category: 'boarding',
      lead_dog_id: FIXTURE_IDS.dog1Id,
      preferred_dates: [rs.BT_STARTS[0]],
      focus: { staff_preference: 'rachel' },
    });
    assert.equal(res.statusCode, 201, res.body);
  });
});

// ── Her #45 (wire 9.3.0-pre.2; designs/private-lesson-where.md §4.1 B6a): families apart ──

/** A's lesson place: five strings no other row of the suite holds. */
const FAMILY_A_PLACE: LessonAddress = {
  line1: '9 Familia Apart Rd',
  line2: 'Suite FAMILY-A',
  city: 'Apartville',
  state: 'QQ',
  zip: '00099',
};

test(
  "B6a #45: family B reads none of A's lesson address: A's request is 404 to her, her own lists hold none of A's five strings, and an owner token is 403 on both staff reads",
  SKIP_WHEN_NO_DB,
  async () => {
    // A (the fixture family): a waiting lesson request and a booked lesson, each with a place.
    const aRequest = await rs.plantRequest({ category: 'private-lesson' });
    await plantAddress('pending_requests', aRequest, FAMILY_A_PLACE, 'public');
    const aBooking = await rs.plantBooking({
      category: 'private-lesson',
      dogIds: [FIXTURE_IDS.dog1Id],
      scheduledAt: rs.LESSON_TIMES[0],
    });
    await plantAddress('bookings', aBooking, FAMILY_A_PLACE, 'public');

    // B: one request and one booking of her own, so neither of her lists is empty.
    const b = await plantFamily('The Apartfamilies');
    const bRequest = await rs.plantRequest({
      category: 'private-lesson',
      ownerId: b.ownerId,
      dogIds: [b.dogId],
    });
    const bBooking = randomUUID();
    // B's planted family has no card, vaccines or signatures, so the booking gates' triggers
    // would refuse her row; this test is about reads, so the row is planted past them, in
    // its own transaction (test seam only; the values are valid, foreign keys included).
    await withTransaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.insert(bookings).values({
        id: bBooking,
        ownerId: b.ownerId,
        leadDogId: b.dogId,
        category: 'private-lesson',
        status: 'upcoming',
        scheduledAt: rs.LESSON_TIMES[1],
        durationMinutes: 60,
        location: 'bentonville',
      });
      await tx.insert(bookingDogs).values({ bookingId: bBooking, dogId: b.dogId, isLead: true });
    });
    try {
      const bApp = rs.ownerApp(undefined, b.principal);
      const stranger = await bApp.inject({ method: 'GET', url: `/requests/${aRequest}` });
      assert.equal(stranger.statusCode, 404, stranger.body);

      const lists = [
        await bApp.inject({ method: 'GET', url: '/requests' }),
        await bApp.inject({ method: 'GET', url: '/bookings?view=upcoming' }),
      ];
      const ownIds = [bRequest, bBooking];
      lists.forEach((res, i) => {
        assert.equal(res.statusCode, 200, res.body);
        assert.ok(res.body.includes(ownIds[i] as string), `B's own row is missing: ${res.body}`);
        for (const part of partsOf(FAMILY_A_PLACE)) {
          assert.equal(res.body.includes(part), false, `B read A's '${part}': ${res.body}`);
        }
      });

      // A's own reads do carry it: the absence above is B's, not the place's.
      const aApp = rs.ownerApp();
      const aRead = await aApp.inject({ method: 'GET', url: `/requests/${aRequest}` });
      assert.ok(aRead.body.includes(FAMILY_A_PLACE.line1), aRead.body);
      const aBookings = await aApp.inject({ method: 'GET', url: '/bookings?view=upcoming' });
      assert.ok(aBookings.body.includes(FAMILY_A_PLACE.line1), aBookings.body);

      const asOwner = rs.staffApp(undefined, FIXTURE_OWNER_PRINCIPAL);
      for (const url of ['/staff/requests', '/staff/service-bookings']) {
        const res = await asOwner.inject({ method: 'GET', url });
        assert.equal(res.statusCode, 403, `${url}: ${res.body}`);
      }
    } finally {
      await db.delete(bookings).where(eq(bookings.id, bBooking));
      await db.delete(pendingRequests).where(inArray(pendingRequests.id, [bRequest]));
      await removeFamilies();
      await rs.clearRequestServiceRows();
    }
  },
);
