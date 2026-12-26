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

mkdir -p "$SEED/scripts" "$SEED/deploy/nginx" "$BIN_DIR"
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
PORT=3002
CONTAINER_NAME=file-server-staging
DESTINATION=/data/files
FILE_STORAGE_PATH=/data/files
JWT_SECRET="sample-jwt-secret"
HAPPYNOTES_API_BASE_URL=https://staging.example.invalid
DB_PASSWORD=sample-db-password
IMG_SERVER=sample-img-server
EOF
cp "$SEED/.env.staging" "$SEED/.env.production"
printf 'fixture\n' > "$SEED/README.md"
cat > "$SEED/deploy/nginx/happynotes-img-uploader.conf" <<'EOF'
server {
    server_name happynotes-img-uploader.shukebeta.com;
    proxy_pass http://localhost:3000;
}
EOF
cat > "$SEED/deploy/nginx/staging-happynotes-img-uploader.conf" <<'EOF'
server {
    server_name staging-happynotes-img-uploader.dev.shukebeta.com;
    proxy_pass http://127.0.0.1:3002;
}
EOF
cat > "$SEED/scripts/install-nginx-vhost.sh" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
printf '%s\n' "$*" >> "$VHOST_LOG"
EOF
chmod +x "$SEED/scripts/install-nginx-vhost.sh"
git -C "$SEED" add .
git -C "$SEED" commit -q -m fixture
git clone -q --bare "$SEED" "$BARE_REPO"

# The staging deployment reads these from the staging secret file.
MYSQL_PASSWORD_VALUE='dummy\path$word'
JWT_SECRET_VALUE='dummy-jwt'
IMG_SERVER_VALUE='https://img.example.invalid'
# The login environment of the host carries the production values; a staging
# deployment must never fall back to them.
LOGIN_MYSQL_PASSWORD='login-db-password'
LOGIN_JWT_SECRET='login-jwt-secret'
LOGIN_IMG_SERVER='https://login-img.example.invalid'
EXPECTED_SHA_OVERRIDE=''
USE_DEFAULT_PROJECT_DIR=0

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
  local project_dir_name=${2:-koa2-file-server}
  local case_dir="$TMP_DIR/$name"
  mkdir -p "$case_dir/home" "$case_dir/tmp"
  git clone -q --branch master "$BARE_REPO" "$case_dir/home/$project_dir_name"
  write_staging_secret_file "$case_dir"
  printf '%s\n' "$case_dir"
}

write_staging_secret_file() {
  local case_dir=$1
  local password=${2-$MYSQL_PASSWORD_VALUE}
  local jwt_secret=${3-$JWT_SECRET_VALUE}
  local img_server=${4-$IMG_SERVER_VALUE}
  local secret_dir="$case_dir/home/.koa2-deploy"

  mkdir -p "$secret_dir"
  {
    printf '# staging deployment secrets\n'
    printf 'MYSQL_PASSWORD=%s\n' "$password"
    printf 'JWT_SECRET=%s\n' "$jwt_secret"
    printf 'IMG_SERVER=%s\n' "$img_server"
  } > "$secret_dir/staging.env"
  chmod 600 "$secret_dir/staging.env"
}

project_dir_for() {
  local case_dir=$1
  if [[ -d "$case_dir/home/koa2-file-server-staging" ]]; then
    printf '%s\n' "$case_dir/home/koa2-file-server-staging"
  else
    printf '%s\n' "$case_dir/home/koa2-file-server"
  fi
}

