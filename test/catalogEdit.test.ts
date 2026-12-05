import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  planCatalogEdit,
  type CatalogEditBody,
  type CatalogRow,
  type CatalogWrite,
} from '../src/lib/catalogEdit.js';

/**
 * Item 81's edit planner (designs/o-offerings-crud.md §2.6 (b) and (c)), pure: given the
 * row selling today, the row scheduled after it, the body and today, the ordered writes.
 * T0–T5 are the design's table. Each case also replays its writes on a model of the key's
 * rows, so "close before open" and "DELETE before INSERT" are proven on the two rules the
 * database enforces (at most one open row per key; one row per key and first day), not
 * only read off the list.
 */

const TODAY = '2026-05-19';
const D = '2026-06-18'; // TODAY + 30, Chicago calendar days
const S_DAY = '2026-06-10'; // a change scheduled by an earlier edit

const L: CatalogRow = {
  id: 'L',
  price_cents: 45_600,
  credits: 8,
  label: 'Fayetteville 2x Weekly',
  is_popular: false,
  expiry_months: 1,
  effective_from: '2026-01-01',
  effective_to: null,
};
const L_BEFORE_S: CatalogRow = { ...L, effective_to: S_DAY };
const S: CatalogRow = { ...L, id: 'S', price_cents: 48_000, effective_from: S_DAY };
const L_OPENED_TODAY: CatalogRow = { ...L, id: 'L-today', effective_from: TODAY };

function plan(selling: CatalogRow, body: CatalogEditBody, scheduled?: CatalogRow) {
  return planCatalogEdit({
    selling,
    ...(scheduled !== undefined ? { scheduled } : {}),
    body,
    today: TODAY,
  });
}

interface ModelRow {
  id: string;
  price_cents: number;
  credits: number;
  label: string;
  is_popular: boolean;
  expiry_months: number;
  effective_from: string;
  effective_to: string | null;
}

/**
 * The key's rows after each write, checked after every step against the partial unique
 * index (one open row per key) and `UNIQUE (key, effective_from)`, as the database would.
 */
function replay(
  selling: CatalogRow,
  scheduled: CatalogRow | undefined,
  writes: readonly CatalogWrite[],
): ModelRow[] {
  const rows: ModelRow[] = [{ ...selling }, ...(scheduled !== undefined ? [{ ...scheduled }] : [])];
  let sellingId = selling.id;
  let scheduledId = scheduled?.id;
  let minted = 0;
  const find = (id: string | undefined): ModelRow => {
    const row = rows.find((r) => r.id === id);
    assert.ok(row, `no row ${id}`);
    return row;
  };
  for (const [step, write] of writes.entries()) {
    switch (write.op) {
      case 'correct-selling':
        Object.assign(find(sellingId), write.fields);
        break;
      case 'end-selling':
        find(sellingId).effective_to = write.at;
        break;
      case 'open-selling': {
        const from = find(sellingId);
        minted += 1;
        const row = { ...from, ...write.fields, id: `new-${minted}`, effective_from: write.from, effective_to: write.to };
        rows.push(row);
        sellingId = row.id;
        break;
      }
      case 'correct-scheduled':
        Object.assign(find(scheduledId), write.fields);
        break;
      case 'delete-scheduled':
        rows.splice(rows.indexOf(find(scheduledId)), 1);
        scheduledId = undefined;
        break;
      case 'schedule': {
        const from = find(sellingId);
        minted += 1;
        const row = {
          ...from,
          id: `new-${minted}`,
          price_cents: write.price_cents,
          credits: write.credits,
          effective_from: write.from,
          effective_to: null,
        };
        rows.push(row);
        scheduledId = row.id;
        break;
      }
    }
    const open = rows.filter((r) => r.effective_to === null);
    assert.ok(open.length <= 1, `step ${step} (${write.op}): ${open.length} open rows (23505)`);
    const days = rows.map((r) => r.effective_from);
    assert.equal(new Set(days).size, days.length, `step ${step} (${write.op}): two rows on one day`);
  }
  return rows.sort((a, b) => a.effective_from.localeCompare(b.effective_from));
}

