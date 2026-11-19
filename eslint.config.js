import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/dist/**", "**/.next/**", "**/.next-e2e/**", "**/.turbo/**", "tools/fixtures/**"] },
  js.configs.recommended,
  tseslint.configs.strict,
);
