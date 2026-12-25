// Run with: pnpm exec tsx --test tests/phone-control-product-path.row1706.test.ts
// Row 1706 product path (specs/orvlet-engine-tensorfold-rows-1702-1706.md, "Row 1706: product path"):
// the Local Host's durable phone-local lock and grant, verified dispatch through the device adapter,
// fork inheritance, hidden cross-chat search, the runtime's local-only tool and model guards and the
// PhoneControl tool's command mapping. No physical phone is used here (that run is owner-only).
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  isPhoneLocalProviderBaseUrl,
  parseAndroidLockState,
  parseAndroidUiHierarchy,
  parseWebDriverAgentSource,
  phoneControlAllowRequestSchema,
  type PhoneControlAction,
  type PhoneScreenObservation,
} from "../packages/shared/src/phone-control.ts";
import { createPhoneControlHost, withPhoneLocalSessionsHidden } from "../packages/services/src/phone-control/phoneControlHost.ts";
import { createPhoneDeviceAdapter, parseAdbDeviceList, type PhoneDeviceAdapter } from "../packages/services/src/phone-control/phoneDevices.ts";
import { applyPhoneLocalGuard } from "../apps/orvlet-cli/packages/adapters/src/model/runner-request-policy.ts";
// The same @orvlet/contracts module instance the adapter resolves (its built entry).
import { runWithModelInvocationContext } from "../apps/orvlet-cli/packages/contracts/dist/index.js";
import { resolveRuntimeDisallowedTools } from "../apps/orvlet-cli/packages/core/src/runtime/helpers/tool-allowlist.ts";
import { isCompactIntegrationTool } from "../apps/orvlet-cli/packages/core/src/tool/prompt-profile-tools.ts";
import { formatPhoneControlResult, phoneControlCommand } from "../apps/orvlet-cli/packages/core/src/tool/handlers/phone-control.ts";

const XML = `<?xml version='1.0' encoding='UTF-8'?><hierarchy rotation="0">
<node index="0" text="" class="android.widget.FrameLayout" package="com.example.notes" bounds="[0,0][1080,2400]">
<node index="1" text="New note" class="android.widget.Button" clickable="true" bounds="[100,200][500,300]" />
<node index="2" text="" content-desc="Title" class="android.widget.EditText" focused="true" clickable="true" bounds="[100,400][980,500]" />
<node index="3" text="secret" class="android.widget.EditText" password="true" clickable="true" bounds="[100,600][980,700]" />
</node></hierarchy>`;

function observation(overrides: Partial<PhoneScreenObservation> = {}): PhoneScreenObservation {
  return {
    sessionId: "adb:R58M1",
    observationId: `obs-${Math.random()}`,
    capturedAt: Date.now(),
    foregroundApp: "com.example.notes",
    dimensions: { width: 1080, height: 2400 },
    lockState: "unlocked",
    isPasswordScreen: false,
    pixelDigest: "p1",
    elements: [
      { id: "e0", label: "New note", role: "button", bounds: { x: 100, y: 200, width: 400, height: 100 } },
      { id: "e1", label: "Title", role: "textfield", bounds: { x: 100, y: 400, width: 880, height: 100 }, focused: true },
    ],
    ...overrides,
  };
}

function scriptedAdapter(reads: Array<Partial<PhoneScreenObservation>>) {
  const acted: PhoneControlAction[] = [];
  const adapter: PhoneDeviceAdapter = {
    async observe() {
      const next = reads.length > 1 ? reads.shift()! : reads[0] ?? {};
      return { ok: true, value: observation(next) };
    },
    async act(_platform, _device, action) {
      acted.push(action);
      return { ok: true, value: undefined };
    },
    async listAndroidDevices() {
      return { ok: true, value: [{ serial: "R58M1", state: "device", model: "Pixel 8" }] };
    },
    async pairAndroidWireless() {
      return { ok: false, error: "not in this test" };
    },
  };
  return { adapter, acted };
}

