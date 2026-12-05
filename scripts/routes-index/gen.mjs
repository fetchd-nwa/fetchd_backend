#!/usr/bin/env node
// gen.mjs [backend-dir] [flags] — a compact, generated index of every Fetch'd API route.
//
// Static only: it parses the backend's TypeScript with the compiler API (ts.createSourceFile, no
// type checker, no program) and writes markdown to stdout. It never imports backend code, never
// reads .env, and opens no socket. Run it through `npm run routes:index` (writes
// .claude/backend/ENDPOINTS.md) and `npm run check:routes-index` (a gate step): both hand it the
// route table of a booted app (boot-routes.sh) with --routes. Generate and check with the same
// flags: the header's completeness line differs between a run with --routes and one without.
//
// Flags: [backend-dir] the checkout to read (default: the repo this script lives in, two levels
// up) · --ts <dir> a typescript package (default <backend-dir>/node_modules/typescript) ·
// --routes <file> a boot-routes.sh dump, adding the completeness result (every booted route found
// statically exactly once, nothing extra, nothing unresolved) · --sha <sha> the header's backend
// sha (default `git rev-parse HEAD`) · --now <iso> pins generated-at · --check <file> compare
// instead of print: the file must be exactly what this run writes, line for line in order, except
// the VALUES of the header's first `- backend:` and first `- generated-at:` line; exit 1 on any
// other difference · --debug one JSON line per route on stderr.
// Either mode exits 1 when the header reports a problem (a completeness mismatch, a registration
// gen.mjs could not resolve, a route registered twice, a stale purpose key): generate still prints
// the index, so `npm run routes:index` (which moves it into place only on exit 0) keeps the old one.
// Moved from the prototype at product/rebuild/build/portal-branch/tools/endpoint-index/ (umbrella).
//
// Pipeline: src/server.ts buildApp() -> the registrars it calls -> every app.<verb>() inside them
// (following app.register(async scope => …), same-module helpers handed the app, for-of loops over
// literal arrays, and local route-template functions instantiated per call site) -> per route:
// guard (preHandler + require* calls in the handler and every same-module function it reaches),
// inputs (zod schemas parsed from request.body/query and the wire type each is pinned to with
// `Equal<z.input<typeof S>, W>`), output (declared return type, else withMutation<T>, else the
// declared return types of what it returns), flags.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------------------------
// args
const USAGE = `usage: gen.mjs [backend-dir] [--ts <typescript-pkg-dir>] [--routes <route-dump>]
              [--sha <sha>] [--now <iso>] [--check <ENDPOINTS.md>] [--debug]`;
const argv = process.argv.slice(2);
const opt = { ts: null, routes: null, sha: null, now: null, check: null, debug: false };
let backendArg = null;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  const val = () => {
    if (i + 1 >= argv.length) fail(`${a} needs a value`);
    return argv[++i];
  };
  if (a === '--ts') opt.ts = val();
  else if (a === '--routes') opt.routes = val();
  else if (a === '--sha') opt.sha = val();
  else if (a === '--now') opt.now = val();
  else if (a === '--check') opt.check = val();
  else if (a === '--debug') opt.debug = true;
  else if (a === '-h' || a === '--help') {
    process.stdout.write(USAGE + '\n');
    process.exit(0);
  } else if (a.startsWith('--')) fail(`unknown flag ${a}`);
  else if (backendArg === null) backendArg = a;
  else fail(`unexpected argument ${a}`);
}
function fail(msg) {
  process.stderr.write(`gen.mjs: ${msg}\n`);
  process.exit(2);
}

// the repo this script lives in (scripts/routes-index/ -> ../..), never the caller's cwd
const BACKEND =
  backendArg === null
    ? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
    : path.resolve(backendArg);
const SRC = path.join(BACKEND, 'src');
const SERVER = path.join(SRC, 'server.ts');
const WIRE = path.join(SRC, 'contracts', 'wire.ts');
if (!fs.existsSync(SERVER)) fail(`no src/server.ts under ${BACKEND}`);
if (!fs.existsSync(WIRE)) fail(`no src/contracts/wire.ts under ${BACKEND}`);
const tsDir = path.resolve(opt.ts ?? path.join(BACKEND, 'node_modules', 'typescript'));
if (!fs.existsSync(path.join(tsDir, 'package.json'))) {
  fail(`no typescript at ${tsDir} (pass --ts <dir of a typescript package>)`);
}
const ts = createRequire(path.join(tsDir, 'package.json'))(tsDir);

// ---------------------------------------------------------------------------------------------
// helpers
const squash = (s) => s.replace(/\s+/g, ' ').trim();
function unwrap(e) {
  while (
    e &&
    (ts.isParenthesizedExpression(e) ||
      ts.isAsExpression(e) ||
      (ts.isSatisfiesExpression && ts.isSatisfiesExpression(e)) ||
      (ts.isTypeAssertionExpression && ts.isTypeAssertionExpression(e)) ||
      ts.isNonNullExpression(e) ||
      ts.isAwaitExpression(e))
  ) {
    e = e.expression;
  }
  return e;
}
function walk(node, fn) {
  const v = (n) => {
    if (fn(n) === false) return;
    ts.forEachChild(n, v);
  };
  if (node) v(node);
}
const isFnLike = (n) =>
  n && (ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n));

