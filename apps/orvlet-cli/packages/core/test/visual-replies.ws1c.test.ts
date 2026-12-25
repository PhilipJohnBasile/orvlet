// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// WS-1C (specs/visual-replies.md): end-to-end core handler tests for `html_preview` and
// `publish_html_page` / `html_render` alias — XOR validation, full-access-only `path` gating,
// file/symlink/hard-link/magic-byte security checks, `vh`/root-100% rejection, missingImages,
// multimodal PNG preview output, and height/placement handling.
import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { HtmlPreviewPort } from "@orvlet/contracts";
import {
  HTML_PAGE_MAX_CHARS,
  HTML_RENDER_TOOL_NAME,
  PUBLISH_HTML_PAGE_TOOL_NAME,
} from "@orvlet/shared/visual-replies";
import { ToolRegistryImpl } from "../src/tool/registry.js";
import { previewHtmlPageToolEntry } from "../src/tool/handlers/preview-html-page.js";
import { publishHtmlPageToolEntry } from "../src/tool/handlers/publish-html-page.js";
import { isFullAccessForHtmlPath, PATH_FULL_ACCESS_REFUSAL } from "../src/tool/handlers/visual-reply-source.js";

const VALID_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const SAMPLE_PREVIEW_PNG_B64 = VALID_PNG.toString("base64");

function makeContext(
  root: string,
  options?: {
    mode?: string;
    plan?: boolean;
    readOnlyProfile?: string;
    unrestricted?: boolean;
    htmlPreviewPort?: HtmlPreviewPort;
  },
) {
  return {
    workspaceRoot: root,
    workingDirectory: root,
    ...(options?.mode !== undefined || options?.plan !== undefined || options?.readOnlyProfile !== undefined
      ? {
          sessionModePort: {
            getMode: () => options.mode,
            isPlanEnabled: () => options.plan === true,
            getReadOnlyProfileName: () => options.readOnlyProfile,
          },
        }
      : {}),
    ...(options?.unrestricted !== undefined
      ? { externalDirectoryAccess: { unrestricted: options.unrestricted, directories: [] } }
      : {}),
    ...(options?.htmlPreviewPort ? { htmlPreviewPort: options.htmlPreviewPort } : {}),
  } as never;
}

