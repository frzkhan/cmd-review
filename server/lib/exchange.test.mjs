import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { SignJWT, createLocalJWKSet, decodeJwt, exportJWK, jwtVerify } from "jose";
import {
  GITHUB_OIDC_ISSUER,
  TOKEN_PERMISSIONS,
  createHandler,
  exchangeToken,
  loadPrivateKey,
} from "./exchange.mjs";

// A fake GitHub OIDC signer and its JWKS.
const oidcKeys = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const oidcJwk = { ...(await exportJWK(oidcKeys.publicKey)), kid: "test", alg: "RS256", use: "sig" };
const jwks = createLocalJWKSet({ keys: [oidcJwk] });

// The App's key, in the PKCS#1 format GitHub hands out.
const appKeys = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const appPem = appKeys.privateKey.export({ type: "pkcs1", format: "pem" });

const CLAIMS = { repository: "octo/widgets", repository_id: "42", repository_owner_id: "7" };

function oidc(claims = CLAIMS, { issuer = GITHUB_OIDC_ISSUER, audience = "cmd-review", key = oidcKeys.privateKey, exp = "5m" } = {}) {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: "test" })
    .setIssuer(issuer)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime(exp)
    .sign(key);
}

/** A fake GitHub API that records calls. */
function fakeGitHub({ installation = { id: 99, account: { id: 7 } }, installStatus = 200, tokenStatus = 201 } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body && JSON.parse(init.body) });
    if (url.endsWith("/repos/octo/widgets/installation")) {
      return new Response(JSON.stringify(installation), { status: installStatus });
    }
    if (url.endsWith("/app/installations/99/access_tokens")) {
      return new Response(JSON.stringify({ token: "ghs_minted", expires_at: "2026-12-03T12:00:00Z" }), { status: tokenStatus });
    }
    return new Response("{}", { status: 404 });
  };
  return { calls, fetchImpl };
}

const base = (extra) => ({ jwks, appId: "123", privateKey: loadPrivateKey(appPem), appSlug: "cmd-review", ...extra });

test("loadPrivateKey accepts PKCS#1 PEM, escaped newlines and base64", () => {
  assert.equal(loadPrivateKey(appPem).asymmetricKeyType, "rsa");
  assert.equal(loadPrivateKey(appPem.replace(/\n/g, "\\n")).asymmetricKeyType, "rsa");
  assert.equal(loadPrivateKey(Buffer.from(appPem).toString("base64")).asymmetricKeyType, "rsa");
  assert.throws(() => loadPrivateKey(""), /APP_PRIVATE_KEY/);
});

test("a valid OIDC token gets a token scoped to that repository ID", async () => {
  const gh = fakeGitHub();
  const result = await exchangeToken(base({ oidcToken: await oidc(), fetchImpl: gh.fetchImpl }));
  assert.deepEqual(result, { token: "ghs_minted", expires_at: "2026-12-03T12:00:00Z", repository: "octo/widgets" });

  const mint = gh.calls[1];
  assert.equal(mint.method, "POST");
  assert.deepEqual(mint.body, { repository_ids: [42], permissions: TOKEN_PERMISSIONS });
  assert.equal(TOKEN_PERMISSIONS.contents, "read");

  // The GitHub calls are authenticated with a valid App JWT.
  const appJwt = mint.headers.Authorization.replace("Bearer ", "");
  const { payload } = await jwtVerify(appJwt, appKeys.publicKey, { issuer: "123" });
  assert.ok(payload.exp - payload.iat <= 600);
});

test("bad OIDC tokens are rejected before any GitHub call", async () => {
  const other = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  const cases = {
    "wrong audience": await oidc(CLAIMS, { audience: "someone-else" }),
    "wrong issuer": await oidc(CLAIMS, { issuer: "https://evil.example" }),
    "wrong signer": await oidc(CLAIMS, { key: other }),
    expired: await oidc(CLAIMS, { exp: Math.floor(Date.now() / 1000) - 60 }),
    "missing repository_id": await oidc({ repository: "octo/widgets", repository_owner_id: "7" }),
    "odd repository name": await oidc({ ...CLAIMS, repository: "octo/../x/y" }),
    garbage: "not-a-jwt",
  };
  for (const [name, token] of Object.entries(cases)) {
    const gh = fakeGitHub();
    await assert.rejects(exchangeToken(base({ oidcToken: token, fetchImpl: gh.fetchImpl })), (err) => err.status === 401, name);
    assert.equal(gh.calls.length, 0, `${name}: no GitHub calls`);
  }
});

test("App not installed gives 404 with an install link", async () => {
  const gh = fakeGitHub({ installStatus: 404 });
  await assert.rejects(exchangeToken(base({ oidcToken: await oidc(), fetchImpl: gh.fetchImpl })), (err) => {
    assert.equal(err.status, 404);
    assert.equal(err.extra.install_url, "https://github.com/apps/cmd-review/installations/new");
    return true;
  });
});

test("an installation owned by another account is refused", async () => {
  const gh = fakeGitHub({ installation: { id: 99, account: { id: 8 } } });
  await assert.rejects(exchangeToken(base({ oidcToken: await oidc(), fetchImpl: gh.fetchImpl })), (err) => err.status === 403);
  assert.equal(gh.calls.length, 1, "no token minted");
});

test("repo not among the installation's selected repos gives 403", async () => {
  const gh = fakeGitHub({ tokenStatus: 422 });
  await assert.rejects(exchangeToken(base({ oidcToken: await oidc(), fetchImpl: gh.fetchImpl })), (err) => err.status === 403);
});

test("handler: auth header, config errors and success", async () => {
  const quiet = { log() {}, error() {} };
  const gh = fakeGitHub();
  const handle = createHandler({
    jwks,
    fetchImpl: gh.fetchImpl,
    log: quiet,
    getConfig: () => ({ appId: "123", privateKey: appPem, appSlug: "cmd-review" }),
  });
  const post = (headers) => handle(new Request("https://x.test/api/token", { method: "POST", headers }));

  assert.equal((await post({})).status, 401);
  assert.equal((await handle(new Request("https://x.test/api/token"))).status, 200);

  const ok = await post({ Authorization: `Bearer ${await oidc()}` });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("cache-control"), "no-store");
  assert.equal((await ok.json()).token, "ghs_minted");

  const broken = createHandler({ jwks, log: quiet, getConfig: () => ({ appId: "", privateKey: appPem }) });
  const res = await broken(new Request("https://x.test/api/token", { method: "POST", headers: { Authorization: "Bearer x" } }));
  assert.equal(res.status, 500);
  assert.doesNotMatch(await res.text(), /APP_ID/, "config details stay in the logs");
});

test("decodeJwt sanity: the fake OIDC token carries the claims", async () => {
  assert.equal(decodeJwt(await oidc()).repository, "octo/widgets");
});
