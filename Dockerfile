FROM node:22-slim AS builder
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY . .
RUN npm ci --include=dev && npm run build && npm prune --omit=dev --ignore-scripts \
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
HEALTHCHECK --interval=15s --timeout=5s --start-period=60s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PUBLIC_PORT + '/health').then(r=>process.exit(r.ok ? 0 : 1)).catch(()=>process.exit(1))"]
CMD ["node", "packages/server/dist/index.js"]