describe('T0: no terms in the body', () => {
  test('the at-once fields on a row opened before today: close it at today, then open its successor to its old end', () => {
    const p = plan(L, { label: 'Fayetteville Twice Weekly' });
    assert.equal(p.termsCase, 'T0');
    assert.deepEqual(p.writes, [
      { op: 'end-selling', at: TODAY },
      { op: 'open-selling', fields: { label: 'Fayetteville Twice Weekly' }, from: TODAY, to: null },
    ]);
    const rows = replay(L, undefined, p.writes);
    assert.deepEqual(
      rows.map((r) => [r.id, r.label, r.effective_from, r.effective_to, r.price_cents]),
      [
        ['L', 'Fayetteville 2x Weekly', '2026-01-01', TODAY, 45_600],
        ['new-1', 'Fayetteville Twice Weekly', TODAY, null, 45_600],
      ],
    );
  });

  test('a row opened today is corrected in place: one write, no new row', () => {
    const p = plan(L_OPENED_TODAY, { is_popular: true, expiry_months: 3 });
    assert.equal(p.termsCase, 'T0');
    assert.deepEqual(p.writes, [
      { op: 'correct-selling', fields: { is_popular: true, expiry_months: 3 } },
    ]);
  });

  test('with a change scheduled: the successor stops where the row stopped, and the scheduled row takes the fields in place', () => {
    const p = plan(L_BEFORE_S, { label: 'Fayetteville Twice Weekly', expiry_months: 2 }, S);
    assert.equal(p.termsCase, 'T0');
    const fields = { label: 'Fayetteville Twice Weekly', expiry_months: 2 };
    assert.deepEqual(p.writes, [
      { op: 'end-selling', at: TODAY },
      { op: 'open-selling', fields, from: TODAY, to: S_DAY },
      { op: 'correct-scheduled', fields },
    ]);
    const rows = replay(L_BEFORE_S, S, p.writes);
    assert.deepEqual(
      rows.map((r) => [r.id, r.label, r.expiry_months, r.effective_from, r.effective_to, r.price_cents]),
      [
        ['L', 'Fayetteville 2x Weekly', 1, '2026-01-01', TODAY, 45_600],
        ['new-1', 'Fayetteville Twice Weekly', 2, TODAY, S_DAY, 45_600],
        ['S', 'Fayetteville Twice Weekly', 2, S_DAY, null, 48_000],
      ],
    );
  });

  test('fields equal to the selling row are dropped: nothing to write', () => {
    const p = plan(L, { label: 'Fayetteville 2x Weekly', is_popular: false, expiry_months: 1 });
    assert.equal(p.termsCase, 'T0');
    assert.deepEqual(p.atOnce, {});
    assert.deepEqual(p.writes, []);
  });
});

