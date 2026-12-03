// Vercel function: POST /api/token
// Environment variables:
//   APP_ID           the cmd-review GitHub App's ID (required)
//   APP_PRIVATE_KEY  the App's private key, as PEM or base64 PEM (required)
//   APP_SLUG         the App's URL name, used for install links in errors (optional)
//   OIDC_AUDIENCE    must match the action's audience; default "cmd-review" (optional)
import { createRemoteJWKSet } from "jose";
import { GITHUB_OIDC_ISSUER, createHandler } from "../lib/exchange.mjs";

const jwks = createRemoteJWKSet(new URL(`${GITHUB_OIDC_ISSUER}/.well-known/jwks`));

const handle = createHandler({
  jwks,
  getConfig: () => ({
    appId: process.env.APP_ID,
    privateKey: process.env.APP_PRIVATE_KEY,
    appSlug: process.env.APP_SLUG,
    audience: process.env.OIDC_AUDIENCE,
  }),
});

export const POST = handle;
export const GET = handle;
