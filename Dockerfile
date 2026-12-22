# syntax=docker/dockerfile:1
ARG NODE_IMAGE=node:26-slim

FROM ${NODE_IMAGE} AS build
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    rm -f /etc/apt/apt.conf.d/docker-clean \
 && apt-get update && apt-get install -y --no-install-recommends git ca-certificates

WORKDIR /app
COPY --link package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm install -g npm@12.2.3 && npm ci --allow-git=all

COPY --link tsconfig*.json vite*.config.ts index.html ./
COPY --link src/ ./src/
RUN npm run build:ui && npm run build:plugin && npm run build:server
RUN npm prune --omit=dev

FROM ${NODE_IMAGE} AS runtime
ARG APP_UID=1000
ARG APP_GID=1000

RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    rm -f /etc/apt/apt.conf.d/docker-clean \
 && apt-get update && apt-get install -y --no-install-recommends snmp

ENV MIBS="" \
    NODE_ENV=production

WORKDIR /app
COPY --from=build --chown=${APP_UID}:${APP_GID} /app/package.json ./package.json
COPY --from=build --chown=${APP_UID}:${APP_GID} /app/node_modules ./node_modules
COPY --from=build --chown=${APP_UID}:${APP_GID} /app/dist ./dist
RUN install -d -o ${APP_UID} -g ${APP_GID} /app/data

USER ${APP_UID}:${APP_GID}
LABEL org.opencontainers.image.source="https://github.com/francogp/snmp-bridge"
EXPOSE 8010
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "dist/server/healthcheck.js"]
ENTRYPOINT ["node", "dist/server/main.js"]
