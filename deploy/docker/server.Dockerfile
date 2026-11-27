# syntax=docker/dockerfile:1
# The Botyard API server. Build from the repository root:
#   docker build -f deploy/docker/server.Dockerfile -t botyard-server .
# Override with --build-context alpine-apks=/directory/containing/the/archive.
FROM scratch AS alpine-apks

FROM debian:bookworm-slim AS worker-launcher
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev
COPY deploy/shirudo/worker.c deploy/shirudo/protocol.h /src/
RUN cc -std=c11 -Os -Wall -Wextra -Werror -o /botyard-shirudo-worker /src/worker.c

FROM node:26.8.1-bookworm-slim AS deps
RUN npm install -g pnpm@12.18.0
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY --parents apps/*/package.json packages/*/package.json ./
# The server and the workspace packages it uses (all storage backends included). It runs
# from TypeScript source through tsx, so the dev dependencies stay.
RUN pnpm install --frozen-lockfile --filter "@botyard/server..."
FROM deps AS guest
COPY apps/server/src/modules/coordinator/alpine-build-inputs.ts \
     apps/server/src/modules/coordinator/alpine-chromium.packages \
     apps/server/src/modules/coordinator/alpine-repository-archive.ts \
     apps/server/src/modules/coordinator/alpine-image.ts \
     apps/server/src/modules/coordinator/build-alpine-chromium.ts \
     apps/server/src/modules/coordinator/install-alpine-chromium.ts \
     apps/server/src/modules/coordinator/
# Bake Chromium into the read-only Alpine guest root before packaging the server.
RUN apt-get update && apt-get install -y --no-install-recommends e2fsprogs
ENV UNKERNEL_CACHE_DIR=/opt/unkernel
RUN install -d -o node -g node /opt/unkernel
USER node
RUN --mount=from=alpine-apks,target=/apk-inputs \
    if [ -f /apk-inputs/alpine-chromium-apks.tar ]; then \
      export BOTYARD_ALPINE_ARCHIVE=/apk-inputs/alpine-chromium-apks.tar; \
    else echo "Building from the pinned packages on the Alpine mirror."; fi \
    && timeout --kill-after=15s 15m node apps/server/src/modules/coordinator/build-alpine-chromium.ts

FROM node:26.8.1-bookworm-slim
# e2fsprogs: the coordinator formats each computer's data disk with mkfs.ext4 and grows it with e2fsck and
# resize2fs. tini: reaps VM child processes.
RUN apt-get update \
  && apt-get install -y --no-install-recommends e2fsprogs tini \
  && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    BOTYARD_REQUIRE_CHROMIUM=1 \
    UNKERNEL_CACHE_DIR=/opt/unkernel \
    BOTYARD_DATA_DIR=/data \
    BOTYARD_PORT=8787
COPY --from=worker-launcher /botyard-shirudo-worker /usr/local/libexec/botyard-shirudo-worker
COPY --from=deps /app /app
COPY . /app
COPY --from=guest --chown=root:root /opt/unkernel /opt/unkernel
RUN mkdir -p /data && chown node:node /data
USER node
WORKDIR /app/apps/server
EXPOSE 8787
VOLUME ["/data"]
ENTRYPOINT ["tini", "--"]
CMD ["node_modules/.bin/tsx", "src/index.ts"]
