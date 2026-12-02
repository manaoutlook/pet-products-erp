#!/bin/bash
# Release origin/main (or another branch) to the SmartERP production server.
#
# Usage (on the server, as the `deploy` user):
#   cd /opt/SmartERP && ./deploy-server.sh            # origin/main
#   cd /opt/SmartERP && ./deploy-server.sh develop    # origin/develop
#
# This is the Linux counterpart of ./deploy.sh (which serves the Mac two-checkout
# setup). Differences:
#   * restart is `systemctl restart smart-erp` instead of stop_prod.sh/start_prod.sh
#     (the environment comes from EnvironmentFile, not from a sourced shell)
#   * health is checked against 127.0.0.1:$PORT with a retry loop
#
# `db:push` prompts before anything destructive, so run this in an interactive
# SSH session - never from cron or a CI runner.
#
# `.env` and `uploads/` are gitignored, so `git reset --hard` cannot destroy them.
set -euo pipefail
cd "$(dirname "$0")"

# AI Agent Note - do NOT remove this. V8 sizes its heap from installed RAM (~470-500 MB
# on this 1 GB VPS) and `vite build` for this client exceeds that within a minute:
#   FATAL ERROR: Ineffective mark-compacts near heap limit ... Aborted (core dumped)
# Docs 8.1 calls 896 "required, not a fallback"; the 2 GB swap from Step 1.5 is what
# makes it safe. Without it this script dies *during* `vite build`, after `emptyOutDir`
# has already cleared `dist/public` - which leaves the running service with no client
# assets until someone rebuilds: the site goes blank, not just "deploy failed".
# Respect a caller's value if they set one explicitly.
export NODE_OPTIONS=${NODE_OPTIONS:---max-old-space-size=896}

BRANCH=${1:-main}
SERVICE=${SMART_ERP_SERVICE:-smart-erp}

echo "==> Fetching origin"
git fetch origin

echo "==> Resetting working tree to origin/$BRANCH"
git reset --hard "origin/$BRANCH"

echo "==> Installing dependencies (dev deps included: db:push and build need them)"
NODE_ENV=development npm ci

echo "==> Verifying the installed dependencies"
# AI Agent Note - same guard as `deploy.sh`, and the reason it exists: this box has 1 GB of RAM, and
# `npm ci` clears node_modules before installing. An install killed half way leaves the running
# service with a tree that still answers /api/health but fails every POST - which is exactly how
# this deployment answered login and the website sync with "Cannot find module '../encodings'"
# while the deploy's own health check called it "Up". Repair once, then refuse to build/restart on
# a tree that is still broken.
if ! npm run --silent deps:verify; then
  echo "==> node_modules is incomplete - reinstalling from the lockfile"
  rm -rf node_modules
  NODE_ENV=development npm ci
  npm run --silent deps:verify
fi

echo "==> Releasing a version for this deployment"
# AI Agent Note - same step as `deploy.sh`, and the same ordering rule: release BEFORE the build,
# because the build is what freezes the reported version into the running app.
# Normally this prints "already released ... (no bump)": staging deployed the same commit first
# and pushed the `vX.Y.Z` tag, so production must reuse it rather than invent vX.Y.Z+1 - that is
# what keeps both environments on one version. It only creates a release here when production is
# deploying a commit staging never saw; that needs a push to origin, so the script stops with
# instructions if this box has no write access instead of shipping an unreachable version.
npm run --silent version:release -- --env "${DEPLOY_ENV:-production}" --branch "$BRANCH"

echo "==> Applying the schema to the production database"
set -a
# shellcheck disable=SC1091
source ./.env
set +a
npm run db:push

echo "==> Building"
echo "    NODE_OPTIONS=$NODE_OPTIONS"
# AI Agent Note - the snapshot/restore around the build is not decoration. `vite build`
# empties `dist/public` (vite.config.ts: emptyOutDir) *before* it compiles, so an OOM or
# any other failure mid-build leaves the running service with no client assets: the site
# goes blank / nginx answers 502 while `dist/index.js` is still fine. Copy the working
# build aside and put it back if this one produces no index.html, then the worst case is
# "deploy did not happen" instead of "production is down".
rm -rf dist/public.prev
if [ -f dist/public/index.html ]; then
  cp -a dist/public dist/public.prev
  RESTORE_PREV=1
fi
restore_previous_build() {
  if [ "${RESTORE_PREV:-0}" = "1" ] && [ ! -f dist/public/index.html ]; then
    echo "==> Build produced no dist/public/index.html - restoring the previous client build"
    rm -rf dist/public
    mv dist/public.prev dist/public
  fi
}
trap restore_previous_build EXIT
NODE_ENV=development npm run build
trap - EXIT
rm -rf dist/public.prev

echo "==> Restarting $SERVICE"
sudo systemctl restart "$SERVICE"

PORT_TO_CHECK=${PORT:-5001}
echo "==> Waiting for http://127.0.0.1:$PORT_TO_CHECK/api/health"
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:$PORT_TO_CHECK/api/health" >/dev/null 2>&1; then
    echo "Up: http://127.0.0.1:$PORT_TO_CHECK/api/health"
    curl -s "http://127.0.0.1:$PORT_TO_CHECK/api/health"; echo
    exit 0
  fi
  sleep 1
done

echo "Restarted, but /api/health did not answer within 30s. Last log lines:"
sudo journalctl -u "$SERVICE" -n 40 --no-pager
exit 1
