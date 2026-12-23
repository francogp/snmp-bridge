# syntax=docker/dockerfile:1
ARG BUILD_IMAGE=node:26.15.1-slim
ARG RUNTIME_IMAGE=node:26.15.1-alpine

# Build UI + server on slim (avoids musl native-binary quirks in vite-plus/rolldown/sass)
FROM ${BUILD_IMAGE} AS build
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    rm -f /etc/apt/apt.conf.d/docker-clean \
 && apt-get update && apt-get install -y --no-install-recommends git ca-certificates

RUN --mount=type=cache,target=/root/.npm \
    npm install -g npm@12.2.3

WORKDIR /app
COPY --link package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --allow-git=all

COPY --link tsconfig*.json vite*.config.ts index.html ./
COPY --link src/ ./src/
RUN npm run build:ui && npm run build:server \
 && find /app/dist/ui /app/dist/server /app/dist/shared -name '*.map' -delete

# Clean production dependencies on Alpine (zero leftover @scope dirs from npm prune)
FROM ${RUNTIME_IMAGE} AS prod-deps
WORKDIR /app
COPY --link package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --ignore-scripts

FROM ${RUNTIME_IMAGE} AS runtime
ARG APP_UID=1000
ARG APP_GID=1000

RUN --mount=type=cache,target=/etc/apk/cache,sharing=locked \
    apk update \
 && apk upgrade \
 && apk add net-snmp-tools \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

ENV MIBS="" \
    NODE_ENV=production \
    SQLITE_TMPDIR=/app/data/.tmp

WORKDIR /app
COPY --from=prod-deps --chown=${APP_UID}:${APP_GID} /app/package.json ./package.json
COPY --from=prod-deps --chown=${APP_UID}:${APP_GID} /app/node_modules ./node_modules
COPY --from=build --chown=${APP_UID}:${APP_GID} /app/dist/ui ./dist/ui
COPY --from=build --chown=${APP_UID}:${APP_GID} /app/dist/server ./dist/server
COPY --from=build --chown=${APP_UID}:${APP_GID} /app/dist/shared ./dist/shared
RUN install -d -o ${APP_UID} -g ${APP_GID} /app/data /app/data/.tmp

USER ${APP_UID}:${APP_GID}
LABEL org.opencontainers.image.source="https://github.com/francogp/snmp-bridge"
EXPOSE 8010
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "dist/server/healthcheck.js"]
ENTRYPOINT ["node", "dist/server/main.js"]
