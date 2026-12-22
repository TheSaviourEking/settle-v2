# Build from the repository root: docker build -f apps/web/Dockerfile .
FROM node:24-slim AS build
ENV CI=true NEXT_TELEMETRY_DISABLED=1
# The public (browser) Sentry DSN and environment name are inlined at build time.
ARG NEXT_PUBLIC_SENTRY_DSN=""
ARG NEXT_PUBLIC_SETTLE_ENV=""
ENV NEXT_PUBLIC_SENTRY_DSN=$NEXT_PUBLIC_SENTRY_DSN NEXT_PUBLIC_SETTLE_ENV=$NEXT_PUBLIC_SETTLE_ENV
WORKDIR /repo
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile \
 && pnpm turbo build --filter=@settle/web...

FROM node:24-slim
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=3000
# The preview-picture routes read the vendored fonts from app/fonts under the server's directory (server.js moves to
# apps/web itself), so they are copied there.
WORKDIR /repo
# Next's standalone output: a server.js and only the node_modules it traces.
COPY --from=build --chown=node:node /repo/apps/web/.next/standalone ./
COPY --from=build --chown=node:node /repo/apps/web/.next/static ./apps/web/.next/static
COPY --from=build --chown=node:node /repo/apps/web/app/fonts ./apps/web/app/fonts
# The service worker and the icons: standalone output leaves public/ out.
COPY --from=build --chown=node:node /repo/apps/web/public ./apps/web/public
USER node
CMD ["node", "apps/web/server.js"]
