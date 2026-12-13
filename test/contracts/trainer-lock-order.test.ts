import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, test } from 'node:test';
import { eq, inArray } from 'drizzle-orm';
import pg from 'pg';
import type { Principal } from '../../src/auth/principal.js';
import { db } from '../../src/db/client.js';
import {
  agreementSignatures,
  bookings,
  dogVaccines,
  notifications,
  paymentMethods,
  pendingRequests,
  scheduledNotifications,
} from '../../src/db/schema/schema.js';
import { FIXTURE_IDS } from './_fixture.js';
import {
  SKIP_WHEN_NO_DB,
  plantFamily,
  registerFixtureHooks,
  registerRequestServicesOn,
  removeFamilies,
} from './_harness.js';
import { waitForBlockedBackends } from './_poolFixture.js';
import * as rs from './_requestServices.js';
import * as sb from './_staffServiceBook.js';

/**
 * `lockTrainer` (`db/locks.ts`; designs/approval-system-103.md R3.3, R4.5 D.5): the lesson
 * approve, the lesson suggestion and her yes to one serialise on the trainer, on real connections.
 * The approve refuses nothing new (a clash warns in the portal, and staff may book over it), so two
 * approves for one hour both book; her yes after one of them is refused. Nobody deadlocks (40P01).
 */

registerFixtureHooks();
registerRequestServicesOn();

const otherFamilies: string[] = [];

afterEach(async () => {
  const ids = otherFamilies.splice(0);
  if (ids.length > 0) {
    await db.delete(scheduledNotifications).where(inArray(scheduledNotifications.ownerId, ids));
    await db.delete(notifications).where(inArray(notifications.ownerId, ids));
    await db.delete(pendingRequests).where(inArray(pendingRequests.ownerId, ids));
    await db.delete(bookings).where(inArray(bookings.ownerId, ids));
    await db.delete(paymentMethods).where(inArray(paymentMethods.ownerId, ids));
    await db.delete(agreementSignatures).where(inArray(agreementSignatures.ownerId, ids));
  }
  await removeFamilies();
  await rs.clearRequestServiceRows();
});

/** A second family that passes the booking gates: a card, the signatures and the vaccines. */
async function tess(): Promise<{ ownerId: string; dogId: string }> {
  const family = await plantFamily('Tess');
  otherFamilies.push(family.ownerId);
  await db.insert(paymentMethods).values({
    ownerId: family.ownerId,
    stripePaymentMethodId: `pm_a103_${randomUUID()}`,
    brand: 'visa',
    last4: '4242',
    expMonth: 12,
    expYear: 2030,
    cardholderName: 'Tess',
    isDefault: true,
  });
  const signed = await db
    .select({ key: agreementSignatures.documentKey, version: agreementSignatures.version })
    .from(agreementSignatures)
    .where(eq(agreementSignatures.ownerId, FIXTURE_IDS.ownerId));
  await db.insert(agreementSignatures).values(
    signed.map((s) => ({
      ownerId: family.ownerId,
      documentKey: s.key,
      version: s.version,
      signedAt: '2026-04-01T15:00:00Z',
    })),
  );
  const expiresAt = new Date(Date.now() + 5 * 365 * 86_400_000).toISOString().slice(0, 10);
  await db.insert(dogVaccines).values(
    [FIXTURE_IDS.requiredVaccineRabiesKey, FIXTURE_IDS.requiredVaccineBordetellaKey].map((key) => ({
      dogId: family.dogId,
      name: key,
      requirementKey: key,
      expiresAt,
    })),
  );
  return family;
}

/** A third connection holding Rachel's lock (`trainer:<id>`) until `release`. */
async function holdRachel(): Promise<{ release: () => Promise<void> }> {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  await client.query('BEGIN');
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
    `trainer:${FIXTURE_IDS.staffRachelId}`,
  ]);
  let open = true;
  return {
    release: async () => {
      if (!open) return;
      open = false;
      await client.query('COMMIT').catch(() => undefined);
      await client.end();
    },
  };
}

type Res = { statusCode: number; body: string };

/** Both roads queue on Rachel's lock, in this order; then it is let go. */
async function inOrder(first: () => Promise<Res>, second: () => Promise<Res>): Promise<Res[]> {
  const held = await holdRachel();
  const fired: Promise<Res>[] = [];
  try {
    fired.push(first());
    await waitForBlockedBackends(1);
    fired.push(second());
    await waitForBlockedBackends(2);
    await held.release();
    return await Promise.all(fired);
  } finally {
    await held.release();
    await Promise.allSettled(fired);
  }
}

/** When Rachel teaches, over both families. */
async function rachelsLessons(): Promise<string[]> {
  const rows = await db
    .select({ id: bookings.id, at: bookings.scheduledAt, category: bookings.category })
    .from(bookings)
    .where(eq(bookings.trainerStaffId, FIXTURE_IDS.staffRachelId));
  return rows
    .filter((r) => r.category === 'private-lesson')
    .map((r) => new Date(r.at.replace(' ', 'T').replace(/\+00$/, 'Z')).toISOString())
    .filter((at) => at === rs.LESSON_TIMES[0]);
}

