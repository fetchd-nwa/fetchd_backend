import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type {
  BookingWire,
  PostRequestsConfirmResponse,
  StaffServiceBookingWire,
} from '../../src/contracts/wire.js';
import { registerMeRoute } from '../../src/routes/me.js';
import { makeR2Stub } from './_r2Stub.js';
import { FIXTURE_IDS } from './_fixture.js';
import {
  FIXTURE_OWNER_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  makeContractApp,
  registerFixtureHooks,
  registerRequestServicesOn,
} from './_harness.js';
import { DICKSON_APT_5, DICKSON_APT_9, addressColumnsOf, columnsOf } from './_lessonAddress.js';
import {
  approveBoardTrain,
  approveLesson,
  clearRequestServiceRows,
  confirm,
  ownerApp,
  plantRequest,
  post,
  staffApp,
  testBookings,
} from './_requestServices.js';

/**
 * Her #45 (wire 9.3.0-pre.2; designs/private-lesson-where.md §4.1 B5): the staff approve
 * COPIES the request's address onto the booking, and the booking never reads her profile
 * afterwards. Every route here runs on the fixture clock (Tue 19 May 2026), and the lesson is
 * Sat 6 Jun, after it, so a staff read shows the address (§7 default 12).
 */

registerFixtureHooks();
registerRequestServicesOn();
afterEach(clearRequestServiceRows);

/** Her Account's address, written by her own `PATCH /me`. */
async function saveAccountAddress(address: typeof DICKSON_APT_9): Promise<void> {
  const { app, authenticate } = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
  registerMeRoute(app, { authenticate, r2: makeR2Stub() });
  const res = await app.inject({
    method: 'PATCH',
    url: '/me',
    headers: { 'idempotency-key': `b5-me-${Date.now()}-${Math.random()}` },
    payload: { address: { line2: '', ...address } },
  });
  assert.equal(res.statusCode, 200, res.body);
}

test(
  'B5 #45: the approve copies Apt 5 onto the booking; her GET /bookings and the staff service-bookings read show it with lesson_setting; a later PATCH /me to Apt 9 moves neither; a Board & Train carries neither field',
  SKIP_WHEN_NO_DB,
  async () => {
    const owner = ownerApp();
    const sent = await post(owner, '/requests', {
      category: 'private-lesson',
      lead_dog_id: FIXTURE_IDS.dog1Id,
      preferred_dates: ['2026-06-06T15:00:00.000Z'],
      lesson_setting: 'home',
      lesson_address: DICKSON_APT_5,
    });
    assert.equal(sent.statusCode, 201, sent.body);
    const requestId = (sent.json() as { id: string }).id;
    const approved = await approveLesson(requestId);
    assert.equal(approved.statusCode, 200, approved.body);
    const [lesson] = await testBookings();
    assert.ok(lesson !== undefined, 'the approve booked no lesson');

    const bt = await plantRequest({ category: 'board-and-train' });
    assert.equal((await approveBoardTrain(bt)).statusCode, 200);
    const stay = ((await confirm(bt)).json() as PostRequestsConfirmResponse).booking;

    const readBoth = async () => {
      const mine = await owner.inject({ method: 'GET', url: '/bookings?view=upcoming' });
      assert.equal(mine.statusCode, 200, mine.body);
      const ownRows = mine.json() as BookingWire[];
      const staffRead = await staffApp().inject({ method: 'GET', url: '/staff/service-bookings' });
      assert.equal(staffRead.statusCode, 200, staffRead.body);
      const staffRows = staffRead.json() as StaffServiceBookingWire[];
      return {
        own: ownRows.find((b) => b.id === lesson.id),
        ownStay: ownRows.find((b) => b.id === stay.id),
        staff: staffRows.find((r) => r.booking_id === lesson.id),
        staffStay: staffRows.find((r) => r.booking_id === stay.id),
      };
    };

    const first = await readBoth();
    assert.equal(first.own?.lesson_setting, 'home');
    assert.deepEqual(first.own?.lesson_address, DICKSON_APT_5);
    assert.equal(first.staff?.lesson_setting, 'home');
    assert.deepEqual(first.staff?.lesson_address, DICKSON_APT_5);
    assert.deepEqual(await addressColumnsOf('bookings', lesson.id), columnsOf(DICKSON_APT_5));

    await saveAccountAddress(DICKSON_APT_9);
    const after = await readBoth();
    assert.deepEqual(after.own?.lesson_address, DICKSON_APT_5, 'a profile edit moved the booking');
    assert.deepEqual(after.staff?.lesson_address, DICKSON_APT_5, 'a profile edit moved the booking');
    assert.deepEqual(await addressColumnsOf('bookings', lesson.id), columnsOf(DICKSON_APT_5));

    assert.ok(after.ownStay !== undefined && after.staffStay !== undefined, 'the stay is not listed');
    for (const row of [after.ownStay, after.staffStay]) {
      assert.equal('lesson_setting' in row, false, JSON.stringify(row));
      assert.equal('lesson_address' in row, false, JSON.stringify(row));
    }
  },
);
