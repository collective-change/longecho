import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["lib/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended
,
  { rules: { "no-console": "error" } },
  { files: ["src/utils/logger.ts", "**/*.test.ts"], rules: { "no-console": "off" } }
);