// ---------------------------------------------------------------------------------------------
// modules
const modCache = new Map();
function loadMod(file) {
  if (modCache.has(file)) return modCache.get(file);
  const text = fs.readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const mod = {
    file,
    rel: path.relative(BACKEND, file).split(path.sep).join('/'),
    sf,
    imports: new Map(), // local name -> { spec, name, file }
    topFns: new Map(), // name -> function-like node
    topConsts: new Map(), // name -> initializer
    pins: new Map(), // zod schema const -> wire type name
  };
  modCache.set(file, mod);
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && st.importClause) {
      const spec = st.moduleSpecifier.text;
      const target = resolveSpec(file, spec);
      const nb = st.importClause.namedBindings;
      if (st.importClause.name) {
        mod.imports.set(st.importClause.name.text, { spec, name: 'default', file: target });
      }
      if (nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) {
          mod.imports.set(el.name.text, { spec, name: (el.propertyName ?? el.name).text, file: target });
        }
      } else if (nb && ts.isNamespaceImport(nb)) {
        mod.imports.set(nb.name.text, { spec, name: '*', file: target });
      }
    } else if (ts.isFunctionDeclaration(st) && st.name) {
      mod.topFns.set(st.name.text, st);
    } else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || !d.initializer) continue;
        mod.topConsts.set(d.name.text, d.initializer);
        const i = unwrap(d.initializer);
        if (ts.isArrowFunction(i) || ts.isFunctionExpression(i)) mod.topFns.set(d.name.text, i);
        const pinned = zodTypePin(d.type);
        if (pinned) mod.pins.set(d.name.text, pinned);
      }
    }
  }
  // `Equal<z.input<typeof S>, W>`: the backend's compile-time pin of a schema to its wire type
  walk(sf, (n) => {
    if (ts.isTypeReferenceNode(n) && n.typeArguments && n.typeArguments.length === 2) {
      const [a, b] = n.typeArguments;
      const s = typeofSchemaName(a);
      const refs = ts.isUnionTypeNode(b) ? b.types : [b];
      if (s && refs.every((t) => ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName))) {
        mod.pins.set(s, refs.map((t) => t.typeName.text).join(' | '));
      }
    }
  });
  return mod;
}
function resolveSpec(fromFile, spec) {
  if (!spec.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  for (const c of [base.replace(/\.js$/, '.ts'), base + '.ts', path.join(base, 'index.ts')]) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}
function typeofSchemaName(t) {
  if (!ts.isTypeReferenceNode(t) || !t.typeArguments || t.typeArguments.length !== 1) return null;
  const tn = t.typeName;
  if (!ts.isQualifiedName(tn) || !['input', 'infer', 'output'].includes(tn.right.text)) return null;
  const q = t.typeArguments[0];
  return ts.isTypeQueryNode(q) && ts.isIdentifier(q.exprName) ? q.exprName.text : null;
}
function zodTypePin(t) {
  if (!t || !ts.isTypeReferenceNode(t) || !t.typeArguments?.length) return null;
  const tn = t.typeName;
  const name = ts.isQualifiedName(tn) ? tn.right.text : ts.isIdentifier(tn) ? tn.text : '';
  if (!/^Zod(Type|Schema)$/.test(name)) return null;
  const w = t.typeArguments[0];
  return ts.isTypeReferenceNode(w) && ts.isIdentifier(w.typeName) ? w.typeName.text : null;
}
const lineOf = (mod, node) => mod.sf.getLineAndCharacterOfPosition(node.getStart(mod.sf)).line + 1;
// an imported function's declaration, one module away
function importedFn(mod, name) {
  const imp = mod.imports.get(name);
  if (!imp || !imp.file || imp.name === '*' || imp.name === 'default') return null;
  const m = loadMod(imp.file);
  const fn = m.topFns.get(imp.name);
  return fn ? { mod: m, fn } : null;
}

// ---------------------------------------------------------------------------------------------
// wire.ts: exported declarations -> line, version, digest
const wireText = fs.readFileSync(WIRE, 'utf8');
const wireSf = ts.createSourceFile(WIRE, wireText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const wireLines = new Map();
let wireVersion = '?';
for (const st of wireSf.statements) {
  if (!st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
  const at = (n) => wireSf.getLineAndCharacterOfPosition(n.getStart(wireSf)).line + 1;
  if (
    (ts.isInterfaceDeclaration(st) ||
      ts.isTypeAliasDeclaration(st) ||
      ts.isEnumDeclaration(st) ||
      ts.isFunctionDeclaration(st) ||
      ts.isClassDeclaration(st)) &&
    st.name
  ) {
    if (!wireLines.has(st.name.text)) wireLines.set(st.name.text, at(st));
  } else if (ts.isVariableStatement(st)) {
    for (const d of st.declarationList.declarations) {
      if (!ts.isIdentifier(d.name)) continue;
      if (!wireLines.has(d.name.text)) wireLines.set(d.name.text, at(d));
      if (d.name.text === 'WIRE_CONTRACT_VERSION' && d.initializer) {
        const v = unwrap(d.initializer);
        if (ts.isStringLiteralLike(v)) wireVersion = v.text;
      }
    }
  }
}
const wireSha = createHash('sha256').update(wireText).digest('hex');

// ---------------------------------------------------------------------------------------------
// money: a function moves money when it calls a StripeClient charge/capture/cancel/refund method,
// or calls a function that does (fixpoint over same-module and imported functions). A route is
// `$` when its handler reaches such a function. `stripe` when it reaches any other StripeClient
// method (customers, setup intents, payment methods, webhook construction) and no money method.
const MONEY_METHODS = new Set([
  'createAndConfirmPaymentIntent',
  'createUnconfirmedPaymentIntent',
  'confirmPaymentIntent',
  'capturePaymentIntent',
  'cancelPaymentIntent',
  'createRefund',
]);
const STRIPE_METHODS = new Set([
  ...MONEY_METHODS,
  'createCustomer',
  'createSetupIntent',
  'retrieveSetupIntent',
  'detachPaymentMethod',
  'retrievePaymentIntent',
  'retrieveRefund',
  'listRefundsForPaymentIntent',
  'retrievePaymentMethod',
  'constructWebhookEvent',
]);
const fnReach = new Map(); // fn node -> { money, stripe }
function reachOf(mod, fn, depth = 0) {
  if (fnReach.has(fn)) return fnReach.get(fn);
  const res = { money: false, stripe: false, via: null };
  fnReach.set(fn, res); // cycle guard: in-progress counts as nothing yet
  if (depth > 12) return res;
  walk(fn.body ?? fn, (n) => {
    if (ts.isCallExpression(n)) {
      const c = n.expression;
      if (ts.isPropertyAccessExpression(c)) {
        if (MONEY_METHODS.has(c.name.text) && !res.money) {
          res.money = true;
          res.via = `${mod.rel}:${lineOf(mod, n)} .${c.name.text}()`;
        }
        if (STRIPE_METHODS.has(c.name.text)) res.stripe = true;
      }
    }
    if (ts.isIdentifier(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) {
      const local = mod.topFns.get(n.text);
      const target = local && !mod.imports.has(n.text) ? { mod, fn: local } : importedFn(mod, n.text);
      if (target && target.fn !== fn) {
        const r = reachOf(target.mod, target.fn, depth + 1);
        if (r.money && !res.money) res.via = `${n.text} → ${r.via}`;
        res.money ||= r.money;
        res.stripe ||= r.stripe;
      }
    }
  });
  return res;
}

// ---------------------------------------------------------------------------------------------
// meanings: what an identifier in a registrar stands for
//   app (a Fastify instance) · auth (the authenticate preHandler) · guard (a role preHandler) ·
//   verifier (a signature verifier) · str (a literal bound at a template's call site) ·
//   fn (a function bound at a template's call site)
const AUTH_MOD = /(^|\/)auth\/plugin\.ts$/;
const NARROWS_MOD = /(^|\/)lib\/principalNarrows\.ts$/;
const CREDIT_ROLE_MOD = /(^|\/)auth\/requireCreditEditRole\.ts$/;
const REFUND_ROLE_MOD = /(^|\/)auth\/requireRefundRole\.ts$/;
const SIGNATURE_MOD = /(^|\/)auth\/webhookSignature\.ts$/;
// A route module's own role preHandler, keyed `<module>#<function>`: the rule it enforces, which
// cannot be read off its body (its role list is data). `perField`: the handler then judges the
// body field by field, so the handler's staff narrows are that rule's second half, not a second
// guard. Renamed or moved, it is "not understood" again on its row.
const LOCAL_GUARDS = new Map([
  [
    'src/routes/staffCreditPackages.ts#requireCatalogEditor',
    { k: 'guard', role: 'staff:owner|manager|credit-edit-list', perField: true },
  ],
]);

function importMeaning(imp) {
  if (!imp || !imp.file) return null;
  if (AUTH_MOD.test(imp.file)) {
    if (imp.name === 'authenticate') return { k: 'auth' };
    if (imp.name === 'requireStaff') return { k: 'guard', role: 'staff' };
  }
  if (CREDIT_ROLE_MOD.test(imp.file) && imp.name === 'requireCreditEditRole') {
    return { k: 'guard', role: 'staff:credit-edit-list' };
  }
  if (SIGNATURE_MOD.test(imp.file)) return { k: 'verifier' };
  return null;
}
function exprMeaning(mod, expr, scope) {
  expr = unwrap(expr);
  if (!expr) return null;
  if (ts.isIdentifier(expr)) return nameMeaning(mod, expr.text, scope);
  if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression)) {
    const imp = mod.imports.get(expr.expression.text);
    const name = imp?.name ?? expr.expression.text;
    if (name === 'resolveAuthHook') return { k: 'auth' };
    if (name === 'requireStaffRole') {
      const roles = expr.arguments.filter(ts.isStringLiteralLike).map((a) => a.text);
      return { k: 'guard', role: `staff:${roles.join('|')}` };
    }
  }
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
    return exprMeaning(mod, expr.right, scope) ?? exprMeaning(mod, expr.left, scope);
  }
  return null;
}
function nameMeaning(mod, name, scope) {
  for (let s = scope; s; s = s.parent) {
    if (s.bind.has(name)) return s.bind.get(name);
    if (s.decls.has(name)) return exprMeaning(mod, s.decls.get(name), s.parent);
  }
  if (mod.topConsts.has(name)) return exprMeaning(mod, mod.topConsts.get(name), null);
  if (mod.topFns.has(name)) return LOCAL_GUARDS.get(`${mod.rel}#${name}`) ?? null;
  return importMeaning(mod.imports.get(name));
}
function paramMeaning(mod, p, scope) {
  const t = p.type ? squash(p.type.getText()) : '';
  if (/^FastifyInstance\b/.test(t)) return { k: 'app' };
  if (/typeof resolveAuthHook|^preHandlerHookHandler$/.test(t)) return { k: 'auth' };
  if (p.initializer) return exprMeaning(mod, p.initializer, scope);
  return null;
}
function localDecls(body) {
  const decls = new Map();
  const fns = new Map();
  if (!body || !ts.isBlock(body)) return { decls, fns };
  for (const st of body.statements) {
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || !d.initializer) continue;
        decls.set(d.name.text, d.initializer);
        const i = unwrap(d.initializer);
        if (ts.isArrowFunction(i) || ts.isFunctionExpression(i)) fns.set(d.name.text, i);
      }
    } else if (ts.isFunctionDeclaration(st) && st.name) fns.set(st.name.text, st);
  }
  return { decls, fns };
}
function findLocalFn(name, scope) {
  for (let s = scope; s; s = s.parent) if (s.fns.has(name)) return s.fns.get(name);
  return null;
}
function bindArgs(mod, target, args, scope) {
  const b = new Map();
  target.parameters.forEach((p, i) => {
    const a = args[i];
    if (!ts.isIdentifier(p.name)) return;
    if (!a) {
      const m = paramMeaning(mod, p, null);
      if (m) b.set(p.name.text, m);
      return;
    }
    const ua = unwrap(a);
    if (ts.isStringLiteralLike(ua)) b.set(p.name.text, { k: 'str', value: ua.text });
    else if (ts.isArrowFunction(ua) || ts.isFunctionExpression(ua)) b.set(p.name.text, { k: 'fn', node: ua, scope });
    else if (ts.isIdentifier(ua) && scope && findLocalFn(ua.text, scope)) {
      b.set(p.name.text, { k: 'fn', node: findLocalFn(ua.text, scope), scope });
    } else {
      const m = exprMeaning(mod, a, scope) ?? paramMeaning(mod, p, null);
      if (m) b.set(p.name.text, m);
    }
  });
  return b;
}

