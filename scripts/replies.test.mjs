import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_TRIGGERS,
  MARKER,
  REPLY_MARKER,
  buildReplyBody,
  buildReplyErrorBody,
  buildReplyPrompt,
  formatThread,
  hasTrigger,
  isAllowedAssociation,
  isBotComment,
  reviewThread,
  stripTrigger,
} from "./lib.mjs";

const T = DEFAULT_TRIGGERS;

test("hasTrigger matches standalone phrases, case-insensitively", () => {
  assert.ok(hasTrigger("@cmd-review why is this here?", T));
  assert.ok(hasTrigger("Hey @CMD-Review, thoughts?", T));
  assert.ok(hasTrigger("/review", T));
  assert.ok(hasTrigger("looks good\n/review", T));
  assert.ok(hasTrigger("(@cmd-review) ping", T));
});

test("hasTrigger ignores URLs, longer words and quoted lines", () => {
  assert.ok(!hasTrigger("see https://example.com/review for details", T));
  assert.ok(!hasTrigger("@cmd-reviewer please look", T));
  assert.ok(!hasTrigger("/reviewed already", T));
  assert.ok(!hasTrigger("> @cmd-review is this safe?\n\nYes it is.", T));
  assert.ok(!hasTrigger("", T));
  assert.ok(!hasTrigger(null, T));
});

test("stripTrigger leaves the request, or empty for a bare trigger", () => {
  assert.equal(stripTrigger("@cmd-review why is this here?", T), "why is this here?");
  assert.equal(stripTrigger("/review", T), "");
  assert.equal(stripTrigger("  @cmd-review  ", T), "");
  assert.equal(stripTrigger("> old quote\n@cmd-review is it safe?", T), "is it safe?");
});

test("isAllowedAssociation allows only write-level roles", () => {
  for (const a of ["OWNER", "MEMBER", "COLLABORATOR", "member"]) assert.ok(isAllowedAssociation(a));
  for (const a of ["CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "FIRST_TIMER", "NONE", "", undefined]) {
    assert.ok(!isAllowedAssociation(a));
  }
});

test("isBotComment catches bots and our own comments", () => {
  assert.ok(isBotComment({ user: { type: "Bot" }, body: "@cmd-review" }));
  assert.ok(isBotComment({ user: { type: "User" }, body: `${MARKER}\nreview` }));
  assert.ok(isBotComment({ user: { type: "User" }, body: `${REPLY_MARKER}\n@cmd-review x` }));
  assert.ok(!isBotComment({ user: { type: "User" }, body: "@cmd-review hi" }));
});

test("reviewThread finds the root and its replies in order", () => {
  const all = [
    { id: 1, created_at: "2026-01-01T00:00:00Z", body: "root" },
    { id: 2, in_reply_to_id: 1, created_at: "2026-01-01T00:02:00Z", body: "second" },
    { id: 3, created_at: "2026-01-01T00:01:00Z", body: "other thread" },
    { id: 4, in_reply_to_id: 1, created_at: "2026-01-01T00:01:00Z", body: "first reply" },
  ];
  const { rootId, comments } = reviewThread(all, { id: 2, in_reply_to_id: 1 });
  assert.equal(rootId, 1);
  assert.deepEqual(comments.map((c) => c.id), [1, 4, 2]);
  assert.equal(reviewThread(all, { id: 3 }).rootId, 3);
});

test("formatThread truncates long comments and long threads", () => {
  const md = formatThread([{ user: { login: "a" }, author_association: "OWNER", body: "x".repeat(50) }], { maxEach: 10 });
  assert.ok(md.includes("@a (owner)"));
  assert.ok(md.includes("(truncated)"));
  const many = Array.from({ length: 50 }, (_, i) => ({ user: { login: `u${i}` }, body: "y".repeat(100) }));
  const out = formatThread(many, { maxTotal: 500 });
  assert.ok(out.startsWith("…(earlier comments omitted)"));
  assert.ok(out.includes("@u49"));
});

test("buildReplyPrompt covers inline and conversation requests", () => {
  const inline = buildReplyPrompt({
    repo: "o/r", number: 3, requester: "dev", request: "is this null-safe?",
    inline: { path: "src/a.js", line: 12 }, files: ["src/a.js"], hasDiff: true,
  });
  assert.ok(inline.includes("`src/a.js:12`"));
  assert.ok(inline.includes("suggestion"));
  assert.ok(inline.includes("is this null-safe?"));
  assert.ok(inline.includes(".cmd-review/pr.diff"));
  const convo = buildReplyPrompt({
    repo: "o/r", number: 3, requester: "dev", request: "why?", inline: null, files: [], hasDiff: false,
  });
  assert.ok(convo.includes("pull request conversation"));
  assert.ok(convo.includes("too large"));
  assert.ok(!convo.includes("```suggestion"));
});

test("reply bodies carry the reply marker and mention the requester", () => {
  const b = buildReplyBody("Answer.", { requester: "dev", runUrl: "https://x/run", partial: true });
  assert.ok(b.startsWith(REPLY_MARKER));
  assert.ok(!b.startsWith(MARKER + "\n"));
  assert.ok(b.includes("@dev"));
  assert.ok(b.includes("turn limit"));
  const e = buildReplyErrorBody("insufficient credits", { requester: "dev", runUrl: "https://x/run" });
  assert.ok(e.startsWith(REPLY_MARKER) && e.includes("insufficient credits"));
});
