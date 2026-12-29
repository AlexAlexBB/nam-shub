#!/bin/bash
# Everything that has to pass before work is called done: types, lint, formatting, all the tests and
# a production build. Works from a fresh clone, on Ubuntu or in Git Bash on Windows.
#
#   bash scripts/check.sh          everything
#   bash scripts/check.sh --fast   no build, and the long word-filter sweeps only when the filter changed
cd "$(dirname "$0")/.." || exit 1
unset SKIP_SWEEPS # Only this script decides that, below.

if ! node -e 'const [a, b] = process.versions.node.split(".").map(Number);
  process.exit(a > 22 || (a === 22 && b >= 12) || (a === 20 && b >= 19) ? 0 : 1)' 2>/dev/null; then
  echo "Node 20.19+ or 22.12+ is needed (found: $(node --version 2>/dev/null || echo none))."
  exit 1
fi
# Are the installed packages the ones package-lock.json asks for?
if ! node -e '
  const read = (file) => JSON.parse(require("fs").readFileSync(file, "utf8")).packages;
  const [want, have] = [read("package-lock.json"), read("node_modules/.package-lock.json")];
  const stale = Object.keys(want).some((name) =>
    name && (have[name] ? have[name].version !== want[name].version : !want[name].optional));
  process.exit(stale ? 1 : 0)' 2>/dev/null; then
  echo "Installing packages"
  npm ci --no-audit --no-fund >&2 || exit 1
fi

cache=node_modules/.cache/nam-shub
# The commit being checked, or nothing when there are changes on top of it.
commit() { [ -z "$(git status --porcelain 2>/dev/null)" ] && git rev-parse HEAD 2>/dev/null; }
before=$(commit)
logs=$cache/logs
mkdir -p "$logs"
rm -f "$logs"/*

names=()
pids=()
step() {
  names+=("$1")
  "${@:2}" >"$logs/$1.log" 2>&1 </dev/null &
  pids+=($!)
}

# What the word-filter sweeps depend on. They repeat about 25 seconds of work, so the fast size
# skips them only while these files are the ones they last passed on.
filter=$(cat src/board/populate.ts src/state.ts src/util/rng.ts src/ui/voicePresets.ts \
  tests/populate.test.ts | git hash-object --stdin)
workers=6
if [ "$1" = "--fast" ]; then
  workers=4
  [ "$filter" = "$(cat "$cache/sweeps-passed" 2>/dev/null)" ] && export SKIP_SWEEPS=1
else
  # Into the cache folder, so that a check never replaces the build in dist/ that was deployed.
  step build npx vite build --outDir "$cache/build" --emptyOutDir --logLevel warn
fi
step types npx tsc --noEmit --incremental --tsBuildInfoFile "$cache/types.json"
step lint npx eslint . --cache --cache-location "$cache/lint.json"
step formatting npx prettier --check . --cache --cache-location "$cache/formatting.json"
# With a time limit, because a voice engine stuck in a loop would otherwise hold this up forever.
limit=$(command -v timeout) && limit="$limit -k 5 300"
step tests $limit node node_modules/vitest/vitest.mjs run --pool=threads --maxWorkers=$workers --testTimeout=90000 --silent=passed-only
# Only in the repo that has them; the public copy does not carry the Claude Code setup.
[ -d .claude/hooks ] && step hooks node --test ".claude/hooks/*.test.mjs"

failed=0
for i in "${!names[@]}"; do
  wait "${pids[$i]}"
  code=$?
  if [ $code = 0 ]; then
    echo "ok      ${names[$i]}"
  else
    failed=1
    echo "FAILED  ${names[$i]}   (all of it: $logs/${names[$i]}.log)"
    [ $code = 124 ] && echo "  stopped after five minutes: something is stuck in a loop"
    grep -aE '^ *(FAIL|×|✖|not ok)|Error: |error|\[warn\]|❯ (src|tests)/' "$logs/${names[$i]}.log" |
      sed 's/\x1b\[[0-9;]*m//g' | awk '!seen[$0]++' | head -n 20 | cut -c1-240
  fi
done
if [ $failed = 0 ]; then
  # The deploy and publish gate (scripts/approval.mjs) reads this.
  # Only when nothing changed or was committed while the checks ran.
  if [ "$1" != "--fast" ] && [ -n "$before" ] && [ "$before" = "$(commit)" ]; then
    echo "$before" >"$cache/full-pass"
  fi
  if [ -z "$SKIP_SWEEPS" ]; then
    echo "$filter" >"$cache/sweeps-passed"
  else
    echo "        (word-filter sweeps skipped: nothing they test has changed since they passed)"
  fi
fi
exit $failed
