import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { asc, eq, inArray, like, or, sql } from 'drizzle-orm';
import { db } from '../_poolBoundDb.js';
import type {
  AnnouncementPushSummary,
  StaffAnnouncementWire,
} from '../../src/contracts/wire.js';
import {
  agreementSignatures,
  announcementSignups,
  bookings,
  cohorts,
  deviceTokens,
  dogs,
  eventRsvps,
  events,
  notifications,
  owners,
  paymentMethods,
  reportsSettings,
  scheduledNotifications,
  type LocationKey,
} from '../../src/db/schema/schema.js';
import { invalidatePattern } from '../../src/lib/cache.js';
import { pgTimestampToIso } from '../../src/lib/pgTimestamp.js';
import { registerStaffAnnouncementsRoute } from '../../src/routes/staffAnnouncements.js';
import { FIXTURE_IDS } from './_fixture.js';
import { FIXTURE_MANAGER_PRINCIPAL, makeContractApp } from './_harness.js';

/**
 * Shared ground for the announcement-push pins (item 115; design `designs/o-announce-fixes.md`
 * §13, P-S1-1 … P-S1-12). Every pin drives the real route on a contract app whose clock it
 * holds (§13's head: `registerStaffAnnouncementsRoute(app, { now })`, moved between requests,
 * never `t.mock.timers`, never a direct `published_at` UPDATE), and reads the queue rows the
 * route wrote. The families are this file's own owners, each with or without a phone (a
 * `device_tokens` row), cleaned after every test.
 *
 * The audience counts every family in the database with a token row, so a pin's `families`
 * is exact only when no other owner holds one: `assertNoOtherPhones` checks that first and
 * fails loudly, rather than letting a leak elsewhere read as a product bug here.
 *
 * S2 (items 115-121, §13 P-S2-*) extends it: a class (`makeRun`, a cohort of a fixture class) a
 * family is enrolled in (`book` with `category: 'group-class'`), an event (`makeEvent`) and an
 * RSVP to it (`rsvp`), and the raw request (`request`) for a refusal's answer. Each is cleaned
 * with the rest by `cleanAnnouncementPush`.
 */

// ---- the clock ----------------------------------------------------------------------------

/** A mutable clock the route reads on every request. */
export interface Clock {
  at: Date;
}

/**
 * O-ANNOUNCE-FIXES S3 (the build brief's item 6, main's DECISIONS 1634-1635): `S3_SHIFT_YEARS`
 * (default 0) moves every instant below on by whole years, so a run with it set shows that no arm
 * reads the real clock. January stays CST in any year; the weekday names below are 2027's.
 */
const SHIFT_YEARS = Number(process.env['S3_SHIFT_YEARS'] ?? '0');

function at(iso: string): Date {
  const instant = new Date(iso);
  instant.setUTCFullYear(instant.getUTCFullYear() + SHIFT_YEARS);
  return instant;
}

/** Instants of the pins, written out in UTC (Chicago is UTC−6 in January, CST). */
export const AT = {
  /** Tue 12 Jan 2027 14:00 CST (outside the quiet window). */
  tue1400: at('2027-01-12T20:00:00Z'),
  tue1402: at('2027-01-12T20:02:00Z'),
  /** Tue 12 Jan 2027 21:00 CST: the window's first minute. */
  tue2100: at('2027-01-13T03:00:00Z'),
  tue2140: at('2027-01-13T03:40:00Z'),
  tue2145: at('2027-01-13T03:45:00Z'),
  tue2150: at('2027-01-13T03:50:00Z'),
  tue2152: at('2027-01-13T03:52:00Z'),
  tue2153: at('2027-01-13T03:53:00Z'),
  tue2154: at('2027-01-13T03:54:00Z'),
  tue2155: at('2027-01-13T03:55:00Z'),
  tue2156: at('2027-01-13T03:56:00Z'),
  /** Wed 13 Jan 2027 07:30 / 07:59 / 08:00 / 09:00 / 21:30 CST. */
  wed0730: at('2027-01-13T13:30:00Z'),
  wed0759: at('2027-01-13T13:59:00Z'),
  wed0800: at('2027-01-13T14:00:00Z'),
  wed0900: at('2027-01-13T15:00:00Z'),
  wed2130: at('2027-01-14T03:30:00Z'),
  /** Wed 13 Jan 2027 08:01 CST: where a post made Tue night waits (`H`). */
  wed0801: at('2027-01-13T14:01:00Z'),
  /** Thu 14 Jan 2027 14:00:20 CST. */
  thu140020: at('2027-01-14T20:00:20Z'),
} as const;

