#!/usr/bin/env bash
set -Eeuo pipefail

usage() {
  printf 'Usage: %s <source-vhost> <target-vhost>\n' "$(basename "$0")" >&2
}

if [[ $# -ne 2 ]]; then
  usage
  exit 2
fi

SOURCE=$1
TARGET=$2
SUDO_BIN=${SUDO_BIN:-sudo}
NGINX_BIN=${NGINX_BIN:-nginx}
SYSTEMCTL_BIN=${SYSTEMCTL_BIN:-systemctl}

if [[ ! -f "$SOURCE" ]]; then
  printf 'vhost source does not exist: %s\n' "$SOURCE" >&2
  exit 1
fi

TARGET_DIR=$(dirname -- "$TARGET")
if ! "$SUDO_BIN" test -d "$TARGET_DIR"; then
  printf 'vhost target directory does not exist: %s\n' "$TARGET_DIR" >&2
  exit 1
fi

BACKUP=$(mktemp "${TMPDIR:-/tmp}/koa2-nginx-vhost.XXXXXX")
HAD_PREVIOUS=0

cleanup() {
  rm -f -- "$BACKUP" || true
}
trap cleanup EXIT

if "$SUDO_BIN" test -e "$TARGET"; then
  if ! "$SUDO_BIN" test -f "$TARGET"; then
    printf 'vhost target is not a regular file: %s\n' "$TARGET" >&2
    exit 1
  fi
  "$SUDO_BIN" cat -- "$TARGET" > "$BACKUP"
  HAD_PREVIOUS=1
fi

restore_previous() {
  if [[ "$HAD_PREVIOUS" == 1 ]]; then
    "$SUDO_BIN" install -m 0644 -- "$BACKUP" "$TARGET"
  else
    "$SUDO_BIN" rm -f -- "$TARGET"
  fi
  "$SUDO_BIN" "$NGINX_BIN" -t
}

"$SUDO_BIN" install -m 0644 -- "$SOURCE" "$TARGET"

if ! "$SUDO_BIN" cmp -s "$SOURCE" "$TARGET"; then
  printf 'installed nginx vhost differs from the repository source; restoring previous file\n' >&2
  if ! restore_previous; then
    printf 'could not validate the restored nginx vhost: %s\n' "$TARGET" >&2
  fi
  exit 1
fi

if ! "$SUDO_BIN" "$NGINX_BIN" -t; then
  printf 'candidate nginx vhost failed syntax validation; restoring previous file\n' >&2
  if ! restore_previous; then
    printf 'could not validate the restored nginx vhost: %s\n' "$TARGET" >&2
  fi
  exit 1
fi

if ! "$SUDO_BIN" "$SYSTEMCTL_BIN" reload nginx; then
  printf 'nginx reload failed; restoring previous file\n' >&2
  if ! restore_previous; then
    printf 'could not validate the restored nginx vhost: %s\n' "$TARGET" >&2
  fi
  exit 1
fi

printf 'installed and reloaded nginx vhost: %s\n' "$TARGET"
