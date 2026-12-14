import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, describe, test } from 'node:test';
import { sql } from 'drizzle-orm';
import { db } from '../../src/db/client.js';
import { FIXTURE_IDS } from './_fixture.js';
import {
  SKIP_WHEN_NO_DB,
  makeLogCapture,
  plantFamily,
  registerFixtureHooks,
  removeFamilies,
  type LogCapture,
} from './_harness.js';
import {
  ownerApp,
  ownerSend,
  removeSchoolThreads,
  staffApp,
  staffReply,
  staffStart,
  startThread,
} from './_messaging.js';
import { makeR2Stub } from './_r2Stub.js';

/**
 * A1 (the Fable pass-1 audit's H1): a NUL byte (U+0000), which Postgres will not store in `text`,
 * in any string a messaging verb writes to a `text` column is refused before any database call:
 * 400 `bad_request`. Never Postgres' 22021, a 500 that pages, and nothing is stored. A lone
 * surrogate is not refused.
 *
 * Since 9.3.0-pre.10 (O-ANNOUNCE-FIXES S6, F-L5) the NUL is refused by the global `preValidation`
 * hook (`src/lib/refuseNul.ts`) before any schema runs, so the staff reply answers it with the
 * hook's 400 too. Every OTHER failure of the staff reply's schema keeps its 422 `invalid_payload`
 * (`PostStaffThreadsMessagesRequest`'s "Status asymmetry"): the asymmetry holds for all but a NUL.
 */

registerFixtureHooks();
afterEach(async () => {
  await removeSchoolThreads();
});
after(removeFamilies);

function pagerLines(capture: LogCapture): Array<Record<string, unknown>> {
  return capture.lines.filter(
    (l) => typeof l['level'] === 'number' && (l['level'] as number) >= 50,
  );
}

async function messageCount(): Promise<number> {
  const { rows } = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM messages`);
  return rows[0]?.n ?? 0;
}

const NUL = 'a\u0000b';

describe('A1: a NUL byte in a messaging text field', () => {
  test(
    'POST /threads: in text or subtopic, 400, nothing stored, nothing paged',
    SKIP_WHEN_NO_DB,
    async () => {
      const capture = makeLogCapture();
      const app = ownerApp(undefined, makeR2Stub(), capture);
      const before = await messageCount();
      for (const body of [
        { category: 'sessions', text: NUL },
        { category: 'sessions', text: 'hi', subtopic: NUL },
      ]) {
        const res = await startThread(app, body);
        assert.equal(res.statusCode, 400, `${JSON.stringify(body)}: ${res.body}`);
        assert.equal(res.json().error.code, 'bad_request');
      }
      assert.equal(await messageCount(), before);
      assert.deepEqual(pagerLines(capture), []);
    },
  );

  test(
    'POST /threads/:id/messages: 400, nothing stored, nothing paged',
    SKIP_WHEN_NO_DB,
    async () => {
      const capture = makeLogCapture();
      const before = await messageCount();
      const res = await ownerSend(
        ownerApp(undefined, makeR2Stub(), capture),
        FIXTURE_IDS.thread1Id,
        { text: NUL },
      );
      assert.equal(res.statusCode, 400, res.body);
      assert.equal(res.json().error.code, 'bad_request');
      assert.equal(await messageCount(), before);
      assert.deepEqual(pagerLines(capture), []);
    },
  );

  test(
    'POST /staff/threads/:id/messages: the hook’s 400 naming text, nothing stored, nothing paged',
    SKIP_WHEN_NO_DB,
    async () => {
      const capture = makeLogCapture();
      const before = await messageCount();
      const res = await staffReply(
        staffApp(undefined, makeR2Stub(), undefined, capture),
        FIXTURE_IDS.thread1Id,
        {
          text: NUL,
        },
      );
      assert.equal(res.statusCode, 400, res.body);
      // The WHOLE envelope, as `toErrorEnvelope` (src/lib/errors.ts) writes it and the portal's
      // ApiHttpError parses it: `error.code` and `error.message`, no `details`, nothing else.
      assert.match(String(res.headers['content-type']), /^application\/json/);
      assert.deepEqual(JSON.parse(res.body), {
        error: { code: 'bad_request', message: 'invalid body: text: must not hold a NUL character' },
      });
      assert.equal(await messageCount(), before);
      assert.deepEqual(pagerLines(capture), []);
    },
  );

  test(
    'POST /staff/threads/:id/messages: a bad body with no NUL ({ text: "   " }) is still its 422',
    SKIP_WHEN_NO_DB,
    async () => {
      const capture = makeLogCapture();
      const before = await messageCount();
      const res = await staffReply(
        staffApp(undefined, makeR2Stub(), undefined, capture),
        FIXTURE_IDS.thread1Id,
        { text: '   ' },
      );
      assert.equal(res.statusCode, 422, res.body);
      assert.equal(res.json().error.code, 'invalid_payload');
      assert.match(res.json().error.message, /a reply must have text or at least one attachment/);
      assert.equal(await messageCount(), before);
      assert.deepEqual(pagerLines(capture), []);
    },
  );

  test('POST /staff/threads: 400, nothing stored, nothing paged', SKIP_WHEN_NO_DB, async () => {
    const family = await plantFamily();
    const capture = makeLogCapture();
    const before = await messageCount();
    const res = await staffStart(staffApp(undefined, makeR2Stub(), undefined, capture), {
      owner_id: family.ownerId,
      category: 'other',
      text: NUL,
    });
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(res.json().error.code, 'bad_request');
    assert.equal(await messageCount(), before);
    assert.deepEqual(pagerLines(capture), []);
  });

  test('a lone surrogate is not a NUL: it is stored', SKIP_WHEN_NO_DB, async () => {
    const res = await startThread(ownerApp(), {
      category: 'other',
      text: `half a pair \ud83d`,
      client_message_id: randomUUID(),
    });
    assert.equal(res.statusCode, 201, res.body);
  });
});
