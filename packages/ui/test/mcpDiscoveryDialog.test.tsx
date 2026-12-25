// specs/bonjour-mcp-discovery.md: Settings → MCP → Find on this network. Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mcpDiscoveryDialog.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, McpBonjourBrowseResult } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { McpDiscoveryDialog } from "../src/settings/McpDiscoveryDialog.js";
import type { McpRegistryPick } from "../src/settings/McpRegistryDialog.js";
import { registryDraftToForm } from "../src/settings/mcpSettingsShared.js";

const flush = async () => {
  for (let index = 0; index < 4; index += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
};

function click(element: Element | null) {
  assert.ok(element, "element exists");
  (element as HTMLElement).dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true }));
}

const FOUND: McpBonjourBrowseResult = {
  servers: [
    {
      id: "_mcp._tcp/Build Tools",
      instance: "Build Tools",
      serviceType: "_mcp._tcp",
      displayName: "Build Tools",
      host: "studio.local",
      port: 8931,
      scheme: "http",
      path: "/tools",
      url: "http://studio.local:8931/tools",
      transport: "http",
      local: true,
      txt: { path: "/tools", token: "do-not-use" },
    },
  ],
  truncated: false,
  unresolved: 1,
  durationMs: 3010,
};

async function render(results: McpBonjourBrowseResult[]) {
  const browses: number[] = [];
  const picks: McpRegistryPick[] = [];
  const platform = {
    browseLocalMcpServers: async () => {
      browses.push(Date.now());
      const next = results.shift();
      if (!next) throw new Error("no more results");
      return next;
    },
  } as unknown as IPlatformService;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={platform}>
          <McpDiscoveryDialog open onOpenChange={() => {}} onPick={(pick) => picks.push(pick)} />
        </PlatformProvider>
      </OrvletIntlProvider>,
    ),
  );
  await flush();
  return { root, browses, picks };
}

test("opening browses nothing; Search lists servers; Set up… hands over name, type and URL only", async () => {
  const { root, browses, picks } = await render([FOUND]);
  const document = testDom.window.document;
  assert.equal(browses.length, 0, "opening the dialog does not browse");
  assert.ok(document.querySelector("[data-testid=mcp-discovery-dialog]"));
  await act(async () => click(document.querySelector("[data-testid=mcp-discovery-search]")));
  await flush();
  assert.equal(browses.length, 1);
  const rows = document.querySelectorAll("[data-testid=mcp-discovery-row]");
  assert.equal(rows.length, 1);
  assert.match(rows[0]!.textContent ?? "", /Build Tools/);
  assert.match(rows[0]!.textContent ?? "", /this Mac/);
  assert.equal(document.querySelector("[data-testid=mcp-discovery-url]")?.textContent, "http://studio.local:8931/tools", "the URL is the prominent line");
  assert.match(document.querySelector("[data-testid=mcp-discovery-host]")?.textContent ?? "", /^studio\.local:8931 · HTTP/);
  assert.match(document.querySelector("[data-testid=mcp-discovery-name]")?.textContent ?? "", /not verified/);
  assert.match(document.querySelector("[data-testid=mcp-discovery-note]")?.textContent ?? "", /1 announced server did not answer in time/);
  await act(async () => click(document.querySelector("[data-testid=mcp-discovery-set-up]")));
  assert.equal(picks.length, 1);
  assert.equal(picks[0]!.origin, "bonjour");
  const form = registryDraftToForm(picks[0]!.draft);
  assert.deepEqual(form, {
    name: "build-tools",
    type: "http",
    command: "",
    args: "",
    env: "",
    url: "http://studio.local:8931/tools",
    headers: "",
  });
  assert.ok(!JSON.stringify(picks).includes("do-not-use"), "no TXT value reaches the form");
  await act(async () => root.unmount());
});

test("empty and error results are told apart", async () => {
  const { root } = await render([
    { servers: [], truncated: false, unresolved: 0, durationMs: 3000 },
    { servers: [], truncated: false, unresolved: 0, durationMs: 0, error: "Bonjour discovery is not available on this Mac (dns-sd was not found)." },
  ]);
  const document = testDom.window.document;
  await act(async () => click(document.querySelector("[data-testid=mcp-discovery-search]")));
  await flush();
  assert.ok(document.querySelector("[data-testid=mcp-discovery-empty]"));
  assert.equal(document.querySelector("[data-testid=mcp-discovery-error]"), null);
  await act(async () => click(document.querySelector("[data-testid=mcp-discovery-search]")));
  await flush();
  assert.equal(document.querySelector("[data-testid=mcp-discovery-empty]"), null);
  assert.match(document.querySelector("[data-testid=mcp-discovery-error]")?.textContent ?? "", /dns-sd was not found/);
  await act(async () => root.unmount());
});
