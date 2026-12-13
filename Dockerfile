FROM node:22-slim AS builder
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
# The workspace postinstall compiles the library. Cache it and native dependencies
# independently of the website, operator console and coordinator sources.
COPY package.json package-lock.json ./
COPY packages/lib/ ./packages/lib/
COPY packages/server/package.json ./packages/server/
COPY packages/e2e/package.json ./packages/e2e/
COPY scripts/clean-dist.mjs ./scripts/
COPY vendor/ ./vendor/
RUN --mount=type=cache,target=/root/.npm npm ci --include=dev --no-audit --no-fund
COPY . .
RUN npm run build && npm prune --omit=dev --ignore-scripts --no-audit --no-fund \
    && mkdir -p packages/lib/node_modules packages/server/node_modules

FROM node:22-slim
WORKDIR /app
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/lib/dist ./packages/lib/dist
COPY --from=builder /app/packages/lib/package.json ./packages/lib/package.json
COPY --from=builder /app/packages/lib/node_modules ./packages/lib/node_modules
COPY --from=builder /app/packages/server/dist ./packages/server/dist
COPY --from=builder /app/packages/server/package.json ./packages/server/package.json
COPY --from=builder /app/packages/server/node_modules ./packages/server/node_modules
COPY --from=builder /app/dist ./client
RUN mkdir -p /app/data
ENV NODE_ENV=production DATA_DIR=/app/data CLIENT_DIR=/app/client
ENV PUBLIC_PORT=3000 ADMIN_PORT=3002 ADMIN_HOST=0.0.0.0
EXPOSE 3000 3002
HEALTHCHECK --interval=15s --timeout=5s --start-period=60s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PUBLIC_PORT + '/live', {redirect:'error'}).then(r=>process.exit(r.status === 204 ? 0 : 1)).catch(()=>process.exit(1))"]
CMD ["node", "packages/server/dist/index.js"]
