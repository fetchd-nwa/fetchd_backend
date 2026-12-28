import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, test } from 'node:test';
import { sql } from 'drizzle-orm';
import type { PendingRequestWire, StaffBellWire, StaffRequestWire } from '../../src/contracts/wire.js';
import { db } from '../../src/db/client.js';
import { registerStaffSettingsRoute } from '../../src/routes/staffSettings.js';
import { registerStaffThreadsRoute } from '../../src/routes/staffThreads.js';
import { makeExpoPushStub } from './_expoPushStub.js';
import { FIXTURE_IDS, FIXTURE_TODAY } from './_fixture.js';
import {
  FIXTURE_OWNER_ROLE_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  makeContractApp,
  registerFixtureHooks,
  registerRequestServicesOn,
} from './_harness.js';
import { makeR2Stub } from './_r2Stub.js';
import { withTestBus } from './_realtime.js';
import * as rs from './_requestServices.js';
import { DOG_A, FAMILY_A, TRAINER_A, postBoardTrain, staffServiceApp } from './_staffServiceBook.js';

/**
 * Item 103 Slice 2, the staff card's late mark and the live reads (designs/approval-system-103.md
 * R5.1.5, R5.1a.4; pins B7, B9, B10, B22, B23). `overdue` is computed at each staff read from
 * `waiting_since` and `msg.request_staff_reminder_hours` as set at that read; every instant is
 * injected. The move cases of B10 ride the move road and sit in request-move.test.ts.
 */

registerFixtureHooks();
registerRequestServicesOn();
afterEach(async () => {
  await rs.clearRequestServiceRows();
  await db.execute(
    sql`UPDATE messaging_settings SET request_staff_reminder_hours = 12, request_expiry_hours = 48, updated_by_staff_id = NULL`,
  );
});

const HOUR = 3_600_000;
const MINUTE = 60_000;
const at = (base: Date, ms: number): Date => new Date(base.getTime() + ms);
const clock = (d: Date) => (): Date => d;
const T0 = FIXTURE_TODAY;

async function sendLesson(now: Date = T0): Promise<PendingRequestWire> {
  const res = await rs.post(rs.ownerApp(clock(now)), '/requests', {
    category: 'private-lesson',
    lead_dog_id: FIXTURE_IDS.dog1Id,
    preferred_dates: [...rs.LESSON_TIMES],
    focus: { staff_preference: FIXTURE_IDS.staffRachelId },
  });
  assert.equal(res.statusCode, 201, res.body);
  return JSON.parse(res.body) as PendingRequestWire;
}

async function staffList(now: Date, status?: string): Promise<StaffRequestWire[]> {
  const res = await rs
    .staffApp(clock(now))
    .inject({ method: 'GET', url: `/staff/requests${status === undefined ? '' : `?status=${status}`}` });
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body) as StaffRequestWire[];
}

async function overdueAt(id: string, now: Date): Promise<StaffRequestWire['overdue'] | 'absent-from-list'> {
  const row = (await staffList(now)).find((r) => r.id === id);
  return row === undefined ? 'absent-from-list' : row.overdue;
}

function settingsApp() {
  const { app, authenticate } = makeContractApp(FIXTURE_OWNER_ROLE_PRINCIPAL);
  registerStaffSettingsRoute(app, { authenticate });
  return app;
}

async function patchMsg(body: Record<string, number>): Promise<void> {
  const res = await settingsApp().inject({
    method: 'PATCH',
    url: '/staff/settings/msg',
    headers: { 'idempotency-key': randomUUID(), 'content-type': 'application/json' },
    payload: JSON.stringify(body),
  });
  assert.equal(res.statusCode, 200, res.body);
}

async function bell(now: Date): Promise<StaffBellWire> {
  const { app, authenticate } = makeContractApp(FIXTURE_OWNER_ROLE_PRINCIPAL);
  withTestBus(app);
  registerStaffThreadsRoute(app, { authenticate, r2: makeR2Stub(), expoPush: makeExpoPushStub(), now: clock(now) });
  const res = await app.inject({ method: 'GET', url: '/staff/notifications/summary' });
  assert.equal(res.statusCode, 200, res.body);
  return JSON.parse(res.body) as StaffBellWire;
}

