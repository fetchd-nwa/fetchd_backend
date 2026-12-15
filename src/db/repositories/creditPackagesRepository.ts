import { createHash } from 'node:crypto';
import { and, asc, desc, eq, gt, inArray, isNull, lte, ne, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { readThrough } from '../../lib/cache.js';
import { db } from '../client.js';
import { bookingMode, creditPackages, type LocationKey } from '../schema/schema.js';
import {
  CREDIT_TIERS,
  type CreditPackageUpcomingWire,
  type CreditTier,
  type StaffCreditPackageWire,
} from '../../contracts/wire.js';
import { startWindow, type AtOnceFields } from '../../lib/catalogEdit.js';
import { ApiError } from '../../lib/errors.js';
import type { Tx } from '../tx.js';

type BookingMode = (typeof bookingMode.enumValues)[number];
type Runner = Tx | typeof db;

/**
 * Catalog reads for purchasable credit packs (schema.sql credit_packages +
 * DATA-CONTRACT §B CreditPackage). One row is one campus, program and tier, and a
 * key names one campus (M4.05). Effective-dated since the Δ 2026-06-08, mirroring
 * service_rates: each key tracks a sequence of rows with non-overlapping
 * `[effective_from, effective_to)` windows (`effective_to NULL` = open-ended
 * current). A price or credit change is "close the selling row's effective_to at the
 * day staff pick, at least 30 days on (her #114), + insert the scheduled row from it" — never
 * an edit (the terms trigger, M5.41), so a past purchase's `package_id` keeps pointing at the
 * exact price it bought.
 * A name, Popular or `expiry_months` edit opens a successor today or corrects today's
 * row in place. Retiring a pack is just closing effective_to at today with no
 * replacement; the window filter is the retirement switch (no separate `active` flag).
 * The writers below are item 81's (designs/o-offerings-crud.md §2.5–§2.7), each run by
 * `routes/staffCreditPackages.ts` under `withCreditCatalogLock`.
 *
 * Ordering: `mode ASC, credits ASC`, then `key` so a tie has one answer. Postgres
 * orders enum columns by `pg_enum.enumsortorder` (declaration order), not
 * alphabetically — the `booking_mode` enum is declared `('school', 'daycare')`,
 * so school packs emit before daycare packs. The snapshot pins the order.
 */
export interface CreditPackageRow {
  key: string;
  location: LocationKey;
  mode: BookingMode;
  credits: number;
  price_cents: number;
  label: string;
  is_popular: boolean;
  tier: CreditTier;
  single_day: boolean;
  expiry_months: number;
  /** The scheduled row's terms, when one follows the selling row (item 81). Omitted when none. */
  upcoming?: CreditPackageUpcomingWire;
}

/** `findByKey` additionally returns the surrogate `id` so the purchase path can
 * stamp the exact priced version onto the `credit_ledger` row. */
export interface CreditPackageWithId extends CreditPackageRow {
  id: string;
}

const PACKAGE_PROJECTION = {
  id: creditPackages.id,
  key: creditPackages.key,
  location: creditPackages.location,
  mode: creditPackages.mode,
  credits: creditPackages.credits,
  price_cents: creditPackages.priceCents,
  label: creditPackages.label,
  is_popular: creditPackages.isPopular,
  tier: creditPackages.tier,
  single_day: creditPackages.singleDay,
  expiry_months: creditPackages.expiryMonths,
} as const;

/** One row of a key with its window, as the staff read and the writers read it (item 81). */
export interface CatalogKeyRow extends CreditPackageWithId {
  effective_from: string;
  effective_to: string | null;
}

const KEY_ROW_PROJECTION = {
  ...PACKAGE_PROJECTION,
  effective_from: creditPackages.effectiveFrom,
  effective_to: creditPackages.effectiveTo,
} as const;

/** A key's rows that sell today or later: the one selling (L) and the one scheduled after it (S). */
export interface KeyRows {
  selling?: CatalogKeyRow;
  scheduled?: CatalogKeyRow;
}

/**
 * Read-through cache for the purchasable catalog. Reference data (rates +
 * packages), shared across every owner at a location, re-read on every
 * booking/credits screen — the classic cache-worthy shape. The key is
 * effective-dated by `today`, so it rolls over on its own at the Chicago
 * midnight boundary; a mid-day repricing (close-the-window + insert, rare)
 * is stale only until the TTL. Every staff catalog write (item 81: the create, the
 * PATCH and the stop) wipes `creditPackagesInvalidationPattern(location)` in its own
 * request, so a shop opened one second later reads the change.
 */
const CREDIT_PACKAGES_TTL_SEC = 300;

const CREDIT_PACKAGE_ROW_SCHEMA: z.ZodType<CreditPackageRow> = z.object({
  key: z.string(),
  location: z.enum(['fayetteville', 'bentonville']),
  mode: z.enum(['school', 'daycare']),
  credits: z.number(),
  price_cents: z.number(),
  label: z.string(),
  is_popular: z.boolean(),
  tier: z.enum(CREDIT_TIERS),
  single_day: z.boolean(),
  expiry_months: z.number(),
  // Optional, so an entry cached before item 81 still parses (it has none until the next wipe).
  upcoming: z
    .object({ price_cents: z.number(), credits: z.number(), starts_on: z.string() })
    .optional(),
});
const CREDIT_PACKAGE_ROWS_SCHEMA = CREDIT_PACKAGE_ROW_SCHEMA.array();

/** Cache key for the active catalog at one (location, day). */
export function creditPackagesCacheKey(location: LocationKey, today: string): string {
  return `creditpackages:${location}:${today}`;
}

/** Every cached catalog day of one campus. */
export function creditPackagesInvalidationPattern(location: LocationKey): string {
  return `creditpackages:${location}:*`;
}

/** A row whose `[effective_from, effective_to)` window contains `today`. */
function effectiveAt(today: string) {
  return and(
    lte(creditPackages.effectiveFrom, today),
    or(isNull(creditPackages.effectiveTo), gt(creditPackages.effectiveTo, today)),
  );
}

/** A row that sells today or later: its window has not ended by `today`. */
function notEndedBy(today: string) {
  return or(isNull(creditPackages.effectiveTo), gt(creditPackages.effectiveTo, today));
}

/**
 * A pack's version (item 81, §2.6 (a)): the first 16 hex characters of sha256 over the
 * selling and scheduled rows' id, terms, at-once fields and window, in `effective_from`
 * order. It changes on every write to the pack, and on the day a scheduled change starts
 * selling (the set of rows changes).
 */
export function versionOf(rows: KeyRows): string {
  const parts = [rows.selling, rows.scheduled]
    .filter((row): row is CatalogKeyRow => row !== undefined)
    .sort((a, b) => a.effective_from.localeCompare(b.effective_from))
    .map((row) => [
      row.id,
      row.price_cents,
      row.credits,
      row.label,
      row.is_popular,
      row.expiry_months,
      row.effective_from,
      row.effective_to,
    ]);
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
}

/**
 * The coming terms of a pack, as every read names them (§2.10): only a scheduled row that
 * starts the day the selling row stops, as the routes write it.
 */
export function upcomingOf(rows: KeyRows): CreditPackageUpcomingWire | undefined {
  const { selling, scheduled } = rows;
  if (selling === undefined || scheduled === undefined) return undefined;
  if (scheduled.effective_from !== selling.effective_to) return undefined;
  return {
    price_cents: scheduled.price_cents,
    credits: scheduled.credits,
    starts_on: scheduled.effective_from,
  };
}

/**
 * The staff wire of a selling row and the row scheduled after it, as of `today` (Chicago):
 * `start_window` (her #114) is read at `today`, and its `upcoming_earliest` is present exactly
 * when `upcoming` is.
 */
export function toStaffWire(
  rows: KeyRows & { selling: CatalogKeyRow },
  today: string,
): StaffCreditPackageWire {
  const { selling } = rows;
  const upcoming = upcomingOf(rows);
  return {
    key: selling.key,
    location: selling.location,
    mode: selling.mode,
    tier: selling.tier,
    credits: selling.credits,
    price_cents: selling.price_cents,
    label: selling.label,
    is_popular: selling.is_popular,
    single_day: selling.single_day,
    expiry_months: selling.expiry_months,
    ...(upcoming !== undefined ? { upcoming } : {}),
    version: versionOf(rows),
    start_window: startWindow(today, upcoming !== undefined ? rows.scheduled : undefined),
  };
}

/** Splits a key's not-ended rows, read in `effective_from` order, into L and S. */
function splitKeyRows(rows: readonly CatalogKeyRow[], today: string): KeyRows {
  const out: KeyRows = {};
  for (const row of rows) {
    if (row.effective_from <= today) out.selling = row;
    else if (out.scheduled === undefined) out.scheduled = row;
  }
  return out;
}

/**
 * The key a new pack is given (§2.5 step 2): the label lowercased, each run of characters
 * outside `[a-z0-9]` turned into `-`, `-` trimmed, cut to 40 (and trimmed again, so a cut
 * never leaves a double dash before the campus), `pack` if empty; then `-` and the campus.
 */
export function keyStemOf(label: string, location: LocationKey): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return `${slug === '' ? 'pack' : slug}-${location}`;
}

