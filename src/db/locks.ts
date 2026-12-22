import { eq, sql, type SQL } from 'drizzle-orm';
import {
  announcements,
  charges,
  cohorts,
  events,
  mediaAssets,
  type LocationKey,
} from './schema/schema.js';
import type { Tx } from './tx.js';

/**
 * **THE ONE GLOBAL LOCK ORDER** (design §2.7:3975, written once, here):
 *
 *   request-key claim
 *     → dog, every dog ascending (`withDogLocks`; the alumni record takes its one dog's, her #43)
 *      → the trainer a lesson is with (`lockTrainer`, her #103)
 *       → `(campus, date)` capacity locks, every key ascending (or the run lock)
 *         → cohort, `FOR NO KEY UPDATE` (enrollment and the withdraw)
 *           → charge (the order's)
 *             → the invoice the charge settles
 *               → bookings, in id order
 *                 → dog rows: `FOR SHARE`, ascending id (the order's alumni read,
 *                   `dogsRepository.alumniAmong`, and the staff rebook's; each takes nothing
 *                   below but the pools) or `FOR NO KEY UPDATE` (the board's clock: the
 *                   check-in's `last_seen_on` and its undo's recompute,
 *                   `checkinEventsRepository.lockDogClock`; the alumni record's
 *                   `lockForAlumniUpdate`)
 *                   → pool `(owner, location, mode, tier)`, the credit-lot slot, the alumni
 *                     pool before the regular one (`lockPools`)
 *                     → refunds
 *
 * Take each family once for the whole order. A transaction that needs a later lock
 * and then finds it needs an earlier one has a deadlock waiting for it, so anything
 * reaching for two of these reads this list first. That holds inside a family too: two
 * `lockPools` calls in one transaction are two orders, so a settle takes the pool it grants
 * into with the pools its order debited, because a cancel's return follows it in the same
 * transaction, and an alumni top-up's tx1 holds alumni on its way to regular.
 *
 * `POST /booking-orders` (9.1.0; designs/credits-joint-booking.md §3.2, §11 L2) takes
 * claim → advisory `dog:` → capacity → dog rows `FOR SHARE` → pools, and nothing else: no
 * cohort, charge, invoice or booking row. `FOR SHARE` is there so a staff alumni grant
 * (`lockForAlumniUpdate`, `FOR NO KEY UPDATE`) and the order serialise on the flag the order
 * reads. Against the board's verbs (below: booking row → dog row → pool) there is no cycle:
 * the order takes its dog rows before any pool and never asks for a booking row, and a verb
 * that holds a dog row takes nothing after it but a pool, which the order then waits on
 * only once the verb has left. Pinned on real connections by `checkin-lock-order.test.ts`.
 *
 * The order core takes no cohort, charge, invoice or booking row, so moving its `FOR SHARE`
 * line below them (O-STAFF-BOOK) changes nothing it does: it still takes a subsequence of the
 * list. The staff order routes (items 85 and 60, `routes/staffBookingOrders.ts`) run that same
 * core and take exactly its locks.
 *
 * The staff rebook (`POST /staff/bookings/:id/rebook`, items 85 and 60; designs/o-staff-book.md
 * §2.8, `lib/rebookDayProgram.ts`) takes claim → advisory `dog:` (the old session's live dogs)
 * → capacity (the old cell and the new) → the old order's engine charge → the old booking row
 * (`lockById`) → the new part's dog rows `FOR SHARE` → ONE `lockPools` over the old debits'
 * pools and both tiers of the new part's campus and program, all before any write; then the
 * cancel and her core re-take only keys and rows it already holds. The booking row comes
 * before the dog rows, as the board's verbs take them, so a verb holding a booking row and
 * then a dog row queues on the row or finishes first; and every pool comes last in one call,
 * because a pool taken by the returns before the dog rows would put a pool ahead of a dog
 * row, and a check-in holding that dog row and waiting for that pool is then a cycle.
 * `staff-booking-lock-order.test.ts` (SB13) pins the pools-last order on real connections in a
 * check-in's shape, not its verb: a transaction takes the dog row as the check-in's clock does
 * (`lockDogClock`), the rebook queues behind it, and only then does it ask for the pool, a
 * `40P01` once the rebook's pools move above its dog rows. The same file races the rebook
 * against her create, the alumni record, a staff cancel of the same session, a hand credit on
 * the same pool, her after-school removal and her dog edit; those six stay green under that
 * move, and none of the seven runs a board verb.
 *
 * The board's verbs (P20, `lib/checkinVerbs.ts`) and the one-dog cancel take claim →
 * (the order's charge, on a top-up day: the cancel only) → the booking row (`lockById`,
 * `FOR UPDATE`) → the dog row → the pool. The dog row is the one new edge: a check-in moves
 * the dog's clock after locking her booking, and an undo recomputes it there. It is safe
 * for the reason the alumni record's lock is (below): `no key update` conflicts with no
 * FK re-check's `KEY SHARE`, and no holder of a dog row lock reaches for a booking row
 * after it. Pinned on real connections by `checkin-lock-order.test.ts`.
 *
 * The alumni record (`POST /staff/dogs/:dogId/completed-programs`; her #43,
 * designs/alumni-leftover-days.md §2.4) takes claim → advisory `dog:` → the engine charges of
 * her candidate day-school days' orders, ascending → their booking rows, ascending → her dog
 * row (`lockForAlumniUpdate`) → the pools of the debits it returns, once, sorted
 * (`lib/alumniLeftoverDays.ts`). It cancels each day through the one-dog cancel, whose every
 * lock it already holds. Against a check-in of her today day (booking row → dog row) the two
 * queue on the booking row and never cross; against `POST /booking-orders` they queue on
 * `dog:`. Pinned on real connections by `checkin-lock-order.test.ts` (B10).
 *
 * What P15 uses is claim → charge → bookings: a pending row cancels through
 * {@link lockCharge} before it locks any row, which is what stops two cancels of one order
 * from crossing, and the same order holds on the settle, the webhook, the sweeper and
 * *Cancel order*. P20's settled arm of *Cancel order* (§M2) takes no new edge: it locks the
 * order's rows in this order before it reads their check-in log, so a board verb holding
 * one of them (booking row, then dog row) finishes first and the cancel reads its event.
 * Pinned on real connections by `settled-share-cancels.test.ts` (F9).
 *
 * tx1 of an invoice payment locks the invoice with no charge lock held and takes no
 * existing charge's lock after it (its in-flight check is a plain read, and the charge
 * it writes is new), so it cannot cross a settle, which holds the charge and then
 * updates the invoice. Its lock is `FOR NO KEY UPDATE`, never `FOR UPDATE`: the insert
 * of `orders.invoice_id` earlier in tx1 already took `FOR KEY SHARE` on that row, so two
 * tenders each holding that share and asking `FOR UPDATE` deadlock.
 *
 * The withdraw takes its cohort, then every charge it will write, ascending, then its
 * bookings, then its invoice: those last two run against this list, which holds only
 * while a class's rows carry no order, so nothing else wants both.
 *
 * The cohort is on this list for a lock no statement asks for: the FK re-check. `FOR KEY
 * SHARE` lands on the cohort from any insert carrying `cohort_id`, tx1's charge among
 * them, and from a second `UPDATE` of one invoice in one transaction, because Postgres
 * re-checks every FK of a row version its own transaction wrote, which is a settle on
 * another card reaching `repointPaymentMethod`. Both hold the invoice by then, so each
 * asks for the cohort against this list, while the withdraw holds the cohort on its way
 * to that charge and invoice. It stays safe only because nobody waits there: `lockCohort`
 * is `FOR NO KEY UPDATE`, which `KEY SHARE` does not conflict with and which conflicts
 * with itself. `FOR UPDATE` is a 40P01, the invoice's lesson above. A statement-level
 * trace cannot see an FK check, so `order-lock-order.test.ts` pins it on real connections.
 *
 * `dogs` and `bookings` are parents the same re-check reaches. A settle asks `KEY SHARE`
 * of the dog twice, on the charge insert and on the second `UPDATE` of its invoice, and
 * the row locks on a dog are two kinds, neither in conflict with `KEY SHARE`:
 * `FOR NO KEY UPDATE` (`dogsRepository.lockForAlumniUpdate`, which wants only the pools after
 * it, and the board's `checkinEventsRepository.lockDogClock`) and the order's `FOR SHARE`
 * (`dogsRepository.alumniAmong`, which wants only the pools after it), so there is no wait. A class invoice's charge names
 * `booking_id` too, which is safe only because the withdraw writes those rows with a
 * plain `UPDATE`, and the staff meeting cancel takes a class row only `FOR NO KEY UPDATE`,
 * after its cohort, which a re-check's `KEY SHARE` never waits on, and never cancels the
 * row a charge names (her own per-booking cancel refuses class rows). A board-train invoice's
 * charge names it as well, against `lockById`'s `FOR UPDATE`, and that is a wait and not
 * a cycle: the cancel holds the booking and touches no invoice, so `/pay` queues behind
 * it. The 40P01 here was `payg`'s, whose cancel voided the invoice `/pay` held, and that
 * void left with `payg` at P17.
 *
 * A final failure's `invoiceStillOwed` takes the invoice under its charge, in this list's
 * order. The sweeper looks at one row at a time, so a tick waits behind a held invoice,
 * one look at a time, bounded by a settle: no settle holds a row across a Stripe call,
 * and one that did would make the tick wait on Stripe.
 *
 * **The dog lock stays** (DECISIONS 123(c), 174(h)). §2.4:2947 and §2.7:3983 delete "the
 * `(dog, mode, location)` slot" with M4.10, which is a slot the code no longer has. The lock
 * today is the dog alone, and it is what makes the overlap guard hold across campuses:
 * capacity locks are per campus, so with no dog lock one dog could be booked at both on
 * one day. It crosses nothing, because every holder takes it first, before capacity, and
 * the pool comes last.
 *
 * A class week's save (`PATCH /staff/class-meetings/:id`, her #110) takes claim → its
 * `class_meetings` row (`FOR NO KEY UPDATE`) → (item 110 Slice 2, a change of place) its own
 * `class-meeting-moved:<meeting>:` queue rows, whose cancel waits on a row the tick has claimed.
 * The tick takes no `class_meetings` row and skips the rows it cannot lock, so the two never
 * wait on each other in a circle. The attendance PUT (`PUT /staff/bookings/:id/class-attendance`)
 * takes claim → one booking row (`FOR NO KEY UPDATE`) and nothing after it; the class upload arm
 * (`POST /media/upload?purpose=class-week`) reads its week and locks nothing. No cycle with the
 * tick, unit 5's cancel (claim → cohort → booking) or the withdraw (claim → cohort → charges →
 * bookings). Pinned on real connections by B19 (`class-move-notice.test.ts`).
 *
 * The staff cancel of one class meeting (item 85 part 2, `lib/cancelClassMeeting.ts`) takes
 * claim → the cohort → its booking row (`bookingsRepository.lockByIdNoKey`), both `FOR NO KEY
 * UPDATE`: the withdraw's prefix, less its charges and invoice. It holds no charge, invoice or
 * pool, so nothing waits on it there, and a meeting cancel and a withdraw of one run queue on
 * the cohort. Pinned on real connections by `class-meeting-lock-order.test.ts`.
 *
 * A request's row (`requestsRepository.lockById`, `FOR UPDATE`) sits before the dog: the
 * staff approve of a Board & Train or a boarding request and the family's Board & Train yes
 * take claim → that one request row → (the trainer's staff row, `FOR SHARE`) → the request's
 * dogs ascending, then insert (design request-services-v1 § 14, A1). No holder of a dog lock
 * reaches for a request row: the day-program create, the after-school removal, her dog's
 * removal (`DELETE /dogs/:id`: claim → the dog → its row) and the cancels touch none, and
 * her edit, her Withdraw and the deny take the request row alone. The staff Board & Train
 * entry (item 85 part 2) takes claim → the trainer's staff row, `FOR SHARE` → its dog, then
 * inserts the new request: the counter's order less its request row, which is new.
 *
 * A lesson takes {@link lockTrainer} in the dogs' place (9.3.0-pre.3; her #103): the staff
 * approve, the staff suggestion and the family's yes to one take claim → the request row → the
 * trainer's staff row, `FOR SHARE` → the trainer. They take no dog and no capacity lock, and no
 * holder of `trainer:` reaches for an earlier lock, so nothing crosses. A suggested Board & Train
 * takes the dogs, as its approve does. The staff lesson book (item 85) takes claim → the
 * trainer's staff row, `FOR SHARE` → its dogs ascending → the trainer, the list's first two in
 * order, and nothing else. Pinned on real connections by `trainer-lock-order.test.ts`.
 *
 * Item 103 Slice 2, a move of a booked lesson (designs/approval-system-103.md R5.1.4, R5.1a.2):
 *   - her send: claim → the trainer's staff row, `FOR SHARE` → the lesson, `FOR SHARE`, then a
 *     `SKIP LOCKED` close of an expired move of it, then the insert;
 *   - the staff accept and her yes: claim → the request row → the trainer's staff row,
 *     `FOR SHARE` → `trainer:` → the old lesson, `FOR UPDATE` (`moveBookingInTx`);
 *   - a suggestion on a move: claim → the request row → the trainer's staff row → `trainer:` →
 *     the old lesson, `FOR SHARE`;
 *   - a move's decline, and the tick's lapse pass: the request row → the old lesson, `FOR SHARE`
 *     (the tick's with `SKIP LOCKED`).
 * The cancel's read of a lesson's open move, the send's close of an expired one, and both tick
 * passes' `SKIP LOCKED` reads never wait, so they add no edge: a cancel holds the lesson and
 * skips a move an accept holds; that accept then meets the cancelled lesson (409), and the tick's
 * orphan pass closes the move.
 *
 * An announcement's row ({@link lockAnnouncement}, `FOR UPDATE`; item 66) is taken by every write
 * to its sign-ups and every staff edit or removal of it: claim → the announcement row, then reads
 * and writes of `announcement_signups` alone. A sign-up's insert also asks `KEY SHARE` of her dog
 * and owner rows (the FK re-check), which no `FOR NO KEY UPDATE` or `FOR SHARE` on a dog conflicts
 * with, and no holder of a dog or owner row lock reaches for an announcement. Nothing inserts a
 * sign-up row before it holds the announcement, so no transaction holds the `KEY SHARE` that insert
 * takes on the announcement while it asks `FOR UPDATE` of it (the invoice's lesson above).
 *
 * An announcement's photo (O-ANNOUNCE-FIXES S3, item 126; design §6 "remove or replace", r3.10a ·
 * L8, L4): a staff Post or edit naming `image_id` takes claim → (the edit: the announcement row) →
 * the photo rows it sets and drops, `FOR UPDATE`, lower id first ({@link lockAnnouncementPhotos}),
 * then writes the announcement and soft-expires a dropped photo no live post shows. Two edits
 * swapping two photos across two posts queue on the lower id instead of crossing. No holder of a
 * `media_assets` row lock reaches for an announcement row: `DELETE /media/:id`, the upload arms and
 * the derivatives worker touch no announcement, and the attachment sends ask only `KEY SHARE` of a
 * media row (the FK re-check), which waits behind the photo lock and holds nothing it wants.
 */

