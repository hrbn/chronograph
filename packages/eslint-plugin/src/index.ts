import type { ESLint } from "eslint";
import { noNondeterministicWorkflowApi } from "./rules/no-nondeterministic-workflow-api.js";

export const chronographPlugin: ESLint.Plugin = {
  meta: {
    name: "@hrbn/chronograph-eslint-plugin",
    version: "0.1.0",
  },
  rules: {
    "no-nondeterministic-workflow-api": noNondeterministicWorkflowApi,
  },
};

export { noNondeterministicWorkflowApi };
export default chronographPlugin;
