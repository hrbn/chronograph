import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary"],
      exclude: ["**/dist/**", "**/test/**", "**/node_modules/**", "**/*.d.ts"],
    },
  },
});
