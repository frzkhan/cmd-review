import { test } from "node:test";
import assert from "node:assert/strict";
import { OIDC_AUDIENCE, oneLine, resolveToken } from "./token.mjs";

const BASE = {
  WORKFLOW_TOKEN: "ghs_workflow",
  INPUT_APP_TOKEN_URL: "https://token.example/api/token",
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example/token?api-version=2.0",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
};

/** Fake OIDC provider + token server. */
function fakeFetch({ oidcStatus = 200, serverStatus = 200, serverBody = { token: "ghs_app" }, throwOn } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, init });
    if (throwOn && u.includes(throwOn)) throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    if (u.startsWith("https://oidc.example")) {
      return new Response(JSON.stringify({ value: "oidc-jwt" }), { status: oidcStatus });
    }
    return new Response(JSON.stringify(serverBody), { status: serverStatus });
  };
  return { calls, fetchImpl };
}

test("an explicit github_token wins and nothing is fetched", async () => {
  const f = fakeFetch();
  const r = await resolveToken({ ...BASE, INPUT_GITHUB_TOKEN: "pat" }, f.fetchImpl);
  assert.deepEqual(r, { token: "pat", source: "input" });
  assert.equal(f.calls.length, 0);
});

test("gets an App token with the right audience and sends only the OIDC token", async () => {
  const f = fakeFetch();
  const r = await resolveToken(BASE, f.fetchImpl);
  assert.deepEqual(r, { token: "ghs_app", source: "app" });

  const oidcUrl = new URL(f.calls[0].url);
  assert.equal(oidcUrl.searchParams.get("audience"), OIDC_AUDIENCE);
  assert.equal(oidcUrl.searchParams.get("api-version"), "2.0");
  assert.equal(f.calls[0].init.headers.Authorization, "Bearer request-token");

  assert.equal(f.calls[1].url, BASE.INPUT_APP_TOKEN_URL);
  assert.equal(f.calls[1].init.headers.Authorization, "Bearer oidc-jwt");
  assert.equal(f.calls[1].init.body, undefined);
});

test("no token server URL: workflow token, silently", async () => {
  const f = fakeFetch();
  const r = await resolveToken({ ...BASE, INPUT_APP_TOKEN_URL: "" }, f.fetchImpl);
  assert.deepEqual(r, { token: "ghs_workflow", source: "workflow", note: null, level: "notice" });
  assert.equal(f.calls.length, 0);
});

test("every failure falls back to the workflow token with a reason", async () => {
  // Expected setups are logged quietly ("info"); real failures get a notice annotation.
  const cases = [
    ["no id-token permission", { ...BASE, ACTIONS_ID_TOKEN_REQUEST_URL: "" }, {}, /id-token: write/, "info"],
    ["OIDC request fails", BASE, { oidcStatus: 500 }, /OIDC token \(HTTP 500\)/, "notice"],
    ["App not installed", BASE, { serverStatus: 404, serverBody: { error: "x", install_url: "https://github.com/apps/cmd-review/installations/new" } }, /isn't installed.*installations\/new/, "info"],
    ["server error", BASE, { serverStatus: 500, serverBody: { error: "misconfigured" } }, /HTTP 500: misconfigured/, "notice"],
    ["server timeout", BASE, { throwOn: "token.example" }, /could not be reached \(TimeoutError\)/, "notice"],
    ["200 without a token", BASE, { serverBody: {} }, /HTTP 200/, "notice"],
  ];
  for (const [name, env, opts, note, level] of cases) {
    const r = await resolveToken(env, fakeFetch(opts).fetchImpl);
    assert.equal(r.token, "ghs_workflow", name);
    assert.equal(r.source, "workflow", name);
    assert.match(r.note, note, name);
    assert.equal(r.level, level, name);
  }
});

test("a malformed App token is refused, not written to the step outputs", async () => {
  for (const bad of ["ghs_abc\nsource=input", "ghs abc", "ghs_abc\r"]) {
    const r = await resolveToken(BASE, fakeFetch({ serverBody: { token: bad } }).fetchImpl);
    assert.equal(r.token, "ghs_workflow");
    assert.equal(r.source, "workflow");
    assert.match(r.note, /unexpected format/);
  }
});

test("server-supplied text is flattened to one line", async () => {
  const r = await resolveToken(
    BASE,
    fakeFetch({ serverStatus: 500, serverBody: { error: "oops\n::error::fake\r\n::add-mask::x" } }).fetchImpl,
  );
  assert.ok(!/[\r\n]/.test(r.note));
  assert.match(r.note, /HTTP 500: oops ::error::fake ::add-mask::x/);

  const r404 = await resolveToken(
    BASE,
    fakeFetch({ serverStatus: 404, serverBody: { install_url: "https://x\n::warning::y" } }).fetchImpl,
  );
  assert.ok(!/[\r\n]/.test(r404.note));
});

test("oneLine removes line breaks and caps the length", () => {
  assert.equal(oneLine("a\r\nb\nc"), "a b c");
  assert.equal(oneLine(undefined), "");
  assert.equal(oneLine("x".repeat(500)).length, 300);
});

test("the github_token input is trimmed", async () => {
  const r = await resolveToken({ ...BASE, INPUT_GITHUB_TOKEN: "  pat\n" }, fakeFetch().fetchImpl);
  assert.deepEqual(r, { token: "pat", source: "input" });
});
