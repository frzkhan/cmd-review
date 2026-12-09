#!/usr/bin/env bash
# Runs Command Code headlessly over the prepared diff.
# The API key is only in this step's environment. The agent process gets a
# minimal environment (no GitHub tokens) and runs read-only:
#   - headless mode blocks file edits, writes and shell commands
#   - dont-ask denies anything not already allowed, including reads outside the workspace
#   - no --trust, so hooks and MCP servers from the PR's checkout are not loaded
#   - --safe-mode / --no-skills, so no mods or skills from the checkout are loaded
#
# If the run is cut off (max_turns or timeout_minutes), the same conversation is
# resumed once and asked to write its answer from what it already found, so a long
# run still posts something useful instead of its last "let me check..." line.
# Sessions are kept for that, in this run's temporary HOME, which is thrown away
# with the runner.
set -uo pipefail

WORK="$RUNNER_TEMP/cmd-review"
mkdir -p "$WORK/home"
rm -f "$WORK/finish.ndjson" "$WORK/finish-stderr.log"

args=(-p --output-format json --skip-onboarding --no-auto-update
      --permission-mode dont-ask --safe-mode --no-skills)
[ -n "${INPUT_MODEL:-}" ] && args+=(-m "$INPUT_MODEL")
[ -n "${INPUT_EFFORT:-}" ] && args+=(--effort "$INPUT_EFFORT")

MAX_TURNS="${INPUT_MAX_TURNS:-40}"
[[ "$MAX_TURNS" =~ ^[0-9]+$ ]] || MAX_TURNS=40
MINUTES="${INPUT_TIMEOUT_MINUTES:-10}"
[[ "$MINUTES" =~ ^[0-9]+([.][0-9]+)?$ ]] || MINUTES=10
FINISH_MINUTES=3

CMD_BIN="$(command -v cmd || true)"
if [ -z "$CMD_BIN" ]; then
  echo "::error::Command Code CLI (cmd) not found after install."
  echo '{"exitCode":1,"text":"","error":"cmd not found"}' > "$WORK/status.json"
  exit 0
fi

cd "$GITHUB_WORKSPACE"

# Context files (diff, PR description, thread, prompt) go in the checkout so the
# agent can read them without leaving the workspace.
rm -rf .cmd-review
mkdir -p .cmd-review
cp "$WORK/ctx/"* .cmd-review/

# The checkout is written by the PR author. Its Command Code project config
# (.commandcode/: permission allow rules, hooks, mods, skills; .mcp.json: MCP
# servers) could widen what the agent may do, so set it aside for the run and
# put it back afterwards. The files stay readable under the new names.
disabled=()
for f in .commandcode .mcp.json; do
  if [ -e "$f" ]; then
    mv "$f" "$f.cmd-review-disabled" && disabled+=("$f")
  fi
done
restore() {
  for f in "${disabled[@]+"${disabled[@]}"}"; do
    mv "$f.cmd-review-disabled" "$f"
  done
}
trap restore EXIT

# run_cmd <timeout minutes> <stdin> <stdout> <stderr> [extra cmd args...]
# Exit code 124 (or 137 if it had to be killed) means it hit the time limit.
run_cmd() {
  local minutes="$1" input="$2" out="$3" err="$4"
  shift 4
  local limit=()
  if command -v timeout >/dev/null 2>&1; then
    limit=(timeout --kill-after=20s "${minutes}m")
  fi
  "${limit[@]+"${limit[@]}"}" env -i \
    PATH="$PATH" \
    HOME="$WORK/home" \
    CI=true \
    COMMAND_CODE_API_KEY="$CMD_REVIEW_KEY" \
    "$CMD_BIN" "${args[@]}" "$@" \
    < "$input" > "$out" 2> "$err"
}

# Print text the agent influenced without letting it run workflow commands (::...).
show_log() {
  local title="$1" file="$2" token
  [ -s "$file" ] || return 0
  token="$(node -e 'console.log(require("node:crypto").randomUUID())')"
  echo "::group::$title"
  echo "::stop-commands::$token"
  cat "$file"
  echo "::$token::"
  echo "::endgroup::"
}

if ! command -v timeout >/dev/null 2>&1; then
  echo "::warning::cmd-review: 'timeout' is not installed on this runner, so timeout_minutes is not enforced."
fi

run_cmd "$MINUTES" .cmd-review/prompt.txt "$WORK/result.ndjson" "$WORK/stderr.log" --max-turns "$MAX_TURNS"
code=$?
echo "Command Code exited with code $code"
# stderr can include the model's tool progress; show it in the log for debugging.
show_log "Command Code stderr" "$WORK/stderr.log"

finish_code=""
if [ "$code" = 8 ] || [ "$code" = 124 ] || [ "$code" = 137 ]; then
  sid="$(node "$GITHUB_ACTION_PATH/scripts/session-id.mjs" "$WORK/result.ndjson")"
  if [ -n "$sid" ] && [ -s .cmd-review/finish.txt ]; then
    echo "The run was cut off; asking it to wrap up with what it has."
    run_cmd "$FINISH_MINUTES" .cmd-review/finish.txt "$WORK/finish.ndjson" "$WORK/finish-stderr.log" \
      --resume "$sid" --max-turns 3
    finish_code=$?
    echo "Wrap-up exited with code $finish_code"
    show_log "Wrap-up stderr" "$WORK/finish-stderr.log"
  else
    echo "The run was cut off and has no session to resume."
  fi
fi

# Pull the review text out of the result line and redact the key from it
# while the key is still available in this step.
CMD_EXIT_CODE="$code" FINISH_EXIT_CODE="$finish_code" node "$GITHUB_ACTION_PATH/scripts/extract.mjs"
