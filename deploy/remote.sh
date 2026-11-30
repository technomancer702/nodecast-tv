# Runs inside the nodecast-tv container (piped by deploy/deploy.sh).
# Expects APP_DIR, APP_USER, SERVICE, ACTION and VERSION to be set before this text.
set -euo pipefail

BACKUP_DIR=/opt/nodecast-tv-backups
RELEASE=/tmp/nodecast-release.tgz
ENV_FILE=/etc/nodecast-tv/env
KEEP_BACKUPS=5
# Never touched by a deploy: app data/secrets, dependencies, cache, the service user's home files.
PRESERVE='^(data|node_modules|transcode-cache|\.npm|\.cache|\.bashrc|\.profile|\.bash_logout)$'

as_app() { runuser -u "$APP_USER" -- env HOME="$APP_DIR" "$@"; }

health_check() {
    for _ in $(seq 1 30); do
        if node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"; then
            return 0
        fi
        sleep 1
    done
    return 1
}

clear_code() {
    find "$APP_DIR" -mindepth 1 -maxdepth 1 -printf '%f\n' | { grep -vE "$PRESERVE" || true; } \
        | while read -r name; do rm -rf "${APP_DIR:?}/$name"; done
}

restore() {
    local archive=$1
    echo "==> Restoring $(basename "$archive")"
    clear_code
    as_app tar -xzf - -C "$APP_DIR" < "$archive"
    as_app sh -c "cd '$APP_DIR' && npm ci --omit=dev --no-audit --no-fund" >/dev/null
    systemctl restart "$SERVICE"
    health_check && echo "==> Restored and healthy" || { echo "!! Restore unhealthy; check: journalctl -u $SERVICE" >&2; exit 1; }
}

if [[ $ACTION == rollback ]]; then
    latest=$(ls -1t "$BACKUP_DIR"/*.tgz 2>/dev/null | head -1 || true)
    [[ -n $latest ]] || { echo "No backups in $BACKUP_DIR" >&2; exit 1; }
    restore "$latest"
    exit
fi

[[ -f $RELEASE ]] || { echo "Release archive missing" >&2; exit 1; }

# Server-side config: created once, never overwritten, never in git.
if [[ ! -f $ENV_FILE ]]; then
    install -d -m 755 "$(dirname "$ENV_FILE")"
    printf '# nodecast-tv server settings (not in git)\nSINGLE_USER_MODE=true\n' > "$ENV_FILE"
    chmod 640 "$ENV_FILE"; chgrp "$APP_USER" "$ENV_FILE"
    echo "==> Created $ENV_FILE"
fi
DROPIN=/etc/systemd/system/$SERVICE.service.d/env.conf
if [[ ! -f $DROPIN ]]; then
    install -d "$(dirname "$DROPIN")"
    printf '[Service]\nEnvironmentFile=-%s\n' "$ENV_FILE" > "$DROPIN"
    systemctl daemon-reload
    echo "==> Added systemd drop-in $DROPIN"
fi

# Back up current code (not data) so a failed deploy can be rolled back.
install -d -m 700 "$BACKUP_DIR"
stamp=$(date +%Y%m%d-%H%M%S)
backup="$BACKUP_DIR/$stamp.tgz"
(cd "$APP_DIR" && find . -mindepth 1 -maxdepth 1 -printf '%f\n' | { grep -vE "$PRESERVE" || true; } | tar -czf "$backup" -T -)
ls -1t "$BACKUP_DIR"/*.tgz | tail -n +$((KEEP_BACKUPS + 1)) | xargs -r rm -f
echo "==> Backed up current code to $backup"

old_lock=$(sha256sum "$APP_DIR/package-lock.json" 2>/dev/null | cut -d' ' -f1 || true)
clear_code
as_app tar -xzf - -C "$APP_DIR" < "$RELEASE"
rm -f "$RELEASE"
echo "$VERSION" | as_app tee "$APP_DIR/DEPLOYED_VERSION" >/dev/null

if [[ $(sha256sum "$APP_DIR/package-lock.json" | cut -d' ' -f1) != "$old_lock" || ! -d $APP_DIR/node_modules ]]; then
    echo "==> Dependencies changed; running npm ci"
    as_app sh -c "cd '$APP_DIR' && npm ci --omit=dev --no-audit --no-fund"
fi

systemctl restart "$SERVICE"
if health_check; then
    echo "==> Deployed $VERSION; healthy"
else
    echo "!! Health check failed; rolling back" >&2
    journalctl -u "$SERVICE" -n 30 --no-pager >&2 || true
    restore "$backup"
    exit 1
fi
