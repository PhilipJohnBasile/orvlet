// specs/dynamic-workflows.md, "Availability" and "Compact prompt size".
import assert from "node:assert/strict";
import test from "node:test";
import {
  ORVLET_DYNAMIC_WORKFLOW_MODE_ENV,
  resolveDynamicWorkflowClientConfig,
  resolveDynamicWorkflowModeHostEnv,
} from "../packages/shared/src/dynamic-workflow-feature.ts";
import { appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";
import { isDynamicWorkflowPluginSkill } from "../packages/services/src/skills/skillsService.ts";
import { createClientConfigService } from "../packages/services/src/client-config/clientConfigService.ts";
import { createObservableSettingService } from "../packages/services/src/setting/observableSettingService.ts";
import {
  buildFullPromptProfileDraft,
  isWorkflowCommandText,
  resolveSelectionPromptProfile,
  resolveWorkflowPromptSizeNotice,
} from "../packages/ui/src/v4/workflowPromptSize.ts";
import { updateDynamicWorkflowPolicy } from "../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/dynamic-workflow-policy.ts";

test("desktop main writes the development override only in an unpackaged run", () => {
  // Unpackaged: a valid inherited value passes, an invalid one is dropped.
  assert.deepEqual(
    resolveDynamicWorkflowModeHostEnv({ inheritedValue: "disabled", isPackaged: false }),
    { [ORVLET_DYNAMIC_WORKFLOW_MODE_ENV]: "disabled" },
  );
  assert.deepEqual(
    resolveDynamicWorkflowModeHostEnv({ inheritedValue: "sometimes", isPackaged: false }),
    {},
  );
  assert.deepEqual(resolveDynamicWorkflowModeHostEnv({ inheritedValue: undefined, isPackaged: false }), {});
  // Packaged builds (preview and production alike) never write it: the setting decides.
  assert.deepEqual(
    resolveDynamicWorkflowModeHostEnv({ inheritedValue: "alwaysOn", isPackaged: true }),
    {},
  );
  assert.deepEqual(
    resolveDynamicWorkflowModeHostEnv({ inheritedValue: "disabled", isPackaged: true }),
    {},
  );
});

test("dynamic workflows default on, follow the setting, and the override wins", () => {
  // A packaged build has no override: no stored setting means on.
  assert.deepEqual(resolveDynamicWorkflowClientConfig({ env: {} }), {
    mode: "alwaysOn",
    enabled: true,
    source: "default",
  });
  assert.equal(resolveDynamicWorkflowClientConfig({ env: {}, settingEnabled: true }).enabled, true);
  assert.deepEqual(resolveDynamicWorkflowClientConfig({ env: {}, settingEnabled: false }), {
    mode: "disabled",
    enabled: false,
    source: "setting",
  });
  // The development override beats the setting in both directions.
  assert.deepEqual(
    resolveDynamicWorkflowClientConfig({
      env: { [ORVLET_DYNAMIC_WORKFLOW_MODE_ENV]: "alwaysOn" },
      settingEnabled: false,
    }),
    { mode: "alwaysOn", enabled: true, source: "override" },
  );
  assert.equal(
    resolveDynamicWorkflowClientConfig({
      env: { [ORVLET_DYNAMIC_WORKFLOW_MODE_ENV]: "disabled" },
      settingEnabled: true,
    }).enabled,
    false,
  );
  // An invalid override is ignored.
  assert.equal(
    resolveDynamicWorkflowClientConfig({
      env: { [ORVLET_DYNAMIC_WORKFLOW_MODE_ENV]: "maybe" },
      settingEnabled: false,
    }).source,
    "setting",
  );
});

test("the setting is on by default and a stored value is kept", () => {
  assert.equal(appSettingsSchema.parse({}).dynamicWorkflowsEnabled, true);
  assert.equal(appSettingsSchema.parse({ dynamicWorkflowsEnabled: false }).dynamicWorkflowsEnabled, false);
  // A bad value never invalidates other settings.
  const parsed = appSettingsSchema.parse({ dynamicWorkflowsEnabled: "no", memoryEnabled: true });
  assert.equal(parsed.dynamicWorkflowsEnabled, true);
  assert.equal(parsed.memoryEnabled, true);
});

test("turning the setting off changes the Host snapshot and notifies the policy listener", async () => {
  let stored: Record<string, unknown> = {};
  const base = {
    get: async () => appSettingsSchema.parse(stored),
    update: async (patch: Record<string, unknown>) => {
      stored = { ...stored, ...patch };
    },
  };
  const settingService = createObservableSettingService(base as never);
  const resolve = async () =>
    resolveDynamicWorkflowClientConfig({
      env: {},
      settingEnabled: (await settingService.get()).dynamicWorkflowsEnabled,
    });
  const clientConfig = createClientConfigService({ resolveDynamicWorkflowConfig: resolve });
  let notified = 0;
  settingService.onDidUpdate((event) => {
    if (event.keys.includes("dynamicWorkflowsEnabled")) notified += 1;
  });
  assert.equal((await clientConfig.getSnapshot()).dynamicWorkflow.enabled, true);
  await settingService.update({ memoryEnabled: true } as never);
  assert.equal(notified, 0);
  await settingService.update({ dynamicWorkflowsEnabled: false } as never);
  assert.equal(notified, 1);
  assert.deepEqual((await clientConfig.getSnapshot()).dynamicWorkflow, {
    mode: "disabled",
    enabled: false,
    source: "setting",
  });
});

test("the Host skill list uses the agent's rule for the workflow skill", () => {
  const skill = (path: string, plugin?: string) => ({
    path,
    ...(plugin ? { pluginId: plugin, pluginName: plugin.split("@")[0] } : {}),
  });
  assert.equal(
    isDynamicWorkflowPluginSkill(
      skill(
        "/cache/orvlet-plugins-official/orvlet-guide/1.0.0/skills/dynamic-workflows/SKILL.md",
        "orvlet-guide@orvlet-plugins-official",
      ),
    ),
    true,
  );
  // The same directory name outside a plugin is the user's own skill and stays.
  assert.equal(isDynamicWorkflowPluginSkill(skill("/home/u/.orvlet/skills/dynamic-workflows/SKILL.md")), false);
  assert.equal(
    isDynamicWorkflowPluginSkill(
      skill("/cache/x/skills/review/SKILL.md", "orvlet-guide@orvlet-plugins-official"),
    ),
    false,
  );
});

test("the agent's policy follows the Host in both directions", async () => {
  const context = {
    appRuntimePreferences: {
      askUserQuestionAutoResolutionEnabled: false,
      modelIoFullRetentionEnabled: false,
      dynamicWorkflowEnabled: false,
    },
    sessions: new Map(),
  };
  const workspace = { workspacePath: "/tmp/project", workspaceKey: "/tmp/project" };
  await updateDynamicWorkflowPolicy(context as never, { workspace, enabled: true });
  assert.equal(context.appRuntimePreferences.dynamicWorkflowEnabled, true);
  await updateDynamicWorkflowPolicy(context as never, { workspace, enabled: false });
  assert.equal(context.appRuntimePreferences.dynamicWorkflowEnabled, false);
});

const localView = {
  providers: [
    {
      providerId: "ollama",
      config: { api: { baseUrl: "http://127.0.0.1:11434/v1" } },
      models: [
        { modelId: "qwen", config: { properties: { contextWindow: 131_072 } } },
        {
          modelId: "qwen-full",
          config: { properties: { contextWindow: 131_072, promptProfile: "full" } },
        },
      ],
    },
    {
      providerId: "cloud",
      config: { api: { baseUrl: "https://api.example.com/v1" } },
      models: [{ modelId: "large", config: { properties: { contextWindow: 200_000 } } }],
    },
  ],
} as never;

test("/workflow is stopped only for a Compact model while workflows are allowed", () => {
  assert.equal(isWorkflowCommandText("/workflow review the repo"), true);
  assert.equal(isWorkflowCommandText("  /Workflow"), true);
  assert.equal(isWorkflowCommandText("/workflows"), false);
  assert.equal(isWorkflowCommandText("please /workflow"), false);

  const local = { providerId: "ollama", modelId: "qwen" };
  assert.equal(resolveSelectionPromptProfile(localView, local), "compact");
  assert.deepEqual(
    resolveWorkflowPromptSizeNotice({
      text: "/workflow count files",
      dynamicWorkflowEnabled: true,
      view: localView,
      selection: local,
    }),
    { providerId: "ollama", modelId: "qwen" },
  );
  // Full chosen for the local model, a cloud model, another command, or workflows turned off.
  for (const input of [
    { selection: { providerId: "ollama", modelId: "qwen-full" } },
    { selection: { providerId: "cloud", modelId: "large" } },
    { selection: local, text: "count files" },
    { selection: local, dynamicWorkflowEnabled: false },
    { selection: { providerId: "gone", modelId: "x" } },
  ]) {
    assert.equal(
      resolveWorkflowPromptSizeNotice({
        text: "/workflow count files",
        dynamicWorkflowEnabled: true,
        view: localView,
        ...input,
      }),
      null,
      JSON.stringify(input),
    );
  }
});

test("Use Full for this model stores promptProfile full and keeps the rest", () => {
  const view = {
    revision: 7,
    providerTemplates: [],
    providerOrder: ["ollama"],
    providers: [
      {
        providerId: "ollama",
        models: [
          {
            modelId: "qwen",
            useRecommendedConfig: false,
            personalExactConfig: {
              enabled: true,
              properties: { contextWindow: 65_536, price: { inputPerMillion: 0 } },
            },
          },
          { modelId: "builtin", useRecommendedConfig: undefined },
        ],
      },
    ],
  } as never;
  assert.deepEqual(buildFullPromptProfileDraft(view, { providerId: "ollama", modelId: "qwen" }), {
    providerId: "ollama",
    originalModelId: "qwen",
    nextModelId: "qwen",
    personalConfig: {
      enabled: true,
      properties: { contextWindow: 65_536, price: { inputPerMillion: 0 }, promptProfile: "full" },
    },
    useRecommendedConfig: false,
    basedOnRevision: 7,
  });
  assert.deepEqual(
    buildFullPromptProfileDraft(view, { providerId: "ollama", modelId: "builtin" })?.personalConfig,
    { properties: { promptProfile: "full" } },
  );
  assert.equal(buildFullPromptProfileDraft(view, { providerId: "ollama", modelId: "missing" }), null);
});
