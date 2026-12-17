# syntax=docker/dockerfile:1
# Multi-stage monorepo build for Unit Talk V2 pipeline services.
# Targets: api | worker | ingestor | discord-bot
# Build: docker build --target <service> -t unit-talk/<service> .

# ── Stage 1: builder ─────────────────────────────────────────────────────────
FROM node:22-alpine AS builder
WORKDIR /repo

RUN corepack enable && corepack prepare pnpm@10.29.3 --activate

# Layer-cache package manifests separately from source
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json tsconfig.json tsconfig.base.json ./
COPY packages/alert-runtime/package.json packages/alert-runtime/
COPY packages/config/package.json            packages/config/
COPY packages/contracts/package.json         packages/contracts/
COPY packages/db/package.json                packages/db/
COPY packages/domain/package.json            packages/domain/
COPY packages/observability/package.json     packages/observability/
COPY packages/presentation-cards/package.json packages/presentation-cards/
COPY packages/verification/package.json      packages/verification/
COPY apps/api/package.json                   apps/api/
COPY apps/worker/package.json                apps/worker/
COPY apps/ingestor/package.json              apps/ingestor/
COPY apps/discord-bot/package.json           apps/discord-bot/
COPY apps/alert-agent/package.json           apps/alert-agent/
COPY apps/command-center/package.json        apps/command-center/
COPY apps/smart-form/package.json            apps/smart-form/

RUN pnpm install --frozen-lockfile

# Copy all source — root tsconfig.json references all apps, so tsc -b needs
# the full workspace present even for apps not being containerized.
COPY . .


# ── Stage 2: api ─────────────────────────────────────────────────────────────
FROM node:22-alpine AS api
WORKDIR /repo

ARG UNIT_TALK_GIT_SHA=unknown
ARG UNIT_TALK_BUILD_TIMESTAMP=unknown
ARG UNIT_TALK_SCORER_RUNTIME_VERSION=candidate-scoring-ownership-v1

COPY --from=builder /repo/node_modules           ./node_modules
COPY --from=builder /repo/packages               ./packages
COPY --from=builder /repo/apps/api               ./apps/api
COPY --from=builder /repo/.env.example           ./.env.example
COPY --from=builder /repo/package.json           ./package.json

# Packages export from ./src/index.ts (not dist/), so the whole monorepo runs
# via tsx. tsx is in /repo/node_modules/.bin/tsx (copied from builder).

ENV NODE_ENV=production
ENV UNIT_TALK_GIT_SHA=${UNIT_TALK_GIT_SHA}
ENV UNIT_TALK_BUILD_TIMESTAMP=${UNIT_TALK_BUILD_TIMESTAMP}
ENV UNIT_TALK_SCORER_RUNTIME_VERSION=${UNIT_TALK_SCORER_RUNTIME_VERSION}
# Recap cards (WORK-2026121592): as for the worker's pick cards, this must be set
# before the process starts. Set later, the card silently uses another font.
ENV FONTCONFIG_FILE=/repo/packages/presentation-cards/fonts/fonts.conf
LABEL org.opencontainers.image.revision=${UNIT_TALK_GIT_SHA}
LABEL org.opencontainers.image.created=${UNIT_TALK_BUILD_TIMESTAMP}
EXPOSE 4000

HEALTHCHECK --interval=10s --timeout=5s --start-period=20s --retries=5 \
  CMD wget -qO- http://localhost:4000/health || exit 1

CMD ["node_modules/.bin/tsx", "apps/api/src/index.ts"]

# ── Stage 3: worker ───────────────────────────────────────────────────────────
FROM node:22-alpine AS worker
WORKDIR /repo

COPY --from=builder /repo/node_modules           ./node_modules
COPY --from=builder /repo/packages               ./packages
COPY --from=builder /repo/apps/worker            ./apps/worker
COPY --from=builder /repo/.env.example           ./.env.example
COPY --from=builder /repo/package.json           ./package.json

ENV NODE_ENV=production
# Pick cards (WORK-2026121553): must be set before the process starts. Set later,
# the card silently uses another font.
ENV FONTCONFIG_FILE=/repo/packages/presentation-cards/fonts/fonts.conf

CMD ["node_modules/.bin/tsx", "apps/worker/src/index.ts"]

# ── Stage 4: ingestor ─────────────────────────────────────────────────────────
FROM node:22-alpine AS ingestor
WORKDIR /repo

COPY --from=builder /repo/node_modules           ./node_modules
COPY --from=builder /repo/packages               ./packages
COPY --from=builder /repo/apps/ingestor          ./apps/ingestor
COPY --from=builder /repo/.env.example           ./.env.example
COPY --from=builder /repo/package.json           ./package.json

ENV NODE_ENV=production

CMD ["node_modules/.bin/tsx", "apps/ingestor/src/index.ts"]

# ── Stage 5: discord-bot ──────────────────────────────────────────────────────
FROM node:22-alpine AS discord-bot
WORKDIR /repo

COPY --from=builder /repo/node_modules           ./node_modules
COPY --from=builder /repo/packages               ./packages
COPY --from=builder /repo/apps/discord-bot       ./apps/discord-bot
COPY --from=builder /repo/.env.example           ./.env.example
COPY --from=builder /repo/package.json           ./package.json

ENV NODE_ENV=production

CMD ["node_modules/.bin/tsx", "apps/discord-bot/src/main.ts"]