test("row 1706: shared parsers read uiautomator, keyguard and WDA trees; locality and allow request checks", () => {
  const parsed = parseAndroidUiHierarchy(XML);
  assert.equal(parsed.foregroundApp, "com.example.notes");
  assert.equal(parsed.isPasswordScreen, true);
  assert.deepEqual(parsed.elements.map((element) => `${element.role}:${element.label}`), ["button:New note", "textfield:Title", "secure-textfield:secret"]);
  assert.equal(parsed.elements[1]!.focused, true);
  assert.equal(parseAndroidLockState("    mShowingLockscreen=true mShowingDream=false"), "locked");
  assert.equal(parseAndroidLockState("isStatusBarKeyguard=false"), "unlocked");
  assert.equal(parseAndroidLockState("nothing here"), "unknown");
  const wda = parseWebDriverAgentSource({
    type: "XCUIElementTypeApplication",
    name: "Settings",
    children: [
      { type: "XCUIElementTypeButton", label: "Wi-Fi", rect: { x: 0, y: 100, width: 390, height: 44 } },
      { type: "XCUIElementTypeSecureTextField", label: "Password", rect: { x: 0, y: 200, width: 390, height: 44 } },
    ],
  });
  assert.equal(wda.foregroundApp, "Settings");
  assert.equal(wda.isPasswordScreen, true);
  assert.deepEqual(wda.elements.map((element) => element.role), ["button", "secure-textfield"]);
  assert.equal(isPhoneLocalProviderBaseUrl("http://127.0.0.1:11434/v1"), true);
  assert.equal(isPhoneLocalProviderBaseUrl("http://[::1]:8080"), true);
  assert.equal(isPhoneLocalProviderBaseUrl("http://192.168.1.5:11434/v1"), false);
  assert.equal(isPhoneLocalProviderBaseUrl("https://api.example.com/v1"), false);
  assert.equal(phoneControlAllowRequestSchema.safeParse({ platform: "iphone-wda", device: "http://example.com:8100" }).success, false);
  assert.equal(phoneControlAllowRequestSchema.safeParse({ platform: "iphone-wda", device: "http://127.0.0.1:8100" }).success, true);
  assert.equal(phoneControlAllowRequestSchema.safeParse({ platform: "android-adb", device: "R58M1; rm -rf /" }).success, false);
  assert.deepEqual(parseAdbDeviceList("List of devices attached\nR58M1  device usb:1-1 product:x model:Pixel_8 device:y\n192.168.1.20:41234 unauthorized\n"), [
    { serial: "R58M1", state: "device", model: "Pixel 8" },
    { serial: "192.168.1.20:41234", state: "unauthorized" },
  ]);
});