const bellCount = (wire: StaffBellWire): number =>
  Object.values(wire.by_location).reduce((n, c) => n + c.pending_requests, 0);

describe('B7: the two msg hours, set through the settings PATCH, are read at the send and at each read', () => {
  test('expiry 24 and reminder 6: reply_by 24 h on; late at 6 h, not at 5 h 59; reminder 4 at 5 h is late at once', SKIP_WHEN_NO_DB, async () => {
    await patchMsg({ request_expiry_hours: 24, request_staff_reminder_hours: 6 });
    const sent = await sendLesson();
    assert.equal(sent.reply_by, at(T0, 24 * HOUR).toISOString());
    assert.equal(await overdueAt(sent.id, at(T0, 6 * HOUR - MINUTE)), undefined);
    assert.deepEqual(await overdueAt(sent.id, at(T0, 6 * HOUR)), { kind: 'waited', hours: 6 });
    assert.equal(await overdueAt(sent.id, at(T0, 5 * HOUR)), undefined);
    await patchMsg({ request_staff_reminder_hours: 4 });
    assert.deepEqual(await overdueAt(sent.id, at(T0, 5 * HOUR)), { kind: 'waited', hours: 4 });
  });
});

describe('B9: the late mark', () => {
  test('absent before its minute, present at it, absent once answered', SKIP_WHEN_NO_DB, async () => {
    const sent = await sendLesson();
    assert.equal(await overdueAt(sent.id, at(T0, 12 * HOUR - MINUTE)), undefined);
    assert.deepEqual(await overdueAt(sent.id, at(T0, 12 * HOUR)), { kind: 'waited', hours: 12 });
    rs.answered(await rs.counterLesson(sent.id, {}, { app: rs.staffApp(clock(at(T0, 13 * HOUR))) }));
    assert.equal(await overdueAt(sent.id, at(T0, 14 * HOUR)), undefined);
  });

  test("it counts from her last edit, not from her send", SKIP_WHEN_NO_DB, async () => {
    const sent = await sendLesson();
    rs.answered(
      await rs.editRequest(sent.id, { preferred_dates: [rs.LESSON_TIMES[1]] }, rs.ownerApp(clock(at(T0, 10 * HOUR)))),
    );
    assert.equal(await overdueAt(sent.id, at(T0, 12 * HOUR)), undefined);
    assert.equal(await overdueAt(sent.id, at(T0, 22 * HOUR - MINUTE)), undefined);
    assert.deepEqual(await overdueAt(sent.id, at(T0, 22 * HOUR)), { kind: 'waited', hours: 12 });
  });

  test('her Board & Train has no clock and is waited at 12 hours', SKIP_WHEN_NO_DB, async () => {
    const res = await rs.post(rs.ownerApp(), '/requests', {
      category: 'board-and-train',
      lead_dog_id: FIXTURE_IDS.dog1Id,
      preferred_dates: [...rs.BT_STARTS],
      length_weeks: 2,
    });
    assert.equal(res.statusCode, 201, res.body);
    const bt = JSON.parse(res.body) as PendingRequestWire;
    assert.equal(bt.reply_by, undefined);
    assert.equal(await overdueAt(bt.id, at(T0, 12 * HOUR - MINUTE)), undefined);
    assert.deepEqual(await overdueAt(bt.id, at(T0, 12 * HOUR)), { kind: 'waited', hours: 12 });
  });
});

