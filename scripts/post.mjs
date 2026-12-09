// Posts the result to GitHub. Has the GitHub token but never the Command Code key.
//   review mode: one sticky comment on the PR, updated on later runs
//   reply mode:  a reply in the same thread as the comment that asked
import fs from "node:fs";
import path from "node:path";
import {
  buildCommentBody,
  buildReplyBody,
  buildReplyErrorBody,
  buildUnfinishedBody,
  describeExitCode,
  trimToVerdict,
  upsertReviewComment,
} from "./lib.mjs";

const env = process.env;
const work = path.join(env.RUNNER_TEMP, "cmd-review");
const api = env.GITHUB_API_URL || "https://api.github.com";
const server = env.GITHUB_SERVER_URL || "https://github.com";

function setOutput(name, value) {
  fs.appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

async function gh(method, url, payload) {
  return fetch(`${api}${url}`, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${env.GH_TOKEN}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "cmd-review",
      ...(payload ? { "Content-Type": "application/json" } : {}),
    },
    body: payload ? JSON.stringify(payload) : undefined,
  });
}

const ctx = JSON.parse(fs.readFileSync(path.join(work, "context.json"), "utf8"));
const { repo, number } = ctx;
const runUrl = `${server}/${repo}/actions/runs/${env.GITHUB_RUN_ID}`;

/** Post a reply in the thread the request came from. */
async function postReply(body) {
  if (ctx.reply.kind === "review_comment") {
    return gh("POST", `/repos/${repo}/pulls/${number}/comments/${ctx.reply.rootId}/replies`, { body });
  }
  return gh("POST", `/repos/${repo}/issues/${number}/comments`, { body });
}

async function fail(message, reasonForReply) {
  const strict = env.INPUT_FAIL_ON_ERROR === "true";
  console.log(`::${strict ? "error" : "warning"}::cmd-review: ${message}`);
  // Someone asked a question; don't leave them hanging.
  if (ctx.mode === "reply" && reasonForReply) {
    const r = await postReply(buildReplyErrorBody(reasonForReply, { requester: ctx.requester, runUrl }));
    if (!r.ok) console.log(`Could not post the error reply: HTTP ${r.status}`);
  }
  setOutput("status", "failed");
  process.exit(strict ? 1 : 0);
}

let status;
try {
  status = JSON.parse(fs.readFileSync(path.join(work, "status.json"), "utf8"));
} catch {
  await fail("the review step produced no result.", "the run produced no result");
}

const { exitCode, text, error, cutOff, limits = {} } = status;
// The model the run actually used, so "account default" isn't all the comment says.
const model = env.INPUT_MODEL || status.model || "";

if (cutOff && (exitCode !== 0 || !text.trim())) {
  // Cut off, and the wrap-up didn't produce an answer. Say so plainly rather than
  // posting the run's last half-finished line.
  const why =
    cutOff === "time"
      ? `it ran out of time (timeout_minutes: ${limits.timeoutMinutes})`
      : `it used all its turns (max_turns: ${limits.maxTurns})`;
  if (ctx.mode === "review") {
    const body = buildUnfinishedBody({ cutOff, ...limits, sha: ctx.headSha, runUrl });
    const r = await upsertReviewComment(gh, { repo, number, body });
    if (!r.ok) console.log(`Could not post the unfinished note: HTTP ${r.status}`);
  }
  await fail(`run did not finish: ${why}, and wrapping up didn't produce an answer.`, `${why} without finishing`);
}
if (exitCode !== 0) {
  const why = describeExitCode(exitCode);
  // The error text from the CLI is only logged, never posted.
  await fail(`run did not complete (${why})${error ? `: ${error}` : ""}. Nothing was posted.`, why);
}
if (!text.trim()) await fail("the model returned an empty answer. Nothing was posted.", "the model returned an empty answer");

let res;
if (ctx.mode === "reply") {
  res = await postReply(buildReplyBody(text, { requester: ctx.requester, model, runUrl, cutOff }));
} else {
  const body = buildCommentBody(trimToVerdict(text), { sha: ctx.headSha, model, runUrl, cutOff });

  // Repeat runs update the earlier review instead of stacking new ones.
  res = await upsertReviewComment(gh, { repo, number, body });
}

if (!res.ok) {
  const detail = await res.text();
  const hint =
    res.status !== 403
      ? ""
      : env.TOKEN_SOURCE === "app"
        ? " Accept the cmd-review App's requested permissions (Issues and Pull requests: write) in the repo's Settings → GitHub Apps."
        : " Give the workflow `permissions: pull-requests: write` (and `issues: write` for comment replies).";
  await fail(`could not post to GitHub: HTTP ${res.status} ${detail}.${hint}`);
}

const posted = await res.json();
console.log(`Posted: ${posted.html_url}`);
setOutput("status", "posted");