test("row 1706: Allow this chat needs a local model and conversation, locks durably and closes the runtime", async () => {
  const root = await mkdtemp(join(tmpdir(), "row1706-"));
  try {
    const policyFile = join(root, "phone-control", "v1", "conversations.json");
    let localModel = false;
    const closed: string[] = [];
    const { adapter } = scriptedAdapter([{}]);
    const make = () =>
      createPhoneControlHost({
        policyFile,
        adapter,
        isSessionModelLocal: async () => localModel,
        applyToOpenRuntime: async (target, preference) => void closed.push(`${target.sessionId}:${preference?.grant ? "grant" : preference ? "locked" : "none"}`),
        forkParentOf: async (target) => (target.sessionId === "fork-1" ? "chat-1" : target.sessionId === "fork-2" ? "fork-1" : undefined),
      });
    const host = make();
    const target = { workspacePath: "/work/app", sessionId: "chat-1" };
    const cloud = await host.service.allowChat(target, { platform: "android-adb", device: "R58M1" });
    assert.deepEqual(cloud, { ok: false, error: "Allow this chat requires a model running on this Mac." });
    const remote = await host.service.allowChat({ ...target, workspaceIdentity: "ssh://box/work/app" }, { platform: "android-adb", device: "R58M1" });
    assert.equal(remote.ok, false);
    localModel = true;
    const allowed = await host.service.allowChat(target, { platform: "android-adb", device: "R58M1" });
    assert.ok(allowed.ok);
    assert.equal(allowed.view.phoneLocalOnly, true);
    assert.equal(allowed.view.grant?.actionsRemaining, 40);
    assert.deepEqual(closed, ["chat-1:grant"], "the open runtime got the grant at once");
    const preference = await host.runtimePreference(target);
    assert.equal(preference.phoneControl?.localOnly, true);
    assert.equal(preference.phoneControl?.grant?.device, "R58M1");
    assert.equal(((await stat(policyFile)).mode & 0o777).toString(8), "600");

    // A restarted Host reads the same lock and grant; a fork (and a fork of a fork) is locked without the grant.
    const restarted = make();
    assert.equal((await restarted.service.getConversation(target)).grant?.device, "R58M1");
    const fork = await restarted.runtimePreference({ workspacePath: "/work/app", sessionId: "fork-2" });
    assert.deepEqual(fork, { phoneControl: { localOnly: true } });
    assert.deepEqual([...(await restarted.lockedSessionIds("/work/app"))].sort(), ["chat-1", "fork-1", "fork-2"], "every fork on the chain is locked");
    const persisted = JSON.parse(await readFile(policyFile, "utf8")) as { conversations: Record<string, unknown> };
    assert.equal(Object.keys(persisted.conversations).length, 3);

    // Disconnecting ends the grant but never the lock.
    const after = await restarted.service.disconnectChat(target);
    assert.deepEqual(after, { phoneLocalOnly: true });
    assert.deepEqual(await restarted.runtimePreference(target), { phoneControl: { localOnly: true } });

    // Another chat's search never finds a phone-local conversation.
    const search = withPhoneLocalSessionsHidden(
      async () => ({
        ok: true as const,
        match: "fulltext" as const,
        total: 2,
        results: [
          { sessionId: "chat-1", title: "phone", createdAt: 1, updatedAt: 1, archived: false, snippets: [] },
          { sessionId: "chat-9", title: "other", createdAt: 1, updatedAt: 1, archived: false, snippets: [] },
        ],
      }),
      (key) => restarted.lockedSessionIds(key),
    );
    const found = await search({ workspace: { workspacePath: "/work/app" } });
    assert.ok(found.ok);
    assert.deepEqual(found.results.map((result) => result.sessionId), ["chat-9"]);
    assert.equal(found.total, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("row 1706: every action is bound to the observation, re-verified live, counted and paused", async () => {
  const root = await mkdtemp(join(tmpdir(), "row1706-"));
  try {
    const reads: Array<Partial<PhoneScreenObservation>> = [];
    const { adapter, acted } = scriptedAdapter(reads);
    const host = createPhoneControlHost({
      policyFile: join(root, "p.json"),
      adapter,
      isSessionModelLocal: async () => true,
      applyToOpenRuntime: async () => {},
    });
    const target = { workspacePath: "/work/app", sessionId: "chat-1" };
    const workspace = { workspacePath: "/work/app" };
    const noGrant = await host.execute({ sessionId: "chat-1", command: { kind: "observe" } }, workspace);
    assert.equal(noGrant.ok, false);
    assert.ok((await host.service.allowChat(target, { platform: "android-adb", device: "R58M1" })).ok);

    reads.splice(0, reads.length, { pixelDigest: "p1", elements: [...observation().elements, { id: "e2", label: "secret", role: "secure-textfield", bounds: { x: 0, y: 0, width: 1, height: 1 } }] });
    const observed = await host.execute({ sessionId: "chat-1", command: { kind: "observe" } }, workspace);
    assert.ok(observed.ok);
    // A password field's label is withheld from the model.
    assert.equal(observed.observation.elements.find((element) => element.role === "secure-textfield")?.label, "");
    const id = observed.observation.observationId;

    // A stale or invented observation id is refused before anything runs.
    const stale = await host.execute({ sessionId: "chat-1", command: { kind: "act", observationId: "other", action: { kind: "tap", targetId: "e0" } } }, workspace);
    assert.equal(stale.ok, false);
    // The live read shows a changed screen: refused, nothing dispatched.
    reads.splice(0, reads.length, { pixelDigest: "changed" });
    const drifted = await host.execute({ sessionId: "chat-1", command: { kind: "act", observationId: id, action: { kind: "tap", targetId: "e0" } } }, workspace);
    assert.equal(drifted.ok, false);
    assert.match(drifted.ok ? "" : drifted.error, /pixels changed/u);
    // A locked screen is refused.
    reads.splice(0, reads.length, { pixelDigest: "p1", lockState: "locked" });
    const locked = await host.execute({ sessionId: "chat-1", command: { kind: "act", observationId: id, action: { kind: "tap", targetId: "e0" } } }, workspace);
    assert.equal(locked.ok, false);
    assert.equal(acted.length, 0);

    // Same screen live, then after the action: dispatched and counted; unchanged three times pauses.
    let currentId = id;
    for (let index = 0; index < 3; index += 1) {
      reads.splice(0, reads.length, { pixelDigest: "p1" }, { pixelDigest: "p1" });
      const done = await host.execute({ sessionId: "chat-1", command: { kind: "act", observationId: currentId, action: { kind: "tap", targetId: "e0" } } }, workspace);
      assert.ok(done.ok, done.ok ? "" : done.error);
      assert.equal(done.dispatchedActions, index + 1);
      currentId = done.observation.observationId;
      if (index === 2) assert.equal(done.pausedForUnchanged, true);
    }
    assert.equal(acted.length, 3);
    const paused = await host.execute({ sessionId: "chat-1", command: { kind: "act", observationId: currentId, action: { kind: "tap", targetId: "e0" } } }, workspace);
    assert.equal(paused.ok, false);
    assert.match(paused.ok ? "" : paused.error, /paused/u);
    assert.equal((await host.service.getConversation(target)).grant?.actionsRemaining, 37);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("row 1706: the adb adapter reads controls, taps centers, refuses %s and pairs with the code on stdin only", async () => {
  const calls: Array<{ args: readonly string[]; stdin?: string }> = [];
  const png = Buffer.alloc(33);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  png.writeUInt32BE(1080, 16);
  png.writeUInt32BE(2400, 20);
  const adapter = createPhoneDeviceAdapter({
    runAdb: async (args, limits) => {
      calls.push({ args, ...(limits.stdin !== undefined ? { stdin: limits.stdin } : {}) });
      const out = args.includes("uiautomator")
        ? XML
        : args.includes("screencap")
          ? png
          : args.join(" ").includes("dumpsys")
            ? "mShowingLockscreen=false"
            : args[0] === "pair"
              ? "Successfully paired to 192.168.1.20:37000"
              : args[0] === "connect"
                ? "connected to 192.168.1.20:41234"
                : "";
      return { exitCode: 0, signal: null, stdout: Buffer.isBuffer(out) ? out : Buffer.from(out), stdoutTruncated: false, stderr: "", timedOut: false, cancelled: false };
    },
  });
  const observed = await adapter.observe("android-adb", "R58M1");
  assert.ok(observed.ok);
  assert.equal(observed.value.lockState, "unlocked");
  assert.deepEqual(observed.value.dimensions, { width: 1080, height: 2400 });
  assert.equal(observed.value.pixelDigest.length, 64);
  const tapped = await adapter.act("android-adb", "R58M1", { kind: "tap", targetId: "e0" }, observed.value);
  assert.ok(tapped.ok);
  assert.deepEqual(calls.at(-1)?.args, ["-s", "R58M1", "shell", "input tap 300 250"]);
  const typed = await adapter.act("android-adb", "R58M1", { kind: "type", targetId: "e1", text: "100%s" }, observed.value);
  assert.equal(typed.ok, false);
  const paired = await adapter.pairAndroidWireless({ host: "192.168.1.20", pairingPort: 37000, connectionPort: 41234, pairingCode: "123456" });
  assert.deepEqual(paired, { ok: true, value: { serial: "192.168.1.20:41234" } });
  const pairCall = calls.find((call) => call.args[0] === "pair");
  assert.deepEqual(pairCall, { args: ["pair", "192.168.1.20:37000"], stdin: "123456\n" });
  assert.ok(calls.every((call) => !call.args.join(" ").includes("123456")), "the code is never an argument");
  const publicHost = await adapter.pairAndroidWireless({ host: "8.8.8.8", pairingPort: 37000, connectionPort: 41234, pairingCode: "123456" });
  assert.equal(publicHost.ok, false);
});

test("row 1706: the runtime refuses cloud endpoints and web/cross-chat tools for a phone-local chat", async () => {
  let sent = 0;
  const executor = {
    async generateText() {
      sent += 1;
      return { text: "ok" } as never;
    },
    async *streamText() {
      sent += 1;
      yield { type: "finish" } as never;
    },
  };
  const cloud = applyPhoneLocalGuard({ baseUrl: "https://api.example.com/v1" }, executor as never);
  const local = applyPhoneLocalGuard({ baseUrl: "http://127.0.0.1:11434/v1" }, executor as never);
  const blockedStream = runWithModelInvocationContext({ phoneLocalOnly: true }, () => cloud.streamText({} as never));
  await runWithModelInvocationContext({ phoneLocalOnly: true }, async () => {
    await assert.rejects(cloud.generateText({} as never), /locked to models on this Mac/u);
    await local.generateText({} as never);
  });
  // Iterated outside the invocation context, the stream made inside it is still refused.
  await assert.rejects(async () => {
    for await (const _event of blockedStream) void _event;
  }, /locked to models on this Mac/u);
  assert.equal(sent, 1);
  await cloud.generateText({} as never);
  assert.equal(sent, 2, "an ordinary chat still reaches its cloud model");

  const disallowed = resolveRuntimeDisallowedTools({ phoneControl: { localOnly: true } } as never) ?? [];
  for (const name of ["WebSearch", "WebFetch", "SearchSessions", "ReadSessionContext"]) assert.ok(disallowed.includes(name), name);
  assert.equal(resolveRuntimeDisallowedTools({} as never), undefined);
  assert.equal(isCompactIntegrationTool("PhoneControl"), true, "a model on this computer (Compact profile) still gets the allowed PhoneControl tool");

  assert.deepEqual(phoneControlCommand({ action: "observe" }), { kind: "observe" });
  assert.equal(typeof phoneControlCommand({ action: "tap", target: "e0" }), "string", "an action needs the observation id");
  assert.deepEqual(phoneControlCommand({ action: "back", observation_id: "o1" }), { kind: "act", observationId: "o1", action: { kind: "navigate", button: "back" } });
  const text = formatPhoneControlResult({
    ok: true,
    observation: { observationId: "o2", foregroundApp: "com.example.notes", lockState: "unlocked", isPasswordScreen: false, dimensions: { width: 1080, height: 2400 }, elements: [{ id: "e0", label: "New note", role: "button", bounds: { x: 1, y: 2, width: 3, height: 4 } }] },
    dispatchedActions: 1,
    actionsRemaining: 39,
    expiresAt: Date.now() + 600_000,
    pausedForUnchanged: false,
  });
  assert.match(text, /observation_id: o2/u);
  assert.match(text, /\[e0\] button "New note" @1,2,3,4/u);
  assert.match(formatPhoneControlResult({ ok: false, error: "No grant" }), /refused: No grant/u);
});
