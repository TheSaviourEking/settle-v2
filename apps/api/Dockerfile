# Build from the repository root: docker build -f apps/api/Dockerfile .
FROM node:24-slim AS build
ENV CI=true
WORKDIR /repo
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile \
 && pnpm turbo build --filter=@settle/api... \
 && pnpm --filter @settle/api deploy --prod --legacy /out

FROM node:24-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /out/ ./
USER node
CMD ["node", "dist/main.js"]
