# cmd-review token server

A single Vercel function, `POST /api/token`. It lets cmd-review post comments as the **cmd-review** GitHub App instead of `github-actions`, without each user creating their own App.

1. The action asks GitHub for an OIDC token with the audience `cmd-review`. The token says which repository the run is in.
2. It sends that token, and nothing else, to this server.
3. The server checks the token's signature against GitHub's public keys, plus its issuer, audience and expiry. Nothing reaches GitHub's API until those checks pass.
4. It finds the App's installation on that repository, checks that the installation belongs to the repository's owner, and creates an installation token limited to that one repository ID with `contents: read`, `issues: write` and `pull_requests: write`.

The server stores nothing and never receives the user's Command Code API key, code or diff.

## Deploy on Vercel

1. **Set up the GitHub App** (Settings → Developer settings → GitHub Apps → cmd-review):
   - Repository permissions: Contents **Read**, Issues **Read and write**, Pull requests **Read and write**.
   - Webhook: off.
   - Advanced → **Make public**, so other accounts can install it.
   - Credentials → Key pairs → **New key**. Keep the downloaded `.pem`.
2. **Create a Vercel project** from this repository and set its **Root Directory** to `server`. No build settings are needed.
3. **Add environment variables** in the Vercel project:

   | Variable | Value |
   |---|---|
   | `APP_ID` | The App ID from the App's settings |
   | `APP_PRIVATE_KEY` | The full contents of the `.pem` file. If pasting newlines is a problem, use `base64 -i key.pem` and paste that instead |
   | `APP_SLUG` | `cmd-review`, used for install links in error messages (optional) |
   | `OIDC_AUDIENCE` | Leave unset. Only change it together with `OIDC_AUDIENCE` in `scripts/token.mjs` |

4. **Deploy, then check it:** `curl https://<your-project>.vercel.app/api/token` should return `{"service":"cmd-review token exchange",...}`. The home page shows `public/index.html`, which explains what the server does. `vercel.json` sets `public/` as the only static output, so the server's source files are not served.
5. **Point the action at it:** set the `app_token_url` default in `action.yml` to `https://<your-project>.vercel.app/api/token`, and update the `app_token_url` row in the main README's Inputs table to match. Use a domain you control. Anyone who controls that URL receives users' OIDC tokens.
6. Delete the `.pem` from your machine once it's stored in Vercel.

## Notes

- **Plan:** Vercel's Hobby plan is for non-commercial use only. Use Pro if cmd-review is part of a paid product.
- **Key rotation:** generate a new key on the App, update `APP_PRIVATE_KEY`, redeploy, then delete the old key on GitHub.
- **Logs** record which repository each token was issued for, never the tokens.

## Test

```bash
npm install
npm test
```

The tests use a locally generated signing key and a fake GitHub API, so they make no network calls.