/**
 * The instant a lease is judged or written at: Postgres's `now()`, so every replica
 * reads one clock (design §2.7:3860), unless a test injected one. `now()` in a
 * transaction is that transaction's start, so a lease begun after a lock wait is short
 * by that wait, which is the safe direction.
 */
export function leaseInstant(at: Date | undefined): SQL {
  return at === undefined ? sql`now()` : sql`${at.toISOString()}::timestamptz`;
}

/**
 * Row-lock an engine charge for the duration of the transaction: the settle's
 * serialisation point, and the first row lock any order-wide write takes. Returns the
 * whole row, because everything that takes this lock acts on what it reads under it.
 * `undefined` if the id doesn't exist; the caller decides what that means.
 */
export async function lockCharge(
  tx: Tx,
  chargeId: string,
): Promise<typeof charges.$inferSelect | undefined> {
  const [row] = await tx.select().from(charges).where(eq(charges.id, chargeId)).for('update');
  return row;
}

/** One pool's advisory-lock key: the unit a spend or a grant serialises on. */
function poolLockKey(pool: {
  ownerId: string;
  location: string;
  mode: string;
  tier: string;
}): string {
  return `pool:${pool.ownerId}:${pool.location}:${pool.mode}:${pool.tier}`;
}

/**
 * Lock these pools until the transaction ends: the credit-lot slot of the order above,
 * after the charge and after any booking row the path locks. What a holder reads of a pool
 * stays true until its writes commit, which is why a pool cannot be overspent. `alumni`
 * sorts before `regular`, so an alumni top-up takes the alumni pool first, as §2.7 asks.
 */