describe('two roads to one hour of Rachel’s', () => {
  test(
    'two lesson approves by two families for Sat 6 Jun 10:00: both book, serialised on the trainer, no deadlock',
    SKIP_WHEN_NO_DB,
    async () => {
      const other = await tess();
      const mine = await rs.plantRequest({ category: 'private-lesson' });
      const hers = await rs.plantRequest({
        category: 'private-lesson',
        ownerId: other.ownerId,
        dogIds: [other.dogId],
      });
      const answers = await rs.movesNothing(() =>
        inOrder(
          () => rs.approveLesson(mine),
          () => rs.approveLesson(hers),
        ),
      );
      assert.deepEqual(answers.map((a) => rs.answered(a).status), ['converted', 'converted']);
      assert.equal((await rachelsLessons()).length, 2);
    },
  );

  for (const order of ['the approve first', 'her yes first'] as const) {
    test(`an approve against her yes to a suggestion at that hour, ${order}`, SKIP_WHEN_NO_DB, async () => {
      const other = await tess();
      const theirs = await rs.plantRequest({
        category: 'private-lesson',
        ownerId: other.ownerId,
        dogIds: [other.dogId],
      });
      // Not one of her own times, so it can be suggested; it is one of theirs.
      const mine = await rs.plantRequest({
        category: 'private-lesson',
        preferredDates: [rs.LESSON_TIMES[2]],
      });
      const { countered_at } = rs.answered(
        await rs.counterLesson(mine, { scheduled_at: rs.LESSON_TIMES[0] }),
      );
      const approve = () => rs.approveLesson(theirs);
      const yes = () => rs.confirm(mine, { payload: { countered_at } });
      if (order === 'the approve first') {
        const [approved, refused] = await inOrder(approve, yes);
        rs.answered(approved as Res);
        assert.equal(refused?.statusCode, 409, refused?.body);
        assert.equal(rs.errorCode(refused as Res), 'trainer_unavailable');
        assert.equal((await rachelsLessons()).length, 1);
        assert.equal((await rs.requestRow(mine))?.status, 'approved-awaiting-payment');
      } else {
        // The approve after her yes books over it (L6, told to Allison).
        const answers = await inOrder(yes, approve);
        assert.deepEqual(answers.map((a) => a.statusCode), [200, 200]);
        assert.equal((await rachelsLessons()).length, 2);
      }
    });
  }

  test('two suggestions for one hour both stand: a suggestion holds nothing (soft holds are Slice 3)', SKIP_WHEN_NO_DB, async () => {
    const one = await rs.plantRequest({ category: 'private-lesson' });
    const two = await rs.plantRequest({ category: 'private-lesson', dogIds: [FIXTURE_IDS.dog2Id] });
    const answers = await inOrder(
      () => rs.counterLesson(one),
      () => rs.counterLesson(two),
    );
    assert.deepEqual(answers.map((a) => a.statusCode), [200, 200]);
  });
});

/**
 * Item 85 part 2 (designs/o-staff-book-2.md §2.3 "Locks", §4 L7a, L7b): the staff lesson book
 * takes claim → the trainer's staff row `FOR SHARE` → its dogs ascending → the trainer, on real
 * connections, against her yes and against itself.
 */
describe('the staff lesson book on real connections', () => {
  const staffBook = (over: Record<string, unknown>) =>
    sb.postLesson(sb.staffServiceApp().app, FIXTURE_IDS.ownerId, sb.lessonBody({ scheduled_at: rs.LESSON_TIMES[0], ...over }));

  for (const order of ['the staff book first', 'her yes first'] as const) {
    test(`L7a: a staff book (Family A) and her yes (Family B) for Trainer A’s same hour, ${order}: one books, one 409 trainer_unavailable`, SKIP_WHEN_NO_DB, async () => {
      const other = await tess();
      const theirs = await rs.plantRequest({
        category: 'private-lesson',
        ownerId: other.ownerId,
        dogIds: [other.dogId],
        preferredDates: [rs.LESSON_TIMES[2]],
      });
      const { countered_at } = rs.answered(
        await rs.counterLesson(theirs, { scheduled_at: rs.LESSON_TIMES[0] }),
      );
      const book = () => staffBook({});
      const yes = () =>
        rs.confirm(theirs, {
          app: rs.ownerApp(undefined, (other as unknown as { principal: Principal }).principal),
          payload: { countered_at },
        });
      const [won, lost] =
        order === 'the staff book first' ? await inOrder(book, yes) : await inOrder(yes, book);
      assert.equal(won?.statusCode, order === 'the staff book first' ? 201 : 200, won?.body);
      assert.equal(lost?.statusCode, 409, lost?.body);
      assert.equal(rs.errorCode(lost as Res), 'trainer_unavailable');
      assert.equal((await rachelsLessons()).length, 1);
    });
  }

  test('L7b: two staff books of Dog A at one hour, with two trainers: one 201, one 409 naming the first', SKIP_WHEN_NO_DB, async () => {
    const held = await rs.holdDogLock(FIXTURE_IDS.dog1Id);
    const fired: Promise<Res>[] = [];
    try {
      fired.push(staffBook({}));
      await waitForBlockedBackends(1);
      fired.push(staffBook({ trainer_staff_id: FIXTURE_IDS.staffShanthiId }));
      await waitForBlockedBackends(2);
      await held.release();
      const [first, second] = await Promise.all(fired);
      assert.equal(first?.statusCode, 201, first?.body);
      assert.equal(second?.statusCode, 409, second?.body);
      assert.equal(rs.errorCode(second as Res), 'conflict');
      assert.equal(
        rs.errorMessage(second as Res),
        `${await sb.dogName(FIXTURE_IDS.dog1Id)} already has a private lesson Sat 6 Jun 10:00–11:00 with ${await sb.staffName(FIXTURE_IDS.staffRachelId)}, so nothing was booked.`,
      );
    } finally {
      await held.release();
      await Promise.allSettled(fired);
    }
    assert.equal((await rs.testBookings()).length, 1);
  });
});
