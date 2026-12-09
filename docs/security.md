# cmd-review security

How cmd-review keeps your Command Code API key and your repo safe, and what it can't protect against.

## The API key

- **Only one step gets the key:** the step that runs Command Code. Command Code itself runs with a minimal environment that contains no GitHub tokens. The steps that read the PR and post comments have the GitHub token but not the key.
- **The key is redacted** from the model's output before anything is posted.
- **Anyone with write access to your repo** can write a workflow that reads its secrets. That's true of every GitHub secret, not something specific to cmd-review.

## The agent

- **Read-only.** Command Code runs headless with `--permission-mode dont-ask`, which blocks file edits, writes and every shell command (tested: even `cat` is refused). According to Command Code's docs it also denies reads outside the repo checkout; cmd-review hasn't independently verified that part.
- **No web access.** `dont-ask` on its own still lets the agent use `web_fetch` and `web_search`, so a prompt injection in a PR could make it send repo content to any URL. cmd-review writes deny rules into the run's temporary Command Code settings that block `web_fetch`, `web_search`, `search_tools`, artifact publishing, `codemode` and MCP tools. Tested with Command Code 1.96.1: those calls are refused, also inside subagents, while `read_file`, `grep`, `glob` and `read_directory` still work. The `agent` tool can't be denied (Command Code always allows it), but the subagents it starts get the same rules. The model's own requests still go to Command Code's API, as they must.
- **Sessions stay on the runner.** Command Code keeps the run's conversation in a temporary home folder on the runner, so a run cut off by `max_turns` or `timeout_minutes` can be resumed once to write its answer. That folder is deleted with the runner.
- **The job log shows each turn's tool calls** (file paths and search patterns, not file contents), with the key redacted and GitHub workflow commands switched off while they print. On a public repo, anyone can read that log.
- **The PR's own Command Code config is ignored.** While the review runs, the checkout's `.commandcode/` folder (permission rules, hooks, mods, skills) and `.mcp.json` are renamed, so a PR can't use them to give the agent more access. The checkout is never marked as trusted, and `--safe-mode` and `--no-skills` are passed.
- **Prompt injection.** The PR's diff, description and files are written by the PR author. The prompt tells the model to treat them as data, but a hostile PR can still make the review useless. Treat the review as advice.
- **The CLI can't be swapped by a PR.** The `command-code` package is installed from outside the checkout, so a PR's `.npmrc` can't redirect it.

## Forks, Dependabot and comments

- **Fork PRs** get no secrets on `pull_request` runs, so they're skipped. Don't switch to `pull_request_target` to get around this: that would run fork code with access to your key.
- **Dependabot PRs** get no secrets either. The example workflows skip them with `if: github.actor != 'dependabot[bot]'`.
- **Comments on fork PRs** are different: `issue_comment` runs get your secrets even on fork PRs (inline review comments on fork PRs don't). cmd-review has three safeguards:
  - It only responds to owners, members and collaborators.
  - It doesn't answer on fork PRs unless you set `answer_on_fork_prs: true`. With that on, the agent reads code written outside your repo while holding your key. It only reads that code, never builds or runs it.
  - Comments from anyone else in the thread are left out of what the agent reads.

## The cmd-review App and its token server

Only used when the [cmd-review App](https://github.com/apps/cmd-review) is installed and the workflow has `id-token: write`.

- The action asks GitHub for a short-lived OIDC token that proves which repo and workflow is running, and sends only that to the token server.
- The server checks GitHub's signature on it and returns an App token that works on that one repo for about an hour, with contents read, and issues and pull requests write.
- The server never receives your API key, your code or your diff.
- Whoever runs the server could post to repos where the App is installed. Only install the App if you trust it, or pass your own `github_token` instead.

The server's code is in [`server/`](../server/README.md).

## Pin the action

For the strictest setup, pin to a commit SHA (`frzkhan/cmd-review@<sha>`) rather than `@v1`, so the code that handles your key can't change under you.
