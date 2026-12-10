#!/usr/bin/env bash
set -Eeuo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PRODUCTION_CONFIG="$ROOT_DIR/deploy/nginx/happynotes-img-uploader.conf"
SERVER_NAME="happynotes-img-uploader.shukebeta.com"
TEST_ORIGIN="https://happynotes.shukelabs.com"
RANDOM_HEADER="x-random-${RANDOM}"
REQUESTED_HEADERS="authorization,content-type,x-client-platform,x-client-version,x-client-build,$RANDOM_HEADER"
RUN_ID="$$-${RANDOM}"
APP_IMAGE="koa2-file-server-cors-test:$RUN_ID"
NETWORK="koa2-file-server-cors-$RUN_ID"
APP_NAME="koa2-file-server-cors-app-$RUN_ID"
NGINX_NAME="koa2-file-server-cors-nginx-$RUN_ID"
TMP_DIR="$(mktemp -d)"
ENV_CREATED=0
APP_PORT=""
NGINX_PORT=""

cleanup() {
  set +e
  docker rm -f "$NGINX_NAME" "$APP_NAME" >/dev/null 2>&1
  docker network rm "$NETWORK" >/dev/null 2>&1
  docker image rm "$APP_IMAGE" >/dev/null 2>&1
  if [[ "$ENV_CREATED" == 1 ]]; then
    rm -f "$ROOT_DIR/.env"
  fi
  rm -rf "$TMP_DIR"
}

trap cleanup EXIT

port_for() {
  docker port "$1" "$2/tcp" | awk -F: 'END { print $NF }'
}

header_count() {
  awk 'tolower($0) ~ /^access-control-allow-origin:/ { count++ } END { print count + 0 }' "$1"
}

header_value() {
  awk -v name="$(printf '%s' "$2" | tr '[:upper:]' '[:lower:]')" '
    {
      field = tolower($0)
      prefix = name ":"
      if (index(field, prefix) == 1) {
        sub(/^[^:]*:[[:space:]]*/, "")
        sub(/\r$/, "")
        print
        exit
      }
    }
  ' "$1"
}

assert_single_acao() {
  local label=$1
  local headers=$2
  local count
  count="$(header_count "$headers")"
  if [[ "$count" != 1 ]]; then
    printf '%s: expected exactly one Access-Control-Allow-Origin header, found %s\n' "$label" "$count" >&2
    return 1
  fi
}

assert_acao_value() {
  local label=$1
  local headers=$2
  local expected=$3
  local actual
  actual="$(header_value "$headers" Access-Control-Allow-Origin)"
  if [[ "$actual" != "$expected" ]]; then
    printf '%s: expected Access-Control-Allow-Origin=%s, found %s\n' "$label" "$expected" "$actual" >&2
    return 1
  fi
}

ensure_env() {
  if [[ ! -f "$ROOT_DIR/.env" ]]; then
    cp "$ROOT_DIR/.env.example" "$ROOT_DIR/.env"
    ENV_CREATED=1
  fi
}

build_app() {
  ensure_env
  docker build --tag "$APP_IMAGE" "$ROOT_DIR"
  docker network create "$NETWORK" >/dev/null
  docker run --detach \
    --name "$APP_NAME" \
    --network "$NETWORK" \
    --network-alias app \
    --publish 127.0.0.1::3000 \
    --env PORT=3000 \
    --env ALLOWED_ORIGIN_SUFFIX=shukelabs.com \
    "$APP_IMAGE" >/dev/null
  APP_PORT="$(port_for "$APP_NAME" 3000)"
}

wait_for_app() {
  local status=""
  local attempt
  for attempt in $(seq 1 60); do
    if [[ "$(docker inspect --format '{{.State.Running}}' "$APP_NAME" 2>/dev/null || true)" != true ]]; then
      docker logs "$APP_NAME" >&2 || true
      return 1
    fi
    status="$(curl --silent --max-time 2 \
      --output /dev/null --write-out '%{http_code}' \
      -H "Origin: $TEST_ORIGIN" \
      "http://127.0.0.1:$APP_PORT/?test=1" || true)"
    if [[ "$status" == 200 ]]; then
      return 0
    fi
    sleep 1
  done
  docker logs "$APP_NAME" >&2 || true
  printf 'app did not become ready (last status: %s)\n' "$status" >&2
  return 1
}

