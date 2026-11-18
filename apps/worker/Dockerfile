# Build from the repository root: docker build -f apps/worker/Dockerfile .
# The image also runs the one-off migrator: node packages/persistence/dist/migrate-cli.js
FROM node:24-slim AS build
ENV CI=true
WORKDIR /repo
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile \
 && pnpm turbo build --filter=@settle/worker... \
 && pnpm --filter @settle/worker deploy --prod --legacy /out \
 && test -f /out/node_modules/@settle/persistence/dist/migrate-cli.js \
 && test -f /out/node_modules/@settle/persistence/migrations/0001_ledger.sql \
 && mkdir -p /out/packages \
 && ln -s ../node_modules/@settle/persistence /out/packages/persistence

FROM node:24-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /out/ ./
USER node
CMD ["node", "dist/main.js"]
