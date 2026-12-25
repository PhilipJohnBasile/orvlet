// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/permissionPluginChange.test.ts
// Plugin change approvals (specs/plugin-manager-tool.md "Approval"): the prompt names the plugin,
// where its files come from and every hook and server command; it is high risk, so notifications
// and Touch ID treat it like other high-risk approvals.
import assert from "node:assert/strict";
import test from "node:test";
import { classifyHighRiskApproval } from "../src/lib/approvalUserVerification.js";
import { PLUGIN_CHANGE_PERMISSION_REASON } from "../src/lib/permissionPluginChange.js";
import { describePermissionRequest } from "../src/lib/permissionPresentation.js";
import enUS from "../src/i18n/locales/en-US.js";

const input = {
  action: "install",
  plugin: "demo@local-market",
  plan: {
    action: "install",
    plugin: "demo@local-market",
    noChange: false,
    summary: "Install demo@local-market and enable it.",
    enableAfterInstall: true,
    digest: "a".repeat(64),
    plugins: [
      {
        id: "demo@local-market",
        marketplace: "local-market",
        version: "1.0.0",
        source: "folder ./plugins/demo inside the marketplace copy on this Mac",
        installed: false,
        enabled: false,
        componentsKnown: true,
        skills: ["triage"],
        commands: [],
        agents: [],
        hooks: [{ event: "PreToolUse", matcher: "Bash", command: "sh ${CLAUDE_PLUGIN_ROOT}/check.sh" }],
        mcpServers: [{ name: "tracker", command: "node", args: ["server.js"] }],
        lspServers: [],
      },
    ],
  },
};

test("a plugin install names the plugin, its source and every command it runs", () => {
  const presentation = describePermissionRequest({ toolName: "PluginManager", input, reason: PLUGIN_CHANGE_PERMISSION_REASON });
  assert.equal(presentation.category, "pluginChange");
  assert.equal(presentation.title.id, "permission.title.pluginInstall");
  assert.equal(presentation.highRisk, true);
  assert.deepEqual(
    presentation.targets.map((target) => [target.label.id, target.value]),
    [
      ["permission.target.plugin", "demo@local-market"],
      ["permission.target.pluginSource", "folder ./plugins/demo inside the marketplace copy on this Mac"],
      ["permission.target.pluginHook", "PreToolUse (Bash): sh ${CLAUDE_PLUGIN_ROOT}/check.sh"],
      ["permission.target.pluginServer", "tracker: node server.js"],
    ],
  );
  assert.match(presentation.code ?? "", /hook PreToolUse \(Bash\): sh \$\{CLAUDE_PLUGIN_ROOT\}\/check\.sh/);
  assert.match(presentation.code ?? "", /skills: triage/);
  for (const key of [presentation.title.id, presentation.action.id, presentation.risk.id, ...presentation.targets.map((target) => target.label.id)]) {
    assert.ok(enUS[key as keyof typeof enUS], `English text for ${key}`);
  }
  const remove = describePermissionRequest({ toolName: "PluginManager", input: { action: "remove", plugin: "demo@local-market" } });
  assert.equal(remove.title.id, "permission.title.pluginRemove");
  const list = describePermissionRequest({ toolName: "PluginManager", input: { action: "list" } });
  assert.notEqual(list.category, "pluginChange");
});

test("Allow once on a plugin change is high risk; Deny is not", () => {
  assert.equal(
    classifyHighRiskApproval({
      option: { optionId: "allowOnce", kind: "allow_once" },
      toolInput: input,
      policyReason: PLUGIN_CHANGE_PERMISSION_REASON,
    }),
    "highRisk",
  );
  assert.equal(
    classifyHighRiskApproval({
      option: { optionId: "deny", kind: "reject_once" },
      toolInput: input,
      policyReason: PLUGIN_CHANGE_PERMISSION_REASON,
    }),
    null,
  );
});
