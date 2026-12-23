import { withSentryConfig } from "@sentry/nextjs";
import type { NextConfig } from "next";

const API_ORIGIN = process.env["API_ORIGIN"];
/** Where the admin console's api runs in development (admin-api, port 4001). Deployed, Caddy routes /api/admin/* on the admin host. */
const ADMIN_API_ORIGIN = process.env["ADMIN_API_ORIGIN"];

const config: NextConfig = {
  reactStrictMode: true,
  devIndicators: false,
  // The production image runs Next's self-contained server (see Dockerfile).
  output: "standalone",
  // e2e builds into its own directory so it never clobbers a developer's `next dev` output.
  distDir: process.env["NEXT_DIST_DIR"] || ".next",
  // Linting runs as its own task (pnpm lint), with the monorepo's config.
  eslint: { ignoreDuringBuilds: true },
  // In development the browser only ever talks to its own origin and the API is reached through this
  // rewrite, so the browser's Origin header and the session cookie stay first-party. Deployed, the
  // reverse proxy routes /api/* itself, so with no API_ORIGIN at build time there is no rewrite.
  // The api's PUBLIC_API_PREFIX (default /api/v1) must equal this source prefix and Caddy's handle_path /api/*
  // (deploy/Caddyfile): path-scoped cookies (the recovery cookie) are set with it. Change the three together.
  // The admin rewrite comes first: /api/admin/v1 must never fall through to the customer api.
  async rewrites() {
    return [
      ...(ADMIN_API_ORIGIN ? [{ source: "/api/admin/v1/:path*", destination: `${ADMIN_API_ORIGIN}/v1/:path*` }] : []),
      ...(API_ORIGIN ? [{ source: "/api/v1/:path*", destination: `${API_ORIGIN}/v1/:path*` }] : []),
    ];
  },
  // The service worker must never be held by a cache, or a fix to it would not arrive.
  async headers() {
    return [{ source: "/sw.js", headers: [{ key: "Cache-Control", value: "no-cache, max-age=0, must-revalidate" }] }];
  },
};

export default withSentryConfig(config, {
  silent: true,
  telemetry: false,
  sourcemaps: { disable: true },
});
