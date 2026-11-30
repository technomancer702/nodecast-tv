#!/usr/bin/env bash
# Deploy this working tree to the nodecast-tv LXC on Proxmox.
#
#   deploy/deploy.sh               run tests, then deploy
#   deploy/deploy.sh --skip-tests  deploy without running tests
#   deploy/deploy.sh --rollback    restore the previous deployment
#
# Host details live in deploy/deploy.env (gitignored); see deploy/deploy.env.example.
# Code is streamed over SSH via `pct exec`, so the server needs no GitHub access.
# Server-side settings (SINGLE_USER_MODE etc.) live in /etc/nodecast-tv/env on the
# container and never in this repo. App secrets stay in the container's data/ dir.
set -euo pipefail

cd "$(dirname "$0")/.."
DEPLOY_DIR=deploy

if [[ ! -f $DEPLOY_DIR/deploy.env ]]; then
    echo "Missing $DEPLOY_DIR/deploy.env. Copy $DEPLOY_DIR/deploy.env.example and fill it in." >&2
    exit 1
fi
# shellcheck source=/dev/null
source "$DEPLOY_DIR/deploy.env"
: "${PVE_HOST:?set in deploy.env}" "${CT_ID:?set in deploy.env}"
APP_DIR=${APP_DIR:-/opt/nodecast-tv}
APP_USER=${APP_USER:-nodecast}
SERVICE=${SERVICE:-nodecast-tv}

ACTION=deploy
RUN_TESTS=1
for arg in "$@"; do
    case $arg in
        --skip-tests) RUN_TESTS=0 ;;
        --rollback) ACTION=rollback ;;
        *) echo "Unknown option: $arg" >&2; exit 1 ;;
    esac
done

remote() {
    # Runs deploy/remote.sh inside the container with the given action.
    { printf 'APP_DIR=%q APP_USER=%q SERVICE=%q ACTION=%q VERSION=%q\n' \
        "$APP_DIR" "$APP_USER" "$SERVICE" "$1" "${2:-}"
      cat "$DEPLOY_DIR/remote.sh"; } \
        | ssh -o BatchMode=yes "$PVE_HOST" "pct exec $CT_ID -- bash -s"
}

if [[ $ACTION == rollback ]]; then
    remote rollback
    exit
fi

VERSION="$(git rev-parse --short HEAD)$(git diff --quiet HEAD && [[ -z $(git ls-files -o --exclude-standard) ]] || echo -dirty)"

if (( RUN_TESTS )); then
    echo "==> Running tests"
    npm test
fi

echo "==> Uploading $VERSION to CT $CT_ID on $PVE_HOST"
# Tracked + untracked (non-ignored) files from the working tree, minus repo-only files.
git ls-files -z -c -o --exclude-standard \
    | grep -zvE '^(deploy/deploy\.env|\.github/|test/|nodecast\.patch$)' \
    | COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata --null -T - -czf - \
    | ssh -o BatchMode=yes "$PVE_HOST" "pct exec $CT_ID -- sh -c 'cat > /tmp/nodecast-release.tgz'"

remote deploy "$VERSION"
