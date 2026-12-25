// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/taskCostAgentsTable.test.ts
// specs/model-cost-and-budgets.md, "Per agent": the `/cost` panel's By agent table shows the
// task's own session and each subagent, indented by depth, with its own tokens and cost; an
// unpriced agent shows `—`, never `$0.00`.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { orvletTaskTokenUsageResultSchema } from "@orvlet/shared";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TaskCostAgentsTable } from "../src/task-cost/TaskCostAgentsTable.js";

test("the By agent table lists the task and its subagents with their own tokens and cost", () => {
  const usage = orvletTaskTokenUsageResultSchema.parse({
    sessionId: "sess_main",
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    modelRequestCount: 0,
    modelErrorCount: 0,
    inputBaselineBySource: {},
    agents: [
      { sessionId: "sess_main", parentSessionId: null, depth: 0, agentType: "", requestCount: 3, inputTokens: 1200, cacheReadTokens: 0, outputTokens: 300, costUsd: 0.0054, unpricedTokens: 0 },
      { sessionId: "sess_subagent_agent_5a2c752a", parentSessionId: "sess_main", depth: 1, agentType: "general-purpose", requestCount: 1, inputTokens: 400, cacheReadTokens: 0, outputTokens: 50, costUsd: 0.0013, unpricedTokens: 0 },
      { sessionId: "sess_subagent_agent_b", parentSessionId: "sess_subagent_agent_5a2c752a", depth: 2, agentType: "explore", requestCount: 2, inputTokens: 90, cacheReadTokens: 0, outputTokens: 10, costUsd: null, unpricedTokens: 100 },
    ],
  });
  const html = renderToStaticMarkup(createElement(OrvletIntlProvider, null, createElement(TaskCostAgentsTable, { agents: usage.agents! })));
  assert.match(html, /By agent/);
  assert.match(html, /This task \(main agent\)/);
  // Subagents are labelled by type and short agent id, never by their prompt.
  assert.match(html, /general-purpose · agent_5a2c752a/);
  assert.match(html, /explore · agent_b/);
  assert.match(html, /1,200/);
  assert.match(html, /\$0\.0054/);
  assert.match(html, /\$0\.0013/);
  // Depth indents the rows.
  assert.match(html, /padding-left:2\.75rem/);
  const unpriced = /data-task-cost-agent="sess_subagent_agent_b"[\s\S]*?data-task-cost-agent-value="">([^<]*)</.exec(html)?.[1];
  assert.equal(unpriced, "—");
});
