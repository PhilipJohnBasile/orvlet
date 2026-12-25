// Pure-CPU verification for macOS Electron runtime optimization & @lmstudio/sdk removal.
// Run:
//   node --import tsx --experimental-test-module-mocks --test packages/desktop/test/macos-runtime-optimization.test.ts
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { mock, test } from "node:test";
import { WebSocketServer } from "ws";
import {
  applyMacOsChromiumRuntimeFlags,
  resolveMacOsChromiumRuntimeSwitches,
  shouldHoldAppSuspensionBlocker,
} from "../src/main/macosChromiumRuntimeFlags.js";
import {
  createIdleWebContentsReclaimController,
  isWebContentsProtectedFromReclaim,
  selectIdleWebContentsAction,
  type ReclaimableWebContents,
} from "../src/main/browserMemory/idleWebContentsReclaim.js";
import { createCompanionPetOverlay } from "../src/main/companionPetOverlay.js";
import {
  createLoopbackLlmsterClient,
  prepareLlmsterModel,
  waitForLlmsterReady,
} from "../src/main/managedEngines/managedLlmsterRuntime.js";

test("resolveMacOsChromiumRuntimeSwitches enables SkiaGraphite on Apple Silicon with HW accel and strips bloat", () => {
  const darwinArm = resolveMacOsChromiumRuntimeSwitches({
    hardwareAccelerationEnabled: true,
    platform: "darwin",
    arch: "arm64",
  });
  assert.deepEqual(darwinArm, [
    { name: "enable-features", value: "SkiaGraphite" },
    { name: "disable-background-networking" },
    { name: "disable-component-update" },
    { name: "disable-domain-reliability" },
    { name: "disable-breakpad" },
    {
      name: "disable-features",
      value: "MediaRouter,DialMediaRouteProvider,AutofillServerCommunication",
    },
  ]);

  const hwDisabled = resolveMacOsChromiumRuntimeSwitches({
    hardwareAccelerationEnabled: false,
    platform: "darwin",
    arch: "arm64",
    existingDisabledFeatures: "DialMediaRouteProvider,CustomFeature",
  });
  assert.equal(hwDisabled.some((sw) => sw.name === "enable-features"), false);
  assert.deepEqual(
    hwDisabled.find((sw) => sw.name === "disable-features"),
    {
      name: "disable-features",
      value: "DialMediaRouteProvider,CustomFeature,MediaRouter,AutofillServerCommunication",
    },
  );

  const nonArm = resolveMacOsChromiumRuntimeSwitches({
    hardwareAccelerationEnabled: true,
    platform: "darwin",
    arch: "x64",
  });
  assert.equal(nonArm.some((sw) => sw.name === "enable-features"), false);
});

test("applyMacOsChromiumRuntimeFlags appends switches to app.commandLine and is wired before app.whenReady", async () => {
  const appended: Array<{ name: string; value?: string }> = [];
  const fakeApp = {
    commandLine: {
      getSwitchValue: (name: string) => (name === "enable-features" ? "ExistingFeature" : ""),
      appendSwitch: (name: string, value?: string) => {
        appended.push(value === undefined ? { name } : { name, value });
      },
    },
  };

  applyMacOsChromiumRuntimeFlags(fakeApp, {
    hardwareAccelerationEnabled: true,
    platform: "darwin",
    arch: "arm64",
  });
  assert.equal(
    appended.find((sw) => sw.name === "enable-features")?.value,
    "ExistingFeature,SkiaGraphite",
  );
  assert.equal(appended.some((sw) => sw.name === "disable-background-networking"), true);
  assert.equal(appended.some((sw) => sw.name === "disable-component-update"), true);
  assert.equal(appended.some((sw) => sw.name === "disable-domain-reliability"), true);
  assert.equal(appended.some((sw) => sw.name === "disable-breakpad"), true);

  const mainSource = await readFile(
    resolve(import.meta.dirname, "../src/main/index.ts"),
    "utf8",
  );
  const flagIdx = mainSource.indexOf("applyMacOsChromiumRuntimeFlags(");
  const readyIdx = mainSource.indexOf("app.whenReady()");
  assert.ok(flagIdx > 0 && readyIdx > flagIdx, "Chromium flags must be applied before app.whenReady()");
});

