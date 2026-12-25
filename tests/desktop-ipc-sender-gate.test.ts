// specs/standalone-desktop.md "Renderer security": every IPC channel answers only the main frame of
// an Orvlet window showing the interface, and OpenExternal takes web and mail links only.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import {
  installAppIpcSenderGate,
  isTrustedAppIpcSender,
  readIpcSenderFacts,
  type GateableIpcMain,
} from "../packages/desktop/src/main/desktopIpcSenderGate.js";
import { isAllowedExternalOpenUrl } from "../packages/desktop/src/main/desktopRendererSecurityPolicy.js";
import { PlatformChannels } from "../packages/shared/src/channels.js";

const APP = "file:///Applications/Orvlet.app/Contents/Resources/app/out/renderer/index.html";
const isAppUrl = (url: string) => url.startsWith("file:///Applications/Orvlet.app/Contents/Resources/app/out/renderer/");

class FakeIpcMain extends EventEmitter implements GateableIpcMain {
  handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  handle(channel: string, listener: (event: never, ...args: unknown[]) => unknown) {
    this.handlers.set(channel, listener as never);
  }
  handleOnce(channel: string, listener: (event: never, ...args: unknown[]) => unknown) {
    this.handlers.set(channel, listener as never);
  }
  invoke(channel: string, event: unknown, ...args: unknown[]) {
    return this.handlers.get(channel)!(event, ...args);
  }
}

function sender(type: string, url: string, main = true) {
  const mainFrame = { url };
  const frame = main ? mainFrame : { url };
  return { sender: { getType: () => type, mainFrame }, senderFrame: frame } as {
    sender: unknown;
    senderFrame: unknown;
    returnValue?: unknown;
  };
}

test("only the main frame of an Orvlet window showing the interface is a trusted sender", () => {
  assert.equal(isTrustedAppIpcSender(readIpcSenderFacts(sender("window", APP) as never), isAppUrl), true);
  assert.equal(isTrustedAppIpcSender(readIpcSenderFacts(sender("window", APP, false) as never), isAppUrl), false, "subframe");
  assert.equal(isTrustedAppIpcSender(readIpcSenderFacts(sender("webview", APP) as never), isAppUrl), false, "guest");
  assert.equal(isTrustedAppIpcSender(readIpcSenderFacts(sender("window", "https://example.com/") as never), isAppUrl), false);
  assert.equal(isTrustedAppIpcSender(readIpcSenderFacts({ sender: null, senderFrame: null } as never), isAppUrl), false);
});

test("the gate wraps every registration, refuses other senders and keeps removal working", () => {
  const ipc = new FakeIpcMain();
  const rejected: string[] = [];
  installAppIpcSenderGate(ipc, {
    isAppUrl,
    exemptChannels: new Set(["exempt"]),
    onRejected: (channel) => rejected.push(channel),
  });
  let calls = 0;
  ipc.handle("privileged", () => ++calls);
  assert.equal(ipc.invoke("privileged", sender("window", APP)), 1);
  assert.throws(() => ipc.invoke("privileged", sender("webview", "orvlet-artifact://x/y/index.html")), /unexpected frame/);
  assert.throws(() => ipc.invoke("privileged", sender("window", APP, false)), /unexpected frame/);
  assert.equal(calls, 1);

  let sends = 0;
  const listener = () => {
    sends += 1;
  };
  ipc.on("fire", listener);
  ipc.emit("fire", sender("window", APP));
  const syncEvent = sender("window", "data:text/html,x");
  ipc.emit("fire", syncEvent);
  assert.equal(sends, 1);
  assert.equal(syncEvent.returnValue, null, "a refused synchronous sender does not hang");
  ipc.removeListener("fire", listener);
  assert.equal(ipc.listenerCount("fire"), 0, "removing the original listener removes its wrapper");

  let exempt = 0;
  ipc.on("exempt", () => {
    exempt += 1;
  });
  ipc.emit("exempt", sender("webview", "https://example.com/"));
  assert.equal(exempt, 1, "an exempt channel validates its own sender");
  assert.deepEqual(rejected, ["privileged", "privileged", "fire"]);
});

test("OpenExternal acknowledgment stays behind the trusted renderer sender gate", () => {
  const ipc = new FakeIpcMain();
  installAppIpcSenderGate(ipc, {
    isAppUrl,
    exemptChannels: new Set(["unrelated-exempt"]),
    onRejected: () => {},
  });
  let opens = 0;
  ipc.handle(PlatformChannels.OpenExternal, () => {
    opens += 1;
    return { opened: true };
  });
  assert.deepEqual(ipc.invoke(PlatformChannels.OpenExternal, sender("window", APP)), { opened: true });
  assert.throws(
    () => ipc.invoke(PlatformChannels.OpenExternal, sender("webview", "https://site.example.test/")),
    /unexpected frame/u,
  );
  assert.throws(
    () => ipc.invoke(PlatformChannels.OpenExternal, sender("window", APP, false)),
    /unexpected frame/u,
  );
  assert.equal(opens, 1);
});

test("OpenExternal accepts web and mail links only", () => {
  assert.equal(isAllowedExternalOpenUrl("https://example.com/"), true);
  assert.equal(isAllowedExternalOpenUrl("http://127.0.0.1:3000/"), true);
  assert.equal(isAllowedExternalOpenUrl("mailto:someone@example.com"), true);
  assert.equal(isAllowedExternalOpenUrl("file:///Applications/Calculator.app"), false);
  assert.equal(isAllowedExternalOpenUrl("file:///tmp/run.command"), false);
  assert.equal(isAllowedExternalOpenUrl("smb://server/share"), false);
  assert.equal(isAllowedExternalOpenUrl("javascript:alert(1)"), false);
  assert.equal(isAllowedExternalOpenUrl("/etc/passwd"), false);
});
