import { defineWorkspace } from "vitest/config";

export default defineWorkspace([
  {
    test: {
      name: "unit",
      environment: "node",
      include: [
        "packages/*/test/**/*.test.ts",
        "apps/*/test/**/*.test.ts",
      ],
      exclude: [
        "**/*.integration.test.ts",
        "**/node_modules/**",
        "**/dist/**",
      ],
    },
  },
  {
    test: {
      name: "integration",
      environment: "node",
      testTimeout: 60_000,
      hookTimeout: 60_000,
      include: [
        "packages/*/test/**/*.integration.test.ts",
        "apps/*/test/**/*.integration.test.ts",
        "tests/security/**/*.integration.test.ts",
      ],
      exclude: ["**/node_modules/**", "**/dist/**"],
    },
  },
  {
    test: {
      name: "chaos",
      environment: "node",
      testTimeout: 180_000,
      hookTimeout: 120_000,
      include: ["tests/chaos/**/*.test.ts"],
      exclude: ["**/node_modules/**", "**/dist/**"],
    },
  },
]);