test("shouldHoldAppSuspensionBlocker releases blocker when idle so macOS App Nap can engage", () => {
  assert.equal(
    shouldHoldAppSuspensionBlocker({
      keepAwakeSetting: true,
      activeTaskCount: 0,
      activeTrainingCount: 0,
      activeRecordingCount: 0,
    }),
    false,
    "idle app must release powerSaveBlocker even when keepAwakeSetting is true",
  );
  assert.equal(
    shouldHoldAppSuspensionBlocker({
      keepAwakeSetting: false,
      activeTaskCount: 2,
      activeTrainingCount: 0,
      activeRecordingCount: 0,
    }),
    false,
  );
  assert.equal(
    shouldHoldAppSuspensionBlocker({
      keepAwakeSetting: true,
      activeTaskCount: 1,
      activeTrainingCount: 0,
      activeRecordingCount: 0,
    }),
    true,
  );
  assert.equal(
    shouldHoldAppSuspensionBlocker({
      keepAwakeSetting: false,
      activeTaskCount: 0,
      activeTrainingCount: 1,
      activeRecordingCount: 0,
    }),
    true,
  );
  assert.equal(
    shouldHoldAppSuspensionBlocker({
      keepAwakeSetting: false,
      activeTaskCount: 0,
      activeTrainingCount: 0,
      activeRecordingCount: 1,
    }),
    true,
  );
  assert.equal(
    shouldHoldAppSuspensionBlocker({
      keepAwakeSetting: false,
      activeTaskCount: 0,
      activeTrainingCount: 0,
      activeRecordingCount: 0,
      scheduledRunActive: true,
    }),
    true,
  );
});

test("desktopWindowChrome enables v8CacheOptions: bypassHeatCheck on main BrowserWindow", async () => {
  const constructedOptions: Array<Record<string, unknown>> = [];
  class FakeBrowserWindow {
    webContents = {
      id: 42,
      setZoomFactor: () => undefined,
      setWindowOpenHandler: () => undefined,
      on: () => undefined,
      once: () => undefined,
      send: () => undefined,
      getURL: () => "file:///renderer/index.html",
      loadFile: async () => undefined,
      loadURL: async () => undefined,
    };
    constructor(options: Record<string, unknown>) {
      constructedOptions.push(options);
    }
    isDestroyed = () => false;
    isMaximized = () => false;
    isFullScreen = () => false;
    loadFile = async () => undefined;
    loadURL = async () => undefined;
    on = () => this;
    once = () => this;
    setWindowButtonPosition = () => undefined;
  }

  mock.module("electron", {
    namedExports: {
      app: { isPackaged: true, getPath: () => tmpdir(), on: () => undefined },
      BrowserWindow: FakeBrowserWindow,
      clipboard: { writeText: () => undefined },
      Menu: { buildFromTemplate: () => ({ popup: () => undefined }), getApplicationMenu: () => null, setApplicationMenu: () => undefined },
      nativeTheme: { shouldUseDarkColors: false },
      screen: {
        getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1440, height: 900 } }],
        getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
      },
      shell: { openExternal: async () => undefined },
      session: { fromPartition: () => ({}) },
      dialog: { showMessageBox: async () => ({ response: 0 }) },
      crashReporter: { start: () => undefined },
      ipcMain: { handle: () => undefined, on: () => undefined, removeHandler: () => undefined },
      webContents: { fromId: () => undefined },
      net: { request: () => ({}) },
      utilityProcess: { fork: () => ({}) },
      safeStorage: { isEncryptionAvailable: () => false },
      MessageChannelMain: class { port1 = {}; port2 = {}; },
      MessagePortMain: class {},
      Notification: class {},
      MenuItem: class {},
      Tray: class {},
      globalShortcut: { register: () => false, unregister: () => undefined, unregisterAll: () => undefined },
      powerMonitor: { on: () => undefined, off: () => undefined },
      powerSaveBlocker: { start: () => 0, stop: () => undefined },
      protocol: { registerSchemesAsPrivileged: () => undefined, handle: () => undefined },
      systemPreferences: {},
      desktopCapturer: {},
      nativeImage: { createEmpty: () => ({}) },
      contentTracing: {},
    },
  });

  const { createBrowserWindow } = await import("../src/main/desktopWindowChrome.js");
  createBrowserWindow({
    iconPath: "/icon.png",
    preloadPath: "/preload.js",
    logger: { warn: () => undefined },
  });

  assert.equal(constructedOptions.length, 1);
  const webPrefs = constructedOptions[0]!.webPreferences as Record<string, unknown>;
  assert.equal(webPrefs.v8CacheOptions, "bypassHeatCheck");
  assert.equal(webPrefs.sandbox, true);
  assert.equal(webPrefs.contextIsolation, true);
  assert.equal(webPrefs.webSecurity, true);
});

