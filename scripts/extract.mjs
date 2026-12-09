// Runs in the review step, which is the only step that has the API key.
// Reads Command Code's NDJSON output and writes status.json with the
// review text, with the key redacted, for the post step. Also logs a
// one-line summary of each turn, so a run that goes wrong can be diagnosed.
//
// A run cut off by max_turns or the time limit ends mid-thought ("Let me check
// ..."), so its text is never used. If the wrap-up pass (review.sh) produced an
// answer, that is used instead and marked as cut off.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { cutOffReason, findModel, parseResult, redact, summarizeTurns } from "./lib.mjs";

const env = process.env;
const work = path.join(env.RUNNER_TEMP, "cmd-review");
const secrets = [env.CMD_REVIEW_KEY];

function read(name) {
  try {
    return fs.readFileSync(path.join(work, name), "utf8");
  } catch {
    return "";
  }
}

function addUsage(a, b) {
  if (!a) return b ?? null;
  if (!b) return a;
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) if (typeof v === "number") out[k] = (out[k] || 0) + v;
  return out;
}

/** Log agent-influenced lines with workflow commands switched off, so they can't run any. */
function logLines(title, lines) {
  if (!lines.length) return;
  const token = crypto.randomUUID();
  console.log(`::group::${title}`);
  console.log(`::stop-commands::${token}`);
  for (const l of lines) console.log(redact(l, secrets));
  console.log(`::${token}::`);
  console.log("::endgroup::");
}

const exitCode = Number(env.CMD_EXIT_CODE);
const mainNd = read("result.ndjson");
const main = parseResult(mainNd);
const cwd = env.GITHUB_WORKSPACE;
const turns = summarizeTurns(mainNd, { cwd });
logLines(`Turns (${turns.length})`, turns);

const cutOff = cutOffReason(exitCode);
let finalExit = exitCode;
let text = cutOff ? "" : (main?.finalText ?? "");
let error = String(main?.error ?? "");
let usage = main?.usage ?? null;

if (cutOff && env.FINISH_EXIT_CODE !== undefined && env.FINISH_EXIT_CODE !== "") {
  const finishNd = read("finish.ndjson");
  const finish = parseResult(finishNd);
  logLines("Wrap-up turns", summarizeTurns(finishNd, { cwd }));
  usage = addUsage(usage, finish?.usage);
  const finishExit = Number(env.FINISH_EXIT_CODE);
  if (finishExit === 0 && finish?.finalText?.trim()) {
    text = finish.finalText;
    finalExit = 0;
  } else {
    console.log(`The wrap-up didn't produce an answer (exit code ${finishExit}).`);
    if (finish?.error) error = String(finish.error);
  }
}

const status = {
  exitCode: finalExit,
  cutOff,
  subtype: main?.subtype ?? null,
  model: findModel(mainNd),
  text: redact(text, secrets),
  error: redact(error, secrets),
  usage,
  limits: { maxTurns: Number(env.INPUT_MAX_TURNS) || 40, timeoutMinutes: Number(env.INPUT_TIMEOUT_MINUTES) || 10 },
};

fs.writeFileSync(path.join(work, "status.json"), JSON.stringify(status));
if (status.usage) console.log(`Usage: ${JSON.stringify(status.usage)}`);
