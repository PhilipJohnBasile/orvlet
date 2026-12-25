// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// WS-1C (specs/visual-replies.md): unit tests for Host -> Main html preview bridge,
// ephemeral visual-reply preview mounts in ArtifactMountStore, and McpBridgeController
// visualReply.preview / visualReply.render handlers.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HostMessageTypes, HostResponseTypes } from "@orvlet/shared/channels";
import type { HostHtmlPreviewRequest } from "@orvlet/shared/visual-replies";
import { createHtmlPreviewMainBridge } from "../src/host/htmlPreviewMainBridge.js";
import { ArtifactMountStore } from "../src/main/artifacts/artifactMountStore.js";
import { McpBridgeController } from "../src/main/mcpBridge/mcpBridgeController.js";
import { McpBridgeRelay } from "../src/main/mcpBridge/mcpBridgeRelay.js";

const SAMPLE_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

test("createHtmlPreviewMainBridge roundtrips requests, propagates errors, and rejects pending work on dispose", async () => {
  const sent: HostHtmlPreviewRequest[] = [];
  const bridge = createHtmlPreviewMainBridge({
    postToMain: (message) => sent.push(message as HostHtmlPreviewRequest),
    timeoutMs: 5_000,
  });

  const okPromise = bridge.preview({
    html: "<!doctype html><html><body>Hello</body></html>",
    width: 728,
    appearance: "dark",
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.type, HostResponseTypes.HtmlPreviewRequest);
  bridge.handleResult({
    type: HostMessageTypes.HtmlPreviewResult,
    requestId: sent[0]!.requestId,
    ok: true,
    preview: {
      width: 728,
      appearance: "dark",
      contentHeight: 240,
      capturedHeight: 240,
      screenshotPngBase64: SAMPLE_PNG_B64,
      consoleMessages: [],
    },
  });
  const okResult = await okPromise;
  assert.equal(okResult.contentHeight, 240);
  assert.equal(okResult.screenshotPngBase64, SAMPLE_PNG_B64);

  const errPromise = bridge.preview({
    html: "<!doctype html><html><body>Fail</body></html>",
    width: 600,
    appearance: "light",
  });
  bridge.handleResult({
    type: HostMessageTypes.HtmlPreviewResult,
    requestId: sent[1]!.requestId,
    ok: false,
    error: "Sandbox timed out",
  });
  await assert.rejects(() => errPromise, /Sandbox timed out/);

  const disposedPromise = bridge.preview({
    html: "<!doctype html><html><body>Closing</body></html>",
    width: 728,
    appearance: "dark",
  });
  bridge.dispose();
  await assert.rejects(() => disposedPromise, /closing/iu);
});

test("ArtifactMountStore.mountVisualReplyPreview mounts ephemeral HTML in memory and releases cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orvlet-ws1c-mount-"));
  try {
    const store = new ArtifactMountStore(dir);
    const mounted = await store.mountVisualReplyPreview("<!doctype html><html><body>Preview</body></html>");
    const firstRead = await store.read(mounted.url);
    assert.ok(firstRead);
    assert.equal(firstRead.data.toString("utf8"), "<!doctype html><html><body>Preview</body></html>");
    assert.equal(firstRead.mode, "artifact");
    assert.deepEqual(firstRead.approvedCdnUrls, []);
    mounted.release();
    const afterRelease = await store.read(mounted.url);
    assert.equal(afterRelease, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("McpBridgeController handles visualReply.preview and visualReply.render with viewport-height guard", async () => {
  const dir = mkdtempSync(join(tmpdir(), "orvlet-ws1c-mcpctrl-"));
  try {
    const previewCalls: Array<{ width: number; appearance: string }> = [];
    const relay = new McpBridgeRelay({ windowOrder: () => [], send: () => false });
    const controller = new McpBridgeController({
      storePath: join(dir, "mcp-bridge.json"),
      paths: { dir, socketDir: dir, socketPath: join(dir, "bridge.sock"), bridgeFile: join(dir, "bridge.json") },
      relay,
      hostInfo: () => ({ name: "Orvlet", version: "test" }),
      logger: { info: () => {}, warn: () => {} },
      confirmStart: async () => false,
      resolveSnippet: async () => ({ snippet: "" }),
      onStateChanged: () => {},
      previewHtml: async (input) => {
        previewCalls.push({ width: input.width, appearance: input.appearance });
        return {
          width: input.width,
          appearance: input.appearance,
          contentHeight: 380,
          capturedHeight: 380,
          screenshotPngBase64: SAMPLE_PNG_B64,
          consoleMessages: [{ level: "log", text: "ok" }],
        };
      },
    });
    const client = { name: "test", version: "1.0" };
    const signal = new AbortController().signal;

    const preview = (await controller.handle(
      "visualReply.preview",
      { html: "<!doctype html><html><body>Chart</body></html>", width: 728, appearance: "dark" },
      client,
      signal,
    )) as { contentHeight: number; missingImages: string[] };
    assert.equal(preview.contentHeight, 380);
    assert.deepEqual(preview.missingImages, []);
    assert.deepEqual(previewCalls, [{ width: 728, appearance: "dark" }]);

    await assert.rejects(
      () =>
        controller.handle(
          "visualReply.preview",
          { html: "<style>div{height:100vh}</style>", width: 728, appearance: "dark" },
          client,
          signal,
        ),
      /viewport height/iu,
    );

    const rendered = (await controller.handle(
      "visualReply.render",
      { title: "Inline Chart", html: "<!doctype html><html><body>Chart</body></html>", height: 380, placement: "inline" },
      client,
      signal,
    )) as { status: string; placement: string; height: number };
    assert.equal(rendered.status, "published");
    assert.equal(rendered.placement, "inline");
    assert.equal(rendered.height, 380);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
