# cmd-review

AI code review on every pull request, plus answers to questions in PR comments, powered by [Command Code](https://commandcode.ai).

It runs in your GitHub Actions with your own Command Code API key, kept as a secret in your repo. Each review is one comment on the PR, updated on later runs.

> cmd-review is an independent project. It isn't made by or affiliated with Command Code.

## Setup

1. **Get an API key** at [commandcode.ai/studio](https://commandcode.ai/studio) → *Generate API key*.
2. **Add it as a repo secret** named `COMMAND_CODE_API_KEY` (*Settings → Secrets and variables → Actions*, or `gh secret set COMMAND_CODE_API_KEY`).
3. **Add the workflow:** copy [`examples/cmd-review.yml`](examples/cmd-review.yml) to `.github/workflows/cmd-review.yml`.

   ```yaml
   name: cmd-review
   on:
     pull_request:
       types: [opened, reopened, ready_for_review]
   permissions:
     contents: read
     pull-requests: write
     id-token: write   # lets it post as the cmd-review App
   concurrency:
     group: cmd-review-${{ github.event.pull_request.number }}
     cancel-in-progress: true
   jobs:
     review:
       if: github.actor != 'dependabot[bot]'
       runs-on: ubuntu-latest
       timeout-minutes: 15
       steps:
         - uses: actions/checkout@v4
         - uses: frzkhan/cmd-review@v1
           with:
             api_key: ${{ secrets.COMMAND_CODE_API_KEY }}
   ```

4. **Optional: install the [cmd-review App](https://github.com/apps/cmd-review)** on the repo, so comments show as **cmd-review [bot]** instead of **github-actions [bot]**. Nothing else to set up.

Open a PR to see it run.

## Ask it questions in PR comments

Use [`examples/cmd-review-with-replies.yml`](examples/cmd-review-with-replies.yml) instead of the workflow above, and merge it to your default branch (GitHub runs comment workflows from there). Then:

| You write | cmd-review does |
|---|---|
| `/review` or `@cmd-review` alone in the PR conversation | Re-runs the review |
| `@cmd-review is this safe to run twice?` in the PR conversation | Answers there |
| `@cmd-review what if this is null?` as a reply on a line of code | Answers in that thread, and can suggest a fix |

- **Only owners, members and collaborators** can trigger it, so strangers can't spend your credits.
- **Type `@cmd-review` in full.** It's plain text the workflow looks for, not a real mention, so GitHub won't autocomplete it.
- **It never pushes changes.** Apply a suggested fix with *Commit suggestion*.
- **Keep the example's job `if:`** if you write your own workflow. It skips bot comments, so cmd-review's own comments don't start runs. If you change `trigger_phrases`, change the phrases in that `if:` too.

## Inputs

| Input | Default | What it does |
|---|---|---|
| `api_key` | — | Your Command Code API key. If empty, the review is skipped with a warning. |
| `model` | account default | Model to use (`cmd --list-models`). |
| `effort` | model default | Reasoning effort, e.g. `low`, `medium`, `high`. |
| `instructions` | — | Extra rules for the reviewer. |
| `exclude` | — | Extra glob patterns (one per line) to skip. Lockfiles, build output and minified files are always skipped. |
| `max_diff_bytes` | `150000` | Skip the review when the diff is bigger than this. |
| `max_turns` | `40` | Maximum agent turns per run. |
| `timeout_minutes` | `10` | Time limit per run. Keep it at least 4 below the job's `timeout-minutes`. |
| `trigger_phrases` | `@cmd-review`, `/review` | Phrases (one per line) that make it respond to a comment. |
| `answer_on_fork_prs` | `false` | Answer comments on PRs from forks. See [security](docs/security.md). |
| `review_drafts` | `false` | Also review draft PRs. |
| `fail_on_error` | `false` | Fail the job when the review can't run. By default it only warns. |
| `github_token` | — | Your own token for reading the PR and posting. Empty means the cmd-review App's token when the App is installed, otherwise the workflow's token. |
| `app_token_url` | cmd-review's server | Token server for the cmd-review App. Set to `""` to always post as github-actions. |
| `cli_version` | pinned | Version of the `command-code` npm package. |

Output: `status` is `posted`, `skipped` or `failed`.

**If a run hits `max_turns` or `timeout_minutes`,** cmd-review asks it to wrap up and write its answer from what it has checked so far. The comment then says it was wrapped up early. If wrapping up also fails, the review comment says so and nothing half-finished is posted. Each turn's tool calls are listed in the job log under *Turns*.

**When it runs:** add `synchronize` to `types` to re-review on every push (uses more credits), or add `paths:` to only review some files. Keep it in its own job, because the action installs Node 22.

## Security

- **Your key stays in GitHub.** Only the step that runs Command Code has it, and that step has no GitHub token.
- **The agent is read-only and has no web access.** It can't edit files, run anything that changes your repo, or fetch or search the web, and the PR's own Command Code config is ignored.
- **Fork and Dependabot PRs are skipped,** because GitHub gives them no secrets.
- **The cmd-review App** only receives a short-lived GitHub token that proves which repo is running. It never sees your key, code or diff.
- **Treat reviews as advice.** A PR's author writes the code the model reads.

Details: [docs/security.md](docs/security.md).

## Costs

Reviews use your Command Code plan's credits. If you run out, the run warns and posts nothing. Runner minutes are free for public repos and come from your Actions minutes for private ones. Check that your Command Code plan allows automated use.

## Development

```bash
npm test                  # the action
cd server && npm test     # the token server
```

The action is `action.yml` plus dependency-free Node scripts in `scripts/`. The App's token server is in [`server/`](server/README.md).

## License

MIT
