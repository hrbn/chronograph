# ADR 001: Explicit durable primitives over V8 isolate sandboxes

Status: Accepted
Date: 2026-12-22

## Context

A durable execution engine rebuilds the state of an in-flight workflow by replaying its recorded event history. It does this after a worker crash, after a deploy, or when a workflow resumes from a pause of several days. Temporal's TypeScript SDK hides replay from the workflow author. It bundles workflow files with Webpack and runs them in a V8 isolate that intercepts globals such as `Date.now()`, `Math.random()`, timers, and `Promise` scheduling.

The isolate reduces boilerplate at first, but the Webpack bundle and the isolate cause ongoing operational problems for TypeScript teams. ESM and CJS bundling breaks, some third-party packages don't work, cold starts are slow, and stack traces are hard to read.

## Decision

Chronograph runs workflows as plain TypeScript on Node.js 22 with no bundler and no isolate. Workflow code must use explicit deterministic APIs.

1. External side effects go in named activities. An author defines an activity with `defineActivity` and calls it with `ctx.activity(def, input)`. Standard Schema and Zod v4 validate activity inputs and outputs at serialization boundaries.
2. Workflows get time, randomness, timers, external signals, human approvals, version gates, and history rollover from context methods. These are `ctx.now()`, `ctx.randomUuid()`, `ctx.sleep()`, `ctx.waitForSignal()`, `ctx.waitForApproval()`, `ctx.patched()`, and `ctx.continueAsNew()`.
3. Parallel branches and races use `ctx.all({ ... })` and `ctx.race({ ... })` in place of `Promise.all` and `Promise.race`. Both methods give each command a deterministic hierarchical ID, such as `root/all:0/branch:invoice/act:0:fetch-invoice`.
4. A primitive that hasn't resolved returns an unsettled `Promise`. The replayer never throws to suspend a workflow. It replays history one turn batch at a time and drains microtasks through `setImmediate` until no work is queued. A guard stops the drain after 10,000 ticks.
5. Determinism has 2 checks. At lint time, the `chronograph/no-nondeterministic-workflow-api` rule in `@hrbn/chronograph-eslint-plugin` flags forbidden APIs in `**/*.workflow.ts`. At runtime, the replayer checks `(command_id, event_type, target_name)` for each branch cursor. If replay diverges, the run moves to `QUARANTINED_NONDETERMINISM` and records the `worker_build_id` responsible. The append-only history doesn't change, and operators can recover the run with `unquarantine`.

## Consequences

Teams get native TypeScript stack traces, fast startup, and no bundler configuration. Named activities are easy to mock in Fork-from-Step-N shadow runs, and the workers for each activity queue scale independently.

Workflow authors must call `ctx.*` methods in place of bare `Date.now()` or `Promise.all()`. The lint rule doesn't cover helper modules outside `**/*.workflow.ts`. An isolate would block nondeterministic code in those modules before it runs. Chronograph catches it only at runtime, when it quarantines the run.