export async function lockPools(
  tx: Tx,
  pools: readonly { ownerId: string; location: string; mode: string; tier: string }[],
): Promise<void> {
  for (const key of [...new Set(pools.map(poolLockKey))].sort()) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${key}))`);
  }
}

/**
 * Per-campus transaction-scoped advisory lock on the credit-package catalog (item 81;
 * designs/o-offerings-crud.md §2.4): every catalog write takes it, the create, each
 * `PATCH /staff/credit-packages/:key` and the stop. A key names one campus, so one lock
 * per campus serialises both two edits of one key (each reads the rows live today, then
 * closes, opens or corrects them; two that read the same rows would open the same
 * successor and die on `UNIQUE (key, effective_from)` or the one-open-row index, a 500)
 * and two creates of one name (the name is one per campus; two that both found it free
 * would both insert it). Under the lock the second reads what the first committed. Takes
 * no other lock, no path holds a booking lock across it, and a purchase never takes it:
 * a purchase reads the row on sale, which a catalog write closes or opens but never
 * reprices (the terms trigger, M5.41).
 *
 * What a catalog write can meet (§17 OF7, narrowed by §18). The scheduled row's DELETE
 * (`creditPackagesRepository.deleteScheduled`) is the only catalog statement that can meet a
 * purchase. A purchase holds the row it buys `FOR KEY SHARE` in tx1 (`findByKey`, §16 OF2; a
 * booking's top-up, OF8), its charge and its settle's ledger and invoice rows reference that
 * row, and its settle holds the charge `FOR UPDATE` (`lockCharge`). Every other catalog
 * statement closes, opens or corrects a row (`NO KEY UPDATE`: the terms trigger keeps the
 * key columns fixed) and waits on none of these. The DELETE runs under a 100 ms
 * `lock_timeout`, so each lock wait is at most 100 ms, under `deadlock_timeout`, and any wait
 * answers 409 `package_changed` (the row has begun selling). So, while the DELETE's
 * foreign-key scans stay short, a purchase, its settle and the sweeper never deadlock with a
 * catalog write: the write always yields first, and a settle waits on it for those scans
 * plus at most about 200 ms.
 *
 * Only while those scans stay short (§18): `lock_timeout` bounds each wait, not the time the
 * DELETE holds the row while it scans. `credit_ledger`, `charges` and `invoices` have no
 * `package_id` index, so each foreign-key check is a sequential scan. A settle that asks for
 * the row during them waits on the DELETE, which then waits on the settle's charge; if the
 * scans before that wait take nearly `deadlock_timeout` (a large or cold `credit_ledger` at
 * the selling second), the settle's deadlock check lands inside the DELETE's 100 ms wait and
 * the settle, not the write, dies 40P01. The cure is a `package_id` index on those three
 * tables, in a later migration that touches them; it is not built here (M5.41 unchanged).
 *
 * Four waits are not a purchase's, and are answered with the same 409, which is then false
 * (rare, and safe: nothing is written, and the next press works): a deploy step that holds
 * `LOCK TABLE … ACCESS EXCLUSIVE` on a table that references the row (`src/db/migrate.ts`);
 * a hard delete of a staff row (`created_by_staff_id … ON DELETE SET NULL`); a deploy step
 * holding a lock on `audit_log` (an index build holds SHARE, and the DELETE's audit row,
 * written by `audit_capture()`, waits on it); and a hand-run delete or slug change on a
 * `locations` row, which holds every pack row of that campus through its foreign key
 * (`schema.sql:1816`).
 */
export async function withCreditCatalogLock<T>(
  tx: Tx,
  location: string,
  fn: () => Promise<T>,
): Promise<T> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`credit-catalog:${location}`}))`);
  return fn();
}

