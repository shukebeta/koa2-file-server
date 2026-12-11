#!/usr/bin/env bash
set -Eeuo pipefail

export GIT_AUTHOR_NAME='Deploy wrapper test'
export GIT_AUTHOR_EMAIL=test@example.invalid
export GIT_COMMITTER_NAME='Deploy wrapper test'
export GIT_COMMITTER_EMAIL=test@example.invalid

ROOT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
WRAPPER_SOURCE="$ROOT_DIR/deploy-koa2-file-server"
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
git -C "$SEED" config user.name 'Deploy wrapper test'
cp "$WRAPPER_SOURCE" "$SEED/deploy-koa2-file-server"
cp "$ROOT_DIR/scripts/deploy-remote.sh" "$SEED/scripts/deploy-remote.sh"
printf 'fixture\n' > "$SEED/README.md"
git -C "$SEED" add .
git -C "$SEED" commit -q -m fixture
git clone -q --bare "$SEED" "$BARE_REPO"

cat > "$BIN_DIR/scp" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
printf '%s\n' "$*" >> "$SCP_LOG"
EOF

cat > "$BIN_DIR/ssh" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
printf '%s\n' "$*" >> "$SSH_LOG"
EOF

chmod +x "$BIN_DIR/scp" "$BIN_DIR/ssh"

clone_case() {
  local name=$1
  local case_dir="$TMP_DIR/$name"
  mkdir -p "$case_dir"
  git clone -q --branch master "$BARE_REPO" "$case_dir/repo"
  git -C "$case_dir/repo" config user.email test@example.invalid
  git -C "$case_dir/repo" config user.name 'Deploy wrapper test'
  printf '%s\n' "$case_dir"
}

run_wrapper() {
  local case_dir=$1
  PATH="$BIN_DIR:$PATH" \
    SCP_LOG="$case_dir/scp.log" \
    SSH_LOG="$case_dir/ssh.log" \
    "$case_dir/repo/deploy-koa2-file-server" sydney2 staging
}

expect_failure() {
  local case_dir=$1
  if run_wrapper "$case_dir"; then
    printf 'expected wrapper failure for %s\n' "$case_dir" >&2
    exit 1
  fi
  [[ ! -s "$case_dir/scp.log" ]]
}

success_case=$(clone_case success)
run_wrapper "$success_case"
expected_sha=$(git -C "$success_case/repo" rev-parse HEAD)
[[ -s "$success_case/scp.log" ]]
grep -Fq "$expected_sha" "$success_case/ssh.log"

dirty_case=$(clone_case dirty)
printf 'untracked\n' > "$dirty_case/repo/untracked.txt"
expect_failure "$dirty_case"

stale_case=$(clone_case stale)
advance_repo="$TMP_DIR/advance"
git clone -q "$BARE_REPO" "$advance_repo"
printf 'new origin commit\n' >> "$advance_repo/README.md"
git -C "$advance_repo" add README.md
git -C "$advance_repo" commit -q -m 'advance origin'
git -C "$advance_repo" push -q origin master
expect_failure "$stale_case"

nonmatching_case=$(clone_case nonmatching)
git -C "$nonmatching_case/repo" checkout -q -b local-only
printf 'local commit\n' >> "$nonmatching_case/repo/README.md"
git -C "$nonmatching_case/repo" add README.md
git -C "$nonmatching_case/repo" commit -q -m 'local-only commit'
expect_failure "$nonmatching_case"

missing_origin_case=$(clone_case missing-origin)
git -C "$missing_origin_case/repo" remote remove origin
expect_failure "$missing_origin_case"

printf 'deployment wrapper checkout guards passed\n'
