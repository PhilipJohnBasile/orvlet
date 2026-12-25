// specs/mcp-presets.md: Settings → MCP → Presets, the preset draft note and Allow sign-in. Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mcpPresetsDialog.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  formatMcpPresetOrigin,
  mcpPresetToServerDraft,
  type IPlatformService,
  type McpPreset,
  type McpPresetFileInspection,
  type OrvletMcpServer,
} from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { McpPresetsDialog } from "../src/settings/McpPresetsDialog.js";
import { McpDraftOriginNote } from "../src/settings/McpDraftOriginNote.js";
import { McpServerList } from "../src/settings/McpServerList.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { registryDraftToForm } from "../src/settings/mcpSettingsShared.js";
import type { McpPresetService } from "../src/hooks/useMcpPresets.js";

const flush = async () => {
  for (let index = 0; index < 4; index += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
};

function click(element: Element | null) {
  assert.ok(element, "element exists");
  (element as HTMLElement).dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true }));
}

const SHA = "1a2b3c4d5e6f".padEnd(64, "0");
const INSPECTION: McpPresetFileInspection = {
  inspectionId: "review-1",
  fileName: "team.json",
  sha256: SHA,
  format: "orvlet",
  declaredSource: { name: "Team tools" },
  candidates: [
    {
      key: "Docs Search",
      name: "docs-search",
      title: "Docs Search",
      server: { type: "http", url: "https://mcp.example.org/docs" },
      secretInputs: ["OAuth client secret"],
      warnings: ["Ignored field “autoApprove”."],
    },
    { key: "files", name: "files", server: { type: "stdio", command: "npx", args: ["-y", "files@1"] }, secretInputs: [], warnings: [] },
  ],
  rejected: [{ key: "plain-http", reason: "Only https:// URLs, or http:// on this Mac, are accepted." }],
  expiresAt: "2026-10-08T10:30:00.000Z",
};

function fakeService() {
  const calls: string[] = [];
  let presets: McpPreset[] = [];
  const service: McpPresetService = {
    listMcpPresets: async () => {
      calls.push("list");
      return { presets };
    },
    inspectMcpPresetFile: async ({ filePath }) => {
      calls.push(`inspect ${filePath}`);
      return INSPECTION;
    },
    saveMcpPresets: async ({ inspectionId, keys }) => {
      calls.push(`save ${inspectionId} ${keys.join(",")}`);
      const saved = keys.map((key): McpPreset => {
        const candidate = INSPECTION.candidates.find((entry) => entry.key === key)!;
        return {
          id: "a".repeat(32),
          name: candidate.name,
          ...(candidate.title ? { title: candidate.title } : {}),
          server: candidate.server,
          secretInputs: candidate.secretInputs,
          origin: { kind: "file", fileName: "team.json", sha256: SHA, entryName: key, importedAt: "2026-10-08T10:00:00.000Z", declaredSource: { name: "Team tools" } },
          savedAt: "2026-10-08T10:01:00.000Z",
        };
      });
      presets = [...presets, ...saved];
      return { saved };
    },
    deleteMcpPreset: async ({ id }) => {
      calls.push(`delete ${id}`);
      return { deleted: false };
    },
  };
  return { service, calls };
}