test("XOR validation rejects both html+path and neither on html_preview and publish_html_page", async () => {
  const root = mkdtempSync(join(tmpdir(), "orvlet-ws1c-xor-"));
  try {
    const ctx = makeContext(root, { mode: "yolo" });
    await assert.rejects(
      () => previewHtmlPageToolEntry.handler({ html: "<!doctype html><html></html>", path: join(root, "a.html") } as never, ctx),
      /exactly one of html or path/iu,
    );
    await assert.rejects(
      () => previewHtmlPageToolEntry.handler({} as never, ctx),
      /exactly one of html or path/iu,
    );
    await assert.rejects(
      () =>
        publishHtmlPageToolEntry.handler(
          { title: "Chart", html: "<!doctype html><html></html>", path: join(root, "a.html") } as never,
          ctx,
        ),
      /exactly one of html or path/iu,
    );
    await assert.rejects(
      () => publishHtmlPageToolEntry.handler({ title: "Chart" } as never, ctx),
      /exactly one of html or path/iu,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("path input is refused fail-closed outside full-access mode (supervised, default, plan, read-only, missing mode)", async () => {
  const root = mkdtempSync(join(tmpdir(), "orvlet-ws1c-gate-"));
  try {
    const filePath = join(root, "chart.html");
    writeFileSync(filePath, "<!doctype html><html><body><h1>Safe</h1></body></html>");

    const refusedContexts = [
      makeContext(root),
      makeContext(root, { mode: "default" }),
      makeContext(root, { mode: "ask" }),
      makeContext(root, { mode: "build" }),
      makeContext(root, { mode: "yolo", plan: true }),
      makeContext(root, { mode: "yolo", readOnlyProfile: "reviewer" }),
      makeContext(root, { unrestricted: false }),
    ];

    for (const ctx of refusedContexts) {
      assert.equal(isFullAccessForHtmlPath(ctx), false);
      await assert.rejects(
        () => previewHtmlPageToolEntry.handler({ path: filePath } as never, ctx),
        (error: unknown) => error instanceof Error && error.message === PATH_FULL_ACCESS_REFUSAL,
      );
      await assert.rejects(
        () => publishHtmlPageToolEntry.handler({ title: "Chart", path: filePath } as never, ctx),
        (error: unknown) => error instanceof Error && error.message === PATH_FULL_ACCESS_REFUSAL,
      );
    }

    const yoloCtx = makeContext(root, { mode: "yolo" });
    assert.equal(isFullAccessForHtmlPath(yoloCtx), true);
    const published = (await publishHtmlPageToolEntry.handler(
      { title: "From File", path: filePath, height: 320 } as never,
      yoloCtx,
    )) as { status: string; title: string; height: number; placement: string; html: string };
    assert.equal(published.status, "published");
    assert.equal(published.title, "From File");
    assert.equal(published.height, 320);
    assert.equal(published.placement, "inline");
    assert.ok(published.html.includes("<h1>Safe</h1>"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("file path reader blocks relative paths, non-html extensions, symlinks, hard links, outside-workspace paths, non-HTML contents, and oversized files", async () => {
  const root = mkdtempSync(join(tmpdir(), "orvlet-ws1c-pathsec-"));
  const outsideRoot = mkdtempSync(join(tmpdir(), "orvlet-ws1c-outside-"));
  try {
    const yoloCtx = makeContext(root, { mode: "yolo" });
    const validHtml = join(root, "valid.html");
    const singleTargetHtml = join(root, "single-target.html");
    const txtFile = join(root, "secret.txt");
    const nonHtmlDoc = join(root, "fake.html");
    const symlinkHtml = join(root, "link.html");
    const hardlinkHtml = join(root, "hard.html");
    const hugeHtml = join(root, "huge.html");
    const outsideHtml = join(outsideRoot, "outside.html");

    writeFileSync(validHtml, "<!doctype html><html><body>ok</body></html>");
    writeFileSync(singleTargetHtml, "<!doctype html><html><body>single</body></html>");
    writeFileSync(txtFile, "<!doctype html><html><body>secret</body></html>");
    writeFileSync(nonHtmlDoc, "API_TOKEN=super-secret-value\n");
    symlinkSync(singleTargetHtml, symlinkHtml);
    linkSync(validHtml, hardlinkHtml);
    writeFileSync(hugeHtml, `<!doctype html><html><body>${"a".repeat(HTML_PAGE_MAX_CHARS + 64)}</body></html>`);
    writeFileSync(outsideHtml, "<!doctype html><html><body>outside workspace</body></html>");

    await assert.rejects(() => publishHtmlPageToolEntry.handler({ title: "Rel", path: "valid.html" } as never, yoloCtx));
    await assert.rejects(() => publishHtmlPageToolEntry.handler({ title: "Txt", path: txtFile } as never, yoloCtx));
    await assert.rejects(() => publishHtmlPageToolEntry.handler({ title: "Fake", path: nonHtmlDoc } as never, yoloCtx));
    await assert.rejects(() => publishHtmlPageToolEntry.handler({ title: "Sym", path: symlinkHtml } as never, yoloCtx));
    await assert.rejects(() => publishHtmlPageToolEntry.handler({ title: "Hard", path: hardlinkHtml } as never, yoloCtx));
    await assert.rejects(() => publishHtmlPageToolEntry.handler({ title: "Huge", path: hugeHtml } as never, yoloCtx));
    await assert.rejects(
      () => publishHtmlPageToolEntry.handler({ title: "Outside", path: outsideHtml } as never, yoloCtx),
      /outside the workspace root/iu,
    );
    await assert.rejects(
      () => previewHtmlPageToolEntry.handler({ path: outsideHtml } as never, yoloCtx),
      /outside the workspace root/iu,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outsideRoot, { recursive: true, force: true });
  }
});

test("vh and root height:100% are rejected by both html_preview and publish_html_page", async () => {
  const root = mkdtempSync(join(tmpdir(), "orvlet-ws1c-vh-"));
  try {
    const seenPreview: string[] = [];
    const port: HtmlPreviewPort = {
      async preview(input) {
        seenPreview.push(input.html);
        return {
          width: input.width,
          appearance: input.appearance,
          contentHeight: 300,
          capturedHeight: 300,
          screenshotPngBase64: SAMPLE_PREVIEW_PNG_B64,
          consoleMessages: [],
        };
      },
    };
    const ctx = makeContext(root, { mode: "yolo", htmlPreviewPort: port });

    await assert.rejects(
      () => previewHtmlPageToolEntry.handler({ html: "<style>div{height:100vh}</style><div>x</div>" } as never, ctx),
      /viewport height/iu,
    );
    await assert.rejects(
      () =>
        publishHtmlPageToolEntry.handler(
          { title: "Bad", html: "<style>html, body { height: 100%; }</style><div>x</div>" } as never,
          ctx,
        ),
      /100% height/iu,
    );
    assert.equal(seenPreview.length, 0, "rejected pages must never invoke offscreen preview");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("image inlining embeds safe local img/CSS images, keeps svg #fragments, blocks renamed/traversal/symlink files, and reports missingImages", async () => {
  const base = mkdtempSync(join(tmpdir(), "orvlet-ws1c-img-"));
  const root = join(base, "proj");
  try {
    mkdirSync(join(root, "assets"), { recursive: true });
    writeFileSync(join(root, "assets", "real.png"), VALID_PNG);
    writeFileSync(join(root, "assets", "bg.png"), VALID_PNG);
    writeFileSync(join(root, "assets", "renamed.png"), "NOT_A_PNG_SECRET");
    writeFileSync(join(base, "outside.png"), VALID_PNG);
    symlinkSync(join(base, "outside.png"), join(root, "assets", "escape.png"));

    const html = [
      "<!doctype html><html><head><style>",
      '.box { background-image: url("assets/bg.png"); filter: url(#shadow); }',
      "</style></head><body>",
      '<img src="assets/real.png">',
      '<img src="assets/renamed.png">',
      '<img src="../outside.png">',
      '<img src="assets/escape.png">',
      '<img src="assets/does-not-exist.png">',
      '<img src="https://example.com/remote.png">',
      "</body></html>",
    ].join("\n");

    const result = (await publishHtmlPageToolEntry.handler(
      { title: "Images", html, placement: "pane" } as never,
      makeContext(root),
    )) as {
      status: string;
      placement: string;
      embeddedImages: number;
      html: string;
      skippedImages: Array<{ src: string; reason: string }>;
      missingImages: string[];
    };

    assert.equal(result.status, "published");
    assert.equal(result.placement, "pane");
    assert.equal(result.embeddedImages, 2);
    assert.ok(result.html.includes("url(#shadow)"), "SVG fragment url(#id) must stay intact");
    assert.ok(!result.html.includes("NOT_A_PNG_SECRET"), "renamed non-PNG must not be embedded");
    assert.ok(
      result.skippedImages.some((entry) => entry.src === "assets/renamed.png" && entry.reason === "not valid image data"),
    );
    assert.ok(
      result.skippedImages.some(
        (entry) =>
          entry.src === "https://example.com/remote.png" &&
          entry.reason === "network images are not available to a page",
      ),
    );
    assert.deepEqual(
      result.missingImages.slice().sort(),
      [
        "../outside.png",
        "assets/does-not-exist.png",
        "assets/escape.png",
        "assets/renamed.png",
      ].sort(),
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("html_preview invokes htmlPreviewPort, returns multimodal PNG + diagnostics, and ToolRegistry resolves html_render alias", async () => {
  const root = mkdtempSync(join(tmpdir(), "orvlet-ws1c-preview-"));
  try {
    writeFileSync(join(root, "ok.png"), VALID_PNG);
    const calls: Array<{ width: number; appearance: string; html: string }> = [];
    const port: HtmlPreviewPort = {
      async preview(input) {
        calls.push(input);
        return {
          width: input.width,
          appearance: input.appearance,
          contentHeight: 528,
          capturedHeight: 528,
          screenshotPngBase64: SAMPLE_PREVIEW_PNG_B64,
          consoleMessages: [{ level: "warning", text: "axis label clipped" }],
        };
      },
    };
    const previewOutput = (await previewHtmlPageToolEntry.handler(
      {
        html: '<!doctype html><html><body><img src="ok.png"><img src="missing.png"></body></html>',
        width: 800,
        appearance: "light",
      } as never,
      makeContext(root, { htmlPreviewPort: port }),
    )) as {
      status: string;
      width: number;
      appearance: string;
      contentHeight: number;
      capturedHeight: number;
      screenshotPngBase64: string;
      consoleMessages: Array<{ level: string; text: string }>;
      missingImages: string[];
    };

    assert.equal(previewOutput.status, "previewed");
    assert.equal(previewOutput.width, 800);
    assert.equal(previewOutput.appearance, "light");
    assert.equal(previewOutput.contentHeight, 528);
    assert.equal(previewOutput.screenshotPngBase64, SAMPLE_PREVIEW_PNG_B64);
    assert.deepEqual(previewOutput.consoleMessages, [{ level: "warning", text: "axis label clipped" }]);
    assert.deepEqual(previewOutput.missingImages, ["missing.png"]);
    assert.equal(calls.length, 1);
    assert.ok(calls[0]!.html.includes("data:image/png;base64,"), "local images are embedded before offscreen preview");

    const modelBlocks = previewHtmlPageToolEntry.formatModelContent?.(previewOutput);
    assert.ok(Array.isArray(modelBlocks) && modelBlocks.length === 2);
    assert.equal(modelBlocks[0]?.type, "text");
    assert.ok((modelBlocks[0] as { text: string }).text.includes("contentHeight=528px"));
    assert.ok((modelBlocks[0] as { text: string }).text.includes("axis label clipped"));
    assert.ok((modelBlocks[0] as { text: string }).text.includes("missing.png"));
    assert.equal(modelBlocks[1]?.type, "image");
    assert.equal((modelBlocks[1] as { mediaType: string }).mediaType, "image/png");

    await assert.rejects(
      () => previewHtmlPageToolEntry.handler({ html: "<!doctype html><html><body>hi</body></html>" } as never, makeContext(root)),
      /desktop offscreen sandbox/iu,
    );

    const registry = new ToolRegistryImpl();
    registry.register(publishHtmlPageToolEntry);
    registry.register(previewHtmlPageToolEntry);
    assert.equal(registry.get(HTML_RENDER_TOOL_NAME)?.metadata.name, PUBLISH_HTML_PAGE_TOOL_NAME);
    assert.equal(registry.get("html_preview")?.metadata.name, "html_preview");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
