import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

function source(path: string) {
  return ts.createSourceFile(path, readFileSync(new URL(`../${path}`, import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
}

function find<T extends ts.Node>(node: ts.Node, match: (candidate: ts.Node) => candidate is T): T | undefined {
  return match(node) ? node : ts.forEachChild(node, (child) => find(child, match));
}

test("desktop factory retains all shared preload bindings for the workbench", async (t) => {
  const preload = find(source("packages/desktop/src/preload/index.ts"), (node): node is ts.CallExpression =>
    ts.isCallExpression(node) && node.expression.getText() === "contextBridge.exposeInMainWorld" && node.arguments[0]?.getText() === '"orvlet"',
  );
  const exposed = preload?.arguments[1];
  assert.ok(exposed && ts.isSatisfiesExpression(exposed) && ts.isObjectLiteralExpression(exposed.expression));
  const contract = find(source("packages/shared/src/platform.ts"), (node): node is ts.InterfaceDeclaration =>
    ts.isInterfaceDeclaration(node) && node.name.text === "IPlatformService",
  );
  assert.ok(contract);
  const methods = new Set(contract.members.filter(ts.isMethodSignature).map((member) => member.name.getText()));
  const expected = exposed.expression.properties
    .map((property) => property.name?.getText())
    .filter((name): name is string => name !== undefined && methods.has(name));
  assert.ok(expected.length > 100);
  const calls: Array<[string, ...unknown[]]> = [];
  const reply = Promise.resolve({ ok: true });
  const bridge = Object.fromEntries(expected.map((name) => [
    name,
    (...args: unknown[]) => { calls.push([name, ...args]); return reply; },
  ]));
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  });
  Object.defineProperty(globalThis, "window", { configurable: true, value: { orvlet: bridge } });
  const { createDesktopPlatform } = await import("../packages/desktop/src/renderer/src/desktopPlatform.ts");
  const platform = createDesktopPlatform({ isLocalDevelopmentRuntime: false }) as unknown as Record<string, (...args: unknown[]) => unknown>;
  assert.deepEqual(expected.filter((name) => typeof platform[name] !== "function"), []);
  for (const [name, argument] of [
    ["listRemoteThreadsReadOnly", "environment-1"],
    ["brokerPeerTransitivePairing", { peerId: "peer-1" }],
    ["engineFileMention", { query: "readme" }],
    ["listDocumentScanCameras", undefined],
    ["captureDocumentScanCamera", { deviceId: "camera-1", keepPageIds: [] }],
  ] as const) {
    assert.equal(argument === undefined ? platform[name]!() : platform[name]!(argument), reply);
    assert.deepEqual(calls.pop(), argument === undefined ? [name] : [name, argument]);
  }
});

function mainSettingsSync() {
  const sync = find(source("packages/desktop/src/main/index.ts"), (node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === "syncImmediateAppSettings",
  );
  assert.ok(sync?.body);
  return sync.body.statements;
}

test("the Main settings sync branch reconfigures on each new engine input and on clearing it", () => {
  const branch = mainSettingsSync().find((statement): statement is ts.IfStatement =>
    ts.isIfStatement(statement) && statement.thenStatement.getText().includes("void orvletEngine?.reconfigure()"),
  );
  assert.ok(branch);
  // Execute the actual branch with an engine spy, without booting Electron Main.
  const run = (patch: Record<string, unknown>) => {
    let calls = 0;
    runInNewContext(branch.getText(), { patch, orvletEngine: { reconfigure: () => calls++ } });
    return calls;
  };
  for (const [key, value] of Object.entries({
    orvletEngineMetricsFile: "/tmp/metrics.jsonl",
    orvletEngineApiCompaction: false,
    orvletEngineApiResearch: true,
    orvletEngineApiResearchProvider: "searxng",
    orvletEngineApiResearchEndpoint: "http://localhost:8888",
    webSearch: { backend: "searxng" },
    huggingFaceMirror: "http://localhost:8080",
    httpProxy: "http://localhost:3128",
    httpProxyNoProxy: "localhost",
    httpProxyCaCertPath: "/tmp/ca.pem",
  })) {
    assert.equal(run({ [key]: value }), 1, key);
    assert.equal(run({ [key]: undefined }), 1, `clear ${key}`);
  }
  assert.equal(run({ selectedMicrophone: "microphone" }), 0);
});

test("Main distinguishes wake enablement from changes that replace capture", () => {
  const statements = mainSettingsSync();
  const captureFlag = statements.find((statement) =>
    ts.isVariableStatement(statement) && statement.declarationList.declarations[0]?.name.getText() === "wakeCaptureChanged",
  );
  const refresh = statements.find((statement) =>
    ts.isIfStatement(statement) && statement.thenStatement.getText().includes("refreshVoiceWakeWord("),
  );
  assert.ok(captureFlag && refresh);
  const run = (patch: Record<string, unknown>) => {
    const requests: boolean[] = [];
    runInNewContext(`${captureFlag.getText()}\n${refresh.getText()}`, {
      patch,
      refreshVoiceWakeWord: (restart: boolean) => requests.push(restart),
    });
    return requests;
  };
  assert.deepEqual(run({ voiceWakeWordEnabled: true }), [false]);
  assert.deepEqual(run({ voiceLanguage: "en-US" }), [true]);
  assert.deepEqual(run({ selectedMicrophone: "" }), [true]);
  assert.deepEqual(run({ voiceDictationEngine: "localWhisper" }), [true]);
  assert.deepEqual(run({ orvletEngineApiResearch: true }), []);
});
