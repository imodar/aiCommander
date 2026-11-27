# Commander server image: API + built web UI in one process.
# Build and run from the repository root:
#   docker compose -f deploy/compose.yaml up -d --build
# Behind a Docker Hub rate limit, add: --build-arg NODE_IMAGE=mirror.gcr.io/library/node:22-bookworm-slim
#
# Users inside the image:
#   commander (10001)  runs the server; owns /data and /secrets (0700)
#   advisor   (10002)  runs the advisor runner in its own container (compose service
#                      "advisor"): codex and claude with their own home and sign-in. That
#                      container mounts neither /data nor /secrets, and the server's
#                      container does not mount the advisor's home. They share only a
#                      unix socket, group advisor-sock (10003). No sudo, no setuid.
ARG NODE_IMAGE=node:22-bookworm-slim

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/contracts/package.json packages/contracts/
COPY packages/filestore/package.json packages/filestore/
COPY packages/hostbridge/package.json packages/hostbridge/
COPY packages/mcp/package.json packages/mcp/
COPY packages/monitoring/package.json packages/monitoring/
COPY packages/relay/package.json packages/relay/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY packages packages
COPY apps apps
RUN npm run build:web

FROM ${NODE_IMAGE}
ARG CLAUDE_CODE_VERSION=2.1.332
ARG CODEX_VERSION=0.172.0
ENV NODE_ENV=production
RUN npm install -g --no-audit --no-fund "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" \
 && npm cache clean --force \
 && groupadd -g 10001 commander && useradd -u 10001 -g 10001 -m -d /home/commander -s /usr/sbin/nologin commander \
 && groupadd -g 10003 advisor-sock \
 && groupadd -g 10002 advisor && useradd -u 10002 -g 10002 -G advisor-sock -m -d /home/advisor -s /usr/sbin/nologin advisor \
 && usermod -aG advisor-sock commander \
 && mkdir -p /data /secrets /home/advisor/work /advisor-sock \
 && chown commander:commander /data /secrets && chmod 700 /data /secrets /home/commander \
 && chown -R advisor:advisor /home/advisor && chmod 711 /home/advisor /home/advisor/work \
 && chown advisor:advisor-sock /advisor-sock && chmod 2770 /advisor-sock
COPY deploy/server/advisor-codex deploy/server/advisor-claude /usr/local/libexec/aicommander/
RUN chmod 0755 /usr/local/libexec/aicommander/*
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/contracts/package.json packages/contracts/
COPY packages/filestore/package.json packages/filestore/
COPY packages/hostbridge/package.json packages/hostbridge/
COPY packages/mcp/package.json packages/mcp/
COPY packages/monitoring/package.json packages/monitoring/
COPY packages/relay/package.json packages/relay/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY packages packages
COPY apps/server apps/server
COPY deploy/advisor-runner/runner.mjs deploy/advisor-runner/client.mjs deploy/advisor-runner/
COPY --from=build /app/apps/web/dist apps/web/dist
USER commander
ENV AICOMMANDER_DATA_ROOT=/data \
    AICOMMANDER_SECRETS_DIR=/secrets \
    AICOMMANDER_WEB_DIST=/app/apps/web/dist \
    AICOMMANDER_HOST=0.0.0.0 \
    AICOMMANDER_ALLOW_NON_LOOPBACK_BIND=1 \
    CODEX_ADVISOR_PATH=/usr/local/libexec/aicommander/advisor-codex \
    CODEX_ADVISOR_ISOLATION=runner \
    CLAUDE_ADVISOR_PATH=/usr/local/libexec/aicommander/advisor-claude \
    CODEX_ADVISOR_WORKDIR=/home/advisor/work \
    CLAUDE_ADVISOR_WORKDIR=/home/advisor/work
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s CMD ["node", "-e", "fetch('http://127.0.0.1:8787/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "--import", "tsx", "apps/server/src/main.ts"]
