import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createSharedOrvletCredentialStore } from "../apps/orvlet-cli/packages/adapters/src/auth/shared-credentials.js";
import { recordSlashCommandInHistory } from "../apps/orvlet-cli/packages/cli/src/command-center/history.js";
import { parseSlashCommand } from "../apps/orvlet-cli/packages/cli/src/command-center/slash-commands.js";
import { createUsageStatsService } from "../packages/services/src/usage-stats/usageStatsService.js";
import {
  appUsageSnapshotSchema,
  type AppUsageRequest,
} from "../packages/shared/src/usage-stats.js";
import {
  HostMessageTypes,
  HostResponseTypes,
  PlatformChannels,
  ServiceChannels,
} from "../packages/shared/src/channels.js";
import { hostResponseMessageSchema } from "../packages/shared/src/validation.js";
import { stripLegacyShareContextMarkup } from "../packages/ui/src/lib/legacyShareContextMarkup.js";

const root = new URL("../", import.meta.url);
const source = (path: string) => readFile(new URL(path, root), "utf8");

test("retired source implementations and callable entrypoints are absent", async () => {
  const manifest: { retiredFiles: string[] } = JSON.parse(
    await source("tests/vendor-removal-manifest.json"),
  );
  assert.ok(manifest.retiredFiles.length >= 50, "Retirement coverage must not silently shrink");
  for (const path of manifest.retiredFiles) {
    await assert.rejects(access(new URL(path, root)), { code: "ENOENT" }, path);
  }
});

test("local usage service has no quota, reset, account or subscription RPC methods", async () => {
  const requests: AppUsageRequest[] = [];
  const snapshot = appUsageSnapshotSchema.parse({
    range: "7d",
    generatedAt: 42,
    timeZone: "America/New_York",
    source: "agent-db",
    summary: {
      totalTokens: 10,
      inputTokens: 7,
      outputTokens: 3,
      reasoningTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      cacheHitRate: 0,
      totalSessions: 1,
      totalTurns: 1,
      toolCallCount: 0,
      toolErrorRate: 0,
      modelErrorRate: 0,
      avgTimeToFirstTokenMs: 12,
      avgTurnDurationMs: 20,
      activeDays: 1,
      currentStreakDays: 1,
      longestSessionMs: 20,
      longestStreakDays: 1,
      peakDayTokens: 10,
      favoriteModel: { modelId: "local-model", totalTokens: 10, share: 1 },
    },
    heatmap: { startDate: null, endDate: null, maxTokens: 10, weeks: [] },
    dailyModelUsage: [],
    models: [],
    tools: [],
  });
  const service = createUsageStatsService({
    orvletAgentService: {
      getAppUsageStats: async (request) => {
        requests.push(request);
        return snapshot;
      },
    },
  });
  assert.deepEqual(Object.keys(service), ["getAppUsageSnapshot"]);
  const request: AppUsageRequest = { range: "7d", timeZone: "America/New_York" };
  assert.equal(await service.getAppUsageSnapshot(request), snapshot);
  assert.deepEqual(requests, [request]);
  assert.equal(await service.getAppUsageSnapshot({ range: "all" }), snapshot);
  assert.deepEqual(requests[1], { range: "all", timeZone: undefined });
});

test("local usage failures are propagated instead of becoming fabricated quota data", async () => {
  const unavailable = new Error("local agent database unavailable");
  const service = createUsageStatsService({
    orvletAgentService: {
      getAppUsageStats: async () => {
        throw unavailable;
      },
    },
  });
  await assert.rejects(
    service.getAppUsageSnapshot({ range: "30d" }),
    (error) => error === unavailable,
  );
});

