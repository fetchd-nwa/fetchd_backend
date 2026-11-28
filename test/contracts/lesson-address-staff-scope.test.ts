import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { BookingWire, PendingRequestWire } from '../../src/contracts/wire.js';
import { at, makeClock } from './_checkinFixture.js';
import { FIXTURE_IDS, FIXTURE_NOW } from './_fixture.js';
import {
  FIXTURE_STAFF_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  registerFixtureHooks,
  registerRequestServicesOn,
} from './_harness.js';
import { DICKSON_APT_5, addressColumnsOf, columnsOf } from './_lessonAddress.js';
import {
  LESSON_TIMES,
  approveLesson,
  clearRequestServiceRows,
  deny,
  ownerApp,
  post,
  staffApp,
  withdraw,
} from './_requestServices.js';

/**
 * Her #45, §7 default 12 (wire 9.3.0-pre.2; designs/private-lesson-where.md §4.1 B11, B12;
 * build DECISIONS 1057): a STAFF read carries a lesson's address only while staff need it to
 * run the lesson. A request's while it is `'submitted'`; a booking's while it is not cancelled
 * and the Chicago day it starts on is today or later. Her own reads always carry it, and
 * nothing is erased: every row keeps its five columns.
 */

registerFixtureHooks();
registerRequestServicesOn();
afterEach(clearRequestServiceRows);

const trainer = (now: () => Date) => staffApp(now, FIXTURE_STAFF_PRINCIPAL);

async function sendAtHome(app: ReturnType<typeof ownerApp>, dates: readonly string[]): Promise<string> {
  const res = await post(app, '/requests', {
    category: 'private-lesson',
    lead_dog_id: FIXTURE_IDS.dog1Id,
    preferred_dates: [...dates],
    lesson_setting: 'home',
    lesson_address: DICKSON_APT_5,
  });
  assert.equal(res.statusCode, 201, res.body);
  return (res.json() as { id: string }).id;
}

test(
  "B11 #45: a staff read of a request carries its address only while it is 'submitted': not on a withdrawn, declined or converted one, nor in the deny's or the approve's answer; her own reads carry it on all four, and every row keeps its five columns",
  SKIP_WHEN_NO_DB,
  async () => {
    const owner = ownerApp(FIXTURE_NOW);
    const waiting = await sendAtHome(owner, LESSON_TIMES);
    const withdrawn = await sendAtHome(owner, LESSON_TIMES);
    const declined = await sendAtHome(owner, LESSON_TIMES);
    const confirmed = await sendAtHome(owner, LESSON_TIMES);
    const ids = { waiting, withdrawn, declined, confirmed };

    assert.equal((await withdraw(withdrawn, owner)).statusCode, 200);
    const denied = await deny(declined);
    assert.equal(denied.statusCode, 200, denied.body);
    const approved = await approveLesson(confirmed);
    assert.equal(approved.statusCode, 200, approved.body);
    for (const [name, answer] of [
      ['the deny', denied],
      ['the approve', approved],
    ] as const) {
      const body = answer.json() as PendingRequestWire;
      assert.equal(body.lesson_setting, 'home', name);
      assert.equal('lesson_address' in body, false, `${name}'s answer carries the address`);
    }

    const staff = trainer(FIXTURE_NOW);
    const seen = new Map<string, PendingRequestWire>();
    for (const query of ['', '?status=cancelled', '?status=converted']) {
      const res = await staff.inject({ method: 'GET', url: `/staff/requests${query}` });
      assert.equal(res.statusCode, 200, res.body);
      for (const row of res.json() as PendingRequestWire[]) {
        if (Object.values(ids).includes(row.id)) seen.set(`${query} ${row.id}`, row);
      }
    }
    for (const [key, row] of seen) {
      assert.equal(row.lesson_setting, 'home', key);
      assert.equal(
        'lesson_address' in row,
        row.id === waiting,
        `${key} (${row.status}): a staff read carries the address exactly while submitted`,
      );
    }
    // Every request was listed, on the unfiltered queue at least.
    for (const id of Object.values(ids)) assert.ok(seen.has(` ${id}`), `${id} not on the queue`);

    for (const id of Object.values(ids)) {
      const mine = await owner.inject({ method: 'GET', url: `/requests/${id}` });
      assert.equal(mine.statusCode, 200, mine.body);
      assert.deepEqual((mine.json() as PendingRequestWire).lesson_address, DICKSON_APT_5, id);
      assert.deepEqual(await addressColumnsOf('pending_requests', id), columnsOf(DICKSON_APT_5));
    }
  },
);

