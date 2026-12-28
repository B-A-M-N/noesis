# syntax=docker/dockerfile:1

# --- Build stage ---
FROM node:22-bookworm-slim AS build
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
# Native build toolchain for better-sqlite3 (node-gyp).
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable && corepack prepare pnpm@11.24.0 --activate

WORKDIR /app
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY packages ./packages
COPY apps ./apps
COPY tsconfig.base.json tsconfig.json ./
COPY vitest.unit.config.ts vitest.integration.config.ts ./

RUN pnpm install --frozen-lockfile
RUN pnpm build
RUN pnpm typecheck
# Build a production-only node_modules by reinstalling with --prod in a
# separate prefix. pnpm workspace prune does not support --filter, so we
# deploy the server package with its workspace dependencies instead.
RUN pnpm deploy --prod --legacy --filter @noesis/server /deploy/server

# --- Runtime stage ---
FROM node:22-bookworm-slim AS runtime
# poppler-utils: PDF extraction shells out to pdfinfo/pdftotext (page-aware
# extraction + citations). Without it, uploads that work in development
# fail inside the container at runtime.
RUN groupadd --gid 1001 noesis && useradd --uid 1001 --gid noesis --create-home --shell /usr/sbin/nologin noesis \
  && apt-get update \
  && apt-get install -y --no-install-recommends poppler-utils tesseract-ocr \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production
ENV NOESIS_HOST=0.0.0.0
ENV NOESIS_PORT=8787
ENV NOESIS_DATA_DIR=/data
ENV NOESIS_WEB_ROOT=/app/apps/web/dist

COPY --from=build --chown=noesis:noesis /deploy/server ./apps/server
COPY --from=build --chown=noesis:noesis /app/apps/web/dist ./apps/web/dist
COPY --from=build --chown=noesis:noesis /app/package.json ./package.json
COPY --from=build --chown=noesis:noesis /app/pnpm-workspace.yaml ./pnpm-workspace.yaml

# Build identity: /api/v1/health reports `.build` from `.release-commit` in
# the RELEASE ROOT (auth.ts resolves four levels up from dist/routes/). For
# this image that root is /app. Without it the container reports "dev", which
# makes a containerized deployment unverifiable by identity checks.
ARG NOESIS_BUILD_COMMIT=dev
ARG NOESIS_SCHEMA_VERSION=""
RUN printf '%s\n' "${NOESIS_BUILD_COMMIT}" > /app/.release-commit \
  && chmod 0444 /app/.release-commit \
  && chown noesis:noesis /app/.release-commit \
  && if [ -n "${NOESIS_SCHEMA_VERSION}" ]; then \
       printf '%s\n' "${NOESIS_SCHEMA_VERSION}" > /app/.release-schema; \
       chmod 0444 /app/.release-schema; \
       chown noesis:noesis /app/.release-schema; \
     fi

# Persistent storage and secret mount points.
RUN mkdir -p /data /run/secrets && chown -R noesis:noesis /data /run/secrets

USER noesis

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/api/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "--enable-source-maps", "apps/server/dist/main.js"]
