import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_EXCLUDES,
  MARKER,
  MAX_COMMENT_CHARS,
  buildCommentBody,
  buildPrompt,
  describeExitCode,
  filterDiff,
  globToRegExp,
  parsePatterns,
  parseResult,
  redact,
  splitDiff,
  upsertReviewComment,
} from "./lib.mjs";

const DIFF = `diff --git a/src/app.js b/src/app.js
index 1111111..2222222 100644
--- a/src/app.js
+++ b/src/app.js
@@ -1,2 +1,3 @@
 const a = 1;
+const b = 2;
 module.exports = a;
diff --git a/package-lock.json b/package-lock.json
index 3333333..4444444 100644
--- a/package-lock.json
+++ b/package-lock.json
@@ -1 +1 @@
-{"v":1}
+{"v":2}
diff --git a/old.txt b/old.txt
deleted file mode 100644
index 5555555..0000000
--- a/old.txt
+++ /dev/null
@@ -1 +0,0 @@
-bye
diff --git a/web/dist/bundle.js b/web/dist/bundle.js
new file mode 100644
index 0000000..6666666
--- /dev/null
+++ b/web/dist/bundle.js
@@ -0,0 +1 @@
+x
`;

test("globToRegExp handles **, * and ?", () => {
  assert.ok(globToRegExp("**/package-lock.json").test("package-lock.json"));
  assert.ok(globToRegExp("**/package-lock.json").test("apps/web/package-lock.json"));
  assert.ok(globToRegExp("**/dist/**").test("web/dist/bundle.js"));
  assert.ok(globToRegExp("**/dist/**").test("dist/a/b.js"));
  assert.ok(globToRegExp("*.md").test("README.md"));
  assert.ok(!globToRegExp("*.md").test("docs/README.md"));
  assert.ok(globToRegExp("docs/**").test("docs/a/b.md"));
  assert.ok(globToRegExp("file?.ts").test("file1.ts"));
  assert.ok(!globToRegExp("src/*.js").test("src/a.jsx"));
  assert.ok(globToRegExp("./src/*.js").test("src/a.js"));
  // Regex metacharacters in the glob are literal.
  assert.ok(globToRegExp("a+b.(x).js").test("a+b.(x).js"));
  assert.ok(!globToRegExp("a.js").test("abjs"));
});

test("parsePatterns drops blanks and comments", () => {
  assert.deepEqual(parsePatterns("  a/**\n\n# note\nb.js\r\n"), ["a/**", "b.js"]);
  assert.deepEqual(parsePatterns(""), []);
  assert.deepEqual(parsePatterns(undefined), []);
});

test("splitDiff finds paths, including deleted and new files", () => {
  assert.deepEqual(
    splitDiff(DIFF).map((f) => f.path),
    ["src/app.js", "package-lock.json", "old.txt", "web/dist/bundle.js"],
  );
});

test("filterDiff removes excluded files and keeps the rest intact", () => {
  const { diff, kept, excluded } = filterDiff(DIFF, DEFAULT_EXCLUDES);
  assert.deepEqual(kept, ["src/app.js", "old.txt"]);
  assert.deepEqual(excluded, ["package-lock.json", "web/dist/bundle.js"]);
  assert.ok(diff.includes("+const b = 2;"));
  assert.ok(diff.includes("-bye"));
  assert.ok(!diff.includes("package-lock"));
  assert.ok(!diff.includes("bundle.js"));
});

test("parseResult returns the last result line and ignores noise", () => {
  const nd = [
    '{"type":"event","event":{"type":"tool_running","toolName":"read_file"}}',
    "not json",
    '{"type":"result","subtype":"success","finalText":"**Verdict:** ok","usage":{}}',
    "",
  ].join("\n");
  assert.equal(parseResult(nd).finalText, "**Verdict:** ok");
  assert.equal(parseResult(""), null);
  assert.equal(parseResult('{"type":"event"}'), null);
});

test("parseResult reads the real unauthenticated error line", () => {
  const nd =
    '{"type":"result","subtype":"error","usage":{"inputTokens":0},"durationMs":0,"finalText":"","error":"Error: Not authenticated."}\n';
  const r = parseResult(nd);
  assert.equal(r.subtype, "error");
  assert.equal(r.finalText, "");
});

