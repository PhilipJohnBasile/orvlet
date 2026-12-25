// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Comprehensive tests for inline HTML visual replies, generated/edited/read/MCP images,
// GenerateMedia (image/audio/music/video), Markdown media embeds, Markdown table HTML/CSV copy,
// and verbatim message copy.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/chatGeneratedOutputsParity.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { ConversationRow, ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import { createFileService } from "../../services/src/file/fileService.js";
import type { IPlatformService } from "../src/types/platform.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import {
  blankInertHtmlMarkup,
  buildWebSandboxVisualReplyHtml,
  defaultVisualReplyTheme,
  extractHtmlInlineImages,
  injectVisualReplyThemeHead,
  isVisualReplyPreviewToolName,
  isVisualReplyPublishToolName,
  parseVisualReplyPage,
  prepareVisualReplyDocumentHtml,
  truncateVisualReplyLabel,
  visualReplyFileName,
} from "../src/lib/visualReplies.js";
import { isPinnedOutsideWorkHistory } from "../src/v4/conversationTurnFlowItems.js";
import { filterRowsForHideToolCalls } from "../src/v4/transcriptViews.js";
import { resolveToolCallRenderer } from "../src/ToolCallBlocks/resolveRenderer.js";
import { GenerateImageToolCallBlock } from "../src/ToolCallBlocks/renderers/generate-image.js";
import { describeImageControl, describeImageEdit, readGenerateImageInput } from "../src/ToolCallBlocks/renderers/generateImageView.js";
import { GenerateMediaToolCallBlock } from "../src/ToolCallBlocks/renderers/generate-media.js";
import { readGenerateMediaView } from "../src/ToolCallBlocks/renderers/generateMediaView.js";
import { ReadToolCallBlock } from "../src/ToolCallBlocks/renderers/read.js";
import { McpToolCallBlock } from "../src/ToolCallBlocks/renderers/mcp.js";
import { readMcpResultImages } from "../src/ToolCallBlocks/renderers/mcpResultModel.js";
import { authoredMarkdownImageStyle, MarkdownImage } from "../src/components/ai-elements/markdown-image.js";
import { buildHtmlTableText, MarkdownTable } from "../src/components/ai-elements/markdown-table.js";
import { McpBridgeVerbatimMessages } from "../src/mcp-bridge/McpBridgeVerbatimMessages.js";
import { appendVerbatimMessage, resetVerbatimMessages } from "../src/mcp-bridge/verbatimMessagesStore.js";
import type { TaskChatToolCallTreeNode } from "../src/lib/toolCallTree.js";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const TINY_WAV = Buffer.from("524946462400000057415645666d74201000000001000100401f0000401f0000010008006461746100000000", "hex");
const TINY_MP4 = Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex");

async function settle(): Promise<void> {
  for (let i = 0; i < 15; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 4));
    });
  }
}

