# syntax=docker/dockerfile:1
#
# The Creator Toolset server (apps/captions) built from the pnpm workspace.
# The build context is the repository root, so this file is run through
# apps/captions/docker-compose.yml, which sets the context to ../..
#
#   cd apps/captions && docker compose up -d --build

# ---------- build stage ----------
FROM node:22-bookworm-slim AS build
# the pnpm version the root package.json pins
RUN corepack enable && corepack prepare pnpm@10.32.1 --activate
# Chromium for the export renderer is installed here and copied to the runtime stage
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /repo

# The manifests first, so the install layer stays cached while the source changes.
# apps/mac has no dependencies, but pnpm needs its manifest to see the whole workspace.
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml turbo.json ./
COPY apps/captions/package.json apps/captions/
COPY apps/mac/package.json apps/mac/
COPY apps/ios/package.json apps/ios/
COPY apps/relay/package.json apps/relay/
RUN pnpm install --frozen-lockfile
# Chromium and the production node_modules depend only on the manifests, so they are made before the
# source is copied: a source change then rebuilds only dist/, and the image's big layers stay the same.
RUN pnpm --filter @creator-toolset/captions exec playwright install chromium-headless-shell
# the CUDA provider (300 MB) is for GPU machines; the server runs ONNX models on the CPU
RUN pnpm --filter @creator-toolset/captions deploy --prod /deploy \
  && rm -f /deploy/node_modules/.pnpm/onnxruntime-node@*/node_modules/onnxruntime-node/bin/napi-v6/linux/x64/libonnxruntime_providers_*.so

COPY apps/captions apps/captions
# the DPoP proof check the server shares with the connect service (api/lib/dpop.ts imports it; the bundle carries it)
COPY apps/relay/src/dpop-proof.ts apps/relay/src/dpop-proof.ts
RUN pnpm --filter @creator-toolset/captions run build

# ---------- runtime stage ----------
FROM node:22-bookworm-slim
WORKDIR /app

# The Debian FFmpeg package is too old for reliable ProRes alpha signalling. The checksum-pinned
# FFmpeg 7 build goes to /app/runtime/ffmpeg, which the app finds without any setting.
COPY apps/captions/scripts/install-ffmpeg-runtime.sh /tmp/install-ffmpeg-runtime.sh
# zip: packaging PNG sequences
# fonts: fallback system fonts for libass (the app's own fonts ship in dist/public/fonts)
# libnss/libatk/libgbm & co: the Chromium shared libraries the export renderer loads
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates curl xz-utils zip unzip fontconfig fonts-dejavu-core \
    libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libatspi2.0-0 libcups2 \
    libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 \
    libgbm1 libpango-1.0-0 libcairo2 libasound2 \
  && rm -rf /var/lib/apt/lists/* \
  && /tmp/install-ffmpeg-runtime.sh /app/runtime \
  && rm -f /tmp/install-ffmpeg-runtime.sh /tmp/captions-ffmpeg-*.tar.xz

# what changes least first: dependencies and Chromium, then the source-made files
COPY --from=build /deploy/package.json ./package.json
COPY --from=build /deploy/node_modules ./node_modules
COPY --from=build /ms-playwright /ms-playwright
# the shipped packs (api/official-packs.ts reads ../packs from dist/)
COPY apps/captions/packs ./packs
# `docker compose exec app node scripts/doctor.mjs` checks the running install
COPY apps/captions/scripts/doctor.mjs ./scripts/doctor.mjs
COPY --from=build /repo/apps/captions/dist ./dist

ENV NODE_ENV=production
ENV PORT=3000
# project data, accounts, exports: mount a volume here
ENV DATA_DIR=/data
# fontconfig/libass cache must land somewhere writable when the root fs is read-only
ENV XDG_CACHE_HOME=/tmp/.cache
ENV XDG_CONFIG_HOME=/tmp/.config
ENV XDG_DATA_HOME=/tmp/.local/share
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
ENV CT_CHROME_NO_SANDBOX=1
RUN mkdir -p /data && chown node:node /data
# unprivileged: a compromised process can't apt-install or write outside /data and /tmp
USER node
VOLUME /data
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist/boot.js"]
