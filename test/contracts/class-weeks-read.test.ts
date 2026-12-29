import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import type { LightMyRequestResponse } from 'fastify';
import type { Principal } from '../../src/auth/principal.js';
import { pool } from '../../src/db/pool.js';
import { registerGroupClassesRoute } from '../../src/routes/groupClasses.js';
import { registerMediaRoute } from '../../src/routes/media.js';
import { registerStaffGroupClassesRoute } from '../../src/routes/staffGroupClasses.js';
import { FIXTURE_IDS } from './_fixture.js';
import {
  FIXTURE_OWNER_PRINCIPAL,
  FIXTURE_STAFF_PRINCIPAL,
  SKIP_WHEN_NO_DB,
  makeContractApp,
  plantFamily,
  registerFixtureHooks,
} from './_harness.js';
import {
  allisonRows,
  enrolAllison,
  plantClassFamily,
  plantRun,
  removeClassFamilies,
  type ClassRun,
} from './_classRun.js';
import { tinyJpeg } from './_photoBytes.js';
import { makeR2Stub, type R2Stub } from './_r2Stub.js';
import { withTestBus } from './_realtime.js';

/**
 * Item 110 Slice 2, the weeks and their files (designs/group-class-weeks-110.md R3.1, R3.5, R3.7;
 * R3.10 B8, B12, B14, B22):
 *
 *   - B8: `GET /cohorts/:id/weeks` answers staff, and a family with a dog in the run by
 *     `GET /enrollments`' own rule; a family that withdrew, one never enrolled, one in another
 *     run of the same class, and an expired run all read one and the same 404.
 *   - B14: `POST /media/upload?purpose=class-week&class_meeting_id=…`, the staff proxy's third
 *     arm: a photo or a video for a live week of a live run, with no owner.
 *   - B12: a file staff remove leaves both weeks reads.
 *   - B22: `PATCH /staff/class-meetings/:id` answers its week's files, signed at each answer and
 *     never stored: the replay's links are signed again.
 *
 * The run is Manners 1 at Fayetteville, Saturdays at 10:00 AM from Sat Nov 28 (`_classRun.ts`).
 * Every R2 call goes to the routes' injected stub, answering its real shape after a real delay.
 */

registerFixtureHooks();

const R2_DELAY_MS = 25;

/** The routes' R2 stub, each call answering after a real delay. */
function makeDelayedR2(): R2Stub {
  const inner = makeR2Stub();
  const wait = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, R2_DELAY_MS));
  return {
    ...inner,
    async signPutUrl(args) {
      await wait();
      return inner.signPutUrl(args);
    },
    async signGetUrl(args) {
      await wait();
      return inner.signGetUrl(args);
    },
    async headObject(args) {
      await wait();
      return inner.headObject(args);
    },
    async getObjectBytes(args) {
      await wait();
      return inner.getObjectBytes(args);
    },
    async putObjectBytes(args) {
      await wait();
      return inner.putObjectBytes(args);
    },
  };
}

const r2 = makeDelayedR2();
/** The PATCH's clock: Tue Dec 15, 2:10 PM CST. */
const PATCH_AT = new Date('2026-12-15T20:10:00.000Z');

function appFor(principal: Principal) {
  const { app, authenticate } = makeContractApp(principal);
  withTestBus(app);
  registerGroupClassesRoute(app, { authenticate, r2 });
  registerStaffGroupClassesRoute(app, { authenticate, r2, now: () => PATCH_AT });
  registerMediaRoute(app, { authenticate, r2 });
  return app;
}

const staff = appFor(FIXTURE_STAFF_PRINCIPAL);
const allison = appFor(FIXTURE_OWNER_PRINCIPAL);

after(async () => {
  await staff.close();
  await allison.close();
});

interface MediaShape {
  id: string;
  purpose: string;
  kind: string;
  url: string;
  expires_at: string;
}
interface WeekShape {
  id: string;
  media: MediaShape[];
}

function errorOf(res: LightMyRequestResponse): { code: string; message: string } {
  return res.json<{ error: { code: string; message: string } }>().error;
}

function weeks(app: ReturnType<typeof appFor>, runId: string) {
  return app.inject({ method: 'GET', url: `/cohorts/${runId}/weeks` });
}

const PHOTO = await tinyJpeg();

