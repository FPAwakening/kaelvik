# syntax=docker/dockerfile:1
# The team control plane: sign-in, signed policy, model gateway, approvals,
# audit, the admin console, and the unattended runner. One image; the data
# lives in the /data volume (embedded database + signing key).

# ---------- the security core ----------
FROM rust:1.90-slim AS core
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
RUN cargo build --release -p kaelvik-core

# ---------- the TypeScript workspace ----------
FROM node:22-slim AS build
RUN corepack enable
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages ./packages
COPY apps ./apps
# Only the server, its console and the CLI the runner spawns — the desktop
# and its Electron payload are never installed.
RUN pnpm install --frozen-lockfile \
      --filter @kaelvik/server... \
      --filter @kaelvik/cli... \
      --filter @kaelvik/admin... \
 && pnpm --filter @kaelvik/server... --filter @kaelvik/cli... --filter @kaelvik/admin... \
      build

# ---------- runtime ----------
FROM node:22-slim
# git: the runner clones repositories and keeps subagent worktrees.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY --from=core /src/target/release/kaelvik-core /opt/kaelvik/bin/kaelvik-core
WORKDIR /app
COPY --from=build /src /app
RUN mkdir -p /data && chown node:node /data
ENV NODE_ENV=production \
    KAELVIK_SERVER_HOST=0.0.0.0 \
    KAELVIK_SERVER_PORT=7420 \
    KAELVIK_SERVER_DATA=/data \
    KAELVIK_CORE=/opt/kaelvik/bin/kaelvik-core
EXPOSE 7420
VOLUME ["/data"]
USER node
CMD ["node", "apps/server/dist/main.js"]
