import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import * as catalogEdit from '../src/lib/catalogEdit.js';
import {
  planCatalogEdit,
  type CatalogEditBody,
  type CatalogEditPlan,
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

/** The planner's answer: a plan, or (her #114) a start day refused. */
function outcome(selling: CatalogRow, body: CatalogEditBody, scheduled?: CatalogRow, today = TODAY) {
  return planCatalogEdit({
    selling,
    ...(scheduled !== undefined ? { scheduled } : {}),
    body,
    today,
  });
}

/**
 * The planner's own decision, with the notice net's throw caught as a value (Revision 5d item
 * 4): `planCatalogEdit` runs `assertNotice` on its writes and throws on a breach, so a planner
 * that wrongly lets a start through would otherwise fail an arm by that throw, never on the
 * arm's assertion. Here it fails the assertion, and the `net` value names the breach. Any other
 * throw is rethrown.
 */
function decided(
  selling: CatalogRow,
  body: CatalogEditBody,
  scheduled?: CatalogRow,
): ReturnType<typeof planCatalogEdit> | { net: string } {
  try {
    return outcome(selling, body, scheduled);
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('assertNotice: ')) {
      return { net: err.message };
    }
    throw err;
  }
}

/** A plan the planner did not refuse. */
function plan(selling: CatalogRow, body: CatalogEditBody, scheduled?: CatalogRow): CatalogEditPlan {
  const p = outcome(selling, body, scheduled);
  assert.ok(!('refused' in p), `refused: ${JSON.stringify(p)}`);
  return p;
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
  // After the last write (her #114, §3.1): a scheduled row left starts where the selling row
  // ends, or every reader drops its "From …" line (`upcomingOf`) and the overlap stays.
  if (scheduledId !== undefined) {
    assert.equal(
      find(scheduledId).effective_from,
      find(sellingId).effective_to,
      'the scheduled row left starts where the selling row ends',
    );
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

/**
 * Her #114 (designs/o-price-start-date.md §1.1–§1.2, §3.1 K1–K8 and K2c; Revision 5, 5a, 5d): staff pick
 * the day a price change starts, at least 30 days out (Shanthi: "Price changes announced 30
 * days ahead"), with no latest day (her Q2). The fixture day is Tue 2026-05-19, so the first
 * day new terms may start is Thu 2026-06-18 (D). `startWindow` and `assertNotice` are read off
 * the module object, so a planner without them fails each test that needs them, alone.
 */
describe('the start day (her #114)', () => {
  /** The selling row, closed where a change scheduled for `day` starts. */
  const lUntil = (day: string): CatalogRow => ({ ...L, effective_to: day });
  /** $480.00 for 8, scheduled from `day`. */
  const sFrom = (day: string): CatalogRow => ({ ...S, effective_from: day });
  /** `assertNotice`'s own throw, not a TypeError (a planner without the export). */
  const NOTICE_BREACH = { name: 'Error', message: /^assertNotice: / };

  test('K1: startWindow is today + 30; the scheduled terms may move to the earlier of their own day and it; nothing else', () => {
    assert.deepEqual(catalogEdit.startWindow(TODAY), { earliest: D });
    assert.deepEqual(catalogEdit.startWindow(TODAY, sFrom('2026-06-25')), { earliest: D, upcoming_earliest: D });
    assert.deepEqual(catalogEdit.startWindow(TODAY, sFrom('2026-06-01')), {
      earliest: D,
      upcoming_earliest: '2026-06-01',
    });
    assert.deepEqual(catalogEdit.startWindow(TODAY, sFrom('2028-05-19')), { earliest: D, upcoming_earliest: D });
  });

  test('K2: a change waiting for Mon 1 Jun: its own day is T3; a later day moves it (T5); before its day is refused at its day; new terms on any day before D, the waiting day included, are refused at D by the planner itself, not only by the net', () => {
    const l = lUntil('2026-06-01');
    const s = sFrom('2026-06-01');
    const own = plan(l, { starts_on: '2026-06-01' }, s);
    assert.equal(own.termsCase, 'T3');
    assert.deepEqual(own.writes, []);

    const later = plan(l, { starts_on: '2026-06-10' }, s);
    assert.equal(later.termsCase, 'T5');
    assert.deepEqual(later.writes, [
      { op: 'delete-scheduled' },
      { op: 'schedule', price_cents: 48_000, credits: 8, from: '2026-06-10' },
      { op: 'end-selling', at: '2026-06-10' },
    ]);
    replay(l, s, later.writes);

    assert.deepEqual(outcome(l, { starts_on: '2026-05-30' }, s), { refused: { earliest: '2026-06-01' } });
    // New terms take today + 30, never the waiting change's floor (5d item 4, mutant k2b). The
    // planner's own `{refused}` is asserted: were the planner to let them through, the net
    // (`assertNotice`) would still throw, and `decided` turns that throw into the red here.
    assert.deepEqual(decided(l, { price_cents: 49_000, starts_on: '2026-06-10' }, s), {
      refused: { earliest: D },
    });
    assert.deepEqual(decided(l, { price_cents: 49_000, starts_on: '2026-06-01' }, s), {
      refused: { earliest: D },
    });
  });

  test('K2c: the count axis (5d item 2): the waiting change`s own terms are its price AND its credits, so a count-only change of $480.00 for 8 waiting for Mon 1 Jun is new terms: with no day it starts on D (T5); on the waiting day it is refused at D; the net refuses its schedule write on that day', () => {
    // Today Tue 19 May, 13 days before the waiting day. Credits 8 → 6 alone is $60.00 → $80.00 a
    // class: new terms, which need 30 days (D, Thu 18 Jun), not the waiting change's floor (its own
    // day). Taken "by price alone" (X2 in the planner, X23 in the planner and the net), it would
    // sell on Mon 1 Jun, 13 days after the change was made.
    const l = lUntil('2026-06-01');
    const s = sFrom('2026-06-01');
    const omitted = decided(l, { credits: 6 }, s);
    assert.deepEqual(omitted, {
      termsCase: 'T5',
      atOnce: {},
      writes: [
        { op: 'delete-scheduled' },
        { op: 'schedule', price_cents: 48_000, credits: 6, from: D },
        { op: 'end-selling', at: D },
      ],
    });
    replay(l, s, (omitted as CatalogEditPlan).writes);

    assert.deepEqual(decided(l, { credits: 6, starts_on: '2026-06-01' }, s), {
      refused: { earliest: D },
    });

    assert.throws(
      () =>
        catalogEdit.assertNotice({
          selling: l,
          scheduled: s,
          today: TODAY,
          writes: [
            { op: 'delete-scheduled' },
            { op: 'schedule', price_cents: 48_000, credits: 6, from: '2026-06-01' },
            { op: 'end-selling', at: '2026-06-01' },
          ],
        }),
      NOTICE_BREACH,
    );
  });

  test('K3: new terms start on the day sent; omitted, on today + 30, even over a change waiting for a later day', () => {
    const picked = plan(L, { price_cents: 48_000, starts_on: '2026-07-01' });
    assert.equal(picked.termsCase, 'T4');
    assert.deepEqual(picked.writes, [
      { op: 'end-selling', at: '2026-07-01' },
      { op: 'schedule', price_cents: 48_000, credits: 8, from: '2026-07-01' },
    ]);
    replay(L, undefined, picked.writes);

    const omitted = plan(L, { price_cents: 48_000 });
    assert.deepEqual(omitted.writes, [
      { op: 'end-selling', at: D },
      { op: 'schedule', price_cents: 48_000, credits: 8, from: D },
    ]);

    const l = lUntil('2026-06-25');
    const s = sFrom('2026-06-25');
    const over = plan(l, { price_cents: 47_000 }, s);
    assert.equal(over.termsCase, 'T5');
    assert.deepEqual(over.writes, [
      { op: 'delete-scheduled' },
      { op: 'schedule', price_cents: 47_000, credits: 8, from: D },
      { op: 'end-selling', at: D },
    ]);
    replay(l, s, over.writes);
  });

  test('K4: day 29 is refused at D with no writes; day 181, day 300, two years and 9999-12-31 are each taken, exactly; a single day the same', () => {
    const SINGLE: CatalogRow = { ...L, id: 'L-1', price_cents: 6_000, credits: 1, label: 'Single Day School Day' };
    for (const [row, terms] of [
      [L, { price_cents: 48_000, credits: 8 }],
      [SINGLE, { price_cents: 5_600, credits: 1 }],
    ] as const) {
      assert.deepEqual(outcome(row, { price_cents: terms.price_cents, starts_on: '2026-06-17' }), {
        refused: { earliest: D },
      });
      for (const day of ['2026-11-16', '2027-03-15', '2028-05-19', '9999-12-31']) {
        const p = plan(row, { price_cents: terms.price_cents, starts_on: day });
        assert.equal(p.termsCase, 'T4', day);
        assert.deepEqual(
          p.writes,
          [
            { op: 'end-selling', at: day },
            { op: 'schedule', ...terms, from: day },
          ],
          day,
        );
        replay(row, undefined, p.writes);
      }
    }
  });

  test('K5: assertNotice reads TERMS_NOTICE_DAYS itself: new terms before today + 30 throw; the scheduled terms before the earlier of their day and today + 30 throw; with a change waiting, other terms on its floor throw', () => {
    const newFrom = (day: string): CatalogWrite[] => [
      { op: 'end-selling', at: day },
      { op: 'schedule', price_cents: 48_000, credits: 8, from: day },
    ];
    assert.throws(() => catalogEdit.assertNotice({ selling: L, today: TODAY, writes: newFrom('2026-06-17') }), NOTICE_BREACH);
    assert.doesNotThrow(() => catalogEdit.assertNotice({ selling: L, today: TODAY, writes: newFrom(D) }));
    assert.doesNotThrow(() => catalogEdit.assertNotice({ selling: L, today: TODAY, writes: newFrom('2028-05-19') }));

    const l = lUntil('2026-06-01');
    const s = sFrom('2026-06-01');
    const moveTo = (day: string): CatalogWrite[] => [
      { op: 'delete-scheduled' },
      { op: 'schedule', price_cents: 48_000, credits: 8, from: day },
      { op: 'end-selling', at: day },
    ];
    assert.throws(
      () => catalogEdit.assertNotice({ selling: l, scheduled: s, today: TODAY, writes: moveTo('2026-05-31') }),
      NOTICE_BREACH,
    );
    assert.doesNotThrow(() => catalogEdit.assertNotice({ selling: l, scheduled: s, today: TODAY, writes: moveTo('2026-06-01') }));

    // 5d item 4 (mutant x2-assert-own-any): a waiting change present does not make every
    // schedule write its own. $490.00 for 8 on the waiting day Mon 1 Jun is other terms, so its
    // floor is today + 30 (D), not that day: it throws.
    assert.throws(
      () =>
        catalogEdit.assertNotice({
          selling: l,
          scheduled: s,
          today: TODAY,
          writes: [
            { op: 'delete-scheduled' },
            { op: 'schedule', price_cents: 49_000, credits: 8, from: '2026-06-01' },
            { op: 'end-selling', at: '2026-06-01' },
          ],
        }),
      NOTICE_BREACH,
    );
  });

  test('K6: the waiting terms moved earlier, to D: exactly DELETE, INSERT from D, and the selling row closed at D', () => {
    const l = lUntil('2026-06-25');
    const s = sFrom('2026-06-25');
    const p = plan(l, { starts_on: D }, s);
    assert.equal(p.termsCase, 'T5');
    assert.deepEqual(p.writes, [
      { op: 'delete-scheduled' },
      { op: 'schedule', price_cents: 48_000, credits: 8, from: D },
      { op: 'end-selling', at: D },
    ]);
    assert.deepEqual(
      replay(l, s, p.writes).map((r) => [r.id, r.price_cents, r.effective_from, r.effective_to]),
      [
        ['L', 45_600, '2026-01-01', D],
        ['new-1', 48_000, D, null],
      ],
    );
  });

  test('K7: the case comes before the bounds: the selling terms with any day cancel (T2), and a day alone with nothing waiting is ignored (T1)', () => {
    const l = lUntil('2026-06-25');
    const s = sFrom('2026-06-25');
    const cancel = plan(l, { price_cents: 45_600, starts_on: '2026-05-20' }, s);
    assert.equal(cancel.termsCase, 'T2');
    assert.deepEqual(cancel.writes, [{ op: 'delete-scheduled' }, { op: 'end-selling', at: null }]);

    const alone = plan(L, { starts_on: '2026-05-20' });
    assert.equal(alone.termsCase, 'T1');
    assert.deepEqual(alone.writes, []);
  });

  test('K8: a rename with a move: the at-once writes first, then the move; the successor ends where the moved terms start, and they carry the name', () => {
    const l = lUntil('2026-06-25');
    const s = sFrom('2026-06-25');
    const p = plan(l, { label: 'Fayetteville Twice Weekly', starts_on: '2026-06-20' }, s);
    assert.equal(p.termsCase, 'T5');
    assert.deepEqual(p.writes, [
      { op: 'end-selling', at: TODAY },
      { op: 'open-selling', fields: { label: 'Fayetteville Twice Weekly' }, from: TODAY, to: '2026-06-25' },
      { op: 'delete-scheduled' },
      { op: 'schedule', price_cents: 48_000, credits: 8, from: '2026-06-20' },
      { op: 'end-selling', at: '2026-06-20' },
    ]);
    assert.deepEqual(
      replay(l, s, p.writes).map((r) => [r.id, r.label, r.price_cents, r.effective_from, r.effective_to]),
      [
        ['L', 'Fayetteville 2x Weekly', 45_600, '2026-01-01', TODAY],
        ['new-1', 'Fayetteville Twice Weekly', 45_600, TODAY, '2026-06-20'],
        ['new-2', 'Fayetteville Twice Weekly', 48_000, '2026-06-20', null],
      ],
    );
  });
});