test("generic encrypted credentials persist without deleting provider, MCP or inert legacy entries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-credential-retirement-"));
  try {
    const filePath = join(dir, "credentials.json");
    // Test-only encryption exercises store persistence; native OS storage has separate tests.
    const testKey = randomBytes(32);
    const options = {
      filePath,
      cipher: {
        encrypt(value: string): string {
          const iv = randomBytes(12);
          const cipher = createCipheriv("aes-256-gcm", testKey, iv);
          const bytes = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
          return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString("base64");
        },
        decrypt(value: string): string {
          const bytes = Buffer.from(value, "base64");
          const decipher = createDecipheriv("aes-256-gcm", testKey, bytes.subarray(0, 12));
          decipher.setAuthTag(bytes.subarray(12, 28));
          return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
        },
      },
    };
    const original = createSharedOrvletCredentialStore(options);
    const values = {
      "provider:personal:key": "personal-key-fixture",
      "mcp:example:token": "mcp-token-fixture",
      "oauth:zai:access_token": "inert-legacy-fixture",
    };
    await original.saveMany(values);
    const before = await readFile(filePath, "utf8");
    for (const value of Object.values(values)) assert.ok(!before.includes(value));
    const reopened = createSharedOrvletCredentialStore(options);
    assert.deepEqual(await reopened.loadMany(Object.keys(values)), values);
    assert.equal(await readFile(filePath, "utf8"), before);
    assert.equal("saveZaiLoginCredentials" in reopened, false);
    assert.equal("clearZaiLoginCredentials" in reopened, false);
    await reopened.save("mcp:example:token", "new-generation-fixture");
    assert.equal(
      await original.deleteManyIfValue(
        "mcp:example:token",
        "mcp-token-fixture",
        Object.keys(values),
      ),
      false,
    );
    assert.equal(await original.load("mcp:example:token"), "new-generation-fixture");
    assert.equal(await original.deleteIfValue("mcp:example:token", "mcp-token-fixture"), false);
    assert.equal(await original.deleteIfValue("mcp:example:token", "new-generation-fixture"), true);
    assert.equal(await original.load("mcp:example:token"), null);
    assert.equal(await original.load("provider:personal:key"), values["provider:personal:key"]);
    assert.equal(await original.load("oauth:zai:access_token"), values["oauth:zai:access_token"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("retired product commands are not recognized as built-in slash commands", () => {
  for (const text of ["/login", "/login zai", "/logout"]) {
    assert.notEqual(parseSlashCommand(text)?.type, "known", text);
  }
  for (const text of ["/help", "/model", "/mcp", "/plugins", "/compact"]) {
    assert.equal(parseSlashCommand(text)?.type, "known", text);
  }
});

test("active local usage and model composer do not import hosted quota or plan state", async () => {
  for (const path of [
    "packages/ui/src/hooks/useUsageStats.ts",
    "packages/ui/src/settings/UsageStatsSection.tsx",
    "packages/ui/src/chat-input-toolbar/contextUsage.tsx",
    "packages/ui/src/v4/composer/V4ComposerToolbar.tsx",
    "packages/ui/src/v4/SessionPane.tsx",
    "packages/ui/src/WorkspaceSidebarFooter.tsx",
  ]) {
    assert.doesNotMatch(
      await source(path),
      /useCodingPlanQuota|useCodingPlanEntitlements|useUsageEntitlement|usePlanIdentitySnapshot|useV4SessionQuotaBanner|useStartPlanRecommendation/,
      path,
    );
  }
  assert.match(await source("packages/ui/src/settings/UsageStatsSection.tsx"), /<AppUsagePanel/);
  assert.match(
    await source("packages/ui/src/WorkspaceSidebar.tsx"),
    /export const WorkspaceSidebar/,
  );
  assert.match(
    await source("packages/ui/src/chat-input-toolbar/contextUsage.tsx"),
    /export function getContextCompressionCommand/,
  );
});

test("browser bootstrap no longer composes product-auth or hosted-sharing routes", async () => {
  const bootstrap = await source("packages/web/src/main.tsx");
  assert.doesNotMatch(
    bootstrap,
    /createWebAuthService|renderOAuthCallback|renderConversationShare|from ["']\.\/auth\/|from ["']\.\/share\//,
  );
  assert.match(bootstrap, /connectViaWebSocket/);
  // The remote community URL module is retired; the bootstrap must not read one.
  await assert.rejects(
    access(new URL("packages/web/src/communityUrl.ts", root)),
    { code: "ENOENT" },
  );
});

test("retired login input cannot leak credentials into command history", async () => {
  const recorded: unknown[] = [];
  const deps: Parameters<typeof recordSlashCommandInHistory>[0] = {
    getApp: async () => {
      throw new Error("History does not need an app");
    },
    resumeApp: async () => {
      throw new Error("History must not resume an app");
    },
    recordInputHistory: (input) => {
      recorded.push(input);
    },
  };
  for (const text of [
    "/login zai-coding-plan-api-key private-fixture",
    "/login arbitrary-secret-fixture",
    "/LOGIN bigmodel-coding-plan-api-key secret-fixture",
  ]) {
    const command = parseSlashCommand(text);
    assert.ok(command);
    await recordSlashCommandInHistory(deps, text, command);
  }
  assert.deepEqual(recorded, []);
  const command = parseSlashCommand("/model local-model");
  assert.ok(command);
  await recordSlashCommandInHistory(deps, "/model local-model", command);
  assert.deepEqual(recorded, ["/model local-model"]);
});

test("hosted feedback services and upload UI are removed while local export remains", async () => {
  for (const name of [
    "packages/services/src/accessor.ts",
    "packages/client/src/remoteServiceAccess.ts",
    "packages/services/src/node.ts",
    "packages/ui/src/App.tsx",
    "packages/ui/src/Root.tsx",
  ]) {
    const source = await readFile(new URL("../" + name, import.meta.url), "utf8");
    assert.ok(
      !/\b(?:feedbackService|IFeedbackService|createFeedbackService|FeedbackHost)\b/.test(source),
      name,
    );
  }
  const commands = await readFile(
    new URL("../packages/desktop/src/main/desktopCommandHandlers.ts", import.meta.url),
    "utf8",
  );
  assert.ok(commands.includes("await exportLogs()"));
  assert.ok(
    commands.includes(
      'await shell.openExternal("https://github.com/PhilipJohnBasile/orvlet/issues")',
    ),
  );
  const exportSource = await readFile(
    new URL("../packages/desktop/src/main/exportLogs.ts", import.meta.url),
    "utf8",
  );
  assert.ok(exportSource.includes("sanitizeSensitiveLogContent"));
  assert.ok(exportSource.includes("REDACTED_PLACEHOLDER"));
  assert.ok(!exportSource.includes("createFeedbackLogArchiveFromExportLogs"));
});

test("the Host cannot ask Main to build a feedback log archive", async () => {
  // Main used to zip any Host-supplied source directory for the hosted feedback upload.
  assert.equal("FeedbackLogArchiveRequest" in HostResponseTypes, false);
  assert.equal("FeedbackLogArchiveResult" in HostMessageTypes, false);
  assert.equal(
    hostResponseMessageSchema.safeParse({
      type: "feedback-log-archive-request",
      requestId: "request-1",
      sourceDir: "/",
    }).success,
    false,
  );
  for (const path of [
    "packages/services/src/feedback/feedbackLogArchive.ts",
    "packages/services/src/feedback/compactLogArchive.ts",
    "packages/ui/src/lib/taskFeedbackDraft.ts",
    "packages/ui/src/lib/errorFeedbackDraft.ts",
  ]) {
    await assert.rejects(access(new URL(path, root)), { code: "ENOENT" }, path);
  }
  const host = await readFile(new URL("packages/desktop/src/host/index.ts", root), "utf8");
  const main = await readFile(
    new URL("packages/desktop/src/main/desktopHostProcess.ts", root),
    "utf8",
  );
  assert.doesNotMatch(host, /FeedbackLogArchive/);
  assert.doesNotMatch(main, /FeedbackLogArchive/);
});

test("hosted conversation publishing is retired while local conversation surfaces remain", async () => {
  assert.equal(
    "ConversationShare" in ServiceChannels,
    false,
    "The share service channel must not be addressable over RPC",
  );
  assert.equal(
    "ShareImport" in PlatformChannels,
    false,
    "The share-import deep-link channel must be retired",
  );

  for (const name of [
    "packages/services/src/node.ts",
    "packages/services/src/accessor.ts",
    "packages/services/src/index.ts",
    "packages/client/src/remoteServiceAccess.ts",
    "packages/desktop/src/host/index.ts",
    "packages/desktop/src/host/remoteWorkspaceServiceCollection.ts",
    "packages/ui/src/v4/SessionPane.tsx",
    "packages/ui/src/v4/ConversationComposer.tsx",
    "packages/ui/src/v4/ConversationTimeline.tsx",
    "packages/ui/src/WorkspaceHeaderSections/WorkspaceHeaderActionSection.tsx",
    "packages/ui/src/root/useRootPlatformEffects.ts",
  ]) {
    const text = await source(name);
    assert.doesNotMatch(
      text,
      /conversationShareService|IConversationShareService|ConversationShareSelectionDock|ConversationShareConfirmationDock|shareSelection|onShareImport/,
      name,
    );
  }

  // Local conversation reading and timeline rendering stay independent of any share or telemetry service.
  assert.match(await source("packages/ui/src/v4/ConversationTimeline.tsx"), /TID_V4_TIMELINE/);
  assert.match(
    await source("packages/ui/src/v4/ConversationRowView.tsx"),
    /stripLegacyShareContextMarkup/,
  );

  // Prompts persisted by earlier builds still render without the retired markup block.
  assert.equal(
    stripLegacyShareContextMarkup(
      'hello\n\n# orvlet-share-context:\n```orvlet-share-context\n{"contextId":"c1","shareUrl":"https://example.invalid/cn/share/abc"}\n```',
    ),
    "hello",
  );
  assert.equal(stripLegacyShareContextMarkup("plain prompt"), "plain prompt");
  assert.equal(
    stripLegacyShareContextMarkup("keeps # orvlet-share-context: inline"),
    "keeps # orvlet-share-context: inline",
  );
});

test("hosted idle-time dispatch is retired while local scheduled automations remain", async () => {
  assert.equal(
    "OffPeakTask" in ServiceChannels,
    false,
    "The idle-time task service channel must not be addressable over RPC",
  );
  for (const channel of ["OffPeakRun", "OffPeakRunResult", "OffPeakSchedulerWakeRequest"]) {
    assert.equal(channel in PlatformChannels, false, channel);
  }

  const { orvletProtocolMethods } = await import("../packages/shared/src/orvlet-protocol/index.js");
  for (const method of ["offPeakCreate", "offPeakList", "workspaceUpdateOffPeakToolPolicy"]) {
    assert.equal(method in orvletProtocolMethods, false, method);
  }

  // Local scheduled automations are a separate feature and stay wired end to end.
  const automation = await import("../packages/services/src/session/automationCron.js");
  assert.equal(typeof automation.computeAutomationNextRunAt, "function");
  assert.match(
    await source("packages/services/src/session/automationRepo.ts"),
    /claimDue/,
  );
  assert.match(await source("packages/ui/src/settings/AutomationsSection.tsx"), /AutomationEditView/);

  // No off-peak entry point survives in the composition, host or renderer.
  for (const name of [
    "packages/services/src/node.ts",
    "packages/desktop/src/host/index.ts",
    "packages/desktop/src/scheduler/index.ts",
    "packages/ui/src/settings/AutomationsSection.tsx",
    "packages/ui/src/App.tsx",
  ]) {
    assert.doesNotMatch(await source(name), /[Oo]ff[Pp]eak/, name);
  }

  // Task metadata persisted by earlier builds keeps rendering under its own group label.
  const sharedTasks = await import("../packages/shared/src/orvlet-task-types.js");
  assert.equal(typeof sharedTasks.isOffPeakTask, "function");
});

test("hosted coding-plan subscription and its storefront are retired", async () => {
  assert.equal("CodingPlanSubscription" in ServiceChannels, false);

  for (const name of [
    "packages/services/src/node.ts",
    "packages/services/src/index.ts",
    "packages/services/src/accessor.ts",
    "packages/client/src/remoteServiceAccess.ts",
    "packages/ui/src/Root.tsx",
  ]) {
    assert.doesNotMatch(
      await source(name),
      /codingPlanSubscriptionService|ICodingPlanSubscriptionService|createCodingPlanSubscriptionService/,
      name,
    );
  }

  // The renderer reads the host-resolved workflow mode from local client configuration instead.
  assert.match(
    await source("packages/ui/src/store/dynamicWorkflowAvailabilityStore.ts"),
    /clientConfigService|IClientConfigService/,
  );
  assert.match(
    await source("packages/services/src/client-config/clientConfigService.ts"),
    /resolveDynamicWorkflowConfig/,
  );
});

test("account-authenticated official MCP is retired while generic MCP auth remains", async () => {
  const { orvletProtocolMethods } = await import("../packages/shared/src/orvlet-protocol/index.js");
  assert.equal("interactionRequestOfficialMcpAuthHeaders" in orvletProtocolMethods, false);

  for (const name of [
    "packages/services/src/node.ts",
    "packages/services/src/orvlet-agent/orvletAgentService.ts",
    "apps/orvlet-cli/packages/adapters/src/mcp/index.ts",
    "apps/orvlet-cli/packages/adapters/src/plugins/mcp.ts",
    "apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-entrypoint.ts",
  ]) {
    assert.doesNotMatch(
      await source(name),
      /OfficialMcp|officialMcpAuth|OFFICIAL_MCP_AUTH/,
      name,
    );
  }

  // Generic, user-configured MCP authorization is a separate capability and stays.
  assert.match(
    await source("apps/orvlet-cli/packages/adapters/src/mcp/adapter-authorization.ts"),
    /createOAuthClientProvider/,
  );
  const contracts = await source("apps/orvlet-cli/packages/contracts/src/interfaces/mcp.port.ts");
  assert.match(contracts, /McpOAuthConfig/);
  assert.match(contracts, /oauth\?: McpOAuthConfig/);
});

test("conversation telemetry fact stream is removed and an old agent sending it is tolerated", async () => {
  const { V4_NOTIFICATIONS } = await import("../packages/shared/src/orvlet-protocol-v4/transport.js");
  assert.deepEqual(Object.values(V4_NOTIFICATIONS).includes("v4/telemetry/event"), false);
  assert.equal("conversationTelemetryFact" in V4_NOTIFICATIONS, false);

  for (const name of [
    "apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-v4/v4-gateway.ts",
    "apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/v4-bridge.ts",
    "packages/shared/src/orvlet-protocol-v4/index.ts",
    "packages/services/src/orvlet-agent/orvletAgent.ts",
    "packages/services/src/orvlet-agent/orvletAgentService.ts",
    "packages/services/src/orvlet-agent/orvletAgentConnectionScope.ts",
  ]) {
    assert.doesNotMatch(
      await source(name),
      /ConversationTelemetryFact|conversationTelemetryFact|v4\/telemetry\/event|conversation-telemetry-facts|\.\/telemetry\.js/,
      name,
    );
  }

  // An older agent binary may still emit the retired notification; the Host client must pass it
  // through as an ordinary unknown notification without throwing or closing the connection.
  const { OrvletProtocolClient } = await import(
    "../packages/services/src/orvlet-agent/orvletProtocolClient.js"
  );
  let deliver: (message: unknown) => void = () => {};
  const client = new OrvletProtocolClient({
    kind: "memory",
    onMessage: ((listener: (message: unknown) => void) => {
      deliver = listener;
      return { dispose: () => {} };
    }) as never,
    onClose: (() => ({ dispose: () => {} })) as never,
    send: async () => {},
    dispose: () => {},
  });
  const seen: string[] = [];
  client.onNotification((message) => seen.push(message.method));
  assert.doesNotThrow(() =>
    deliver({
      jsonrpc: "2.0",
      method: "v4/telemetry/event",
      params: { version: 1, kind: "turn.started", sessionId: "s1" },
    }),
  );
  assert.deepEqual(seen, ["v4/telemetry/event"]);
  assert.equal(client.isDisposed, false);
  client.dispose();
});

test("desktop packaging uses upstream download sources and publishes no update feed", async () => {
  const bundle = await import("../packages/desktop/scripts/bundle.mjs");
  assert.equal(bundle.resolveElectronMirror({}), undefined);
  assert.equal(
    bundle.resolveElectronBuilderBinariesMirror({}),
    "https://github.com/electron-userland/electron-builder-binaries/releases/download/",
  );
  assert.equal(
    bundle.resolveElectronMirror({ ELECTRON_MIRROR: " https://mirror.test/electron/ " }),
    "https://mirror.test/electron/",
  );
  const runtimeEnv = bundle.createElectronRuntimeMirrorEnv(undefined);
  assert.equal(runtimeEnv.ORVLET_ELECTRON_RUNTIME_MIRROR, "");
  assert.equal(runtimeEnv.ELECTRON_MIRROR, "");

  const { default: config } = await import("../packages/desktop/electron-builder.config.js");
  assert.equal(config.publish, null);
  assert.equal("detectUpdateChannel" in config, false);
  const serialized = JSON.stringify(config);
  assert.doesNotMatch(serialized, /npmmirror|localhost:8081|config\/default\.json/);

  for (const path of [
    "packages/desktop/dev-app-update.yml",
    "config/default.json",
    "scripts/intranetDefaults.mjs",
    "apps/orvlet-cli/packages/cli/scripts/upload-sea-smb.mjs",
    "apps/orvlet-cli/pnpm-lock.yaml",
  ]) {
    await assert.rejects(access(new URL(path, root)), { code: "ENOENT" }, path);
  }
  const mise = await readFile(new URL("mise.toml", root), "utf8");
  assert.doesNotMatch(mise, /ELECTRON_MIRROR|npmmirror/);
});
