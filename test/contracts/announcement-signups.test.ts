import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, beforeEach, test, type TestContext } from 'node:test';
import { sql } from 'drizzle-orm';
import type {
  AnnouncementSignupStatusWire,
  AnnouncementWire,
  StaffAnnouncementSignupListWire,
  StaffAnnouncementWire,
} from '../../src/contracts/wire.js';
import { db } from '../../src/db/client.js';
import { withTransaction } from '../../src/db/tx.js';
import { announcementsCacheKey } from '../../src/db/repositories/announcementsRepository.js';
import { invalidatePattern } from '../../src/lib/cache.js';
import { defaultStripeClient } from '../../src/lib/stripe.js';
import { pgTimestampToIso } from '../../src/lib/pgTimestamp.js';
import { redis } from '../../src/redis.js';
import { buildApp } from '../../src/server.js';
import { FIXTURE_IDS } from './_fixture.js';
import { SKIP_WHEN_NO_DB, registerFixtureHooks } from './_harness.js';

/**
 * A family signs her dogs up on a Class or Event announcement (item 66; design
 * `designs/o-announce-signup.md` §2.6-§2.12, §4 SU1-SU8, SU10-SU12, SU14, SU15, §12 AM2, AM3).
 *
 * Every request goes through one `buildApp()`, the app `src/index.ts` serves, so the routes and
 * their guards are the ones production registers; principals ride the `X-Dev-Principal` bypass.
 *
 * The families are the design's own (§2): Lena Marsh (home Fayetteville; Juniper and Biscuit),
 * Sam Ortiz (home Bentonville; Pepper) and Kim (no name on file, no home campus; Moose). SU11 signs
 * the fixture family up instead, whose money rows the fixture's teardown owns.
 */

registerFixtureHooks();

const app = buildApp();
after(async () => {
  await app.close();
});

const AMBER = `staff:${FIXTURE_IDS.staffAmberId}:manager`;
const SHANTHI = `staff:${FIXTURE_IDS.staffShanthiId}:owner`;

interface Family {
  principal: string;
  ownerId: string;
  name: string | null;
  location: 'fayetteville' | 'bentonville' | null;
  dogs: Record<string, string>;
}

function family(name: string | null, location: Family['location'], dogNames: string[]): Family {
  const ownerId = randomUUID();
  return {
    principal: `owner:${ownerId}`,
    ownerId,
    name,
    location,
    dogs: Object.fromEntries(dogNames.map((dog) => [dog, randomUUID()])),
  };
}

const LENA = family('Lena Marsh', 'fayetteville', ['Juniper', 'Biscuit']);
const SAM = family('Sam Ortiz', 'bentonville', ['Pepper']);
const KIM = family(null, null, ['Moose']);
const FAMILIES = [LENA, SAM, KIM];
const JUNIPER = LENA.dogs['Juniper'] as string;
const BISCUIT = LENA.dogs['Biscuit'] as string;
const PEPPER = SAM.dogs['Pepper'] as string;
const MOOSE = KIM.dogs['Moose'] as string;

const FIXTURE_FAMILY = `owner:${FIXTURE_IDS.ownerId}`;

const FIXTURE_ANNOUNCEMENT_IDS = [
  FIXTURE_IDS.announcement1Id,
  FIXTURE_IDS.announcement2Id,
  FIXTURE_IDS.announcement3Id,
  FIXTURE_IDS.announcementExpiredId,
];

before(async () => {
  if (SKIP_WHEN_NO_DB.skip !== false) return;
  for (const f of FAMILIES) {
    await db.execute(
      sql`INSERT INTO owners (id, supabase_uid, name, email, location)
          VALUES (${f.ownerId}::uuid, ${randomUUID()}::uuid, ${f.name},
                  ${`signup-${f.ownerId}@example.invalid`}, ${f.location})`,
    );
    for (const [name, id] of Object.entries(f.dogs)) {
      await db.execute(
        sql`INSERT INTO dogs (id, owner_id, name, breed, birthdate)
            VALUES (${id}::uuid, ${f.ownerId}::uuid, ${name}, 'Mixed', '2024-03-10')`,
      );
    }
  }
});

after(async () => {
  if (SKIP_WHEN_NO_DB.skip !== false) return;
  const owners = FAMILIES.map((f) => f.ownerId);
  await db.execute(sql`DELETE FROM announcement_signups WHERE owner_id = ANY(${sql.param(owners)}::uuid[])`);
  await db.execute(sql`DELETE FROM dogs WHERE owner_id = ANY(${sql.param(owners)}::uuid[])`);
  await db.execute(sql`DELETE FROM owners WHERE id = ANY(${sql.param(owners)}::uuid[])`);
});

