# Goobster - multi-arch Dockerfile (works on amd64 and arm64, incl. Raspberry Pi 4B)
#
# Build:  docker build -t goobster .
# Run:    docker run -d --name goobster \
#             -v ./config.json:/app/config.json:ro \
#             -v goobster-data:/app/data \
#             -v goobster-logs:/app/logs \
#             goobster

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

# System dependencies:
#  - ffmpeg: audio playback/transcoding (native multi-arch, replaces ffmpeg-static)
#  - python3 + pip: spotdl / yt-dlp for music downloads
#  - build-essential + python-is-python3: native module builds (@discordjs/opus, better-sqlite3, sodium-native)
#  - curl: container health check
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    python3 \
    python3-pip \
    python3-venv \
    build-essential \
    ca-certificates \
    curl \
    bubblewrap \
    git \
    && rm -rf /var/lib/apt/lists/*

# Python tools in an isolated venv
RUN python3 -m venv /opt/venv && \
    /opt/venv/bin/pip install --no-cache-dir --upgrade pip yt-dlp spotdl
ENV PATH="/opt/venv/bin:$PATH"

WORKDIR /app

# Install Node dependencies first for better layer caching
# On arm64, @discordjs/opus may fall back to a source build; its gyp config
# omits OPUS_ARM_MAY_HAVE_NEON_INTR, breaking the NEON code under newer GCC
# (see https://github.com/discordjs/opus/issues/175), so define it here.
# Stage only server workspaces. The portal ships as prebuilt assets.
COPY package*.json ./
COPY packages/core/package.json packages/core/
COPY apps/bot/package.json apps/bot/
COPY apps/api/package.json apps/api/
COPY apps/manager/package.json apps/manager/
COPY apps/mcp/package.json apps/mcp/
COPY apps/sandbox/package.json apps/sandbox/
RUN if [ "$(uname -m)" = "aarch64" ]; then export CFLAGS="-DOPUS_ARM_MAY_HAVE_NEON_INTR"; fi && \
    npm ci --omit=dev --workspaces --no-audit --no-fund

# Copy application source
COPY . .
COPY --from=web /app/apps/web/dist /app/apps/web/dist

# Goobster's own documentation ships in the image (documentation/**/*.md +
# README.md) and is seeded into the database on every start. Validate the
# corpus at build time so a malformed doc fails here, not at runtime.
RUN node scripts/seed-self-docs.js --check

# Runtime directories
RUN mkdir -p data/music data/ambience data/images data/playlists cache/music logs

# Health check against the built-in Express endpoint
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 \
    CMD curl -f http://localhost:3000/health || exit 1

EXPOSE 3000

CMD ["sh", "-c", "node apps/bot/deploy-commands.js && node apps/bot/index.js"]
