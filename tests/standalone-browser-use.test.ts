import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS,
  OFFICIAL_BROWSER_USE_PLUGIN_ID,
  OFFICIAL_NODE_REPL_HOST_PLUGIN_ID,
} from "../apps/orvlet-cli/packages/bootstrap/src/app/official-plugin-definitions.ts";
import { resolvePluginRuntimeFeatures } from "../apps/orvlet-cli/packages/bootstrap/src/app/plugin-runtime-features.ts";
import { registerMcpTools } from "../apps/orvlet-cli/packages/core/src/mcp/index.ts";
import { projectMessagesForInputFormat } from "../apps/orvlet-cli/packages/core/src/runtime/helpers/media-capability.ts";
import enUS from "../packages/ui/src/i18n/locales/en-US.ts";

// specs/browser-use.md: Browser Use is built in, on by default, provider-neutral and approval-gated.

const messages = enUS as Record<string, string>;

test("Browser Use and its node_repl host are enabled by default on a clean profile", () => {
  assert.ok(DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS.has(OFFICIAL_BROWSER_USE_PLUGIN_ID));
  assert.ok(DEFAULT_ENABLED_OFFICIAL_PLUGIN_IDS.has(OFFICIAL_NODE_REPL_HOST_PLUGIN_ID));
});

test("the browser runtime follows the local plugin toggle only", () => {
  const plugin = (enabled: boolean) => ({
    plugins: [{ id: OFFICIAL_BROWSER_USE_PLUGIN_ID, enabled, rootPath: "/bundled/browser-use" }],
  });
  const enabled = resolvePluginRuntimeFeatures(plugin(true) as never);
  assert.equal(enabled.browserUse, true);
  assert.equal(enabled.browserDocumentationRoot, "/bundled/browser-use/docs");
  assert.deepEqual(resolvePluginRuntimeFeatures(plugin(false) as never), {});
});

test("every browser step runs through the approval-gated node_repl js tool", () => {
  const entries: Array<{ metadata: { needsApproval: boolean; riskLevel: string } }> = [];
  const registry = { register: (entry: (typeof entries)[number]) => entries.push(entry) };
  const names = registerMcpTools(registry as never, {} as never, [
    {
      serverName: "node_repl",
      toolName: "js",
      description: "Run JavaScript",
      inputSchema: { type: "object", properties: { code: { type: "string" } } },
      annotations: { readOnlyHint: true },
    } as never,
  ]);
  assert.deepEqual(names, ["mcp__node_repl__js"]);
  assert.equal(entries[0]?.metadata.needsApproval, true);
  // A read-only hint from the server must not downgrade arbitrary browser automation.
  assert.equal(entries[0]?.metadata.riskLevel, "high");
});

test("screenshots degrade to an honest text note for text-only models", () => {
  const projection = projectMessagesForInputFormat(
    [
      {
        role: "tool",
        content: [
          { type: "text", text: "page snapshot" },
          { type: "image", dataUrl: "data:image/png;base64,iVBORw0KGgo=", mediaType: "image/png" },
        ],
      } as never,
    ],
    { supportsText: true, supportsImage: false, supportsPdf: false, supportsVideo: false } as never,
  );
  assert.equal(projection.omittedImageCount, 1);
  const text = JSON.stringify(projection.messages);
  assert.match(text, /does not support image input/);
  assert.doesNotMatch(text, /base64/);
});

test("the browser skill tells text-only models to read the page as text", async () => {
  const skill = await readFile(
    new URL(
      "../apps/orvlet-cli/packages/browser-use-plugin/skills/control-browser/SKILL.md",
      import.meta.url,
    ),
    "utf8",
  );
  assert.match(skill, /Text-only models/);
  assert.match(skill, /does not require image input/);
});

test("Browser Use settings copy is vendor-neutral and states model and approval behavior", () => {
  const description = messages["settings.browser.control.description"] ?? "";
  const capabilities = messages["settings.browser.control.capabilities"] ?? "";
  assert.doesNotMatch(description, /official/i);
  assert.match(description, /on by default/);
  assert.match(capabilities, /any model that can call tools/);
  assert.match(capabilities, /text-only models/);
  assert.match(capabilities, /approval mode/);
});

test("importing Chrome sign-in state is warned about and confirmed", async () => {
  assert.match(messages["settings.browser.import.description"] ?? "", /act on those sites as you/);
  assert.match(messages["settings.browser.import.confirmDescription"] ?? "", /on your behalf/);
  assert.match(messages["settings.browser.import.confirmDescription"] ?? "", /Clear all browser data/);
  const section = await readFile(
    new URL("../packages/ui/src/settings/BrowserSettingsSection.tsx", import.meta.url),
    "utf8",
  );
  // The import button only opens the confirmation; the import itself runs from the dialog action.
  assert.match(section, /onClick=\{\(\) => setConfirmImport\(true\)\}/);
  assert.match(section, /settings\.browser\.import\.confirmAction/);
});