function createFakeGuest(id: number, initialUrl = "https://example.test/page") {
  const emitter = new EventEmitter();
  const throttlingCalls: boolean[] = [];
  const loadedUrls: string[] = [];
  let url = initialUrl;
  let focused = false;
  let audible = false;
  let captured = false;
  let destroyed = false;

  const guest: ReclaimableWebContents & {
    emitEvent(name: string): void;
    setState(patch: Partial<{ focused: boolean; audible: boolean; captured: boolean; destroyed: boolean }>): void;
    throttlingCalls: boolean[];
    loadedUrls: string[];
  } = {
    id,
    getType: () => "webview",
    isDestroyed: () => destroyed,
    isFocused: () => focused,
    isCurrentlyAudible: () => audible,
    isBeingCaptured: () => captured,
    setBackgroundThrottling: (allowed) => {
      throttlingCalls.push(allowed);
    },
    getURL: () => url,
    loadURL: async (nextUrl) => {
      url = nextUrl;
      loadedUrls.push(nextUrl);
    },
    on: (event, listener) => {
      emitter.on(event, listener);
    },
    removeListener: (event, listener) => {
      emitter.removeListener(event, listener);
    },
    emitEvent: (name) => emitter.emit(name),
    setState: (patch) => {
      if (patch.focused !== undefined) focused = patch.focused;
      if (patch.audible !== undefined) audible = patch.audible;
      if (patch.captured !== undefined) captured = patch.captured;
      if (patch.destroyed !== undefined) destroyed = patch.destroyed;
    },
    throttlingCalls,
    loadedUrls,
  };
  return guest;
}

test("idleWebContentsReclaim freezes idle background guests, protects active/audible/recording/agent tabs, and unfreezes on focus", () => {
  assert.equal(isWebContentsProtectedFromReclaim({ focused: false, audible: false, recording: false, activeAgentTab: false }), false);
  assert.equal(isWebContentsProtectedFromReclaim({ focused: true, audible: false, recording: false, activeAgentTab: false }), true);
  assert.equal(
    selectIdleWebContentsAction({
      idleMs: 1000,
      freezeThresholdMs: 500,
      discardThresholdMs: 1500,
      frozen: true,
      discarded: false,
      underMemoryPressure: false,
      protectedFromReclaim: true,
    }),
    "unfreeze",
  );

  let clock = 10_000;
  let activeAgentId: number | null = 3;
  const scheduled = new Set<() => void>();
  const controller = createIdleWebContentsReclaimController({
    idleThresholdMs: 5_000,
    discardThresholdMs: 15_000,
    sweepIntervalMs: 1_000,
    now: () => clock,
    schedule: (callback) => {
      scheduled.add(callback);
      return { cancel: () => scheduled.delete(callback) };
    },
    isUnderMemoryPressure: () => false,
    isActiveAgentGuest: (id) => id === activeAgentId,
  });

  const idleGuest = createFakeGuest(1, "https://docs.example.test");
  const audibleGuest = createFakeGuest(2);
  audibleGuest.setState({ audible: true });
  const agentGuest = createFakeGuest(3);
  const recordingGuest = createFakeGuest(4);
  recordingGuest.setState({ captured: true });
  const focusedGuest = createFakeGuest(5);
  focusedGuest.setState({ focused: true });

  for (const guest of [idleGuest, audibleGuest, agentGuest, recordingGuest, focusedGuest]) {
    controller.observe(guest);
  }
  assert.equal(scheduled.size, 1);

  clock += 6_000;
  const firstSweep = controller.sweep();
  assert.deepEqual(firstSweep.frozenIds, [1]);
  assert.equal(controller.isFrozen(1), true);
  assert.deepEqual(idleGuest.throttlingCalls, [true]);
  assert.equal(controller.isFrozen(2), false);
  assert.equal(controller.isFrozen(3), false);
  assert.equal(controller.isFrozen(4), false);
  assert.equal(controller.isFrozen(5), false);

  // Focusing immediately unfreezes without waiting for the next sweep.
  idleGuest.setState({ focused: true });
  idleGuest.emitEvent("focus");
  assert.equal(controller.isFrozen(1), false);
  assert.deepEqual(idleGuest.throttlingCalls, [true, false]);

  // Blurring and exceeding discard threshold under memory pressure discards the idle guest and restores on focus.
  idleGuest.setState({ focused: false });
  idleGuest.emitEvent("blur");
  clock += 16_000;
  const pressureSweep = controller.sweep(true);
  assert.deepEqual(pressureSweep.discardedIds, [1]);
  assert.equal(controller.isDiscarded(1), true);
  assert.deepEqual(idleGuest.loadedUrls, ["about:blank"]);

  idleGuest.setState({ focused: true });
  idleGuest.emitEvent("focus");
  assert.equal(controller.isDiscarded(1), false);
  assert.deepEqual(idleGuest.loadedUrls, ["about:blank", "https://docs.example.test"]);

  // Destroyed guests clean up and stop timer when empty.
  activeAgentId = null;
  for (const guest of [idleGuest, audibleGuest, agentGuest, recordingGuest, focusedGuest]) {
    guest.setState({ destroyed: true });
    guest.emitEvent("destroyed");
  }
  assert.equal(controller.status().observedCount, 0);
  assert.equal(scheduled.size, 0);
  controller.dispose();
});

