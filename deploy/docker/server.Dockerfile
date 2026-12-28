# syntax=docker/dockerfile:1
# The Botyard server. Build from the repository root:
#   docker build -f deploy/docker/server.Dockerfile -t botyard-server .
#
# Optional targets & build args:
#   --target guest                    Build a standalone /opt/unkernel Alpine+Chromium guest data image.
#   --target test                     Build an image with devDependencies + vitest for CI VM tests.
#   --target all-in-one               Build a single container that also serves the built web client.
#   --build-arg GUEST_IMAGE=<ref>     Reuse a prebuilt guest image instead of rebuilding Alpine+Chromium.
#   --build-context alpine-apks=<dir> Use an alpine-chromium-apks.tar you already have instead of
#                                     downloading it (about 430 MB) from the GitHub release.
#   --build-arg INCLUDE_STORAGE_AWS=1|0   (default: 1; covers AWS S3/DynamoDB and SeaweedFS/MinIO S3)
#   --build-arg INCLUDE_STORAGE_GCP=1|0   (default: 0)
#   --build-arg INCLUDE_STORAGE_AZURE=1|0 (default: 0)
#   --build-arg INCLUDE_SHIRUDO=1|0       (default: 1; opt-in at runtime via BOTYARD_SHIRUDO_DISK_GUARD=required)

# Global build arg: defaults to the inline `guest-build` stage; override with a registry image
# built via `--target guest` to decouple the ~2.15 GB guest rootfs from code-only server deploys.
ARG GUEST_IMAGE=guest-build

FROM scratch AS alpine-apks

