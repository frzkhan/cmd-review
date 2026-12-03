// Decides what to do for this event, fetches the PR diff and context, and
// writes the prompt and context files for the later steps.
//
// Modes:
//   review  - pull_request event, or a trigger comment with no other text ("/review")
//   reply   - a trigger comment with a question or request ("@cmd-review why ...?")
//
// Outputs: status (ready|skipped|failed), checkout (true|false), pr_number.
// Files (in $RUNNER_TEMP/cmd-review/ctx): prompt.txt, pr.diff, pr.md, thread.md
// and $RUNNER_TEMP/cmd-review/context.json for the post step.
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_EXCLUDES,
  DEFAULT_TRIGGERS,
  REPLY_MARKER,
  buildPrompt,
  buildReplyPrompt,
  filterDiff,
  formatThread,
  hasTrigger,
  isAllowedAssociation,
  isBotComment,
  parsePatterns,
  reviewThread,
  stripTrigger,
} from "./lib.mjs";

const env = process.env;
const api = env.GITHUB_API_URL || "https://api.github.com";
const work = path.join(env.RUNNER_TEMP, "cmd-review");
const ctxDir = path.join(work, "ctx");

function setOutput(name, value) {
  fs.appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

function skip(message, level = "notice") {
  console.log(`::${level}::cmd-review skipped: ${message}`);
  setOutput("status", "skipped");
  process.exit(0);
}

function failNow(message) {
  console.log(`::error::cmd-review: ${message}`);
  setOutput("status", "failed");
  process.exit(1);
}

/** Skip, but tell the person who asked, so they aren't left with 👀 and silence. */
async function skipWithReply(message) {
  if (comment && number) {
    const body = `${REPLY_MARKER}\n@${comment.user.login}, cmd-review skipped this: ${message}\n`;
    const url =
      eventName === "pull_request_review_comment"
        ? `/repos/${repo}/pulls/${number}/comments/${comment.in_reply_to_id || comment.id}/replies`
        : `/repos/${repo}/issues/${number}/comments`;
    const r = await gh(url, { method: "POST", body: { body } });
    if (!r.ok) console.log(`Could not post the skip reply: HTTP ${r.status}`);
  }
  skip(message);
}

async function gh(url, { accept = "application/vnd.github+json", method = "GET", body } = {}) {
  return fetch(url.startsWith("http") ? url : `${api}${url}`, {
    method,
    headers: {
      Accept: accept,
      Authorization: `Bearer ${env.GH_TOKEN}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "cmd-review",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function ghJSON(url) {
  const res = await gh(url);
  if (!res.ok) failNow(`GitHub API ${url} returned HTTP ${res.status}: ${await res.text()}`);
  return res.json();
}

/** Fetch up to `maxPages` pages of a list endpoint. */
async function ghList(url, maxPages = 10) {
  const all = [];
  for (let page = 1; page <= maxPages; page++) {
    const sep = url.includes("?") ? "&" : "?";
    const items = await ghJSON(`${url}${sep}per_page=100&page=${page}`);
    all.push(...items);
    if (items.length < 100) break;
  }
  return all;
}

// ---------------------------------------------------------------------------
// Work out the mode from the event.
// ---------------------------------------------------------------------------

const event = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
const eventName = env.GITHUB_EVENT_NAME;
const repo = event.repository.full_name;
const triggers = parsePatterns(env.INPUT_TRIGGER_PHRASES);
if (!triggers.length) triggers.push(...DEFAULT_TRIGGERS);

let mode;
let comment = null;
let number;

if (eventName === "pull_request") {
  mode = "review";
  number = event.pull_request.number;
} else if (eventName === "issue_comment" || eventName === "pull_request_review_comment") {
  comment = event.comment;
  if (eventName === "issue_comment" && !event.issue?.pull_request) skip("the comment is on an issue, not a pull request.");
  if (event.action !== "created") skip(`comment was ${event.action}; only new comments are answered.`);
  if (isBotComment(comment)) skip("the comment was written by a bot.");
  if (!hasTrigger(comment.body, triggers)) skip(`the comment doesn't contain a trigger (${triggers.join(", ")}).`);
  if (!isAllowedAssociation(comment.author_association)) {
    skip(
      `@${comment.user?.login} is not an owner, member or collaborator of this repo (association: ${comment.author_association}).`,
      "warning",
    );
  }
  number = eventName === "issue_comment" ? event.issue.number : event.pull_request.number;
  const request = stripTrigger(comment.body, triggers);
  // "/review" on its own in the conversation re-runs the full review.
  mode = eventName === "issue_comment" && !request ? "review" : "reply";
} else {
  skip(`unsupported event "${eventName}". Use pull_request, issue_comment or pull_request_review_comment.`, "warning");
}

if (env.HAS_API_KEY !== "true") {
  skip(
    "no api_key. Add a COMMAND_CODE_API_KEY repository secret. (Pull requests from forks and from Dependabot never receive secrets.)",
    "warning",
  );
}

// The event payload of issue_comment has no PR details; fetch them for every mode.
const pr = eventName === "pull_request" ? event.pull_request : await ghJSON(`/repos/${repo}/pulls/${number}`);

if (eventName === "pull_request" && pr.draft && env.INPUT_REVIEW_DRAFTS !== "true") skip("pull request is a draft.");

// issue_comment runs get the repo's secrets even when the PR comes from a fork, and the
// agent would then read code written by someone outside the repo while holding the key.
const isFork = pr.head?.repo?.full_name !== repo;
if (comment && isFork && env.INPUT_ANSWER_ON_FORK_PRS !== "true") {
  await skipWithReply(
    "this pull request comes from a fork, and cmd-review doesn't read fork code while holding the API key. A maintainer can set `answer_on_fork_prs: true` to allow it.",
  );
}

// Let the requester know it's on the way.
if (comment) {
  const reactUrl =
    eventName === "issue_comment"
      ? `/repos/${repo}/issues/comments/${comment.id}/reactions`
      : `/repos/${repo}/pulls/comments/${comment.id}/reactions`;
  const r = await gh(reactUrl, { method: "POST", body: { content: "eyes" } });
  if (!r.ok) console.log(`Could not add a reaction (HTTP ${r.status}); continuing.`);
}

// ---------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------

const maxBytes = Number(env.INPUT_MAX_DIFF_BYTES) || 150000;
const diffRes = await gh(`/repos/${repo}/pulls/${number}`, { accept: "application/vnd.github.diff" });
let diff = "";
let kept = [];
let excluded = [];
let diffProblem = null;
if (diffRes.ok) {
  const patterns = [...DEFAULT_EXCLUDES, ...parsePatterns(env.INPUT_EXCLUDE)];
  ({ diff, kept, excluded } = filterDiff(await diffRes.text(), patterns));
  const bytes = Buffer.byteLength(diff);
  if (bytes > maxBytes) diffProblem = `the diff is ${bytes} bytes, over max_diff_bytes (${maxBytes})`;
} else if (diffRes.status === 406) {
  diffProblem = "the diff is too large for GitHub to return";
} else {
  failNow(`could not fetch the PR diff: HTTP ${diffRes.status} ${await diffRes.text()}`);
}

if (mode === "review") {
  const why = diffProblem
    ? `${diffProblem}. Raise max_diff_bytes or add exclude patterns.`
    : !kept.length
      ? "no reviewable files changed (everything matched the exclude list)."
      : null;
  if (why) await skipWithReply(why);
}
// A reply can still be useful without the diff: the agent reads the files instead.
if (diffProblem) {
  console.log(`Answering without the diff: ${diffProblem}.`);
  diff = "";
}

/**
 * Keep only comments by owners, members and collaborators, plus cmd-review's own posts.
 * Anyone can comment on a public PR; their text must not reach an agent that holds the key.
 */
function trustedOnly(comments) {
  return comments.filter(
    (c) =>
      isAllowedAssociation(c.author_association) ||
      (c.user?.type === "Bot" && /^<!-- cmd-review/.test(c.body || "")),
  );
}

function omittedNote(n) {
  return n > 0 ? `\n_(${n} comment(s) from people outside the repo's collaborators were left out.)_\n` : "";
}

// ---------------------------------------------------------------------------
// Write the context files
// ---------------------------------------------------------------------------

fs.rmSync(ctxDir, { recursive: true, force: true });
fs.mkdirSync(ctxDir, { recursive: true });
if (diff) fs.writeFileSync(path.join(ctxDir, "pr.diff"), diff);
fs.writeFileSync(path.join(ctxDir, "pr.md"), `# ${pr.title || ""}\n\n${pr.body || "(no description)"}\n`);

const context = { mode, repo, number, headSha: pr.head.sha, eventName };

if (mode === "review") {
  fs.writeFileSync(
    path.join(ctxDir, "prompt.txt"),
    buildPrompt({ repo, number, files: kept, excluded, instructions: env.INPUT_INSTRUCTIONS }),
  );
  console.log(`Reviewing PR #${number}: ${kept.length} file(s), excluded ${excluded.length}.`);
} else {
  const requester = comment.user.login;
  // A bare trigger on an inline comment means "review this bit of code".
  const request =
    stripTrigger(comment.body, triggers) ||
    "Review the code this comment is attached to and report any real problems, or say it looks fine.";
  let inline = null;
  let threadMd;
  if (eventName === "pull_request_review_comment") {
    const all = await ghList(`/repos/${repo}/pulls/${number}/comments`);
    const { rootId, comments: whole } = reviewThread(all, comment);
    const root = whole.find((c) => c.id === rootId) || comment;
    const comments = trustedOnly(whole);
    inline = { path: comment.path, line: comment.line || comment.original_line || null };
    threadMd =
      `## Diff hunk for \`${root.path}\`\n\n\`\`\`diff\n${root.diff_hunk || ""}\n\`\`\`\n\n## Thread\n\n` +
      formatThread(comments.length ? comments : [comment]) +
      omittedNote(whole.length - comments.length);
    context.reply = { kind: "review_comment", rootId };
  } else {
    const all = await ghList(`/repos/${repo}/issues/${number}/comments`);
    // The last 30 comments, up to and including the one that asked.
    const upTo = all.filter((c) => c.id <= comment.id).slice(-30);
    const trusted = trustedOnly(upTo);
    threadMd = formatThread(trusted.length ? trusted : [comment]) + omittedNote(upTo.length - trusted.length);
    context.reply = { kind: "issue_comment" };
  }
  context.requester = requester;
  fs.writeFileSync(path.join(ctxDir, "thread.md"), threadMd);

  let prompt = buildReplyPrompt({
    repo,
    number,
    requester,
    request,
    inline,
    files: kept,
    hasDiff: Boolean(diff),
  });
  if (env.INPUT_INSTRUCTIONS && env.INPUT_INSTRUCTIONS.trim()) {
    prompt += `\n## Extra instructions from the repository owner\n\n${env.INPUT_INSTRUCTIONS.trim()}\n`;
  }
  fs.writeFileSync(path.join(ctxDir, "prompt.txt"), prompt);
  console.log(`Answering @${requester} on PR #${number}${inline ? ` (${inline.path})` : ""}.`);
}

fs.writeFileSync(path.join(work, "context.json"), JSON.stringify(context));

// issue_comment runs on the default branch, so the PR's code has to be checked out.
// pull_request and pull_request_review_comment already check out the PR's merge ref.
setOutput("checkout", eventName === "issue_comment" ? "true" : "false");
setOutput("pr_number", String(number));
setOutput("status", "ready");