/** The suffixes tried after the stem itself: `-2` … `-99` (§2.5). */
const KEY_SUFFIX_MAX = 99;

/**
 * A scheduled row's DELETE refused by a foreign key (23503) or by its `lock_timeout` (55P03,
 * §17 OF7): a purchase reached it in the instant its first day began (the midnight straddle,
 * §2.4). The route answers 409 `package_changed` with the pack as it then reads.
 */
export class ScheduledRowReferencedError extends Error {
  constructor(readonly rowId: string) {
    super(`credit_packages ${rowId} is referenced: a purchase reached it`);
    this.name = 'ScheduledRowReferencedError';
  }
}

/**
 * The longest a scheduled row's DELETE waits on any one lock (§17 OF7), under the database's
 * `deadlock_timeout` (1 s by default), so the DELETE always yields before a deadlock check runs.
 */
export const SCHEDULED_ROW_DELETE_LOCK_TIMEOUT_MS = 100;

/**
 * Whether `err`, or an error it wraps (Drizzle wraps the driver's), carries one of `codes`:
 * 23503, the row is referenced; 55P03, a lock was not granted within `lock_timeout`.
 */
function hasPgCode(err: unknown, codes: readonly string[]): boolean {
  for (let e: unknown = err, depth = 0; e !== null && typeof e === 'object' && depth < 4; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && codes.includes(code)) return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}


