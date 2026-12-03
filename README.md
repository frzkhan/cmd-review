# cmd-review

AI code review on every pull request, plus answers to questions in PR comments, powered by [Command Code](https://commandcode.ai).

It runs in **your** GitHub Actions with **your** Command Code API key, stored as a secret in **your** repo. The key never leaves GitHub, and there is no server in between.

Each review is posted as one comment on the PR. Later runs update that comment instead of adding new ones.

> cmd-review is an independent project. It isn't made by or affiliated with Command Code.

## Setup (2 minutes)

1. **Get an API key** in Command Code Studio: [commandcode.ai/studio](https://commandcode.ai/studio) → *Generate API key*.

2. **Add it to your repo as a secret** named `COMMAND_CODE_API_KEY`, either under *Settings → Secrets and variables → Actions*, or with the GitHub CLI:

   ```bash
   gh secret set COMMAND_CODE_API_KEY
   ```

3. **Add the workflow.** Copy [`examples/cmd-review.yml`](examples/cmd-review.yml) to `.github/workflows/cmd-review.yml`:

   ```yaml
   name: cmd-review
   on:
     pull_request:
       types: [opened, reopened, ready_for_review]
   permissions:
     contents: read
     pull-requests: write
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

Open a PR to see it run. To turn it off, disable the workflow under the *Actions* tab or delete the file.

## Ask it questions in PR comments

To also have cmd-review answer comments, use [`examples/cmd-review-with-replies.yml`](examples/cmd-review-with-replies.yml) instead. It adds the `issue_comment` and `pull_request_review_comment` triggers and the `issues: write` permission.

Then, on any PR:

| You write | cmd-review does |
|---|---|
| `/review` or `@cmd-review` alone in the PR conversation | Re-runs the full review and updates the review comment |
| `@cmd-review is this migration safe to run twice?` in the PR conversation | Answers in the conversation |
| `@cmd-review what happens if this is null?` as a reply on a line of code | Answers in that same code thread, and can propose a fix as a GitHub suggestion |
| `@cmd-review` alone on a line of code | Reviews that bit of code |

It reacts 👀 to your comment when it starts. It reads the PR's code, the diff and the earlier comments in the thread.

Things to know:
- **Who can trigger it:** only the repo's owners, org members and collaborators. Anyone else's comment is ignored, so strangers can't spend your credits.
- **It doesn't push changes.** It's read-only and can only suggest code. Click *Commit suggestion* on a suggestion to apply it.
- **The trigger is plain text, not a real @mention.** There's no `@cmd-review` GitHub account, so GitHub won't autocomplete it or notify anyone. Change the phrases with the `trigger_phrases` input.
- **Answers are posted as `github-actions[bot]`.** Comments made with the workflow's token don't trigger workflows, so replies can't loop.
- **Merge the workflow first.** GitHub runs `issue_comment` workflows from the default branch, so comment replies only work once the workflow file is on `main`.
- **Changing the trigger phrases:** the example workflow's job-level `if:` checks for `@cmd-review` and `/review` so most comments don't start a runner. If you change `trigger_phrases`, change that `if:` too.
- **Fork PRs aren't answered** unless you set `answer_on_fork_prs: true`. See Security.
- **Only trusted comments are shown to the agent.** The conversation it reads includes comments from owners, members and collaborators only, plus cmd-review's own earlier posts.

## Inputs

| Input | Default | What it does |
|---|---|---|
| `api_key` | — | Your Command Code API key. If empty, the review is skipped with a warning. |
| `model` | account default | Model to review with (`cmd --list-models`). |
| `effort` | model default | Reasoning effort, e.g. `low`, `medium`, `high`. |
| `instructions` | — | Extra rules appended to the review prompt. |
| `exclude` | — | Extra glob patterns (one per line) to leave out. Lockfiles, `dist/`, `build/`, `vendor/`, minified files and source maps are always excluded. |
| `max_diff_bytes` | `150000` | Skips the review when the diff is bigger than this, to protect your credits. |
| `max_turns` | `40` | Maximum agent turns per review. |
| `trigger_phrases` | `@cmd-review`, `/review` | Phrases (one per line) that make it respond to a PR comment. |
| `answer_on_fork_prs` | `false` | Answer comments on PRs from forks. Off by default, see Security. |
| `review_drafts` | `false` | Also review draft PRs. |
| `fail_on_error` | `false` | Fail the job when the review can't run (bad key, no credits, rate limit). By default it only warns. |
| `github_token` | `github.token` | Token used to read the diff and post the comment. |
| `cli_version` | pinned | Version of the `command-code` npm package to install. |

Output: `status` is `posted`, `skipped`, or `failed`.

## Choosing when it runs

- **Once per PR** (the default above): `types: [opened, reopened, ready_for_review]`.
- **On every push:** add `synchronize`. Costs more credits.
- **Only some paths:** add `paths:` under `pull_request:`.

Run it in its own job, as in the example. The action installs Node 22, which could change the Node version for other steps in the same job.

## Security

- **Key scope.** Only the step that runs Command Code gets the key. Command Code runs with a minimal environment that contains no GitHub tokens. The posting step has the GitHub token but not the key.
- **Read-only agent.** Command Code runs headless with `--permission-mode dont-ask`. According to Command Code's docs, that blocks file edits and writes, allows only read-only shell commands, and denies reads outside the repo checkout. cmd-review hasn't independently verified this.
- **The PR's own Command Code config is ignored.** While the review runs, the checkout's `.commandcode/` folder (permission rules, hooks, mods, skills) and `.mcp.json` are renamed, so a PR can't use them to give the agent more access. The checkout is also never marked as trusted, and `--safe-mode` and `--no-skills` are passed.
- **Prompt injection.** The PR's diff, description and files are written by the PR author. The prompt tells the model to treat them as data, and the key is redacted from the output before anything is posted. A hostile PR can still make the review useless, so treat the review as advice.
- **Dependabot.** Dependabot PRs don't get Actions secrets either. The example workflow skips them with `if: github.actor != 'dependabot[bot]'`.
- **Forks.** GitHub doesn't give secrets to workflows triggered by pull requests from forks, so those PRs are skipped. Don't switch to `pull_request_target` to get around this: that would run fork code with access to your key.
- **Comments on fork PRs.** `issue_comment` workflows get your secrets even on PRs from forks (inline review comments on fork PRs don't). cmd-review has three safeguards here:
  - It only responds to owners, members and collaborators.
  - It doesn't answer on fork PRs at all unless you set `answer_on_fork_prs: true`. With that on, the agent reads code written outside your repo while holding your key.
  - Comments from anyone else in the thread are left out of what the agent reads.

  When it does answer, it checks out the PR's code, which it only reads and never builds or runs. The `command-code` CLI is installed from outside the checkout, so a PR's `.npmrc` can't swap the package.
- **Pin the action.** For the strictest setup, pin to a commit SHA (`frzkhan/cmd-review@<sha>`) rather than `@v1`, so the code that handles your key can't change under you.
- **Who can read the key.** Anyone with write access to your repo can write a workflow that reads its secrets. This is true of every GitHub secret, not something specific to cmd-review.

## Costs

- **AI usage** comes out of your Command Code plan's credits and usage windows. If you run out, the run warns (exit code 10 for credits, 5 for rate limits) and posts nothing.
- **Runner minutes** are billed by GitHub: free for public repos, and taken from your Actions minutes for private ones.

Check that your Command Code plan allows automated use.

## Development

```bash
npm test
```

The action is a composite action (`action.yml`) plus dependency-free Node scripts in `scripts/`.

## License

MIT