test("visual replies: inert markup blanking, namespaced MCP/ACP tool matching, envelope unwrapping, and image extraction", () => {
  // <head> inside a <script> or comment must NOT hijack theme injection
  const trickyHtml = `<!doctype html><!-- <head>fake</head> --><script>const s = "<head>";</script><html><head><title>Real</title></head><body>Hi</body></html>`;
  const blanked = blankInertHtmlMarkup(trickyHtml);
  assert.equal(blanked.length, trickyHtml.length);
  const injected = injectVisualReplyThemeHead(trickyHtml, defaultVisualReplyTheme("dark"));
  assert.ok(injected.indexOf('id="orvlet-visual-reply-theme"') > injected.indexOf("<html><head>"));
  assert.ok(injected.includes("outline-offset:-2px!important"));
  assert.ok(injected.includes("cursor:zoom-in"));

  // Namespaced MCP / ACP tool names
  for (const name of [
    "publish_html_page",
    "html_render",
    "mcp__orvlet__html_render",
    "mcp__t3-code__html_render",
    "mcp_t3-code_html_render",
    "orvlet.html_render",
    "mcp__orvlet__publish_html_page",
  ]) {
    assert.equal(isVisualReplyPublishToolName(name), true, `expected ${name} to match publish`);
  }
  assert.equal(isVisualReplyPublishToolName("my_html_render_helper"), false);
  assert.equal(isVisualReplyPreviewToolName("mcp__orvlet__html_preview"), true);
  assert.equal(isVisualReplyPreviewToolName("mcp_t3-code_html_preview"), true);

  // Envelope unwrapping (MCP structuredContent, content text array, terminal Command output fallback)
  const payload = {
    status: "published",
    title: "Wrapped Chart",
    html: "<!doctype html><html><body>ok</body></html>",
    height: 300,
    placement: "inline",
  };
  assert.equal(parseVisualReplyPage({ structuredContent: payload })?.title, "Wrapped Chart");
  assert.equal(
    parseVisualReplyPage({ content: [{ type: "text", text: JSON.stringify(payload) }] })?.title,
    "Wrapped Chart",
  );
  assert.equal(
    parseVisualReplyPage(`acp-mcp-call html_render\nCommand output:\n${JSON.stringify(payload)}`)?.title,
    "Wrapped Chart",
  );

  // Emoji-safe label truncation and filename sanitization
  const emojis = "🎉".repeat(70);
  const truncated = truncateVisualReplyLabel(emojis, 10);
  assert.equal(Array.from(truncated).length, 10);
  assert.equal(truncated.endsWith("…"), true);
  assert.equal(visualReplyFileName("Q4 / Revenue: Chart? 🚀"), "Q4-Revenue-Chart-🚀.html");

  // Image extraction skips inert markup and unsafe schemes
  const imgDataUrl = `data:image/png;base64,${TINY_PNG.toString("base64")}`;
  const htmlWithImages = `<!doctype html><html><body>
    <!-- <img src="${imgDataUrl}" alt="commented"> -->
    <script>const x = '<img src="${imgDataUrl}" alt="script">';</script>
    <img src="javascript:alert(1)" alt="bad">
    <img src="${imgDataUrl}" alt="Live &quot;Chart&quot; 📈">
  </body></html>`;
  const extracted = extractHtmlInlineImages(htmlWithImages);
  assert.deepEqual(extracted, [{ src: imgDataUrl, name: 'Live "Chart" 📈' }]);

  // Contained scroll & web sandbox CSP injection
  const prepared = prepareVisualReplyDocumentHtml("<!doctype html><html><body>ok</body></html>", defaultVisualReplyTheme("dark"), {
    containScroll: true,
  });
  assert.ok(prepared.includes("Element.prototype.scrollIntoView"));
  assert.ok(prepared.includes("preventScroll:true"));
  assert.ok(prepared.includes("orvlet/notifications/open-image"));
  const webHtml = buildWebSandboxVisualReplyHtml("<!doctype html><html><body>ok</body></html>", defaultVisualReplyTheme("light"));
  assert.ok(webHtml.includes("default-src 'none'"));
});