run_remote_script() {
  local remote_source=$1
  local case_dir=$2
  local environment=${3:-staging}
  local preexisting_container=${4:-0}
  local remote_script="$case_dir/deploy-remote.sh"
  local expected_sha=${EXPECTED_SHA_OVERRIDE:-$(git -C "$(project_dir_for "$case_dir")" rev-parse HEAD)}
  local env_args

  cp "$remote_source" "$remote_script"
  env_args=(
    "HOME=$case_dir/home"
    "REPO_URL=$BARE_REPO"
    "TMPDIR=$case_dir/tmp"
    "PATH=$BIN_DIR:$PATH"
    "MYSQL_PASSWORD=$LOGIN_MYSQL_PASSWORD"
    "JWT_SECRET=$LOGIN_JWT_SECRET"
    "IMG_SERVER=$LOGIN_IMG_SERVER"
    "DOCKER_LOG=$case_dir/docker.log"
    "DOCKER_STATE_FILE=$case_dir/docker.state"
    "VHOST_LOG=$case_dir/vhost.log"
    "PREEXISTING_CONTAINER=$preexisting_container"
    "MISSING_KEY=${MISSING_KEY:-}"
  )
  if [[ "$USE_DEFAULT_PROJECT_DIR" != 1 ]]; then
    env_args+=("REMOTE_PROJECT_DIR=$case_dir/home/koa2-file-server")
  fi

  env "${env_args[@]}" bash "$remote_script" "$environment" "$expected_sha"
}