/**
 * Per-(category, location) transaction-scoped advisory lock — the
 * service-rate supersede serializer (`POST /staff/rates`). The effective-dated
 * write reads the current open rate row, then closes it + inserts a new one;
 * two concurrent edits to the SAME (category, location) track must serialize so
 * they can't both observe "no later row" and leave two open (`effective_to IS
 * NULL`) rows — which would break the non-overlap invariant the rate lookup
 * (`findActiveRate`) and the next supersede both rely on. Held until the outer
 * transaction commits OR rolls back.
 *
 * Key: `hashtext('service-rate:<category>:<location>')`. The prefix keeps this
 * namespace disjoint from the booking/`capacity:` advisory locks; the colon
 * separators make "no two different (category, location) tracks collide"
 * structurally obvious. int4 hash collisions are birthday-paradox-bounded and
 * only cause spurious serialization, never incorrect behavior.
 */
export async function withServiceRateLock<T>(
  tx: Tx,
  category: string,
  location: string,
  fn: () => Promise<T>,
): Promise<T> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${`service-rate:${category}:${location}`}))`,
  );
  return fn();
}

/**
 * Row-lock a cohort for the duration of the transaction — the
 * `enrollInGroupClass` capacity-ceiling primitive (`schema.sql` Transaction
 * contract notes, `enrollInGroupClass` ~line 1276). Concurrent enrollment
 * attempts on the same cohort serialize on this row so the
 * `filled + len(non-staff dogs) <= capacity` assertion is race-free.
 *
 * `FOR NO KEY UPDATE`, never `FOR UPDATE` (the FK re-check, at the top of this file). It
 * conflicts with itself and with `bumpFilled`'s `UPDATE`, so two enrollments still read
 * each other's `filled`, and a second withdraw of one dog waits here and then finds her
 * rows gone. All it lets past is the `KEY SHARE` of a child row naming this cohort, and
 * that reads no seat count.
 *
 * Returns the locked row to the caller (who does the capacity arithmetic
 * and the `UPDATE cohorts SET filled = filled + ...`). `undefined` if the
 * cohort id doesn't exist — the caller decides the error semantic.
 *
 * Soft-expire is INTENTIONALLY not filtered here. The row lock acquires on
 * existence-by-id; capacity policy that an expired cohort can't be enrolled
 * into is the caller's call (the enrollment txn itself filters by
 * `live(cohorts)` before this — by the time we lock, the live check has
 * passed, and we lock the same id we just read).
 */
export async function lockCohort(
  tx: Tx,
  cohortId: string,
): Promise<typeof cohorts.$inferSelect | undefined> {
  const [row] = await tx
    .select()
    .from(cohorts)
    .where(eq(cohorts.id, cohortId))
    .for('no key update');
  return row;
}

/**
 * Row-lock an event for the duration of the transaction — the
 * `POST /events/:id/rsvp` soft-cap primitive (Day-19e). Concurrent RSVPs to
 * the same event serialize on this row so the
 * `live_dogs - owner_current + |dog_ids| <= capacity` assertion is race-free.
 * Returns the locked row (the caller reads `capacity` + does the arithmetic),
 * or `undefined` when the id doesn't exist. Soft-expire is intentionally NOT
 * filtered — same rationale as `lockCohort`: the route's `live` check runs
 * before the lock, and we lock the same id we just read.
 */
export async function lockEvent(
  tx: Tx,
  eventId: string,
): Promise<typeof events.$inferSelect | undefined> {
  const [row] = await tx.select().from(events).where(eq(events.id, eventId)).for('update');
  return row;
}

/**
 * Row-lock an announcement for the duration of the transaction (item 66; design
 * o-announce-signup §2.7 M4): a family's sign-up and withdrawal, and every staff edit and
 * removal, take it first and read the live sign-up count under it. Two families racing for the
 * last place are served one at a time, and a staff decision on the count (removing the sign-up,
 * moving its campus) sees every sign-up committed before it. Returns the locked row, or
 * `undefined` when the id names none. Soft-expire is NOT filtered: a removed announcement still
 * takes a withdrawal, and each caller judges a removed row itself.
 */
export async function lockAnnouncement(
  tx: Tx,
  announcementId: string,
): Promise<typeof announcements.$inferSelect | undefined> {
  const [row] = await tx
    .select()
    .from(announcements)
    .where(eq(announcements.id, announcementId))
    .for('update');
  return row;
}

/**
 * Row-lock announcement photos for the duration of the transaction (O-ANNOUNCE-FIXES S3; design
 * §6, r3.10a · L8 and the re-read's L4): every id once, LOWER ID FIRST, one `FOR UPDATE` each, so
 * two writes needing the same two photos never hold one each while waiting on the other (a 40P01,
 * which `withMutation` answers as a 500). Answers each row found by id, expired or not (the caller
 * judges); an id naming no row is absent from the map.
 */
export async function lockAnnouncementPhotos(
  tx: Tx,
  ids: readonly string[],
): Promise<Map<string, { id: string; purpose: string; expiredAt: string | null }>> {
  const rows = new Map<string, { id: string; purpose: string; expiredAt: string | null }>();
  for (const id of [...new Set(ids)].sort()) {
    const [row] = await tx
      .select({ id: mediaAssets.id, purpose: mediaAssets.purpose, expiredAt: mediaAssets.expiredAt })
      .from(mediaAssets)
      .where(eq(mediaAssets.id, id))
      .for('update');
    if (row !== undefined) rows.set(row.id, row);
  }
  return rows;
}

/**
 * Day 10 capacity serializer — advisory lock on `(location, date)` for the
 * day-program booking path. Held for the lifetime of the transaction;
 * concurrent `bookSession` calls touching the same calendar bucket serialize
 * cleanly without forcing the sparse `day_capacity` table to materialize
 * default-rule rows.
 *
 * Why advisory over row-lock for THIS path:
 * - `day_capacity` is SPARSE (only overrides). Locking via FOR UPDATE
 *   requires the row to exist; materializing a default-value row on every
 *   booked date breaks the "rows = overrides" invariant the read side
 *   relies on (a `day_capacity` row stops being an unambiguous override
 *   signal once we start writing default-value rows alongside).
 * - The advisory lock doesn't care whether a row exists. The capacity
 *   computation reads the override row OR falls back to the campus's rule
 *   under the same lock, through the one `dayCapacityFor` the read side uses.
 * - The cap edits (`lib/capLowering.ts`) take this same lock, so a booking
 *   and a staff write serialise on it: `withCapacityLocks`, below.
 *
 * Lock key: `hashtext('capacity:<location>:<date>')`. The colon separator
 * makes "no two different (location, date) pairs collide" structurally
 * obvious; the prefix keeps this key namespace disjoint from the
 * `dog:<dogId>` advisory locks elsewhere in the file. int4 hash
 * collisions are birthday-paradox-bounded and only cause spurious
 * serialization (never incorrect behavior).
 *
 * Day-10 lock ordering protocol (deadlock avoidance): when a single
 * transaction acquires multiple capacity locks (a multi-date booking, a cap
 * edit that lowers many dates), it MUST acquire them in ASC date order.
 * Combined with `withDogLocks`'s ASC dogId ordering, two concurrent
 * multi-key writers can never deadlock — both observe the same total
 * acquisition order. An advisory transaction lock cannot be released before
 * COMMIT, so a multi-date holder holds every date it has taken.
 */
export async function withCapacityLock<T>(
  tx: Tx,
  location: LocationKey,
  date: string,
  fn: () => Promise<T>,
): Promise<T> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`capacity:${location}:${date}`}))`);
  return fn();
}

