# Chronograph

Chronograph is a self-hosted durable execution engine for TypeScript workflows. It stores all workflow state in PostgreSQL 17, so a workflow can wait days for a timer, signal, or human approval and resume after a worker crash.

- Start or signal a workflow in the same PostgreSQL transaction as your application data, without an outbox or CDC relay.
- Write workflows in plain TypeScript, with no custom bundler or V8 isolate. An ESLint rule and replay-time checks catch nondeterministic code.
- Debug a run by forking it from any step, overriding outputs or mocking activities, and comparing the result with the original. Production state is not touched.
- Require a passkey approval before a workflow continues, and keep the signed receipt in its event log.
- Isolate tenants with PostgreSQL row-level security. Users sign in through OIDC, and services use API keys or OAuth2.

## Quickstart

You need Docker with Compose. From the repository root:

```bash
cp infra/.env.example infra/.env
docker compose -f infra/docker-compose.yml up -d --build
```

When `curl -fsS http://localhost:8080/readyz` succeeds, open <http://localhost:8080> and click **Sign in with Dex SSO**. The local account is `admin@chronograph.local` with the password `password`.

Next, [create credentials](https://github.com/hrbn/chronograph/wiki/Self-Hosting-with-Docker-Compose#create-credentials) for your worker and backend service. Before deploying to production, read the [operations guide](./docs/self-hosting.md).

To explore the console without writing a worker, run the [local AWS demo](https://github.com/hrbn/chronograph/wiki/Local-AWS-Demo).

## Install the packages

The packages are published to GitHub Packages. Add the registry to your project's `.npmrc`, with `GITHUB_TOKEN` set to a token that has the `read:packages` scope:

```ini
@hrbn:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

Then install what you need:

```bash
pnpm add @hrbn/chronograph-sdk @hrbn/chronograph-worker zod
pnpm add -D @hrbn/chronograph-eslint-plugin
```

| Package | Use |
| --- | --- |
| `@hrbn/chronograph-sdk` | Define workflows and activities, and start runs |
| `@hrbn/chronograph-worker` | Run a worker |
| `@hrbn/chronograph-eslint-plugin` | Catch nondeterministic calls in `*.workflow.ts` files |
| `@hrbn/chronograph-protocol` | Wire schemas, codec, error classes, and telemetry |
| `@hrbn/chronograph-core` | Replay engine and run diffing |

## Write a workflow

Activities do the work that has side effects. Workflows coordinate them through `ctx`:

```ts
import { defineActivity, defineWorkflow } from "@hrbn/chronograph-sdk";
import { z } from "zod";

const order = z.object({ orderId: z.string(), amountCents: z.number() });

export const chargeCustomer = defineActivity({
  name: "charge-customer",
  input: order,
  async run(ctx, input) {
    // Pass ctx.idempotencyKey to your payment API so retries don't charge twice
    return { chargeId: `chg_${ctx.idempotencyKey}` };
  },
});

export const orderWorkflow = defineWorkflow({
  name: "order",
  queue: "orders",
  input: order,
  async run(ctx, input) {
    const approval = await ctx.waitForApproval("review-order", {
      requiredRole: "finance_approver",
      requirePasskey: true,
      timeout: "24h",
      payload: input,
    });
    if (approval.decision !== "APPROVED") return { status: "REJECTED" };

    await ctx.activity(chargeCustomer, input);
    return { status: "FULFILLED" };
  },
});
```

The wiki has complete examples for each step:

1. [Write a workflow](https://github.com/hrbn/chronograph/wiki/Writing-Workflows)
2. [Run a worker](https://github.com/hrbn/chronograph/wiki/Running-Workers)
3. Start a run [over HTTP](https://github.com/hrbn/chronograph/wiki/Starting-Workflows#over-http) or [in a PostgreSQL transaction](https://github.com/hrbn/chronograph/wiki/Starting-Workflows#inside-a-postgresql-transaction)

## How it works

Workers run your code and talk to the control plane over HTTP. They never connect to the database. The control plane handles authentication and records each workflow event in PostgreSQL, while a separate scheduler fires timers and recovers tasks from crashed workers. Redis speeds up wakeups, but Chronograph keeps working without it.

See [Architecture](https://github.com/hrbn/chronograph/wiki/Architecture) for a diagram and the security model.

## Performance

Throughput is limited by the single PostgreSQL primary. On an Apple M5 Max running PostgreSQL 17 in a local container:

- Workers using the HTTP API peaked at 837 state transitions/s with 4 workers. Direct PostgreSQL access reached 1,182.6/s with 32.
- Replaying a 1,000-step workflow took 26.82 ms at p95.
- All 100 workflows in a failover test completed after 2 worker kills, with no duplicate events.

See the [full benchmarks](./docs/benchmarks.md) for all five suites and how to reproduce them.

## Development

You need Node.js 22 or later and pnpm.

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm lint
pnpm test
```

See [Development and tests](https://github.com/hrbn/chronograph/wiki/Development-and-Tests) for the integration, chaos, and end-to-end suites, and [Repository structure](https://github.com/hrbn/chronograph/wiki/Repository-Structure) for a map of the code.

## Documentation

- [Wiki](https://github.com/hrbn/chronograph/wiki): guides and code examples
- [Operations guide](./docs/self-hosting.md): production configuration, identity providers, key rotation, and AWS
- [API reference](./docs/api/README.md)
- Architecture decisions:
  - [001: Explicit durable primitives over V8 isolates](./docs/adr/001-explicit-steps-over-v8-isolates.md)
  - [002: PostgreSQL `SKIP LOCKED` and fencing over a message broker](./docs/adr/002-skip-locked-and-fencing-over-broker.md)
  - [003: Copy-on-write segments for fork history](./docs/adr/003-disjoint-cow-fork-segments.md)
  - [004: WebAuthn challenges bound to the approval decision](./docs/adr/004-webauthn-challenge-binding.md)
  - [005: Control-plane HTTP workers and transactional ingress](./docs/adr/005-control-plane-mediated-workers-and-tx-ingress.md)