describe("B10: P1's lesson cases on the real overdueOf (the move cases are request-move.test.ts')", () => {
  test('lesson, defaults: sent Fri 4:10 PM, late from Sat 4:10 AM and not a minute before', SKIP_WHEN_NO_DB, async () => {
    const fri = new Date('2026-05-22T21:10:00.000Z');
    const sent = await sendLesson(fri);
    const sat0410 = new Date('2026-05-23T09:10:00.000Z');
    assert.equal(await overdueAt(sent.id, at(sat0410, -MINUTE)), undefined);
    assert.deepEqual(await overdueAt(sent.id, sat0410), { kind: 'waited', hours: 12 });
  });

  for (const reminder of [48, 30]) {
    test(`lesson, reminder ${reminder} / expiry 24: it would close before it turned late, so it is closing from her send`, SKIP_WHEN_NO_DB, async () => {
      await patchMsg({ request_staff_reminder_hours: reminder, request_expiry_hours: 24 });
      const fri = new Date('2026-05-22T21:10:00.000Z');
      const sent = await sendLesson(fri);
      assert.equal(sent.reply_by, '2026-05-23T21:10:00.000Z');
      assert.deepEqual(await overdueAt(sent.id, fri), { kind: 'closing' });
      assert.deepEqual(await overdueAt(sent.id, at(fri, 23 * HOUR)), { kind: 'closing' });
    });
  }
});

describe('B22: the bell and ?status=submitted read through the standing', () => {
  test('one minute before reply_by both count it; one minute after, unticked, neither does', SKIP_WHEN_NO_DB, async () => {
    const replyBy = at(T0, 48 * HOUR);
    const before = at(replyBy, -MINUTE);
    const after = at(replyBy, MINUTE);
    const bellBefore0 = bellCount(await bell(before));
    const bellAfter0 = bellCount(await bell(after));
    const sent = await sendLesson();
    assert.equal(bellCount(await bell(before)), bellBefore0 + 1);
    assert.ok((await staffList(before, 'submitted')).some((r) => r.id === sent.id));
    assert.equal(bellCount(await bell(after)), bellAfter0);
    assert.equal((await staffList(after, 'submitted')).some((r) => r.id === sent.id), false);
  });
});

describe('B23: the staff Board & Train entry stamps no clock (Fable N3)', () => {
  test('its row has no reply_by and no waiting_since; her non-empty edit then stamps waiting_since only', SKIP_WHEN_NO_DB, async () => {
    const res = await postBoardTrain(staffServiceApp().app, FAMILY_A, {
      dog_id: DOG_A,
      dropoff_at: rs.BT_STARTS[0],
      pickup_at: rs.BT_PICKUP,
      trainer_staff_id: TRAINER_A,
    });
    assert.equal(res.statusCode, 201, res.body);
    const entered = JSON.parse(res.body) as PendingRequestWire;
    const row = await rs.requestRow(entered.id);
    assert.equal(row?.replyBy, null);
    assert.equal(row?.waitingSince, null);
    const edit = at(T0, 2 * HOUR);
    rs.answered(
      await rs.editRequest(entered.id, { preferred_dates: [...rs.BT_STARTS] }, rs.ownerApp(clock(edit))),
    );
    const edited = await rs.requestRow(entered.id);
    assert.equal(edited?.replyBy, null, 'a Board & Train has no clock');
    assert.equal(new Date(edited?.waitingSince ?? '').toISOString(), edit.toISOString());
  });
});

// O-REQ-EDIT-ORDER (wire 9.3.0-pre.17; designs/req-edit-order.md Revision 3 §4, guard G4): the late
// mark is read, never written, so it moves no request and refuses no answer.
describe('edit order G4 (guard): the late mark moves nothing', () => {
  test('the staff read carries one revision either side of the mark, and an approve opened before it books after it', SKIP_WHEN_NO_DB, async () => {
    const sent = await sendLesson();
    const readAt = async (now: Date) => (await staffList(now)).find((r) => r.id === sent.id);
    const opened = await readAt(at(T0, 12 * HOUR - 5 * MINUTE));
    const before = await readAt(at(T0, 12 * HOUR - MINUTE));
    const late = await readAt(at(T0, 12 * HOUR + MINUTE));
    assert.equal(before?.overdue, undefined);
    assert.deepEqual(late?.overdue, { kind: 'waited', hours: 12 });
    assert.deepEqual([opened?.revision, before?.revision, late?.revision], [0, 0, 0]);
    const booked = rs.answered(
      await rs.approveLesson(
        sent.id,
        { revision: opened?.revision },
        { app: rs.staffApp(clock(at(T0, 12 * HOUR + MINUTE))) },
      ),
    );
    assert.equal(booked.status, 'converted');
  });
});
