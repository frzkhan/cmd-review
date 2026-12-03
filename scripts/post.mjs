// Posts the result to GitHub. Has the GitHub token but never the Command Code key.
//   review mode: one sticky comment on the PR, updated on later runs
//   reply mode:  a reply in the same thread as the comment that asked
import fs from "node:fs";
import path from "node:path";
import {
  MARKER,
  buildCommentBody,
  buildReplyBody,
  buildReplyErrorBody,
  describeExitCode,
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

const { exitCode, text, error } = status;
const partial = exitCode === 8;

if (exitCode !== 0 && !(partial && text.trim())) {
  const why = describeExitCode(exitCode);
  // The error text from the CLI is only logged, never posted.
  await fail(`run did not complete (${why})${error ? `: ${error}` : ""}. Nothing was posted.`, why);
}
if (!text.trim()) await fail("the model returned an empty answer. Nothing was posted.", "the model returned an empty answer");

let res;
if (ctx.mode === "reply") {
  res = await postReply(buildReplyBody(text, { requester: ctx.requester, model: env.INPUT_MODEL, runUrl, partial }));
} else {
  const body = buildCommentBody(text, { sha: ctx.headSha, model: env.INPUT_MODEL, runUrl, partial });

  // Find our earlier review so repeat runs update it instead of stacking new ones.
  let existing = null;
  for (let page = 1; page <= 20 && !existing; page++) {
    const r = await gh("GET", `/repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`);
    if (!r.ok) break;
    const comments = await r.json();
    existing = comments.find((c) => typeof c.body === "string" && c.body.startsWith(MARKER)) || null;
    if (comments.length < 100) break;
  }

  if (existing) {
    res = await gh("PATCH", `/repos/${repo}/issues/comments/${existing.id}`, { body });
    // A comment by someone else that happens to start with the marker can't be edited; post fresh instead.
    if (!res.ok) res = await gh("POST", `/repos/${repo}/issues/${number}/comments`, { body });
  } else {
    res = await gh("POST", `/repos/${repo}/issues/${number}/comments`, { body });
  }
}

if (!res.ok) {
  const detail = await res.text();
  const hint = res.status === 403 ? " Give the workflow `permissions: pull-requests: write` (and `issues: write` for comment replies)." : "";
  await fail(`could not post to GitHub: HTTP ${res.status} ${detail}.${hint}`);
}

const posted = await res.json();
console.log(`Posted: ${posted.html_url}`);
setOutput("status", "posted");
