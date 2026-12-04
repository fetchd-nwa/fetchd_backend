import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * `lib/requestNotices.ts` is pure (designs/approval-system-103.md R4.3): it words every answer with
 * no database and no settings, so a script can print its sentences. A real process with no
 * environment, because the suite's own has one (#103 S1, code r1 N1).
 */
test('the notices load, and word an answer, with no environment', () => {
  const run = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '-e',
      `const n = await import('./src/lib/requestNotices.js');
       process.stdout.write(n.requestDeclinedNotice({
         requestId: 'r', category: 'boarding', dogNames: ['Waffles', 'Lola'], reason: null }).body);`,
    ],
    {
      cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
      env: { PATH: process.env.PATH ?? '' },
      encoding: 'utf-8',
    },
  );
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, "Waffles and Lola's boarding stay");
});
