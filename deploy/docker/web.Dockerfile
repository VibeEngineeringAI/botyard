# syntax=docker/dockerfile:1
# The Botyard web client behind nginx, which also proxies /api and /hooks to the server so
# the browser sees one origin. Build from the repository root:
#   docker build -f deploy/docker/web.Dockerfile -t botyard-web .
FROM node:26.8.1-bookworm-slim AS build
RUN npm install -g pnpm@12.18.0
WORKDIR /app
# Copy workspace manifests first so dependency installation stays cached across source edits.
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY --parents apps/*/package.json packages/*/package.json ./
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --filter "@botyard/web..."
COPY packages/core ./packages/core
COPY apps/web ./apps/web
RUN pnpm --filter @botyard/web build

FROM nginxinc/nginx-unprivileged:stable-alpine
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
COPY deploy/docker/nginx.conf.template /etc/nginx/templates/default.conf.template
# Where the API lives. The Helm chart replaces the whole config; this default is for plain `docker run`.
ENV BOTYARD_SERVER_URL=http://botyard-server:8787
EXPOSE 8080
