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
# Same path as the build stage: the link-preview route reads its vendored fonts through an
# import.meta.url path that the bundler fixes at build time, and standalone tracing does not copy them.
WORKDIR /repo
# Next's standalone output: a server.js and only the node_modules it traces.
COPY --from=build --chown=node:node /repo/apps/web/.next/standalone ./
COPY --from=build --chown=node:node /repo/apps/web/.next/static ./apps/web/.next/static
COPY --from=build --chown=node:node /repo/apps/web/app/fonts ./apps/web/app/fonts
USER node
CMD ["node", "apps/web/server.js"]
