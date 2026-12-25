// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/mcp-serve-device.test.ts
// WS-2F (specs/device-tools.md): end-to-end `orvlet mcp serve` verification for `device_list`,
// `device_open`, `device_screenshot` (inline + filePath fallback), `device_close`, and strict
// rejection of remote SSH hosts and shell-unsafe device IDs.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server as NetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, before, test } from "node:test";
import { Client, ReadBuffer, serializeMessage, type Transport } from "@modelcontextprotocol/client";
import type { JSONRPCMessage } from "@modelcontextprotocol/client";
import { runMcpServeCommand } from "../src/mcp-serve/command.js";

const IOS_UDID = "11111111-2222-3333-4444-555555555555";
const TINY_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

class StreamClientTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private readonly buffer = new ReadBuffer();
  constructor(
    private readonly input: PassThrough,
    private readonly output: PassThrough,
  ) {}
  async start(): Promise<void> {
    this.input.on("data", (chunk: Buffer) => {
      this.buffer.append(chunk);
      for (;;) {
        const message = this.buffer.readMessage();
        if (!message) break;
        this.onmessage?.(message);
      }
    });
  }
  async send(message: JSONRPCMessage): Promise<void> {
    this.output.write(serializeMessage(message));
  }
  async close(): Promise<void> {
    this.output.end();
    this.onclose?.();
  }
}

let dir: string;
let token: string;
let socketPath: string;
let bridgeFile: string;
let screenshotFile: string;
let bridge: NetServer;
const seenRequests: Array<{ method: string; params: unknown }> = [];
let screenshotMode: "inline" | "file" = "inline";

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "orvlet-mcp-device-"));
  token = randomBytes(24).toString("base64url");
  socketPath = join(dir, "bridge.sock");
  bridgeFile = join(dir, "bridge.json");
  screenshotFile = join(dir, "shot.png");
  await writeFile(screenshotFile, TINY_PNG, { mode: 0o600 });
  await writeFile(
    bridgeFile,
    JSON.stringify({ version: 1, socketPath, token, pid: process.pid }),
    { mode: 0o600 },
  );

  bridge = createServer((socket: Socket) => {
    let buffer = "";
    let authed = false;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline === -1) break;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as { type: string; id?: string; method?: string; params?: unknown };
        if (msg.type === "hello") {
          authed = true;
          socket.write(`${JSON.stringify({ type: "welcome", version: 1, host: { name: "Orvlet", version: "test" } })}\n`);
          continue;
        }
        if (!authed || msg.type !== "request" || !msg.id || !msg.method) continue;
        seenRequests.push({ method: msg.method, params: msg.params });
        let result: unknown;
        switch (msg.method) {
          case "device.list":
            result = {
              hostId: "local",
              supported: true,
              capabilities: { ios: true, android: false, agentDeviceAvailable: true },
              devices: [{ hostId: "local", deviceId: IOS_UDID, platform: "ios", name: "iPhone 16", state: "shutdown", openInPanel: false }],
              openDevices: [],
              notes: [],
            };
            break;
          case "device.open":
            result = {
              hostId: "local",
              deviceId: IOS_UDID,
              platform: "ios",
              name: "iPhone 16",
              state: "booted",
              openedInPanel: true,
              agentDeviceCommand: `agent-device --platform ios --udid ${IOS_UDID}`,
              agentDeviceAvailable: true,
            };
            break;
          case "device.screenshot":
            result =
              screenshotMode === "inline"
                ? {
                    hostId: "local",
                    deviceId: IOS_UDID,
                    platform: "ios",
                    mimeType: "image/png",
                    dataBase64: TINY_PNG.toString("base64"),
                    byteLength: TINY_PNG.byteLength,
                    capturedAt: 1_700_000_000_000,
                  }
                : {
                    hostId: "local",
                    deviceId: IOS_UDID,
                    platform: "ios",
                    mimeType: "image/png",
                    filePath: screenshotFile,
                    byteLength: TINY_PNG.byteLength,
                    capturedAt: 1_700_000_000_000,
                  };
            break;
          case "device.close":
            result = {
              hostId: "local",
              deviceId: IOS_UDID,
              platform: "ios",
              closedInPanel: true,
              shutdownRequested: Boolean((msg.params as { shutdown?: boolean })?.shutdown),
              shutdownCompleted: Boolean((msg.params as { shutdown?: boolean })?.shutdown),
            };
            break;
          default:
            socket.write(`${JSON.stringify({ type: "response", id: msg.id, ok: false, error: { code: "invalid_request", message: "unknown" } })}\n`);
            continue;
        }
        socket.write(`${JSON.stringify({ type: "response", id: msg.id, ok: true, result })}\n`);
      }
    });
  });
  await new Promise<void>((resolve) => bridge.listen(socketPath, resolve));
});

