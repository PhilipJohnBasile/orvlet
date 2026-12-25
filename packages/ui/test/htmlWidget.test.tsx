// specs/inline-visualization.md "HTML widgets". Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/htmlWidget.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService } from "@orvlet/shared";
import type { ArtifactMountRequest } from "@orvlet/shared/artifacts";
import { canonicalArtifactManifestJson, parseArtifactUrl } from "@orvlet/shared/artifacts";
import { createHash } from "node:crypto";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { CodeBlock } from "../src/components/ai-elements/code-block.js";
import { HtmlWidgetBlock, HtmlWidgetScopeContext } from "../src/visualization/HtmlWidgetBlock.js";
import {
  HTML_WIDGET_MAX_BYTES,
  HtmlWidgetSlots,
  buildHtmlWidgetMount,
  isHtmlWidgetLanguage,
  parseHtmlWidget,
} from "../src/visualization/htmlWidget.js";

const WIDGET = '<!-- widget height=480 title="Sales" -->\n<div id=app></div><script>document.getElementById("app").textContent = "hi"; console.error("boom")</script>';

test("widget source: languages, header options and the size limit", () => {
  assert.equal(isHtmlWidgetLanguage("html-widget"), true);
  assert.equal(isHtmlWidgetLanguage(" Widget "), true);
  assert.equal(isHtmlWidgetLanguage("html"), false);
  const parsed = parseHtmlWidget(WIDGET);
  assert.ok(parsed.ok);
  assert.equal(parsed.widget.height, 480);
  assert.equal(parsed.widget.title, "Sales");
  assert.equal((parseHtmlWidget("<!-- widget height=5 -->x") as { widget: { height: number } }).widget.height, 120);
  assert.equal((parseHtmlWidget("<!-- widget height=99999 -->x") as { widget: { height: number } }).widget.height, 800);
  assert.equal((parseHtmlWidget("<p>plain</p>") as { widget: { height: number } }).widget.height, 360);
  const tooBig = parseHtmlWidget("x".repeat(HTML_WIDGET_MAX_BYTES + 1));
  assert.equal(tooBig.ok, false);
  assert.equal(parseHtmlWidget("   ").ok, false);
});

test("the mount is one file with the canonical version hash and a per-task widget origin", async () => {
  const parsed = parseHtmlWidget(WIDGET);
  assert.ok(parsed.ok);
  const a = await buildHtmlWidgetMount(parsed.widget, { workspaceKey: "/w", taskId: "sess_1" });
  const b = await buildHtmlWidgetMount(parsed.widget, { workspaceKey: "/w", taskId: "sess_2" });
  const remote = await buildHtmlWidgetMount(parsed.widget, { workspaceKey: "remote:ssh:h:/w", taskId: "sess_1" });
  assert.deepEqual(a.files.map((file) => file.path), ["index.html"]);
  assert.equal(new TextDecoder().decode(a.files[0]!.data), WIDGET);
  assert.match(a.scopeKey, /^w-[a-f0-9]{24}$/);
  assert.notEqual(a.scopeKey, b.scopeKey);
  assert.notEqual(a.scopeKey, remote.scopeKey);
  const sha = createHash("sha256").update(a.files[0]!.data).digest("hex");
  const manifest = canonicalArtifactManifestJson({
    entry: "index.html",
    files: [{ path: "index.html", sha256: sha, size: a.files[0]!.data.byteLength }],
  });
  assert.equal(a.versionHash, createHash("sha256").update(manifest).digest("hex"));
});

test("live-widget budget: a new widget waits when full; Run stops the oldest", () => {
  const slots = new HtmlWidgetSlots(2);
  assert.equal(slots.acquire("a"), true);
  assert.equal(slots.acquire("b"), true);
  assert.equal(slots.acquire("c"), false);
  assert.equal(slots.acquire("c", true), true);
  assert.equal(slots.isLive("a"), false);
  assert.equal(slots.isLive("c"), true);
  slots.release("b");
  assert.equal(slots.acquire("d"), true);
});

function platformWithMount(mounts: ArtifactMountRequest[]): IPlatformService {
  return {
    artifacts: {
      async mount(request: ArtifactMountRequest) {
        mounts.push(request);
        return { url: `orvlet-artifact://${request.scopeKey}/${request.versionHash}/index.html`, host: request.scopeKey };
      },
    },
  } as unknown as IPlatformService;
}

async function flush() {
  for (let index = 0; index < 5; index += 1) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  }
}

test("an html-widget block in an assistant answer mounts into the sandbox webview; elsewhere it is source", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const mounts: ArtifactMountRequest[] = [];
  const root = createRoot(container);
  const block = (scoped: boolean, renderMermaid = true) => (
    <OrvletIntlProvider>
      <PlatformProvider platform={platformWithMount(mounts)}>
        <HtmlWidgetScopeContext.Provider value={scoped ? { workspaceKey: "/w", taskId: "sess_1" } : null}>
          <CodeBlock code={WIDGET} language="html-widget" renderMermaid={renderMermaid} />
        </HtmlWidgetScopeContext.Provider>
      </PlatformProvider>
    </OrvletIntlProvider>
  );
  await act(async () => root.render(block(true)));
  await flush();
  const webview = container.querySelector("[data-testid=html-widget-webview]");
  assert.ok(webview, container.innerHTML.slice(0, 400));
  assert.equal(webview.getAttribute("partition"), "persist:orvlet-artifacts");
  const parsed = parseArtifactUrl(webview.getAttribute("src")!);
  assert.equal(parsed?.path, "index.html");
  assert.match(parsed!.host, /^w-/);
  assert.equal(mounts.length, 1);
  assert.equal(container.querySelector("script"), null, "the widget's script is never in the Orvlet DOM");
  assert.equal((webview as HTMLElement).style.height, "480px");

  // Stop removes the webview; Run brings it back.
  await act(async () => container.querySelector<HTMLButtonElement>("[data-testid=html-widget-stop]")!.click());
  await flush();
  assert.equal(container.querySelector("[data-testid=html-widget-webview]"), null);
  await act(async () => container.querySelector<HTMLButtonElement>("[data-testid=html-widget-run]")!.click());
  await flush();
  assert.ok(container.querySelector("[data-testid=html-widget-webview]"));

  // Tool output (no scope) and streaming messages show the source, never a webview.
  await act(async () => root.render(block(false)));
  await flush();
  assert.equal(container.querySelector("[data-testid=html-widget-webview]"), null);
  await act(async () => root.render(block(true, false)));
  await flush();
  assert.equal(container.querySelector("[data-testid=html-widget-webview]"), null);
  assert.equal(container.querySelector("script"), null);
  await act(async () => root.unmount());
});

test("without the desktop artifact platform the widget is shown as source", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={{} as IPlatformService}>
          <HtmlWidgetBlock code={WIDGET} scope={{ workspaceKey: "/w", taskId: "sess_1" }} />
        </PlatformProvider>
      </OrvletIntlProvider>,
    ),
  );
  assert.match(container.textContent ?? "", /Widgets run in the desktop app/);
  assert.equal(container.querySelector("webview"), null);
  await act(async () => root.unmount());
});