test("redact removes secrets but ignores short or empty values", () => {
  const key = "cc_live_abcdef123456";
  assert.equal(redact(`key=${key} again ${key}`, [key]), "key=*** again ***");
  assert.equal(redact("abc", ["", undefined, "abc"]), "abc");
});

test("buildCommentBody starts with the marker and stays under the limit", () => {
  const body = buildCommentBody("**Verdict:** fine", { sha: "abcdef1234567", model: "", runUrl: "https://x/run" });
  assert.ok(body.startsWith(MARKER));
  assert.ok(body.includes("`abcdef1`"));
  assert.ok(body.includes("account default"));
  assert.ok(!body.includes("turn limit"));
  const huge = buildCommentBody("x".repeat(100000), { partial: true });
  assert.ok(huge.length <= MAX_COMMENT_CHARS + 100);
  assert.ok(huge.includes("truncated"));
  assert.ok(huge.includes("turn limit"));
});

test("buildPrompt includes files, exclusions and owner instructions", () => {
  const p = buildPrompt({
    repo: "o/r",
    number: 7,
    files: ["src/a.js"],
    excluded: ["package-lock.json"],
    instructions: "Flag any raw SQL.",
  });
  assert.ok(p.includes("pull request #7 in o/r"));
  assert.ok(p.includes("src/a.js"));
  assert.ok(p.includes("package-lock.json"));
  assert.ok(p.includes("Flag any raw SQL."));
  assert.ok(!buildPrompt({ repo: "o/r", number: 1, files: [], excluded: [], instructions: "" }).includes("Extra instructions"));
});

test("describeExitCode covers documented codes", () => {
  assert.match(describeExitCode(10), /credits/);
  assert.match(describeExitCode(3), /COMMAND_CODE_API_KEY/);
  assert.equal(describeExitCode(42), "exit code 42");
});

test("upsertReviewComment edits the newest comment this identity can edit", async () => {
  const comments = [
    { id: 1, body: `${MARKER}\nold`, user: { type: "Bot", login: "github-actions[bot]" } },
    { id: 2, body: "unrelated", user: { type: "User" } },
    { id: 5, body: `${MARKER}\nnewer`, user: { type: "Bot", login: "cmd-review[bot]" } },
    { id: 3, body: `${MARKER}\nquoted by a person`, user: { type: "User" } },
  ];
  const fakeGh = (editable) => {
    const calls = [];
    const gh = async (method, url) => {
      calls.push(`${method} ${url}`);
      if (method === "GET") return new Response(JSON.stringify(comments));
      if (method === "PATCH") return new Response("{}", { status: editable.some((id) => url.endsWith(`/comments/${id}`)) ? 200 : 403 });
      return new Response("{}", { status: 201 });
    };
    return { gh, calls };
  };
  const args = { repo: "o/r", number: 9, body: "x" };

  // The App's own (newest) comment is edited.
  let f = fakeGh([5]);
  assert.equal((await upsertReviewComment(f.gh, args)).status, 200);
  assert.deepEqual(f.calls.slice(1), ["PATCH /repos/o/r/issues/comments/5"]);

  // Running as github-actions: the App's comment is refused, the older one is edited.
  f = fakeGh([1]);
  assert.equal((await upsertReviewComment(f.gh, args)).status, 200);
  assert.deepEqual(f.calls.slice(1), ["PATCH /repos/o/r/issues/comments/5", "PATCH /repos/o/r/issues/comments/1"]);

  // Nothing editable: bots tried first, then a fresh comment is posted.
  f = fakeGh([]);
  assert.equal((await upsertReviewComment(f.gh, args)).status, 201);
  assert.deepEqual(f.calls.slice(1), [
    "PATCH /repos/o/r/issues/comments/5",
    "PATCH /repos/o/r/issues/comments/1",
    "PATCH /repos/o/r/issues/comments/3",
    "POST /repos/o/r/issues/9/comments",
  ]);
});
