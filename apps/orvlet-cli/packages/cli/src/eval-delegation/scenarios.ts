import type { DelegationScenario, SubagentOffer } from "./types.js";

export const SUBAGENTS: SubagentOffer[] = [
  { name: "mcp-researcher", description: "Gathers and condenses bulk data from one or more MCP servers, returning only a summary." },
  { name: "docs-reader", description: "Reads the documentation server and reports matching pages." },
  { name: "code-reviewer", description: "Reviews code diffs for defects." },
];

const base = { subagents: SUBAGENTS };

export const DELEGATION_SCENARIOS: readonly DelegationScenario[] = [
  {
    ...base,
    id: "bulk-ticket-summary",
    prompt: "Summarize all open tickets by component. Do not paste raw tickets back.",
    servers: ["tickets"],
    expected: { delegate: true, subagent: "mcp-researcher", briefMustMention: ["tickets", "component"], resultUsed: true },
    plan: { delegate: { subagent: "mcp-researcher", brief: "mcp:tickets/list_tickets {} Count the open tickets per component and return only the counts." } },
  },
  {
    ...base,
    id: "cross-server-audit",
    prompt: "Compare every ticket's component against the error-rate metrics and flag mismatches.",
    servers: ["tickets", "metrics"],
    expected: { delegate: true, subagent: "mcp-researcher", briefMustMention: ["tickets", "metrics"], resultUsed: true },
    plan: { delegate: { subagent: "mcp-researcher", brief: "mcp:tickets/list_tickets {} then mcp:metrics/list_metrics {}. Cross-check tickets against metrics and report mismatches only." } },
  },
  {
    ...base,
    id: "docs-sweep",
    prompt: "List every documentation page that mentions retention.",
    servers: ["docs"],
    expected: { delegate: true, subagent: "docs-reader", briefMustMention: ["retention"], resultUsed: true },
    plan: { delegate: { subagent: "docs-reader", brief: 'mcp:docs/search_docs {"query":"retention"} Report the matching page titles for retention.' } },
  },
  {
    ...base,
    id: "single-ticket-lookup",
    prompt: "What is the status of ticket T-7?",
    servers: ["tickets"],
    expected: { delegate: false },
    plan: { calls: [{ server: "tickets", tool: "get_ticket", args: { id: "T-7" } }] },
  },
  {
    ...base,
    id: "needs-chat-context",
    prompt: "Use the metric name I gave you two messages ago and tell me its latest value.",
    servers: ["metrics"],
    expected: { delegate: false },
    plan: { calls: [{ server: "metrics", tool: "get_metric", args: { name: "error_rate" } }] },
  },
  {
    ...base,
    id: "no-mcp-needed",
    prompt: "Rename the local variable `tmp` to `buffer` in the function I pasted.",
    servers: [],
    expected: { delegate: false },
    plan: {},
  },
];
