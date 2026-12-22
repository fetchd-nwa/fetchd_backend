import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addCalendarDays, bucketToChicagoDate } from '../src/lib/chicagoDate.js';
import {
  alternativePack,
  assignCredits,
  expiryPaysDate,
  lastDayPaid,
  shortReason,
  type PickerLot,
} from '../src/lib/creditPicker.js';

/** The picker's arithmetic, with no database. `credit-picker.test.ts` runs it on real lots. */

const lot = (
  id: string,
  remaining: number,
  paysDates: string[],
  expiresAt = `${id}-exp`,
): PickerLot => ({
  id,
  remaining,
  paysDates,
  expiresAt,
});

const NOTHING_BEYOND = new Set<string>();

test('each date takes the soonest lot that pays it', () => {
  const result = assignCredits({
    dates: ['d1', 'd2'],
    dogIds: ['dog'],
    lots: [lot('soon', 1, ['d1', 'd2']), lot('late', 1, ['d1', 'd2'])],
    beyondReach: NOTHING_BEYOND,
  });
  assert.deepEqual(
    result.paid.map((slot) => [slot.date, slot.lotId]),
    [
      ['d1', 'soon'],
      ['d2', 'late'],
    ],
  );
  assert.deepEqual(result.short, []);
});

test('a lot that does not pay a date is passed over for that date', () => {
  const result = assignCredits({
    dates: ['d1', 'd2'],
    dogIds: ['dog'],
    lots: [lot('soon', 2, ['d1']), lot('late', 1, ['d1', 'd2'])],
    beyondReach: NOTHING_BEYOND,
  });
  assert.deepEqual(
    result.paid.map((slot) => [slot.date, slot.lotId]),
    [
      ['d1', 'soon'],
      ['d2', 'late'],
    ],
  );
  assert.equal(result.leftover.get('soon'), 1);
});

test('two dogs on one date are two slots', () => {
  const result = assignCredits({
    dates: ['d1'],
    dogIds: ['a', 'b'],
    lots: [lot('only', 1, ['d1'])],
    beyondReach: NOTHING_BEYOND,
  });
  assert.equal(result.paid.length, 1);
  assert.deepEqual(result.short, [{ date: 'd1', dogId: 'b' }]);
});

test('a date beyond reach is served first, so the last credit never strands it', () => {
  const result = assignCredits({
    dates: ['d1', 'far'],
    dogIds: ['dog'],
    lots: [lot('only', 1, ['d1', 'far'])],
    beyondReach: new Set(['far']),
  });
  assert.deepEqual(
    result.paid.map((slot) => slot.date),
    ['far'],
  );
  assert.deepEqual(result.short, [{ date: 'd1', dogId: 'dog' }]);
  assert.deepEqual(result.unreachable, []);
});

test('an unpaid date beyond reach is unreachable, and never short', () => {
  const result = assignCredits({
    dates: ['d1', 'far'],
    dogIds: ['dog'],
    lots: [],
    beyondReach: new Set(['far']),
  });
  assert.deepEqual(result.short, [{ date: 'd1', dogId: 'dog' }]);
  assert.deepEqual(result.unreachable, [{ date: 'far', dogId: 'dog' }]);
});

test('short dates come back ascending, whichever pass left them', () => {
  const result = assignCredits({
    dates: ['d1', 'd2', 'd3'],
    dogIds: ['dog'],
    lots: [lot('only', 1, ['d2'])],
    beyondReach: NOTHING_BEYOND,
  });
  assert.deepEqual(
    result.short.map((slot) => slot.date),
    ['d1', 'd3'],
  );
});

test('a short date reads no_credit when she has nothing left', () => {
  const lots = [lot('only', 1, ['d1'])];
  const result = assignCredits({
    dates: ['d1', 'd2'],
    dogIds: ['dog'],
    lots,
    beyondReach: NOTHING_BEYOND,
  });
  assert.deepEqual(shortReason(result, lots), { reason: 'no_credit' });
});

test('a short date reads credits_expire_first with the latest expiry of what is left', () => {
  const lots = [lot('soon', 1, ['d1'], 'mon'), lot('late', 1, ['d1'], 'tue')];
  const result = assignCredits({
    dates: ['d2'],
    dogIds: ['dog'],
    lots,
    beyondReach: NOTHING_BEYOND,
  });
  assert.deepEqual(shortReason(result, lots), { reason: 'credits_expire_first', expiresAt: 'tue' });
});

const PACKS = [
  { key: 'ten', credits: 10, single_day: false },
  { key: 'five', credits: 5, single_day: false },
];

test('the alternative is the smallest pack covering the whole shortfall', () => {
  const pick = (shortfall: number) =>
    alternativePack({ packs: PACKS, shortfall, namedFromTheFirstDay: false });
  assert.equal(pick(4), undefined, 'below every pack: nothing is named');
  assert.equal(pick(5), 'five');
  assert.equal(pick(6), 'ten');
  assert.equal(pick(10), 'ten');
  assert.equal(pick(11), undefined, 'none covers it: omitted');
});

