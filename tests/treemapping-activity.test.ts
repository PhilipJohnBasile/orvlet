// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/treemapping-activity.test.ts
// Treemapping (the visual map of what one assistant turn touched): a real turn of the protocol agent
// (fake desktop Host, scripted model on 127.0.0.1, isolated home) reads, writes, edits and lists files;
// the pane's row adapter takes that turn's projected tool-call rows, the activity model classifies each
// file (viewed / written / modified) with its diff counts and views, and the rendered map shows one box
// per file with the turn's totals and the selected file's events.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { startProtocolAgent, type ModelStep } from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(png|jpe?g|gif|webp|svg|mp3|css)(\?.*)?$/u.test(url)) {
      return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const GLOBALS = ["window", "document", "navigator", "HTMLElement", "MouseEvent", "IS_REACT_ACT_ENVIRONMENT"] as const;

test("a real turn's file activity becomes the treemap", { timeout: 90_000 }, async () => {
  const script: ModelStep[] = [];
  const harness = await startProtocolAgent(() => script.shift() ?? { text: "Done." });
  try {
    const workspace = harness.home.workspace;
    await mkdir(join(workspace, "src"), { recursive: true });
    await writeFile(join(workspace, "README.md"), "# App\n");
    await writeFile(join(workspace, "src", "main.ts"), "export const a = 1;\nexport const b = 2;\n");
    const ack = await harness.host.command("createSession", null, { workspaceId: workspace, config: { mode: "yolo" } });
    assert.equal(ack.status, "accepted", JSON.stringify(ack));
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    await harness.host.subscribe(sessionId);
    script.push(
      { toolCall: { name: "Read", arguments: { file_path: join(workspace, "README.md") } } },
      { toolCall: { name: "Read", arguments: { file_path: join(workspace, "src", "main.ts") } } },
      { toolCall: { name: "Edit", arguments: { file_path: join(workspace, "src", "main.ts"), old_string: "b = 2", new_string: "b = 3" } } },
      { toolCall: { name: "Write", arguments: { file_path: join(workspace, "src", "util.ts"), content: "export const x = 1;\nexport const y = 2;\n" } } },
      { text: "Mapped." },
    );
    const sent = await harness.host.command("sendText", sessionId, { text: "Change the app" });
    assert.equal(sent.status, "accepted", JSON.stringify(sent));
    await harness.host.waitForAnswer(sessionId, "Mapped.");
    await harness.host.waitFor(
      () => harness.host.rows(sessionId).filter((row) => row.kind === "toolCall" && (row as { status?: string }).status === "success").length === 4,
      10_000,
      "four completed tool calls",
    );

    const { buildTreemappingMessageFromRows } = await import("../packages/ui/src/v4/useTreemappingConversationMessage.ts");
    const { buildTreemappingActivityModel } = await import("../packages/ui/src/lib/treemappingActivity.ts");
    const message = buildTreemappingMessageFromRows(harness.host.rows(sessionId) as never);
    assert.ok(message);
    assert.equal(message.toolCalls?.length, 4);
    assert.equal(message.streaming, undefined, "the finished turn is a snapshot");
    const model = buildTreemappingActivityModel(message, workspace);
    const files = Object.fromEntries(model.files.map((file) => [file.path, { kind: file.kind, added: file.added, removed: file.removed, views: file.views }]));
    console.log(JSON.stringify(files));
    assert.deepEqual(Object.keys(files).sort(), ["README.md", "src/main.ts", "src/util.ts"]);
    assert.equal(files["README.md"]!.kind, "viewed");
    assert.equal(files["README.md"]!.views, 1);
    assert.equal(files["src/main.ts"]!.kind, "modified");
    assert.equal(files["src/main.ts"]!.views, 1);
    assert.ok(files["src/main.ts"]!.added >= 1 && files["src/main.ts"]!.removed >= 1, "the edit's diff counts");
    assert.equal(files["src/util.ts"]!.kind, "written");
    assert.equal(model.runningWithoutPathCount, 0);

    // The rendered map.
    const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost" });
    const prior = new Map(GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
    for (const name of GLOBALS) {
      Object.defineProperty(globalThis, name, {
        configurable: true,
        writable: true,
        value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
      });
    }
    try {
      const { createRoot } = await import("react-dom/client");
      const { OrvletIntlProvider } = await import("../packages/ui/src/i18n/IntlProvider.tsx");
      const { TreemappingView } = await import("../packages/ui/src/TreemappingPane.tsx");
      const root = createRoot(document.getElementById("root")!);
      await act(async () =>
        root.render(
          createElement(
            OrvletIntlProvider,
            null,
            createElement(TreemappingView, { activeTaskId: sessionId, message, workspacePath: workspace, source: { kind: "current" } as never }),
          ),
        ),
      );
      const boxes = [...document.querySelectorAll<HTMLButtonElement>("button[title]")];
      assert.deepEqual(boxes.map((box) => box.title.split(" · ")[0]).sort(), ["README.md", "src/main.ts", "src/util.ts"]);
      const text = document.body.textContent ?? "";
      assert.match(text, /Files\s*3/u, text.slice(0, 400));
      const footer = () => document.querySelector(".border-t.bg-card")?.textContent ?? "";
      assert.match(footer(), /main\.ts.*Modified/su, "the first changed file is selected by default");
      const utilBox = boxes.find((box) => box.title.startsWith("src/util.ts"))!;
      await act(async () => utilBox.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
      assert.equal(utilBox.getAttribute("aria-pressed"), "true");
      assert.match(footer(), /util\.ts.*Written/su);
      const readmeBox = boxes.find((box) => box.title.startsWith("README.md"))!;
      await act(async () => readmeBox.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
      assert.match(footer(), /README\.md.*Viewed only/su);
      await act(async () => root.unmount());
    } finally {
      dom.window.close();
      for (const [name, descriptor] of prior) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    }
  } finally {
    await harness.close();
  }
});