after(async () => {
  await new Promise<void>((resolve) => bridge.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
});

test("orvlet mcp serve exposes device tools, returns MCP image blocks, and refuses remote/unsafe inputs", async () => {
  const toServer = new PassThrough();
  const fromServer = new PassThrough();
  const stderr = new PassThrough();
  const exit = runMcpServeCommand({
    argv: ["serve", "--bridge-file", bridgeFile, "--tools", "device_list,device_open,device_screenshot,device_close"],
    stdin: toServer,
    stdout: fromServer,
    stderr,
    env: {},
    version: "test",
  });
  const client = new Client({ name: "DeviceTest", version: "1.0.0" }, { versionNegotiation: { mode: "legacy" } });
  await client.connect(new StreamClientTransport(fromServer, toServer));

  try {
    const listed = await client.listTools();
    assert.deepEqual(
      listed.tools.map((tool) => tool.name),
      ["device_list", "device_open", "device_screenshot", "device_close"],
    );

    const listRes = await client.callTool({ name: "device_list", arguments: {} });
    assert.equal(listRes.isError, undefined);
    assert.equal((listRes.structuredContent as { hostId: string }).hostId, "local");

    const openRes = await client.callTool({
      name: "device_open",
      arguments: { platform: "ios", deviceId: IOS_UDID, taskId: "task-9" },
    });
    assert.equal(openRes.isError, undefined);
    const openReq = seenRequests.find((r) => r.method === "device.open");
    assert.ok(openReq);
    assert.equal((openReq.params as { viaAgent?: boolean }).viaAgent, true);
    assert.ok(((openRes.structuredContent as { agentDeviceCommand: string }).agentDeviceCommand).includes(IOS_UDID));

    // Inline base64 screenshot -> MCP image content block
    screenshotMode = "inline";
    const shotInline = await client.callTool({
      name: "device_screenshot",
      arguments: { platform: "ios", deviceId: IOS_UDID },
    });
    assert.equal(shotInline.isError, undefined);
    const inlineContent = shotInline.content as Array<{ type: string; mimeType?: string; data?: string }>;
    assert.ok(inlineContent.some((b) => b.type === "image" && b.mimeType === "image/png" && b.data === TINY_PNG.toString("base64")));

    // File-backed screenshot -> MCP image content block read from private filePath
    screenshotMode = "file";
    const shotFile = await client.callTool({
      name: "device_screenshot",
      arguments: { platform: "ios", deviceId: IOS_UDID },
    });
    assert.equal(shotFile.isError, undefined);
    const fileContent = shotFile.content as Array<{ type: string; mimeType?: string; data?: string }>;
    assert.ok(fileContent.some((b) => b.type === "image" && b.mimeType === "image/png" && b.data === TINY_PNG.toString("base64")));

    // Close with shutdown passes viaAgent: true
    const closeRes = await client.callTool({
      name: "device_close",
      arguments: { platform: "ios", deviceId: IOS_UDID, shutdown: true },
    });
    assert.equal(closeRes.isError, undefined);
    const closeReq = seenRequests.find((r) => r.method === "device.close");
    assert.ok(closeReq);
    assert.equal((closeReq.params as { viaAgent?: boolean; shutdown?: boolean }).viaAgent, true);
    assert.equal((closeReq.params as { shutdown?: boolean }).shutdown, true);

    // Remote SSH hostId is refused at schema validation before touching bridge
    const countBeforeRefusal = seenRequests.length;
    const sshRejected = await client
      .callTool({ name: "device_open", arguments: { hostId: "ssh:remote-mac", platform: "ios" } })
      .then(
        (result) => Boolean(result.isError),
        () => true,
      );
    assert.equal(sshRejected, true);
    assert.equal(seenRequests.length, countBeforeRefusal);

    // Shell metacharacters in deviceId are refused before touching bridge
    const injectionRejected = await client
      .callTool({ name: "device_open", arguments: { platform: "ios", deviceId: `${IOS_UDID}; id` } })
      .then(
        (result) => Boolean(result.isError),
        () => true,
      );
    assert.equal(injectionRejected, true);
    assert.equal(seenRequests.length, countBeforeRefusal);
  } finally {
    await client.close();
    toServer.end();
    assert.equal(await exit, 0);
  }
});
