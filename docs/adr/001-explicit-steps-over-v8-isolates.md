# ADR 001: Explicit Durable Primitives Over V8 Isolate Sandboxes

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

Durable execution engines reconstruct in-flight workflow state by deterministically replaying recorded event histories after worker crashes, deploys, or multi-day pauses. Production Temporal's TypeScript SDK achieves transparent determinism by bundling workflow files with Webpack and executing them inside a V8 Isolate sandbox that intercepts ambient globals (`Date.now()`, `Math.random()`, timers, `Promise` scheduling).

While invisible determinism lowers initial syntax friction, the V8 Isolate + Webpack layer is the primary source of operational friction for TypeScript teams: ESM/CJS bundling breakage, third-party package incompatibilities, slow cold starts, and opaque stack traces.

## Decision

Chronograph adopts **explicit determinism over invisible magic**:

1. **Standard Unbundled TypeScript**: Workflows execute directly on Node.js 22 with zero Webpack bundler and zero V8 Isolate sandbox.
2. **Separately Queued Named Activities & Scoped Parallel Combinators**:
   - External side effects are declared via `defineActivity` (validated at serialization boundaries with Standard Schema / Zod v4) and invoked via `ctx.activity(def, input)`.
   - Wall-clock time, randomness, sleep timers, external signals, human approvals, version gates, and history rollover use explicit primitives: `ctx.now()`, `ctx.randomUuid()`, `ctx.sleep()`, `ctx.waitForSignal()`, `ctx.waitForApproval()`, `ctx.patched()`, and `ctx.continueAsNew()`.
   - Parallel fan-out and races use scoped branch combinators (`ctx.all({ ... })`, `ctx.race({ ... })`) that assign hierarchical deterministic command IDs (`root/all:0/branch:invoice/act:0:fetch-invoice`) rather than ambient `Promise.all`/`Promise.race`.
3. **Microtask-Quiescence Replay (Zero Thrown Suspension)**: Unresolved primitives return unsettled `Promise`s; the replayer replays history turn-batch by turn-batch, draining microtasks via `setImmediate` (bounded by a 10,000-tick guard) until quiescence.
4. **Defense-in-Depth**: `@chronograph/eslint-plugin` (`chronograph/no-nondeterministic-workflow-api`) statically flags forbidden APIs in `**/*.workflow.ts`, while the runtime replayer verifies `(command_id, event_type, target_name)` per branch cursor and transitions diverged runs to `QUARANTINED_NONDETERMINISM` (with `worker_build_id` attribution and `unquarantine` recovery) without corrupting append-only history.

## Consequences

- **Pros**: Native TypeScript stack traces, instant startup, zero bundler config, clean mocking of named activities for Fork-from-Step-N shadow runs, and independent worker scaling per activity queue.
- **Cons**: Authors must use `ctx.*` primitives instead of bare `Date.now()` or `Promise.all()`; non-determinism inside unlinted helper modules is caught at runtime via quarantine rather than prevented by an isolate.