test("timeline pinning & Hide tool calls keep successful GenerateImage and GenerateMedia visible while keeping failures in history", () => {
  const mkRow = (overrides: Partial<ToolCallRow> & { rowId: number; toolCallId: string; toolName: string }): ToolCallRow =>
    ({
      kind: "toolCall",
      turnId: "t1",
      createdAt: 1000,
      updatedAt: 1000,
      status: "success",
      inputText: "{}",
      ...overrides,
    }) as ToolCallRow;

  const okImage = mkRow({
    rowId: 1,
    toolCallId: "img-ok",
    toolName: "GenerateImage",
    output: { text: "Saved a 512×512 PNG to art/fox.png (model tiny-sd, seed 1). The user sees it in the transcript." },
  });
  const mcpImage = mkRow({
    rowId: 2,
    toolCallId: "img-mcp",
    toolName: "mcp__orvlet__generate_image",
    output: { text: "Saved a 512×512 PNG to art/owl.png (model tiny-sd, seed 2). The user sees it in the transcript." },
  });
  const refusedImage = mkRow({
    rowId: 3,
    toolCallId: "img-fail",
    toolName: "GenerateImage",
    output: { text: "GenerateImage failed: model cannot edit" },
  });
  const okMedia = mkRow({
    rowId: 4,
    toolCallId: "media-ok",
    toolName: "GenerateMedia",
    output: { text: "Job job-1 on local:speech (model apple) kept: .orvlet/media/job-1/voice.wav (audio/wav, 44 bytes). Each file has a .provenance.json next to it." },
  });
  const plainRead = mkRow({ rowId: 5, toolCallId: "read-1", toolName: "Read" });

  assert.equal(isPinnedOutsideWorkHistory(okImage), true);
  assert.equal(isPinnedOutsideWorkHistory(mcpImage), true);
  assert.equal(isPinnedOutsideWorkHistory(refusedImage), false);
  assert.equal(isPinnedOutsideWorkHistory(okMedia), true);
  assert.equal(isPinnedOutsideWorkHistory(plainRead), false);

  const visibleWhenHidden = filterRowsForHideToolCalls(
    [okImage, mcpImage, refusedImage, okMedia, plainRead] as ConversationRow[],
    true,
  );
  assert.deepEqual(
    visibleWhenHidden.map((row) => row.rowId),
    [1, 2, 4],
  );
});

