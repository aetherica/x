# Vercel serverless adapter

Vercel's Node.js runtime runs a Web Standard `fetch(request)` export from a file in the project's
root `api/` directory. It does not start `deploy/node/server.ts`, and it does not run a listening
`node:http` server. This adapter keeps the same application code as the Worker and the portable Node
runtime, and supplies the Node-only pieces:

- PostgreSQL storage (`STORAGE=postgres`) or SQLite for local tests.
- The guarded source fetcher and the `/tmp` cache directory.
- A request URL rebuilt on `PUBLIC_ORIGIN`, so a client cannot change OAuth metadata or token
  audiences with a `Host` header.

`api/index.ts` is the Vercel entry point. `npm run vercel-build` bundles it into
`deploy/vercel/dist/handler.js` (outside `api/`, so Vercel does not treat the bundle as a second
function). The bundle aliases the `cloudflare:workers` import in the shared OAuth library to the
same shim the portable Node runtime registers with `deploy/node/register.mjs`. Vercel functions
cannot pass Node loader flags, so the alias is applied at build time.

`vercel.json` routes every path except `/api/*` and `/_vercel/*` to the function and includes the
public icons and the account migrations in the function bundle. The route destination is
`/api/index`, so a Vercel `request.path` transform restores the original pathname before the
function runs. Without that transform the function would read `/api/index` from `req.url` and every
MCP, OAuth and health path would 404.

## Required Vercel environment variables

The staging Preview environment currently has `STORAGE`, `DATABASE_URL` and `OWNER_KEY_SECRET` for
the `staging` branch. The adapter needs these additional values:

| Key | Status | Notes |
| --- | --- | --- |
| `GOOGLE_CLIENT_ID` | **missing** | Required in production; sign-in would otherwise be impossible. |
| `GOOGLE_CLIENT_SECRET` | **missing** | Required in production. |
| `PUBLIC_ORIGIN` | recommended explicit | If absent, the adapter uses `https://$VERCEL_BRANCH_URL`, which is stable per branch. Set it explicitly to the exact origin registered with Google. |
| `STORAGE` | present | Must be `postgres`. |
| `DATABASE_URL` | present | Use the Neon staging **application** role, not the migration/owner role. Keep `sslmode=require`; the driver always verifies the server certificate. Neon's pooled `-pooler` host works: the adapter omits the `statement_timeout` startup option that PgBouncer rejects and uses the 20 s client-side query timeout. Use the unpooled/direct host if you need a server-side statement timeout. |
| `OWNER_KEY_SECRET` | present | At least 32 characters. Never log or commit it. |
| `DATABASE_CA_CERT` | optional | Not needed for Neon's public CA if the runtime trust store validates it. Set only if TLS verification requires a private CA. |
| `DATABASE_POOL_MAX` | optional | Defaults to `2` for the adapter; each function instance owns its own pool. |
| `TOR_SOCKS_URL` | optional | Without it the dark-web layer reports `NOT_CONNECTED`; this is not a startup failure. |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | optional | Enables the GitHub sign-in provider. |
| `OPENAI_CLIENT_ID` / `OPENAI_CLIENT_SECRET` | optional | Enables the ChatGPT sign-in provider. |

`NODE_ENV=production`, `VERCEL_BRANCH_URL`, `VERCEL_URL` and `VERCEL_GIT_COMMIT_SHA` are provided by
Vercel. The adapter uses `VERCEL_GIT_COMMIT_SHA` as the version tag when `RIGORX_VERSION_TAG` is not
set.

## Redirect URI and OAuth endpoints

Register this exact Google OAuth redirect URI for the origin in `PUBLIC_ORIGIN`:

```
https://x-git-staging-adrenalinaaurelia-7691.vercel.app/oauth/google/callback
```

The staging branch alias is stable. A deployment-specific preview URL changes on every deployment,
so its callback URI would have to be re-registered each time:

```
https://x-jcdbbklfk-adrenalinaaurelia-7691.vercel.app/oauth/google/callback
```

The production alias, which is not promoted by this change, would use:

```
https://x-adrenalinaaurelia-7691.vercel.app/oauth/google/callback
```

The application exposes these endpoints on the same origin:

- `/.well-known/oauth-authorization-server`
- `/.well-known/oauth-protected-resource/mcp`
- `/register`
- `/authorize`
- `/token`
- `/mcp` (the OAuth resource/audience is `${PUBLIC_ORIGIN}/mcp`)

## Vercel project settings that block or enable the function

These are Vercel settings, not repository files. No settings were changed here.

1. **Deployment Protection.** The preview and production URLs currently answer `302` with a redirect
   to Vercel Authentication. An MCP client cannot complete OAuth or reach `/mcp` until the project
   either disables Vercel Authentication for previews or supplies a Protection Bypass for Automation
   secret to the client. This is independent of the adapter.
2. **Root Directory.** Project `x` currently reports `browser`, the standalone stdio browser MCP.
   That directory has no `api/` or `vercel.json`, so the current preview is not this adapter. The
   project must use the repository root, or a separate project must be rooted there. Do not use
   `browser`, `deploy/node` or `deploy/x-front`: Vercel would ignore this root `vercel.json` and
   root `package.json`.
3. **Build Command.** The project must use the default build command. Vercel runs
   `npm run vercel-build` from the root `package.json`. A dashboard Build Command override would
   skip the bundle step.
4. **Node.js version.** `package.json` sets `24.x`. Vercel also supports `26.x`; either runtime has
   the Node APIs this adapter uses.

## Tests

```
node --import ./deploy/node/register.mjs --experimental-strip-types \
  --test deploy/vercel/test/*.test.ts
```

The tests call the adapter through a Web Standard `fetch(request)`, as Vercel does. They cover
`/health`, `/version`, OAuth metadata bound to `PUBLIC_ORIGIN` (not the request Host), unauthenticated
`/mcp` with the protected-resource metadata, an authenticated `/mcp` `initialize` and `tools/list`
using a real token from the application's OAuth provider, the request-body limit, and static icons.
