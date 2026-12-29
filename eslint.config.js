import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';

/**
 * What src/ may import only in the files named below. ESLint keeps one set of options per rule and
 * file, the last that matches, so each block lists every pattern that holds for its files.
 */
const DRIZZLE_DRIVER = {
  group: ['drizzle-orm/node-postgres', 'drizzle-orm/node-postgres/*'],
  message:
    'drizzle-orm/node-postgres is imported only by src/db/client.ts and src/db/tx.ts: query through db, open transactions through withActor / withTransaction (O-POOLFIX).',
};
const SHARP = {
  regex: '^sharp(/|$)',
  message:
    'sharp is imported only by src/lib/sharp.ts, which blocks every loader but the four photo kinds: import sharp from there (O-HEIC).',
};

export default tseslint.config(
  { ignores: ['dist/**', 'node_modules/**', 'src/db/schema/**'] },
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  {
    // 9.2.0 (P45; design §3 rule 2, M5): one publish choke point. Only `src/realtime/bus.ts`
    // calls `.publish(`, through `channelsForThread(row)`, so the channels an event reaches come
    // from the committed thread row and never from a call site. Anything else publishes through
    // `app.realtime.bus.publishForThread(...)`.
    ignores: ['src/realtime/bus.ts'],
    rules: {
      'no-restricted-properties': [
        'error',
        {
          property: 'publish',
          message:
            'Only src/realtime/bus.ts publishes (the one choke point, channelsForThread): use app.realtime.bus.publishForThread(row, event).',
        },
      ],
    },
  },
  {
    // O-POOLFIX (fix 2; r2 Opus L2 = Fable N1): the app opens no transaction on the pool-bound `db`. drizzle's
    // `db.transaction` sends BEGIN before its try/finally { release() }, so a BEGIN that meets a lost connection
    // keeps its pool slot for good, and ten wedge every route (r1 H1). Transactions open through `withActor` /
    // `withTransaction` (`src/db/tx.ts`). Tests keep their own `db.transaction`.
    files: ['src/**/*.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "CallExpression[callee.object.name='db'][callee.property.name='transaction']",
          message:
            'No db.transaction in src/: open transactions through withActor / withTransaction (src/db/tx.ts), which release the client on every path, BEGIN included (O-POOLFIX).',
        },
        // The import rule below sees no `import()`.
        { selector: "ImportExpression[source.value='sharp']", message: SHARP.message },
      ],
    },
  },
  {
    // O-POOLFIX-B (r3 Opus N1 = Fable NB1): the rule above sees only the literal `db.transaction(`. `db`'s type has
    // no `transaction` (`src/db/client.ts`), so `tsc` refuses the other spellings; what is left is a second
    // pool-bound drizzle, `drizzle(pool, …).transaction(…)`. The driver is imported only where the app binds it:
    // the pool (`client.ts`) and one checked-out client (`tx.ts`).
    files: ['src/**/*.ts'],
    rules: { 'no-restricted-imports': ['error', { patterns: [DRIZZLE_DRIVER, SHARP] }] },
  },
  {
    files: ['src/db/client.ts', 'src/db/tx.ts'],
    rules: { 'no-restricted-imports': ['error', { patterns: [SHARP] }] },
  },
  {
    // O-HEIC (Revision 2b point 9): one module gives the process its sharp.
    files: ['src/lib/sharp.ts'],
    rules: { 'no-restricted-imports': ['error', { patterns: [DRIZZLE_DRIVER] }] },
  },
  prettier,
);
