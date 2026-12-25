import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  APPLE_CONNECTOR_USAGE_DESCRIPTIONS,
  APPLE_DATA_NETWORK_TOOLS,
  appleDataOfflineRefusal,
  isAppleDataAlwaysAskTool,
  APPLE_CONNECTOR_PERMISSION,
  APPLE_CONNECTOR_TOOLS,
  APPLE_CONNECTOR_USAGE_DESCRIPTION_KEYS,
  APPLE_DATA_HELPER_PATH_ENV,
  APPLE_DATA_MCP_SERVER_NAME,
  appleDataHelperStatusSchema,
  buildAppleDataMcpServerConfig,
  MCP_BUNDLE_RESERVED_SERVER_NAMES,
  normalizeAppleConnectorIds,
  orvletSessionRuntimePreferencesResultSchema,
} from "../packages/shared/src/index.ts";
import { appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";
import { installNodeOfflineGuard } from "../packages/shared/src/node/offline-guard.ts";
import { createMcpConnectionPool } from "../apps/orvlet-cli/packages/adapters/src/mcp/pool.ts";
import { createMcpAdapter } from "../apps/orvlet-cli/packages/adapters/src/mcp/index.ts";
import { resolveAppleDataPreference } from "../packages/services/src/apple-connectors/appleDataPreference.ts";
import {
  createMcpBundleOpenFileQueue,
  extractMcpBundlePathsFromArgv,
  isMcpBundleFilePath,
} from "../packages/desktop/src/main/mcpBundleOpenFileQueue.ts";
import { patchDevElectronInfoPlist } from "../packages/desktop/scripts/devElectronAppBundle.mjs";
import { registerMcpTools } from "../apps/orvlet-cli/packages/core/src/mcp/index.ts";
import { PermissionService } from "../apps/orvlet-cli/packages/core/src/permission/service.ts";
import { resolveRuntimePermissionCapability } from "../apps/orvlet-cli/packages/core/src/tool/executor/permission-capability.ts";
import {
  canRequestConnectorAccess,
  connectorPermissionNote,
  connectorUnavailableMessage,
  describeAuthorization,
  describeConnectorAuthorization,
} from "../packages/ui/src/lib/appleConnectorsPresentation.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const helperPath = join(repoRoot, "packages", "desktop", "resources", "apple-data", "orvlet-apple-data");

// ── Settings and runtime preferences ──

test("connectors are off by default and unknown stored ids are ignored, not dropped", () => {
  const defaults = appSettingsSchema.parse({});
  assert.deepEqual(defaults.appleConnectorsEnabled, []);
  const stored = appSettingsSchema.parse({ appleConnectorsEnabled: ["contacts", "photos", "messages", "calendar"] });
  assert.deepEqual(stored.appleConnectorsEnabled, ["contacts", "photos", "messages", "calendar"], "stored values round-trip");
  assert.deepEqual(normalizeAppleConnectorIds(stored.appleConnectorsEnabled), ["calendar", "contacts", "messages"]);
});

test("the runtime preference is strict and optional", () => {
  const base = { nativeSearchEnhancementsEnabled: true };
  assert.equal(orvletSessionRuntimePreferencesResultSchema.parse(base).appleData, undefined);
  const parsed = orvletSessionRuntimePreferencesResultSchema.parse({
    ...base,
    appleData: { connectors: ["calendar"], helperPath: "/Applications/Orvlet.app/Contents/Resources/apple-data/orvlet-apple-data" },
  });
  assert.deepEqual(parsed.appleData?.connectors, ["calendar"]);
  for (const appleData of [
    { connectors: [], helperPath: "/x" },
    { connectors: ["photos"], helperPath: "/x" },
    { connectors: ["calendar"], helperPath: "" },
  ]) {
    assert.ok(!orvletSessionRuntimePreferencesResultSchema.safeParse({ ...base, appleData }).success, JSON.stringify(appleData));
  }
});

test("the built-in server runs only the enabled connectors and its name is reserved", () => {
  assert.deepEqual(
    buildAppleDataMcpServerConfig({ connectors: ["contacts", "calendar"], helperPath: "/h" }),
    { type: "stdio", command: "/h", args: ["mcp", "--connectors", "calendar,contacts"] },
  );
  assert.equal(APPLE_DATA_MCP_SERVER_NAME, "apple_data");
  assert.ok(MCP_BUNDLE_RESERVED_SERVER_NAMES.has(APPLE_DATA_MCP_SERVER_NAME));
});

test("the Host offers the server only on macOS with a connector on and an executable helper", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orvlet-apple-data-"));
  try {
    const helper = join(dir, "orvlet-apple-data");
    writeFileSync(helper, "#!/bin/sh\n");
    const env = { [APPLE_DATA_HELPER_PATH_ENV]: helper };
    assert.deepEqual(await resolveAppleDataPreference([], { platform: "darwin", env }), {});
    assert.deepEqual(await resolveAppleDataPreference(["calendar"], { platform: "linux", env }), {});
    assert.deepEqual(await resolveAppleDataPreference(["calendar"], { platform: "darwin", env: {} }), {});
    chmodSync(helper, 0o644);
    assert.deepEqual(await resolveAppleDataPreference(["calendar"], { platform: "darwin", env }), {}, "not executable");
    chmodSync(helper, 0o755);
    assert.deepEqual(await resolveAppleDataPreference(["reminders", "calendar", "photos", "shortcuts"], { platform: "darwin", env }), {
      appleData: { connectors: ["calendar", "reminders", "shortcuts"], helperPath: helper },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Approval gating of the connector tools ──

function helperTools(connectors: string): Array<{ name: string; description: string; inputSchema: unknown; annotations: Record<string, boolean> }> {
  const result = spawnSync(helperPath, ["mcp", "--connectors", connectors], {
    input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`,
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim()).result.tools;
}

test("connector tools: reads ask in Build and run in Plan; reminders_create asks in Build and is denied in Plan", (t) => {
  if (process.platform !== "darwin" || !existsSync(helperPath)) {
    t.skip("the Apple data helper is not built (pnpm --filter @orvlet/desktop prepare:apple-data)");
    return;
  }
  const tools = helperTools("calendar,reminders,contacts");
  assert.deepEqual(
    tools.map((tool) => tool.name),
    [...APPLE_CONNECTOR_TOOLS.calendar, ...APPLE_CONNECTOR_TOOLS.reminders, ...APPLE_CONNECTOR_TOOLS.contacts],
  );
  assert.deepEqual(helperTools("reminders").map((tool) => tool.name), ["reminders_list", "reminders_create"]);

  const entries = new Map<string, { metadata: { riskLevel: string } }>();
  const registry = { register: (entry: { metadata: { name: string; riskLevel: string } }) => entries.set(entry.metadata.name, entry) };
  const port = {} as never;
  registerMcpTools(
    registry as never,
    port,
    tools.map((tool) => ({
      serverName: APPLE_DATA_MCP_SERVER_NAME,
      toolName: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema as never,
      annotations: tool.annotations,
    })),
  );
  const decide = (tool: string, mode: "build" | "plan" | "yolo") => {
    const name = `mcp__apple_data__${tool}`;
    const entry = entries.get(name) as never as { metadata: { riskLevel: "low" } };
    assert.ok(entry, name);
    return new PermissionService().checkPermission(
      { toolName: name, input: {}, riskLevel: entry.metadata.riskLevel, mode },
      resolveRuntimePermissionCapability(entry as never, {}, {}),
      null as never,
      undefined,
    ).decision;
  };
  for (const tool of ["calendar_list_events", "reminders_list", "contacts_search"]) {
    assert.equal(decide(tool, "build"), "ask", `${tool} asks in Build`);
    assert.equal(decide(tool, "plan"), "allow", `${tool} is read-only`);
  }
  assert.equal(decide("reminders_create", "build"), "ask");
  assert.equal(decide("reminders_create", "plan"), "deny");
  assert.equal((entries.get("mcp__apple_data__reminders_create") as { metadata: { riskLevel: string } }).metadata.riskLevel, "high");
});

test("the real helper reports permission state and lists all tools without reading app data", (t) => {
  if (process.platform !== "darwin" || !existsSync(helperPath)) {
    t.skip("the Apple data helper is not built (pnpm --filter @orvlet/desktop prepare:apple-data)");
    return;
  }
  const status = spawnSync(helperPath, ["status"], { encoding: "utf8", timeout: 10_000 });
  assert.equal(status.status, 0, status.stderr);
  appleDataHelperStatusSchema.parse(JSON.parse(status.stdout.trim()));

  // Listing tools exercises the built helper without reading the user's calendar, mail, notes,
  // contacts, or Messages database contents. Permission denial behavior is covered by fake sources.
  const tools = helperTools("calendar,reminders,contacts,notes,mail,messages,maps,music,shortcuts");
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    Object.values(APPLE_CONNECTOR_TOOLS).flat().sort(),
  );

  const unknown = spawnSync(helperPath, ["mcp", "--connectors", "photos"], { encoding: "utf8", timeout: 10_000 });
  assert.equal(unknown.status, 64, "unknown connectors are refused at start");
});

// ── Packaging and desktop integration ──

test("packaged and development apps declare the privacy usage descriptions and bundle file types", () => {
  const config = readFileSync(join(repoRoot, "packages", "desktop", "electron-builder.config.js"), "utf8");
  for (const key of Object.values(APPLE_CONNECTOR_USAGE_DESCRIPTION_KEYS)) if (key) assert.ok(config.includes(key), key);
  assert.match(config, /from: "resources\/apple-data"/u);
  assert.match(config, /ext: "mcpb"/u);
  assert.match(config, /ext: "dxt"/u);
  const plist = `<?xml version="1.0"?><plist><dict>
<key>CFBundleDisplayName</key><string>Electron</string>
<key>CFBundleIdentifier</key><string>com.github.Electron</string>
<key>CFBundleName</key><string>Electron</string>
</dict></plist>`;
  const patched = patchDevElectronInfoPlist(plist);
  for (const key of new Set(Object.values(APPLE_CONNECTOR_USAGE_DESCRIPTION_KEYS))) {
    if (key) assert.equal(patched.split(`<key>${key}</key>`).length, 2, key);
  }
  assert.equal(patchDevElectronInfoPlist(patched), patched, "patching is idempotent");
});

test("opened .mcpb/.dxt files are queued for the window, other arguments are not", () => {
  assert.ok(isMcpBundleFilePath("/Users/a/Downloads/tool.mcpb"));
  assert.ok(isMcpBundleFilePath("/Users/a/Downloads/OLD.DXT"));
  assert.ok(!isMcpBundleFilePath("tool.mcpb"), "relative paths are ignored");
  assert.ok(!isMcpBundleFilePath("/Users/a/project"));
  assert.deepEqual(
    extractMcpBundlePathsFromArgv(["/Applications/Orvlet.app/Contents/MacOS/Orvlet", "--flag", "/tmp/a.mcpb", "/tmp/a.zip"]),
    ["/tmp/a.mcpb"],
  );
  let notified = 0;
  const queue = createMcpBundleOpenFileQueue(() => {
    notified += 1;
  });
  queue.enqueue(["/tmp/x.txt"]);
  assert.equal(notified, 0);
  queue.enqueue(["/tmp/a.mcpb", "/tmp/a.mcpb", "/tmp/b.dxt"]);
  assert.equal(notified, 1);
  assert.deepEqual(queue.take(), ["/tmp/a.mcpb", "/tmp/b.dxt"]);
  assert.deepEqual(queue.take(), []);
});

test("settings presentation", () => {
  assert.equal(describeAuthorization("granted").tone, "green");
  assert.equal(describeAuthorization("notDetermined").text, "Not requested yet");
  assert.equal(describeAuthorization(undefined).tone, "muted");
  assert.match(
    connectorUnavailableMessage({ supported: true, helperAvailable: false, usageDescriptionMissing: [] }) ?? "",
    /prepare:apple-data/u,
  );
  assert.equal(
    connectorUnavailableMessage({ supported: false, unsupportedReason: "Apple data connectors are available on macOS only.", helperAvailable: false, usageDescriptionMissing: [] }),
    "Apple data connectors are available on macOS only.",
  );
  assert.equal(connectorUnavailableMessage({ supported: true, helperAvailable: true, usageDescriptionMissing: [] }), null);
});

// ── App connectors (Notes, Mail, Messages, Maps, Music, Shortcuts) ──

test("app connectors: ids, tools, permission kinds and the status line of an older helper", () => {
  assert.deepEqual(APPLE_CONNECTOR_TOOLS.messages, ["messages_list_chats", "messages_read", "messages_send"]);
  assert.equal(APPLE_CONNECTOR_PERMISSION.messages, "full-disk-access");
  assert.equal(APPLE_CONNECTOR_PERMISSION.notes, "automation");
  assert.equal(APPLE_CONNECTOR_PERMISSION.maps, "none");
  assert.equal(APPLE_CONNECTOR_USAGE_DESCRIPTION_KEYS.maps, null);
  assert.equal(APPLE_CONNECTOR_USAGE_DESCRIPTION_KEYS.mail, "NSAppleEventsUsageDescription");
  const old = appleDataHelperStatusSchema.parse({ calendar: "granted", reminders: "denied", contacts: "notDetermined" });
  assert.equal(old.notes, undefined);
  const current = appleDataHelperStatusSchema.parse({
    calendar: "granted", reminders: "denied", contacts: "notDetermined",
    notes: "unknown", mail: "granted", messages: "denied", messages_send: "notDetermined", maps: "granted", music: "unknown", shortcuts: "granted",
  });
  assert.equal(current.messages_send, "notDetermined");
});

test("messages_send asks every time in every mode and offers no always-allow; other app writes follow MCP rules", () => {
  const descriptor = (toolName: string, annotations: Record<string, boolean>) => ({
    serverName: APPLE_DATA_MCP_SERVER_NAME,
    toolName,
    description: toolName,
    inputSchema: { type: "object", properties: {} } as never,
    annotations,
  });
  const entries = new Map<string, { metadata: { riskLevel: string }; permission: Record<string, unknown> }>();
  registerMcpTools(
    { register: (entry: { metadata: { name: string } }) => entries.set(entry.metadata.name, entry as never) } as never,
    {} as never,
    [
      descriptor("messages_send", { readOnlyHint: false, destructiveHint: true }),
      descriptor("notes_create", { readOnlyHint: false, destructiveHint: true }),
      descriptor("notes_search", { readOnlyHint: true, destructiveHint: false }),
      descriptor("music_control", { readOnlyHint: false, destructiveHint: false }),
    ],
  );
  const decide = (tool: string, mode: "build" | "plan" | "yolo") => {
    const entry = entries.get(`mcp__apple_data__${tool}`)!;
    return new PermissionService().checkPermission(
      { toolName: `mcp__apple_data__${tool}`, input: {}, riskLevel: entry.metadata.riskLevel as "low", mode },
      resolveRuntimePermissionCapability(entry as never, {}, {}),
      null as never,
      undefined,
    ).decision;
  };
  for (const mode of ["build", "plan", "yolo"] as const) assert.equal(decide("messages_send", mode), "ask", `messages_send in ${mode}`);
  const send = entries.get("mcp__apple_data__messages_send")!;
  assert.deepEqual(send.permission.askOptions, { allowAlways: false });
  assert.equal(send.permission.alwaysAsk, true);
  assert.equal(entries.get("mcp__apple_data__notes_create")!.permission.alwaysAsk, undefined);
  assert.equal(decide("notes_create", "build"), "ask");
  assert.equal(decide("notes_create", "plan"), "deny");
  assert.equal(decide("notes_search", "plan"), "allow");
  assert.equal(entries.get("mcp__apple_data__music_control")!.metadata.riskLevel, "medium");
});

test("settings presentation of app connector permissions", () => {
  assert.equal(describeConnectorAuthorization("maps", undefined).text, "No macOS permission needed");
  assert.equal(describeConnectorAuthorization("messages", "denied").text, "Full Disk Access not granted");
  assert.equal(describeConnectorAuthorization("notes", "unknown").text, "Checked while the app is open");
  assert.equal(canRequestConnectorAccess("notes", "unknown"), true);
  assert.equal(canRequestConnectorAccess("maps", "notDetermined"), false);
  assert.equal(canRequestConnectorAccess("messages", "denied", "notDetermined"), true);
  assert.equal(canRequestConnectorAccess("messages", "denied", "granted"), false);
  assert.equal(canRequestConnectorAccess("calendar", "unknown"), false);
  assert.match(connectorPermissionNote("messages", "granted") ?? "", /Full Disk Access.*Sending: access granted/u);
});

test("the helper protocol tests pass (Swift, fake sources and a fixture Messages database; no app, no real data)", (t) => {
  if (process.platform !== "darwin" || spawnSync("/usr/bin/xcrun", ["-f", "swiftc"], { encoding: "utf8" }).status !== 0) {
    t.skip("no Swift toolchain");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "orvlet-apple-data-tests-"));
  try {
    const native = join(repoRoot, "packages", "desktop", "native", "apple-data");
    const decoderSource = readFileSync(join(native, "MessagesAttributedBodyDecoder.swift"), "utf8");
    assert.doesNotMatch(
      decoderSource,
      /\bNS(?:Keyed)?Unarchiver\b/u,
      "attributed body fallback must not deserialize archived Foundation classes",
    );
    const binary = join(dir, "ad-tests");
    const build = spawnSync(
      "/usr/bin/xcrun",
      ["swiftc", "-O", "-parse-as-library", "-target", "arm64-apple-macos14.0",
        ...[
          "Protocol.swift",
          "AppleApps.swift",
          "MessagesStore.swift",
          "MessagesAttributedBodyDecoder.swift",
          "app-connector-tests.swift",
          "protocol-tests.swift",
        ].map((file) => join(native, file)),
        "-o", binary],
      { encoding: "utf8", timeout: 300_000 },
    );
    assert.equal(build.status, 0, build.stderr);
    const run = spawnSync(binary, [], { encoding: "utf8", timeout: 60_000, env: { ...process.env, TMPDIR: `${dir}/` } });
    assert.equal(run.status, 0, run.stdout);
    assert.match(run.stdout, /apple-data protocol tests passed\./u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Work offline refuses the helper's network tools in the MCP pool, whatever the call path", async () => {
  const helper = { serverName: "apple_data", command: "/Applications/Orvlet.app/Contents/Resources/apple-data/orvlet-apple-data" };
  assert.equal(appleDataOfflineRefusal(helper, "maps_search", false), null);
  assert.equal(appleDataOfflineRefusal(helper, "notes_search", true), null);
  assert.equal(appleDataOfflineRefusal({ serverName: "maps", command: "/usr/local/bin/some-server" }, "maps_search", true), null);
  for (const tool of ["maps_search", "messages_send", "shortcuts_run", "music_control"]) {
    assert.match(appleDataOfflineRefusal(helper, tool, true) ?? "", /Work offline is on/u, tool);
  }
  // Keyed on the helper binary: the bundled helper under another server name is still refused.
  assert.match(appleDataOfflineRefusal({ serverName: "renamed", command: helper.command }, "maps_search", true) ?? "", /Work offline/u);

  let offline = true;
  const calls: string[] = [];
  const fakeAdapter = {
    connectServer: async () => ({ status: "connected" }),
    callTool: async (request: { toolName: string }) => {
      calls.push(request.toolName);
      return { content: [{ type: "text", text: "ok" }] };
    },
    listTools: async () => [],
    status: async () => ({}),
    disconnectServer: async () => undefined,
    close: async () => undefined,
  };
  const pool = createMcpConnectionPool({ createAdapter: () => fakeAdapter as never, isOffline: () => offline });
  const lease = pool.acquireLease({ leaseId: "t" });
  await lease.connectServer("renamed", { type: "stdio", command: helper.command, args: ["mcp", "--connectors", "maps"] } as never);
  // The inspector and the Apps page call the port directly; the pool refuses before the helper.
  await assert.rejects(lease.callTool({ serverName: "renamed", toolName: "maps_search", arguments: {} } as never), /Work offline is on/u);
  assert.deepEqual(calls, [], "the helper was not called");
  await lease.callTool({ serverName: "renamed", toolName: "notes_search", arguments: {} } as never);
  offline = false;
  await lease.callTool({ serverName: "renamed", toolName: "maps_search", arguments: {} } as never);
  assert.deepEqual(calls, ["notes_search", "maps_search"]);
  await pool.close();

  // The Node MCP adapter (used without a pool) refuses too, from the process offline state.
  installNodeOfflineGuard({
    state: { isOffline: () => true, auditEnabled: () => false, ready: Promise.resolve(), onChange: () => () => undefined, refresh: async () => undefined, close: () => undefined },
    processLabel: "test",
  });
  await assert.rejects(
    createMcpAdapter().callTool({ serverName: "apple_data", toolName: "shortcuts_run", arguments: {} } as never),
    /Work offline is on/u,
  );
});

test("always-ask is keyed on the helper binary too (behavior of the inspector: bootstrap/test/mcp-inspect.test.ts)", () => {
  assert.equal(isAppleDataAlwaysAskTool({ serverName: "apple_data" }, "messages_send"), true);
  assert.equal(isAppleDataAlwaysAskTool({ serverName: "apple_data" }, "notes_create"), false);
  assert.equal(isAppleDataAlwaysAskTool({ serverName: "renamed", command: "/x/apple-data/orvlet-apple-data" }, "messages_send"), true);
  assert.equal(isAppleDataAlwaysAskTool({ serverName: "renamed", command: "/usr/bin/other" }, "messages_send"), false);
  // The agent's tool entry uses the descriptor's server command the same way.
  const entries = new Map<string, { permission: Record<string, unknown> }>();
  registerMcpTools(
    { register: (entry: { metadata: { name: string } }) => entries.set(entry.metadata.name, entry as never) } as never,
    {} as never,
    [{ serverName: "renamed", toolName: "messages_send", serverCommand: "/x/apple-data/orvlet-apple-data", inputSchema: { type: "object", properties: {} } as never, annotations: { destructiveHint: true } }] as never,
  );
  assert.equal(entries.get("mcp__renamed__messages_send")!.permission.alwaysAsk, true);
});

test("only tools that leave this Mac declare openWorldHint, and texts claim approval only where true", () => {
  assert.deepEqual([...APPLE_DATA_NETWORK_TOOLS].sort(), ["maps_search", "messages_send", "music_control", "shortcuts_run"]);
  for (const text of Object.values(APPLE_CONNECTOR_USAGE_DESCRIPTIONS)) {
    assert.doesNotMatch(text, /each change asks|approve each|after you approve/u);
  }
  const config = readFileSync(join(repoRoot, "packages", "desktop", "electron-builder.config.js"), "utf8");
  assert.doesNotMatch(config, /each change asks for your approval|creates one after you approve it/u);
});
