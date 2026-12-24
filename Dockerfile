# syntax=docker/dockerfile:1.7-labs
# SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
# SPDX-FileCopyrightText: 2025 Cogni-DAO

# Base image – shared across stages. Node 24.24 pins undici >= 7.30.0, which publishes the WebSocket
# 101 handshake on undici:request:headers (task.1791071155); the component test asserts it.
FROM node:24.24-alpine AS base
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@9.12.2 --activate

# Builder: full workspace install + build
# Cache efficiency relies on BuildKit pnpm-store mount (packages pre-fetched)
FROM base AS builder
RUN apk add --no-cache g++ make python3

# 1. Copy dependency manifests first (maximizes install layer caching)
#    --parents preserves directory structure with wildcards (BuildKit feature)
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches
COPY --parents app/package.json ./
COPY --parents packages/*/package.json ./
COPY --parents graphs/package.json ./

# Use official node dist to avoid unofficial-builds.nodejs.org flakiness
ENV npm_config_disturl=https://nodejs.org/dist

# 2. Install dependencies (cached when manifests unchanged)
#    --ignore-scripts: skip lifecycle hooks (postinstall, etc.) since sources aren't copied yet
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store,sharing=locked \
    pnpm install --frozen-lockfile --ignore-scripts

# Codex: stash platform binary for runner (standalone tracing misses it).
RUN ARCH=$(node -p "process.arch === 'x64' ? 'x64' : 'arm64'") && \
    mkdir -p /tmp/codex-native/@openai && \
    cp -rL "node_modules/.pnpm/@openai+codex@0.116.0-linux-${ARCH}/node_modules/@openai/codex" \
           "/tmp/codex-native/@openai/codex-linux-${ARCH}"

# 3. Build workspace packages in an exact-input layer ahead of app source so
#    app-only edits reuse compiled package output (poly-ci-critical-path).
#    Any change under packages/, graphs/, tsconfig*.json, or manifests invalidates it.
ENV NEXT_TELEMETRY_DISABLED=1 \
    NODE_ENV=production
COPY tsconfig.base.json tsconfig.json ./
COPY packages ./packages
COPY graphs ./graphs
RUN pnpm build:packages

# 4. Copy full source (filtered by .dockerignore)
COPY . .

ARG APP_ENV=production
ENV APP_ENV=${APP_ENV}

# Build-time placeholder for AUTH_SECRET (required by env validation during Next.js page collection)
# Not a real secret; runtime containers must provide real AUTH_SECRET via deployment env
ARG AUTH_SECRET_BUILD="build-time-placeholder-min-32-chars-xxxxxxxxxxxxxxxx"
ENV AUTH_SECRET=${AUTH_SECRET_BUILD}

# Build the web app
RUN --mount=type=cache,id=next-cache-node-template,target=/app/app/.next/cache,sharing=locked \
    pnpm --filter @cogni/node-template-app build

# Migrator — node-template scaffold migrator (task.0324).
# node-template is not deployed; this stage exists so forks have a working template.
# Copy only core schema + node-template's own migrations + its drizzle config.
FROM base AS migrator
WORKDIR /app

COPY --from=builder /app/package.json /app/pnpm-lock.yaml /app/pnpm-workspace.yaml ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/drizzle.config.ts ./drizzle.config.ts
COPY --from=builder /app/packages/db-schema/src ./packages/db-schema/src
COPY --from=builder /app/app/src/shared/db ./app/src/shared/db
COPY --from=builder /app/app/src/adapters/server/db/migrations ./app/src/adapters/server/db/migrations

CMD ["tsx", "node_modules/drizzle-kit/bin.cjs", "migrate", "--config=drizzle.config.ts"]

# Runner – lean production image
FROM node:24.24-alpine AS runner
WORKDIR /app

# Create non-root user
RUN addgroup --system --gid 1001 nodejs \
  && adduser --system --uid 1001 nextjs \
  && apk add --no-cache curl ripgrep git

ENV NODE_ENV=production
ENV PORT=3200
ENV HOSTNAME=0.0.0.0
ENV LOG_FORMAT=json

# Codex CLI for BYO-AI ChatGPT execution.
# Standalone output tracing can't detect spawned binaries.
# Install globally ahead of app COPY layers so app-only edits reuse this layer.
ENV PNPM_HOME="/usr/local/share/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable && corepack prepare pnpm@9.12.2 --activate && pnpm add -g @openai/codex@0.116.0 @openai/codex-sdk@0.116.0

LABEL org.opencontainers.image.title="cogni-node-template"

# Copy standalone bundle (includes production dependencies)
# outputFileTracingRoot=../ means standalone output mirrors this repo-root workspace.
COPY --from=builder --chown=nextjs:nodejs /app/app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/app/.next/static ./app/.next/static
COPY --from=builder --chown=nextjs:nodejs /app/app/public ./app/public

# Repo-spec: DAO config (node_id, chain, governance).
COPY --from=builder --chown=nextjs:nodejs /app/.cogni ./.cogni

# Postgres migrator: base node-app deployment runs `node $NODE_NAME/app/migrate.mjs $NODE_NAME/app/migrations`
# as an initContainer. The runner needs the shared wrapper + this node's migrations folder
# colocated at the expected paths. Mirrors operator/Dockerfile (task.0370 step 1).
COPY --from=builder --chown=nextjs:nodejs /app/app/src/adapters/server/db/migrations /app/app/migrations
COPY --from=builder --chown=nextjs:nodejs /app/scripts/db/migrate.mjs /app/app/migrate-core.mjs
COPY --from=builder --chown=nextjs:nodejs /app/scripts/db/poly-hydration-migrate.mjs /app/app/migrate.mjs
COPY --from=builder --chown=nextjs:nodejs /app/scripts/db/poly-hydration-indexes.mjs /app/app/poly-hydration-indexes.mjs
# Doltgres migrate runner — task.5077: applies @cogni/node-template-doltgres-schema
# migrations against `knowledge_node_template`, then stamps a dolt_commit so DDL
# lands in dolt_log.
COPY --from=builder --chown=nextjs:nodejs /app/app/src/adapters/server/db/doltgres-migrations /app/app/doltgres-migrations
# Doltgres migrator + verifier — shared scripts (parity with the Postgres
# migrate.mjs COPY above). Verifier is sibling-imported by migrate-doltgres.mjs
# and runs the post-migrate schema check before any tracking-row stamping,
# closing the silent-skip gap from drizzle-orm's folderMillis-only "applied?"
# check.
# Public migrator is outside Next's traced app graph.
COPY --from=builder --chown=nextjs:nodejs /app/node_modules/@cogni-dao/knowledge-store/dist /app/node_modules/@cogni-dao/knowledge-store/dist
COPY --from=builder --chown=nextjs:nodejs /app/node_modules/@cogni-dao/knowledge-store/package.json /app/node_modules/@cogni-dao/knowledge-store/package.json
COPY --from=builder --chown=nextjs:nodejs /app/scripts/db/migrate-doltgres.mjs /app/app/migrate-doltgres.mjs
COPY --from=builder --chown=nextjs:nodejs /app/scripts/db/verify-doltgres-schema.mjs /app/app/verify-doltgres-schema.mjs

# The global install has broken symlinks (pnpm v10 CAS). This COPY places the real
# platform binary where the SDK's createRequire chain finds it. See bug.0224.
COPY --from=builder --chown=nextjs:nodejs /tmp/codex-native/@openai/ ./node_modules/@openai/

# MCP server config — parseMcpConfigFromEnv reads config/mcp.servers.json relative to CWD.
# Next.js standalone does process.chdir(__dirname) → CWD becomes /app/app at runtime.
COPY --from=builder --chown=nextjs:nodejs /app/config/mcp.servers.json ./app/config/mcp.servers.json

# Build SHA plumbing: CI passes --build-arg BUILD_SHA=${GITHUB_SHA}; app reads APP_BUILD_SHA at runtime.
# Placed last so cache invalidation from a new commit only rebuilds the trailing metadata layer,
# not the expensive upstream COPY + pnpm-add-codex layers.
# No default: if CI forgets to pass the arg, APP_BUILD_SHA is empty and the pod visibly reports it.
ARG BUILD_SHA
ENV APP_BUILD_SHA=$BUILD_SHA

# bug.5183: bake a SHA-addressed marker into the static layer so the external
# candidate gate can prove the served browser assets and `/version` came from
# the same image. The SHA-unique path also prevents cross-build cache aliasing.
RUN if [ -n "$BUILD_SHA" ]; then \
      mkdir -p ./app/public/__cogni-build && \
      printf '%s' "$BUILD_SHA" > "./app/public/__cogni-build/${BUILD_SHA}.txt" && \
      chown -R nextjs:nodejs ./app/public/__cogni-build; \
    fi

USER nextjs

EXPOSE 3200

HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=3 \
  CMD curl -fsS http://localhost:3200/livez || exit 1

CMD ["node", "app/server.js"]
