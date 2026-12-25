#!/usr/bin/env bash
set -Eeuo pipefail

ROOT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
REMOTE_SOURCE="$ROOT_DIR/scripts/deploy-remote.sh"
TMP_DIR=$(mktemp -d)
SEED="$TMP_DIR/seed"
BARE_REPO="$TMP_DIR/origin.git"
BIN_DIR="$TMP_DIR/bin"

cleanup() {
  rm -rf -- "$TMP_DIR"
}
trap cleanup EXIT

mkdir -p "$SEED/scripts" "$BIN_DIR"
git init -q -b master "$SEED"
git -C "$SEED" config user.email test@example.invalid
git -C "$SEED" config user.name 'Deploy test'
cat > "$SEED/.gitignore" <<'EOF'
.env
.deployment-environment
EOF
cat > "$SEED/docker-compose.yml" <<'EOF'
services:
  file-server:
    image: koa2-file-server-test
    env_file:
      - path: .env
        required: false
    volumes:
      - /data/files:/data/files
EOF
cat > "$SEED/.env.staging" <<'EOF'
PORT=3000
DESTINATION=/data/files
FILE_STORAGE_PATH=/data/files
JWT_SECRET="sample-jwt-secret"
HAPPYNOTES_API_BASE_URL=https://staging.example.invalid
DB_PASSWORD=sample-db-password
IMG_SERVER=sample-img-server
EOF
cp "$SEED/.env.staging" "$SEED/.env.production"
printf 'fixture\n' > "$SEED/README.md"
cat > "$SEED/scripts/install-nginx-vhost.sh" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
EOF
chmod +x "$SEED/scripts/install-nginx-vhost.sh"
git -C "$SEED" add .
git -C "$SEED" commit -q -m fixture
git clone -q --bare "$SEED" "$BARE_REPO"

MYSQL_PASSWORD_VALUE='dummy\path$word'
EXPECTED_SHA_OVERRIDE=''

cat > "$BIN_DIR/docker" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
printf '%s\n' "$*" >> "$DOCKER_LOG"

if [[ "$1" == compose ]]; then
  case "$2" in
    config|build)
      exit 0
      ;;
    down)
      rm -f -- "$DOCKER_STATE_FILE"
      exit 0
      ;;
    up)
      : > "$DOCKER_STATE_FILE"
      exit 0
      ;;
    ps)
      if [[ -e "$DOCKER_STATE_FILE" || "${PREEXISTING_CONTAINER:-0}" == 1 ]]; then
        printf 'container-id\n'
      fi
      exit 0
      ;;
  esac
fi

if [[ "$1" == inspect ]]; then
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -z "$line" || "$line" == \#* ]] && continue
    key=${line%%=*}
    [[ "$key" == "${MISSING_KEY:-}" ]] && continue
    printf '%s\n' "$line"
  done < .env
  exit 0
fi

exit 0
EOF
chmod +x "$BIN_DIR/docker"

clone_case() {
  local name=$1
  local case_dir="$TMP_DIR/$name"
  mkdir -p "$case_dir/home" "$case_dir/tmp"
  git clone -q --branch master "$BARE_REPO" "$case_dir/home/koa2-file-server"
  printf '%s\n' "$case_dir"
}

run_remote() {
  local case_dir=$1
  local environment=${2:-staging}
  local preexisting_container=${3:-0}
  local remote_script="$case_dir/deploy-remote.sh"
  local expected_sha=${EXPECTED_SHA_OVERRIDE:-$(git -C "$case_dir/home/koa2-file-server" rev-parse HEAD)}
  cp "$REMOTE_SOURCE" "$remote_script"
  HOME="$case_dir/home" \
    REMOTE_PROJECT_DIR="$case_dir/home/koa2-file-server" \
    REPO_URL="$BARE_REPO" \
    TMPDIR="$case_dir/tmp" \
    PATH="$BIN_DIR:$PATH" \
    MYSQL_PASSWORD="$MYSQL_PASSWORD_VALUE" \
    JWT_SECRET='dummy-jwt' \
    IMG_SERVER='https:\/\/img.example.invalid' \
    DOCKER_LOG="$case_dir/docker.log" \
    DOCKER_STATE_FILE="$case_dir/docker.state" \
    PREEXISTING_CONTAINER="$preexisting_container" \
    MISSING_KEY="${MISSING_KEY:-}" \
    bash "$remote_script" "$environment" "$expected_sha"
}