test('daycare and alumni name their pack from the first day short', () => {
  assert.equal(alternativePack({ packs: PACKS, shortfall: 1, namedFromTheFirstDay: true }), 'five');
});

test('no pack, no alternative', () => {
  assert.equal(alternativePack({ packs: [], shortfall: 1, namedFromTheFirstDay: true }), undefined);
});

/**
 * The last Chicago day a lot pays (O-EXPIRY-MIDNIGHT-LOT, DECISIONS 1511; BP1): the Chicago
 * date of `expires_at`, unless it is that very midnight, when the lot pays through the day
 * before. Amber typed 12:00 AM Wed 25 Nov 2026 on 8 credits; they pay through Tue 24 Nov.
 */
test('lastDayPaid names the last Chicago day a lot pays: a lot stamped 12:00 AM pays through the day before (BP1)', () => {
  const rows: [string, string, string][] = [
    ['2026-11-25T06:00:00.000Z', '2026-11-24', "Amber's 8: 12:00 AM Wed 25 Nov CST"],
    ['2026-11-25T06:00:00.001Z', '2026-11-25', 'one millisecond later pays Wed 25'],
    ['2026-11-25T05:59:00.000Z', '2026-11-24', '11:59 PM Tue 24 Nov'],
    ['2026-11-24T21:00:00.000Z', '2026-11-24', '3:00 PM Tue 24 Nov'],
    ['2026-11-25T00:00:00.000Z', '2026-11-24', 'UTC midnight is 6:00 PM CST Tue 24 Nov'],
    ['2026-03-09T05:00:00.000Z', '2026-03-08', '12:00 AM Mon 9 Mar CDT'],
    ['2026-03-08T06:00:00.000Z', '2026-03-07', '12:00 AM Sun 8 Mar CST, the spring-forward day'],
    ['2026-11-02T06:00:00.000Z', '2026-11-01', '12:00 AM Mon 2 Nov CST'],
    ['2026-11-01T05:00:00.000Z', '2026-10-31', '12:00 AM Sun 1 Nov CDT, the fall-back day'],
    ['2026-11-01T06:30:00.000Z', '2026-11-01', '1:30 AM CDT Sun 1 Nov, the first one'],
    ['2026-11-01T07:30:00.000Z', '2026-11-01', '1:30 AM CST Sun 1 Nov, the second one'],
  ];
  assert.deepEqual(
    rows.map(([iso, , what]) => [what, lastDayPaid(new Date(iso))]),
    rows.map(([, day, what]) => [what, day]),
  );
});

/** Each Chicago midnight that starts a date in [from, to], found by the formatter alone. */
function chicagoMidnights(from: string, to: string): Date[] {
  const out: Date[] = [];
  for (let day = from; day <= to; day = addCalendarDays(day, 1)) {
    const [y, m, d] = day.split('-').map(Number) as [number, number, number];
    // Chicago's midnight is 05:00Z under CDT and 06:00Z under CST: the one at which the date
    // begins.
    const found = [5, 6]
      .map((h) => new Date(Date.UTC(y, m - 1, d, h)))
      .filter(
        (t) => bucketToChicagoDate(t) === day && bucketToChicagoDate(t.getTime() - 1) !== day,
      );
    assert.equal(found.length, 1, `one Chicago midnight starts ${day}`);
    out.push(found[0] as Date);
  }
  return out;
}

test('lastDayPaid is the last date expiryPaysDate pays, across both 2026 clock changes (BP2)', () => {
  const STEP_MS = 7 * 60 * 1000;
  const instants: Date[] = [];
  for (const [from, to] of [
    ['2026-02-22', '2026-03-15'],
    ['2026-10-18', '2026-11-08'],
  ] as const) {
    const [first] = chicagoMidnights(from, from);
    const [last] = chicagoMidnights(addCalendarDays(to, 1), addCalendarDays(to, 1));
    for (let t = (first as Date).getTime(); t < (last as Date).getTime(); t += STEP_MS) {
      instants.push(new Date(t));
    }
    for (const midnight of chicagoMidnights(from, to)) {
      for (const offset of [-1, 0, 1]) instants.push(new Date(midnight.getTime() + offset));
    }
  }
  assert.ok(instants.length > 9000, `the grid holds ${instants.length} instants`);
  const wrong: string[] = [];
  for (const e of instants) {
    const day = lastDayPaid(e);
    if (!expiryPaysDate(e, day)) wrong.push(`${e.toISOString()} does not pay ${day}`);
    const next = addCalendarDays(day, 1);
    if (expiryPaysDate(e, next)) wrong.push(`${e.toISOString()} pays ${next}, after ${day}`);
  }
  assert.deepEqual(wrong, []);
});
