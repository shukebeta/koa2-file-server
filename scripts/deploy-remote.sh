#!/usr/bin/env bash
set -Eeuo pipefail

ENV_NAME=${1:-}
if [[ "$ENV_NAME" != staging && "$ENV_NAME" != production ]]; then
  printf 'unsupported deployment environment\n' >&2
  exit 2
fi

EXPECTED_MASTER_SHA=${2:-}
if [[ ! "$EXPECTED_MASTER_SHA" =~ ^[0-9a-fA-F]{40}$ ]]; then
  printf '[koa2 deploy] ERROR: expected origin/master commit is required\n' >&2
  exit 2
fi

REMOTE_SCRIPT_PATH=$0
case "$ENV_NAME" in
  staging) DEFAULT_PROJECT_DIR="${HOME}/koa2-file-server-staging" ;;
  production) DEFAULT_PROJECT_DIR="${HOME}/koa2-file-server" ;;
esac
REMOTE_PROJECT_DIR="${REMOTE_PROJECT_DIR:-$DEFAULT_PROJECT_DIR}"
REPO_URL="${REPO_URL:-git@github.com:shukebeta/koa2-file-server.git}"
DEPLOYMENT_MARKER='.deployment-environment'
SECRET_KEYS=(MYSQL_PASSWORD JWT_SECRET IMG_SERVER)
ENV_SECRET_FILE="${ENV_SECRET_FILE:-${HOME}/.koa2-deploy/${ENV_NAME}.env}"
TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/koa2-deploy.XXXXXX")

cleanup() {
  rm -rf -- "$TMP_DIR" || true
  rm -f -- "$REMOTE_SCRIPT_PATH" || true
}
trap cleanup EXIT

log() {
  printf '[koa2 deploy] %s\n' "$*"
}

die() {
  printf '[koa2 deploy] ERROR: %s\n' "$*" >&2
  exit 1
}

require_remote_env() {
  local variable
  local source_description='the remote login environment'
  if [[ "$ENV_NAME" == staging ]]; then
    source_description="the secret file $ENV_SECRET_FILE"
  fi
  for variable in "${SECRET_KEYS[@]}"; do
    if [[ -z "${!variable:-}" ]]; then
      die "$variable must be set in $source_description"
    fi
  done
}