test("opening lists saved presets only; import reviews, saves the selected entry and shows its origin; Use hands over a consent-asking draft", async () => {
  const { service, calls } = fakeService();
  const used: McpPreset[] = [];
  const platform = { selectFile: async () => "/Users/me/Downloads/team.json" } as unknown as IPlatformService;
  const document = testDom.window.document;
  const root = createRoot(document.getElementById("root")!);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={platform}>
          <McpPresetsDialog open onOpenChange={() => {}} service={service} onUse={(preset) => used.push(preset)} />
        </PlatformProvider>
      </OrvletIntlProvider>,
    ),
  );
  await flush();
  assert.deepEqual(calls, ["list"], "opening only reads the saved presets");
  assert.ok(document.querySelector("[data-testid=mcp-presets-empty]"));
  assert.match(document.querySelector("[data-testid=mcp-presets-dialog]")?.textContent ?? "", /Orvlet ships\s+none/u);

  await act(async () => click(document.querySelector("[data-testid=mcp-preset-import]")));
  await flush();
  assert.deepEqual(calls, ["list", "inspect /Users/me/Downloads/team.json"]);
  const review = document.querySelector("[data-testid=mcp-preset-review]");
  assert.match(review?.textContent ?? "", /team\.json · SHA-256 1a2b3c4d5e6f/u);
  assert.match(review?.textContent ?? "", /Declared by the file, not verified: Team tools/u);
  assert.equal(document.querySelectorAll("[data-testid=mcp-preset-candidate]").length, 2);
  assert.match(document.querySelector("[data-testid=mcp-preset-rejected]")?.textContent ?? "", /plain-http: Only https/u);
  const saveButton = () => document.querySelector("[data-testid=mcp-preset-save-selected]") as HTMLButtonElement;
  assert.equal(saveButton().disabled, true, "nothing is selected by default");

  await act(async () => click(document.querySelector("[data-preset-key='Docs Search'] [role=checkbox]")));
  await flush();
  assert.equal(saveButton().disabled, false);
  assert.match(saveButton().textContent ?? "", /Save selected \(1\)/u);
  await act(async () => click(saveButton()));
  await flush();
  assert.deepEqual(calls.slice(2), ["save review-1 Docs Search", "list"]);
  const rows = document.querySelectorAll("[data-testid=mcp-preset-row]");
  assert.equal(rows.length, 1);
  assert.equal(
    document.querySelector("[data-testid=mcp-preset-origin]")?.textContent,
    "From team.json · SHA-256 1a2b3c4d5e6f · imported 2026-10-08 · entry “Docs Search”",
  );

  await act(async () => click(document.querySelector("[data-testid=mcp-preset-use]")));
  assert.equal(used.length, 1);
  const form = registryDraftToForm(mcpPresetToServerDraft(used[0]!));
  assert.equal(form.url, "https://mcp.example.org/docs");
  assert.deepEqual(JSON.parse(form.oauth ?? "{}"), { type: "authorization_code", signInConsent: "ask" });
  assert.ok(!calls.some((call) => /^(save|delete)/u.test(call) && call !== "save review-1 Docs Search"));
  await act(async () => root.unmount());
});

test("the preset draft note shows the origin and the consent rule; Allow sign-in appears only when the server asks", async () => {
  const preset: McpPreset = {
    id: "b".repeat(32),
    name: "docs-search",
    title: "Docs Search",
    server: { type: "http", url: "https://mcp.example.org/docs" },
    secretInputs: ["OAuth client secret"],
    origin: { kind: "file", fileName: "team.json", sha256: SHA, entryName: "Docs Search", importedAt: "2026-10-08T10:00:00.000Z" },
    savedAt: "2026-10-08T10:01:00.000Z",
  };
  const draft = mcpPresetToServerDraft(preset);
  const consentServer: OrvletMcpServer = {
    id: "orvletagentmcp:docs-search",
    name: "docs-search",
    config: { type: "http", url: "https://mcp.example.org/docs", oauth: draft.oauth },
    enabled: true,
    status: "error",
    failureKind: "oauth_consent_required",
    source: "orvletagentmcp",
    scope: "user",
  };
  const allowed: string[] = [];
  const document = testDom.window.document;
  const root = createRoot(document.getElementById("root")!);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <TooltipProvider>
          <McpDraftOriginNote
            pick={{ serverName: "Docs Search", draft, origin: "preset", provenance: formatMcpPresetOrigin(preset.origin) }}
          />
          <McpServerList
            servers={[consentServer, { ...consentServer, id: "x", name: "other", failureKind: "network_unreachable" }]}
            onCreate={() => {}}
            onEdit={() => {}}
            onToggle={() => {}}
            onAllowSignIn={(server) => allowed.push(server.name)}
            emptyTitle=""
            emptyDescription=""
          />
        </TooltipProvider>
      </OrvletIntlProvider>,
    ),
  );
  await flush();
  const note = document.querySelector("[data-testid=mcp-registry-draft-note]");
  assert.equal(note?.getAttribute("data-draft-origin"), "preset");
  assert.match(note?.textContent ?? "", /saved preset “Docs Search”/u);
  assert.match(document.querySelector("[data-testid=mcp-preset-draft-provenance]")?.textContent ?? "", /From team\.json/u);
  assert.match(document.querySelector("[data-testid=mcp-preset-draft-consent]")?.textContent ?? "", /no client is registered/u);
  assert.match(note?.textContent ?? "", /OAuth client secret/u);
  assert.match(document.body.textContent ?? "", /has not registered a client or started a sign-in/u);
  assert.ok(document.querySelector("[data-testid=mcp-allow-sign-in-docs-search]"));
  assert.equal(document.querySelector("[data-testid=mcp-allow-sign-in-other]"), null);
  await act(async () => click(document.querySelector("[data-testid=mcp-allow-sign-in-docs-search]")));
  assert.deepEqual(allowed, ["docs-search"]);
  await act(async () => root.unmount());
});
