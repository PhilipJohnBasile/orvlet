import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { webSearchToolEntry } from "../apps/orvlet-cli/packages/core/src/tool/handlers/websearch.ts";
import { formatWebSearchModelContent } from "../apps/orvlet-cli/packages/core/src/tool/handlers/websearch-results.ts";

test("provider-native WebSearch enforces user and project domain rules when the model omits filters", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row1382-web-domains-"));
  const home = join(root, "home");
  const project = join(root, "project");
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  await mkdir(join(project, ".orvlet"), { recursive: true });
  const previousHome = process.env.HOME;
  process.env.HOME = home;

  const requests: Array<{
    tools?: Array<{ providerNative?: { args?: Record<string, unknown> } }>;
  }> = [];
  const model = {
    properties: { supportsNativeWebSearch: true },
    optionSpecs: {
      reasoningLevel: { values: ["low"] },
      maxOutputTokens: { max: 128 },
    },
    async *streamText(request: {
      tools?: Array<{ providerNative?: { args?: Record<string, unknown> } }>;
    }) {
      requests.push(request);
      yield {
        type: "text_delta",
        text: "Search summary with citations: [Allowed](https://docs.example.com/page) ",
      };
      yield { type: "text_delta", text: "[Blocked](https://ads.example.com/page)." };
      yield { type: "finish", finishReason: "stop", usage: {} };
    },
  };

  try {
    await writeFile(
      join(home, ".orvlet", "cli", "web-domains.json"),
      JSON.stringify({ allowedDomains: ["example.com"] }),
    );
    await writeFile(
      join(project, ".orvlet", "web-domains.json"),
      JSON.stringify({ blockedDomains: ["ads.example.com"] }),
    );

    // The model supplied only a query. Policy hints are advisory to the provider; local filtering
    // remains authoritative, including the narrower project block.
    const output = await webSearchToolEntry.handler({ query: "local-first workbench" }, {
      toolCallId: "call_row1382",
      sessionId: "session_row1382",
      traceId: "trace_row1382",
      workspaceRoot: project,
      workingDirectory: project,
      model,
      webSearchPreference: { useProviderSearch: true },
    } as never);

    const providerArgs = requests[0]?.tools?.[0]?.providerNative?.args;
    assert.deepEqual(providerArgs?.allowedDomains, ["example.com"]);
    assert.equal(providerArgs?.blockedDomains, undefined);

    const formatted = formatWebSearchModelContent(output);
    assert.match(formatted, /https:\/\/docs\.example\.com\/page/u);
    assert.doesNotMatch(formatted, /ads\.example\.com/u);
    assert.match(formatted, /1 result was removed by the web domain policy\./u);
    assert.doesNotMatch(formatted, /Search summary with citations/u);
  } finally {
    process.env.HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  }
});
