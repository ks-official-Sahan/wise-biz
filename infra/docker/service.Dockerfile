# One image recipe for the Node services (api, workers, realtime, mcp-store).
#   docker build -f infra/docker/service.Dockerfile --build-arg APP=api -t wise-biz/api .
# Node 24 runs the TypeScript sources directly, so there is no compile step. Workspace packages stay symlinked (not
# copied by `pnpm deploy`): Node refuses to strip types from files under node_modules.
ARG NODE_VERSION=24
FROM node:${NODE_VERSION}-slim AS deps
ARG APP
ENV PNPM_HOME=/pnpm CI=true
RUN corepack enable
WORKDIR /repo
# Layer 1 depends on the lockfile and the pnpm settings only: it is rebuilt when a dependency changes, never when source
# does. Dependency install scripts stay off, as in the install below. `pnpm fetch` puts every production package into the store without reading any workspace manifest.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc ./
COPY patches ./patches
RUN --mount=type=cache,id=pnpm,target=/pnpm/store --mount=type=cache,id=pnpm-meta,target=/root/.cache/pnpm \
    pnpm --config.ignore-scripts=true fetch --prod
COPY . .
# Production dependencies of this app and of the workspace packages it uses, linked from the store (no network).
RUN --mount=type=cache,id=pnpm,target=/pnpm/store --mount=type=cache,id=pnpm-meta,target=/root/.cache/pnpm \
    pnpm install --offline --frozen-lockfile --prod --filter "@wise-biz/${APP}..." --ignore-scripts
# Scripts stay off for every dependency, except the one native client: @confluentinc/kafka-javascript downloads its
# prebuilt librdkafka binding in its install script (needs network; docs/adr/0045-kafka-native-binary-in-images.md).
# Skipped for apps that do not depend on it. `ls` then `test` fails the build if the binding did not land.
RUN set -eu; \
    pkg=$(ls -d node_modules/.pnpm/@confluentinc+kafka-javascript@*/node_modules/@confluentinc/kafka-javascript 2>/dev/null | head -1 || true); \
    if [ -n "$pkg" ]; then \
      pnpm rebuild @confluentinc/kafka-javascript; \
      test -n "$(find "$pkg/build" -name '*.node' | head -1)"; \
    fi

FROM node:${NODE_VERSION}-slim AS run
ARG APP
# HTTP port to probe and expose: 3001 api, 3002 realtime (also set REALTIME_PORT at runtime), empty for workers.
ARG PORT=3001
ENV NODE_ENV=production APP=${APP} HEALTH_PORT=${PORT}
WORKDIR /repo
COPY --from=deps --chown=node:node /repo /repo
# The services only run `node`. npm and corepack ship their own copies of undici and brace-expansion, which the HIGH and
# CRITICAL image scan flags (v0.2.0 run); removing them leaves nothing to patch and a smaller image.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
# Non-root, read-only root filesystem (run with --read-only; /tmp is the only writable path).
USER node
WORKDIR /repo/apps/${APP}
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD node -e "const p=process.env.HEALTH_PORT;if(!p)process.exit(0);fetch('http://127.0.0.1:'+p+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "src/main.ts"]