describe('the terms', () => {
  test('T1: the selling terms with nothing scheduled change nothing', () => {
    const p = plan(L, { price_cents: 45_600, credits: 8 });
    assert.equal(p.termsCase, 'T1');
    assert.deepEqual(p.writes, []);
  });

  test('T2: the selling terms with a change scheduled cancel it: DELETE it, then re-open the selling row', () => {
    const p = plan(L_BEFORE_S, { price_cents: 45_600, credits: 8 }, S);
    assert.equal(p.termsCase, 'T2');
    assert.deepEqual(p.writes, [{ op: 'delete-scheduled' }, { op: 'end-selling', at: null }]);
    const rows = replay(L_BEFORE_S, S, p.writes);
    assert.deepEqual(
      rows.map((r) => [r.id, r.effective_to]),
      [['L', null]],
    );
  });

  test('T2 with a rename: the successor is opened, then re-opened, and the scheduled row is not touched before it goes', () => {
    const p = plan(L_BEFORE_S, { label: 'Fay 2x', price_cents: 45_600 }, S);
    assert.equal(p.termsCase, 'T2');
    assert.deepEqual(p.writes, [
      { op: 'end-selling', at: TODAY },
      { op: 'open-selling', fields: { label: 'Fay 2x' }, from: TODAY, to: S_DAY },
      { op: 'delete-scheduled' },
      { op: 'end-selling', at: null },
    ]);
    replay(L_BEFORE_S, S, p.writes);
  });

  test('T3: the scheduled terms again change nothing, and the change keeps its day', () => {
    const p = plan(L_BEFORE_S, { price_cents: 48_000 }, S);
    assert.equal(p.termsCase, 'T3');
    assert.deepEqual(p.writes, []);
  });

  test('T4: new terms with nothing scheduled: close the selling row at D, then schedule from D', () => {
    const p = plan(L, { price_cents: 48_000 });
    assert.equal(p.termsCase, 'T4');
    assert.deepEqual(p.writes, [
      { op: 'end-selling', at: D },
      { op: 'schedule', price_cents: 48_000, credits: 8, from: D },
    ]);
    const rows = replay(L, undefined, p.writes);
    assert.deepEqual(
      rows.map((r) => [r.id, r.price_cents, r.credits, r.effective_from, r.effective_to]),
      [
        ['L', 45_600, 8, '2026-01-01', D],
        ['new-1', 48_000, 8, D, null],
      ],
    );
  });

  test('T4 on a row opened today, with a rename: corrected in place, then closed at D', () => {
    const p = plan(L_OPENED_TODAY, { label: 'Fay 2x', credits: 10 });
    assert.equal(p.termsCase, 'T4');
    assert.deepEqual(p.writes, [
      { op: 'correct-selling', fields: { label: 'Fay 2x' } },
      { op: 'end-selling', at: D },
      { op: 'schedule', price_cents: 45_600, credits: 10, from: D },
    ]);
    const rows = replay(L_OPENED_TODAY, undefined, p.writes);
    assert.equal(rows.at(-1)?.label, 'Fay 2x', 'the scheduled row carries the new name');
  });

  test('T5: other terms with a change scheduled: DELETE it, INSERT the new one from D, then move the selling row`s end to D', () => {
    const p = plan(L_BEFORE_S, { price_cents: 47_000 }, S);
    assert.equal(p.termsCase, 'T5');
    assert.deepEqual(p.writes, [
      { op: 'delete-scheduled' },
      { op: 'schedule', price_cents: 47_000, credits: 8, from: D },
      { op: 'end-selling', at: D },
    ]);
    const rows = replay(L_BEFORE_S, S, p.writes);
    assert.deepEqual(
      rows.map((r) => [r.id, r.price_cents, r.effective_from, r.effective_to]),
      [
        ['L', 45_600, '2026-01-01', D],
        ['new-1', 47_000, D, null],
      ],
    );
  });

  test('T5: a field left out keeps the scheduled value, not the selling one', () => {
    const scheduled = { ...S, credits: 10 };
    const p = plan(L_BEFORE_S, { price_cents: 47_000 }, scheduled);
    assert.equal(p.termsCase, 'T5');
    assert.deepEqual(p.writes[1], { op: 'schedule', price_cents: 47_000, credits: 10, from: D });
  });

  test('T5 on the scheduled row`s own day: the DELETE comes first, so the INSERT on that day is free', () => {
    const today = { ...S, id: 'S-on-D', effective_from: D };
    const p = plan({ ...L, effective_to: D }, { price_cents: 47_000 }, today);
    assert.equal(p.termsCase, 'T5');
    replay({ ...L, effective_to: D }, today, p.writes);
  });

  test('T5 with a rename: the scheduled row is replaced, never corrected first, and the new one carries the name', () => {
    const p = plan(L_BEFORE_S, { label: 'Fay 2x', price_cents: 47_000 }, S);
    assert.equal(p.termsCase, 'T5');
    assert.deepEqual(p.writes, [
      { op: 'end-selling', at: TODAY },
      { op: 'open-selling', fields: { label: 'Fay 2x' }, from: TODAY, to: S_DAY },
      { op: 'delete-scheduled' },
      { op: 'schedule', price_cents: 47_000, credits: 8, from: D },
      { op: 'end-selling', at: D },
    ]);
    const rows = replay(L_BEFORE_S, S, p.writes);
    assert.deepEqual(
      rows.map((r) => [r.label, r.price_cents, r.effective_from, r.effective_to]),
      [
        ['Fayetteville 2x Weekly', 45_600, '2026-01-01', TODAY],
        ['Fay 2x', 45_600, TODAY, D],
        ['Fay 2x', 47_000, D, null],
      ],
    );
  });

  test('a decrease waits 30 days like an increase', () => {
    const p = plan(L, { price_cents: 40_000 });
    assert.equal(p.termsCase, 'T4');
    assert.deepEqual(p.writes[1], { op: 'schedule', price_cents: 40_000, credits: 8, from: D });
  });
});