run_remote() {
  local case_dir=$1
  local environment=${2:-staging}
  local preexisting_container=${3:-0}
  run_remote_script "$REMOTE_SOURCE" "$case_dir" "$environment" "$preexisting_container"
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
  write_staging_secret_file "$case_dir" "$password"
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

# The tracked staging template and the tracked staging vhost must agree on the
# port, otherwise the staging deployment installs a vhost that answers with the
# wrong upstream.
assert_staging_port_matches_vhost() {
  local template_port
  local vhost_port

  template_port=$(awk -F= '/^PORT=/ { print $2; exit }' "$ROOT_DIR/.env.staging")
  vhost_port=$(grep -oE 'proxy_pass http://127\.0\.0\.1:[0-9]+' \
    "$ROOT_DIR/deploy/nginx/staging-happynotes-img-uploader.conf" |
    grep -oE '[0-9]+$' | head -1)
  if [[ -z "$template_port" || -z "$vhost_port" ]]; then
    printf 'could not read the staging port from the template or the vhost\n' >&2
    exit 1
  fi
  if [[ "$template_port" != "$vhost_port" ]]; then
    printf 'staging PORT (%s) does not match the staging vhost upstream port (%s)\n' \
      "$template_port" "$vhost_port" >&2
    exit 1
  fi
}

# The staging vhost serves browsers, so it must carry the same CORS
# directives as the production vhost.
cors_directives() {
  grep -E 'add_header|proxy_hide_header' "$1" |
    sed 's/#.*$//' |
    sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/[[:space:]][[:space:]]*/ /g' |
    sort
}

assert_staging_vhost_carries_cors_directives() {
  local production_vhost="$ROOT_DIR/deploy/nginx/happynotes-img-uploader.conf"
  local staging_vhost="$ROOT_DIR/deploy/nginx/staging-happynotes-img-uploader.conf"

  if ! diff -u \
    <(cors_directives "$production_vhost") \
    <(cors_directives "$staging_vhost"); then
    printf 'the staging vhost does not carry the production CORS directives\n' >&2
    exit 1
  fi
}

assert_staging_port_matches_vhost
assert_staging_vhost_carries_cors_directives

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

# The staging deployment takes its secrets from the staging secret file, not
# from the login environment the host uses for production.
if grep -Fq "$LOGIN_IMG_SERVER" "$success_case/home/koa2-file-server/.env"; then
  printf 'staging .env used the login environment image server\n' >&2
  exit 1
fi
if grep -Fq "$LOGIN_JWT_SECRET" "$success_case/home/koa2-file-server/.env"; then
  printf 'staging .env used the login environment signing key\n' >&2
  exit 1
fi

# The staging vhost is installed from the tracked file.
grep -Fq "deploy/nginx/staging-happynotes-img-uploader.conf /etc/nginx/conf.d/staging-happynotes-img-uploader.dev.shukebeta.com.conf" \
  "$success_case/vhost.log"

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

# A missing staging secret file fails before the checkout is touched.
missing_secret_case=$(clone_case missing-secret-file)
rm -f "$missing_secret_case/home/.koa2-deploy/staging.env"
if missing_secret_output=$(run_remote "$missing_secret_case" 2>&1); then
  printf 'expected a missing staging secret file to fail the deployment\n' >&2
  exit 1
fi
grep -Fq 'staging deployment requires the secret file' <<<"$missing_secret_output"
assert_no_restart "$missing_secret_case"
[[ ! -e "$missing_secret_case/home/koa2-file-server/.env" ]]

# A partial staging secret file must not fall back to the login environment.
partial_secret_case=$(clone_case partial-secret-file)
sed -i '/^IMG_SERVER=/d' "$partial_secret_case/home/.koa2-deploy/staging.env"
if partial_secret_output=$(run_remote "$partial_secret_case" 2>&1); then
  printf 'expected a partial staging secret file to fail the deployment\n' >&2
  exit 1
fi
grep -Fq 'does not define IMG_SERVER' <<<"$partial_secret_output"
if grep -Fq "$LOGIN_IMG_SERVER" <<<"$partial_secret_output"; then
  printf 'the login environment image server leaked into the failure output\n' >&2
  exit 1
fi
assert_no_restart "$partial_secret_case"
[[ ! -e "$partial_secret_case/home/koa2-file-server/.env" ]]

# The unset of the login environment is what keeps an omitted key from
# inheriting the production value, so a mutant without it must not produce the
# same failure.
mutant_case=$(clone_case partial-secret-file-mutant)
sed -i '/^IMG_SERVER=/d' "$mutant_case/home/.koa2-deploy/staging.env"
mutant_script="$mutant_case/deploy-remote-mutant.sh"
sed '/^[[:space:]]*unset MYSQL_PASSWORD JWT_SECRET IMG_SERVER$/d' "$REMOTE_SOURCE" > "$mutant_script"
mutant_output=$(run_remote_script "$mutant_script" "$mutant_case" 2>&1 || true)
if grep -Fq 'does not define IMG_SERVER' <<<"$mutant_output"; then
  printf 'the partial-secret failure does not depend on unsetting the login environment\n' >&2
  exit 1
fi

# A secret file that supplies a sample value is rejected.
sample_secret_case=$(clone_case sample-secret-file)
write_staging_secret_file "$sample_secret_case" "$MYSQL_PASSWORD_VALUE" "$JWT_SECRET_VALUE" 'sample-img-server'
if sample_secret_output=$(run_remote "$sample_secret_case" 2>&1); then
  printf 'expected a sample image server value to fail the deployment\n' >&2
  exit 1
fi
grep -Fq 'IMG_SERVER still contains a sample secret placeholder' <<<"$sample_secret_output"
assert_no_restart "$sample_secret_case"
[[ ! -e "$sample_secret_case/home/koa2-file-server/.env" ]]

# The staging deployment uses the staging project directory by default.
default_dir_case=$(clone_case default-project-dir koa2-file-server-staging)
USE_DEFAULT_PROJECT_DIR=1
run_remote "$default_dir_case"
USE_DEFAULT_PROJECT_DIR=0
grep -Fqx 'staging' "$default_dir_case/home/koa2-file-server-staging/.deployment-environment"
grep -Fqx "IMG_SERVER='https://img.example.invalid'" \
  "$default_dir_case/home/koa2-file-server-staging/.env"

# The production deployment still installs the production vhost and still reads
# its secrets from the login environment.
production_case=$(clone_case production)
run_remote "$production_case" production
grep -Fqx 'production' "$production_case/home/koa2-file-server/.deployment-environment"
grep -Fqx "IMG_SERVER='$LOGIN_IMG_SERVER'" "$production_case/home/koa2-file-server/.env"
grep -Fq "deploy/nginx/happynotes-img-uploader.conf /etc/nginx/conf.d/happynotes-img-uploader.shukebeta.com.conf" \
  "$production_case/vhost.log"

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