assert_direct_app_cors() {
  local headers="$TMP_DIR/direct-app.headers"
  local body="$TMP_DIR/direct-app.body"
  local status
  status="$(curl --silent --show-error --max-time 10 \
    --dump-header "$headers" --output "$body" --write-out '%{http_code}' \
    -H "Origin: $TEST_ORIGIN" \
    "http://127.0.0.1:$APP_PORT/?test=1")"
  [[ "$status" == 200 ]] || {
    printf 'direct app self-check: expected 200, found %s\n' "$status" >&2
    return 1
  }
  assert_single_acao 'direct app self-check' "$headers"
  assert_acao_value 'direct app self-check' "$headers" "$TEST_ORIGIN"
}

make_test_config() {
  local destination=$1
  # The production file is the source of truth. CI only derives this temporary
  # copy: the app upstream and TLS listener are test substitutions, and the
  # Certbot redirect server is omitted so the test cannot select port 80.
  awk '
    /^server[[:space:]]*\{/ { server_count++ }
    server_count <= 1 { print }
  ' "$PRODUCTION_CONFIG" |
    sed \
      -e 's#proxy_pass http://localhost:3000;#proxy_pass http://app:3000;#' \
      -e 's#\[::\]:443 ssl;.*#8080;#' \
      -e '/^[[:space:]]*listen 443 ssl;/d' \
      -e '/^[[:space:]]*ssl_certificate /d' \
      -e '/^[[:space:]]*ssl_certificate_key /d' \
      -e '/^[[:space:]]*include \/etc\/letsencrypt\/options-ssl-nginx.conf/d' \
      -e '/^[[:space:]]*ssl_dhparam /d' \
    > "$destination"
}

start_nginx() {
  local config=$1
  docker run --detach \
    --name "$NGINX_NAME" \
    --network "$NETWORK" \
    --publish 127.0.0.1::8080 \
    --volume "$config:/etc/nginx/conf.d/default.conf:ro" \
    nginx:1.27-alpine >/dev/null
  NGINX_PORT="$(port_for "$NGINX_NAME" 8080)"

  local attempt
  local status=""
  for attempt in $(seq 1 30); do
    status="$(curl --silent --max-time 2 \
      --output /dev/null --write-out '%{http_code}' \
      -H "Host: $SERVER_NAME" \
      "http://127.0.0.1:$NGINX_PORT/?test=1" || true)"
    if [[ "$status" == 200 ]]; then
      return 0
    fi
    if [[ "$(docker inspect --format '{{.State.Running}}' "$NGINX_NAME" 2>/dev/null || true)" != true ]]; then
      docker logs "$NGINX_NAME" >&2 || true
      return 1
    fi
    sleep 1
  done
  docker logs "$NGINX_NAME" >&2 || true
  printf 'nginx did not become ready (last status: %s)\n' "$status" >&2
  return 1
}

stop_nginx() {
  docker rm -f "$NGINX_NAME" >/dev/null 2>&1 || true
  NGINX_PORT=""
}

run_suite() {
  local base_url="http://127.0.0.1:$NGINX_PORT"
  local headers
  local body
  local status
  local allow_headers
  local normalized
  local requested

  headers="$TMP_DIR/preflight.headers"
  body="$TMP_DIR/preflight.body"
  status="$(curl --silent --show-error --max-time 10 \
    --dump-header "$headers" --output "$body" --write-out '%{http_code}' \
    -X OPTIONS \
    -H "Host: $SERVER_NAME" \
    -H "Origin: $TEST_ORIGIN" \
    -H 'Access-Control-Request-Method: POST' \
    -H "Access-Control-Request-Headers: $REQUESTED_HEADERS" \
    "$base_url/api/upload")"
  [[ "$status" == 2* ]] || {
    printf 'preflight: expected 2xx, found %s\n' "$status" >&2
    return 1
  }
  assert_single_acao preflight "$headers" || return $?
  allow_headers="$(header_value "$headers" Access-Control-Allow-Headers)"
  normalized="$(printf '%s' "$allow_headers" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
  for requested in ${REQUESTED_HEADERS//,/ }; do
    if [[ ",$normalized," != *",$requested,"* ]]; then
      printf 'preflight: missing requested header %s in %s\n' "$requested" "$allow_headers" >&2
      return 1
    fi
  done

  headers="$TMP_DIR/200.headers"
  body="$TMP_DIR/200.body"
  status="$(curl --silent --show-error --max-time 10 \
    --dump-header "$headers" --output "$body" --write-out '%{http_code}' \
    -H "Host: $SERVER_NAME" \
    -H "Origin: $TEST_ORIGIN" \
    "$base_url/?test=1")"
  [[ "$status" == 200 ]] || {
    printf '200: expected 200, found %s\n' "$status" >&2
    return 1
  }
  assert_single_acao 200 "$headers" || return $?

  headers="$TMP_DIR/401.headers"
  body="$TMP_DIR/401.body"
  status="$(curl --silent --show-error --max-time 10 \
    --dump-header "$headers" --output "$body" --write-out '%{http_code}' \
    -X POST \
    -H "Host: $SERVER_NAME" \
    -H "Origin: $TEST_ORIGIN" \
    -H 'Content-Type: application/json' \
    --data '{}' \
    "$base_url/api/upload")"
  [[ "$status" == 401 ]] || {
    printf '401: expected 401, found %s\n' "$status" >&2
    return 1
  }
  assert_single_acao 401 "$headers" || return $?

  if [[ ! -f "$TMP_DIR/11m.body" ]]; then
    dd if=/dev/zero of="$TMP_DIR/11m.body" bs=1M count=11 status=none
  fi
  headers="$TMP_DIR/413.headers"
  body="$TMP_DIR/413.body"
  status="$(curl --silent --show-error --max-time 30 \
    --dump-header "$headers" --output "$body" --write-out '%{http_code}' \
    -X POST \
    -H "Host: $SERVER_NAME" \
    -H "Origin: $TEST_ORIGIN" \
    -H 'Content-Type: application/octet-stream' \
    --data-binary "@$TMP_DIR/11m.body" \
    "$base_url/api/upload")"
  [[ "$status" == 413 ]] || {
    printf '413: expected nginx 413, found %s\n' "$status" >&2
    return 1
  }
  assert_single_acao 413 "$headers" || return $?
  if [[ "$(header_value "$headers" Server | tr '[:upper:]' '[:lower:]')" != *nginx* ]]; then
    printf '413: response was not served by nginx\n' >&2
    return 1
  fi
  if grep -Fq 'Authorization header is missing' "$body"; then
    printf '413: response came from the app instead of nginx\n' >&2
    return 1
  fi
}

run_variant() {
  local config=$1
  local result=0
  start_nginx "$config"
  run_suite || result=$?
  stop_nginx
  return "$result"
}

assert_expected_mutation_failure() {
  local label=$1
  local config=$2
  local expected=$3
  local output
  if output="$(run_variant "$config" 2>&1)"; then
    printf '%s: mutation unexpectedly passed\n%s\n' "$label" "$output" >&2
    return 1
  fi
  printf '%s rejected as expected:\n%s\n' "$label" "$output"
  if ! grep -Fq "$expected" <<<"$output"; then
    printf '%s: failure did not identify the expected defect (%s)\n' "$label" "$expected" >&2
    return 1
  fi
}

[[ -f "$PRODUCTION_CONFIG" ]] || {
  printf 'production nginx config not found: %s\n' "$PRODUCTION_CONFIG" >&2
  exit 1
}

build_app
wait_for_app
assert_direct_app_cors

BASE_CONFIG="$TMP_DIR/nginx.conf"
NO_HIDE_CONFIG="$TMP_DIR/nginx-no-hide.conf"
STATIC_HEADERS_CONFIG="$TMP_DIR/nginx-static-headers.conf"
make_test_config "$BASE_CONFIG"
sed '/proxy_hide_header.*Access-Control-Allow-Origin/d' "$BASE_CONFIG" > "$NO_HIDE_CONFIG"
sed "s/\$http_access_control_request_headers/'Authorization, Content-Type'/" \
  "$BASE_CONFIG" > "$STATIC_HEADERS_CONFIG"

run_variant "$BASE_CONFIG"
assert_expected_mutation_failure 'missing proxy_hide_header' "$NO_HIDE_CONFIG" 'found 2'
assert_expected_mutation_failure 'static preflight allow-list' "$STATIC_HEADERS_CONFIG" 'missing requested header x-client-platform'

printf 'nginx app+CORS integration and historical-fault mutation checks passed\n'
