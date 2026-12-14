import assert from 'node:assert/strict';
import { sql } from 'drizzle-orm';
import { db } from '../../src/db/client.js';

/**
 * O-ANNOUNCE-FIXES S6, the NUL sweep (designs/o-announce-fixes.md §9): what its pins share.
 * `nul-guard.test.ts` (P-S6-1 … P-S6-3) and `nul-guard-roads.test.ts` (P-S6-4).
 */

/** The hook's one answer: where the NUL was (body, query or params) and the path to it. */
export function nulMessage(where: 'body' | 'query' | 'params', path: string): string {
  return `invalid ${where}: ${path}: must not hold a NUL character`;
}

/**
 * The money and credit tables, named so a failed count says which one moved: an order, a charge,
 * an invoice, a refund, a credit or a lot's date, a card, a Stripe customer, a Stripe event.
 */
export const MONEY_TABLES = [
  'orders',
  'charges',
  'invoices',
  'refunds',
  'credit_ledger',
  'credit_lot_expiry_edits',
  'payment_methods',
  'stripe_customers',
  'stripe_events',
] as const;

/** One table in a snapshot: its row count, and an md5 over its rows. */
export interface TableState {
  rows: number;
  md5: string;
}

/** Every base table of the database, by name. */
export type TableSnapshot = Record<string, TableState>;

/**
 * Every base table of the database, counted and hashed. A refusal before any handler writes none
 * of them: the domain rows, `audit_log`, `idempotency_keys`, the notices and every money table
 * included. The hash is an md5 over the table's rows as text, in the order of that text, so an
 * UPDATE that leaves the count where it was (a status flip, a lot decrement) moves it too (S6
 * code round 1: the Fable seat's L3, the Opus seat's L2). The table list is read from the
 * catalog, so a table added later is counted and hashed too.
 */
export async function tableSnapshot(): Promise<TableSnapshot> {
  const { rows: tables } = await db.execute<{ name: string }>(
    sql`SELECT table_name::text AS name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`,
  );
  assert.ok(tables.length > 0, 'no tables found: the snapshot would prove nothing');
  for (const money of MONEY_TABLES) {
    assert.ok(
      tables.some((t) => t.name === money),
      `${money} is not a table here: the money list is stale`,
    );
  }
  // `ROW(snap.*)` is the whole row whatever the table's columns are called (a bare alias would
  // read a column of the same name instead).
  const states = sql.join(
    tables.map(
      ({ name }) =>
        sql`SELECT ${name}::text AS name, count(*)::int AS n,
              coalesce(md5(string_agg(ROW(snap.*)::text, '|' ORDER BY ROW(snap.*)::text)), '-') AS md5
            FROM ${sql.identifier(name)} snap`,
    ),
    sql` UNION ALL `,
  );
  const { rows } = await db.execute<{ name: string; n: number; md5: string }>(states);
  return Object.fromEntries(rows.map((row) => [row.name, { rows: row.n, md5: row.md5 }]));
}

/**
 * Every table that moved since `before`: `name: before → after` when its row count moved, and
 * `name: <n> rows, content changed` when only its rows did.
 */
export async function movedTables(before: TableSnapshot): Promise<string[]> {
  const after = await tableSnapshot();
  return Object.keys({ ...before, ...after })
    .filter((t) => before[t]?.rows !== after[t]?.rows || before[t]?.md5 !== after[t]?.md5)
    .map((t) =>
      before[t]?.rows === after[t]?.rows
        ? `${t}: ${after[t]?.rows} rows, content changed`
        : `${t}: ${before[t]?.rows} → ${after[t]?.rows}`,
    );
}

/** `before` and now, table by table: equal, or the failure names each table that moved. */
export async function assertNothingWritten(before: TableSnapshot, what: string): Promise<void> {
  assert.deepEqual(
    await movedTables(before),
    [],
    `${what} wrote or changed rows (money tables: ${MONEY_TABLES.join(', ')})`,
  );
}

/** The `idempotency_keys` rows for one key: a refusal before the handler claims none. */
export async function idempotencyRows(key: string): Promise<number> {
  const { rows } = await db.execute<{ n: number }>(
    sql`SELECT count(*)::int AS n FROM idempotency_keys WHERE key = ${key}`,
  );
  return rows[0]?.n ?? -1;
}

/** `depth` nested arrays with a string holding a NUL at the bottom, as JSON text. */
export function nestedArrays(depth: number): string {
  return `${'['.repeat(depth)}"a\\u0000b"${']'.repeat(depth)}`;
}
