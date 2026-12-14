# Api service for the compose `full` profile: the web portal backend with
# no Discord gateway connection. Needs ffmpeg (Observatory renders) and a
# Python venv path for the sandbox, but not the music-download toolchain
# or the Opus NEON build flag.
#
# Build the portal without installing the server's native dependencies.

FROM node:22-bookworm-slim AS web
WORKDIR /app
COPY package*.json ./
COPY apps/web/package.json apps/web/
RUN npm ci --workspace=@goobster/web --no-audit --no-fund
COPY apps/web apps/web
COPY packages/core/features packages/core/features
COPY scripts/lib/frontendChunks.js scripts/lib/
COPY README.md ./
COPY documentation documentation
RUN npm run build -w @goobster/web

FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    python3 \
    python3-venv \
    build-essential \
    ca-certificates \
    curl \
    git \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Stage only server workspaces. The portal ships as prebuilt assets.
COPY package*.json ./
COPY packages/core/package.json packages/core/
COPY apps/bot/package.json apps/bot/
COPY apps/api/package.json apps/api/
COPY apps/manager/package.json apps/manager/
COPY apps/mcp/package.json apps/mcp/
COPY apps/sandbox/package.json apps/sandbox/
RUN npm ci --omit=dev --workspaces --no-audit --no-fund

COPY . .
COPY --from=web /app/apps/web/dist /app/apps/web/dist

RUN mkdir -p data/sandbox data/images logs

HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 \
    CMD curl -f http://localhost:3100/health || exit 1

EXPOSE 3100

CMD ["node", "apps/api/index.js"]