test("GenerateImageToolCallBlock renders transparent checkerboard, Before/After gallery, ControlNet/source_artifact metadata, and Save/Reveal actions", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-gen-image-ui-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  await mkdir(join(base, "art"), { recursive: true });
  await writeFile(join(base, "art", "before.png"), TINY_PNG);
  await writeFile(join(base, "art", "after.png"), TINY_PNG);

  const realFileService = createFileService();
  t.after(() => realFileService.disposeAll());
  const saved: string[] = [];
  const revealed: string[] = [];
  const platform = {
    saveFile: async (payload: { suggestedName?: string }) => {
      saved.push(payload.suggestedName ?? "");
      return { success: true, path: `/tmp/${payload.suggestedName ?? "after.png"}` };
    },
    localFileAction: async (action: string, path: string) => {
      if (action === "reveal") revealed.push(path);
      return { ok: true };
    },
  } as unknown as IPlatformService;

  const parsedInput = readGenerateImageInput({
    input: {
      prompt: "clean sticker",
      path: "art/after.png",
      source_artifact: "orvlet-artifact://s1/v1/pic.png",
      background: "transparent",
      control_path: "art/pose.png",
      control_type: "pose",
      control_scale: 0.8,
    },
    raw: {},
  } as never);
  assert.equal(describeImageEdit(parsedInput), "Source conversation image · whole image");
  assert.equal(describeImageControl(parsedInput), "Control art/pose.png · type pose · scale 0.8");

  const node = {
    toolCall: {
      toolId: "gi-1",
      toolName: "mcp__orvlet__generate_image",
      kind: "other",
      title: "GenerateImage",
      input: {
        prompt: "transparent sticker",
        path: "art/after.png",
        source_path: "art/before.png",
        background: "transparent",
      },
      output: `Saved a 256×256 PNG to art/after.png (${join(base, "art", "after.png")}) (model tiny-sd, seed 9, 4 steps, 0.5 s, transparent background). The user sees it in the transcript.`,
      status: "completed",
      raw: {},
    },
    childToolCalls: [],
  } as unknown as TaskChatToolCallTreeNode;

  assert.equal(
    resolveToolCallRenderer({ toolCallNode: node } as never),
    GenerateImageToolCallBlock,
  );

  const host = testDom.window.document.getElementById("root")!;
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        <PlatformProvider platform={platform}>
          <ServiceProvider services={{ fileService: realFileService } as unknown as IServiceAccessor}>
            <OrvletIntlProvider>
              <GenerateImageToolCallBlock
                toolCallNode={node}
                isRunning={false}
                statusLabel="Completed"
                workspacePath={base}
              />
            </OrvletIntlProvider>
          </ServiceProvider>
        </PlatformProvider>,
      );
    });
    await settle();

    assert.ok(host.querySelector('[data-testid="generate-image-before-after"]'));
    assert.ok(host.querySelector('[data-transparent-backdrop="true"]'));
    assert.ok(host.querySelector('[data-testid="generate-image-source-preview"]'));
    assert.ok(host.querySelector('[data-testid="generate-image-preview"]'));

    // Click After image -> opens unified 2-item gallery dialog
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="Open the edited image"]')!.click();
    });
    assert.ok(testDom.window.document.querySelector('[data-testid="generate-image-lightbox"]'));
    assert.ok(testDom.window.document.querySelector('button[aria-label="Previous image"]'), "Before/After gallery has navigation");

    // Reveal button calls platform.localFileAction("reveal", path)
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="generate-image-reveal"]')!.click();
      await Promise.resolve();
    });
    assert.deepEqual(revealed, [join(base, "art", "after.png")]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("GenerateMediaToolCallBlock renders image, audio, and video artifacts inline and parses both JSON and text summaries", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-gen-media-ui-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  await mkdir(join(base, ".orvlet", "media", "job-1"), { recursive: true });
  await writeFile(join(base, ".orvlet", "media", "job-1", "voice.wav"), TINY_WAV);
  await writeFile(join(base, ".orvlet", "media", "job-1", "clip.mp4"), TINY_MP4);
  await writeFile(join(base, ".orvlet", "media", "job-1", "still.png"), TINY_PNG);

  const parsedSummary = readGenerateMediaView(
    {
      status: "completed",
      output:
        "Job job-1 on local:speech (model apple-tts) kept: .orvlet/media/job-1/voice.wav (audio/wav, 44 bytes), .orvlet/media/job-1/clip.mp4 (video/mp4, 24 bytes), .orvlet/media/job-1/still.png (image/png, 67 bytes). Each file has a .provenance.json next to it.",
      raw: {},
    } as never,
    base,
  );
  assert.equal(parsedSummary?.status, "success");
  assert.equal(parsedSummary?.artifacts.length, 3);
  assert.deepEqual(
    parsedSummary?.artifacts.map((a) => a.kind),
    ["audio", "video", "image"],
  );

  const realFileService = createFileService();
  t.after(() => realFileService.disposeAll());
  const node = {
    toolCall: {
      toolId: "gm-1",
      toolName: "GenerateMedia",
      kind: "other",
      title: "GenerateMedia",
      input: { prompt: "Narrate release notes", modality: "audio" },
      output: JSON.stringify({
        status: "success",
        jobId: "job-1",
        routeId: "local:orvlet-engine-speech",
        model: "apple-speech",
        artifacts: [
          { path: ".orvlet/media/job-1/voice.wav", mime: "audio/wav", bytes: 44 },
          { path: ".orvlet/media/job-1/clip.mp4", mime: "video/mp4", bytes: 24 },
          { path: ".orvlet/media/job-1/still.png", mime: "image/png", bytes: 67 },
        ],
      }),
      status: "completed",
      raw: {},
    },
    childToolCalls: [],
  } as unknown as TaskChatToolCallTreeNode;

  assert.equal(resolveToolCallRenderer({ toolCallNode: node } as never), GenerateMediaToolCallBlock);

  const host = testDom.window.document.getElementById("root")!;
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        <PlatformProvider platform={{} as IPlatformService}>
          <ServiceProvider services={{ fileService: realFileService } as unknown as IServiceAccessor}>
            <OrvletIntlProvider>
              <GenerateMediaToolCallBlock
                toolCallNode={node}
                isRunning={false}
                statusLabel="Completed"
                workspacePath={base}
              />
            </OrvletIntlProvider>
          </ServiceProvider>
        </PlatformProvider>,
      );
    });
    await settle();

    assert.ok(host.querySelector('audio[data-testid="generate-media-audio"]')?.getAttribute("src")?.startsWith("data:audio/wav;base64,"));
    assert.ok(host.querySelector('video[data-testid="generate-media-video"]')?.getAttribute("src")?.startsWith("data:video/mp4;base64,"));
    assert.ok(host.querySelector('img[data-testid="generate-media-image"]')?.getAttribute("src")?.startsWith("data:image/png;base64,"));
  } finally {
    await act(async () => root.unmount());
  }
});

