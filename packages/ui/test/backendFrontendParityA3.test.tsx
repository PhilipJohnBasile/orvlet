import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import React, { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { JSDOM } from "jsdom";
import type { IPlatformService } from "@orvlet/shared";
import type { CommandEnvelope, ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import type { IServiceAccessor } from "@orvlet/services";
import {
  readBuiltinToolName,
  readBuiltinToolSummary,
  readSecurityComparison,
  readSecurityScanSummary,
} from "../src/ToolCallBlocks/renderers/builtin-tool-summary.js";
import { parseDesktopCatalogCommand } from "../src/v4/slashCommands.js";

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(?:png|jpe?g|gif|webp|svg|mp3|css)$/u.test(url)) {
      return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

test("Security Suite names resolve and scan output preserves reported severity, findings and baseline", async () => {
  const { resolveToolCallRenderer } = await import("../src/ToolCallBlocks/resolveRenderer.js");
  const { BuiltinToolCallBlock } = await import("../src/ToolCallBlocks/renderers/builtin-tool.js");
  for (const toolName of [
    "security_scan", "security_baseline", "security_trace", "security_history", "security_finding",
    "security_validate", "security_review", "security_triage", "security_compare", "security_report",
    "security_hardening", "security_export", "CsvFanout", "InspectImage", "ast_grep", "ast_edit",
    "ContextCheckpoint", "ContextRewind", "AgentData", "TerminalStart", "TerminalRead", "TerminalWrite",
    "TerminalList", "TerminalClose", "ImageSearch", "MemoryRetain", "MemoryReflect", "MemoryEdit",
    "scam_review", "campaign_report", "campaign_change_file", "merchant_feeds",
  ]) {
    const context = { toolCallNode: { toolCall: { toolName, kind: toolName } } } as Parameters<typeof resolveToolCallRenderer>[0];
    assert.equal(resolveToolCallRenderer(context), BuiltinToolCallBlock, toolName);
  }
  assert.equal(readBuiltinToolName("mcp__example__security_scan"), null);
  const summary = readSecurityScanSummary([
    "1 new finding(s) in 10 scanned file(s): 1 high, 0 medium, 0 low.",
    "src/server.ts:19 [high] Unsafe setting — Check the configuration (f123)",
    "    omitted source excerpt",
    "Baseline project.json: 3 known and 0 dismissed finding(s) not listed; 1 baseline entry no longer found.",
  ].join("\n"));
  assert.deepEqual(summary.counts, { high: "1", medium: "0", low: "0" });
  assert.deepEqual(summary.findings.map(({ location, severity }) => [location, severity]), [["src/server.ts:19", "high"]]);
  assert.match(summary.baseline ?? "", /1 baseline entry/u);
  assert.deepEqual(readSecurityComparison("Only in base (1):\n  - old.ts rule\nOnly in head (1):\n  + new.ts rule"), {
    removed: ["old.ts rule"], added: ["new.ts rule"],
  });
  assert.equal(readBuiltinToolSummary("agentdata", { action: "get", key: "example" }, "private value"), "get · example");
  assert.match(readBuiltinToolSummary("csvfanout", {}, "Ran 2 rows: 2 succeeded. Results are in out.csv.") ?? "", /out.csv/u);
});

test("desktop catalog commands parse without treating arbitrary text as a command", () => {
  for (const name of ["help", "mode", "effort", "skill", "rewind", "dwf"]) {
    assert.deepEqual(parseDesktopCatalogCommand(` /${name.toUpperCase()} `), { name, valid: true });
  }
  assert.deepEqual(parseDesktopCatalogCommand("/dwf list"), { name: "dwf", valid: true });
  assert.deepEqual(parseDesktopCatalogCommand("/dwf resume Run-A")?.workflow, { action: "resume", runId: "Run-A" });
  assert.equal(parseDesktopCatalogCommand("/dwf resume")?.valid, false);
  assert.equal(parseDesktopCatalogCommand("/mode yolo")?.valid, false);
  assert.equal(parseDesktopCatalogCommand("/rewind latest")?.valid, false);
  assert.equal(parseDesktopCatalogCommand("/modeled"), null);
});

test("project skill copy paths use the same project and skip common, user and plugin skills", async () => {
  const { projectSkillCopyDestination } = await import("../src/settings/SkillsSection.js");
  const skill = { scope: "workspace" as const, path: "/repo/.agents/skills/build/SKILL.md" };
  assert.equal(projectSkillCopyDestination(skill, "/repo"), "/repo/.orvlet/skills/build/SKILL.md");
  assert.equal(projectSkillCopyDestination({ ...skill, sourcePath: "/repo/.orvlet/skills/build/SKILL.md" }, "/repo"), null);
  assert.equal(projectSkillCopyDestination({ ...skill, scope: "user" }, "/repo"), null);
  assert.equal(projectSkillCopyDestination({ ...skill, scope: "plugin" }, "/repo"), null);
  assert.equal(projectSkillCopyDestination(skill, null), null);
});

test("macOS settings describe the native actions and show actual bridge status", async () => {
  const { NativeAppIntentsStatus } = await import("../src/settings/ShortcutsSpotlightSettings.js");
  const html = renderToStaticMarkup(createElement(NativeAppIntentsStatus, { bridgeStatus: "off" }));
  for (const text of ["Ask Orvlet", "Run Orvlet Agent", "Open Orvlet Task", "Search Orvlet Tasks opens Orvlet when the extension cannot reach the bridge.", "Search Knowledge requires authorized access to the Local Orvlet bridge.", "Local Orvlet bridge · Off"]) {
    assert.ok(html.includes(text), text);
  }
  assert.match(renderToStaticMarkup(createElement(NativeAppIntentsStatus, { bridgeStatus: "listening" })), /Listening/u);
});

test("Apple model options explicitly describe content tagging, guardrails and local feedback", async () => {
  const { AppleFoundationModelsOptions } = await import("../src/settings/model-provider-section/ProviderAdvancedSection.js");
  const html = renderToStaticMarkup(createElement(AppleFoundationModelsOptions));
  for (const text of ["on-device content-tagging model", "authenticated callers", "default guardrails", "launch opt-in"]) {
    assert.ok(html.includes(text), text);
  }
});

async function withRenderedDom(run: (dom: JSDOM, root: import("react-dom/client").Root) => Promise<void>) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await run(testDom, root);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
}

function button(dom: JSDOM, label: string) {
  const match = [...dom.window.document.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === label,
  );
  assert.ok(match, label);
  return match;
}

test("discard sends the task and exact context ID, keeps a refusal actionable, and follows the projection", async () => {
  const { ImportedSharedContextBanner } = await import("../src/v4/ConversationComposer.js");
  const { V4ConversationContext } = await import("../src/v4/V4ConversationContext.js");
  await withRenderedDom(async (dom, root) => {
    const snapshot = {
      sessionId: "task-a",
      sharedContextImport: { contextId: "import-a", title: "Imported notes", status: "pending" },
    } as ConversationSnapshot;
    const sent: CommandEnvelope[] = [];
    const transport = {
      async sendCommand(command: CommandEnvelope) {
        sent.push(command);
        return { status: sent.length === 1 ? "rejected" : "accepted" };
      },
    } as unknown as React.ContextType<typeof V4ConversationContext>;
    const render = (next: ConversationSnapshot) => root.render(
      <V4ConversationContext.Provider value={transport}>
        <ImportedSharedContextBanner snapshot={next} disabled={false} />
      </V4ConversationContext.Provider>,
    );
    await act(async () => render(snapshot));
    await act(async () => button(dom, "Discard context").click());
    assert.equal(sent[0]?.sessionId, "task-a");
    assert.equal(sent[0]?.type, "discardSharedContext");
    assert.deepEqual(sent[0]?.payload, { contextId: "import-a" });
    assert.match(dom.window.document.querySelector('[role="alert"]')?.textContent ?? "", /Could not discard/u);
    await act(async () => button(dom, "Discard context").click());
    assert.equal(button(dom, "Discarding…").disabled, true);
    await act(async () => render({
      ...snapshot, sharedContextImport: { contextId: "import-a", title: "Imported notes", shareUrl: "https://example.test/cn/share/id", status: "discarded" },
    }));
    assert.doesNotMatch(dom.window.document.body.textContent ?? "", /Imported shared context/u);
  });
});

test("secret-provider edit retains a command ID and keeps the draft open on write failure", async () => {
  const { SecretsSection } = await import("../src/settings/SecretsSection.js");
  const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  await withRenderedDom(async (dom, root) => {
    const original = { id: "vault", kind: "command", label: "Vault", command: "/usr/bin/example-vault" };
    let secretProviders = [original];
    let fail = true;
    let patches = 0;
    const services = {
      settingService: {
        get: async () => ({ secretProviders }),
        update: async (patch: { secretProviders: typeof secretProviders }) => {
          patches += 1;
          if (fail) throw new Error("raw private failure");
          secretProviders = patch.secretProviders;
        },
      },
      credentialService: {},
      systemService: {},
    } as unknown as IServiceAccessor;
    await act(async () => root.render(
      <PlatformProvider platform={{} as IPlatformService}>
        <ServiceProvider services={services}><SecretsSection /></ServiceProvider>
      </PlatformProvider>,
    ));
    assert.match(dom.window.document.body.textContent ?? "", /resolves op:\/\/ environment values and passes cmd:\/\/ values through/u);
    await act(async () => button(dom, "Edit").click());
    await act(async () => button(dom, "Save changes").click());
    assert.match(dom.window.document.querySelector('[role="alert"]')?.textContent ?? "", /Could not save/u);
    assert.doesNotMatch(dom.window.document.body.textContent ?? "", /raw private failure/u);
    assert.ok(dom.window.document.querySelector('input[aria-label="Edit provider name"]'));
    const label = dom.window.document.querySelector('input[aria-label="Edit provider name"]');
    assert.ok(label);
    const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
    assert.ok(setValue);
    await act(async () => {
      setValue.call(label, "Renamed vault");
      label.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    fail = false;
    await act(async () => button(dom, "Save changes").click());
    assert.equal(patches, 2);
    assert.deepEqual(secretProviders, [{ ...original, label: "Renamed vault" }]);
    assert.equal(dom.window.document.querySelector('input[aria-label="Edit provider name"]'), null);
  });
});
