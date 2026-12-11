import { defineConfig } from "vitest/config";

// Components render to a string with react-dom/server, so they need no DOM.
export default defineConfig({ esbuild: { jsx: "automatic" }, test: { include: ["lib/**/*.test.ts", "components/**/*.test.tsx"] } });