test("retired companionPetOverlay creates zero BrowserWindows and preserves API", async () => {
  let created = 0;
  const overlay = createCompanionPetOverlay({
    createWindow: () => {
      created += 1;
      throw new Error("should never create an overlay window");
    },
    workArea: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
    loadPage: () => {
      throw new Error("should never load an overlay page");
    },
    preloadPath: "/preload.js",
    restrictNavigation: () => undefined,
    readCustomImage: async () => null,
    openTask: () => undefined,
    showOrvlet: () => undefined,
    logger: { info: () => undefined, warn: () => undefined },
  });

  await overlay.applySettings({ enabled: true, pet: "robot" });
  assert.equal(created, 0);
  assert.equal(overlay.isOverlay(1), false);
  assert.equal(overlay.state().pet, "robot");
  overlay.dispose();
});

test("createLoopbackLlmsterClient speaks LM Studio loopback WebSocket RPC/channels with zero @lmstudio/sdk", async (t) => {
  const runtimeSource = await readFile(
    resolve(import.meta.dirname, "../src/main/managedEngines/managedLlmsterRuntime.ts"),
    "utf8",
  );
  assert.doesNotMatch(runtimeSource, /@lmstudio\/sdk/u);

  assert.throws(() => createLoopbackLlmsterClient("ws://example.com:1234"), /non-loopback/u);
  assert.throws(() => createLoopbackLlmsterClient("wss://127.0.0.1:1234"), /non-loopback/u);

  const home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-loopback-llmster-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const selected = join(home, "model.gguf");
  await writeFile(selected, "gguf-bytes");
  const build = { llmsterHome: home, daemonVersion: "0.1.0+2" } as never;
  await prepareLlmsterModel(build, selected);

  const modelKeyPath = `orvlet/${createHash("sha256").update(selected).digest("hex")}/model.gguf`;
  const expectedIdentifier = `orvlet-${createHash("sha256").update(selected).digest("hex").slice(0, 24)}`;
  let startedHttpConfig: unknown = null;
  let loadedLoadConfigStack: unknown = null;
  let canceledLoadChannel = false;

  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  t.after(() => new Promise<void>((resolveClose) => wss.close(() => resolveClose())));
  await new Promise<void>((resolveListen) => wss.once("listening", () => resolveListen()));
  const address = wss.address();
  assert.ok(address && typeof address === "object");
  const daemonPort = address.port;

  const internal = join(home, ".lmstudio", ".internal");
  await mkdir(internal, { recursive: true });
  await writeFile(join(internal, "http-server.json"), JSON.stringify({ pid: process.pid, port: daemonPort }));

  wss.on("connection", (ws, req) => {
    let authed = false;
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      if (!authed) {
        assert.equal(msg.authVersion, 1);
        assert.equal(typeof msg.clientIdentifier, "string");
        assert.equal(typeof msg.clientPasskey, "string");
        authed = true;
        ws.send(JSON.stringify({ success: true }));
        return;
      }
      if (req.url === "/system" && msg.type === "rpcCall" && msg.endpoint === "listDownloadedModels") {
        ws.send(
          JSON.stringify({
            type: "rpcResult",
            callId: msg.callId,
            result: [
              { type: "embedding", path: "other/embed.gguf", format: "gguf", modelKey: "embed-key" },
              { type: "llm", path: modelKeyPath, format: "gguf", modelKey: "local-gguf-key" },
            ],
          }),
        );
      } else if (req.url === "/system" && msg.type === "rpcCall" && msg.endpoint === "startHttpServer") {
        startedHttpConfig = msg.parameter;
        ws.send(JSON.stringify({ type: "rpcResult", callId: msg.callId, result: null }));
      } else if (req.url === "/llm" && msg.type === "channelCreate" && msg.endpoint === "loadModel") {
        const param = msg.creationParameter as { modelKey: string; identifier: string; loadConfigStack: unknown };
        loadedLoadConfigStack = param.loadConfigStack;
        if (param.modelKey === "cancel-me") {
          return;
        }
        ws.send(JSON.stringify({ type: "channelSend", channelId: msg.channelId, message: { type: "progress", progress: 0.5 } }));
        ws.send(
          JSON.stringify({
            type: "channelSend",
            channelId: msg.channelId,
            message: {
              type: "success",
              info: {
                instanceReference: "inst-1",
                path: modelKeyPath,
                identifier: param.identifier,
              },
            },
          }),
        );
      } else if (req.url === "/llm" && msg.type === "channelSend") {
        if ((msg.message as { type?: string }).type === "cancel") canceledLoadChannel = true;
      } else if (req.url === "/llm" && msg.type === "rpcCall" && msg.endpoint === "getModelInfo") {
        const param = msg.parameter as { specifier: { type: string; instanceReference: string } };
        assert.equal(param.specifier.instanceReference, "inst-1");
        ws.send(
          JSON.stringify({
            type: "rpcResult",
            callId: msg.callId,
            result: { path: modelKeyPath, identifier: expectedIdentifier },
          }),
        );
      }
    });
  });

  await waitForLlmsterReady({
    build,
    modelPath: selected,
    port: 8031,
    owned: { pid: process.pid } as never,
    timeoutMs: 2_000,
    quitting: () => false,
    ownsListener: async () => true,
    fetchImpl: async (url) => {
      const target = String(url);
      if (target === `http://127.0.0.1:${daemonPort}/lms-status`) {
        return new Response(JSON.stringify({ package: "daemon", version: "0.1.0+2" }));
      }
      if (target === "http://127.0.0.1:8031/v1/models") {
        return new Response(JSON.stringify({ data: [{ id: expectedIdentifier }] }));
      }
      throw new Error(`Unexpected fetch URL: ${target}`);
    },
  });

  assert.deepEqual(startedHttpConfig, { port: 8031, cors: false });
  assert.deepEqual(loadedLoadConfigStack, {
    layers: [
      {
        layerName: "apiOverride",
        config: {
          fields: [
            { key: "llm.load.contextLength", value: 4096 },
            {
              key: "load.gpuSplitConfig",
              value: { strategy: "evenly", disabledGpus: [], priority: [], customRatio: [] },
            },
          ],
        },
      },
    ],
  });

  // Verify abort sends channel cancel cleanly.
  const client = createLoopbackLlmsterClient(`ws://127.0.0.1:${daemonPort}`);
  const abortController = new AbortController();
  const pendingLoad = client.llm.load("cancel-me", {
    identifier: "cancel-id",
    signal: abortController.signal,
  });
  setTimeout(() => abortController.abort(new Error("user cancelled")), 20);
  await assert.rejects(pendingLoad, /user cancelled/u);
  await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  assert.equal(canceledLoadChannel, true);
  await client[Symbol.asyncDispose]();
});
