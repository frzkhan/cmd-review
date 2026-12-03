// Picks the GitHub token the other steps use, in this order:
//   1. the github_token input, when the workflow sets one
//   2. a cmd-review GitHub App token from the token server, so comments are
//      posted as "cmd-review" (needs `id-token: write` and the App installed)
//   3. the workflow's own token (comments show as github-actions)
// Any problem with 2 falls back to 3 quietly, so existing setups keep working.
//
// The only thing sent to the token server is a short-lived GitHub OIDC token that
// says which repository this run is in. The API key and the code are never sent.
//
// Output: token (masked), source (input|app|workflow).
import fs from "node:fs";
import { pathToFileURL } from "node:url";

export const OIDC_AUDIENCE = "cmd-review";
const TIMEOUT_MS = 10000;

// GitHub installation tokens are "ghs_" plus letters and digits. Anything else from the
// token server is refused: a newline would break the mask and inject step outputs.
const APP_TOKEN_RE = /^[A-Za-z0-9_]+$/;

/** One line of plain text, so server-supplied strings can't start a workflow command. */
export function oneLine(value, max = 300) {
  return String(value ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, max);
}

/**
 * Returns { token, source, note, level }. `note` explains a fallback. `level` is "info" for
 * expected setups (no id-token permission, App not installed) and "notice" for failures.
 */
export async function resolveToken(env, fetchImpl = fetch) {
  const input = (env.INPUT_GITHUB_TOKEN || "").trim();
  if (input) return { token: input, source: "input" };

  const fallback = (note, level = "notice") => ({ token: env.WORKFLOW_TOKEN, source: "workflow", note, level });
  const url = (env.INPUT_APP_TOKEN_URL || "").trim();
  if (!url) return fallback(null);

  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    // Fork PRs never get an OIDC token, so this is expected there.
    return fallback("add `id-token: write` to the workflow's permissions to post as the cmd-review App", "info");
  }

  let oidc;
  try {
    const req = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
    req.searchParams.set("audience", OIDC_AUDIENCE);
    const res = await fetchImpl(req, {
      headers: { Authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return fallback(`could not get an OIDC token (HTTP ${res.status})`);
    oidc = (await res.json()).value;
    if (!oidc) return fallback("could not get an OIDC token");
  } catch (err) {
    return fallback(`could not get an OIDC token (${oneLine(err.name || err.message)})`);
  }

  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${oidc}`, "User-Agent": "cmd-review" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok && typeof body.token === "string" && body.token) {
      if (!APP_TOKEN_RE.test(body.token)) return fallback("the token server returned a token in an unexpected format");
      return { token: body.token, source: "app" };
    }
    if (res.status === 404) {
      const install = oneLine(body.install_url);
      return fallback(`the cmd-review App isn't installed on this repository${install ? `. Install it: ${install}` : ""}`, "info");
    }
    const error = oneLine(body.error);
    return fallback(`the token server answered HTTP ${res.status}${error ? `: ${error}` : ""}`);
  } catch (err) {
    return fallback(`the token server could not be reached (${oneLine(err.name || err.message)})`);
  }
}

async function main() {
  const env = process.env;
  const { token, source, note, level } = await resolveToken(env);
  if (!token) {
    console.log("::error::cmd-review: no GitHub token available.");
    process.exit(1);
  }
  if (/\s/.test(token)) {
    console.log("::error::cmd-review: the GitHub token contains whitespace or a line break.");
    process.exit(1);
  }
  // Mask before the token is written anywhere.
  console.log(`::add-mask::${token}`);
  if (note) console.log(`${level === "info" ? "" : "::notice::"}cmd-review: posting as github-actions because ${note}.`);
  else if (source === "app") console.log("Posting as the cmd-review App.");
  else if (source === "input") console.log("Using the github_token input.");
  fs.appendFileSync(env.GITHUB_OUTPUT, `token=${token}\nsource=${source}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) await main();