expect_failure() {
  local case_dir=$1
  local environment=${2:-staging}
  local preexisting_container=${3:-0}
  if run_remote "$case_dir" "$environment" "$preexisting_container"; then
    printf 'expected remote deploy failure for %s\n' "$case_dir" >&2
    exit 1
  fi
}

assert_no_restart() {
  local case_dir=$1
  [[ ! -s "$case_dir/docker.log" ]] \
    || ! grep -Eq '^compose (down|up)' "$case_dir/docker.log"
}

assert_compose_env_round_trip() {
  local case_dir=$1
  local config
  local actual
  local expected_json

  if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
    printf 'docker compose unavailable; skipping env-file round-trip check\n' >&2
    return 0
  fi

  if ! config=$(cd "$case_dir/home/koa2-file-server" && docker compose config --format json); then
    printf 'docker compose config failed for env-file round-trip\n' >&2
    return 1
  fi

  if command -v jq >/dev/null 2>&1; then
    actual=$(jq -r '.services["file-server"].environment.DB_PASSWORD // empty' <<<"$config")
    actual=${actual//\$\$/\$}
    [[ "$actual" == "$MYSQL_PASSWORD_VALUE" ]] || {
      printf 'docker compose changed DB_PASSWORD during config parsing\n' >&2
      return 1
    }
  else
    expected_json=$(printf '%s' "$MYSQL_PASSWORD_VALUE" |
      sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/\$/$$/g')
    grep -Fq "\"DB_PASSWORD\": \"$expected_json\"" <<<"$config" || {
      printf 'docker compose config did not preserve DB_PASSWORD\n' >&2
      return 1
    }
  fi
}

expect_render_rejection() {
  local name=$1
  local password=$2
  local case_dir
  local output

  case_dir=$(clone_case "$name")
  MYSQL_PASSWORD_VALUE=$password
  if output=$(run_remote "$case_dir" 2>&1); then
    printf 'expected unsupported DB_PASSWORD to fail: %s\n' "$name" >&2
    exit 1
  fi
  grep -Fq 'DB_PASSWORD contains a backslash sequence' <<<"$output"
  if grep -Fq -- "$password" <<<"$output"; then
    printf 'unsupported DB_PASSWORD value was printed\n' >&2
    exit 1
  fi
  assert_no_restart "$case_dir"
  [[ ! -e "$case_dir/home/koa2-file-server/.env" ]]
}

success_case=$(clone_case success)
sed -i 's#      - /data/files:/data/files#      - /home/ubuntu/data/files:/data/files#' \
  "$success_case/home/koa2-file-server/docker-compose.yml"
cp "$success_case/home/koa2-file-server/.env.staging" "$success_case/home/koa2-file-server/.env"
run_remote "$success_case"
[[ -z "$(git -C "$success_case/home/koa2-file-server" status --porcelain --untracked-files=all)" ]]
grep -Fqx 'staging' "$success_case/home/koa2-file-server/.deployment-environment"
grep -Fqx "DB_PASSWORD='dummy\\path\$word'" "$success_case/home/koa2-file-server/.env"
grep -Fqx "IMG_SERVER='https://img.example.invalid'" "$success_case/home/koa2-file-server/.env"
grep -Fxq 'compose down' "$success_case/docker.log"
grep -Fxq 'compose up -d' "$success_case/docker.log"
assert_compose_env_round_trip "$success_case"

unknown_case=$(clone_case unknown)
printf 'dirty\n' >> "$unknown_case/home/koa2-file-server/README.md"
expect_failure "$unknown_case"
assert_no_restart "$unknown_case"

missing_env_case=$(clone_case missing-env)
cp "$missing_env_case/home/koa2-file-server/.env.staging" "$missing_env_case/home/koa2-file-server/.env"
printf 'LEGACY_KEY=1\n' >> "$missing_env_case/home/koa2-file-server/.env"
expect_failure "$missing_env_case"
assert_no_restart "$missing_env_case"

missing_container_case=$(clone_case missing-container-key)
MISSING_KEY=HAPPYNOTES_API_BASE_URL expect_failure "$missing_container_case"
grep -Fxq 'compose up -d' "$missing_container_case/docker.log"

sha_mismatch_case=$(clone_case sha-mismatch)
EXPECTED_SHA_OVERRIDE=0000000000000000000000000000000000000000 expect_failure "$sha_mismatch_case"
assert_no_restart "$sha_mismatch_case"

expect_render_rejection trailing-backslash 'trailing\'
expect_render_rejection slash-before-quote "slash\\'quote"
MYSQL_PASSWORD_VALUE='dummy\path$word'

marked_production_case=$(clone_case marked-production)
printf 'production\n' > "$marked_production_case/home/koa2-file-server/.deployment-environment"
cp "$marked_production_case/home/koa2-file-server/.env.staging" "$marked_production_case/home/koa2-file-server/.env"
cp "$marked_production_case/home/koa2-file-server/.env" "$marked_production_case/before.env"
marked_head=$(git -C "$marked_production_case/home/koa2-file-server" rev-parse HEAD)
marked_advance_repo="$TMP_DIR/marked-advance"
git clone -q "$BARE_REPO" "$marked_advance_repo"
git -C "$marked_advance_repo" config user.email test@example.invalid
git -C "$marked_advance_repo" config user.name 'Deploy test'
printf 'marker guard advance\n' >> "$marked_advance_repo/README.md"
git -C "$marked_advance_repo" add README.md
git -C "$marked_advance_repo" commit -q -m 'advance for marker guard'
git -C "$marked_advance_repo" push -q origin master
EXPECTED_SHA_OVERRIDE=$(git -C "$marked_advance_repo" rev-parse HEAD)
if marked_output=$(run_remote "$marked_production_case" staging 2>&1); then
  printf 'expected marked production checkout to reject staging\n' >&2
  exit 1
fi
grep -Fq 'production' <<<"$marked_output"
grep -Fq 'staging' <<<"$marked_output"
[[ "$(git -C "$marked_production_case/home/koa2-file-server" rev-parse HEAD)" == "$marked_head" ]]
cmp -s "$marked_production_case/before.env" "$marked_production_case/home/koa2-file-server/.env"
grep -Fqx 'production' "$marked_production_case/home/koa2-file-server/.deployment-environment"
assert_no_restart "$marked_production_case"
EXPECTED_SHA_OVERRIDE=''

staging_marker_case=$(clone_case staging-marker)
printf 'staging\n' > "$staging_marker_case/home/koa2-file-server/.deployment-environment"
if staging_marker_output=$(run_remote "$staging_marker_case" production 2>&1); then
  printf 'expected marked staging checkout to reject production\n' >&2
  exit 1
fi
grep -Fq 'staging' <<<"$staging_marker_output"
grep -Fq 'production' <<<"$staging_marker_output"
assert_no_restart "$staging_marker_case"

unmarked_running_case=$(clone_case unmarked-running)
if unmarked_staging_output=$(run_remote "$unmarked_running_case" staging 1 2>&1); then
  printf 'expected unmarked running checkout to reject staging\n' >&2
  exit 1
fi
grep -Fq 'production' <<<"$unmarked_staging_output"
grep -Fq 'staging' <<<"$unmarked_staging_output"
[[ ! -e "$unmarked_running_case/home/koa2-file-server/.deployment-environment" ]]
assert_no_restart "$unmarked_running_case"
run_remote "$unmarked_running_case" production 1
grep -Fqx 'production' "$unmarked_running_case/home/koa2-file-server/.deployment-environment"
[[ -z "$(git -C "$unmarked_running_case/home/koa2-file-server" status --porcelain --untracked-files=all)" ]]
run_remote "$unmarked_running_case" production 1

printf 'remote deploy state-machine tests passed\n'
