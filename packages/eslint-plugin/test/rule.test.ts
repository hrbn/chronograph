import { describe, it } from "vitest";
import { RuleTester } from "eslint";
import { noNondeterministicWorkflowApi } from "../src/rules/no-nondeterministic-workflow-api.js";

const ruleTester = new RuleTester({
  languageOptions: {
    ecmaVersion: 2022,
    sourceType: "module",
  },
});

describe("@hrbn/chronograph-eslint-plugin no-nondeterministic-workflow-api", () => {
  it("accepts deterministic workflow code and flags forbidden APIs", () => {
    ruleTester.run("no-nondeterministic-workflow-api", noNondeterministicWorkflowApi, {
      valid: [
        "async function run(ctx) { const t = await ctx.now(); return new Date(t.getTime() + 1000); }",
        "async function run(ctx) { const id = await ctx.randomUuid(); return new Date('2026-01-01T00:00:00Z'); }",
        "async function run(ctx) { await ctx.sleep('wait', '5s'); return ctx.all({ a: (c) => c.now() }); }",
        "async function run(ctx) { return ctx.race({ fast: (c) => c.now(), slow: (c) => c.sleep('t', '1s') }); }",
      ],
      invalid: [
        {
          code: "async function run(ctx) { return Date.now(); }",
          errors: [
            {
              messageId: "dateNow",
              suggestions: [
                {
                  desc: "Replace with (await ctx.now()).getTime()",
                  output: "async function run(ctx) { return (await ctx.now()).getTime(); }",
                },
              ],
            },
          ],
        },
        {
          code: "async function run(ctx) { return new Date(); }",
          errors: [
            {
              messageId: "newDateNoArgs",
              suggestions: [
                {
                  desc: "Replace with await ctx.now()",
                  output: "async function run(ctx) { return await ctx.now(); }",
                },
              ],
            },
          ],
        },
        {
          code: "async function run(ctx) { return Math.random(); }",
          errors: [{ messageId: "mathRandom" }],
        },
        {
          code: "async function run(ctx) { return crypto.randomUUID(); }",
          errors: [
            {
              messageId: "randomUuid",
              suggestions: [
                {
                  desc: "Replace with await ctx.randomUuid()",
                  output: "async function run(ctx) { return await ctx.randomUuid(); }",
                },
              ],
            },
          ],
        },
        {
          code: "async function run(ctx) { return fetch('https://example.com'); }",
          errors: [{ messageId: "fetchCall" }],
        },
        {
          code: "async function run(ctx) { setTimeout(() => {}, 100); }",
          errors: [{ messageId: "timerCall" }],
        },
        {
          code: "async function run(ctx) { setInterval(() => {}, 100); }",
          errors: [{ messageId: "timerCall" }],
        },
        {
          code: "async function run(ctx) { return Promise.all([ctx.now()]); }",
          errors: [{ messageId: "promiseCombinator" }],
        },
        {
          code: "async function run(ctx) { return Promise.race([ctx.now()]); }",
          errors: [{ messageId: "promiseCombinator" }],
        },
      ],
    });
  });
});
