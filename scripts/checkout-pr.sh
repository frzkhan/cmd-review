#!/usr/bin/env bash
# issue_comment workflows run on the default branch. Switch the checkout to the
# PR's head so the agent reads the PR's code. The code is only read, never built
# or run, and the PR's Command Code config is set aside by review.sh.
set -euo pipefail

cd "$GITHUB_WORKSPACE"
if ! git rev-parse --git-dir >/dev/null 2>&1; then
  echo "::warning::cmd-review: no git checkout found. Add actions/checkout before cmd-review; answering from the diff only."
  exit 0
fi

git fetch --no-tags --depth=1 origin "+refs/pull/${PR_NUMBER}/head:refs/remotes/origin/cmd-review-pr"
git checkout --detach --force refs/remotes/origin/cmd-review-pr
echo "Checked out PR #${PR_NUMBER} at $(git rev-parse --short HEAD)"