test("ReadToolCallBlock renders workspace-confined inline image preview for image reads and keeps code reads unchanged", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-read-img-ui-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const workspace = join(base, "ws");
  const outside = join(base, "secret");
  await mkdir(workspace, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(workspace, "shot.png"), TINY_PNG);
  await writeFile(join(outside, "private.png"), TINY_PNG);

  const realFileService = createFileService();
  t.after(() => realFileService.disposeAll());

  const makeReadNode = (id: string, filePath: string): TaskChatToolCallTreeNode =>
    ({
      toolCall: {
        toolId: id,
        toolName: "Read",
        kind: "read",
        title: "Read",
        input: { file_path: filePath },
        status: "completed",
        raw: {},
      },
      childToolCalls: [],
    }) as unknown as TaskChatToolCallTreeNode;

  const host = testDom.window.document.getElementById("root")!;
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        <PlatformProvider platform={{} as IPlatformService}>
          <ServiceProvider services={{ fileService: realFileService } as unknown as IServiceAccessor}>
            <OrvletIntlProvider>
              <div data-case="inside">
                <ReadToolCallBlock
                  toolCallNode={makeReadNode("r1", "shot.png")}
                  isRunning={false}
                  statusLabel="Completed"
                  workspacePath={workspace}
                />
              </div>
              <div data-case="outside">
                <ReadToolCallBlock
                  toolCallNode={makeReadNode("r2", join(outside, "private.png"))}
                  isRunning={false}
                  statusLabel="Completed"
                  workspacePath={workspace}
                />
              </div>
              <div data-case="code">
                <ReadToolCallBlock
                  toolCallNode={makeReadNode("r3", "index.ts")}
                  isRunning={false}
                  statusLabel="Completed"
                  workspacePath={workspace}
                />
              </div>
            </OrvletIntlProvider>
          </ServiceProvider>
        </PlatformProvider>,
      );
    });
    await settle();

    assert.ok(
      host.querySelector('[data-case="inside"] img[data-testid="read-image-preview-img"]')?.getAttribute("src")?.startsWith("data:image/png;base64,"),
      "workspace image Read renders inline thumbnail",
    );
    assert.ok(
      host.querySelector('[data-case="outside"] [data-testid="read-image-preview-error"]'),
      "outside-workspace Read image fails closed",
    );
    assert.equal(host.querySelector('[data-case="code"] [data-testid="read-image-preview"]'), null);
  } finally {
    await act(async () => root.unmount());
  }
});

test("McpToolCallBlock renders safe raster image blocks and refuses SVG/HTML", async () => {
  const pngB64 = TINY_PNG.toString("base64");
  const blocks = [
    { type: "image", mimeType: "image/png", data: pngB64, alt: "Screenshot" },
    { type: "image", mimeType: "image/svg+xml", data: Buffer.from("<svg/>").toString("base64") },
    { type: "image", mimeType: "text/html", data: Buffer.from("<script/>").toString("base64") },
  ];
  const parsed = readMcpResultImages(undefined, { content: blocks });
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]!.mediaType, "image/png");
  assert.equal(parsed[0]!.alt, "Screenshot");

  const node = {
    toolCall: {
      toolId: "mcp-img-1",
      toolName: "mcp__browser__screenshot",
      kind: "other",
      title: "Screenshot",
      status: "completed",
      output: "Captured viewport",
      raw: {
        display: { kind: "mcp_tool", serverName: "browser", toolName: "screenshot" },
        content: blocks,
      },
    },
    childToolCalls: [],
  } as unknown as TaskChatToolCallTreeNode;

  const host = testDom.window.document.getElementById("root")!;
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        <PlatformProvider platform={{} as IPlatformService}>
          <OrvletIntlProvider>
            <McpToolCallBlock
              toolCallNode={node}
              isRunning={false}
              statusLabel="Completed"
              theme="dark"
            />
          </OrvletIntlProvider>
        </PlatformProvider>,
      );
    });
    assert.ok(host.querySelector('[data-testid="mcp-result-images"]'));
    assert.equal(host.querySelectorAll('[data-testid="mcp-result-image"]').length, 1);
  } finally {
    await act(async () => root.unmount());
  }
});

