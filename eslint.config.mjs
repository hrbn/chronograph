import js from "@eslint/js";
import tseslint from "typescript-eslint";
import chronographPlugin from "@hrbn/chronograph-eslint-plugin";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      "**/.turbo/**",
      "infra/.terraform/**",
      "coverage/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
  {
    files: ["**/*.workflow.ts"],
    plugins: {
      chronograph: chronographPlugin,
    },
    rules: {
      "chronograph/no-nondeterministic-workflow-api": "error",
    },
  },
);