export const WED_0801_ISO = AT.wed0801.toISOString();

// ---- the app ------------------------------------------------------------------------------

export interface Answer {
  statusCode: number;
  body: string;
  json: () => unknown;
}

export type PostAnswer = StaffAnnouncementWire & { push?: AnnouncementPushSummary };

/** A staff app (Amber, a manager) whose clock is `clock.at` at each request. */
export function staffApp(clock: Clock): ReturnType<typeof makeContractApp>['app'] {
  const { app, authenticate } = makeContractApp(FIXTURE_MANAGER_PRINCIPAL);
  registerStaffAnnouncementsRoute(app, { authenticate, now: () => clock.at });
  return app;
}

type App = ReturnType<typeof staffApp>;

async function send(
  app: App,
  method: 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload: unknown,
  key: string,
): Promise<Answer> {
  return app.inject({
    method,
    url,
    headers: { 'idempotency-key': key },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
}

/** Any staff request, answered as it came (a refusal's status and body included). */
export async function request(
  app: App,
  method: 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload?: unknown,
  key: string = randomUUID(),
): Promise<Answer> {
  return send(app, method, url, payload, key);
}

/** POST /staff/announcements; asserts 201 and answers the body. */
export async function postAnnouncement(
  app: App,
  payload: Record<string, unknown>,
  key: string = randomUUID(),
): Promise<PostAnswer> {
  const res = await send(app, 'POST', '/staff/announcements', payload, key);
  assert.equal(res.statusCode, 201, res.body);
  return res.json() as PostAnswer;
}

/** PATCH /staff/announcements/:id; asserts 200 and answers the body. */
export async function patchAnnouncement(
  app: App,
  id: string,
  payload: Record<string, unknown>,
  key: string = randomUUID(),
): Promise<PostAnswer> {
  const res = await send(app, 'PATCH', `/staff/announcements/${id}`, payload, key);
  assert.equal(res.statusCode, 200, res.body);
  return res.json() as PostAnswer;
}

/** DELETE /staff/announcements/:id; asserts 200. */
export async function deleteAnnouncement(app: App, id: string): Promise<void> {
  const res = await send(app, 'DELETE', `/staff/announcements/${id}`, undefined, randomUUID());
  assert.equal(res.statusCode, 200, res.body);
}

// ---- families -----------------------------------------------------------------------------

export interface FamilyOptions {
  /** The home campus; `null` = none on file. */
  home: LocationKey | null;
  /** Her phone: a live token row, only an expired one (signed out), or no row at all. */
  phone?: 'live' | 'expired' | 'none';
  /** A closed account (`owners.expired_at` set). */
  closed?: boolean;
  /** `push_notification_categories`. */
  categories?: Record<string, boolean>;
  /** How many live phones (default 1, with `phone: 'live'`). */
  phones?: number;
}

export interface Family {
  id: string;
  dogId: string;
  tokens: string[];
}

const TOKEN_PREFIX = 'ExponentPushToken[s1-';
const EMAIL_DOMAIN = '@s1-push.example.test';

/** Every family this file made (cleaned by `cleanAnnouncementPush`). */
const made: string[] = [];

export async function makeFamily(options: FamilyOptions): Promise<Family> {
  const id = randomUUID();
  await db.insert(owners).values({
    id,
    supabaseUid: randomUUID(),
    email: `family-${id}${EMAIL_DOMAIN}`,
    name: `Family ${id.slice(0, 8)}`,
    location: options.home,
    ...(options.closed === true ? { expiredAt: new Date().toISOString() } : {}),
    ...(options.categories === undefined ? {} : { pushNotificationCategories: options.categories }),
  });
  made.push(id);
  const [dog] = await db
    .insert(dogs)
    .values({
      ownerId: id,
      name: 'Pepper',
      breed: 'Mixed',
      birthdate: '2023-01-01',
      evaluationStatus: 'passed',
    })
    .returning({ id: dogs.id });
  assert.ok(dog);
  const tokens: string[] = [];
  const phone = options.phone ?? 'live';
  if (phone !== 'none') {
    const count = phone === 'live' ? (options.phones ?? 1) : 1;
    for (let i = 0; i < count; i += 1) {
      const token = `${TOKEN_PREFIX}${randomUUID()}]`;
      await db.insert(deviceTokens).values({
        ownerId: id,
        expoPushToken: token,
        platform: 'ios',
        ...(phone === 'expired' ? { expiredAt: new Date().toISOString() } : {}),
      });
      tokens.push(token);
    }
  }
  return { id, dogId: dog.id, tokens };
}

/** `count` families at one home campus, each with a live phone. */
export async function makeFamilies(count: number, options: FamilyOptions): Promise<Family[]> {
  const out: Family[] = [];
  for (let i = 0; i < count; i += 1) out.push(await makeFamily(options));
  return out;
}

/** Families made bookable (a card, the required agreements, current vaccines) by `book`. */
const bookable = new Set<string>();

/**
 * What the booking guards ask of a family (`schema.sql`'s `bookings_*` insert triggers): a card
 * on file, every required agreement signed at its current version, the dog's required vaccines
 * current. The evaluation is passed at `makeFamily`. Once per family.
 */
async function makeBookable(family: Family): Promise<void> {
  if (bookable.has(family.id)) return;
  bookable.add(family.id);
  await db.insert(paymentMethods).values({
    ownerId: family.id,
    stripePaymentMethodId: `pm_s1_${family.id}`,
    brand: 'visa',
    last4: '4242',
    expMonth: 12,
    expYear: 2040,
    cardholderName: 'S1 family',
    isDefault: true,
  });
  await db.execute(sql`
    INSERT INTO agreement_signatures (owner_id, document_key, version, signed_at)
    SELECT ${family.id}::uuid, ad.key, ad.current_version, '2026-04-01T15:00:00Z'::timestamptz
      FROM agreement_documents ad
     WHERE ad.expired_at IS NULL AND ad.required`);
  await db.execute(sql`
    INSERT INTO dog_vaccines (dog_id, name, requirement_key, expires_at)
    SELECT ${family.dogId}::uuid, rv.key, rv.key, '2040-01-01'::date
      FROM required_vaccines rv
     WHERE rv.expired_at IS NULL`);
}

/**
 * A booking of `family`'s dog. A stay (`boarding`) takes `dropoffAt`/`pickupAt`; a class meeting
 * (`group-class`) takes its run (`cohortId`) and, like an enrolment's rows, no campus of its own.
 */
export async function book(
  family: Family,
  args: {
    location: LocationKey | null;
    scheduledAt: Date;
    category?: 'day-school' | 'boarding' | 'group-class';
    cohortId?: string;
    dropoffAt?: Date;
    pickupAt?: Date;
    status?: 'upcoming' | 'payment-pending' | 'cancelled' | 'past';
  },
): Promise<string> {
  await makeBookable(family);
  const [row] = await db
    .insert(bookings)
    .values({
      ownerId: family.id,
      leadDogId: family.dogId,
      category: args.category ?? 'day-school',
      status: args.status ?? 'upcoming',
      scheduledAt: args.scheduledAt.toISOString(),
      dropoffAt: args.dropoffAt?.toISOString() ?? null,
      pickupAt: args.pickupAt?.toISOString() ?? null,
      location: args.location,
      cohortId: args.cohortId ?? null,
    })
    .returning({ id: bookings.id });
  assert.ok(row);
  return row.id;
}

// ---- classes and events (S2) --------------------------------------------------------------

/** Every class and event this file made (cleaned by `cleanAnnouncementPush`). */
const madeRuns: string[] = [];
const madeEvents: string[] = [];

/**
 * A class (a cohort) of a fixture class (`manners-1`, "Group Manners 1 (fixture)", unless
 * named), at `location`, first meeting `startDate`. `expired` = the run has ended (soft-expired).
 */
export async function makeRun(args: {
  location: LocationKey;
  startDate: Date;
  classKey?: 'puppy' | 'manners-1' | 'manners-2';
  weeklyTime?: string;
  weeks?: number;
  expired?: boolean;
}): Promise<string> {
  const [row] = await db
    .insert(cohorts)
    .values({
      classKey: args.classKey ?? 'manners-1',
      location: args.location,
      startDate: args.startDate.toISOString(),
      weeklyTime: args.weeklyTime ?? '6:00 PM',
      weeks: args.weeks ?? 6,
      capacity: 8,
      filled: 0,
      ...(args.expired === true ? { expiredAt: new Date().toISOString() } : {}),
    })
    .returning({ id: cohorts.id });
  assert.ok(row);
  madeRuns.push(row.id);
  return row.id;
}

/** An event starting `startsAt` (one hour unless said). `expired` = removed (soft-expired). */
export async function makeEvent(args: {
  name: string;
  startsAt: Date;
  durationMinutes?: number;
  locLabel?: string;
  expired?: boolean;
}): Promise<string> {
  const [row] = await db
    .insert(events)
    .values({
      name: args.name,
      startsAt: args.startsAt.toISOString(),
      durationMinutes: args.durationMinutes ?? 60,
      locLabel: args.locLabel ?? 'NWA School for Dogs · Fayetteville',
      locAddress: '1 Test Rd, Fayetteville, AR',
      locLatitude: 36.0822,
      locLongitude: -94.1719,
      ...(args.expired === true ? { expiredAt: new Date().toISOString() } : {}),
    })
    .returning({ id: events.id });
  assert.ok(row);
  madeEvents.push(row.id);
  return row.id;
}

/** `family`'s RSVP to an event; `withdrawn` = un-RSVP'd (soft-expired). */
export async function rsvp(family: Family, eventId: string, withdrawn = false): Promise<void> {
  await db.insert(eventRsvps).values({
    eventId,
    ownerId: family.id,
    ...(withdrawn ? { expiredAt: new Date().toISOString() } : {}),
  });
}

/** Soft-expire a class (it has ended) or an event (removed), as the product does. */
export async function expireRun(id: string): Promise<void> {
  await db.update(cohorts).set({ expiredAt: sql`now()` }).where(eq(cohorts.id, id));
}
export async function expireEvent(id: string): Promise<void> {
  await db.update(events).set({ expiredAt: sql`now()` }).where(eq(events.id, id));
}

// ---- the queue ----------------------------------------------------------------------------

export interface QueueRow {
  id: string;
  ownerId: string;
  type: string;
  trigger: string;
  dedupeKey: string | null;
  scheduledFor: string;
  status: string;
  title: string;
  body: string;
  deepLinkPath: string | null;
  deepLinkKind: string | null;
  deepLinkId: string | null;
  attempts: number;
  failedAt: string | null;
}

/** Every queue row of one announcement (its key prefix), `scheduled_for` as ISO. */
export async function rowsOf(announcementId: string): Promise<QueueRow[]> {
  const rows = await db
    .select({
      id: scheduledNotifications.id,
      ownerId: scheduledNotifications.ownerId,
      type: scheduledNotifications.type,
      trigger: scheduledNotifications.trigger,
      dedupeKey: scheduledNotifications.dedupeKey,
      scheduledFor: scheduledNotifications.scheduledFor,
      status: scheduledNotifications.status,
      title: scheduledNotifications.title,
      body: scheduledNotifications.body,
      deepLinkPath: scheduledNotifications.deepLinkPath,
      deepLinkKind: scheduledNotifications.deepLinkKind,
      deepLinkId: scheduledNotifications.deepLinkId,
      attempts: scheduledNotifications.attempts,
      failedAt: scheduledNotifications.failedAt,
    })
    .from(scheduledNotifications)
    .where(like(scheduledNotifications.dedupeKey, `announcement:${announcementId}:%`))
    .orderBy(asc(scheduledNotifications.ownerId));
  return rows.map((row) => ({ ...row, scheduledFor: pgTimestampToIso(row.scheduledFor) }));
}

/** One family's row of one announcement, or undefined. */
export async function rowOf(announcementId: string, family: Family): Promise<QueueRow | undefined> {
  return (await rowsOf(announcementId)).find((row) => row.ownerId === family.id);
}

/** The owners holding a row of the announcement in `status`, sorted. */
export async function ownersWith(
  announcementId: string,
  status: 'pending' | 'sent' | 'cancelled' = 'pending',
): Promise<string[]> {
  return (await rowsOf(announcementId))
    .filter((row) => row.status === status)
    .map((row) => row.ownerId)
    .sort();
}

export function idsOf(...families: Family[]): string[] {
  return families.map((family) => family.id).sort();
}

/** The fixture of a send that went out: the rows `sent` (as the tick leaves them, no feed row). */
export async function markSent(rowIds: string[]): Promise<void> {
  if (rowIds.length === 0) return;
  await db
    .update(scheduledNotifications)
    .set({ status: 'sent', sentAt: sql`now()` })
    .where(inArray(scheduledNotifications.id, rowIds));
}

/** The fixture of a row that failed three times: PARKED (`pending`, `failed_at` set, 3 attempts). */
export async function markParked(rowIds: string[]): Promise<void> {
  if (rowIds.length === 0) return;
  await db
    .update(scheduledNotifications)
    .set({ failedAt: sql`now()`, attempts: 3, lastError: 'stub: parked by the fixture' })
    .where(inArray(scheduledNotifications.id, rowIds));
}

/** Cancel the rows (as a re-plan that dropped them leaves them). */
export async function markCancelled(rowIds: string[]): Promise<void> {
  if (rowIds.length === 0) return;
  await db
    .update(scheduledNotifications)
    .set({ status: 'cancelled' })
    .where(inArray(scheduledNotifications.id, rowIds));
}

// ---- settings -----------------------------------------------------------------------------

/** `rpt.events_enabled_flag` (seed false). */
export async function setEventsEnabled(on: boolean): Promise<void> {
  await db.update(reportsSettings).set({ eventsEnabled: on });
}

// ---- before and after ---------------------------------------------------------------------

/**
 * No owner but this file's holds a phone: the audience's counts are then exactly this file's
 * families. Fails with the leaked owners named, never silently.
 */
export async function assertNoOtherPhones(): Promise<void> {
  const { rows } = await db.execute<{ owner_id: string }>(
    sql`SELECT DISTINCT owner_id::text FROM device_tokens
         WHERE owner_id <> ALL(${sql.param(made)}::uuid[])`,
  );
  assert.deepStrictEqual(
    rows.map((row) => row.owner_id),
    [],
    'precondition: no family outside this file holds a device_tokens row (a leak from another file would change every count here)',
  );
}

/** Remove everything this file wrote; the seed's `events_enabled` (false) back. */
export async function cleanAnnouncementPush(): Promise<void> {
  const mine = made.splice(0);
  bookable.clear();
  const queued = or(
    like(scheduledNotifications.dedupeKey, 'announcement:%'),
    mine.length === 0 ? sql`false` : inArray(scheduledNotifications.ownerId, mine),
  );
  await db.update(scheduledNotifications).set({ emittedNotificationId: null }).where(queued);
  await db.delete(scheduledNotifications).where(queued);
  if (mine.length > 0) {
    await db.delete(notifications).where(inArray(notifications.ownerId, mine));
    await db.delete(bookings).where(inArray(bookings.ownerId, mine));
    await db.delete(agreementSignatures).where(inArray(agreementSignatures.ownerId, mine));
    await db.delete(paymentMethods).where(inArray(paymentMethods.ownerId, mine));
    await db.execute(
      sql`DELETE FROM dog_vaccines WHERE dog_id IN
            (SELECT id FROM dogs WHERE owner_id = ANY(${sql.param(mine)}::uuid[]))`,
    );
    await db.delete(dogs).where(inArray(dogs.ownerId, mine));
    await db.delete(owners).where(inArray(owners.id, mine));
  }
  await db.delete(announcementSignups);
  await db.execute(
    sql`DELETE FROM announcements WHERE id <> ALL(${sql.param([
      FIXTURE_IDS.announcement1Id,
      FIXTURE_IDS.announcement2Id,
      FIXTURE_IDS.announcement3Id,
      FIXTURE_IDS.announcementExpiredId,
    ])}::uuid[])`,
  );
  // S2: the classes and events this file made, once nothing points at them (their bookings
  // went with the families; an announcement's `event_id` would be set null anyway).
  const runs = madeRuns.splice(0);
  const eventIds = madeEvents.splice(0);
  if (eventIds.length > 0) {
    await db.delete(eventRsvps).where(inArray(eventRsvps.eventId, eventIds));
    await db.delete(events).where(inArray(events.id, eventIds));
  }
  if (runs.length > 0) await db.delete(cohorts).where(inArray(cohorts.id, runs));
  await setEventsEnabled(false);
  await invalidatePattern('ann:*');
}

/** The fixture owner's own queue rows (a tick's other phases may enqueue some at 2027 clocks). */
export async function clearFixtureOwnerQueue(): Promise<void> {
  const fixtureRows = eq(scheduledNotifications.ownerId, FIXTURE_IDS.ownerId);
  await db.update(scheduledNotifications).set({ emittedNotificationId: null }).where(fixtureRows);
  await db.delete(scheduledNotifications).where(fixtureRows);
}
