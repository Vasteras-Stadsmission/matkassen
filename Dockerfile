# syntax=docker/dockerfile:1.7
FROM node:26.15.1-alpine3.24 AS base

LABEL org.opencontainers.image.source=https://github.com/Vasteras-Stadsmission/matkassen

# Node 25+ no longer bundles corepack, so install it from npm.
RUN npm install -g corepack@0.37.0 && corepack enable

# Stage 1: Install dependencies
FROM base AS deps
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
# Enable build cache and install with better caching
RUN --mount=type=cache,target=/app/.pnpm-store \
    pnpm install --frozen-lockfile --store-dir=/app/.pnpm-store

# db:migrate and the seed script (docs/testing-guide.md) import these from node_modules.
# Next.js bundles them into the server instead, so standalone has no copy. Neither has
# dependencies of its own. -L because pnpm's entries are symlinks.
RUN mkdir /runtime-deps && cp -RL node_modules/drizzle-orm node_modules/postgres /runtime-deps/

# Stage 2: Build the application
FROM deps AS builder
COPY . .
# Set Node.js memory limit to prevent OOM errors during Next.js build
ARG NODE_MAX_OLD_SPACE_SIZE=4096
ENV NEXT_TELEMETRY_DISABLED=1
ENV NODE_OPTIONS="--max-old-space-size=${NODE_MAX_OLD_SPACE_SIZE}"
RUN --mount=type=cache,target=/app/.next/cache \
    pnpm run build

# Stage 3: Create the production image
FROM base AS runner
WORKDIR /app

# Install curl for health checks
RUN apk add --no-cache curl

# Create non-root user for security
# Running as non-root mitigates container escape vulnerabilities (CVE-2025-55183, CVE-2025-55184)
RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 --ingroup nodejs nextjs && \
    mkdir -p /home/nextjs/.cache/node/corepack && \
    chown -R nextjs:nodejs /home/nextjs

# Auth.js requirements
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"
# Timezone for consistent date handling
ENV TZ=Europe/Stockholm

# Copy standalone build with correct ownership
COPY --from=builder --chown=nextjs:nodejs /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static

# Database migrations (pnpm run db:migrate)
COPY --chown=nextjs:nodejs package.json ./
COPY --chown=nextjs:nodejs migrations ./migrations
COPY --chown=nextjs:nodejs scripts/migrate.mjs ./scripts/
COPY --chown=nextjs:nodejs app/db/database-ssl.cjs ./app/db/
COPY --from=deps --chown=nextjs:nodejs /runtime-deps ./node_modules

# Copy entrypoint script that conditionally runs migrations on startup (when RUN_MIGRATIONS_ON_STARTUP=true)
COPY --chown=nextjs:nodejs docker-entrypoint.sh ./
RUN chmod +x docker-entrypoint.sh

# Switch to non-root user
USER nextjs

# Cache the package.json-declared pnpm version as nextjs (must be after USER nextjs).
# Running as root would cache it in root's home, inaccessible at runtime.
RUN corepack install

EXPOSE 3000
CMD ["./docker-entrypoint.sh"]
