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

/**
 * Every base table of the database, counted. A refusal before any handler writes none of them:
 * the domain rows, `audit_log`, `idempotency_keys`, the notices and every money table included.
 * The table list is read from the catalog, so a table added later is counted too.
 */
export async function tableCounts(): Promise<Record<string, number>> {
  const { rows: tables } = await db.execute<{ name: string }>(
    sql`SELECT table_name::text AS name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`,
  );
  assert.ok(tables.length > 0, 'no tables found: the count would prove nothing');
  for (const money of MONEY_TABLES) {
    assert.ok(
      tables.some((t) => t.name === money),
      `${money} is not a table here: the money list is stale`,
    );
  }
  const counts = sql.join(
    tables.map(
      ({ name }) => sql`SELECT ${name}::text AS name, count(*)::int AS n FROM ${sql.identifier(name)}`,
    ),
    sql` UNION ALL `,
  );
  const { rows } = await db.execute<{ name: string; n: number }>(counts);
  return Object.fromEntries(rows.map((row) => [row.name, row.n]));
}

/** `before` and now, table by table: equal, or the failure names each table that moved. */
/** Every table whose row count moved since `before`, as `name: before → after`. */
export async function movedTables(before: Record<string, number>): Promise<string[]> {
  const after = await tableCounts();
  return Object.keys({ ...before, ...after })
    .filter((t) => before[t] !== after[t])
    .map((t) => `${t}: ${before[t]} → ${after[t]}`);
}

export async function assertNothingWritten(
  before: Record<string, number>,
  what: string,
): Promise<void> {
  assert.deepEqual(
    await movedTables(before),
    [],
    `${what} wrote rows (money tables: ${MONEY_TABLES.join(', ')})`,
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
