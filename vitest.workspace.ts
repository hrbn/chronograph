import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineWorkspace } from "vitest/config";

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const workspaceAliases = {
  "@hrbn/chronograph-core": path.resolve(rootDir, "packages/core/src/index.ts"),
  "@hrbn/chronograph-db": path.resolve(rootDir, "packages/db/src/index.ts"),
};

export default defineWorkspace([
  {
    resolve: { alias: workspaceAliases },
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
    resolve: { alias: workspaceAliases },
    test: {
      name: "integration",
      environment: "node",
      testTimeout: 60_000,
      hookTimeout: 60_000,
      include: [
        "packages/*/test/**/*.integration.test.ts",
        "apps/*/test/**/*.integration.test.ts",
        "tests/integration/**/*.integration.test.ts",
        "tests/security/**/*.integration.test.ts",
      ],
      exclude: ["**/node_modules/**", "**/dist/**"],
    },
  },
  {
    resolve: { alias: workspaceAliases },
    test: {
      name: "chaos",
      environment: "node",
      testTimeout: 180_000,
      hookTimeout: 240_000,
      include: ["tests/chaos/**/*.test.ts"],
      exclude: ["**/node_modules/**", "**/dist/**"],
    },
  },
]);