// ---------------------------------------------------------------------------------------------
// route discovery
const METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];
const REQUEST_HOOKS = ['onRequest', 'preParsing', 'preValidation', 'preHandler'];
const PLUGIN_ROUTES = {
  '@fastify/cors': [{ method: 'OPTIONS', path: '*', note: 'CORS preflight (@fastify/cors)' }],
};
const routes = [];
const unresolved = [];

const server = loadMod(SERVER);
const buildApp = server.topFns.get('buildApp');
if (!buildApp) fail('no buildApp in src/server.ts');
walk(buildApp.body, (n) => {
  if (!ts.isCallExpression(n) || !ts.isIdentifier(n.expression)) return;
  const imp = server.imports.get(n.expression.text);
  if (!imp || !imp.file) return;
  if (!n.arguments.some((a) => ts.isIdentifier(a) && a.text === 'app')) return;
  const mod = loadMod(imp.file);
  const fn = mod.topFns.get(imp.name);
  if (!fn) {
    unresolved.push(`${mod.rel}: registrar ${imp.name} not found`);
    return;
  }
  // buildApp passes `app` (and nothing else) — the registrar's first parameter is the app; the
  // rest take their defaults (`opts = {}`, `verify = verifyWebhook`), read by paramMeaning
  scanFunction(mod, fn, new Map(), null, 0);
});

function scanFunction(mod, fn, bind, parentScope, depth, prefix = '', via = null) {
  if (depth > 6) {
    unresolved.push(`${mod.rel}:${lineOf(mod, fn)} nesting deeper than gen.mjs follows`);
    return;
  }
  const { decls, fns } = localDecls(fn.body);
  const scope = { bind: new Map(bind), decls, fns, parent: parentScope, prefix, via };
  fn.parameters.forEach((p, i) => {
    if (!ts.isIdentifier(p.name) || scope.bind.has(p.name.text)) return;
    const m = i === 0 && parentScope === null && depth === 0 ? { k: 'app' } : paramMeaning(mod, p, null);
    if (m) scope.bind.set(p.name.text, m);
  });
  const isApp = (e) => ts.isIdentifier(e) && nameMeaning(mod, e.text, scope)?.k === 'app';
  const visit = (n, loops) => {
    // local function declarations are scanned per call site (route templates), never in place
    if (ts.isFunctionDeclaration(n) && n.name && fns.get(n.name.text) === n) return;
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && fns.get(n.name.text) === unwrap(n.initializer)) return;
    if (ts.isForOfStatement(n)) {
      const init = n.initializer;
      let loopVar = null;
      if (ts.isVariableDeclarationList(init) && init.declarations.length === 1 && ts.isIdentifier(init.declarations[0].name)) {
        loopVar = init.declarations[0].name.text;
      }
      const next = loopVar ? new Map(loops).set(loopVar, n.expression) : loops;
      ts.forEachChild(n, (c) => visit(c, next));
      return;
    }
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && isApp(n.expression.expression)) {
      const meth = n.expression.name.text;
      if (METHODS.includes(meth) && n.arguments.length >= 2) {
        addRoute(mod, n, meth.toUpperCase(), scope, loops);
        return;
      }
      if (meth === 'addContentTypeParser' && n.arguments.length >= 2) {
        const o = unwrap(n.arguments[1]);
        const parseAs = ts.isObjectLiteralExpression(o)
          ? o.properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText() === 'parseAs')
          : null;
        if (parseAs && ts.isStringLiteralLike(parseAs.initializer) && parseAs.initializer.text === 'buffer') {
          scope.rawBody = ts.isStringLiteralLike(n.arguments[0]) ? n.arguments[0].text : '?';
        }
      }
      // a scope-wide request hook gates every route registered after it in this scope
      if (meth === 'addHook' && n.arguments.length >= 2 && ts.isStringLiteralLike(n.arguments[0]) && REQUEST_HOOKS.includes(n.arguments[0].text)) {
        scope.hooks = [...(scope.hooks ?? []), { text: `${n.arguments[0].text}:${squash(n.arguments[1].getText()).slice(0, 40)}`, m: exprMeaning(mod, n.arguments[1], scope), hook: true }];
      }
      if (meth === 'all') {
        unresolved.push(`${mod.rel}:${lineOf(mod, n)} app.all() is not read by gen.mjs`);
        return;
      }
      if (meth === 'route') {
        unresolved.push(`${mod.rel}:${lineOf(mod, n)} app.route({...}) is not read by gen.mjs`);
        return;
      }
      if (meth === 'register' && n.arguments.length >= 1) {
        const a0 = unwrap(n.arguments[0]);
        const o1 = n.arguments[1] ? unwrap(n.arguments[1]) : null;
        const prefixProp = o1 && ts.isObjectLiteralExpression(o1)
          ? o1.properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText() === 'prefix')
          : null;
        if (prefixProp && !ts.isStringLiteralLike(prefixProp.initializer)) {
          unresolved.push(`${mod.rel}:${lineOf(mod, n)} register prefix ${squash(prefixProp.initializer.getText())}`);
        }
        if (ts.isArrowFunction(a0) || ts.isFunctionExpression(a0)) {
          const b = new Map();
          const p0 = a0.parameters[0];
          if (p0 && ts.isIdentifier(p0.name)) b.set(p0.name.text, { k: 'app' });
          scanFunction(mod, a0, b, scope, depth + 1, prefixProp && ts.isStringLiteralLike(prefixProp.initializer) ? prefixProp.initializer.text : '');
          return;
        }
        if (ts.isIdentifier(a0)) {
          const imp = mod.imports.get(a0.text);
          for (const r of PLUGIN_ROUTES[imp?.spec] ?? []) {
            routes.push({ ...r, mod, line: lineOf(mod, n), plugin: imp.spec, auth: 'public', in: [], out: null, flags: [], warn: [] });
          }
        }
      }
    }
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
      // a local route template (registerVerb('check-in', …)) or a same-module helper handed the app
      const callee = n.expression.text;
      const local = findLocalFn(callee, scope);
      const top = !local && !mod.imports.has(callee) ? mod.topFns.get(callee) : null;
      const passesApp = n.arguments.some((a) => isApp(a));
      const target = local ?? (passesApp ? top : null);
      if (target) {
        // a template's routes all sit at one line; the call site says which instance this is
        scanFunction(mod, target, bindArgs(mod, target, n.arguments, scope), local ? scope : null, depth + 1, '', lineOf(mod, n));
      }
    }
    ts.forEachChild(n, (c) => visit(c, loops));
  };
  if (fn.body) ts.forEachChild(fn.body, (c) => visit(c, new Map()));
}

