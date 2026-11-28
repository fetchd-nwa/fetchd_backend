import assert from 'node:assert/strict';
import { after, afterEach, test } from 'node:test';
import { sql } from 'drizzle-orm';
import { LOCATIONS, SETTINGS_DOMAINS } from '../../src/contracts/wire.js';
import { db } from '../../src/db/client.js';
import { bucketToChicagoDate } from '../../src/lib/chicagoDate.js';
import { buildApp } from '../../src/server.js';
import { at } from './_checkinFixture.js';
import { FIXTURE_IDS } from './_fixture.js';
import { SKIP_WHEN_NO_DB, registerFixtureHooks, registerRequestServicesOn } from './_harness.js';
import {
  WILSON_PARK,
  addressColumnsOf,
  columnsOf,
  type LessonAddress,
} from './_lessonAddress.js';
import { clearRequestServiceRows } from './_requestServices.js';
import { paramsOf, routeTable } from './_routeTable.js';

/**
 * Her #45 (wire 9.3.0-pre.2; designs/private-lesson-where.md §4.1 B6b, B6c, with Fable's r2
 * lows L1, L2 and N1 taken as the build brief, DECISIONS 1065): staff never read her PROFILE
 * address, and a staff read never carries a closed lesson's address (§7 default 12).
 *
 * The real `buildApp()`, its real clock and its real auth guard (`X-Dev-Principal`), so the
 * routes are the ones production registers. Every lesson time is dated from the real clock,
 * because the routes read it. The fixture family is A.
 */

registerFixtureHooks();
registerRequestServicesOn();

const app = buildApp();
after(async () => {
  await app.close();
});
afterEach(async () => {
  await clearRequestServiceRows();
  await setProfileAddress(null);
});

const OWNER = `owner:${FIXTURE_IDS.ownerId}`;
const SHANTHI = `staff:${FIXTURE_IDS.staffShanthiId}:owner`;
const TRAINER = `staff:${FIXTURE_IDS.staffDonavanId}:trainer`;

/** Her profile address: five strings used nowhere else (B6b). */
const PROFILE: LessonAddress = {
  line1: '77 Sentinel Profile Ln',
  line2: 'Unit PROFILE',
  city: 'Sentinelville',
  state: 'ZZ',
  zip: '00077',
};
/** The three closed lessons' places, every part a sentinel of its own (Fable r2 N1). */
const CLOSED_PAST: LessonAddress = {
  line1: '11 Closed Past Ln',
  line2: 'Unit CLOSED-PAST',
  city: 'Closedpastville',
  state: 'ZP',
  zip: '00011',
};
const CLOSED_CANCELLED: LessonAddress = {
  line1: '22 Closed Cancelled Ln',
  line2: 'Unit CLOSED-CANCELLED',
  city: 'Closedcancelledville',
  state: 'ZC',
  zip: '00022',
};
const CLOSED_DECLINED: LessonAddress = {
  line1: '33 Closed Declined Ln',
  line2: 'Unit CLOSED-DECLINED',
  city: 'Closeddeclinedville',
  state: 'ZD',
  zip: '00033',
};

/**
 * The needles a JSON text is searched for. Line 1, line 2 and the city are distinctive as
 * substrings; a two-letter state and a five-digit ZIP are matched as whole JSON strings, so
 * an id or an amount that happens to hold `00077` is not read as a leak.
 */
function needles(address: LessonAddress): string[] {
  return [
    address.line1,
    address.line2 ?? '',
    address.city,
    JSON.stringify(address.state),
    JSON.stringify(address.zip),
  ].filter((n) => n !== '');
}
function leaksIn(text: string, addresses: readonly LessonAddress[]): string[] {
  return addresses.flatMap(needles).filter((n) => text.includes(n));
}

async function setProfileAddress(address: LessonAddress | null): Promise<void> {
  await db.execute(
    sql`UPDATE owners SET address_line1 = ${address?.line1 ?? null},
                          address_line2 = ${address?.line2 ?? null},
                          address_city = ${address?.city ?? null},
                          address_state = ${address?.state ?? null},
                          address_zip = ${address?.zip ?? null}
         WHERE id = ${FIXTURE_IDS.ownerId}`,
  );
}

/** The Chicago calendar day `days` from the real today. */
function chicagoDay(days: number): string {
  return bucketToChicagoDate(new Date(Date.now() + days * 86_400_000));
}

