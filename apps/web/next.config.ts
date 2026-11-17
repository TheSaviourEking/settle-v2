import type { NextConfig } from "next";

const API_ORIGIN = process.env["API_ORIGIN"] ?? "http://localhost:4000";

const config: NextConfig = {
  reactStrictMode: true,
  devIndicators: false,
  // Linting runs as its own task (pnpm lint), with the monorepo's config.
  eslint: { ignoreDuringBuilds: true },
  // The browser only ever talks to its own origin; the API is reached through this rewrite,
  // so the browser's Origin header and the session cookie stay first-party.
  async rewrites() {
    return [{ source: "/api/v1/:path*", destination: `${API_ORIGIN}/v1/:path*` }];
  },
};

export default config;
