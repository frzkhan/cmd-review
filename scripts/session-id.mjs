// Prints the session id of a Command Code run from its NDJSON output, or nothing.
import fs from "node:fs";
import { findSessionId } from "./lib.mjs";

let ndjson = "";
try {
  ndjson = fs.readFileSync(process.argv[2], "utf8");
} catch {
  // No output; print nothing.
}
const id = findSessionId(ndjson);
// It goes on a command line, so only plain ids.
if (id && /^[A-Za-z0-9_-]+$/.test(id)) console.log(id);