test(
  "B12 #45: a staff read of a booked lesson carries its address exactly while it is not cancelled and its Chicago start day is the clock's Chicago day or later, on both staff lists and the staff confirm's and cancel's answers; her own reads carry it on all five at every clock, and every row keeps it",
  SKIP_WHEN_NO_DB,
  async () => {
    // December: Chicago is UTC-6, so Tue 1 Dec 19:00 is Wed 2 Dec 01:00 UTC.
    const clock = makeClock(at('2026-11-29', '12:00'));
    const owner = ownerApp(clock.now);
    const approver = staffApp(clock.now);
    const lessonTimes = {
      tue10: at('2026-12-01', '10:00'),
      tue19: at('2026-12-01', '19:00'),
      wed0030: at('2026-12-02', '00:30'),
      thuOwner: at('2026-12-03', '10:00'),
      thuStaff: at('2026-12-03', '14:00'),
    };
    const bookingOf: Record<string, string> = {};
    for (const [name, when] of Object.entries(lessonTimes)) {
      const iso = when.toISOString();
      const id = await sendAtHome(owner, [iso]);
      const res = await approveLesson(id, { scheduled_at: iso }, { app: approver });
      assert.equal(res.statusCode, 200, `${name}: ${res.body}`);
      const booked = (res.json() as PendingRequestWire).converted_booking_id;
      assert.ok(booked !== undefined, name);
      bookingOf[name] = booked;
    }

    clock.set(at('2026-11-30', '12:00'));
    const ownerCancel = await post(owner, `/bookings/${bookingOf.thuOwner}/cancel`, {});
    assert.equal(ownerCancel.statusCode, 200, ownerCancel.body);
    assert.deepEqual((ownerCancel.json() as BookingWire).lesson_address, DICKSON_APT_5);
    const staffCancel = await post(approver, `/staff/bookings/${bookingOf.thuStaff}/cancel`, {});
    assert.equal(staffCancel.statusCode, 200, staffCancel.body);
    assert.equal('lesson_address' in (staffCancel.json() as BookingWire), false, staffCancel.body);
    assert.equal((staffCancel.json() as BookingWire).lesson_setting, 'home');

    const open = ['tue10', 'tue19', 'wed0030'] as const;
    const expectations: [string, Date, readonly (typeof open)[number][]][] = [
      ['Mon 30 Nov 12:00', at('2026-11-30', '12:00'), open],
      ['Tue 1 Dec 18:30 (already Wed in UTC)', at('2026-12-01', '18:30'), open],
      ['Wed 2 Dec 00:15', at('2026-12-02', '00:15'), ['wed0030']],
    ];
    for (const [label, instant, shown] of expectations) {
      clock.set(instant);
      const staff = trainer(clock.now);
      const service = await staff.inject({ method: 'GET', url: '/staff/service-bookings' });
      assert.equal(service.statusCode, 200, service.body);
      const serviceRows = service.json() as { booking_id: string; lesson_address?: unknown; lesson_setting?: string }[];
      const queue = await staff.inject({ method: 'GET', url: '/staff/bookings' });
      assert.equal(queue.statusCode, 200, queue.body);
      const queueRows = queue.json() as BookingWire[];
      for (const name of open) {
        const id = bookingOf[name] as string;
        const onService = serviceRows.find((r) => r.booking_id === id);
        const onQueue = queueRows.find((r) => r.id === id);
        assert.ok(onService !== undefined && onQueue !== undefined, `${label}: ${name} not listed`);
        const expected = shown.includes(name);
        assert.equal('lesson_address' in onService, expected, `${label}: service-bookings, ${name}`);
        assert.equal('lesson_address' in onQueue, expected, `${label}: /staff/bookings, ${name}`);
        if (expected) {
          assert.deepEqual(onService.lesson_address, DICKSON_APT_5);
          assert.deepEqual(onQueue.lesson_address, DICKSON_APT_5);
        }
        assert.equal(onService.lesson_setting, 'home', `${label}: ${name}`);
      }
      for (const [name, id] of Object.entries(bookingOf)) {
        const mine = await owner.inject({ method: 'GET', url: `/bookings/${id}` });
        assert.equal(mine.statusCode, 200, mine.body);
        assert.deepEqual((mine.json() as BookingWire).lesson_address, DICKSON_APT_5, `${label}: her ${name}`);
      }
    }

    // Still Wed 2 Dec 00:15: the staff confirm's own answer follows the rule too (Fable r2 L3).
    for (const [name, shown] of [
      ['tue10', false],
      ['wed0030', true],
    ] as const) {
      const confirmed = await post(trainer(clock.now), `/staff/bookings/${bookingOf[name]}/confirm`, {});
      assert.equal(confirmed.statusCode, 200, confirmed.body);
      assert.equal('lesson_address' in (confirmed.json() as BookingWire), shown, `confirm ${name}`);
    }

    for (const id of Object.values(bookingOf)) {
      assert.deepEqual(await addressColumnsOf('bookings', id), columnsOf(DICKSON_APT_5));
    }
  },
);
