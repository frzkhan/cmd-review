// Exchanges a GitHub Actions OIDC token for a cmd-review GitHub App installation
// token that only works on the one repository the workflow is running in.
//
// The OIDC token is the whole security boundary: anyone can call this endpoint,
// so nothing touches GitHub until the token's signature, issuer, audience and
// expiry have been checked. The minted token is scoped by repository ID (not
// name) and limited to the permissions cmd-review needs.
//
// This server never sees the caller's code or their Command Code API key.
import crypto from "node:crypto";
import { SignJWT, jwtVerify } from "jose";

export const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";
export const DEFAULT_AUDIENCE = "cmd-review";

/** What cmd-review needs: read the PR and its diff, post comments, replies and reactions. */
export const TOKEN_PERMISSIONS = Object.freeze({
  contents: "read",
  issues: "write",
  pull_requests: "write",
});

export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

/**
 * Accepts the App's private key as PEM (PKCS#1 as GitHub issues it, or PKCS#8),
 * with real or "\n"-escaped newlines, or base64-encoded PEM.
 */
export function loadPrivateKey(raw) {
  if (!raw || !raw.trim()) throw new Error("APP_PRIVATE_KEY is not set.");
  let pem = raw.trim();
  if (!pem.includes("-----BEGIN")) pem = Buffer.from(pem, "base64").toString("utf8").trim();
  pem = pem.replace(/\\n/g, "\n");
  return crypto.createPrivateKey(pem);
}

/** A short-lived JWT that authenticates as the App itself. */
export function createAppJwt({ appId, privateKey, now = Date.now() }) {
  // Backdate a minute to allow for clock drift; GitHub caps the lifetime at 10 minutes.
  const iat = Math.floor(now / 1000) - 60;
  return new SignJWT({})
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(String(appId))
    .setIssuedAt(iat)
    .setExpirationTime(iat + 9 * 60)
    .sign(privateKey);
}

/** Verifies a GitHub Actions OIDC token and returns the claims this server relies on. */
export async function verifyOidcToken(token, { jwks, audience = DEFAULT_AUDIENCE, currentDate } = {}) {
  let payload;
  try {
    ({ payload } = await jwtVerify(token, jwks, {
      issuer: GITHUB_OIDC_ISSUER,
      audience,
      algorithms: ["RS256"],
      currentDate,
    }));
  } catch (err) {
    throw new HttpError(401, `Invalid GitHub Actions OIDC token: ${err.code || err.message}.`);
  }

  const { repository, repository_id: repositoryId, repository_owner_id: ownerId } = payload;
  if (
    typeof repository !== "string" ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) ||
    !/^\d+$/.test(String(repositoryId ?? "")) ||
    !/^\d+$/.test(String(ownerId ?? ""))
  ) {
    throw new HttpError(401, "The OIDC token is missing the repository claims.");
  }
  return { repository, repositoryId: Number(repositoryId), ownerId: Number(ownerId) };
}

function installUrl(appSlug) {
  return appSlug ? `https://github.com/apps/${appSlug}/installations/new` : undefined;
}

/**
 * Verifies the OIDC token, then mints an installation token for that repository only.
 * Returns { token, expires_at, repository }.
 */
export async function exchangeToken({
  oidcToken,
  jwks,
  audience = DEFAULT_AUDIENCE,
  appId,
  privateKey,
  appSlug,
  apiUrl = "https://api.github.com",
  fetchImpl = fetch,
  now = Date.now(),
}) {
  const claims = await verifyOidcToken(oidcToken, { jwks, audience, currentDate: new Date(now) });
  const appJwt = await createAppJwt({ appId, privateKey, now });

  const call = (method, url, body) =>
    fetchImpl(`${apiUrl}${url}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${appJwt}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "cmd-review-token-server",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });

  const notInstalled = () =>
    new HttpError(404, `The cmd-review GitHub App is not installed on ${claims.repository}.`, {
      install_url: installUrl(appSlug),
    });

  const instRes = await call("GET", `/repos/${claims.repository}/installation`);
  if (instRes.status === 404) throw notInstalled();
  if (!instRes.ok) throw new HttpError(502, `GitHub returned HTTP ${instRes.status} looking up the installation.`);
  const installation = await instRes.json();

  // The installation must belong to the account the OIDC token says owns the repo.
  if (Number(installation.account?.id) !== claims.ownerId) {
    throw new HttpError(403, "The App installation does not belong to the repository's owner.");
  }

  const tokRes = await call("POST", `/app/installations/${installation.id}/access_tokens`, {
    repository_ids: [claims.repositoryId],
    permissions: TOKEN_PERMISSIONS,
  });
  // 422: the repo isn't among the installation's selected repos, or a permission wasn't granted.
  if (tokRes.status === 422) {
    throw new HttpError(
      403,
      `GitHub refused a token for ${claims.repository}. Check that the App is installed on this repository and that its Contents (read), Issues (write) and Pull requests (write) permissions are accepted.`,
      { install_url: installUrl(appSlug) },
    );
  }
  if (tokRes.status === 404) throw notInstalled();
  if (!tokRes.ok) throw new HttpError(502, `GitHub returned HTTP ${tokRes.status} creating the token.`);
  const { token, expires_at } = await tokRes.json();
  return { token, expires_at, repository: claims.repository };
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/**
 * Builds the POST handler. `config` is read lazily so a missing env var shows up
 * as a clear 500 instead of a crash at import time.
 */
export function createHandler({ jwks, getConfig, fetchImpl = fetch, log = console }) {
  let cachedKey;
  return async function handle(request) {
    if (request.method !== "POST") {
      return json(200, { service: "cmd-review token exchange", usage: "POST with Authorization: Bearer <GitHub Actions OIDC token>" });
    }
    const match = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") || "");
    if (!match) return json(401, { error: "Send the GitHub Actions OIDC token as Authorization: Bearer <token>." });

    let config;
    try {
      config = getConfig();
      if (!config.appId) throw new Error("APP_ID is not set.");
      cachedKey ??= loadPrivateKey(config.privateKey);
    } catch (err) {
      log.error(`cmd-review token server is misconfigured: ${err.message}`);
      return json(500, { error: "The token server is misconfigured." });
    }

    try {
      const result = await exchangeToken({
        oidcToken: match[1],
        jwks,
        audience: config.audience || DEFAULT_AUDIENCE,
        appId: config.appId,
        privateKey: cachedKey,
        appSlug: config.appSlug,
        apiUrl: config.apiUrl,
        fetchImpl,
      });
      log.log(`Issued a token for ${result.repository}.`);
      return json(200, result);
    } catch (err) {
      if (err instanceof HttpError) {
        if (err.status >= 500) log.error(err.message);
        return json(err.status, { error: err.message, ...err.extra });
      }
      log.error(err);
      return json(500, { error: "Unexpected error." });
    }
  };
}