test("MarkdownImage supports workspace-confined local audio/video embeds, aspect-preserving authored dimensions, and MarkdownTable Copy HTML/CSV + Verbatim copy", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-md-media-ui-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const workspace = join(base, "ws");
  const outside = join(base, "outside");
  await mkdir(join(workspace, "media"), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(workspace, "media", "voice.wav"), TINY_WAV);
  await writeFile(join(workspace, "media", "demo.mp4"), TINY_MP4);
  await writeFile(join(outside, "secret.mp4"), TINY_MP4);
  await symlink(join(outside, "secret.mp4"), join(workspace, "media", "escape.mp4"));

  assert.deepEqual(authoredMarkdownImageStyle(800, 400), { width: "min(100%, 800px)", aspectRatio: "800 / 400" });
  assert.equal(
    buildHtmlTableText([
      ["Metric", "Value <raw>"],
      ["A & B", '"42"'],
    ]),
    "<table><thead><tr><th>Metric</th><th>Value &lt;raw&gt;</th></tr></thead><tbody><tr><td>A &amp; B</td><td>&quot;42&quot;</td></tr></tbody></table>",
  );

  const realFileService = createFileService();
  t.after(() => realFileService.disposeAll());
  const copiedTexts: string[] = [];
  const platform = {
    writeClipboardText: async (text: string) => {
      copiedTexts.push(text);
    },
  } as unknown as IPlatformService;

  resetVerbatimMessages();
  appendVerbatimMessage({
    workspace: workspace,
    taskId: "task-v1",
    sender: "coordinator",
    message: "**Draft ready**",
    sentAt: Date.now(),
  });

  const host = testDom.window.document.getElementById("root")!;
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        <TooltipProvider>
          <PlatformProvider platform={platform}>
            <ServiceProvider services={{ fileService: realFileService } as unknown as IServiceAccessor}>
              <OrvletIntlProvider>
                <div data-case="audio">
                  <MarkdownImage alt="Voice clip" src="media/voice.wav" workspacePath={workspace} />
                </div>
                <div data-case="video">
                  <MarkdownImage alt="Demo clip" src="media/demo.mp4" workspacePath={workspace} />
                </div>
                <div data-case="escape-video">
                  <MarkdownImage alt="Escape clip" src="media/escape.mp4" workspacePath={workspace} />
                </div>
                <MarkdownTable>
                  <thead>
                    <tr>
                      <th>Col</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>Val</td>
                    </tr>
                  </tbody>
                </MarkdownTable>
                <McpBridgeVerbatimMessages
                  context={{
                    workspacePath: workspace,
                    sessionId: "task-v1",
                    theme: "dark",
                  } as never}
                />
              </OrvletIntlProvider>
            </ServiceProvider>
          </PlatformProvider>
        </TooltipProvider>,
      );
    });
    await settle();

    assert.ok(host.querySelector('[data-case="audio"] audio[data-markdown-audio]')?.getAttribute("src")?.startsWith("data:audio/wav;base64,"));
    assert.ok(host.querySelector('[data-case="video"] video[data-markdown-video]')?.getAttribute("src")?.startsWith("data:video/mp4;base64,"));
    assert.ok(host.querySelector('[data-case="escape-video"] [data-markdown-local-media="error"]'));
    assert.ok(host.querySelector('button[aria-label="Copy as HTML"]'));
    assert.ok(host.querySelector('button[aria-label="Copy as CSV"]'));

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="verbatim-message-copy"]')!.click();
      await Promise.resolve();
    });
    assert.deepEqual(copiedTexts, ["**Draft ready**"]);
  } finally {
    resetVerbatimMessages();
    await act(async () => root.unmount());
  }
});
