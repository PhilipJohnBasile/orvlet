// Run with: pnpm exec tsx --test tests/user-chrome-extension-bridge.test.ts
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { WebSocket } from "ws";
import {
  UserChromeExtensionBridge,
  userChromeExtensionDirectory,
  userChromeExtensionId,
} from "../packages/desktop/src/main/realChrome/userChromeExtensionBridge.ts";
import { decodeExtensionPairingCode } from "../packages/desktop/src/main/realChrome/userChromeExtensionBridge.ts";
import type { CdpConnection } from "../packages/desktop/src/main/realChrome/cdpConnection.ts";

const extensionDirectory = join(
  import.meta.dirname,
  "../packages/desktop/resources/orvlet-chrome-extension",
);

function onceMessage(socket: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    socket.once("message", (raw) => {
      try {
        resolve(JSON.parse(raw.toString()) as Record<string, unknown>);
      } catch (error) {
        reject(error);
      }
    });
    socket.once("error", reject);
  });
}

function connectRejected(url: string, origin: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { origin });
    socket.once("open", () => {
      socket.close();
      reject(new Error("unexpected websocket connection"));
    });
    socket.once("error", () => resolve());
  });
}

function sendHello(socket: WebSocket, token: string, extensionVersion = "1.0.0"): void {
  socket.send(
    JSON.stringify({ type: "hello", version: 1, token, extensionVersion }),
  );
}

test("pairing accepts only the packaged extension origin and consumes its one-time code", async (t) => {
  let connection: CdpConnection | undefined;
  const bridge = new UserChromeExtensionBridge({
    extensionDirectory,
    onConnection: (next) => {
      connection = next;
    },
  });
  t.after(() => bridge.dispose());

  const pairing = await bridge.preparePairing();
  assert.equal(pairing.extensionDirectory, extensionDirectory);
  const details = decodeExtensionPairingCode(pairing.pairingCode);
  assert.equal(new URL(details.endpoint).hostname, "127.0.0.1");
  const extensionId = await userChromeExtensionId(extensionDirectory);
  await connectRejected(details.endpoint, "chrome-extension://not-the-orvlet-id");

  const rejected = new WebSocket(details.endpoint, { origin: `chrome-extension://${extensionId}` });
  const rejectedClosed = new Promise<void>((resolve) => rejected.once("close", () => resolve()));
  await new Promise<void>((resolve, reject) => {
    rejected.once("open", resolve);
    rejected.once("error", reject);
  });
  sendHello(rejected, "A".repeat(43));
  await rejectedClosed;
  assert.equal(bridge.getState().state, "pairing");

  const socket = new WebSocket(details.endpoint, { origin: `chrome-extension://${extensionId}` });
  const helloAck = onceMessage(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  sendHello(socket, details.token);
  assert.deepEqual(await helloAck, { type: "helloAck", version: 1 });
  assert.equal(bridge.getState().state, "connected");
  assert.ok(connection);
  await assert.rejects(bridge.preparePairing(), /Disconnect the current Chrome extension/u);

  const commandResponse = onceMessage(socket);
  const command = connection!.send("Target.setDiscoverTargets", { discover: true });
  const outgoing = await commandResponse;
  assert.deepEqual(outgoing, {
    type: "command",
    id: 1,
    method: "Target.setDiscoverTargets",
    params: { discover: true },
  });
  socket.send(JSON.stringify({ type: "response", id: outgoing.id, result: {} }));
  assert.deepEqual(await command, {});

  const unanswered = connection.send("Target.createTarget", { url: "about:blank" });
  assert.equal((await onceMessage(socket)).method, "Target.createTarget");
  const socketClosed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  bridge.disconnect();
  await assert.rejects(unanswered, /Disconnected by Orvlet/u);
  await socketClosed;
  assert.equal(bridge.getState().state, "disconnected");
});

test("pairing code expires and cannot be reused after expiry", async (t) => {
  let now = 1_800_000_000_000;
  const bridge = new UserChromeExtensionBridge({ extensionDirectory, now: () => now });
  t.after(() => bridge.dispose());
  const pairing = await bridge.preparePairing();
  const details = decodeExtensionPairingCode(pairing.pairingCode);
  const extensionId = await userChromeExtensionId(extensionDirectory);
  now = pairing.expiresAt + 1;
  const socket = new WebSocket(details.endpoint, { origin: `chrome-extension://${extensionId}` });
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  sendHello(socket, details.token);
  await closed;
  assert.notEqual(bridge.getState().state, "connected");
});

test("extension directory follows development and packaged app resources", () => {
  assert.equal(
    userChromeExtensionDirectory({ resourcesPath: "/app/Resources", appPath: "/repo/packages/desktop", isPackaged: false }),
    "/repo/packages/desktop/resources/orvlet-chrome-extension",
  );
  assert.equal(
    userChromeExtensionDirectory({ resourcesPath: "/app/Resources", appPath: "/repo/packages/desktop", isPackaged: true }),
    "/app/Resources/orvlet-chrome-extension",
  );
});