export const creditPackagesRepository = {
  /**
   * The catalog currently purchasable at `location` on `today` — the one
   * effective row per `key` whose window contains today. `today` is the
   * Chicago-bucketed YYYY-MM-DD the route computes via `bucketChicagoToday`
   * (the cross-cutting timezone invariant), never raw UTC.
   *
   * `DISTINCT ON (key)` + `ORDER BY key, effective_from DESC` collapses to the
   * single live window per key — belt-and-suspenders against a manual overlap
   * (the write path keeps windows non-overlapping). The result is then ordered
   * by enum mode + credits for the wire.
   */
  async findActive(location: LocationKey, today: string): Promise<CreditPackageRow[]> {
    return readThrough(
      creditPackagesCacheKey(location, today),
      CREDIT_PACKAGES_TTL_SEC,
      CREDIT_PACKAGE_ROWS_SCHEMA,
      async () => {
        const current = db
          .selectDistinctOn([creditPackages.key], {
            ...PACKAGE_PROJECTION,
            effective_to: creditPackages.effectiveTo,
          })
          .from(creditPackages)
          .where(and(eq(creditPackages.location, location), effectiveAt(today)))
          .orderBy(asc(creditPackages.key), desc(creditPackages.effectiveFrom))
          .as('current_packages');
        // Item 81 (§2.10): the row scheduled right after the selling one, whose terms the
        // shop names as `upcoming`. Information only: nothing here sells it before its day.
        const next = alias(creditPackages, 'scheduled_packages');

        const rows = await db
          .select({
            key: current.key,
            location: current.location,
            mode: current.mode,
            credits: current.credits,
            price_cents: current.price_cents,
            label: current.label,
            is_popular: current.is_popular,
            tier: current.tier,
            single_day: current.single_day,
            expiry_months: current.expiry_months,
            next_price_cents: next.priceCents,
            next_credits: next.credits,
            next_from: next.effectiveFrom,
          })
          .from(current)
          .leftJoin(
            next,
            and(
              eq(next.key, current.key),
              eq(next.effectiveFrom, current.effective_to),
              gt(next.effectiveFrom, today),
            ),
          )
          .orderBy(asc(current.mode), asc(current.credits), asc(current.key));
        return rows.map(({ next_price_cents, next_credits, next_from, ...row }) =>
          next_price_cents !== null && next_credits !== null && next_from !== null
            ? {
                ...row,
                upcoming: { price_cents: next_price_cents, credits: next_credits, starts_on: next_from },
              }
            : row,
        );
      },
    );
  },

  /**
   * Day 14 — POST /credit-packages/:key/purchase lookup. Returns the row
   * effective at `today` for this key, or undefined when no key matches OR the
   * only windows are closed/future (retired). A key names its campus, so no
   * location is asked for. The route maps undefined to 404 — retired packages
   * and unknown keys collapse to one shape (no enumeration of retired catalog
   * entries).
   *
   * Read in tx1 `FOR KEY SHARE` (item 81, designs/o-offerings-crud.md §16 OF2), so a purchase
   * never meets a half-gone row: the one DELETE a catalog write runs (a scheduled row cancelled
   * or replaced, the midnight straddle of §2.4) waits at most 100 ms for a purchase that read
   * that row (§17 OF7), then answers 409 `package_changed`, where it would otherwise commit
   * first and leave the purchase's charge INSERT a 23503, a 500. `KEY SHARE` conflicts with no
   * other catalog write: none moves a key column (the terms trigger), so a stop, a close, a
   * re-open and an at-once edit never wait on a purchase.
   *
   * Nothing found is read once more (§16 OF2b, EP-137). A cancel whose DELETE has not committed
   * when this read starts makes it wait on the deleted row and then skip it, and this
   * statement's snapshot predates the row the cancel re-opened, so the pack on sale reads as
   * gone. A second statement (READ COMMITTED: a fresh snapshot) sees what the cancel
   * committed, and the purchase's guard then compares her terms with it. Once only: a key with
   * nothing on sale reads nothing twice and stays 404.
   */
  async findByKey(
    tx: Tx,
    key: string,
    today: string,
  ): Promise<(CreditPackageWithId & { effective_from: string }) | undefined> {
    // `effective_from` for the purchase's old-build rule (item 81, §2.3); PACKAGE_PROJECTION
    // itself is unchanged, so no shop or wire row gains the column.
    const read = () =>
      tx
        .select({ ...PACKAGE_PROJECTION, effective_from: creditPackages.effectiveFrom })
        .from(creditPackages)
        .where(and(eq(creditPackages.key, key), effectiveAt(today)))
        .orderBy(desc(creditPackages.effectiveFrom))
        .limit(1)
        .for('key share');
    const [row] = await read();
    if (row !== undefined) return row;
    const [again] = await read();
    return again;
  },

  /**
   * The row a booking's top-up chose, taken `FOR KEY SHARE` by id until tx1 ends (§17 OF8), as
   * the shop's purchase holds its row (`findByKey`, §16 OF2): the charge INSERT that follows
   * then never meets a half-gone row, and a staff write's DELETE of it yields with 409 (OF7).
   * False when the row is gone (a cancel or reschedule deleted it after the top-up's read) or
   * no longer sells on `today` (stopped since that read).
   */
  async lockLiveById(tx: Tx, id: string, today: string): Promise<boolean> {
    const [row] = await tx
      .select({ id: creditPackages.id })
      .from(creditPackages)
      .where(and(eq(creditPackages.id, id), effectiveAt(today)))
      .for('key share');
    return row !== undefined;
  },

  /**
   * Every row of one campus and program live on `today`, read in the booking's own
   * transaction, never through the catalog's cache: the offer and a top-up's re-check are
   * money, so a price must be the row's and not a read five minutes old. Unlocked: `DISTINCT
   * ON` cannot take a row lock, so a top-up locks the row it chose with {@link lockLiveById}.
   */
  async findLiveForProgram(
    tx: Tx,
    args: { location: LocationKey; mode: BookingMode; today: string },
  ): Promise<CreditPackageWithId[]> {
    return tx
      .selectDistinctOn([creditPackages.key], PACKAGE_PROJECTION)
      .from(creditPackages)
      .where(
        and(
          eq(creditPackages.location, args.location),
          eq(creditPackages.mode, args.mode),
          effectiveAt(args.today),
        ),
      )
      .orderBy(asc(creditPackages.key), desc(creditPackages.effectiveFrom));
  },

  // ── Item 81: the staff catalog's reads and writers (designs/o-offerings-crud.md §2.5–§2.7) ──
  // Every writer runs in the route's transaction under `withCreditCatalogLock`, so the
  // audit trigger records the staffer (`withMutation`'s actor) on every UPDATE and DELETE.

  /** The campus a key names (any row: a key names one campus, and the terms trigger keeps it so). */
  async keyLocation(tx: Tx, key: string): Promise<LocationKey | undefined> {
    const [row] = await tx
      .select({ location: creditPackages.location })
      .from(creditPackages)
      .where(eq(creditPackages.key, key))
      .limit(1);
    return row?.location;
  },

  /** The key's row selling on `today` (L) and the first one scheduled after it (S). */
  async rowsOfKey(runner: Runner, key: string, today: string): Promise<KeyRows> {
    const rows = await runner
      .select(KEY_ROW_PROJECTION)
      .from(creditPackages)
      .where(and(eq(creditPackages.key, key), notEndedBy(today)))
      .orderBy(asc(creditPackages.effectiveFrom));
    return splitKeyRows(rows, today);
  },

  /** The coming terms of a key on `today`, as the shop names them (the purchase's 422 details). */
  async scheduledFor(
    runner: Runner,
    key: string,
    today: string,
  ): Promise<CreditPackageUpcomingWire | undefined> {
    return upcomingOf(await creditPackagesRepository.rowsOfKey(runner, key, today));
  },

  /**
   * Whether another pack selling or scheduled at the campus has this label, trimmed and
   * case ignored (§2.5 step 1). A stopped pack's label is free again.
   */
  async labelTaken(
    tx: Tx,
    location: LocationKey,
    label: string,
    today: string,
    exceptKey?: string,
  ): Promise<boolean> {
    const [row] = await tx
      .select({ key: creditPackages.key })
      .from(creditPackages)
      .where(
        and(
          eq(creditPackages.location, location),
          notEndedBy(today),
          sql`lower(btrim(${creditPackages.label})) = lower(btrim(${label}))`,
          exceptKey !== undefined ? ne(creditPackages.key, exceptKey) : undefined,
        ),
      )
      .limit(1);
    return row !== undefined;
  },

  /**
   * The key a new pack is given: the stem, else `-2` … `-99` (any row of a key holds it, a
   * stopped pack's included). Past that, 409 `package_label_taken`.
   */
  async nextFreeKey(tx: Tx, label: string, location: LocationKey): Promise<string> {
    const stem = keyStemOf(label, location);
    const candidates = [stem];
    for (let n = 2; n <= KEY_SUFFIX_MAX; n++) candidates.push(`${stem}-${n}`);
    const taken = new Set(
      (
        await tx
          .selectDistinct({ key: creditPackages.key })
          .from(creditPackages)
          .where(inArray(creditPackages.key, candidates))
      ).map((row) => row.key),
    );
    const free = candidates.find((key) => !taken.has(key));
    if (free === undefined) {
      throw new ApiError(
        'package_label_taken',
        `every key for "${label}" at ${location} is taken: choose another name`,
      );
    }
    return free;
  },

  /**
   * `GET /staff/credit-packages?location=`: every pack selling at the campus on `today`,
   * with its coming terms, version and start window, straight from the database (never the
   * shop's cache), in the shop's order (mode, credits, key).
   */
  async findStaffCatalog(
    runner: Runner,
    location: LocationKey,
    today: string,
  ): Promise<StaffCreditPackageWire[]> {
    const rows = await runner
      .select(KEY_ROW_PROJECTION)
      .from(creditPackages)
      .where(and(eq(creditPackages.location, location), notEndedBy(today)))
      .orderBy(
        asc(creditPackages.mode),
        asc(creditPackages.credits),
        asc(creditPackages.key),
        asc(creditPackages.effectiveFrom),
      );
    const byKey = new Map<string, CatalogKeyRow[]>();
    for (const row of [...rows].sort((a, b) => a.effective_from.localeCompare(b.effective_from))) {
      const list = byKey.get(row.key) ?? [];
      list.push(row);
      byKey.set(row.key, list);
    }
    const out: StaffCreditPackageWire[] = [];
    for (const row of rows) {
      if (row.effective_from > today) continue; // a scheduled row rides on its selling one
      const split = splitKeyRows(byKey.get(row.key) ?? [], today);
      if (split.selling?.id !== row.id) continue;
      out.push(toStaffWire({ ...split, selling: split.selling }, today));
    }
    return out;
  },

  /** INSERT one catalog row, its staffer recorded; answers its id. */
  async insertRow(
    tx: Tx,
    row: Omit<CatalogKeyRow, 'id'> & { created_by_staff_id: string },
  ): Promise<string> {
    const [inserted] = await tx
      .insert(creditPackages)
      .values({
        key: row.key,
        location: row.location,
        mode: row.mode,
        tier: row.tier,
        singleDay: row.single_day,
        credits: row.credits,
        priceCents: row.price_cents,
        label: row.label,
        isPopular: row.is_popular,
        expiryMonths: row.expiry_months,
        effectiveFrom: row.effective_from,
        effectiveTo: row.effective_to,
        createdByStaffId: row.created_by_staff_id,
      })
      .returning({ id: creditPackages.id });
    if (inserted === undefined) throw new Error('credit_packages INSERT returned no row');
    return inserted.id;
  },

  /** UPDATE one row's `effective_to` (`at` null re-opens it: {@link reopen}). */
  async closeAt(tx: Tx, id: string, at: string | null): Promise<void> {
    await tx.update(creditPackages).set({ effectiveTo: at }).where(eq(creditPackages.id, id));
  },

  /** Re-opens one row (a cancelled change, T2): its window open-ended again. */
  async reopen(tx: Tx, id: string): Promise<void> {
    await creditPackagesRepository.closeAt(tx, id, null);
  },

  /** UPDATE one row's at-once fields in place: a row opened today, or a scheduled one. */
  async updateAtOnce(tx: Tx, id: string, fields: AtOnceFields): Promise<void> {
    await tx
      .update(creditPackages)
      .set({
        ...(fields.label !== undefined ? { label: fields.label } : {}),
        ...(fields.is_popular !== undefined ? { isPopular: fields.is_popular } : {}),
        ...(fields.expiry_months !== undefined ? { expiryMonths: fields.expiry_months } : {}),
      })
      .where(eq(creditPackages.id, id));
  },

  /**
   * DELETE a scheduled row (cancelled or replaced before its first day; the one DELETE in
   * the catalog, §2.1), under a `lock_timeout` of {@link SCHEDULED_ROW_DELETE_LOCK_TIMEOUT_MS}
   * (§17 OF7). The statement has nothing legitimate to wait for: only a purchase locks this
   * row or a row that references it (its tx1's `KEY SHARE`, its charge, its settle's ledger
   * and invoice rows), so a wait means the row has begun selling (two rare exceptions are
   * named at `withCreditCatalogLock`). A refusal by the FK (23503) or by the timeout (55P03)
   * is {@link ScheduledRowReferencedError}; the route answers 409 `package_changed` and writes
   * nothing. Either fails the statement's transaction, so the route runs its writes in a
   * savepoint. Waiting longer is what let it deadlock with that purchase's settle (the settle
   * holds its charge and checks this row; Postgres picks the victim): each wait here ends
   * under `deadlock_timeout`, so the DELETE always yields first.
   *
   * The timeout is set with `set_config(…, true)` just before the statement, inside the
   * route's savepoint, and set back to the value read just before **only after the DELETE
   * succeeds**: a released savepoint keeps a local setting, so without the restore the rest of
   * the write would run under 100 ms. Never in a `finally`: inside the failed savepoint the
   * restore meets 25P02 and replaces the 23503 or 55P03 the route needs (a 500); the
   * savepoint's rollback already puts the value back.
   */
  async deleteScheduled(tx: Tx, id: string): Promise<void> {
    const { rows } = await tx.execute(sql`SELECT current_setting('lock_timeout') AS prior`);
    const prior = (rows[0] as { prior: string }).prior;
    await tx.execute(
      sql`SELECT set_config('lock_timeout', ${`${SCHEDULED_ROW_DELETE_LOCK_TIMEOUT_MS}ms`}, true)`,
    );
    try {
      await tx.delete(creditPackages).where(eq(creditPackages.id, id));
    } catch (err) {
      if (hasPgCode(err, ['23503', '55P03'])) throw new ScheduledRowReferencedError(id);
      throw err;
    }
    await tx.execute(sql`SELECT set_config('lock_timeout', ${prior}, true)`);
  },

  /**
   * Lookup by surrogate id, NO effective-window filter.
   */
  async findById(runner: Runner, id: string): Promise<CreditPackageWithId | undefined> {
    const [row] = await runner
      .select(PACKAGE_PROJECTION)
      .from(creditPackages)
      .where(eq(creditPackages.id, id))
      .limit(1);
    return row;
  },
};