function upload(
  query: string,
  contentType: string,
  bytes: number,
  key: string = randomUUID(),
  app: ReturnType<typeof appFor> = staff,
) {
  return app.inject({
    method: 'POST',
    url: `/media/upload?${query}`,
    headers: { 'idempotency-key': key, 'content-type': contentType },
    // A photo must open (O-HEIC): a real one, zeros after it up to `bytes`.
    payload: contentType.startsWith('image/')
      ? Buffer.concat([PHOTO], bytes)
      : Buffer.alloc(bytes, 7),
  });
}

async function rowsOfWeek(weekId: string): Promise<
  Array<{
    id: string;
    owner_id: string | null;
    created_by: string;
    kind: string;
    expired_at: string | null;
  }>
> {
  const { rows } = await pool.query(
    `SELECT id, owner_id, created_by, kind, expired_at FROM media_assets WHERE class_meeting_id = $1 ORDER BY created_at, id`,
    [weekId],
  );
  return rows;
}

describe('item 110 Slice 2: the weeks reads and their files', SKIP_WHEN_NO_DB, () => {
  let run: ClassRun;

  before(async () => {
    run = await plantRun();
    await enrolAllison(run.id, [FIXTURE_IDS.dog1Id]);
  });

  after(async () => {
    await pool.query(
      `DELETE FROM media_assets WHERE class_meeting_id IN (SELECT id FROM class_meetings WHERE cohort_id IN (SELECT id FROM cohorts WHERE class_key = 'manners-1'))`,
    );
    await removeClassFamilies();
  });

  // -----------------------------------------------------------------------------------------
  // B8
  // -----------------------------------------------------------------------------------------

  test('B8: in the run 200, staff 200; one week staff cancelled still 200; withdrawn, never enrolled, another run, an expired run: one 404 body', async () => {
    const hers = await weeks(allison, run.id);
    assert.equal(hers.statusCode, 200, hers.body);
    const body = hers.json<WeekShape[]>();
    assert.deepEqual(
      body.map((w) => [w.id, w.media]),
      run.weeks.map((w) => [w.id, []]),
    );
    const theirs = await weeks(staff, run.id);
    assert.equal(theirs.statusCode, 200, theirs.body);
    assert.deepEqual(theirs.json(), body);

    // Staff cancel Waffles' Week 2 (unit 5): her other weeks are live, so she still reads.
    const waffles = (await allisonRows(run.id)).get(FIXTURE_IDS.dog1Id) ?? [];
    await pool.query(
      `UPDATE bookings SET status = 'cancelled', cancelled_at = now(), cancelled_by = 'staff' WHERE id = $1`,
      [waffles[1]],
    );
    const stillHers = await weeks(allison, run.id);
    assert.equal(stillHers.statusCode, 200, stillHers.body);

    // A family that withdrew before the first class: every row cancelled, as the withdraw leaves them.
    const withdrawn = await plantClassFamily(run, { name: 'The Okafors' });
    await pool.query(
      `UPDATE bookings SET status = 'cancelled', cancelled_at = now(), cancelled_by = 'owner' WHERE id = ANY($1::uuid[])`,
      [withdrawn.rows],
    );
    const never = await plantFamily('The Lindqvists');
    const otherRun = await plantRun({ start: '2027-01-09T16:00:00.000Z' });
    const elsewhere = await plantClassFamily(otherRun, { name: 'The Patels' });
    const expiredRun = await plantRun({ start: '2027-02-06T16:00:00.000Z' });
    await pool.query(`UPDATE cohorts SET expired_at = now() WHERE id = $1`, [expiredRun.id]);

    const missing = (id: string) => ({
      error: { code: 'not_found', message: `cohort ${id} not found` },
    });
    const answers = [];
    for (const [who, principal, runId] of [
      ['withdrawn', withdrawn.principal, run.id],
      ['never enrolled', never.principal, run.id],
      ['another run', elsewhere.principal, run.id],
      ['expired run, staff', FIXTURE_STAFF_PRINCIPAL, expiredRun.id],
    ] as const) {
      const app = appFor(principal);
      const res = await weeks(app, runId);
      answers.push([who, res.statusCode, res.json()]);
      await app.close();
    }
    assert.deepEqual(answers, [
      ['withdrawn', 404, missing(run.id)],
      ['never enrolled', 404, missing(run.id)],
      ['another run', 404, missing(run.id)],
      ['expired run, staff', 404, missing(expiredRun.id)],
    ]);
    const inTheirOwn = appFor(elsewhere.principal);
    assert.equal((await weeks(inTheirOwn, otherRun.id)).statusCode, 200, 'their own run reads');
    await inTheirOwn.close();
    const badId = await weeks(staff, 'not-a-uuid');
    assert.equal(badId.statusCode, 400, badId.body);
    assert.match(errorOf(badId).message, /^invalid path: /);
  });

  // -----------------------------------------------------------------------------------------
  // B14
  // -----------------------------------------------------------------------------------------

  test("B14: staff upload a photo (201, no owner, created_by 'staff', the week set) and a video (kind 'video'); one key twice is one row", async () => {
    const week = run.weeks[2]!;
    const photo = await upload(
      `purpose=class-week&class_meeting_id=${week.id}`,
      'image/jpeg',
      2048,
    );
    assert.equal(photo.statusCode, 201, photo.body);
    const photoWire = photo.json<MediaShape>();
    assert.deepEqual([photoWire.purpose, photoWire.kind], ['class-week', 'image']);
    assert.ok(photoWire.url.startsWith('https://stub.r2.invalid/class-week/'), photoWire.url);

    const key = randomUUID();
    const video = await upload(
      `purpose=class-week&class_meeting_id=${week.id}`,
      'video/quicktime',
      4096,
      key,
    );
    assert.equal(video.statusCode, 201, video.body);
    assert.equal(video.json<MediaShape>().kind, 'video');
    const again = await upload(
      `purpose=class-week&class_meeting_id=${week.id}`,
      'video/quicktime',
      4096,
      key,
    );
    assert.equal(again.statusCode, 201, again.body);
    assert.equal(again.json<MediaShape>().id, video.json<MediaShape>().id);

    assert.deepEqual(
      (await rowsOfWeek(week.id)).map((r) => [r.id, r.owner_id, r.created_by, r.kind]),
      [
        [photoWire.id, null, 'staff', 'image'],
        [video.json<MediaShape>().id, null, 'staff', 'video'],
      ],
    );
  });

  test('B14: a PDF 400 with its sentence; an unknown or expired week, or an expired run, 404 and no row; a bad query 400; an owner 403', async () => {
    const week = run.weeks[3]!;
    const pdf = await upload(
      `purpose=class-week&class_meeting_id=${week.id}`,
      'application/pdf',
      1024,
    );
    assert.deepEqual(
      [pdf.statusCode, errorOf(pdf)],
      [
        400,
        {
          code: 'bad_request',
          message:
            "purpose 'class-week' requires an image or video content_type, got 'application/pdf'",
        },
      ],
    );

    const unknown = randomUUID();
    const expiredWeekRun = await plantRun({ start: '2027-03-06T16:00:00.000Z' });
    const expiredWeek = expiredWeekRun.weeks[0]!;
    await pool.query(`UPDATE class_meetings SET expired_at = now() WHERE id = $1`, [
      expiredWeek.id,
    ]);
    const goneRun = await plantRun({ start: '2027-04-03T16:00:00.000Z' });
    await pool.query(`UPDATE cohorts SET expired_at = now() WHERE id = $1`, [goneRun.id]);
    const goneRunWeek = goneRun.weeks[0]!;
    const misses = [];
    for (const id of [unknown, expiredWeek.id, goneRunWeek.id]) {
      const res = await upload(`purpose=class-week&class_meeting_id=${id}`, 'image/png', 1024);
      misses.push([res.statusCode, res.json(), (await rowsOfWeek(id)).length]);
    }
    assert.deepEqual(
      misses,
      [unknown, expiredWeek.id, goneRunWeek.id].map((id) => [
        404,
        { error: { code: 'not_found', message: `class meeting ${id} not found` } },
        0,
      ]),
    );

    for (const query of [
      'purpose=class-week',
      `purpose=class-week&class_meeting_id=${week.id}&thread_id=${FIXTURE_IDS.thread1Id}`,
      'purpose=class-week&class_meeting_id=not-a-uuid',
    ]) {
      const res = await upload(query, 'image/png', 1024);
      assert.equal(res.statusCode, 400, `${query}: ${res.body}`);
      assert.match(errorOf(res).message, /^invalid upload query: /, query);
    }

    const owner = await upload(
      `purpose=class-week&class_meeting_id=${week.id}`,
      'image/png',
      1024,
      randomUUID(),
      allison,
    );
    assert.deepEqual(
      [owner.statusCode, errorOf(owner)],
      [403, { code: 'forbidden', message: 'only staff may author report media' }],
    );
    assert.equal((await rowsOfWeek(week.id)).length, 0, 'no row for any refusal');
  });

  // -----------------------------------------------------------------------------------------
  // B12
  // -----------------------------------------------------------------------------------------

  test('B12: a file a staffer removes leaves both reads', async () => {
    const week = run.weeks[4]!;
    const kept = await upload(`purpose=class-week&class_meeting_id=${week.id}`, 'image/jpeg', 1024);
    const removed = await upload(
      `purpose=class-week&class_meeting_id=${week.id}`,
      'image/jpeg',
      1024,
    );
    assert.deepEqual([kept.statusCode, removed.statusCode], [201, 201]);
    const keptId = kept.json<MediaShape>().id;
    const removedId = removed.json<MediaShape>().id;
    const del = await staff.inject({
      method: 'DELETE',
      url: `/media/${removedId}`,
      headers: { 'idempotency-key': randomUUID() },
    });
    assert.equal(del.statusCode, 204, del.body);

    const hers = (await weeks(allison, run.id)).json<WeekShape[]>().find((w) => w.id === week.id);
    const staffRead = await staff.inject({ method: 'GET', url: `/staff/cohorts/${run.id}` });
    assert.equal(staffRead.statusCode, 200, staffRead.body);
    const theirs = staffRead
      .json<{ meetings: WeekShape[] }>()
      .meetings.find((w) => w.id === week.id);
    assert.deepEqual(
      [hers?.media.map((m) => m.id), theirs?.media.map((m) => m.id)],
      [[keptId], [keptId]],
    );
  });

  // -----------------------------------------------------------------------------------------
  // B22
  // -----------------------------------------------------------------------------------------

  test("B22: the PATCH answers its week's two live photos oldest first, stores none of them, and signs them again at the replay", async () => {
    const week = run.weeks[5]!;
    const first = await upload(
      `purpose=class-week&class_meeting_id=${week.id}`,
      'image/jpeg',
      1024,
    );
    const gone = await upload(`purpose=class-week&class_meeting_id=${week.id}`, 'image/jpeg', 1024);
    const second = await upload(
      `purpose=class-week&class_meeting_id=${week.id}`,
      'image/png',
      1024,
    );
    assert.deepEqual([first.statusCode, gone.statusCode, second.statusCode], [201, 201, 201]);
    const del = await staff.inject({
      method: 'DELETE',
      url: `/media/${gone.json<MediaShape>().id}`,
      headers: { 'idempotency-key': randomUUID() },
    });
    assert.equal(del.statusCode, 204, del.body);
    const live = [first.json<MediaShape>().id, second.json<MediaShape>().id];

    const key = randomUUID();
    const save = () =>
      staff.inject({
        method: 'PATCH',
        url: `/staff/class-meetings/${week.id}`,
        headers: { 'idempotency-key': key },
        payload: { revision: 0, homework: 'Sit at every door.' },
      });
    const signsBefore = r2.calls.filter((c) => c.method === 'signGetUrl').length;
    const answer = await save();
    assert.equal(answer.statusCode, 200, answer.body);
    const body = answer.json<WeekShape & { homework: string }>();
    assert.equal(body.homework, 'Sit at every door.');
    assert.deepEqual(
      body.media.map((m) => m.id),
      live,
    );
    for (const m of body.media) assert.ok(m.url.startsWith('https://stub.r2.invalid/'), m.url);
    const signsFirst = r2.calls.filter((c) => c.method === 'signGetUrl').length;
    assert.equal(signsFirst - signsBefore, 2, 'the first answer signed its two links');

    const { rows } = await pool.query<{ response_body: Record<string, unknown> }>(
      `SELECT response_body FROM idempotency_keys WHERE key = $1 AND endpoint = 'PATCH /staff/class-meetings/:id'`,
      [key],
    );
    assert.equal(rows.length, 1);
    const stored = rows[0]!.response_body;
    assert.equal('media' in stored, false, 'the stored week has no media');
    assert.doesNotMatch(JSON.stringify(stored), /stub\.r2\.invalid/, 'and no link');
    assert.equal(stored.homework, 'Sit at every door.');

    const replay = await save();
    assert.equal(replay.statusCode, 200, replay.body);
    assert.deepEqual(
      replay.json<WeekShape>().media.map((m) => m.id),
      live,
    );
    const signsReplay = r2.calls.filter((c) => c.method === 'signGetUrl').length;
    assert.equal(signsReplay - signsFirst, 2, "the replay's links were signed at the replay");
  });
});
