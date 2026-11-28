# syntax=docker/dockerfile:1
# Portable Node runtime for the Aetherica (RIGOR-X) MCP server.
# Build from the repository root:  docker build -f deploy/node/Dockerfile -t aetherica-node .
# Run:  docker run --env-file deploy/node/.env -p 8787:8787 -v aetherica-data:/data aetherica-node
# PostgreSQL storage: run the explicit migration once (and after upgrades) before starting servers:
#   docker run --rm --env-file deploy/node/.env aetherica-node \
#     node --import ./deploy/node/register.mjs --experimental-strip-types deploy/node/migrate.ts
# (No VOLUME instruction: some hosts refuse it; mount persistent storage at DATA_DIR yourself.)
# NODE_IMAGE may point at a registry mirror of the SAME digest, e.g.
#   --build-arg NODE_IMAGE=mirror.gcr.io/library/node:24.11.1-bookworm-slim@sha256:48abc13a19400ca3985071e287bd405a1d99306770eb81d61202fb6b65cf0b57
ARG NODE_IMAGE=node:24.11.1-bookworm-slim@sha256:48abc13a19400ca3985071e287bd405a1d99306770eb81d61202fb6b65cf0b57

FROM ${NODE_IMAGE} AS deps
WORKDIR /app/deploy/cloudflare-ts
COPY deploy/cloudflare-ts/package.json deploy/cloudflare-ts/package-lock.json ./
# Production dependencies only (the OAuth provider); lockfile-exact, no install scripts.
# Behind a TLS-inspecting proxy, pass its CA as a build secret (never stored in the image):
#   docker build --secret id=npm_ca,src=/path/to/ca.pem ...
RUN --mount=type=secret,id=npm_ca,required=false \
    if [ -f /run/secrets/npm_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/npm_ca; fi; \
    npm ci --omit=dev --ignore-scripts --no-audit --no-fund
# The Node runtime's own production dependency: the PostgreSQL driver (STORAGE=postgres).
WORKDIR /app/deploy/node
COPY deploy/node/package.json deploy/node/package-lock.json ./
RUN --mount=type=secret,id=npm_ca,required=false \
    if [ -f /run/secrets/npm_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/npm_ca; fi; \
    npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM ${NODE_IMAGE}
# Tor for the dark-web layer (DL04): started by docker-entrypoint.sh only when TOR_ENABLED=1.
RUN apt-get update && apt-get install -y --no-install-recommends tor && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    DATA_DIR=/data \
    HOST=0.0.0.0 \
    PORT=8787
WORKDIR /app
COPY --from=deps /app/deploy/cloudflare-ts/node_modules deploy/cloudflare-ts/node_modules
COPY --from=deps /app/deploy/node/node_modules deploy/node/node_modules
COPY deploy/cloudflare-ts/package.json deploy/cloudflare-ts/
COPY deploy/cloudflare-ts/src deploy/cloudflare-ts/src
COPY deploy/cloudflare-ts/public deploy/cloudflare-ts/public
COPY deploy/cloudflare-ts/migrations/accounts deploy/cloudflare-ts/migrations/accounts
COPY deploy/node/package.json deploy/node/*.ts deploy/node/*.mjs deploy/node/docker-entrypoint.sh deploy/node/
COPY browser browser
# Playwright Core is required only by the opt-in hosted Browser MCP runtime; pin the installed version.
WORKDIR /app/browser
RUN npm install --no-save --package-lock=false --ignore-scripts --no-audit --no-fund playwright-core@1.56.1
WORKDIR /app
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8787
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["/bin/sh", "deploy/node/docker-entrypoint.sh"]
CMD ["node", "--import", "./deploy/node/register.mjs", "--experimental-strip-types", "--disable-warning=ExperimentalWarning", "deploy/node/server.ts"]
