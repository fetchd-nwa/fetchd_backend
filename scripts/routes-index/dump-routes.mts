// Prints the backend's route table, one `METHOD /path` per line, sorted by path then method.
// Run ONLY through boot-routes.sh (env -i, placeholder env, a cwd with no .env* file).
//
// buildApp() is constructed and readied, never listened: no socket, and nothing in buildApp or
// the plugins it registers opens a connection at ready() (pg.Pool and the Redis client are lazy,
// the realtime bus starts only in index.ts after listen, S3/Stripe/JWKS are lazy clients, and
// initObservability is never called here). The placeholder URLs point at 127.0.0.1:1 regardless.
//
// HEAD routes Fastify adds for every GET (exposeHeadRoutes) are dropped; an explicit HEAD
// with no GET beside it would be kept.
import fs from 'node:fs';

// The backend is imported dynamically, AFTER these two checks: a static import would run
// src/env.ts (which loads .env/.env.local from the cwd) before any line here.
if (process.env.ROUTES_INDEX_BOOT !== '1') {
  console.error('dump-routes: run through scripts/routes-index/boot-routes.sh only');
  process.exit(2);
}
const envFiles = fs.readdirSync('.').filter((name) => name.startsWith('.env'));
if (envFiles.length > 0) {
  console.error(`dump-routes: refusing to boot from a cwd holding ${envFiles.join(', ')}`);
  process.exit(3);
}

// src/server.ts beside this script (scripts/routes-index/ -> ../../src), never the caller's cwd
const serverUrl = new URL('../../src/server.ts', import.meta.url).href;
const { buildApp } = (await import(serverUrl)) as typeof import('../../src/server.js');
const app = buildApp();
await app.ready();
const tree = app.printRoutes({ commonPrefix: false, includeHooks: false });

// printRoutes draws a radix tree whose node labels are path fragments ("/me" then "dia" for
// /media); a route's path is the concatenation of its ancestors' labels.
const byPath = new Map<string, Set<string>>();
const stack: string[] = [];
for (const raw of tree.split('\n')) {
  const m = /^((?:│ {3}| {4})*)(?:├── |└── )(.*)$/u.exec(raw);
  if (m === null) continue;
  const depth = (m[1] ?? '').length / 4;
  const mm = /^(.*?)(?: \(([A-Z, ]+)\))?$/u.exec(m[2] ?? '');
  if (mm === null) continue;
  stack.length = depth;
  stack.push(mm[1] ?? '');
  if (mm[2] === undefined) continue;
  const path = stack.join('');
  const set = byPath.get(path) ?? new Set<string>();
  for (const method of mm[2].split(', ')) set.add(method);
  byPath.set(path, set);
}
const out: string[] = [];
for (const [path, methods] of byPath) {
  for (const method of methods) {
    if (method === 'HEAD' && methods.has('GET')) continue;
    out.push(`${method} ${path}`);
  }
}
out.sort((a, b) => {
  const [ma, pa] = [a.slice(0, a.indexOf(' ')), a.slice(a.indexOf(' ') + 1)];
  const [mb, pb] = [b.slice(0, b.indexOf(' ')), b.slice(b.indexOf(' ') + 1)];
  return pa < pb ? -1 : pa > pb ? 1 : ma < mb ? -1 : ma > mb ? 1 : 0;
});
process.stdout.write(out.join('\n') + '\n');
if (process.env.ROUTES_INDEX_RAW === '1') process.stderr.write(tree);
// No app.close(): nothing was opened, and exiting skips the realtime hub's shutdown hooks.
process.exit(0);
