#!/usr/bin/env bash
set -Eeuo pipefail

ROOT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
INSTALLER="$ROOT_DIR/scripts/install-nginx-vhost.sh"
TMP_DIR=$(mktemp -d)
BIN_DIR="$TMP_DIR/bin"
TARGET="$TMP_DIR/target.conf"
CANDIDATE="$TMP_DIR/candidate.conf"
RELOAD_LOG="$TMP_DIR/reloads.log"

cleanup() {
  rm -rf -- "$TMP_DIR"
}
trap cleanup EXIT

mkdir -p "$BIN_DIR"

cat > "$BIN_DIR/sudo" <<'EOF'
#!/usr/bin/env bash
exec "$@"
EOF

cat > "$BIN_DIR/nginx" <<'EOF'
#!/usr/bin/env bash
if [[ "${1:-}" == "-t" ]]; then
  if [[ -f "$NGINX_TEST_TARGET" ]] && grep -Fq BROKEN "$NGINX_TEST_TARGET"; then
    exit 1
  fi
  exit 0
fi
exit 2
EOF

cat > "$BIN_DIR/systemctl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$RELOAD_LOG"
EOF

chmod +x "$BIN_DIR/sudo" "$BIN_DIR/nginx" "$BIN_DIR/systemctl"

run_installer() {
  SUDO_BIN="$BIN_DIR/sudo" \
    NGINX_BIN="$BIN_DIR/nginx" \
    SYSTEMCTL_BIN="$BIN_DIR/systemctl" \
    NGINX_TEST_TARGET="$TARGET" \
    RELOAD_LOG="$RELOAD_LOG" \
    "$INSTALLER" "$CANDIDATE" "$TARGET"
}

expect_failure() {
  if run_installer; then
    printf 'expected installer failure\n' >&2
    exit 1
  fi
}

printf 'valid previous vhost\n' > "$TARGET"
printf 'valid candidate vhost\n' > "$CANDIDATE"
run_installer
cmp -s "$CANDIDATE" "$TARGET"
grep -Fxq 'reload nginx' "$RELOAD_LOG"

printf 'previous vhost must survive a broken candidate\n' > "$TARGET"
printf 'BROKEN candidate vhost\n' > "$CANDIDATE"
: > "$RELOAD_LOG"
expect_failure
cmp -s <(printf 'previous vhost must survive a broken candidate\n') "$TARGET"
[[ ! -s "$RELOAD_LOG" ]]

rm -f "$TARGET"
: > "$RELOAD_LOG"
expect_failure
[[ ! -e "$TARGET" ]]
[[ ! -s "$RELOAD_LOG" ]]

printf 'nginx vhost install/rollback tests passed\n'
