// Runs in the review step, which is the only step that has the API key.
// Reads Command Code's NDJSON output and writes status.json with the
// review text, with the key redacted, for the post step.
import fs from "node:fs";
import path from "node:path";
import { parseResult, redact } from "./lib.mjs";

const work = path.join(process.env.RUNNER_TEMP, "cmd-review");
const exitCode = Number(process.env.CMD_EXIT_CODE);

let ndjson = "";
try {
  ndjson = fs.readFileSync(path.join(work, "result.ndjson"), "utf8");
} catch {
  // No output at all; handled below.
}

const result = parseResult(ndjson);
const secrets = [process.env.CMD_REVIEW_KEY];

const status = {
  exitCode,
  subtype: result?.subtype ?? null,
  text: redact(result?.finalText ?? "", secrets),
  error: redact(String(result?.error ?? ""), secrets),
  usage: result?.usage ?? null,
};

fs.writeFileSync(path.join(work, "status.json"), JSON.stringify(status));
if (status.usage) console.log(`Usage: ${JSON.stringify(status.usage)}`);
