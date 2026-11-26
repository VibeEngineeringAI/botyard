# syntax=docker/dockerfile:1
# The Botyard API server. Build from the repository root:
#   docker build -f deploy/docker/server.Dockerfile -t botyard-server .
FROM debian:bookworm-slim AS worker-launcher
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev
COPY deploy/shirudo/worker.c deploy/shirudo/protocol.h /src/
RUN cc -std=c11 -Os -Wall -Wextra -Werror -o /botyard-shirudo-worker /src/worker.c

FROM node:26.8.1-bookworm-slim AS deps
RUN npm install -g pnpm@12.18.0
WORKDIR /app
COPY . .
# The server and the workspace packages it uses (all storage backends included). It runs
# from TypeScript source through tsx, so the dev dependencies stay.
RUN pnpm install --frozen-lockfile --filter "@botyard/server..."
# Fetch the Alpine image bot computers boot from now, so a pod needs no download at run time.
ENV UNKERNEL_CACHE_DIR=/opt/unkernel
RUN cd apps/server && node --input-type=module -e 'const { fetchDistro } = await import("unkernel"); console.log(await fetchDistro("alpine"));'

FROM node:26.8.1-bookworm-slim
# e2fsprogs: the coordinator formats each computer's data disk with mkfs.ext4 and grows it with e2fsck and
# resize2fs. tini: reaps VM child processes.
RUN apt-get update \
  && apt-get install -y --no-install-recommends e2fsprogs tini \
  && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    UNKERNEL_CACHE_DIR=/opt/unkernel \
    BOTYARD_DATA_DIR=/data \
    BOTYARD_PORT=8787
COPY --from=worker-launcher /botyard-shirudo-worker /usr/local/libexec/botyard-shirudo-worker
COPY --from=deps /app /app
COPY --from=deps /opt/unkernel /opt/unkernel
RUN mkdir -p /data && chown node:node /data
USER node
WORKDIR /app/apps/server
EXPOSE 8787
VOLUME ["/data"]
ENTRYPOINT ["tini", "--"]
CMD ["node_modules/.bin/tsx", "src/index.ts"]