/**
 * Batch helper for every multi-date holder: the `bookSession` path and the
 * cap-lowering check. Acquires `withCapacityLock` for every `(location, date)`
 * pair in canonical ASC date order so two concurrent N-date writers on
 * overlapping date sets can never deadlock against each other — both observe
 * the same total acquisition order. Single-date is a no-overhead degenerate of
 * this helper (one lock acquired).
 */
export async function withCapacityLocks<T>(
  tx: Tx,
  location: LocationKey,
  dates: readonly string[],
  fn: () => Promise<T>,
): Promise<T> {
  const sortedDates = [...dates].sort();
  for (const date of sortedDates) {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`capacity:${location}:${date}`}))`,
    );
  }
  return fn();
}

/**
 * {@link withCapacityLocks} across campuses (9.1.0, `POST /booking-orders`): every
 * `(location, date)` pair's `capacity:<location>:<date>` lock, sorted by that key string, so
 * two orders whose parts name the campuses in opposite body order still take one total
 * order, and a one-campus holder (its dates ascending) takes a subset of it in the same
 * order. Repeated pairs are taken once.
 */
export async function withCapacityLocksAcross<T>(
  tx: Tx,
  pairs: readonly { location: LocationKey; date: string }[],
  fn: () => Promise<T>,
): Promise<T> {
  const keys = [...new Set(pairs.map((pair) => `capacity:${pair.location}:${pair.date}`))].sort();
  for (const key of keys) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${key}))`);
  }
  return fn();
}

