# --- build stage ---
# THI-4401: node image pulled from the org's verbatim ghcr mirror (see
# .github/workflows/mirror-sync.yml) — Docker Hub's shared-IP rate limits
# were locking CI base-image pulls at random.
# THI-4467: digest-pinned. The mirror tag is mutable (mirror-sync re-pushes
# it on every upstream re-publish, and repo-write holders could push a
# tampered tag), so builds pull the exact upstream linux/amd64 manifest the
# pin was verified against — a mutated tag cannot silently change what CI or
# prod build. scripts/update-mirror-pins.sh validates these pins against the
# live mirror + upstream; when upstream re-publishes, mirror-sync.yml's
# drift-check job opens the digest-update PR that rewrites them.
FROM ghcr.io/thingery/node:22-alpine@sha256:b68355f52e69a1401b0dfa53f8655f4fe906cf92729e6a5a4b25966de109c975 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# --- dev stage: local hot reload, never deployed ---
# Selected with `target: dev` by docker-compose.watch.yml in the platform repo, which syncs src/
# and public/ into the container; tsx restarts the server on each change. Not the last stage, so
# a plain `docker build` still produces the runtime image below.
FROM build AS dev
COPY db ./db
COPY public ./public
CMD ["npx", "tsx", "watch", "src/index.ts"]

# --- runtime stage (the image docker-compose.prod.yml deploys; named so CI
# can gate PRs on building exactly this stage — THI-2333) ---
FROM ghcr.io/thingery/node:22-alpine@sha256:b68355f52e69a1401b0dfa53f8655f4fe906cf92729e6a5a4b25966de109c975 AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
# Operator tooling (e.g. npm run backfill:embeddings, THI-1743 runbook step
# in docs/deploy-vps.md §3.1) runs in the shipped container via tsx, so
# scripts/ ships and tsx is a runtime dependency, not dev-only.
COPY scripts ./scripts
# The operator scripts import the app's own modules (scripts/backfill-*.ts
# -> ../src/db.js, ../src/embed.js, ...). tsx maps those .js specifiers back
# to src/*.ts, so src/ must ship too: without it every documented
# `npm run backfill:*` / db:* exec dies at import with ERR_MODULE_NOT_FOUND
# for /app/src/db.js even though /app/dist/db.js exists (THI-3902 — dist/
# cannot satisfy the specifier, the import path is literally ../src/db.js).
# ~2 MB of TS source is the price of keeping the documented runbook forms
# working verbatim; CI runs the dry-run smoke in ci.yml docker-runtime.
COPY --from=build /app/src ./src
# Build metadata baked in at deploy time (THI-68). The runtime image has no
# .git, so these args are the only commit source. Defaults to "unknown" when
# built without args (local builds) rather than guessing at runtime.
ARG GIT_COMMIT=unknown
ARG BUILD_TIME=unknown
# Declared this late on purpose: every RUN after an ARG rebuilds when its value
# changes, and BUILD_TIME changes on every deploy.
RUN printf '{"commit":"%s","buildTime":"%s"}\n' "$GIT_COMMIT" "$BUILD_TIME" > /app/dist/build-info.json
COPY db ./db
COPY public ./public
EXPOSE 3000
CMD ["node", "dist/index.js"]
