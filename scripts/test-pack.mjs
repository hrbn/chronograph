import { execFileSync, spawnSync } from "node:child_process";
import console from "node:console";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PUBLISHABLE_PACKAGES } from "./publishable-packages.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const EXPECTED_REGISTRY = "https://npm.pkg.github.com";
const EXPECTED_REPO_URL = "https://github.com/hrbn/chronograph.git";

function run(cmd, args, cwd) {
  execFileSync(cmd, args, { cwd, stdio: "inherit" });
}

function main() {
  const workDir = mkdtempSync(path.join(tmpdir(), "chronograph-pack-test-"));
  const tarballDir = path.join(workDir, "tarballs");
  const consumerDir = path.join(workDir, "consumer");
  mkdirSync(tarballDir, { recursive: true });
  mkdirSync(path.join(consumerDir, "src"), { recursive: true });

  try {
    const packedPaths = new Map();

    for (const pkg of PUBLISHABLE_PACKAGES) {
      const pkgDir = path.join(repoRoot, pkg.dir);
      const manifest = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8"));
      if (manifest.name !== pkg.name) {
        throw new Error(`Expected ${pkg.dir}/package.json name=${pkg.name}, got ${manifest.name}`);
      }
      if (manifest.private === true) {
        throw new Error(`${pkg.name} must not have "private": true`);
      }
      if (!Array.isArray(manifest.files) || !manifest.files.includes("dist")) {
        throw new Error(`${pkg.name} must include "dist" in "files"`);
      }
      if (manifest.publishConfig?.registry !== EXPECTED_REGISTRY) {
        throw new Error(`${pkg.name} publishConfig.registry must be ${EXPECTED_REGISTRY}`);
      }
      if (manifest.repository?.url !== EXPECTED_REPO_URL) {
        throw new Error(`${pkg.name} repository.url must be ${EXPECTED_REPO_URL}`);
      }

      const out = execFileSync(
        "pnpm",
        ["--dir", pkgDir, "pack", "--pack-destination", tarballDir],
        { cwd: repoRoot, encoding: "utf8" },
      );
      const tgzPath = out
        .trim()
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.endsWith(".tgz"))
        .pop();
      if (!tgzPath) {
        throw new Error(`Could not determine tarball path for ${pkg.name} from:\n${out}`);
      }
      const absTgz = path.isAbsolute(tgzPath) ? tgzPath : path.resolve(pkgDir, tgzPath);

      // Verify tarball contains dist/index.js + dist/index.d.ts and resolved (non-workspace:) deps
      const tarList = execFileSync("tar", ["-tzf", absTgz], { encoding: "utf8" });
      if (!tarList.includes("package/dist/index.js") || !tarList.includes("package/dist/index.d.ts")) {
        throw new Error(`${pkg.name} tarball is missing dist/index.js or dist/index.d.ts`);
      }
      const packedPkgJson = execFileSync("tar", ["-xOf", absTgz, "package/package.json"], {
        encoding: "utf8",
      });
      if (packedPkgJson.includes("workspace:")) {
        throw new Error(`${pkg.name} packed package.json still contains unresolved workspace: protocol`);
      }

      packedPaths.set(pkg.name, `file:${absTgz}`);
      console.log(`Packed & verified ${pkg.name} -> ${path.basename(absTgz)}`);
    }

    const overrides = Object.fromEntries(packedPaths.entries());
    const consumerPkg = {
      name: "chronograph-pack-consumer",
      private: true,
      type: "module",
      dependencies: {
        ...overrides,
        pg: "^8.14.1",
        zod: "^4.0.0",
      },
      devDependencies: {
        "@types/node": "^22.13.10",
        "@types/pg": "^8.11.11",
        eslint: "^9.22.0",
        typescript: "^5.8.2",
        "typescript-eslint": "^8.26.1",
      },
      overrides,
    };
    writeFileSync(path.join(consumerDir, "package.json"), JSON.stringify(consumerPkg, null, 2));
    // pnpm v12 reads `overrides` from pnpm-workspace.yaml rather than package.json#pnpm.overrides
    const workspaceYaml = [
      "overrides:",
      ...Object.entries(overrides).map(([k, v]) => `  "${k}": "${v}"`),
      "",
    ].join("\n");
    writeFileSync(path.join(consumerDir, "pnpm-workspace.yaml"), workspaceYaml);

    writeFileSync(
      path.join(consumerDir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            noEmit: true,
            skipLibCheck: true,
          },
          include: ["src/**/*.ts"],
        },
        null,
        2,
      ),
    );

    writeFileSync(
      path.join(consumerDir, "eslint.config.mjs"),
      `import tseslint from "typescript-eslint";
import chronographPlugin from "@hrbn/chronograph-eslint-plugin";

export default tseslint.config(
  ...tseslint.configs.recommended,
  {
    files: ["**/*.workflow.ts"],
    plugins: { chronograph: chronographPlugin },
    rules: { "chronograph/no-nondeterministic-workflow-api": "error" },
  },
);
`,
    );

    writeFileSync(
      path.join(consumerDir, "src", "order.workflow.ts"),
      `import { z } from "zod";
import { defineActivity, defineWorkflow } from "@hrbn/chronograph-sdk";

export const reserveInventory = defineActivity({
  name: "reserve-inventory",
  input: z.object({ sku: z.string() }),
  output: z.object({ reserved: z.boolean() }),
  async run(_ctx, input) {
    return { reserved: input.sku.length > 0 };
  },
});

export const orderWorkflow = defineWorkflow({
  name: "order-fulfillment",
  input: z.object({ sku: z.string() }),
  output: z.object({ ok: z.boolean() }),
  async run(ctx, input) {
    const res = await ctx.activity(reserveInventory, { sku: input.sku });
    return { ok: res.reserved };
  },
});
`,
    );

    writeFileSync(
      path.join(consumerDir, "src", "bad.workflow.ts"),
      `export function nondeterministic(): number {
  return Date.now();
}
`,
    );

    writeFileSync(
      path.join(consumerDir, "src", "consumer.ts"),
      `import type pg from "pg";
import { defaultPayloadCodec } from "@hrbn/chronograph-protocol";
import { replayWorkflowTurn } from "@hrbn/chronograph-core";
import { ChronographClient } from "@hrbn/chronograph-sdk";
import { fromPg, startWorkflowInTx } from "@hrbn/chronograph-sdk/pg-tx";
import {
  ChronographWorker,
  createClientCredentialsAuthProvider,
  HttpWorkerTransport,
} from "@hrbn/chronograph-worker";
import { orderWorkflow, reserveInventory } from "./order.workflow.js";

export function verifyConsumerTypes(client: pg.PoolClient): void {
  const apiKeyClient = new ChronographClient({
    baseUrl: "http://localhost:8080",
    apiKey: "chg_live_prefix_0123456789abcdef0123456789abcdef",
  });
  const oauthClient = new ChronographClient({
    baseUrl: "http://localhost:8080",
    oauth2: { clientId: "oac_1234567890abcdef", clientSecret: "secret" },
  });
  const authProvider = createClientCredentialsAuthProvider({
    baseUrl: "http://localhost:8080",
    clientId: "wrk_1234567890abcdef",
    clientSecret: "secret",
    workerBuildId: "v1",
  });
  const transport = new HttpWorkerTransport({
    baseUrl: "http://localhost:8080",
    getHeaders: () => authProvider.getHeaders(),
    onClose: () => authProvider.stop(),
  });
  const worker = new ChronographWorker({
    transport,
    workerId: "orders-worker-1",
    workerBuildId: "v1",
    queueName: "orders",
    queueMode: "live",
    workflows: [orderWorkflow],
    activities: [reserveInventory],
  });
  void apiKeyClient.start(orderWorkflow, { sku: "ABC" }, { workflowId: "order-1", queueName: "orders" });
  void oauthClient.start(orderWorkflow, { sku: "ABC" });
  void worker;
  void defaultPayloadCodec;
  void replayWorkflowTurn;
  void startWorkflowInTx(
    orderWorkflow,
    { sku: "ABC" },
    {
      tx: fromPg(client),
      tenantId: "00000000-0000-4000-8000-000000000001",
    },
  );
}
`,
    );

    console.log("Installing packed tarballs into isolated external consumer project...");
    run(
      "pnpm",
      ["install", "--no-frozen-lockfile", "--prefer-offline", "--ignore-scripts"],
      consumerDir,
    );

    console.log("Running tsc --noEmit on external consumer...");
    run("pnpm", ["exec", "tsc", "--noEmit"], consumerDir);

    console.log("Running ESLint deterministic check on valid workflow...");
    run("pnpm", ["exec", "eslint", "src/order.workflow.ts"], consumerDir);

    console.log("Verifying ESLint plugin flags nondeterministic workflow API...");
    const badLint = spawnSync("pnpm", ["exec", "eslint", "src/bad.workflow.ts"], {
      cwd: consumerDir,
      encoding: "utf8",
    });
    if (badLint.status === 0 || !`${badLint.stdout}\n${badLint.stderr}`.includes("no-nondeterministic-workflow-api")) {
      throw new Error(
        `Expected ESLint to reject src/bad.workflow.ts with no-nondeterministic-workflow-api (exit=${badLint.status}):\n${badLint.stdout}\n${badLint.stderr}`,
      );
    }

    console.log("Verifying runtime ESM imports from packed tarballs...");
    run(
      "node",
      [
        "--input-type=module",
        "-e",
        [
          'import { defaultPayloadCodec } from "@hrbn/chronograph-protocol";',
          'import { replayWorkflowTurn } from "@hrbn/chronograph-core";',
          'import { ChronographClient, defineWorkflow } from "@hrbn/chronograph-sdk";',
          'import { startWorkflowInTx } from "@hrbn/chronograph-sdk/pg-tx";',
          'import { ChronographWorker } from "@hrbn/chronograph-worker";',
          'import plugin from "@hrbn/chronograph-eslint-plugin";',
          'if (!defaultPayloadCodec || !replayWorkflowTurn || !ChronographClient || !defineWorkflow || !startWorkflowInTx || !ChronographWorker || !plugin.rules) throw new Error("Missing runtime export");',
          'console.log("Runtime ESM imports OK");',
        ].join(" "),
      ],
      consumerDir,
    );

    console.log("test:pack PASSED for all 5 @hrbn/chronograph-* packages.");
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

main();