// Each case starts from an empty announcements cache and leaves no sign-up and no announcement of
// its own behind. Announcements are never hard-deleted in the product, so a sign-up's FK to its
// announcement has no cascade: its rows go first.
beforeEach(async () => {
  await invalidatePattern('ann:*');
});
afterEach(async () => {
  await db.execute(sql`DELETE FROM announcement_signups`);
  await db.execute(
    sql`DELETE FROM announcements WHERE id <> ALL(${sql.param(FIXTURE_ANNOUNCEMENT_IDS)}::uuid[])`,
  );
  await db.execute(
    sql`UPDATE dogs SET expired_at = NULL WHERE id = ANY(${sql.param(FAMILIES.flatMap((f) => Object.values(f.dogs)))}::uuid[])`,
  );
  await db.execute(
    sql`UPDATE owners SET expired_at = NULL WHERE id = ANY(${sql.param(FAMILIES.map((f) => f.ownerId))}::uuid[])`,
  );
  await invalidatePattern('ann:*');
});

// ---- requests ---------------------------------------------------------------------------

interface Answer {
  statusCode: number;
  body: string;
  json: () => unknown;
}

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';

function send(
  as: string,
  method: Method,
  url: string,
  payload?: unknown,
  key: string = randomUUID(),
): Promise<Answer> {
  const headers: Record<string, string> = { 'x-dev-principal': as };
  if (method !== 'GET') headers['idempotency-key'] = key;
  return app.inject({
    method,
    url,
    headers,
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
}

function signUp(who: Family | string, id: string, dogIds: string[], key?: string): Promise<Answer> {
  const as = typeof who === 'string' ? who : who.principal;
  return send(as, 'POST', `/announcements/${id}/signup`, { dog_ids: dogIds }, key);
}

function withdraw(who: Family | string, id: string, key?: string): Promise<Answer> {
  const as = typeof who === 'string' ? who : who.principal;
  return send(as, 'DELETE', `/announcements/${id}/signup`, undefined, key);
}

function statusOf(who: Family | string, id: string): Promise<Answer> {
  const as = typeof who === 'string' ? who : who.principal;
  return send(as, 'GET', `/announcements/${id}/signup`);
}

async function okStatus(res: Answer): Promise<AnnouncementSignupStatusWire> {
  assert.equal(res.statusCode, 200, res.body);
  return res.json() as AnnouncementSignupStatusWire;
}

/**
 * Amber posts an announcement at Fayetteville taking sign-ups (her worked example, §2.7). An
 * Event since S2 (items 115-121, `designs/o-announce-fixes.md` §5.1 R3): a Class post takes
 * classes, never a new sign-up (400 `announcement_action_refused`); the sign-up itself is the
 * same on either kind.
 */
async function agility(
  signup: { state: 'open' | 'closed'; capacity: number | null } = { state: 'open', capacity: 3 },
  extra: Record<string, unknown> = {},
): Promise<StaffAnnouncementWire> {
  const res = await send(AMBER, 'POST', '/staff/announcements', {
    category: 'event',
    title: 'Agility Foundations — new class in January',
    target_location: 'fayetteville',
    signup,
    ...extra,
  });
  assert.equal(res.statusCode, 201, res.body);
  return res.json() as StaffAnnouncementWire;
}

async function staffPatch(id: string, payload: unknown): Promise<StaffAnnouncementWire> {
  const res = await send(AMBER, 'PATCH', `/staff/announcements/${id}`, payload);
  assert.equal(res.statusCode, 200, res.body);
  return res.json() as StaffAnnouncementWire;
}

async function staffList(id: string): Promise<StaffAnnouncementSignupListWire> {
  const res = await send(AMBER, 'GET', `/staff/announcements/${id}/signups`);
  assert.equal(res.statusCode, 200, res.body);
  return res.json() as StaffAnnouncementSignupListWire;
}

async function staffRow(
  id: string,
  state: 'live' | 'removed' = 'live',
): Promise<StaffAnnouncementWire | undefined> {
  const res = await send(AMBER, 'GET', `/staff/announcements?state=${state}`);
  assert.equal(res.statusCode, 200, res.body);
  return (res.json() as StaffAnnouncementWire[]).find((r) => r.id === id);
}

async function familyRead(who: Family = LENA): Promise<AnnouncementWire[]> {
  const res = await send(who.principal, 'GET', '/announcements');
  assert.equal(res.statusCode, 200, res.body);
  return res.json() as AnnouncementWire[];
}

function errorCode(res: Answer): string | undefined {
  return (res.json() as { error?: { code?: string } }).error?.code;
}

function refused(res: Answer, status: number, code: string, why: string): void {
  assert.equal(res.statusCode, status, `${why}: ${res.body}`);
  assert.equal(errorCode(res), code, why);
}

type SignupRow = {
  id: string;
  owner_id: string;
  dog_id: string;
  signed_up_at: string;
  expired_at: string | null;
};

/** Every sign-up row of an announcement, withdrawn ones too, oldest first. */
async function rowsOf(announcementId: string): Promise<SignupRow[]> {
  const { rows } = await db.execute<SignupRow>(
    sql`SELECT id, owner_id, dog_id, signed_up_at::text AS signed_up_at, expired_at::text AS expired_at
          FROM announcement_signups WHERE announcement_id = ${announcementId}
         ORDER BY signed_up_at, dog_id`,
  );
  return rows;
}

function sorted(ids: readonly string[]): string[] {
  return [...ids].sort();
}

async function generation(): Promise<number> {
  return Number((await redis.get('ann:gen')) ?? '0');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Whether `answer` is still unanswered after `ms`. */
async function stillPendingAfter(ms: number, answer: Promise<unknown>): Promise<boolean> {
  const first = await Promise.race([
    answer.then(
      () => 'answered',
      () => 'answered',
    ),
    sleep(ms).then(() => 'pending'),
  ]);
  return first === 'pending';
}

/**
 * A hand-held transaction (SU5): it takes `lockAnnouncement` on the announcement and inserts one
 * sign-up row, then holds both until `release`. Started from a function of its own, so the pool
 * guard reads its opener as this test file.
 */
async function holdLockWithSignup(
  announcementId: string,
  ownerId: string,
  dogId: string,
): Promise<{ release: () => Promise<void> }> {
  const { lockAnnouncement } = await import('../../src/db/locks.js');
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  let locked!: () => void;
  const isLocked = new Promise<void>((resolve) => (locked = resolve));
  const held = withTransaction(async (tx) => {
    await lockAnnouncement(tx, announcementId);
    await tx.execute(
      sql`INSERT INTO announcement_signups (announcement_id, owner_id, dog_id)
          VALUES (${announcementId}::uuid, ${ownerId}::uuid, ${dogId}::uuid)`,
    );
    locked();
    await gate;
  });
  await Promise.race([isLocked, held]);
  let released = false;
  return {
    release: async () => {
      if (released) return;
      released = true;
      open();
      await held;
    },
  };
}

// ---- SU1 ----------------------------------------------------------------------------------

test(
  'SU1 Lena signs up Juniper and Biscuit: 200 with the count, not full, and her dogs; her GET answers the same',
  SKIP_WHEN_NO_DB,
  async () => {
    const row = await agility();
    const before = Date.now();
    const status = await okStatus(await signUp(LENA, row.id, [JUNIPER, BISCUIT]));
    assert.deepStrictEqual(
      { ...status, mine: status.mine && { ...status.mine, dog_ids: sorted(status.mine.dog_ids) } },
      {
        announcement_id: row.id,
        state: 'open',
        capacity: 3,
        dogs_signed_up: 2,
        full: false,
        mine: { dog_ids: sorted([JUNIPER, BISCUIT]), signed_up_at: status.mine?.signed_up_at },
      },
    );
    const at = Date.parse(status.mine?.signed_up_at ?? '');
    assert.ok(Math.abs(at - before) < 60_000, `signed_up_at ${status.mine?.signed_up_at} is now`);
    assert.deepStrictEqual(await okStatus(await statusOf(LENA, row.id)), status, 'her GET');

    // Kim, who has signed nothing up, reads the count without a `mine`.
    const kim = await okStatus(await statusOf(KIM, row.id));
    assert.equal(kim.dogs_signed_up, 2);
    assert.equal('mine' in kim, false, 'no mine when she has none');
  },
);

// ---- SU2 ----------------------------------------------------------------------------------

test(
  'SU2 capacity 3 with 3 dogs signed up: a new family adding one is 422 signup_full and writes no row',
  SKIP_WHEN_NO_DB,
  async () => {
    const row = await agility();
    await okStatus(await signUp(LENA, row.id, [JUNIPER, BISCUIT]));
    const kim = await okStatus(await signUp(KIM, row.id, [MOOSE]));
    assert.equal(kim.dogs_signed_up, 3);
    assert.equal(kim.full, true, '3 of 3');

    const rowsBefore = await rowsOf(row.id);
    refused(await signUp(SAM, row.id, [PEPPER]), 422, 'signup_full', 'Sam at 3 of 3');
    assert.deepStrictEqual(await rowsOf(row.id), rowsBefore, 'no row written');
    const sam = await okStatus(await statusOf(SAM, row.id));
    assert.equal(sam.full, true);
    assert.equal('mine' in sam, false);
  },
);

// ---- SU3 ----------------------------------------------------------------------------------

test(
  'SU3 a lowered capacity removes nobody; a change that only removes dogs is allowed, adding one back is 422 signup_full',
  SKIP_WHEN_NO_DB,
  async () => {
    const row = await agility();
    await okStatus(await signUp(LENA, row.id, [JUNIPER, BISCUIT]));
    await okStatus(await signUp(KIM, row.id, [MOOSE]));

    // 10:30 Amber lowers the capacity to 2 with 3 signed up: allowed, nobody removed.
    const lowered = await staffPatch(row.id, { signup: { capacity: 2 } });
    assert.deepStrictEqual(lowered.signup, {
      state: 'open',
      capacity: 2,
      dogs_signed_up: 3,
      families: 2,
    });
    const over = await okStatus(await statusOf(LENA, row.id));
    assert.equal(over.dogs_signed_up, 3);
    assert.equal(over.full, true, 'over capacity is full');

    // Lena drops Biscuit: it only removes, so it is allowed. 2 of 2, still full.
    const dropped = await okStatus(await signUp(LENA, row.id, [JUNIPER]));
    assert.equal(dropped.dogs_signed_up, 2);
    assert.equal(dropped.full, true);
    assert.deepStrictEqual(dropped.mine?.dog_ids, [JUNIPER]);

    // Adding him back: 2 - 1 + 2 = 3 > 2.
    refused(await signUp(LENA, row.id, [JUNIPER, BISCUIT]), 422, 'signup_full', 'Biscuit back');
    assert.equal((await okStatus(await statusOf(LENA, row.id))).dogs_signed_up, 2, 'not written');

    // Re-sending what she holds adds nothing, so it is answered even while full.
    const same = await okStatus(await signUp(KIM, row.id, [MOOSE]));
    assert.equal(same.dogs_signed_up, 2);
  },
);

test(
  'SU3b a removal while over capacity is allowed even when what is left is still over it (3 signed up, capacity 1, Lena drops Biscuit)',
  SKIP_WHEN_NO_DB,
  async () => {
    const row = await agility();
    await okStatus(await signUp(LENA, row.id, [JUNIPER, BISCUIT]));
    await okStatus(await signUp(KIM, row.id, [MOOSE]));
    await staffPatch(row.id, { signup: { capacity: 1 } });

    // 3 - 2 + 1 = 2 > 1: the events arithmetic alone would refuse this; it only removes.
    const dropped = await okStatus(await signUp(LENA, row.id, [JUNIPER]));
    assert.equal(dropped.dogs_signed_up, 2);
    assert.equal(dropped.full, true);
    assert.deepStrictEqual(dropped.mine?.dog_ids, [JUNIPER]);
  },
);

// ---- SU4 ----------------------------------------------------------------------------------

test(
  'SU4 closed: adding a dog is 422 signup_closed even with room; a withdrawal and a change that only removes are 200',
  SKIP_WHEN_NO_DB,
  async () => {
    const row = await agility({ state: 'open', capacity: 5 });
    await okStatus(await signUp(LENA, row.id, [JUNIPER, BISCUIT]));
    await okStatus(await signUp(KIM, row.id, [MOOSE]));

    // 11:00 Amber closes sign-ups.
    const closed = await staffPatch(row.id, { signup: { state: 'closed' } });
    assert.deepStrictEqual(closed.signup, {
      state: 'closed',
      capacity: 5,
      dogs_signed_up: 3,
      families: 2,
    });

    const kim = await withdraw(KIM, row.id);
    assert.equal(kim.statusCode, 200, kim.body);
    assert.deepStrictEqual(kim.json(), { ok: true });

    const dropped = await okStatus(await signUp(LENA, row.id, [JUNIPER]));
    assert.equal(dropped.state, 'closed');
    assert.equal(dropped.dogs_signed_up, 1);
    assert.equal(dropped.full, false, '1 of 5');

    refused(await signUp(SAM, row.id, [PEPPER]), 422, 'signup_closed', 'Sam, with room');
    refused(await signUp(LENA, row.id, [JUNIPER, BISCUIT]), 422, 'signup_closed', 'Biscuit back');
    refused(await signUp(KIM, row.id, [MOOSE]), 422, 'signup_closed', 'Moose back');
    assert.equal((await okStatus(await statusOf(SAM, row.id))).dogs_signed_up, 1);

    // Reopened, the room is there again.
    await staffPatch(row.id, { signup: { state: 'open' } });
    assert.equal((await okStatus(await signUp(SAM, row.id, [PEPPER]))).dogs_signed_up, 2);
  },
);

// ---- SU5 ----------------------------------------------------------------------------------

test(
  'SU5 two families racing for the last place are served one at a time: the second waits on the lock, then is 422 signup_full',
  SKIP_WHEN_NO_DB,
  async () => {
    const row = await agility();
    await okStatus(await signUp(LENA, row.id, [JUNIPER, BISCUIT]));

    // Kim's sign-up takes the last place in a transaction that has not committed.
    const held = await holdLockWithSignup(row.id, KIM.ownerId, MOOSE);
    const answers: Promise<Answer>[] = [];
    try {
      const sam = signUp(SAM, row.id, [PEPPER]);
      answers.push(sam);
      assert.equal(await stillPendingAfter(1000, sam), true, "Sam's sign-up waits on the lock");
      await held.release();
      refused(await sam, 422, 'signup_full', 'Sam after Kim committed');
    } finally {
      await held.release();
      await Promise.allSettled(answers);
    }
    const status = await okStatus(await statusOf(SAM, row.id));
    assert.equal(status.dogs_signed_up, 3);
    assert.equal(status.full, true);
  },
);

// ---- SU6 ----------------------------------------------------------------------------------

test(
  "SU6 another family's dog and a made-up id are both 404 and write nothing; duplicate ids and 11 dogs are 400",
  SKIP_WHEN_NO_DB,
  async () => {
    const row = await agility({ state: 'open', capacity: null });
    refused(await signUp(LENA, row.id, [PEPPER]), 404, 'not_found', "Sam's dog");
    refused(await signUp(LENA, row.id, [JUNIPER, PEPPER]), 404, 'not_found', 'hers and his');
    refused(await signUp(LENA, row.id, [randomUUID()]), 404, 'not_found', 'a made-up dog');
    assert.deepStrictEqual(await rowsOf(row.id), [], 'nothing written');

    refused(await signUp(LENA, row.id, [JUNIPER, JUNIPER]), 400, 'bad_request', 'Juniper twice');
    refused(
      await signUp(LENA, row.id, [JUNIPER, JUNIPER.toUpperCase()]),
      400,
      'bad_request',
      'Juniper twice, the second spelled in capitals',
    );
    const eleven = Array.from({ length: 11 }, () => randomUUID());
    refused(await signUp(LENA, row.id, eleven), 400, 'bad_request', '11 dogs');
    refused(await signUp(LENA, row.id, []), 400, 'bad_request', 'no dog');
    refused(
      await send(LENA.principal, 'POST', `/announcements/${row.id}/signup`, {
        dog_ids: [JUNIPER],
        note: 'see you there',
      }),
      400,
      'bad_request',
      'an unknown key',
    );
    refused(await signUp(LENA, row.id, ['not-a-dog']), 400, 'bad_request', 'not an id');
    assert.deepStrictEqual(await rowsOf(row.id), [], 'still nothing written');
  },
);

// ---- SU7 ----------------------------------------------------------------------------------

test(
  'SU7 staff are 403 on the three family routes and a family is 403 on the staff list; no credentials is 401',
  SKIP_WHEN_NO_DB,
  async () => {
    const row = await agility();
    await okStatus(await signUp(LENA, row.id, [JUNIPER]));
    const before = await rowsOf(row.id);

    refused(await statusOf(AMBER, row.id), 403, 'forbidden', 'staff GET');
    refused(await signUp(AMBER, row.id, [JUNIPER]), 403, 'forbidden', 'staff POST');
    refused(await withdraw(SHANTHI, row.id), 403, 'forbidden', 'staff DELETE');
    refused(
      await send(LENA.principal, 'GET', `/staff/announcements/${row.id}/signups`),
      403,
      'forbidden',
      'a family on the staff list',
    );
    const anonymous = await app.inject({ method: 'GET', url: `/announcements/${row.id}/signup` });
    assert.equal(anonymous.statusCode, 401, anonymous.body);
    assert.deepStrictEqual(await rowsOf(row.id), before, 'nothing written');
  },
);

// ---- SU8 ----------------------------------------------------------------------------------

test(
  'SU8 a removed announcement: her status and a sign-up are 404, her withdrawal still works (200, rows expired), and staff still read the list',
  SKIP_WHEN_NO_DB,
  async () => {
    const row = await agility();
    await okStatus(await signUp(LENA, row.id, [JUNIPER]));
    await okStatus(await signUp(KIM, row.id, [MOOSE]));

    // 14 Dec Shanthi deletes the announcement with both still on the list.
    const removed = await send(SHANTHI, 'DELETE', `/staff/announcements/${row.id}`);
    assert.equal(removed.statusCode, 200, removed.body);

    refused(await statusOf(LENA, row.id), 404, 'not_found', 'her status');
    refused(await signUp(SAM, row.id, [PEPPER]), 404, 'not_found', 'a new sign-up');
    refused(await signUp(LENA, row.id, [JUNIPER]), 404, 'not_found', 'her re-send');

    const lena = await withdraw(LENA, row.id);
    assert.equal(lena.statusCode, 200, lena.body);
    assert.deepStrictEqual(lena.json(), { ok: true });
    const lenaRows = (await rowsOf(row.id)).filter((r) => r.owner_id === LENA.ownerId);
    assert.equal(lenaRows.length, 1);
    assert.notEqual(lenaRows[0]?.expired_at, null, 'her row is expired, never deleted');

    const list = await staffList(row.id);
    assert.deepStrictEqual(
      list.families.map((f) => f.owner_id),
      [KIM.ownerId],
      'the remaining family',
    );
    assert.equal(list.dogs_signed_up, 1);
    assert.deepStrictEqual((await staffRow(row.id, 'removed'))?.signup, {
      state: 'open',
      capacity: 3,
      dogs_signed_up: 1,
      families: 1,
    });

    // A withdrawal with nothing signed up is a no-op 200; an id that never existed is 404.
    const again = await withdraw(LENA, row.id);
    assert.equal(again.statusCode, 200, again.body);
    refused(await withdraw(LENA, randomUUID()), 404, 'not_found', 'an unknown announcement');
    refused(await statusOf(LENA, randomUUID()), 404, 'not_found', 'status of an unknown id');
    const unknownList = await send(AMBER, 'GET', `/staff/announcements/${randomUUID()}/signups`);
    refused(unknownList, 404, 'not_found', 'the staff list of an unknown id');
  },
);

test(
  'an announcement that takes no sign-up: her status and a sign-up are 404; the staff list answers state none and no family',
  SKIP_WHEN_NO_DB,
  async () => {
    const res = await send(AMBER, 'POST', '/staff/announcements', {
      category: 'class',
      title: 'Group Manners 1 starts in January',
      target_location: null,
    });
    assert.equal(res.statusCode, 201, res.body);
    const row = res.json() as StaffAnnouncementWire;
    assert.equal('signup' in row, false);
    refused(await statusOf(LENA, row.id), 404, 'not_found', 'status');
    refused(await signUp(LENA, row.id, [JUNIPER]), 404, 'not_found', 'sign-up');
    assert.deepStrictEqual(await staffList(row.id), {
      announcement_id: row.id,
      state: 'none',
      dogs_signed_up: 0,
      families: [],
    });
  },
);

// ---- the staff list -------------------------------------------------------------------------

test(
  'the staff list: families in the order of their earliest counted dog, each with her name (or null), home campus, dogs and time',
  SKIP_WHEN_NO_DB,
  async () => {
    const row = await agility({ state: 'open', capacity: 3 });
    const kim = await okStatus(await signUp(KIM, row.id, [MOOSE]));
    await sleep(15);
    await okStatus(await signUp(LENA, row.id, [JUNIPER]));
    await sleep(15);
    await okStatus(await signUp(LENA, row.id, [JUNIPER, BISCUIT]));
    await staffPatch(row.id, { signup: { capacity: 2 } });

    const list = await staffList(row.id);
    const lenaRows = (await rowsOf(row.id)).filter((r) => r.owner_id === LENA.ownerId);
    const juniperAt = pgTimestampToIso(lenaRows.find((r) => r.dog_id === JUNIPER)?.signed_up_at ?? '');
    assert.deepStrictEqual(list, {
      announcement_id: row.id,
      state: 'open',
      capacity: 2,
      dogs_signed_up: 3,
      families: [
        {
          owner_id: KIM.ownerId,
          owner_name: null,
          location: null,
          signed_up_at: kim.mine?.signed_up_at,
          dogs: [{ dog_id: MOOSE, name: 'Moose' }],
        },
        {
          owner_id: LENA.ownerId,
          owner_name: 'Lena Marsh',
          location: 'fayetteville',
          signed_up_at: juniperAt,
          dogs: [
            { dog_id: JUNIPER, name: 'Juniper' },
            { dog_id: BISCUIT, name: 'Biscuit' },
          ],
        },
      ],
    });

    // The staff row's counts are the same rule's.
    assert.deepStrictEqual((await staffRow(row.id))?.signup, {
      state: 'open',
      capacity: 2,
      dogs_signed_up: 3,
      families: 2,
    });
    // Any staff role reads it.
    const trainer = await send(
      `staff:${FIXTURE_IDS.staffDonavanId}:trainer`,
      'GET',
      `/staff/announcements/${row.id}/signups`,
    );
    assert.equal(trainer.statusCode, 200, trainer.body);
  },
);

// ---- SU10 ---------------------------------------------------------------------------------

test(
  "SU10 a change keeps a kept dog's row and signed_up_at; a dropped dog's row is expired, never deleted",
  SKIP_WHEN_NO_DB,
  async () => {
    const row = await agility({ state: 'open', capacity: null });
    const first = await okStatus(await signUp(LENA, row.id, [JUNIPER]));
    const [juniperRow] = await rowsOf(row.id);
    assert.ok(juniperRow);
    await sleep(25);

    const both = await okStatus(await signUp(LENA, row.id, [BISCUIT, JUNIPER]));
    assert.equal(both.mine?.signed_up_at, first.mine?.signed_up_at, 'her earliest is still Juniper');
    const afterAdd = await rowsOf(row.id);
    assert.equal(afterAdd.length, 2);
    assert.deepStrictEqual(
      afterAdd.find((r) => r.dog_id === JUNIPER),
      juniperRow,
      'Juniper keeps her row and her time',
    );

    await sleep(25);
    await okStatus(await signUp(LENA, row.id, [JUNIPER]));
    const afterDrop = await rowsOf(row.id);
    assert.deepStrictEqual(afterDrop.find((r) => r.dog_id === JUNIPER), juniperRow);
    const biscuit = afterDrop.filter((r) => r.dog_id === BISCUIT);
    assert.equal(biscuit.length, 1, 'his row is kept');
    assert.notEqual(biscuit[0]?.expired_at, null, 'and expired');

    // Re-adding him later is a new row with a new time; her earliest stays Juniper's.
    await sleep(25);
    const readded = await okStatus(await signUp(LENA, row.id, [JUNIPER, BISCUIT]));
    assert.equal(readded.mine?.signed_up_at, first.mine?.signed_up_at);
    assert.equal((await rowsOf(row.id)).filter((r) => r.dog_id === BISCUIT).length, 2);
  },
);

test(
  'a retry under one Idempotency-Key replays the stored answer and writes nothing more; the key on another body is 422 idempotency_mismatch',
  SKIP_WHEN_NO_DB,
  async () => {
    const row = await agility();
    const key = randomUUID();
    const first = await signUp(LENA, row.id, [JUNIPER], key);
    assert.equal(first.statusCode, 200, first.body);
    await okStatus(await signUp(KIM, row.id, [MOOSE]));
    const replay = await signUp(LENA, row.id, [JUNIPER], key);
    assert.equal(replay.statusCode, 200, replay.body);
    assert.deepStrictEqual(replay.json(), first.json(), 'the stored answer, not a new count');
    assert.equal((await rowsOf(row.id)).length, 2);
    refused(
      await signUp(LENA, row.id, [JUNIPER, BISCUIT], key),
      422,
      'idempotency_mismatch',
      'the key on another body',
    );
    refused(
      await signUp(LENA, randomUUID(), [JUNIPER], key),
      422,
      'idempotency_mismatch',
      'the key on another announcement',
    );
  },
);

// ---- SU11 ---------------------------------------------------------------------------------

test(
  'SU11 money: signing up, changing, refusals, withdrawing, and every staff sign-up write move no charge, ledger row, invoice or refund, and call Stripe never',
  SKIP_WHEN_NO_DB,
  async (t: TestContext) => {
    const stripeCalls: string[] = [];
    for (const [name, value] of Object.entries(defaultStripeClient)) {
      if (typeof value !== 'function') continue;
      t.mock.method(defaultStripeClient, name as keyof typeof defaultStripeClient, () => {
        stripeCalls.push(name);
        throw new Error(`Stripe ${name} called by a sign-up`);
      });
    }
    const money = async (): Promise<Record<string, string>> => {
      const { rows } = await db.execute<Record<string, string>>(
        sql`SELECT (SELECT count(*) FROM charges)::text AS charges,
                   (SELECT count(*) FROM credit_ledger)::text AS credit_ledger,
                   (SELECT count(*) FROM invoices)::text AS invoices,
                   (SELECT count(*) FROM refunds)::text AS refunds`,
      );
      return rows[0] as Record<string, string>;
    };
    const before = await money();

    // The fixture family (her card and her pools on file) signs up, changes, is refused, withdraws.
    const waffles = FIXTURE_IDS.dog1Id;
    const lola = FIXTURE_IDS.dog2Id;
    const row = await agility({ state: 'open', capacity: 2 });
    await okStatus(await signUp(FIXTURE_FAMILY, row.id, [waffles]));
    await okStatus(await signUp(FIXTURE_FAMILY, row.id, [waffles, lola]));
    await okStatus(await statusOf(FIXTURE_FAMILY, row.id));
    refused(await signUp(SAM, row.id, [PEPPER]), 422, 'signup_full', 'full');
    await staffPatch(row.id, { signup: { capacity: 1 } });
    await okStatus(await signUp(FIXTURE_FAMILY, row.id, [lola]));
    await staffPatch(row.id, { signup: { state: 'closed' } });
    refused(await signUp(SAM, row.id, [PEPPER]), 422, 'signup_closed', 'closed');
    await staffList(row.id);
    assert.equal((await withdraw(FIXTURE_FAMILY, row.id)).statusCode, 200);
    await staffPatch(row.id, { signup: null });
    await staffPatch(row.id, { signup: { capacity: 4 } });
    await okStatus(await signUp(FIXTURE_FAMILY, row.id, [waffles]));
    assert.equal((await send(SHANTHI, 'DELETE', `/staff/announcements/${row.id}`)).statusCode, 200);
    assert.equal((await withdraw(FIXTURE_FAMILY, row.id)).statusCode, 200);

    assert.deepStrictEqual(await money(), before, 'no money row moved');
    assert.deepStrictEqual(stripeCalls, [], 'Stripe never called');
  },
);

// ---- SU12 ---------------------------------------------------------------------------------

test(
  "SU12 a family's sign-up never touches the family read's cache; a staff capacity edit bumps it and the read shows the new capacity at once",
  SKIP_WHEN_NO_DB,
  async () => {
    const row = await agility();
    const primed = await familyRead();
    assert.deepStrictEqual(primed.find((r) => r.id === row.id)?.signup, {
      state: 'open',
      capacity: 3,
    });
    const gen = await generation();
    assert.equal(await redis.exists(announcementsCacheKey(String(gen), null)), 1, 'primed');

    await okStatus(await signUp(LENA, row.id, [JUNIPER]));
    assert.equal((await withdraw(LENA, row.id)).statusCode, 200);
    await okStatus(await signUp(KIM, row.id, [MOOSE]));
    assert.equal(await generation(), gen, 'a sign-up bumps nothing');
    assert.equal(await redis.exists(announcementsCacheKey(String(gen), null)), 1, 'nor wipes');

    await staffPatch(row.id, { signup: { capacity: 8 } });
    assert.equal(await generation(), gen + 1, 'the staff edit bumps');
    assert.deepStrictEqual((await familyRead()).find((r) => r.id === row.id)?.signup, {
      state: 'open',
      capacity: 8,
    });
    await staffPatch(row.id, { signup: { state: 'closed' } });
    assert.deepStrictEqual((await familyRead()).find((r) => r.id === row.id)?.signup, {
      state: 'closed',
      capacity: 8,
    });
  },
);

// ---- SU14 ---------------------------------------------------------------------------------

test(
  "SU14 the family read omits signup when the announcement takes none, and omits capacity when there is no limit",
  SKIP_WHEN_NO_DB,
  async () => {
    const none = await send(AMBER, 'POST', '/staff/announcements', {
      category: 'event',
      title: 'Puppy social Saturday',
      target_location: 'bentonville',
    });
    assert.equal(none.statusCode, 201, none.body);
    const noLimit = await agility({ state: 'open', capacity: null });
    const capped = await agility({ state: 'closed', capacity: 12 });

    const family = await familyRead(SAM);
    const byId = (id: string) => family.find((r) => r.id === id);
    const noneRow = byId((none.json() as StaffAnnouncementWire).id);
    assert.ok(noneRow);
    assert.equal('signup' in noneRow, false, 'no signup key at all');
    assert.deepStrictEqual(byId(noLimit.id)?.signup, { state: 'open' });
    assert.deepStrictEqual(byId(capped.id)?.signup, { state: 'closed', capacity: 12 });
    for (const row of family) {
      if (row.signup !== undefined) {
        assert.deepStrictEqual(Object.keys(row.signup).sort(), row.signup.capacity === undefined ? ['state'] : ['capacity', 'state']);
      }
    }
    // The fixture rows, posted before sign-ups, carry none.
    for (const id of FIXTURE_ANNOUNCEMENT_IDS) {
      const fixtureRow = byId(id);
      if (fixtureRow !== undefined) assert.equal('signup' in fixtureRow, false, id);
    }
  },
);

// ---- AM3 ----------------------------------------------------------------------------------

test(
  "AM3 a list an old process cached without the sign-up fields is refused and re-read, never served without the sign-up",
  SKIP_WHEN_NO_DB,
  async () => {
    const row = await agility();
    const gen = String(await generation());
    // What a Part 1 process stores under the same generation's key: its projection, which
    // has no sign-up columns.
    const { rows } = await db.execute<Record<string, unknown>>(
      sql`SELECT id, category, title, body, published_at AS "publishedAt",
                 deep_link_path AS "deepLinkPath", cta_label AS "ctaLabel", cta_kind AS "ctaKind",
                 cta_target AS "ctaTarget", target_location AS "targetLocation"
            FROM announcements WHERE expired_at IS NULL
           ORDER BY is_pinned DESC, published_at DESC, id ASC`,
    );
    const oldShape = rows.map((r) => ({ ...r, publishedAt: String(r['publishedAt']) }));
    await redis.set(announcementsCacheKey(gen, null), JSON.stringify(oldShape), 'EX', 300);

    const read = await familyRead();
    assert.deepStrictEqual(read.find((r) => r.id === row.id)?.signup, {
      state: 'open',
      capacity: 3,
    });
    const cached = await redis.get(announcementsCacheKey(gen, null));
    assert.ok(cached !== null && cached.includes('signupState'), 'the re-read replaced it');
  },
);

// ---- SU15 ---------------------------------------------------------------------------------

test(
  'SU15 a dog removed from her account, or a removed family, leaves every count, list and her own sign-up at once, and the place reopens',
  SKIP_WHEN_NO_DB,
  async () => {
    const row = await agility();
    await okStatus(await signUp(LENA, row.id, [JUNIPER, BISCUIT]));
    await okStatus(await signUp(KIM, row.id, [MOOSE]));
    assert.equal((await okStatus(await statusOf(SAM, row.id))).full, true, '3 of 3');

    // Wed 9 Dec Lena removes Biscuit from her account (the real dog delete route).
    const removedDog = await send(LENA.principal, 'DELETE', `/dogs/${BISCUIT}`);
    assert.equal(removedDog.statusCode, 204, removedDog.body);

    const lena = await okStatus(await statusOf(LENA, row.id));
    assert.equal(lena.dogs_signed_up, 2);
    assert.equal(lena.full, false);
    assert.deepStrictEqual(lena.mine?.dog_ids, [JUNIPER]);
    const list = await staffList(row.id);
    assert.equal(list.dogs_signed_up, 2);
    assert.deepStrictEqual(
      list.families.find((f) => f.owner_id === LENA.ownerId)?.dogs,
      [{ dog_id: JUNIPER, name: 'Juniper' }],
    );
    assert.deepStrictEqual((await staffRow(row.id))?.signup, {
      state: 'open',
      capacity: 3,
      dogs_signed_up: 2,
      families: 2,
    });
    const biscuitRows = (await rowsOf(row.id)).filter((r) => r.dog_id === BISCUIT);
    assert.equal(biscuitRows[0]?.expired_at, null, 'his row is left as it is');

    // Sam takes the reopened place.
    const sam = await okStatus(await signUp(SAM, row.id, [PEPPER]));
    assert.equal(sam.dogs_signed_up, 3);
    assert.equal(sam.full, true);

    // Kim's account is removed: her dogs leave every count.
    await db.execute(sql`UPDATE owners SET expired_at = now() WHERE id = ${KIM.ownerId}`);
    const afterKim = await okStatus(await statusOf(SAM, row.id));
    assert.equal(afterKim.dogs_signed_up, 2);
    assert.equal(afterKim.full, false);
    const listAfterKim = await staffList(row.id);
    assert.deepStrictEqual(
      sorted(listAfterKim.families.map((f) => f.owner_id)),
      sorted([LENA.ownerId, SAM.ownerId]),
    );
    assert.deepStrictEqual((await staffRow(row.id))?.signup, {
      state: 'open',
      capacity: 3,
      dogs_signed_up: 2,
      families: 2,
    });
  },
);
