import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, afterEach, describe, test } from 'node:test';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { db } from '../../src/db/client.js';
import { stripeEvents } from '../../src/db/schema/schema.js';
import { bypassHeaderEnabled, env } from '../../src/env.js';
import { MAX_UPLOAD_BYTES } from '../../src/lib/mediaKeys.js';
import { registerAuthWebhook } from '../../src/routes/authWebhook.js';
import { registerMediaRoute } from '../../src/routes/media.js';
import { registerStaffSettingsRoute } from '../../src/routes/staffSettings.js';
import { registerStripeWebhookRoute } from '../../src/routes/stripeWebhook.js';
import { registerWorkersTickRoute } from '../../src/routes/workersTick.js';
import { buildApp } from '../../src/server.js';
import type { SchedulerTickResult } from '../../src/workers/scheduler.js';
import { FIXTURE_IDS } from './_fixture.js';
import {
  FIXTURE_OWNER_PRINCIPAL,
  FIXTURE_STAFF_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  makeContractApp,
  registerFixtureHooks,
  registerRequestServicesOn,
} from './_harness.js';
import {
  assertNothingWritten,
  idempotencyRows,
  nestedArrays,
  nulMessage,
  tableSnapshot,
} from './_nulGuard.js';
import { tinyJpeg } from './_photoBytes.js';
import { makeR2Stub } from './_r2Stub.js';
import { withTestBus } from './_realtime.js';
import * as rs from './_requestServices.js';
import { routeTable } from './_routeTable.js';
import { makeStripeStub } from './_stripeStub.js';

/**
 * O-ANNOUNCE-FIXES S6, the NUL sweep (F-L5; designs/o-announce-fixes.md §9, §13 P-S6-1 … P-S6-3).
 * One `preValidation` hook in `buildApp()` refuses U+0000 anywhere in a request's body, query or
 * path with 400 `bad_request` naming the path, before auth and before any handler. Postgres
 * holds no NUL in `text` (22021) or `jsonb` (22P05), so before it a NUL that reached a write
 * answered 500.
 *
 * Exactly five routes are skipped by their own `config: { nulGuard: false }`: the two signed
 * webhooks and the signed tick (a 400 there would lose a paid settlement or stop every tick), and
 * the staff settings PATCH on both its paths (it already answers its own 422 `invalid_payload`).
 *
 * The `buildApp()` arms are the production composition through the real auth guard (the dev
 * header, as `route-id-params.test.ts` does); the contract-app arms carry the same hook through
 * `makeContractApp` (`_harness.ts`), as every contract app does.
 *
 * P-S6-5 (§9 r3.5 · M1, S6's code round 1): the walker's input is at most 1 MiB on every road it
 * walks. `POST /media/upload` once set a route-level 25 MiB `bodyLimit`, and Fastify applies a
 * route's limit to every parser the route uses, JSON and text included, so an unsigned 25 MiB
 * JSON body was parsed and walked before auth. The 25 MiB now sits on the upload's Buffer parser.
 */

registerFixtureHooks();
registerRequestServicesOn();

afterEach(async () => {
  await rs.clearRequestServiceRows();
});

const OWNER = `owner:${FIXTURE_IDS.ownerId}`;

const app = buildApp();
after(async () => {
  await app.close();
});

type Res = { statusCode: number; body: string };

/** The hook's answer, exactly. */
function refusedByHook(res: Res, where: 'body' | 'query' | 'params', path: string): void {
  assert.equal(res.statusCode, 400, `expected the hook's 400, got ${res.statusCode}: ${res.body}`);
  assert.deepEqual(JSON.parse(res.body), {
    error: { code: 'bad_request', message: nulMessage(where, path) },
  });
}

/** Whether an answer is the hook's (any path, any place). */
function isHookAnswer(res: Res): boolean {
  try {
    const body = JSON.parse(res.body) as { error?: { code?: string; message?: string } };
    return (
      res.statusCode === 400 &&
      body.error?.code === 'bad_request' &&
      /^invalid (body|query|params): .*: must not hold a NUL character$/s.test(body.error.message ?? '')
    );
  } catch {
    return false;
  }
}

