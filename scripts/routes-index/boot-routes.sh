#!/bin/bash
# boot-routes.sh [out-file]
#
# The completeness instrument for gen.mjs (`npm run routes:index`, `npm run check:routes-index`):
# boots this repo's buildApp() (ready, never listen) and writes its route table, one
# `METHOD /path` per line (dump-routes.mts), to out-file or stdout. The repo is the one this
# script lives in (scripts/routes-index/ -> ../..), never the caller's cwd.
#
# SAFETY. The backend's .env holds PRODUCTION settings and src/env.ts loads .env/.env.local from
# process.cwd(). So the process runs:
#   - under `env -i`: nothing inherited from the calling shell;
#   - from a fresh empty cwd (mktemp) outside the repo, checked to hold no file at all;
#   - with placeholder env that points at nothing: 127.0.0.1:1 for Postgres, Redis, JWKS;
#     Stripe/R2/webhook secrets that are not keys; no SENTRY_DSN (the pager seam is a no-op).
# buildApp() + ready() opens no connection (see dump-routes.mts); the placeholders are the
# second wall, not the first. dump-routes.mts also refuses to run without this script's marker
# or from a cwd that holds a .env file.
set -euo pipefail

if [ $# -gt 1 ]; then
  echo "usage: boot-routes.sh [out-file]" >&2
  exit 2
fi
OUT="${1:-}"
HERE="$(cd "$(dirname "$0")" && pwd -P)"
BACKEND="$(cd "$HERE/../.." && pwd -P)"

[ -f "$BACKEND/src/server.ts" ] || { echo "boot-routes: no src/server.ts under $BACKEND" >&2; exit 2; }
LOADER="$BACKEND/node_modules/tsx/dist/loader.mjs"
[ -f "$LOADER" ] || { echo "boot-routes: no tsx under $BACKEND/node_modules" >&2; exit 2; }

RUNDIR="$(mktemp -d "${TMPDIR:-/tmp}/routes-index-boot.XXXXXX")"
trap 'rm -rf "$RUNDIR"' EXIT
# physical, like $BACKEND: a TMPDIR that is a symlink into the repo must not pass the test below
RUNDIR_P="$(cd "$RUNDIR" && pwd -P)" || { echo "boot-routes: cannot resolve run dir $RUNDIR" >&2; exit 3; }
RUNDIR="$RUNDIR_P"
if ls -A "$RUNDIR" | grep -q .; then
  echo "boot-routes: run dir $RUNDIR is not empty" >&2
  exit 3
fi
# a path-component prefix: <backend>-tmp beside the backend is outside it
case "$RUNDIR/" in "$BACKEND/"*) echo "boot-routes: run dir is inside the backend" >&2; exit 3 ;; esac

NODE_BIN="$(command -v node)"

cd "$RUNDIR"
# --import takes a URL, so `#`, `?`, `%` or a space in the path must be percent-encoded. From here
# on LOADER is url.pathToFileURL(<its path>).pathname, so "file://$LOADER" is that URL's href.
# Built from the empty run dir, under env -i, like the boot.
LOADER="$(env -i "$NODE_BIN" -e 'process.stdout.write(require("node:url").pathToFileURL(process.argv[1]).pathname)' "$LOADER")"
set +e
env -i \
  PATH="$(dirname "$NODE_BIN"):/usr/bin:/bin" \
  HOME="$RUNDIR" \
  TMPDIR="$RUNDIR" \
  LANG=en_US.UTF-8 \
  NODE_ENV=test \
  LOG_LEVEL=error \
  DATABASE_URL='postgres://x:x@127.0.0.1:1/x' \
  REDIS_URL='redis://127.0.0.1:1/0' \
  SUPABASE_JWKS_URL='http://127.0.0.1:1/jwks.json' \
  SUPABASE_JWT_AUD=placeholder \
  SUPABASE_JWT_ISS='http://127.0.0.1:1/auth/v1' \
  SUPABASE_AUTH_WEBHOOK_SECRET='whsec_cGxhY2Vob2xkZXItbm90LWEtc2VjcmV0' \
  STRIPE_SECRET_KEY=sk_test_placeholder \
  STRIPE_WEBHOOK_SECRET=whsec_placeholder \
  SCHEDULER_WEBHOOK_SECRET=placeholder \
  R2_ACCOUNT_ID=placeholder \
  R2_ACCESS_KEY_ID=placeholder \
  R2_SECRET_ACCESS_KEY=placeholder \
  R2_BUCKET=placeholder \
  REALTIME_CHANNEL_PREFIX=routes-index-boot \
  TSX_TSCONFIG_PATH="$BACKEND/tsconfig.json" \
  ROUTES_INDEX_BOOT=1 \
  "$NODE_BIN" --import "file://$LOADER" "$HERE/dump-routes.mts" > "$RUNDIR/routes.out" 2> "$RUNDIR/routes.err"
code=$?
set -e
if [ $code -ne 0 ]; then
  echo "boot-routes: dump exited $code" >&2
  cat "$RUNDIR/routes.err" >&2
  exit $code
fi
if [ -s "$RUNDIR/routes.err" ]; then
  echo "boot-routes: dump wrote to stderr:" >&2
  cat "$RUNDIR/routes.err" >&2
fi
if [ -n "$OUT" ]; then cp "$RUNDIR/routes.out" "$OUT"; else cat "$RUNDIR/routes.out"; fi