# Compile unprivileged worker launchers against the exact runtime base image so glibc matches.
FROM node:26.8.1-bookworm-slim AS worker-launcher
ARG INCLUDE_SHIRUDO=1
RUN apt-get update \
  && apt-get install -y --no-install-recommends gcc libc6-dev linux-libc-dev \
  && rm -rf /var/lib/apt/lists/*
COPY deploy/shirudo/landlock-worker.c deploy/shirudo/worker.c deploy/shirudo/protocol.h /src/
RUN mkdir -p /out \
  && cc -std=c11 -Os -Wall -Wextra -Werror -o /out/botyard-landlock-worker /src/landlock-worker.c \
  && if [ "$INCLUDE_SHIRUDO" = "1" ]; then \
       cc -std=c11 -Os -Wall -Wextra -Werror -o /out/botyard-shirudo-worker /src/worker.c; \
     fi

# Shared workspace manifest layer for reproducible frozen-lockfile installs.
FROM node:26.8.1-bookworm-slim AS deps-base
RUN npm install -g pnpm@12.18.0
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY --parents apps/*/package.json packages/*/package.json ./

# Production dependencies only: Node 26 runs erasable-syntax TypeScript directly, so tsx,
# esbuild, vitest, typescript, and @types/* are omitted from the runtime image.
FROM deps-base AS deps-prod
ARG INCLUDE_STORAGE_AWS=1
ARG INCLUDE_STORAGE_GCP=0
ARG INCLUDE_STORAGE_AZURE=0
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
  set -eu; \
  filters="--filter @botyard/server..."; \
  if [ "$INCLUDE_STORAGE_AWS" != "1" ]; then filters="$filters --filter !@botyard/storage-aws"; fi; \
  if [ "$INCLUDE_STORAGE_GCP" != "1" ]; then filters="$filters --filter !@botyard/storage-gcp"; fi; \
  if [ "$INCLUDE_STORAGE_AZURE" != "1" ]; then filters="$filters --filter !@botyard/storage-azure"; fi; \
  pnpm install --frozen-lockfile --prod $filters; \
  rm -rf apps/web apps/desktop apps/mobile; \
  if [ "$INCLUDE_STORAGE_AWS" != "1" ]; then rm -rf packages/storage-aws apps/server/node_modules/@botyard/storage-aws; fi; \
  if [ "$INCLUDE_STORAGE_GCP" != "1" ]; then rm -rf packages/storage-gcp apps/server/node_modules/@botyard/storage-gcp; fi; \
  if [ "$INCLUDE_STORAGE_AZURE" != "1" ]; then rm -rf packages/storage-azure apps/server/node_modules/@botyard/storage-azure; fi

# Full dependency graph (with vitest/tsx) used only when building `--target test`.
FROM deps-base AS deps-dev
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
  pnpm install --frozen-lockfile --filter "@botyard/server..."

# Bake Chromium into the read-only Alpine guest root. Skipped completely when GUEST_IMAGE is supplied.
FROM deps-prod AS guest-build
COPY apps/server/src/modules/coordinator/alpine-build-inputs.ts \
     apps/server/src/modules/coordinator/alpine-chromium.packages \
     apps/server/src/modules/coordinator/alpine-repository-archive.ts \
     apps/server/src/modules/coordinator/alpine-image.ts \
     apps/server/src/modules/coordinator/build-alpine-chromium.ts \
     apps/server/src/modules/coordinator/fetch-alpine-archive.ts \
     apps/server/src/modules/coordinator/install-alpine-chromium.ts \
     apps/server/src/modules/coordinator/
RUN apt-get update \
  && apt-get install -y --no-install-recommends e2fsprogs \
  && rm -rf /var/lib/apt/lists/*
ENV UNKERNEL_CACHE_DIR=/opt/unkernel
RUN install -d -o node -g node /opt/unkernel
USER node
RUN --mount=from=alpine-apks,target=/apk-inputs \
    set -eu; \
    archive=/apk-inputs/alpine-chromium-apks.tar; \
    if [ ! -f "$archive" ]; then \
      archive=/tmp/alpine-chromium-apks.tar; \
      node apps/server/src/modules/coordinator/fetch-alpine-archive.ts "$archive"; \
    fi; \
    if [ -f "$archive" ]; then export BOTYARD_ALPINE_ARCHIVE="$archive"; fi; \
    timeout --kill-after=15s 15m node apps/server/src/modules/coordinator/build-alpine-chromium.ts; \
    rm -f /tmp/alpine-chromium-apks.tar

# Publishable standalone guest data image (`docker build --target guest ...`).
FROM scratch AS guest
COPY --from=guest-build --chown=root:root /opt/unkernel /opt/unkernel

# Resolves either to the inline `guest-build` stage or to a prebuilt external `GUEST_IMAGE`.
FROM ${GUEST_IMAGE} AS guest-source

# Stage only the runtime server and workspace package sources (excluding tests and unused clouds).
FROM node:26.8.1-bookworm-slim AS server-src
ARG INCLUDE_STORAGE_AWS=1
ARG INCLUDE_STORAGE_GCP=0
ARG INCLUDE_STORAGE_AZURE=0
COPY apps/server/src /src/apps/server/src
COPY packages/core/src /src/packages/core/src
COPY packages/queue/src /src/packages/queue/src
COPY packages/storage-local/src /src/packages/storage-local/src
COPY packages/storage-aws/src /src/packages/storage-aws/src
COPY packages/storage-gcp/src /src/packages/storage-gcp/src
COPY packages/storage-azure/src /src/packages/storage-azure/src
COPY scripts/migrate-objects-to-s3.ts scripts/backup-restore-drill.sh scripts/rotate-secrets.ts /src/scripts/
RUN set -eu; \
  if [ "$INCLUDE_STORAGE_AWS" != "1" ]; then rm -rf /src/packages/storage-aws; fi; \
  if [ "$INCLUDE_STORAGE_GCP" != "1" ]; then rm -rf /src/packages/storage-gcp; fi; \
  if [ "$INCLUDE_STORAGE_AZURE" != "1" ]; then rm -rf /src/packages/storage-azure; fi; \
  find /src -type f \( -name '*.test.ts' -o -name '*.fixture.ts' \) -delete; \
  rm -rf /src/packages/core/src/testing

# Shared runtime OS base with guest image layered BEFORE app dependencies and source code
# so code-only deploys reuse the cached ~2.15 GB /opt/unkernel layer.
FROM node:26.8.1-bookworm-slim AS runtime-base
# e2fsprogs: formats each computer's data disk (mkfs.ext4) and grows it (e2fsck, resize2fs).
# tini: reaps VM child processes cleanly.
RUN apt-get update \
  && apt-get install -y --no-install-recommends e2fsprogs tini \
  && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    BOTYARD_REQUIRE_CHROMIUM=1 \
    UNKERNEL_CACHE_DIR=/opt/unkernel \
    BOTYARD_DATA_DIR=/data \
    BOTYARD_PORT=8787
COPY --from=guest-source --chown=root:root /opt/unkernel /opt/unkernel
COPY --from=worker-launcher /out/ /usr/local/libexec/
RUN mkdir -p /data && chown node:node /data

# CI / integration test target (`docker build --target test ...`) with vitest and test suites.
FROM runtime-base AS test
ENV NODE_ENV=test
COPY --from=deps-dev /app /app
COPY tsconfig.base.json /app/
COPY apps/server /app/apps/server
COPY packages /app/packages
COPY deploy/shirudo/verify.mjs /app/deploy/shirudo/verify.mjs
USER node
WORKDIR /app/apps/server
ENTRYPOINT ["tini", "--"]
CMD ["node_modules/.bin/vitest", "run"]

# Web client production build used only when building `--target all-in-one`.
FROM deps-base AS web-build
COPY tsconfig.base.json ./
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
  pnpm install --frozen-lockfile --filter "@botyard/web..."
COPY packages/core ./packages/core
COPY apps/web ./apps/web
RUN pnpm --filter @botyard/web build

# Single-container all-in-one target (`docker build --target all-in-one ...`) bundling the web client.
FROM runtime-base AS all-in-one
ENV BOTYARD_LANDLOCK_WORKER=best-effort \
    BOTYARD_WEB_DIR=/app/web
COPY --from=deps-prod /app /app
COPY --from=server-src /src/ /app/
COPY --from=web-build --chown=root:root /app/apps/web/dist /app/web
USER node
WORKDIR /app/apps/server
EXPOSE 8787
VOLUME ["/data"]
ENTRYPOINT ["tini", "--"]
CMD ["node", "src/index.ts"]

# Final slim production runtime image (default target).
FROM runtime-base AS runtime
# Enable Landlock worker confinement by default in standalone containers (degrades cleanly on
# kernels < 6.2 unless overridden with BOTYARD_LANDLOCK_WORKER=required, or disable with =off).
ENV BOTYARD_LANDLOCK_WORKER=best-effort
COPY --from=deps-prod /app /app
COPY --from=server-src /src/ /app/
USER node
WORKDIR /app/apps/server
EXPOSE 8787
VOLUME ["/data"]
ENTRYPOINT ["tini", "--"]
CMD ["node", "src/index.ts"]
