import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import pg from 'pg';
import type { EnrollmentWithdrawResultWire } from '../../src/contracts/wire.js';
import { FIXTURE_MANAGER_PRINCIPAL, SKIP_WHEN_NO_DB, registerFixtureHooks } from './_harness.js';
import { waitForBlockedBackends } from './_poolFixture.js';
import * as rs from './_requestServices.js';
import {
  TUE_2_JUN,
  TUE_2_JUN_EVENING,
  classRowState,
  seedClassRun,
  staffCancel,
  staffServiceApp,
  withdrawDogA,
  type ClassRun,
} from './_staffServiceBook.js';

/**
 * Item 85 part 2 (designs/o-staff-book-2.md §2.5 "Locks", §4 C6, C7): the staff cancel of one
 * class meeting takes claim → its cohort (`FOR NO KEY UPDATE`) → its row (`FOR NO KEY UPDATE`),
 * the withdraw's prefix less its charges and invoice, on real connections. A meeting cancel and
 * her withdraw of the same run serialise on the cohort, in either order, with no 40P01; and the
 * row lock never waits on the `KEY SHARE` an insert naming the row (a charge's or an invoice's
 * foreign key) takes.
 */

registerFixtureHooks();

type Res = { statusCode: number; body: string };

/** A third connection holding one row of `table` in `mode` until `release`. */
async function holdRow(table: 'cohorts' | 'bookings', id: string, mode: string): Promise<{ release: () => Promise<void> }> {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  await client.query('BEGIN');
  await client.query(`SELECT id FROM ${table} WHERE id = $1 ${mode}`, [id]);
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

/** Both queue on the run's cohort, in this order; then it is let go. */
async function inOrder(run: ClassRun, first: () => Promise<Res>, second: () => Promise<Res>): Promise<Res[]> {
  const held = await holdRow('cohorts', run.cohortId, 'FOR NO KEY UPDATE');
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

const noDeadlock = (answers: Res[]) => {
  for (const a of answers) {
    assert.notEqual(a.statusCode, 500, a.body);
    assert.doesNotMatch(a.body, /40P01|deadlock/i);
  }
};

describe('C6: her withdraw and a meeting cancel of Dog A at once, on real connections', () => {
  test('the withdraw first: the cancel then finds the row cancelled (409)', SKIP_WHEN_NO_DB, async () => {
    const run = await seedClassRun();
    run.setNow(TUE_2_JUN_EVENING);
    const week3 = run.rows[2]!.id;
    const portal = staffServiceApp(FIXTURE_MANAGER_PRINCIPAL, () => TUE_2_JUN).app;
    const [withdrawn, cancel] = await inOrder(
      run,
      () => withdrawDogA(run),
      () => staffCancel(portal, week3),
    );
    noDeadlock([withdrawn as Res, cancel as Res]);
    assert.equal(withdrawn?.statusCode, 200, withdrawn?.body);
    assert.equal(cancel?.statusCode, 409, cancel?.body);
    assert.equal(rs.errorMessage(cancel as Res), `booking ${week3} is already cancelled`);
    for (const row of run.rows) assert.equal((await classRowState(row.id)).cancelledBy, 'owner');
  });

  test('the cancel first: the withdraw then cancels the rest, with the money arm a plain withdraw takes', SKIP_WHEN_NO_DB, async () => {
    const twin = await seedClassRun();
    twin.setNow(TUE_2_JUN_EVENING);
    const plain = await withdrawDogA(twin);
    assert.equal(plain.statusCode, 200, plain.body);

    const run = await seedClassRun();
    run.setNow(TUE_2_JUN_EVENING);
    const week3 = run.rows[2]!.id;
    const portal = staffServiceApp(FIXTURE_MANAGER_PRINCIPAL, () => TUE_2_JUN).app;
    const [cancel, withdrawn] = await inOrder(
      run,
      () => staffCancel(portal, week3),
      () => withdrawDogA(run),
    );
    noDeadlock([withdrawn as Res, cancel as Res]);
    assert.equal(cancel?.statusCode, 200, cancel?.body);
    assert.equal(withdrawn?.statusCode, 200, withdrawn?.body);
    assert.deepEqual(
      JSON.parse((withdrawn as Res).body) as EnrollmentWithdrawResultWire,
      JSON.parse(plain.body) as EnrollmentWithdrawResultWire,
    );
    assert.equal((await classRowState(week3)).cancelledBy, 'staff');
    for (const row of run.rows.filter((r) => r.id !== week3)) {
      assert.deepEqual(await classRowState(row.id), { status: 'cancelled', cancelledBy: 'owner' });
    }
  });
});

test('C7: a KEY SHARE on the anchor row (an insert naming it) does not hold the cancel: its 409 within 2 s', SKIP_WHEN_NO_DB, async () => {
  const run = await seedClassRun({ payLater: true });
  const anchor = run.rows[0]!.id;
  const portal = staffServiceApp(FIXTURE_MANAGER_PRINCIPAL, () => TUE_2_JUN).app;
  const held = await holdRow('bookings', anchor, 'FOR KEY SHARE');
  let answer: Promise<Res> | undefined;
  try {
    answer = staffCancel(portal, anchor);
    const within = await Promise.race([
      answer,
      new Promise<'waited'>((resolve) => setTimeout(() => resolve('waited'), 2000)),
    ]);
    assert.notEqual(within, 'waited', 'the cancel waited on the KEY SHARE');
    const res = within as Res;
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(
      rs.errorMessage(res),
      `booking ${anchor} is the dog's first meeting of this class, which the class's payment is filed under, so it cannot be cancelled on its own`,
    );
  } finally {
    await held.release();
    if (answer !== undefined) await answer.catch(() => undefined);
  }
  assert.equal((await classRowState(anchor)).status, 'upcoming');
});