/**
 * The booking core's dog lock: one transaction-scoped advisory lock per dog,
 * acquired in canonical ASC dogId order so two concurrent N-dog bookings on
 * overlapping dog sets can never deadlock — both observe the same total
 * acquisition order. It serializes the overlap guard, across campuses: a dog
 * can be in one place on a day, so two pools never make two bookings safe
 * (DECISIONS 174(h)). The lot choice is `lockPools`'s to serialize. Held until
 * the outer transaction commits OR rolls back.
 *
 * The key is the dog alone, `hashtext('dog:<dogId>')`, and `<dogId>` is the
 * lowercased id. The key is a string and Postgres reads a uuid in either case, so
 * this function trusts its caller to have normalised: `POST /bookings` does it at
 * the parse boundary (`postBookingBodySchema`). The prefix keeps the key disjoint
 * from the file's other namespaces. A dog is in one place on a day, so
 * the overlap guard reads her bookings across every mode and campus, and any two
 * bookings for her must be able to see each other. A key carrying the campus or
 * the mode lets two concurrent requests both pass the guard, and each spends a
 * credit or opens an invoice for one day. Credits are the owner's, so the pool lock
 * ({@link lockPools}) is what serialises spending them; this queue is per dog.
 *
 * Acquisition is sequential — postgres holds advisory locks until the
 * transaction commits, and the lock-acquire round-trips are cheap
 * (one statement each). Parallelizing would risk deadlock against a
 * concurrent transaction acquiring the same dogs in a different order.
 */
export async function withDogLocks<T>(
  tx: Tx,
  dogIds: readonly string[],
  fn: () => Promise<T>,
): Promise<T> {
  const sortedIds = [...dogIds].sort();
  for (const dogId of sortedIds) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`dog:${dogId}`}))`);
  }
  return fn();
}

/**
 * Serialise every road that puts a lesson on one trainer's calendar, or judges her free: the staff
 * approve, the staff suggestion, and the family's yes to one. Without it two of them read her
 * calendar before either has written. Key: `trainer:<staffId>`, the staff row's own spelling, so
 * one trainer is one key. Taken before the overlap read and the insert; held to COMMIT.
 */
export async function lockTrainer(tx: Tx, staffId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`trainer:${staffId}`}))`);
}
