// Runs first, before any network call: decides from the event payload alone whether
// this run has anything to do. A comment without a trigger, a bot comment or a draft
// PR stops here, so no App token is minted for it.
//
// Output: status (ready|skipped).
import fs from "node:fs";
import { DEFAULT_TRIGGERS, checkEvent, parsePatterns } from "./lib.mjs";

const env = process.env;
const event = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
const triggers = parsePatterns(env.INPUT_TRIGGER_PHRASES);
if (!triggers.length) triggers.push(...DEFAULT_TRIGGERS);

const result = checkEvent({
  event,
  eventName: env.GITHUB_EVENT_NAME,
  triggers,
  hasApiKey: env.HAS_API_KEY === "true",
  reviewDrafts: env.INPUT_REVIEW_DRAFTS === "true",
});

if (result.skip) {
  console.log(`::${result.skip.level}::cmd-review skipped: ${result.skip.message}`);
  fs.appendFileSync(env.GITHUB_OUTPUT, "status=skipped\n");
} else {
  fs.appendFileSync(env.GITHUB_OUTPUT, "status=ready\n");
}