function postVet(payload: unknown, headers: Record<string, string> = { 'x-dev-principal': OWNER }) {
  return app.inject({
    method: 'POST',
    url: '/vets',
    headers: { 'idempotency-key': `s6-${randomUUID()}`, 'content-type': 'application/json', ...headers },
    payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
}

test('the dev header is on here: the buildApp() arms go through the real auth guard', () => {
  assert.equal(bypassHeaderEnabled, true);
});

// ── P-S6-1 ──────────────────────────────────────────────────────────────────────────────────

describe('P-S6-1: a NUL anywhere in a request is 400 naming its path, before auth and before any write', () => {
  test('a body string (POST /vets, 500 before S6: the name reached a text column)', SKIP_WHEN_NO_DB, async () => {
    const key = `s6-vet-${randomUUID()}`;
    const before = await tableSnapshot();
    const res = await app.inject({
      method: 'POST',
      url: '/vets',
      headers: { 'x-dev-principal': OWNER, 'idempotency-key': key },
      payload: { name: 'Dr\u0000 Kim' },
    });
    refusedByHook(res, 'body', 'name');
    await assertNothingWritten(before, 'a refused vet');
    assert.equal(await idempotencyRows(key), 0, 'no idempotency_keys row for the key');
  });

  test('a query value (GET /vets?q=, 500 before S6: the search reached ILIKE)', SKIP_WHEN_NO_DB, async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/vets?q=Kim%00',
      headers: { 'x-dev-principal': OWNER },
    });
    refusedByHook(res, 'query', 'q');
  });

  test('a body string, the 22021 road (POST /requests notes.joint, 500 before S6)', SKIP_WHEN_NO_DB, async () => {
    const key = `s6-req-${randomUUID()}`;
    const before = await tableSnapshot();
    const res = await rs.post(
      rs.ownerApp(),
      '/requests',
      {
        category: 'private-lesson',
        lead_dog_id: FIXTURE_IDS.dog1Id,
        preferred_dates: [rs.LESSON_TIMES[0]],
        lesson_setting: 'public',
        lesson_address: rs.WILSON_PARK,
        notes: { joint: 'Lola pulls\u0000 on the lead' },
      },
      key,
    );
    refusedByHook(res, 'body', 'notes.joint');
    await assertNothingWritten(before, 'a refused request');
    assert.equal(await idempotencyRows(key), 0, 'no idempotency_keys row for the key');
  });

  test('an array element (POST /requests focus.descriptor_keys.1, 500 before S6: a text[] element)', SKIP_WHEN_NO_DB, async () => {
    const before = await tableSnapshot();
    const res = await rs.post(rs.ownerApp(), '/requests', {
      category: 'private-lesson',
      lead_dog_id: FIXTURE_IDS.dog1Id,
      preferred_dates: [rs.LESSON_TIMES[0]],
      lesson_setting: 'public',
      lesson_address: rs.WILSON_PARK,
      focus: { descriptor_keys: ['calm', 'leash\u0000-reactive'] },
    });
    refusedByHook(res, 'body', 'focus.descriptor_keys.1');
    await assertNothingWritten(before, 'a refused request');
  });

  test('an object key (POST /vets), named with the NUL written out', SKIP_WHEN_NO_DB, async () => {
    const res = await postVet({ name: 'Dr Kim', 'no\u0000tes': 'x' });
    // The message spells the key with the six characters `\u0000`, never the NUL itself.
    refusedByHook(res, 'body', 'no\\u0000tes');
  });

  test('a path param (GET /vets/:id)', SKIP_WHEN_NO_DB, async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/vets/${FIXTURE_IDS.vetId}%00`,
      headers: { 'x-dev-principal': OWNER },
    });
    refusedByHook(res, 'params', 'id');
  });

  test('an unknown path: a NUL answers the same 400 as on a real route, so it tells no route from none', SKIP_WHEN_NO_DB, async () => {
    // Fix round 1, item 2. The 404 handler is a route too, so the global hook runs on it. With a
    // NUL, an unknown path and a real one get the same answer, naming only the caller's own key;
    // without one, the unknown path keeps Fastify's 404. A NUL in the unknown path itself is named
    // as `*`, the 404 route's catch-all param: a Fastify detail its own 404 body already shows.
    const answer = async (method: 'GET' | 'POST', url: string, payload?: string): Promise<string> => {
      const res = await app.inject({
        method,
        url,
        ...(payload !== undefined ? { payload, headers: { 'content-type': 'application/json' } } : {}),
      });
      return `${method} ${url} → ${res.statusCode} ${res.body}`;
    };
    const hook = (where: 'body' | 'query' | 'params', path: string): string =>
      JSON.stringify({ error: { code: 'bad_request', message: nulMessage(where, path) } });
    assert.deepEqual(
      [
        await answer('GET', '/no-such-route?x=%00'),
        await answer('GET', `/vets/${FIXTURE_IDS.vetId}?x=%00`),
        await answer('POST', '/no-such-route', '{"x":"a\\u0000b"}'),
        await answer('GET', '/no-such-route'),
        await answer('GET', '/no-such-%00-route'),
      ],
      [
        `GET /no-such-route?x=%00 → 400 ${hook('query', 'x')}`,
        `GET /vets/${FIXTURE_IDS.vetId}?x=%00 → 400 ${hook('query', 'x')}`,
        `POST /no-such-route → 400 ${hook('body', 'x')}`,
        `GET /no-such-route → 404 ${JSON.stringify({ message: 'Route GET:/no-such-route not found', error: 'Not Found', statusCode: 404 })}`,
        `GET /no-such-%00-route → 400 ${hook('params', '*')}`,
      ],
    );
  });

  test('before auth: an unsigned request holding a NUL is 400, not 401', SKIP_WHEN_NO_DB, async () => {
    const res = await postVet({ name: 'Dr\u0000 Kim' }, {});
    refusedByHook(res, 'body', 'name');
  });

  test('a body of 5,000 nested arrays with a NUL at the bottom is 400, never 500', SKIP_WHEN_NO_DB, async () => {
    const text = nestedArrays(5000);
    assert.doesNotThrow(() => JSON.parse(text), 'JSON.parse accepts this depth');
    const res = await postVet(text);
    refusedByHook(res, 'body', Array.from({ length: 5000 }, () => '0').join('.'));
  });

  test('a body of 100,000 nested arrays (200,010 bytes, under the 1 MiB body limit) is 400, never 500', SKIP_WHEN_NO_DB, async () => {
    const text = nestedArrays(100_000);
    assert.equal(text.length, 200_010);
    assert.doesNotThrow(() => JSON.parse(text), 'JSON.parse accepts this depth');
    const res = await postVet(text);
    refusedByHook(res, 'body', Array.from({ length: 100_000 }, () => '0').join('.'));
  });

  test('a raw media upload holding a zero byte still passes (a Buffer is never walked)', SKIP_WHEN_NO_DB, async () => {
    const { app: portal, authenticate } = makeContractApp(FIXTURE_STAFF_PRINCIPAL);
    withTestBus(portal);
    registerMediaRoute(portal, { authenticate, r2: makeR2Stub() });
    const bytes = await tinyJpeg();
    assert.ok(bytes.includes(0x00), 'the photo holds a zero byte');
    const res = await portal.inject({
      method: 'POST',
      url: `/media/upload?purpose=report-photo&report_id=${FIXTURE_IDS.reportFoundationId}`,
      headers: { 'content-type': 'image/png', 'idempotency-key': `s6-up-${randomUUID()}` },
      payload: bytes,
    });
    assert.equal(res.statusCode, 201, res.body);
  });

  test('the contract app carries the hook: the same upload route with a NUL in its query is refused', SKIP_WHEN_NO_DB, async () => {
    const { app: portal, authenticate } = makeContractApp(FIXTURE_STAFF_PRINCIPAL);
    withTestBus(portal);
    registerMediaRoute(portal, { authenticate, r2: makeR2Stub() });
    const res = await portal.inject({
      method: 'POST',
      url: `/media/upload?purpose=report-photo%00&report_id=${FIXTURE_IDS.reportFoundationId}`,
      headers: { 'content-type': 'image/png', 'idempotency-key': `s6-up-${randomUUID()}` },
      payload: Buffer.from([0x00]),
    });
    refusedByHook(res, 'query', 'purpose');
  });
});

// ── P-S6-2 ──────────────────────────────────────────────────────────────────────────────────

const TICK_RESULT: SchedulerTickResult = {
  scheduledNotifications: {
    scanned: 0,
    sent: 0,
    failed: 0,
    parked: 0,
    parkedTotal: 0,
    queueOk: true,
    pushTicketsOk: 0,
    pushTicketsError: 0,
  },
  cardExpiry: { scanned: 0, enqueued: 0 },
  // Item 103 Slice 2: the request lapse tick's key (phase 0).
  requestLapse: { scanned: 0, lapsed: 0, movesClosed: 0 },
  orderSweeper: { scanned: 0, abandoned: 0, settled: 0, failed: 0, lateRefunded: 0, left: 0 },
  captureReconciler: {
    scanned: 0,
    captured: 0,
    lostHolds: 0,
    withdrawnReleased: 0,
    refundedPostWithdraw: 0,
    refundedSurplus: 0,
    settledInvoices: 0,
    abandoned: 0,
    abandonedTruncated: false,
    abandonedUncollected: 0,
    results: [],
  },
  duplicateRefundRetry: {
    scanned: 0,
    sent: 0,
    polled: 0,
    lookedUp: 0,
    refused: 0,
    endedFailed: 0,
    abandoned: 0,
    abandonedTruncated: false,
    abandonedByClass: {
      'row-keyed': 0,
      'client-keyed': 0,
      'never-sent': 0,
      'awaiting-stripe': 0,
      'stripe-failed': 0,
      'failed-exceeds-owed': 0,
      covered: 0,
    },
    results: [],
  },
  unfinishedStripeEvents: { count: 0, named: 0 },
  mediaDerivatives: { scanned: 0, results: [] },
  creditExpiryWarnings: { scanned: 0, enqueued: 0 },
  idempotencyKeysSwept: 0,
};

/** A route on the same contract app that the hook walks: a control that the body holds a NUL. */
function withWalkedProbe(contract: FastifyInstance): FastifyInstance {
  contract.post('/s6-walked-probe', async () => ({ ok: true }));
  return contract;
}

describe('P-S6-2: the signed roads and the settings PATCH are never the hook’s to refuse', () => {
  test('a Stripe payment_intent.succeeded whose JSON holds \\u0000 in a string reaches dispatch: the event claimed and run', SKIP_WHEN_NO_DB, async () => {
    const { app: contract } = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
    const stripe = makeStripeStub();
    registerStripeWebhookRoute(contract, { stripe });
    const eventId = `evt_s6_${randomUUID().slice(0, 8)}`;
    stripe.setNextEvent({
      id: eventId,
      type: 'payment_intent.succeeded',
      paymentIntentId: 'pi_s6_nul_orphan',
      amountCents: 1000,
      metadata: { note: 'Lola\u0000' },
    });
    const raw = JSON.stringify({
      id: eventId,
      type: 'payment_intent.succeeded',
      data: { object: { id: 'pi_s6_nul_orphan', description: 'Lola\u0000 and Waffles' } },
    });
    assert.ok(raw.includes('\\u0000'), 'the body carries the JSON escape for U+0000');
    try {
      const res = await contract.inject({
        method: 'POST',
        url: '/webhooks/stripe',
        headers: { 'stripe-signature': 't=1,v1=fake', 'content-type': 'application/json' },
        payload: raw,
      });
      assert.equal(res.statusCode, 200, res.body);
      assert.equal((res.json() as { outcome: string }).outcome, 'orphan-event', 'the handler ran');
      const verified = stripe.calls.find((c) => c.method === 'constructWebhookEvent');
      assert.equal((verified?.args as { rawBody?: string } | undefined)?.rawBody, raw, 'verified against the raw body');
      const [row] = await db.select().from(stripeEvents).where(eq(stripeEvents.eventId, eventId));
      assert.ok(row !== undefined, 'the event row was claimed');
      assert.ok(row.processedAt !== null, 'and marked processed');
    } finally {
      await db.delete(stripeEvents).where(eq(stripeEvents.eventId, eventId));
    }
  });

  test('POST /auth/webhook with a record holding a NUL: 200 skipped', SKIP_WHEN_NO_DB, async () => {
    const { app: contract } = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
    registerAuthWebhook(contract, () => undefined);
    const res = await contract.inject({
      method: 'POST',
      url: '/auth/webhook',
      payload: {
        type: 'INSERT',
        table: 'users',
        schema: 'auth',
        record: {
          id: randomUUID(),
          email: 'amber@example.com',
          raw_app_meta_data: { provider: 'email', app_role: 'manager' },
          raw_user_meta_data: { name: 'Amber\u0000', phone: '555', location: 'Bentonville, AR' },
        },
      },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal((res.json() as { result: string }).result, 'skipped');
  });

  test('POST /workers/tick with a JSON body holding a NUL: 200 on a valid secret', SKIP_WHEN_NO_DB, async () => {
    const { app: contract } = makeContractApp(FIXTURE_OWNER_PRINCIPAL);
    let ticks = 0;
    registerWorkersTickRoute(contract, {
      runTick: async () => {
        ticks += 1;
        return TICK_RESULT;
      },
    });
    const res = await contract.inject({
      method: 'POST',
      url: '/workers/tick',
      headers: { authorization: `Bearer ${env.SCHEDULER_WEBHOOK_SECRET}` },
      payload: { source: 'pg_cron\u0000' },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(ticks, 1, 'the tick ran');
  });

  test("PATCH /staff/settings/notif with 'NWA\\u0000' is still its own 422 invalid_payload", SKIP_WHEN_NO_DB, async () => {
    const { app: contract, authenticate } = makeContractApp(FIXTURE_STAFF_PRINCIPAL);
    registerStaffSettingsRoute(contract, { authenticate });
    const res = await contract.inject({
      method: 'PATCH',
      url: '/staff/settings/notif',
      headers: { 'idempotency-key': randomUUID(), 'content-type': 'application/json' },
      payload: JSON.stringify({ email_sender_display_name: 'NWA\u0000' }),
    });
    assert.equal(res.statusCode, 422, res.body);
    assert.equal(rs.errorCode(res), 'invalid_payload');
  });

  test('PATCH /staff/settings/:domain/:location with a NUL is its own answer, not the hook’s', SKIP_WHEN_NO_DB, async () => {
    const { app: contract, authenticate } = makeContractApp(FIXTURE_STAFF_PRINCIPAL);
    registerStaffSettingsRoute(contract, { authenticate });
    const res = await contract.inject({
      method: 'PATCH',
      url: '/staff/settings/day/bentonville',
      headers: { 'idempotency-key': randomUUID(), 'content-type': 'application/json' },
      payload: JSON.stringify({ 'no\u0000such_key': 1 }),
    });
    assert.equal(res.statusCode, 400, res.body);
    assert.match(rs.errorMessage(res) ?? '', /^invalid settings body: /, 'the route’s own shape refusal');
    assert.equal(isHookAnswer(res), false);
  });

  test('control: on those same contract apps a walked route refuses the same bodies', SKIP_WHEN_NO_DB, async () => {
    const contract = withWalkedProbe(makeContractApp(FIXTURE_OWNER_PRINCIPAL).app);
    for (const payload of [
      { data: { object: { description: 'Lola\u0000 and Waffles' } } },
      { record: { raw_user_meta_data: { name: 'Amber\u0000' } } },
      { source: 'pg_cron\u0000' },
      { email_sender_display_name: 'NWA\u0000' },
    ]) {
      const res = await contract.inject({ method: 'POST', url: '/s6-walked-probe', payload });
      assert.ok(isHookAnswer(res), `${JSON.stringify(payload)}: ${res.statusCode} ${res.body}`);
    }
  });
});

// ── P-S6-3 ──────────────────────────────────────────────────────────────────────────────────

describe('P-S6-3: exactly five routes skip the hook, read off the built app', () => {
  test('every route of buildApp() but the five answers the hook’s 400 to a NUL in its query', SKIP_WHEN_NO_DB, async () => {
    const routes = await routeTable(app);
    assert.ok(routes.length > 100, `the table read ${routes.length} routes: the walk would prove nothing`);
    const notRefused: string[] = [];
    let walked = 0;
    for (const route of routes) {
      const url = `${route.path.replace(/:\w+/g, randomUUID()).replace(/\*/g, 'x')}?nul=%00`;
      for (const method of route.methods) {
        walked += 1;
        const res = await app.inject({ method, url });
        if (method === 'HEAD') {
          if (res.statusCode !== 400) notRefused.push(`${method} ${route.path}`);
          continue;
        }
        if (!isHookAnswer(res)) notRefused.push(`${method} ${route.path}`);
      }
    }
    assert.ok(walked > 150, `walked ${walked} method-routes`);
    assert.deepEqual(notRefused.sort(), [
      'PATCH /staff/settings/:domain',
      'PATCH /staff/settings/:domain/:location',
      'POST /auth/webhook',
      'POST /webhooks/stripe',
      'POST /workers/tick',
    ]);
  });
});

// ── P-S6-5 ──────────────────────────────────────────────────────────────────────────────────

/** Fastify's default `bodyLimit`: `buildApp()` and the contract apps set none of their own. */
const ONE_MIB = 1024 * 1024;

/** A JSON array that parses and is just over 1 MiB of text: `[0,0,…,0,<last>]`. */
function jsonJustOver1MiB(last: string): string {
  const zeros = Math.ceil((ONE_MIB + 1 - (2 + last.length)) / 2);
  return `[${'0,'.repeat(zeros)}${last}]`;
}

/**
 * The methods Fastify reads a body for, read off the built app: its `bodywith` set
 * (`node_modules/fastify/fastify.js:138-145` at 5.8.5: DELETE, OPTIONS, PATCH, PUT, POST). A
 * method in it goes to the content-type parser when a body is sent
 * (`node_modules/fastify/lib/handle-request.js:34-61`); a GET, HEAD or TRACE goes to its handler
 * with the body unread (`:29-32`), so no body limit can apply to it.
 */
function bodyMethods(instance: FastifyInstance): Set<string> {
  const key = Object.getOwnPropertySymbols(instance).find(
    (symbol) => symbol.description === 'fastify.acceptedHTTPMethods',
  );
  assert.ok(key !== undefined, 'Fastify keeps its method sets under another symbol now: read them again');
  const sets = (instance as unknown as Record<symbol, { bodywith?: Set<string> } | undefined>)[key];
  assert.ok(sets?.bodywith instanceof Set, 'Fastify keeps no `bodywith` set now: read its method sets again');
  return sets.bodywith;
}

describe('P-S6-5: the NUL walker reads at most 1 MiB; only a file uploads up to 25 MiB (r3.5 · M1)', () => {
  test('(i) POST /media/upload unsigned, a JSON or text body just over 1 MiB: 413 before auth, the walker never run', SKIP_WHEN_NO_DB, async () => {
    const clean = jsonJustOver1MiB('0');
    const nulLast = jsonJustOver1MiB('"\\u0000"');
    const textNulLast = `${'x'.repeat(ONE_MIB)}\u0000`;
    for (const body of [clean, nulLast, textNulLast]) {
      assert.ok(body.length > ONE_MIB && body.length <= ONE_MIB + 2, `${body.length} bytes`);
    }
    // Both JSON bodies parse, so only their size can refuse them; the last element of the second
    // is a NUL the hook would name, so a 400 here would mean the walker ran.
    assert.deepEqual((JSON.parse(clean) as unknown[]).at(-1), 0);
    assert.deepEqual((JSON.parse(nulLast) as unknown[]).at(-1), '\u0000');
    const send = (url: string, contentType: string, payload: string) =>
      app.inject({ method: 'POST', url, headers: { 'content-type': contentType }, payload });
    // The answer every other route gives a body over the limit (P-S6-5 (iii) walks them all).
    const control = await send('/vets', 'application/json', clean);
    assert.equal(control.statusCode, 413, control.body);
    const answers: string[] = [];
    for (const [label, contentType, payload] of [
      ['JSON', 'application/json', clean],
      ['JSON, a NUL last', 'application/json', nulLast],
      ['text, a NUL last', 'text/plain', textNulLast],
    ] as const) {
      const res = await send('/media/upload', contentType, payload);
      answers.push(`${label} → ${res.statusCode} ${res.body}`);
    }
    assert.deepEqual(answers, [
      `JSON → 413 ${control.body}`,
      `JSON, a NUL last → 413 ${control.body}`,
      `text, a NUL last → 413 ${control.body}`,
    ]);
  });

  test('(ii) staff, a video/mp4 body just under 25 MiB uploads: 201, the R2 fake holds exactly those bytes; one byte over 25 MiB is 413', SKIP_WHEN_NO_DB, async () => {
    const { app: portal, authenticate } = makeContractApp(FIXTURE_STAFF_PRINCIPAL);
    withTestBus(portal);
    const r2 = makeR2Stub();
    registerMediaRoute(portal, { authenticate, r2 });
    const upload = (payload: Buffer) =>
      portal.inject({
        method: 'POST',
        // A video: the server stores its bytes as sent, and a photo as its own clean copy (O-HEIC).
        url: `/media/upload?purpose=report-video&report_id=${FIXTURE_IDS.reportFoundationId}`,
        headers: { 'content-type': 'video/mp4', 'idempotency-key': `s6-25mib-${randomUUID()}` },
        payload,
      });
    const puts = () => r2.calls.filter((call) => call.method === 'putObjectBytes');

    const bytes = randomBytes(MAX_UPLOAD_BYTES - 1);
    bytes.write('\0\0\0\x18ftypmp42', 'latin1'); // an MP4's first bytes, so chance never spells a photo's
    const res = await upload(bytes);
    assert.equal(res.statusCode, 201, res.body.slice(0, 300));
    const media = res.json() as { purpose: string; kind: string };
    assert.deepEqual([media.purpose, media.kind], ['report-video', 'video']);
    assert.equal(puts().length, 1, 'one PUT to R2');
    const stored = r2.objects.get(puts()[0]!.key);
    assert.ok(stored !== undefined, 'the object is in the R2 fake');
    assert.equal(stored.contentType, 'video/mp4');
    assert.equal(stored.bytes.byteLength, MAX_UPLOAD_BYTES - 1);
    assert.ok(Buffer.from(stored.bytes).equals(bytes), 'the R2 fake holds exactly the bytes sent');

    const over = await upload(randomBytes(MAX_UPLOAD_BYTES + 1));
    assert.equal(over.statusCode, 413, over.body);
    assert.equal(puts().length, 1, 'nothing more reached R2');
  });

  test('(iii) every route of buildApp() that reads a body answers 413 to a JSON body over 1 MiB', SKIP_WHEN_NO_DB, async () => {
    const methods = bodyMethods(app);
    assert.ok(methods.has('POST') && !methods.has('GET'), `read ${[...methods].join(', ')}`);
    const body = jsonJustOver1MiB('0');
    const routes = await routeTable(app);
    assert.ok(routes.length > 100, `the table read ${routes.length} routes: the walk would prove nothing`);
    const sent: string[] = [];
    const not413: string[] = [];
    for (const route of routes) {
      const url = route.path.replace(/:\w+/g, randomUUID()).replace(/\*/g, 'x');
      for (const method of route.methods.filter((m) => methods.has(m))) {
        const res = await app.inject({ method, url, headers: { 'content-type': 'application/json' }, payload: body });
        sent.push(`${method} ${route.path} → ${res.statusCode}`);
        if (res.statusCode !== 413) not413.push(`${method} ${route.path} → ${res.statusCode} ${res.body.slice(0, 160)}`);
      }
    }
    console.log(
      `[P-S6-5 (iii)] body methods ${[...methods].sort().join(', ')}; ${sent.length} method-routes sent ${body.length} bytes of JSON:\n${sent.join('\n')}`,
    );
    assert.ok(sent.length > 80, `sent ${sent.length} method-routes: the walk would prove nothing`);
    assert.deepEqual(not413, []);
  });
});