load_staging_secrets() {
  local key
  local line
  local value

  # The host's login environment exports the production values. Drop them
  # before reading the staging file so a key the file omits cannot silently
  # fall back to a production value.
  unset MYSQL_PASSWORD JWT_SECRET IMG_SERVER

  if [[ ! -f "$ENV_SECRET_FILE" ]]; then
    die "staging deployment requires the secret file: $ENV_SECRET_FILE"
  fi

  # The file is parsed, never sourced: the values may contain dollars, quotes
  # or backslashes, and only a literal KEY=VALUE line is accepted.
  while IFS= read -r line || [[ -n "$line" ]]; do
    line=${line%$'\r'}
    if [[ -z "$line" || "$line" == '#'* ]]; then
      continue
    fi
    if [[ ! "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
      continue
    fi
    key=${BASH_REMATCH[1]}
    value=${BASH_REMATCH[2]}
    case "$key" in
      MYSQL_PASSWORD|JWT_SECRET|IMG_SERVER) ;;
      *) continue ;;
    esac
    if [[ ${#value} -ge 2 && "$value" == \"*\" ]]; then
      value=${value:1:${#value}-2}
    elif [[ ${#value} -ge 2 && "$value" == \'*\' ]]; then
      value=${value:1:${#value}-2}
    fi
    printf -v "$key" '%s' "$value"
  done < "$ENV_SECRET_FILE"

  for key in "${SECRET_KEYS[@]}"; do
    if [[ -z "${!key:-}" ]]; then
      die "$ENV_SECRET_FILE does not define $key"
    fi
  done
}

key_names() {
  awk -F= '
    /^[[:space:]]*(#|$)/ { next }
    /^[[:space:]]*[A-Za-z_][A-Za-z0-9_]*[[:space:]]*=/ {
      key = $1
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", key)
      print key
    }
  ' "$1" | sort -u
}

validate_env_value() {
  local key=$1
  local value=$2

  if [[ "$value" == *\\ || "$value" == *"\\'"* ]]; then
    die "$key contains a backslash sequence that cannot be represented in the Compose env file"
  fi
}

quote_env_value() {
  local value=$1
  value=${value//\'/\\\'}
  printf "'%s'" "$value"
}

render_env() {
  local template=$1
  local output=$2
  local line
  local value

  while IFS= read -r line || [[ -n "$line" ]]; do
    case "$line" in
      DB_PASSWORD=sample-db-password)
        validate_env_value DB_PASSWORD "$MYSQL_PASSWORD"
        printf 'DB_PASSWORD=%s\n' "$(quote_env_value "$MYSQL_PASSWORD")"
        ;;
      JWT_SECRET=\"sample-jwt-secret\")
        validate_env_value JWT_SECRET "$JWT_SECRET"
        printf 'JWT_SECRET=%s\n' "$(quote_env_value "$JWT_SECRET")"
        ;;
      IMG_SERVER=sample-img-server)
        value=$(printf '%s' "$IMG_SERVER" | sed 's#\\/#/#g')
        validate_env_value IMG_SERVER "$value"
        printf 'IMG_SERVER=%s\n' "$(quote_env_value "$value")"
        ;;
      *)
        printf '%s\n' "$line"
        ;;
    esac
  done < "$template" > "$output"
}

assert_no_sample_values() {
  local rendered=$1
  local actual
  local key
  local pair
  local sample

  # Compare the rendered values, not the template lines: a secret source that
  # supplies a sample value renders as a quoted assignment and would pass a
  # template-line check.
  for pair in 'DB_PASSWORD=sample-db-password' 'JWT_SECRET=sample-jwt-secret' 'IMG_SERVER=sample-img-server'; do
    key=${pair%%=*}
    sample=${pair#*=}
    actual=$(awk -v name="$key" '
      index($0, name "=") == 1 { sub(/^[^=]*=/, ""); print; exit }
    ' "$rendered")
    actual=${actual%$'\r'}
    if [[ ${#actual} -ge 2 && "$actual" == \"*\" ]]; then
      actual=${actual:1:${#actual}-2}
    elif [[ ${#actual} -ge 2 && "$actual" == \'*\' ]]; then
      actual=${actual:1:${#actual}-2}
    fi
    if [[ "$actual" == "$sample" ]]; then
      die "$key still contains a sample secret placeholder"
    fi
  done
}

assert_clean_checkout() {
  local status
  status=$(git status --porcelain --untracked-files=all)
  [[ -z "$status" ]] || die "deployment checkout has unexpected changes"
}

migrate_legacy_compose_edit() {
  local staged other compose_diff patch_file

  staged=$(git diff --cached --name-only)
  [[ -z "$staged" ]] || die "staged changes are not allowed in the deployment checkout"

  other=$(git diff --name-only | grep -v '^docker-compose\.yml$' || true)
  [[ -z "$other" ]] || die "tracked changes outside docker-compose.yml are not allowed"

  if [[ -z "$(git ls-files --others --exclude-standard)" ]]; then
    :
  else
    die "untracked files are not allowed in the deployment checkout"
  fi

  compose_diff=$(git diff -- docker-compose.yml)
  [[ -z "$compose_diff" ]] && return

  if [[ "$(git diff --numstat -- docker-compose.yml)" != $'1\t1\tdocker-compose.yml' ]] \
    || ! grep -Fq -- '-      - /data/files:/data/files' <<<"$compose_diff" \
    || ! grep -Fq -- '+      - /home/ubuntu/data/files:/data/files' <<<"$compose_diff"; then
    die "docker-compose.yml has an unrecognized tracked change"
  fi

  patch_file=$(mktemp "$TMP_DIR/legacy-compose.XXXXXX.patch")
  printf '%s\n' "$compose_diff" > "$patch_file"
  git restore --source=HEAD -- docker-compose.yml
  log "migrated the known legacy compose volume edit (diagnostic: $patch_file)"
}

guard_existing_env_keys() {
  local rendered=$1
  local old_keys="$TMP_DIR/old-env.keys"
  local new_keys="$TMP_DIR/new-env.keys"
  local missing="$TMP_DIR/missing-env.keys"

  key_names "$rendered" > "$new_keys"
  if [[ ! -f .env ]]; then
    log 'no existing .env; skipping old-versus-rendered key guard'
    return
  fi

  key_names .env > "$old_keys"
  comm -23 "$old_keys" "$new_keys" > "$missing"
  if [[ -s "$missing" ]]; then
    die "rendered .env is missing existing keys: $(paste -sd, "$missing")"
  fi
}

verify_container_env_keys() {
  local container_id=$1
  local expected="$TMP_DIR/expected-env.keys"
  local actual="$TMP_DIR/actual-env.keys"
  local missing="$TMP_DIR/missing-container-env.keys"

  key_names .env > "$expected"
  docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$container_id" \
    | sed 's/=.*$//' | sort -u > "$actual"
  comm -23 "$expected" "$actual" > "$missing"
  if [[ -s "$missing" ]]; then
    die "running container is missing .env keys: $(paste -sd, "$missing")"
  fi
}

guard_deployment_environment() {
  local marked_environment
  local running_container_id

  if [[ -e "$DEPLOYMENT_MARKER" ]]; then
    [[ -f "$DEPLOYMENT_MARKER" ]] || die "deployment environment marker is not a regular file"
    marked_environment=$(<"$DEPLOYMENT_MARKER")
    case "$marked_environment" in
      staging|production) ;;
      *) die "deployment environment marker has unsupported value: $marked_environment" ;;
    esac
    [[ "$marked_environment" == "$ENV_NAME" ]] \
      || die "checkout is marked $marked_environment but requested $ENV_NAME deployment"
    return
  fi

  running_container_id=$(docker compose ps -q file-server)
  if [[ -n "$running_container_id" && "$ENV_NAME" != production ]]; then
    die "checkout has a running container but no environment marker (assumed production); refusing $ENV_NAME deployment"
  fi
}

record_deployment_environment() {
  printf '%s\n' "$ENV_NAME" > "$DEPLOYMENT_MARKER"
}

if [[ "$ENV_NAME" == staging ]]; then
  load_staging_secrets
fi
require_remote_env

if [[ ! -d "$REMOTE_PROJECT_DIR/.git" ]]; then
  if [[ -e "$REMOTE_PROJECT_DIR" ]]; then
    die "deployment path exists but is not a git checkout: $REMOTE_PROJECT_DIR"
  fi
  git clone --branch master "$REPO_URL" "$REMOTE_PROJECT_DIR"
fi

cd "$REMOTE_PROJECT_DIR"
guard_deployment_environment
migrate_legacy_compose_edit

default_ref=$(git symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null || printf 'origin/master')
default_branch=${default_ref#origin/}
[[ "$(git branch --show-current)" == "$default_branch" ]] \
  || die "deployment checkout must be on $default_branch"
git fetch origin "$default_branch"
git merge --ff-only "origin/$default_branch"
[[ "$(git rev-parse HEAD)" == "$EXPECTED_MASTER_SHA" ]] \
  || die 'deployment checkout changed while syncing'
assert_clean_checkout

ENV_TEMPLATE=".env.$ENV_NAME"
[[ -f "$ENV_TEMPLATE" ]] || die "missing environment template: $ENV_TEMPLATE"
RENDERED_ENV="$TMP_DIR/rendered.env"
render_env "$ENV_TEMPLATE" "$RENDERED_ENV"
chmod 600 "$RENDERED_ENV"
assert_no_sample_values "$RENDERED_ENV"
guard_existing_env_keys "$RENDERED_ENV"
install -m 0600 "$RENDERED_ENV" .env

docker compose config --quiet
docker compose build --no-cache
docker compose down
docker compose up -d

CONTAINER_ID=$(docker compose ps -q file-server)
[[ -n "$CONTAINER_ID" ]] || die 'file-server container was not created'
verify_container_env_keys "$CONTAINER_ID"
assert_clean_checkout

case "$ENV_NAME" in
  production)
    VHOST_SOURCE="$REMOTE_PROJECT_DIR/deploy/nginx/happynotes-img-uploader.conf"
    VHOST_TARGET='/etc/nginx/conf.d/happynotes-img-uploader.shukebeta.com.conf'
    ;;
  staging)
    VHOST_SOURCE="$REMOTE_PROJECT_DIR/deploy/nginx/staging-happynotes-img-uploader.conf"
    VHOST_TARGET='/etc/nginx/conf.d/staging-happynotes-img-uploader.dev.shukebeta.com.conf'
    ;;
esac
"$REMOTE_PROJECT_DIR/scripts/install-nginx-vhost.sh" "$VHOST_SOURCE" "$VHOST_TARGET"

record_deployment_environment
assert_clean_checkout
log "deployment completed on $(hostname)"