function resolvePaths(mod, expr, scope, loops) {
  expr = unwrap(expr);
  if (ts.isStringLiteralLike(expr)) return [expr.text];
  if (ts.isTemplateExpression(expr)) {
    let acc = [expr.head.text];
    for (const span of expr.templateSpans) {
      const vals = resolvePaths(mod, span.expression, scope, loops);
      if (!vals) return null;
      acc = acc.flatMap((a) => vals.map((v) => a + v + span.literal.text));
    }
    return acc;
  }
  if (ts.isIdentifier(expr)) {
    if (loops.has(expr.text)) return resolveArray(mod, loops.get(expr.text), scope);
    for (let s = scope; s; s = s.parent) {
      const b = s.bind.get(expr.text);
      if (b) return b.k === 'str' ? [b.value] : null;
      if (s.decls.has(expr.text)) return resolvePaths(mod, s.decls.get(expr.text), s.parent, loops);
    }
    if (mod.topConsts.has(expr.text)) return resolvePaths(mod, mod.topConsts.get(expr.text), null, loops);
  }
  return null;
}
function resolveArray(mod, expr, scope) {
  expr = unwrap(expr);
  if (ts.isIdentifier(expr)) {
    for (let s = scope; s; s = s.parent) {
      if (s.decls.has(expr.text)) return resolveArray(mod, s.decls.get(expr.text), s.parent);
    }
    return mod.topConsts.has(expr.text) ? resolveArray(mod, mod.topConsts.get(expr.text), null) : null;
  }
  if (!ts.isArrayLiteralExpression(expr)) return null;
  const out = [];
  for (const el of expr.elements) {
    const p = resolvePaths(mod, el, scope, new Map());
    if (!p) return null;
    out.push(...p);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// one route
function addRoute(mod, call, method, scope, loops) {
  const args = call.arguments;
  const line = lineOf(mod, call);
  const paths = resolvePaths(mod, args[0], scope, loops);
  if (!paths) {
    unresolved.push(`${mod.rel}:${line} ${method} ${squash(args[0].getText())}`);
    return;
  }
  const optsArg = args.length >= 3 ? unwrap(args[1]) : null;
  const pre = [];
  let websocket = false;
  if (optsArg && ts.isObjectLiteralExpression(optsArg)) {
    for (const p of optsArg.properties) {
      if (!ts.isPropertyAssignment(p) || !p.name) continue;
      const key = p.name.getText();
      if (key === 'websocket' && p.initializer.kind === ts.SyntaxKind.TrueKeyword) websocket = true;
      if (REQUEST_HOOKS.includes(key)) {
        const init = unwrap(p.initializer);
        for (const el of ts.isArrayLiteralExpression(init) ? init.elements : [init]) {
          const text = key === 'preHandler' ? squash(el.getText()) : `${key}:${squash(el.getText())}`;
          pre.push({ text, m: exprMeaning(mod, el, scope), hook: key !== 'preHandler' });
        }
      }
    }
  }
  let handler = unwrap(args[args.length - 1]);
  if (ts.isIdentifier(handler)) handler = findLocalFn(handler.text, scope) ?? mod.topFns.get(handler.text) ?? handler;
  const facts = analyzeHandler(mod, handler, scope);
  for (let s = scope; s; s = s.parent) if (s.hooks) pre.unshift(...s.hooks);
  let pre_ = '';
  for (let s = scope; s; s = s.parent) pre_ = (s.prefix ?? '') + pre_;
  if (pre_) for (let i = 0; i < paths.length; i++) paths[i] = pre_ + paths[i];
  let rawBody = null;
  for (let s = scope; s && rawBody === null; s = s.parent) rawBody = s.rawBody ?? null;
  let via = null;
  for (let s = scope; s && via === null; s = s.parent) via = s.via ?? null;
  for (const p of paths) routes.push({ method, path: p, mod, line, via, pre, websocket, rawBody, facts, warn: [] });
}

function analyzeHandler(mod, handler, regScope) {
  const f = {
    narrows: new Set(), // owner | staff | principal | staff:refund-list | staff:credit-edit-list
    kindBranch: new Set(),
    roleArgs: new Set(), // functions handed principal.role (a per-field gate, a role-shaped answer)
    moneyVia: null,
    idem: false,
    signed: false,
    money: false,
    stripe: false,
    schemaUses: [], // { mod, name, ctx }
    dynSchemas: [], // { where, text }: plan.shape.safeParse(request.body)
    reqFields: new Set(),
    bodyAs: null,
    statuses: new Set(),
    outType: null,
    outFrom: null,
    reached: new Set(),
  };
  if (!isFnLike(handler)) {
    f.unreadable = true;
    return f;
  }
  if (handler.type) {
    f.outType = returnTypeText(handler.type);
    f.outFrom = 'declared';
  }
  const replyName = handler.parameters[1] && ts.isIdentifier(handler.parameters[1].name) ? handler.parameters[1].name.text : null;
  const mutationTypes = [];
  const returnedTypes = [];
  const bodyTypes = [];
  const visited = new Set();

  const analyze = (fnMod, fn, argText, inner, isHandler) => {
    if (visited.has(fn)) return;
    visited.add(fn);
    const { decls, fns } = localDecls(fn.body);
    const scope = { bind: new Map(), decls, fns, parent: inner };
    const resolveText = (t) => {
      const id = /^[A-Za-z_$][\w$]*/.exec(t)?.[0];
      return id && argText.has(id) ? argText.get(id) + t.slice(id.length) : t;
    };
    const reqIn = (t) => /^(?:request|req)\.(body|query|params)\b/.exec(resolveText(t))?.[1] ?? null;
    const ignored = new Set(); // request.* handed to a followed function that never reads it
    const visitNode = (n) => {
      if (ts.isCallExpression(n)) {
        const callee = n.expression;
        if (ts.isIdentifier(callee)) {
          const name = callee.text;
          const imp = fnMod.imports.get(name);
          const iname = imp?.name ?? name;
          const ifile = imp?.file ?? '';
          if (NARROWS_MOD.test(ifile) && iname === 'requireOwner') f.narrows.add('owner');
          if (NARROWS_MOD.test(ifile) && iname === 'requireStaff') f.narrows.add('staff');
          if (AUTH_MOD.test(ifile) && iname === 'requirePrincipal') f.narrows.add('principal');
          if (REFUND_ROLE_MOD.test(ifile)) f.narrows.add('staff:refund-list');
          if (CREDIT_ROLE_MOD.test(ifile)) f.narrows.add('staff:credit-edit-list');
          if (iname === 'requireIdempotencyKey') f.idem = true;
          if (/^(constantTimeEqual|timingSafeEqual)$/.test(iname)) f.signed = true;
          const m = nameMeaning(fnMod, name, scope);
          if (m?.k === 'verifier') f.signed = true;
          if (/^with(Mutation|Idempotency)$/.test(iname) && n.typeArguments?.length) {
            mutationTypes.push(squash(n.typeArguments[0].getText()));
          }
          // follow: a function bound at a template's call site, or a same-module function
          let next = null;
          if (m?.k === 'fn') next = { mod: fnMod, fn: m.node, scope: m.scope };
          else {
            const local = findLocalFn(name, scope);
            const top = !imp ? fnMod.topFns.get(name) : null;
            if (local || top) next = { mod: fnMod, fn: local ?? top, scope: local ? scope : null };
          }
          if (next) {
            const at = new Map();
            next.fn.parameters.forEach((p, i) => {
              if (ts.isIdentifier(p.name) && n.arguments[i]) at.set(p.name.text, resolveText(squash(n.arguments[i].getText())));
            });
            n.arguments.forEach((a, i) => {
              const p = next.fn.parameters[i];
              if (!reqIn(squash(a.getText()))) return;
              if (!p || !ts.isIdentifier(p.name) || !readsName(next.fn, p.name.text)) ignored.add(a);
            });
            f.reached.add(name);
            analyze(next.mod, next.fn, at, next.scope, false);
          } else if (imp) {
            // one module away: money reach, and a schema parsed from the request it is handed
            const t = importedFn(fnMod, name);
            if (t) {
              const r = reachOf(t.mod, t.fn);
              if (r.money && !f.moneyVia) f.moneyVia = `${name} → ${r.via}`;
              f.money ||= r.money;
              f.stripe ||= r.stripe;
              n.arguments.forEach((a, i) => {
                const where = reqIn(squash(a.getText()));
                const p = t.fn.parameters[i];
                if (!where || !p || !ts.isIdentifier(p.name)) return;
                walk(t.fn.body, (k) => {
                  if (
                    ts.isCallExpression(k) &&
                    ts.isPropertyAccessExpression(k.expression) &&
                    /^(safeParse|parse|safeParseAsync|parseAsync)$/.test(k.expression.name.text) &&
                    ts.isIdentifier(k.expression.expression) &&
                    k.arguments[0] &&
                    squash(k.arguments[0].getText()).startsWith(p.name.text) &&
                    isSchema(t.mod, k.expression.expression.text, null)
                  ) {
                    f.schemaUses.push({ mod: t.mod, name: k.expression.expression.text, ctx: `request.${where}` });
                  }
                });
              });
            }
          }
        }
        if (ts.isPropertyAccessExpression(callee)) {
          const meth = callee.name.text;
          if (MONEY_METHODS.has(meth)) {
            f.money = true;
            f.moneyVia ??= `${fnMod.rel}:${lineOf(fnMod, n)} .${meth}()`;
          }
          if (STRIPE_METHODS.has(meth)) f.stripe = true;
          if (meth === 'constructWebhookEvent') f.signed = true;
          const obj = callee.expression;
          if (/^(safeParse|parse|safeParseAsync|parseAsync)$/.test(meth) && n.arguments[0]) {
            const ctx = resolveText(squash(n.arguments[0].getText()));
            if (ts.isIdentifier(obj) && isSchema(fnMod, obj.text, scope)) {
              f.schemaUses.push({ mod: fnMod, name: obj.text, ctx });
            } else if (!ts.isIdentifier(obj) && reqIn(ctx)) {
              f.dynSchemas.push({ where: reqIn(ctx), text: squash(obj.getText()) });
            }
          }
          if ((meth === 'code' || meth === 'status') && n.arguments[0] && ts.isNumericLiteral(n.arguments[0])) {
            const o = squash(obj.getText());
            if (o === replyName || o === 'reply') f.statuses.add(Number(n.arguments[0].text));
          }
          if (meth === 'send' && isHandler && n.arguments[0] && ts.isIdentifier(unwrap(n.arguments[0]))) {
            const d = scope.decls.has(unwrap(n.arguments[0]).text) ? declType(fn, unwrap(n.arguments[0]).text) : null;
            if (d) returnedTypes.push(d);
          }
        }
        // a schema handed to a helper beside the raw input: parseOrThrow(bodySchema, request.body, …)
        if (!ts.isPropertyAccessExpression(callee)) {
          for (const a of n.arguments) {
            if (!ts.isIdentifier(a) || !isSchema(fnMod, a.text, scope)) continue;
            const other = n.arguments.find((b) => b !== a && reqIn(squash(b.getText())));
            f.schemaUses.push({ mod: fnMod, name: a.text, ctx: other ? resolveText(squash(other.getText())) : '' });
          }
        }
      }
      if (ts.isPropertyAccessExpression(n)) {
        const w = reqIn(squash(n.getText()));
        let skip = false;
        for (let a = n; a && !ts.isCallExpression(a); a = a.parent) if (ignored.has(a)) skip = true;
        if (w && !skip) f.reqFields.add(w);
        if (/WEBHOOK_SECRET$/.test(n.name.text)) f.signed = true;
        if (n.name.text === 'role' && /^principal$/.test(squash(n.expression.getText())) && ts.isCallExpression(n.parent) && n.parent.arguments.includes(n) && ts.isIdentifier(n.parent.expression)) {
          const callee = fnMod.imports.get(n.parent.expression.text)?.name ?? n.parent.expression.text;
          if (callee !== 'requireRefundRole') f.roleArgs.add(callee);
        }
        if (n.name.text === 'kind') kindTest(n, f);
      }
      if (ts.isElementAccessExpression(n) && /idempotency-key/i.test(n.argumentExpression.getText())) f.idem = true;
      if (ts.isAsExpression(n) && /^(?:request|req)\.body$/.test(resolveText(squash(unwrap(n.expression).getText())))) {
        f.bodyAs = squash(n.type.getText());
      }
      if (isHandler && ts.isReturnStatement(n) && n.expression && nearestFn(n) === fn) {
        let e = unwrap(n.expression);
        if (ts.isIdentifier(e) && scope.decls.has(e.text)) e = declType(fn, e.text) ?? unwrap(scope.decls.get(e.text));
        const t = typeof e === 'string' ? e : callReturnType(fnMod, e, scope);
        if (t) returnedTypes.push(t);
      }
      // withMutation's `{ status: 201, body: … }`
      if (ts.isObjectLiteralExpression(n)) {
        const prop = (k) => n.properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText() === k);
        const st = prop('status');
        const bd = prop('body');
        if (st && bd && ts.isNumericLiteral(st.initializer)) {
          f.statuses.add(Number(st.initializer.text));
          const t = callReturnType(fnMod, unwrap(bd.initializer), scope);
          if (t) bodyTypes.push(t);
        }
      }
      ts.forEachChild(n, visitNode);
    };
    if (fn.body) visitNode(fn.body);
  };
  analyze(mod, handler, new Map(), regScope, true);
  // the handler's own returns first; then withMutation<T>; then what withMutation's body returns
  for (const [list, from] of [[returnedTypes, 'returned'], [mutationTypes, 'withMutation'], [bodyTypes, 'mutation-body']]) {
    if (f.outType || !list.length) continue;
    f.outType = [...new Set(list.map((t) => resolveReturnTypeOf(mod, t)))].join(' | ');
    f.outFrom = from;
  }
  if (f.outType) f.outType = resolveReturnTypeOf(mod, f.outType);
  return f;
}
function readsName(fn, name) {
  let used = false;
  walk(fn.body, (k) => {
    if (used) return false;
    if (ts.isIdentifier(k) && k.text === name && !(ts.isParameter(k.parent) && k.parent.name === k)) used = true;
  });
  return used;
}
// `ReturnType<typeof ownerProfile>` -> ownerProfile's declared return type
function resolveReturnTypeOf(mod, t) {
  return t.replace(/ReturnType<typeof ([A-Za-z_$][\w$]*)>/g, (all, name) => {
    const local = mod.topFns.get(name);
    const fn = local && !mod.imports.has(name) ? local : importedFn(mod, name)?.fn;
    return fn?.type ? returnTypeText(fn.type) : all;
  });
}
function nearestFn(n) {
  let p = n.parent;
  while (p && !isFnLike(p)) p = p.parent;
  return p;
}
// `principal.kind !== 'owner'` → throw   narrows to owner; a bare comparison is a branch
function kindTest(n, f) {
  const par = n.parent;
  if (!ts.isBinaryExpression(par)) return;
  const op = par.operatorToken.kind;
  const eq = op === ts.SyntaxKind.EqualsEqualsEqualsToken;
  const ne = op === ts.SyntaxKind.ExclamationEqualsEqualsToken;
  if (!eq && !ne) return;
  const other = par.left === n ? par.right : par.left;
  if (!ts.isStringLiteralLike(other) || !['owner', 'staff'].includes(other.text)) return;
  const ifs = par.parent;
  const thenThrows = (s) => ts.isThrowStatement(s) || (ts.isBlock(s) && s.statements.length >= 1 && ts.isThrowStatement(s.statements[s.statements.length - 1]) && s.statements.every((x) => ts.isThrowStatement(x) || ts.isExpressionStatement(x)));
  if (ts.isIfStatement(ifs) && ifs.expression === par && thenThrows(ifs.thenStatement) && !ifs.elseStatement) {
    f.narrows.add(ne ? other.text : other.text === 'owner' ? 'staff' : 'owner');
    return;
  }
  f.kindBranch.add(other.text);
}
function returnTypeText(t) {
  let s = squash(t.getText());
  const m = /^Promise<(.*)>$/.exec(s);
  return m ? m[1] : s;
}
function declType(fn, name) {
  let out = null;
  walk(fn.body, (n) => {
    if (out) return false;
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === name && n.type) out = squash(n.type.getText());
  });
  return out;
}
// `return toDogWire(row)` / `return withResolvedAvatar(ownerProfile(row), r2)`: the callee's declared type
function callReturnType(mod, e, scope) {
  if (!ts.isCallExpression(e) || !ts.isIdentifier(e.expression)) return null;
  const name = e.expression.text;
  const local = findLocalFn(name, scope) ?? (!mod.imports.has(name) ? mod.topFns.get(name) : null);
  const t = local ? { fn: local } : importedFn(mod, name);
  if (!t || !t.fn.type) return null;
  const s = returnTypeText(t.fn.type);
  // a generic pass-through (withResolvedAvatar<T>(x: T): Promise<T>) returns its argument's type
  if (t.fn.typeParameters?.some((tp) => tp.name.text === s) && e.arguments[0]) {
    return callReturnType(mod, unwrap(e.arguments[0]), scope);
  }
  return s;
}
function isSchema(mod, name, scope) {
  for (let s = scope; s; s = s.parent) if (s.decls.has(name)) return looksZod(s.decls.get(name));
  if (mod.topConsts.has(name)) return looksZod(mod.topConsts.get(name));
  const imp = mod.imports.get(name);
  if (imp?.file && /Schema$/.test(imp.name)) {
    const m = loadMod(imp.file);
    return m.topConsts.has(imp.name) && looksZod(m.topConsts.get(imp.name));
  }
  return false;
}
function looksZod(init) {
  const t = squash(unwrap(init).getText());
  return /^z\s*\./.test(t) || /^[a-z][A-Za-z0-9]*Schema\s*\./.test(t);
}
function schemaHome(mod, name) {
  // where a schema is declared, following one import
  if (mod.topConsts.has(name)) return { mod, name };
  const imp = mod.imports.get(name);
  if (imp?.file) {
    const m = loadMod(imp.file);
    if (m.topConsts.has(imp.name)) return { mod: m, name: imp.name };
  }
  return null;
}
function schemaFields(mod, name) {
  const home = schemaHome(mod, name);
  if (!home) return null;
  let obj = null;
  walk(home.mod.topConsts.get(home.name), (n) => {
    if (obj) return false;
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      ['object', 'strictObject', 'looseObject', 'extend'].includes(n.expression.name.text) &&
      n.arguments[0] &&
      ts.isObjectLiteralExpression(n.arguments[0])
    ) {
      obj = n.arguments[0];
    }
  });
  if (!obj) return null;
  const out = [];
  for (const p of obj.properties) {
    if (ts.isSpreadAssignment(p)) {
      out.push('…');
      continue;
    }
    if (!p.name) continue;
    const key = p.name.getText().replace(/^['"]|['"]$/g, '');
    const t = ts.isPropertyAssignment(p) ? squash(p.initializer.getText()) : '';
    out.push(key + (/\.(optional|nullish|default)\(/.test(t) ? '?' : ''));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// derive auth / in / out / flags
for (const r of routes) {
  if (r.plugin) continue;
  const f = r.facts;
  const hasAuth = r.pre.some((p) => p.m?.k === 'auth');
  const guards = r.pre.filter((p) => p.m?.k === 'guard').map((p) => p.m);
  const preRoles = guards.map((m) => m.role);
  const perField = guards.some((m) => m.perField);
  for (const p of r.pre) {
    if (!p.m) r.warn.push(`hook \`${p.text}\` not understood`);
    else if (p.hook) r.warn.push(`gated by hook \`${p.text}\``);
  }
  if (f.unreadable) r.warn.push('handler not readable');
  const roleNarrows = [...f.narrows].filter(
    (x) => x !== 'principal' && !(perField && x.startsWith('staff')),
  );
  let auth;
  if (r.websocket && !hasAuth) auth = 'frame';
  else if (!hasAuth) auth = f.signed ? 'signed' : 'public';
  else {
    const roles = new Set([...preRoles, ...roleNarrows]);
    if ([...roles].some((x) => x.startsWith('staff:'))) roles.delete('staff');
    if (roles.size === 0) auth = 'owner|staff';
    else auth = [...roles].sort().join('+');
    const kinds = new Set([...roles].map((x) => x.split(':')[0]));
    if ([...f.kindBranch].some((k) => roles.size === 0 || !kinds.has(k) || kinds.size > 1)) auth += '*';
    if (perField) auth += ' (per field)';
    if (f.roleArgs.size) auth += ` (role→${[...f.roleArgs].sort().join(',')})`;
  }
  r.auth = auth;

  const ins = [];
  const seen = new Set();
  for (const u of f.schemaUses) {
    const id = `${u.mod.rel}#${u.name}`;
    if (seen.has(id)) continue;
    seen.add(id);
    // the route module's own pin wins (two routes may pin one shared schema to two wire names),
    // then the module that parsed it, then the module that declares it
    const home = schemaHome(u.mod, u.name);
    let routePin;
    if (home) {
      for (const [local, imp] of r.mod.imports) {
        if (imp.file === home.mod.file && imp.name === home.name && r.mod.pins.has(local)) routePin = r.mod.pins.get(local);
      }
      if (home.mod === r.mod) routePin = r.mod.pins.get(home.name);
    }
    const wire = routePin ?? u.mod.pins.get(u.name) ?? (home ? home.mod.pins.get(home.name) : undefined);
    // only a schema that parses the request counts (a cursor or a stored row parsed later does not)
    const where = /^(?:request|req)\.(body|query|params)\b/.exec(u.ctx)?.[1];
    if (!where) continue;
    if (where === 'params' && !wire) continue; // the path already names them
    if (wire && ins.some((i) => i.where === where && i.type === wire)) continue;
    ins.push(wire ? { where, type: wire } : { where, fields: schemaFields(u.mod, u.name) });
  }
  for (const d of f.dynSchemas) {
    if (d.where === 'params' || ins.some((i) => i.where === d.where)) continue;
    ins.push({ where: d.where, dyn: d.text });
  }
  if (f.reqFields.has('body') && !ins.some((i) => i.where === 'body')) {
    if (f.bodyAs) ins.push({ where: 'body', type: f.bodyAs });
    else if (r.rawBody) ins.push({ where: 'body', bytes: r.rawBody });
    else ins.push({ where: 'body', untyped: true });
  }
  if (f.reqFields.has('query') && !ins.some((i) => i.where === 'query')) ins.push({ where: 'query', untyped: true });
  // no pin: the contract's naming convention (`PatchStaffSettingsRequest`) as a labelled guess
  for (const i of ins) {
    if (i.type || i.bytes || (i.fields && i.fields.length === 0)) continue;
    const c = conventionalName(r.method, r.path, i.where === 'query' ? 'Query' : 'Request');
    if (c) i.convention = c;
  }
  ins.sort((a, b) => (a.where === b.where ? 0 : a.where === 'query' ? -1 : 1));
  r.in = ins;
  r.out = f.outType;
  r.outFrom = f.outFrom;
  if (!r.out) r.outConvention = conventionalName(r.method, r.path, 'Response');
  const flags = [];
  if (f.idem) flags.push('idem');
  if (r.websocket) flags.push('ws');
  if (f.signed) flags.push('webhook');
  if (f.money) flags.push(f.moneyVia ? `$ via ${f.moneyVia.split(' → ')[0].replace(/^src\/\S+ \./, '.')}` : '$');
  else if (f.stripe) flags.push('stripe');
  r.statuses = [...f.statuses].sort((a, b) => a - b);
  const st = r.statuses.filter((s) => s !== 200);
  if (st.length) flags.push(st.join('/'));
  r.flags = flags;
}
function conventionalName(method, p, suffix) {
  const words = p
    .split('/')
    .filter((seg) => seg && !seg.startsWith(':'))
    .flatMap((seg) => seg.split('-'))
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1));
  const name = method.charAt(0) + method.slice(1).toLowerCase() + words.join('') + suffix;
  return wireLines.has(name) ? name : null;
}

// ---------------------------------------------------------------------------------------------
// areas, order, purposes
const AREAS = [
  ['system', 'System, webhooks, CORS', [/^\*$/, /^\/health/, /^\/workers\//, /^\/webhooks\//, /^\/auth\//]],
  ['account', 'Account, devices, agreements', [/^\/me$/, /^\/device-tokens/, /^\/welcome-dogs/, /^\/agreements/]],
  ['dogs', 'Dogs & vets', [/^\/dogs(\/:id)?$/, /^\/dogs\/:id\/(vaccines|medications|feeding)/, /^\/vets/, /^\/required-vaccines/, /^\/staff\/dogs$/, /^\/staff\/dogs\/:dogId\/session-count/]],
  ['bookings', 'Bookings, availability, check-in', [/^\/bookings/, /^\/booking-orders/, /^\/availability/, /^\/dogs\/:id\/bookings/, /^\/staff\/bookings/, /^\/staff\/service-bookings/, /^\/staff\/day-capacity/, /^\/staff\/checkin-board/, /^\/staff\/owners\/:id\/bookings/]],
  ['requests', 'Requests (lessons, stays, Board & Train)', [/^\/requests/, /^\/staff\/requests/]],
  ['programs', 'Group classes, enrollments, events, trainers', [/^\/group-classes/, /^\/cohorts/, /^\/enrollments/, /^\/events/, /^\/trainers/, /^\/dogs\/:id\/group-eligibility/, /^\/staff\/dogs\/:dogId\/completed-programs/]],
  ['credits', 'Credits & packages', [/^\/credits/, /^\/credit-packages/, /^\/staff\/credit-/, /^\/staff\/owners\/:id\/credit/]],
  ['payments', 'Payments, invoices, rates, refunds', [/^\/invoices/, /^\/payment-methods/, /^\/rates/, /^\/staff\/invoices/, /^\/staff\/payments/, /^\/staff\/orders/, /^\/staff\/refunds/, /^\/staff\/rates/, /^\/staff\/owners\/:id\/(invoices|payments|payment-methods)/]],
  ['messaging', 'Messaging, notifications, announcements, live channel', [/^\/threads/, /^\/staff\/threads/, /^\/notifications/, /^\/staff\/notifications/, /^\/announcements/, /^\/staff\/announcements/, /^\/realtime/]],
  ['reports', 'Report cards & media', [/^\/reports/, /^\/dogs\/:id\/reports/, /^\/staff\/reports/, /^\/media/, /^\/uploads/]],
  ['settings', 'Settings', [/^\/settings/, /^\/staff\/settings/]],
  ['owners', 'Staff: owner directory', [/^\/staff\/owners$/]],
];
const areaOf = (p) => AREAS.find(([, , res]) => res.some((re) => re.test(p)))?.[0] ?? 'other';
const METHOD_ORDER = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

// ≤12-word purposes for routes whose name does not say it. Hand-written, keyed by route; a key
// that matches no route is listed in the header as stale, so the table cannot drift silently.
const PURPOSE = {
  'OPTIONS *': 'CORS preflight for the staff portal origin(s)',
  'POST /auth/webhook': 'Supabase auth hook: verified, logged, answers skipped; provisions nothing',
  'POST /webhooks/stripe': 'Stripe events, claimed once and dispatched; may fire a refund',
  'POST /workers/tick': 'pg_cron scheduler tick: runs the due workers',
  'GET /health': 'liveness: Postgres, Redis, schema; 503 when degraded',
  'GET /health/watchdog': 'scheduler heartbeat + pager health; not the liveness probe',
  'GET /welcome-dogs': 'pre-login gallery of opted-in dogs',
  'POST /booking-orders': 'a whole Confirm: every session booked, or none',
  'POST /booking-orders/check': 'dry run of a Confirm: plan and draws, rolled back',
  'GET /bookings/up-next': "the owner's next booking, or null",
  'POST /bookings/:id/dogs/:dogId/after-school/remove': 'drop the after-school add-on for one dog',
  'GET /dogs/:id/group-eligibility': "this dog's eligibility for one group class (`class=`)",
  'GET /dogs/:id/reports/resolve': 'share-link resolver: the id, else latest of program, else latest',
  'GET /staff/checkin-board': "a location's day board for check-in/out",
  'POST /staff/bookings/:id/dogs/:dogId/undo': "remove one dog's newest live check-in event",
  'POST /staff/bookings/:id/dogs/:dogId/turn-away': 'refuse one dog at the door; frees the seat',
  'GET /staff/dogs/:dogId/session-count': "a dog's past-session count in one category",
  'GET /staff/notifications/summary': 'staff bell counts',
  'GET /staff/payments/pending': 'orders past the processing hold, for *Cancel order*',
  'GET /staff/payments/:id/refund-proposal': 'what a refund of this payment would return',
  'POST /staff/refunds/:id/resolve-external': 'close a refund as Returned outside Stripe (cash, check)',
  'POST /staff/refunds/:id/retry': 'retry a failed refund to card',
  'POST /staff/rates/:id/void': 'void one rate row; its predecessor reopens',
  'GET /staff/settings/manifest': 'the settings registry as this role may see and edit it',
  'POST /requests/:id/confirm': 'the family accepts a Board & Train offer; moves $0',
  'POST /invoices/:id/pay-in-person': 'owner will pay cash/check in person; charges nothing',
  'POST /payment-methods/setup-intent': 'Stripe SetupIntent to add a card',
  'POST /payment-methods/confirm': 'save the card a SetupIntent produced',
  'POST /uploads/sign': 'presigned R2 PUT for a mobile upload',
  'POST /media': 'register an uploaded R2 object as media',
  'POST /media/upload': 'portal upload proxy: bytes through the API to R2',
  'GET /realtime': 'live channel; client frames {w:RealtimeClientFrameWire}, server {w:RealtimeServerFrameWire}',
  'GET /notifications/unread-count': 'badge count',
};

// ---------------------------------------------------------------------------------------------
// render
const BUILTIN = new Set(['Promise', 'Record', 'Array', 'Partial', 'Pick', 'Omit', 'Readonly', 'ReadonlyArray', 'FastifyReply', 'Date']);
function fmtType(type) {
  if (!type) return '?';
  const ids = [...new Set(type.match(/\b[A-Z][A-Za-z0-9_]*\b/g) ?? [])];
  const wired = ids.filter((n) => wireLines.has(n));
  const local = ids.filter((n) => !wireLines.has(n) && !BUILTIN.has(n));
  let s = '`' + type + '`';
  if (wired.length) s += ' ' + wired.map((n) => `w${wireLines.get(n)}`).join(',');
  if (local.length) s += ' (local)';
  return s;
}
function fmtIn(ins) {
  if (!ins.length) return '—';
  return ins
    .map((i) => {
      const conv = i.convention ? ` ~${i.convention} w${wireLines.get(i.convention)}` : '';
      if (i.type) return `${i.where} ${fmtType(i.type)}`;
      if (i.bytes) return `${i.where} raw bytes (\`${i.bytes}\`)`;
      if (i.dyn) return `${i.where} \`${i.dyn}\`${conv}`;
      if (i.fields) return `${i.where} {${i.fields.join(',')}}${conv}`;
      if (i.untyped) return `${i.where} untyped${conv}`;
      return `${i.where} ?${conv}`;
    })
    .join('; ');
}
const key = (r) => `${r.method} ${r.path}`;
const areaIdx = (p) => {
  const i = AREAS.findIndex((x) => x[0] === areaOf(p));
  return i < 0 ? 99 : i;
};
const sorted = [...routes].sort((a, b) => {
  if (areaIdx(a.path) !== areaIdx(b.path)) return areaIdx(a.path) - areaIdx(b.path);
  if (a.path !== b.path) return a.path < b.path ? -1 : 1;
  return METHOD_ORDER.indexOf(a.method) - METHOD_ORDER.indexOf(b.method);
});

// completeness
const staticKeys = sorted.map(key);
const dupes = [...new Set(staticKeys.filter((k, i) => staticKeys.indexOf(k) !== i))];
// dump-routes.mts drops a HEAD whose path also has a GET (printRoutes cannot tell an explicit
// app.head() from the HEAD Fastify adds for every GET), so the static side is compared the same
// way: such a HEAD keeps its row in the index and is compared as its GET.
const headBesideGet = staticKeys.filter((k) => k.startsWith('HEAD ') && staticKeys.includes(`GET ${k.slice(5)}`));
const compared = staticKeys.filter((k) => !headBesideGet.includes(k));
let completeness = 'not checked (no --routes dump given)';
let completenessOk = null;
let missing = [];
let extra = [];
if (opt.routes) {
  const dump = fs.readFileSync(opt.routes, 'utf8').split('\n').map((l) => l.trim()).filter((l) => /^[A-Z]+ \S+$/.test(l));
  const ds = new Set(dump);
  const ss = new Set(compared);
  missing = dump.filter((k) => !ss.has(k));
  extra = compared.filter((k) => !ds.has(k));
  completenessOk = missing.length === 0 && extra.length === 0 && dupes.length === 0 && dump.length === ds.size && unresolved.length === 0;
  completeness = `static ${compared.length} vs printRoutes ${dump.length} — ${completenessOk ? 'MATCH, each route exactly once' : 'MISMATCH'}`;
}
const stalePurpose = [
  ...Object.keys(PURPOSE).filter((k) => !staticKeys.includes(k)),
  ...Object.entries(PURPOSE).flatMap(([k, v]) => [...v.matchAll(/\{w:(\w+)\}/g)].filter((m) => !wireLines.has(m[1])).map((m) => `${k} cites ${m[1]}`)),
].sort();

if (opt.debug) {
  for (const r of sorted) {
    const f = r.facts ?? {};
    process.stderr.write(
      JSON.stringify({
        route: key(r),
        at: `${r.mod.rel}:${r.line}`,
        pre: r.pre?.map((p) => p.text),
        narrows: [...(f.narrows ?? [])],
        kindBranch: [...(f.kindBranch ?? [])],
        schemas: (f.schemaUses ?? []).map((u) => `${u.name}<-${u.ctx}`),
        req: [...(f.reqFields ?? [])],
        reached: [...(f.reached ?? [])],
        auth: r.auth,
        out: r.out,
        outFrom: r.outFrom,
        flags: r.flags,
        moneyVia: f.moneyVia,
      }) + '\n',
    );
  }
}

let sha = opt.sha;
if (!sha) {
  try {
    sha = execFileSync('git', ['-C', BACKEND, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    sha = 'unknown (not a git checkout; pass --sha)';
  }
}
const now = opt.now ?? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
const tick = (k) => '`' + k + '`';
// the header's problem lines; any of them (or a mismatch with none) fails both modes
const detail = [
  [missing, 'in printRoutes, not found statically'],
  [extra, 'found statically, not in printRoutes'],
  [dupes, 'registered twice'],
  [unresolved, 'registrations gen.mjs could not resolve'],
  [stalePurpose, 'stale purpose keys (no such route)'],
]
  .filter(([xs]) => xs.length)
  .map(([xs, what]) => `${what}: ${xs.map(tick).join(', ')}`);
const problems = [...(completenessOk === false ? [`completeness: ${completeness}`] : []), ...detail];

const L = [];
L.push("# Fetch'd API endpoints — generated index");
L.push('');
L.push('Generated by `scripts/routes-index/gen.mjs` from the route source. Do not hand-edit; regenerate with `npm run routes:index`.');
L.push('');
L.push(`- backend: \`${sha}\``);
L.push(`- generated-at: ${now}`);
L.push(`- wire: \`${wireVersion}\` · \`src/contracts/wire.ts\` sha256 \`${wireSha.slice(0, 16)}…\``);
L.push(`- routes: ${staticKeys.length} (incl. \`OPTIONS *\`) · completeness: ${completeness}`);
for (const d of detail) L.push(`  - ${d}`);
if (opt.routes && headBesideGet.length) {
  L.push(`  - HEAD beside a GET, compared as that GET (printRoutes cannot tell it from Fastify's own HEAD): ${headBesideGet.map(tick).join(', ')}`);
}
L.push('');
L.push('**A row:** `METHOD /path` · auth · in · out · source (under `src/`) · flags — purpose.');
L.push('');
L.push('- **auth** `public` no guard · `signed` no session; a signature/secret check · `frame` websocket, auth in its first frame · `owner`/`staff` that principal kind only (`requireOwner`/`requireStaff`, or a `kind` check that throws) · `owner|staff` any signed-in principal (`requirePrincipal` only; rows may still be scoped) · `staff:owner|manager` fixed role list (`requireStaffRole`) · `staff:credit-edit-list` owner or the credit hand-edit role list · `staff:refund-list` the refund role list (for a new refund, or the any-role amount limit) — both lists are data in `staff_settings`, read per request · `owner+staff` both narrows reached · `*` also branches on `principal.kind` · `(role→fn)` hands `principal.role` to `fn` (a per-field gate or a role-shaped answer).');
L.push('- **in** `query`/`body` + the wire type its zod schema is pinned to (`Equal<z.input<typeof S>, W>`), or `{fields}` (`?` optional) for an unpinned schema, or a \`dynamic.schema\` chosen at run time, or `raw bytes`, or `untyped` (read with no schema found). `~Name` = no pin; the wire type the contract\'s naming convention gives — a guess, check it. `{}` = an empty (strict) body. Path params: see the path.');
L.push('- **out** the handler\'s declared return type, else the declared type of what it returns, else its `withMutation<T>`; `— (204)` no body; `?` none found. `wN` = `src/contracts/wire.ts:N`; `(local)` = a name declared outside wire.ts.');
L.push('- **flags** `idem` requires `Idempotency-Key` · `ws` websocket · `webhook` verifies a signature/secret · `$ via f` can reach a Stripe charge/capture/cancel/refund call through `f` (static call graph: not every request moves money) · `stripe` reaches other Stripe calls only · `201`/`204` a literal non-200 status.');
L.push('');
L.push('## Areas');
L.push('');
L.push('| Area | Routes |');
L.push('|---|---|');
const sections = [...AREAS.map((a) => [a[0], a[1]]), ['other', 'Other']];
const byArea = new Map(sections.map(([k]) => [k, sorted.filter((r) => areaOf(r.path) === k)]));
for (const [k, title] of sections) if (byArea.get(k).length) L.push(`| [${title}](#${k}) | ${byArea.get(k).length} |`);
for (const [k, title] of sections) {
  const rs = byArea.get(k);
  if (!rs.length) continue;
  L.push('');
  L.push(`## <a id="${k}"></a>${title}`);
  L.push('');
  for (const r of rs) {
    const noBody = r.statuses?.length === 1 && r.statuses[0] === 204;
    const out = r.plugin || r.websocket ? '—' : noBody ? '— (204)' : r.out ? fmtType(r.out) : r.outConvention ? `? ~${r.outConvention} w${wireLines.get(r.outConvention)}` : '?';
    const parts = [tick(key(r)), r.auth, `in ${r.plugin || r.websocket ? '—' : fmtIn(r.in)}`, `out ${out}`, `${r.mod.rel.replace(/^src\//, '')}:${r.line}${r.via ? ` (via :${r.via})` : ''}`];
    if (r.flags.length) parts.push(r.flags.join(' '));
    let line = '- ' + parts.join(' · ');
    const purpose = PURPOSE[key(r)] ?? r.note;
    if (purpose) line += ` — ${purpose.replace(/\{w:(\w+)\}/g, (all, n) => (wireLines.has(n) ? `\`${n}\` w${wireLines.get(n)}` : `\`${n}\` (NOT IN wire.ts)`))}`;
    if (r.warn.length) line += ` — ⚠ ${r.warn.join('; ')}`;
    L.push(line);
  }
}
L.push('');
const output = L.join('\n');

if (opt.check) {
  // the two values that change without the routes changing (when, and at which commit): only the
  // FIRST `- backend:` and the FIRST `- generated-at:` line, and only in the header (before the
  // first `## `), are masked in place; every other line must match, in order
  const mask = (s) => {
    const lines = s.split('\n');
    const body = lines.findIndex((l) => l.startsWith('## '));
    const seen = new Set();
    return lines.map((l, i) => {
      if (body >= 0 && i >= body) return l;
      const p = ['- backend:', '- generated-at:'].find((x) => l.startsWith(x));
      if (p === undefined || seen.has(p)) return l;
      seen.add(p);
      return `${p} …`;
    });
  };
  const a = mask(fs.readFileSync(opt.check, 'utf8'));
  const b = mask(output);
  const same = a.length === b.length && a.every((x, i) => x === b[i]);
  // a multiset line diff, in file order: `-` only in the checked-in file, `+` only in the fresh one
  const count = (xs) => xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map());
  const ca = count(a);
  const cb = count(b);
  const diffs = [];
  const left = new Map(cb);
  for (const x of a) {
    if ((left.get(x) ?? 0) > 0) left.set(x, left.get(x) - 1);
    else diffs.push(`  - ${x}`);
  }
  const right = new Map(ca);
  for (const x of b) {
    if ((right.get(x) ?? 0) > 0) right.set(x, right.get(x) - 1);
    else diffs.push(`  + ${x}`);
  }
  if (!same || problems.length) {
    process.stderr.write(
      same
        ? `check:routes-index FAILED — ${opt.check} matches this tree, but gen.mjs reports a problem in it (fix the source, then npm run routes:index)\n`
        : `check:routes-index FAILED — ${opt.check} is not what gen.mjs generates from this tree (regenerate: npm run routes:index)\n`,
    );
    for (const p of problems) process.stderr.write(`  ${p}\n`);
    if (diffs.length) process.stderr.write(diffs.slice(0, 20).join('\n') + (diffs.length > 20 ? `\n  … ${diffs.length - 20} more` : '') + '\n');
    else if (!same) {
      const i = a.findIndex((x, j) => x !== b[j]);
      process.stderr.write(`  same lines, different order — first difference at line ${i + 1}:\n  - ${a[i]}\n  + ${b[i]}\n`);
    }
    process.exit(1);
  }
  process.stderr.write(`check:routes-index OK — ${staticKeys.length} routes, index current\n`);
  process.exit(0);
}
process.stdout.write(output);
if (problems.length) {
  // printed anyway, for reading; `npm run routes:index` moves it onto the index only on exit 0
  process.stderr.write(`gen.mjs: FAILED — the index would carry a problem; npm run routes:index keeps the old one\n`);
  for (const p of problems) process.stderr.write(`  ${p}\n`);
  process.exitCode = 1;
}
