// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/context-usage-detail.test.ts
// Session info pane context detail (specs/session-info-panel.md "Runtime measurement").
import assert from "node:assert/strict";
import test from "node:test";
import type { ModelToolContract } from "@orvlet/contracts";
import { getAutoCompactThreshold } from "../src/compact/policy.ts";
import { buildRequestUserContextSection } from "../src/context/sections/request-user-context.ts";
import {
  buildContextUsageDetail,
  resolveContextUsageAutoCompactThreshold,
} from "../src/runtime/methods/context-usage-detail.ts";
import { estimateToolSchemaTokens } from "../src/tool/deferred-tools.ts";

function tool(name: string, description = "A tool", extra: Partial<ModelToolContract> = {}): ModelToolContract {
  return {
    name,
    description,
    inputSchema: { type: "object", properties: { query: { type: "string" } } },
    ...extra,
  } as ModelToolContract;
}

test("the threshold is the auto-compact decision's threshold, null when auto-compaction is off", () => {
  const config = { contextWindow: 200_000, maxOutputTokens: 32_000 };
  assert.equal(resolveContextUsageAutoCompactThreshold(config), getAutoCompactThreshold(config));
  assert.equal(
    resolveContextUsageAutoCompactThreshold({ ...config, thresholdPercentOverride: 50 }),
    getAutoCompactThreshold({ ...config, thresholdPercentOverride: 50 }),
  );
  assert.equal(resolveContextUsageAutoCompactThreshold({ ...config, enabled: false }), null);
  assert.equal(resolveContextUsageAutoCompactThreshold({ maxOutputTokens: 1 }), null);
  assert.equal(resolveContextUsageAutoCompactThreshold(undefined), null);
});

test("offered MCP tools, deferred tools and memory files are listed with their tokens", () => {
  const search = tool("mcp__github__search_issues", "Search issues. Long description here.");
  const read = tool("mcp__github__read_file");
  const deferredDeclared = tool("mcp__linear__list_issues", "List issues", { deferLoading: true });
  const deferredHidden = tool("mcp__notion__search");
  const builtIn = tool("Read");
  const section = buildRequestUserContextSection({
    userInstructions: {
      content: "Use tabs.",
      fileName: "AGENTS.md",
      filePath: "/repo/AGENTS.md",
      bytesRead: 9,
      sizeBytes: 9,
    } as never,
    memoryIndexContent: "- [Prefers tabs](tabs.md)",
    memoryRoot: "/Users/me/.orvlet/memory",
  });
  assert.ok(section);
  const detail = buildContextUsageDetail({
    tools: [builtIn, search, read, deferredDeclared],
    deferrableTools: [search, read, deferredDeclared, deferredHidden],
    sections: [section],
    toolTokens: new Map([["mcp__github__search_issues", 99]]),
    nestedAgentsMd: { count: 2, tokens: 40 },
    compactConfig: { contextWindow: 100_000 },
  });

  assert.deepEqual(detail.mcpTools.map((item) => [item.serverName, item.name]), [
    ["github", "search_issues"],
    ["github", "read_file"],
  ]);
  assert.equal(detail.mcpTools[0]!.tokens, 99, "the snapshot's measured tokens are reused");
  assert.equal(detail.mcpTools[1]!.tokens, estimateToolSchemaTokens(read));
  assert.deepEqual(
    detail.deferredTools.map((item) => `${item.serverName}/${item.name}`).sort(),
    ["linear/list_issues", "notion/search"],
  );
  assert.ok(detail.deferredTools.every((item) => item.tokens > 0));
  const files = Object.fromEntries(detail.memoryFiles.map((item) => [item.name, item]));
  assert.equal(files["AGENTS.md"]?.path, "/repo/AGENTS.md");
  assert.equal(files["MEMORY.md"]?.path, "/Users/me/.orvlet/memory/MEMORY.md");
  assert.equal(files["Nested AGENTS.md (2 files)"]?.tokens, 40);
  const sectionFileTokens = (section.files ?? []).reduce((sum, file) => sum + file.tokens, 0);
  assert.ok(sectionFileTokens <= section.tokens + 2, "per-file tokens stay within the section");
  assert.equal(detail.autoCompactThresholdTokens, getAutoCompactThreshold({ contextWindow: 100_000 }));
});

test("empty input reports nothing rather than placeholders", () => {
  const detail = buildContextUsageDetail({ tools: [], deferrableTools: [], sections: [], toolTokens: new Map() });
  assert.deepEqual(detail, { autoCompactThresholdTokens: null, mcpTools: [], deferredTools: [], memoryFiles: [] });
});
