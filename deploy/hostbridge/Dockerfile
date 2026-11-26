# Restricted, read-only host bridge. The ONLY image that gets the Docker socket.
# Build from the repository root:  docker build -f deploy/hostbridge/Dockerfile -t aicommander-hostbridge .
ARG NODE_IMAGE=node:22-alpine
FROM ${NODE_IMAGE}
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
COPY packages/contracts/package.json packages/contracts/
COPY packages/hostbridge/package.json packages/hostbridge/
RUN npm ci --omit=dev --workspace @aicommander/hostbridge --include-workspace-root=false --no-audit --no-fund \
 && npm install -g tsx@4.20.6 --no-audit --no-fund \
 && npm cache clean --force
COPY packages/contracts/src packages/contracts/src
COPY packages/hostbridge/src packages/hostbridge/src
# Runs as root inside the container only because the Docker socket is
# root:docker on most hosts; the container has no network, no capabilities and
# a read-only root filesystem (see deploy/compose.monitoring.yaml).
CMD ["tsx", "packages/hostbridge/src/main.ts"]
