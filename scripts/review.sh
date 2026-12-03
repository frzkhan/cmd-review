#!/usr/bin/env bash
# Runs Command Code headlessly over the prepared diff.
# The API key is only in this step's environment. The agent process gets a
# minimal environment (no GitHub tokens) and runs read-only:
#   - headless mode blocks file edits, writes and shell commands
#   - dont-ask denies anything not already allowed, including reads outside the workspace
#   - no --trust, so hooks and MCP servers from the PR's checkout are not loaded
#   - --safe-mode / --no-skills, so no mods or skills from the checkout are loaded
set -uo pipefail

WORK="$RUNNER_TEMP/cmd-review"
mkdir -p "$WORK/home"

args=(-p --output-format json --skip-onboarding --no-session --no-auto-update
      --permission-mode dont-ask --safe-mode --no-skills
      --max-turns "${INPUT_MAX_TURNS:-40}")
[ -n "${INPUT_MODEL:-}" ] && args+=(-m "$INPUT_MODEL")
[ -n "${INPUT_EFFORT:-}" ] && args+=(--effort "$INPUT_EFFORT")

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

env -i \
  PATH="$PATH" \
  HOME="$WORK/home" \
  CI=true \
  COMMAND_CODE_API_KEY="$CMD_REVIEW_KEY" \
  "$CMD_BIN" "${args[@]}" \
  < .cmd-review/prompt.txt \
  > "$WORK/result.ndjson" \
  2> "$WORK/stderr.log"
code=$?

echo "Command Code exited with code $code"
# stderr can include the model's tool progress; show it in the log for debugging.
if [ -s "$WORK/stderr.log" ]; then
  echo "::group::Command Code stderr"
  cat "$WORK/stderr.log"
  echo "::endgroup::"
fi

# Pull the review text out of the result line and redact the key from it
# while the key is still available in this step.
CMD_EXIT_CODE="$code" node "$GITHUB_ACTION_PATH/scripts/extract.mjs"