let keySeq = 0;
function call(principal: string, method: 'GET' | 'POST', url: string, payload?: unknown) {
  return app.inject({
    method,
    url,
    headers: {
      'x-dev-principal': principal,
      ...(method === 'POST' ? { 'idempotency-key': `b6-${Date.now()}-${keySeq++}` } : {}),
    },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
}

async function send(setting: 'home' | 'public', address: LessonAddress, when: Date): Promise<string> {
  const res = await call(OWNER, 'POST', '/requests', {
    category: 'private-lesson',
    lead_dog_id: FIXTURE_IDS.dog1Id,
    preferred_dates: [when.toISOString()],
    lesson_setting: setting,
    lesson_address: address,
  });
  assert.equal(res.statusCode, 201, res.body);
  return (res.json() as { id: string }).id;
}

/** Staff confirm the request at its one time; the answer and the booking it made. */
async function book(requestId: string, when: Date): Promise<{ answer: string; bookingId: string }> {
  const res = await call(SHANTHI, 'POST', `/staff/requests/${requestId}/approve`, {
    scheduled_at: when.toISOString(),
    location: 'fayetteville',
    trainer_staff_id: FIXTURE_IDS.staffRachelId,
  });
  assert.equal(res.statusCode, 200, res.body);
  const bookingId = (res.json() as { converted_booking_id?: string }).converted_booking_id;
  assert.ok(bookingId !== undefined, res.body);
  return { answer: res.body, bookingId };
}

// ── B6b: seven staff routes, a sentinel profile ────────────────────────────────

const SEVEN = (from: string): string[] => [
  '/staff/requests',
  '/staff/requests?status=converted',
  '/staff/service-bookings',
  '/staff/bookings',
  '/staff/owners',
  `/staff/owners/${FIXTURE_IDS.ownerId}/bookings?from=${from}`,
  '/staff/payments/pending',
];

test(
  'B6b #45: with a sentinel profile, no one of seven staff reads (as a trainer) holds it; the Public-spot lesson is read as Wilson Park; an At-home lesson sent with the sentinels shows them on its waiting request and its booking only',
  SKIP_WHEN_NO_DB,
  async () => {
    await setProfileAddress(PROFILE);
    const day = chicagoDay(3);
    const booked = await send('public', WILSON_PARK, at(day, '10:00'));
    await book(booked, at(day, '10:00'));
    await send('public', WILSON_PARK, at(day, '11:00'));

    for (const url of SEVEN(chicagoDay(-3))) {
      const res = await call(TRAINER, 'GET', url);
      assert.equal(res.statusCode, 200, `${url}: ${res.body}`);
      assert.deepEqual(leaksIn(res.body, [PROFILE]), [], `${url} holds her profile address`);
      if (url === '/staff/requests' || url === '/staff/service-bookings') {
        assert.ok(res.body.includes(WILSON_PARK.line1), `${url} does not read Wilson Park`);
      }
    }

    // At home, sent with exactly her profile address: shown where she sent it, nowhere else.
    const homeWaiting = await send('home', PROFILE, at(day, '13:00'));
    const homeRequest = await send('home', PROFILE, at(day, '14:00'));
    const { bookingId: homeBooking } = await book(homeRequest, at(day, '14:00'));
    const allowed = new Set([homeWaiting, homeBooking]);
    for (const url of SEVEN(chicagoDay(-3))) {
      const res = await call(TRAINER, 'GET', url);
      assert.equal(res.statusCode, 200, `${url}: ${res.body}`);
      const body = res.json() as unknown;
      const rows = Array.isArray(body) ? (body as Record<string, unknown>[]) : [body as Record<string, unknown>];
      for (const row of rows) {
        const id = (row.id ?? row.booking_id) as string | undefined;
        const leaks = leaksIn(JSON.stringify(row), [PROFILE]);
        if (id !== undefined && allowed.has(id)) {
          assert.equal(leaks.length, needles(PROFILE).length, `${url}: ${id} lost its place`);
        } else {
          assert.deepEqual(leaks, [], `${url}: row ${String(id)} holds the sentinels`);
        }
      }
    }
  },
);

// ── B6c: every registered staff GET, and every other GET as a second pass ───────

/** What fills each param and query of a staff GET (Fable r2 L2). `null` fills none. */
type Ids = {
  owner: string;
  dog: string;
  waitingRequest: string;
  declinedRequest: string;
  openBooking: string;
  pastBooking: string;
  from: string;
};
const STAFF_FILL: Record<string, (ids: Ids) => string> = {
  '/staff/reports': (ids) => `/staff/reports?dog_id=${ids.dog}`,
  '/staff/settings/:domain': () => `/staff/settings/${SETTINGS_DOMAINS[0]}`,
  '/staff/settings/:domain/:location': () => `/staff/settings/${SETTINGS_DOMAINS[0]}/${LOCATIONS[0]}`,
  '/staff/dogs/:dogId/completed-programs': (ids) => `/staff/dogs/${ids.dog}/completed-programs`,
  '/staff/dogs/:dogId/session-count': (ids) => `/staff/dogs/${ids.dog}/session-count`,
  '/staff/owners/:id/credits': (ids) => `/staff/owners/${ids.owner}/credits`,
  // A date range spans from three Chicago days before the real clock, so the past lesson is
  // in it (Fable r2 L2).
  '/staff/owners/:id/bookings': (ids) => `/staff/owners/${ids.owner}/bookings?from=${ids.from}`,
  '/staff/owners/:id/invoices': (ids) => `/staff/owners/${ids.owner}/invoices`,
  '/staff/owners/:id/payments': (ids) => `/staff/owners/${ids.owner}/payments`,
  '/staff/owners/:id/payment-methods': (ids) => `/staff/owners/${ids.owner}/payment-methods`,
  '/staff/payments/:id/refund-proposal': (ids) => `/staff/payments/${ids.owner}/refund-proposal`,
  '/staff/invoices/:id': (ids) => `/staff/invoices/${ids.owner}`,
  '/staff/threads/:id/messages': (ids) => `/staff/threads/${ids.owner}/messages`,
};

/**
 * Staff GETs exempt from "answers 2xx and names one of A's ids", each with its reason. Every
 * one is still called, and its answer still searched for every sentinel.
 */
const WRITTEN_OFF: Record<string, string> = {
  '/staff/rates': 'the price list: no family rows',
  '/staff/rates/history': 'the price list over time: no family rows',
  '/staff/settings/manifest': 'the settings registry: no family rows',
  '/staff/settings/:domain': 'one settings domain: no family rows',
  '/staff/settings/:domain/:location': "one campus's settings: no family rows",
  '/staff/notifications/summary': 'counts only, no row',
  '/staff/checkin-board': "today's day sessions: A has none today",
  '/staff/payments/pending': 'orders waiting on a card: A has none (a lesson names no order)',
  '/staff/payments/:id/refund-proposal': "one charge's refund proposal: no charge of A's is planted",
  '/staff/invoices/:id': "one invoice: no invoice of A's is planted",
  '/staff/threads': "the inbox: no thread of A's is planted",
  '/staff/threads/:id/messages': "one thread's messages: no thread of A's is planted",
  '/staff/owners/:id/invoices': "her invoices: none planted, and money reads are role-listed",
  '/staff/owners/:id/payments': "her payments: none planted, and money reads are role-listed",
  '/staff/owners/:id/payment-methods': 'her cards: money reads are role-listed',
  '/staff/dogs/:dogId/completed-programs': "a dog's levels: rows of dog_programs, keyed by the path's dog",
  '/staff/dogs/:dogId/session-count': "a dog's count: a number, keyed by the path's dog",
  '/staff/owners/:id/bookings':
    "her day sessions from a date: day programs only (no lesson), and the fixture's are all before the real clock",
};

/** Every other GET, filled with A's ids where a param takes one (Fable r2 L1). */
const OTHER_FILL: Record<string, (ids: Ids) => string> = {
  '/bookings/:id': (ids) => `/bookings/${ids.pastBooking}`,
  '/requests/:id': (ids) => `/requests/${ids.declinedRequest}`,
  '/dogs/:id': (ids) => `/dogs/${ids.dog}`,
  '/dogs/:id/bookings': (ids) => `/dogs/${ids.dog}/bookings`,
  '/dogs/:id/group-eligibility': (ids) => `/dogs/${ids.dog}/group-eligibility`,
  '/dogs/:id/reports': (ids) => `/dogs/${ids.dog}/reports`,
  '/dogs/:id/reports/latest': (ids) => `/dogs/${ids.dog}/reports/latest`,
  '/dogs/:id/reports/resolve': (ids) => `/dogs/${ids.dog}/reports/resolve`,
  '/vets/:id': () => `/vets/${FIXTURE_IDS.vetId}`,
  '/media/:id': (ids) => `/media/${ids.owner}`,
  '/reports/:id': (ids) => `/reports/${ids.owner}`,
  '/events/:id': (ids) => `/events/${ids.owner}`,
  '/cohorts/:id': (ids) => `/cohorts/${ids.owner}`,
  '/threads/:id': (ids) => `/threads/${ids.owner}`,
  '/threads/:id/messages': (ids) => `/threads/${ids.owner}/messages`,
  '/group-classes/:key': () => '/group-classes/manners-1',
  '/group-classes/:key/cohorts': () => '/group-classes/manners-1/cohorts',
};
/** Not walked by inject, by name: a socket's upgrade answers no JSON. */
const OTHER_SKIPPED: Record<string, string> = { '/realtime': 'the WebSocket upgrade' };

test(
  "B6c #45: every registered staff GET, as a trainer, answers 2xx naming A (unless written off) and holds neither her profile address nor a closed lesson's; so do the approve's, the deny's, the cancel's and the confirm's answers, and every other GET; the open rows hold Wilson Park and the closed rows keep their place",
  SKIP_WHEN_NO_DB,
  async (t) => {
    await setProfileAddress(PROFILE);
    const day = chicagoDay(3);
    const waitingRequest = await send('public', WILSON_PARK, at(day, '10:00'));
    const openRequest = await send('public', WILSON_PARK, at(day, '11:00'));
    const pastRequest = await send('public', CLOSED_PAST, at(day, '13:00'));
    const cancelledRequest = await send('public', CLOSED_CANCELLED, at(day, '14:00'));
    const declinedRequest = await send('public', CLOSED_DECLINED, at(day, '15:00'));

    const closed = [CLOSED_PAST, CLOSED_CANCELLED, CLOSED_DECLINED];
    const everySentinel = [PROFILE, ...closed];
    const writeAnswers: [string, string][] = [];

    const open = await book(openRequest, at(day, '11:00'));
    writeAnswers.push(['the approve (open)', open.answer]);
    const past = await book(pastRequest, at(day, '13:00'));
    writeAnswers.push(['the approve (past)', past.answer]);
    const cancelled = await book(cancelledRequest, at(day, '14:00'));
    writeAnswers.push(['the approve (cancelled)', cancelled.answer]);
    const denied = await call(SHANTHI, 'POST', `/staff/requests/${declinedRequest}/deny`, {});
    assert.equal(denied.statusCode, 200, denied.body);
    writeAnswers.push(['the deny', denied.body]);
    const staffCancel = await call(SHANTHI, 'POST', `/staff/bookings/${cancelled.bookingId}/cancel`, {});
    assert.equal(staffCancel.statusCode, 200, staffCancel.body);
    writeAnswers.push(['the staff cancel', staffCancel.body]);
    // The past lesson: two Chicago days before the real clock, by a raw UPDATE.
    await db.execute(
      sql`UPDATE bookings SET scheduled_at = ${at(chicagoDay(-2), '13:00').toISOString()}
           WHERE id = ${past.bookingId}`,
    );
    const confirmPast = await call(TRAINER, 'POST', `/staff/bookings/${past.bookingId}/confirm`, {});
    assert.equal(confirmPast.statusCode, 200, confirmPast.body);
    writeAnswers.push(['the staff confirm (past)', confirmPast.body]);

    for (const [name, text] of writeAnswers) {
      assert.deepEqual(leaksIn(text, everySentinel), [], `${name}'s answer`);
    }
    assert.ok(staffCancel.body.includes(cancelled.bookingId), "the cancel's answer names its booking");

    const ids: Ids = {
      owner: FIXTURE_IDS.ownerId,
      dog: FIXTURE_IDS.dog1Id,
      waitingRequest,
      declinedRequest,
      openBooking: open.bookingId,
      pastBooking: past.bookingId,
      from: chicagoDay(-3),
    };
    const familyIds = [
      FIXTURE_IDS.ownerId,
      FIXTURE_IDS.dog1Id,
      FIXTURE_IDS.dog2Id,
      waitingRequest,
      openRequest,
      pastRequest,
      cancelledRequest,
      declinedRequest,
      open.bookingId,
      past.bookingId,
      cancelled.bookingId,
    ];
    const mustAppear = new Map([
      ['the waiting request', waitingRequest],
      ['the open booking', open.bookingId],
      ['the past lesson', past.bookingId],
      ['the declined request', declinedRequest],
    ]);

    const routes = (await routeTable(app)).filter((r) => r.methods.includes('GET'));
    const staffPaths = routes.map((r) => r.path).filter((p) => p.startsWith('/staff'));
    const failures: string[] = [];
    const appeared = new Set<string>();
    for (const path of staffPaths) {
      const fill = STAFF_FILL[path];
      if (fill === undefined && paramsOf(path).length > 0) {
        failures.push(`${path}: no fill entry for its params`);
        continue;
      }
      const url = fill === undefined ? path : fill(ids);
      const res = await call(TRAINER, 'GET', url);
      const leaks = leaksIn(res.body, everySentinel);
      if (leaks.length > 0) failures.push(`${url}: holds ${leaks.join(', ')}`);
      for (const [name, id] of mustAppear) if (res.body.includes(id)) appeared.add(name);
      if (path in WRITTEN_OFF) continue;
      if (res.statusCode < 200 || res.statusCode > 299) {
        failures.push(`${url}: ${res.statusCode} ${res.body.slice(0, 200)}`);
      } else if (!familyIds.some((id) => res.body.includes(id))) {
        failures.push(`${url}: names none of A's ids, so it showed nothing of hers`);
      }
    }
    const stale = [...Object.keys(STAFF_FILL), ...Object.keys(WRITTEN_OFF)].filter(
      (p) => !staffPaths.includes(p),
    );
    for (const p of stale) failures.push(`${p}: a fill or write-off entry for a path the walk no longer holds`);
    for (const name of mustAppear.keys()) {
      if (!appeared.has(name)) failures.push(`${name}: no staff read showed it, so its absence proves nothing`);
    }
    t.diagnostic(
      `${staffPaths.length} staff GETs walked; written off: ${Object.entries(WRITTEN_OFF)
        .map(([p, why]) => `${p} (${why})`)
        .join('; ')}`,
    );

    // The second pass (Fable r2 L1): every other GET, as the same trainer. Any status.
    const others = routes.map((r) => r.path).filter((p) => !p.startsWith('/staff'));
    for (const path of others) {
      if (path in OTHER_SKIPPED) continue;
      const fill = OTHER_FILL[path];
      if (fill === undefined && paramsOf(path).length > 0) {
        failures.push(`${path}: no fill entry for its params (second pass)`);
        continue;
      }
      const url = fill === undefined ? path : fill(ids);
      const res = await call(TRAINER, 'GET', url);
      const leaks = leaksIn(res.body, everySentinel);
      if (leaks.length > 0) failures.push(`${url} (second pass): holds ${leaks.join(', ')}`);
    }
    for (const p of [...Object.keys(OTHER_FILL), ...Object.keys(OTHER_SKIPPED)]) {
      if (!others.includes(p)) failures.push(`${p}: a second-pass entry for a path the walk no longer holds`);
    }
    t.diagnostic(`${others.length} other GETs read in the second pass; skipped: /realtime (the WebSocket upgrade)`);
    assert.deepEqual(failures, [], failures.join('\n'));

    // The open rows hold Wilson Park, in the database and on her own reads; nothing is erased.
    assert.deepEqual(await addressColumnsOf('pending_requests', waitingRequest), columnsOf(WILSON_PARK));
    assert.deepEqual(await addressColumnsOf('bookings', open.bookingId), columnsOf(WILSON_PARK));
    const ownRequest = await call(OWNER, 'GET', `/requests/${waitingRequest}`);
    assert.deepEqual((ownRequest.json() as { lesson_address?: unknown }).lesson_address, WILSON_PARK);
    const ownBookings = await call(OWNER, 'GET', '/bookings?view=upcoming');
    const ownOpen = (ownBookings.json() as { id: string; lesson_address?: unknown }[]).find(
      (b) => b.id === open.bookingId,
    );
    assert.deepEqual(ownOpen?.lesson_address, WILSON_PARK);
    assert.deepEqual(leaksIn(ownRequest.body + ownBookings.body, [PROFILE]), []);
    for (const [table, id, place] of [
      ['bookings', past.bookingId, CLOSED_PAST],
      ['bookings', cancelled.bookingId, CLOSED_CANCELLED],
      ['pending_requests', declinedRequest, CLOSED_DECLINED],
    ] as const) {
      assert.equal((await addressColumnsOf(table, id)).line1, place.line1, `${id} lost its place`);
      const own = await call(OWNER, 'GET', `/${table === 'bookings' ? 'bookings' : 'requests'}/${id}`);
      assert.equal(own.statusCode, 200, own.body);
      assert.equal((own.json() as { lesson_address?: LessonAddress }).lesson_address?.line1, place.line1);
    }
  },
);
