import type { Rule } from "eslint";

function isMemberCall(
  callee: unknown,
  objectName: string,
  propertyName: string,
): boolean {
  if (!callee || typeof callee !== "object") return false;
  const node = callee as {
    type?: string;
    computed?: boolean;
    object?: { type?: string; name?: string };
    property?: { type?: string; name?: string };
  };
  return (
    node.type === "MemberExpression" &&
    !node.computed &&
    node.object?.type === "Identifier" &&
    node.object.name === objectName &&
    node.property?.type === "Identifier" &&
    node.property.name === propertyName
  );
}

function isIdentifier(node: unknown, name: string): boolean {
  if (!node || typeof node !== "object") return false;
  const n = node as { type?: string; name?: string };
  return n.type === "Identifier" && n.name === name;
}

export const noNondeterministicWorkflowApi: Rule.RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow non-deterministic APIs inside Chronograph workflow modules; use ctx.* durable primitives instead.",
    },
    hasSuggestions: true,
    schema: [],
    messages: {
      dateNow: "Avoid Date.now() in workflow code; use `await ctx.now()` for replay-safe timestamps.",
      newDateNoArgs:
        "Avoid zero-argument `new Date()` in workflow code; use `await ctx.now()` (deterministic `new Date(value)` is allowed).",
      mathRandom:
        "Avoid Math.random() in workflow code; use `await ctx.randomUuid()` or perform randomness inside an activity.",
      randomUuid:
        "Avoid crypto.randomUUID() in workflow code; use `await ctx.randomUuid()` for replay-safe IDs.",
      fetchCall:
        "Avoid direct fetch() I/O in workflow code; move network calls into `defineActivity` and invoke via `ctx.activity(...)`.",
      timerCall:
        "Avoid {{name}}() in workflow code; use `await ctx.sleep(key, duration)` for durable timers.",
      promiseCombinator:
        "Avoid raw Promise.{{method}}() in workflow code; use `ctx.{{method}}({ ... })` for deterministic scoped branch command IDs.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const { callee } = node;

        if (isMemberCall(callee, "Date", "now")) {
          context.report({
            node,
            messageId: "dateNow",
            suggest: [
              {
                desc: "Replace with (await ctx.now()).getTime()",
                fix: (fixer) => fixer.replaceText(node, "(await ctx.now()).getTime()"),
              },
            ],
          });
          return;
        }

        if (isMemberCall(callee, "Math", "random")) {
          context.report({ node, messageId: "mathRandom" });
          return;
        }

        if (
          isMemberCall(callee, "crypto", "randomUUID") ||
          isIdentifier(callee, "randomUUID")
        ) {
          context.report({
            node,
            messageId: "randomUuid",
            suggest: [
              {
                desc: "Replace with await ctx.randomUuid()",
                fix: (fixer) => fixer.replaceText(node, "await ctx.randomUuid()"),
              },
            ],
          });
          return;
        }

        if (isIdentifier(callee, "fetch") || isMemberCall(callee, "globalThis", "fetch")) {
          context.report({ node, messageId: "fetchCall" });
          return;
        }

        if (
          isIdentifier(callee, "setTimeout") ||
          isIdentifier(callee, "setInterval") ||
          isMemberCall(callee, "globalThis", "setTimeout") ||
          isMemberCall(callee, "globalThis", "setInterval")
        ) {
          const name =
            callee.type === "Identifier"
              ? callee.name
              : callee.type === "MemberExpression" && callee.property.type === "Identifier"
                ? callee.property.name
                : "setTimeout";
          context.report({ node, messageId: "timerCall", data: { name } });
          return;
        }

        if (isMemberCall(callee, "Promise", "all")) {
          context.report({ node, messageId: "promiseCombinator", data: { method: "all" } });
          return;
        }

        if (isMemberCall(callee, "Promise", "race")) {
          context.report({ node, messageId: "promiseCombinator", data: { method: "race" } });
        }
      },

      NewExpression(node) {
        if (isIdentifier(node.callee, "Date") && node.arguments.length === 0) {
          context.report({
            node,
            messageId: "newDateNoArgs",
            suggest: [
              {
                desc: "Replace with await ctx.now()",
                fix: (fixer) => fixer.replaceText(node, "await ctx.now()"),
              },
            ],
          });
        }
      },
    };
  },
};
