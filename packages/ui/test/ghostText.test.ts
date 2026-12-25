// Run from packages/ui with: pnpm exec tsx --test test/ghostText.test.ts
// AI completions as ghost text (specs/inline-tab-completion.md) with real CodeMirror in jsdom:
// debounce, the stale-result rule, typing through a suggestion, Tab / ⌘→ / Escape, multi-line
// block widgets, the Tab hint and delimiter jump, and an end-to-end run through the Local Host
// completion service against a scripted fake model on 127.0.0.1.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost", pretendToBeVisual: true });
const globals = [
  "window", "Window", "document", "navigator", "Node", "Text", "HTMLElement", "Element", "MutationObserver", "getSelection",
  "requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle", "KeyboardEvent", "MouseEvent", "Event", "Range", "DOMRect",
];
for (const name of globals) {
  const value = (dom.window as unknown as Record<string, unknown>)[name];
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value: typeof value === "function" && /^[a-z]/u.test(name) ? (value as (...args: unknown[]) => unknown).bind(dom.window) : value,
  });
}
const rangePrototype = dom.window.Range.prototype as unknown as Record<string, unknown>;
rangePrototype.getClientRects = () => [];
rangePrototype.getBoundingClientRect = () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });

const { EditorSelection, EditorState } = await import("@codemirror/state");
const { EditorView } = await import("@codemirror/view");
const { history, undo } = await import("@codemirror/commands");
const ghost = await import("../src/file-editor/codemirror/ghostText.js");
const { coreEditorExtensions } = await import("../src/file-editor/codemirror/editorExtensions.js");
const { createEditorCompletionService } = await import("../../services/src/editor-completions/editorCompletionService.js");
type GhostRequest = import("../src/file-editor/codemirror/ghostText.js").GhostRequest;
type GhostResponse = import("../src/file-editor/codemirror/ghostText.js").GhostResponse;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function editor(doc: string, source: Parameters<typeof ghost.ghostText>[0], cursor = doc.length) {
  return new EditorView({
    parent: document.getElementById("root")!,
    state: EditorState.create({ doc, selection: EditorSelection.cursor(cursor), extensions: [coreEditorExtensions(), history(), ghost.ghostText(source)] }),
  });
}

function type(view: InstanceType<typeof EditorView>, text: string) {
  const head = view.state.selection.main.head;
  view.dispatch({ changes: { from: head, insert: text }, selection: EditorSelection.cursor(head + text.length), userEvent: "input.type" });
}

function key(view: InstanceType<typeof EditorView>, name: string, code: number, options: { metaKey?: boolean } = {}) {
  const event = new dom.window.KeyboardEvent("keydown", { key: name, keyCode: code, bubbles: true, cancelable: true, ...options });
  view.contentDOM.dispatchEvent(event);
  return event;
}

function scripted(answer: (request: GhostRequest) => GhostResponse | Promise<GhostResponse>) {
  const requests: GhostRequest[] = [];
  const cancelled: string[] = [];
  const accepted: Array<[number, number]> = [];
  return {
    requests,
    cancelled,
    accepted,
    source: {
      delayMs: 60,
      request: async (request: GhostRequest) => {
        requests.push(request);
        return answer(request);
      },
      cancel: (id: string) => cancelled.push(id),
      onAccepted: (_view: unknown, from: number, to: number) => accepted.push([from, to]),
    },
  };
}

test("a pause after typing sends one request; Tab accepts the suggestion as one undo step", async () => {
  const model = scripted(() => ({ status: "ok", text: "a + b;", latencyMs: 5 }));
  const view = editor("function add(a, b) {\n  return \n}\n", model.source, 30);
  try {
    type(view, "x");
    await sleep(20);
    type(view, " ");
    assert.equal(model.requests.length, 0, "the delay restarts with each keystroke");
    await sleep(120);
    assert.equal(model.requests.length, 1);
    assert.equal(model.requests[0]!.prefix, "function add(a, b) {\n  return x ");
    assert.equal(model.requests[0]!.suffix, "\n}\n");
    assert.equal(model.requests[0]!.indentUnit, "  ");
    assert.equal(ghost.currentGhost(view.state).suggestion?.text, "a + b;");
    assert.equal(view.dom.querySelector(".cm-ghost-text")?.textContent, "a + b;");
    assert.equal(view.dom.querySelector(".cm-ghost-live")?.textContent, "Suggestion available, Tab to accept");
    const tab = key(view, "Tab", 9);
    assert.equal(tab.defaultPrevented, true);
    assert.equal(view.state.doc.toString(), "function add(a, b) {\n  return x a + b;\n}\n");
    assert.equal(ghost.currentGhost(view.state).suggestion, null);
    assert.deepEqual(model.accepted, [[32, 38]]);
    undo(view);
    assert.equal(view.state.doc.toString(), "function add(a, b) {\n  return x \n}\n", "one undo removes the whole suggestion");
  } finally {
    view.destroy();
  }
});

test("typing what the suggestion continues with keeps the rest; other edits dismiss it", async () => {
  const model = scripted(() => ({ status: "ok", text: "hello world", latencyMs: 1 }));
  const view = editor("say ", model.source);
  try {
    type(view, "(");
    await sleep(120);
    assert.equal(ghost.currentGhost(view.state).suggestion?.text, "hello world");
    type(view, "hel");
    assert.equal(ghost.currentGhost(view.state).suggestion?.text, "lo world");
    type(view, "X");
    assert.equal(ghost.currentGhost(view.state).suggestion, null);
  } finally {
    view.destroy();
  }
});

test("a result for an older document or cursor is dropped (unless it was typed through)", async () => {
  let release: (value: GhostResponse) => void = () => undefined;
  const model = scripted(() => new Promise<GhostResponse>((resolve) => (release = resolve)));
  const view = editor("x = ", model.source);
  try {
    type(view, "f");
    await sleep(100);
    assert.equal(model.requests.length, 1);
    view.dispatch({ changes: { from: 0, insert: "// moved\n" } });
    release({ status: "ok", text: "oo()", latencyMs: 1 });
    await sleep(10);
    assert.equal(ghost.currentGhost(view.state).suggestion, null, "stale result dropped");

    type(view, "o");
    await sleep(100);
    type(view, "o");
    release({ status: "ok", text: "oo()", latencyMs: 1 });
    await sleep(10);
    assert.equal(ghost.currentGhost(view.state).suggestion?.text, "o()", "typed-through prefix is removed");
  } finally {
    view.destroy();
  }
});

test("multi-line suggestions render as a block below the line; ⌘→ accepts the next word; Escape dismisses", async () => {
  const model = scripted(() => ({ status: "ok", text: "if (ready) {\n    start();\n  }", latencyMs: 1 }));
  const view = editor("function f() {\n  \n}\n", model.source, 17);
  try {
    type(view, " ");
    await sleep(120);
    assert.equal(view.dom.querySelectorAll(".cm-ghost-block .cm-ghost-line").length, 2);
    assert.equal(ghost.acceptGhost(view, true), true);
    assert.equal(view.state.doc.line(2).text, "   if");
    assert.equal(ghost.currentGhost(view.state).suggestion?.text, " (ready) {\n    start();\n  }");
    const escape = key(view, "Escape", 27);
    assert.equal(escape.defaultPrevented, true);
    assert.equal(ghost.currentGhost(view.state).suggestion, null);
    // Escape also releases Tab (specs/file-editor.md): the next Tab leaves the editor.
    const tab = key(view, "Tab", 9);
    assert.equal(tab.defaultPrevented, false);
  } finally {
    view.destroy();
  }
});

test("Tab applies a hint, then jumps over a closing delimiter, and indents in leading whitespace", () => {
  const model = scripted(() => ({ status: "none" }));
  const view = editor("call(x)\n", model.source, 6);
  try {
    let applied = 0;
    view.dispatch({ effects: ghost.setGhostHint.of({ pos: 6, label: "Next problem, line 9", apply: () => (applied += 1) }) });
    assert.equal(view.dom.querySelector(".cm-ghost-hint")?.textContent, " ⇥ Next problem, line 9");
    key(view, "Tab", 9);
    assert.equal(applied, 1);
    key(view, "Tab", 9);
    assert.equal(view.state.selection.main.head, 7, "jumped over the closing parenthesis");
    assert.equal(view.state.doc.toString(), "call(x)\n");
    view.dispatch({ selection: EditorSelection.cursor(8) });
    key(view, "Tab", 9);
    assert.equal(view.state.doc.toString(), "call(x)\n  ", "leading whitespace indents");
  } finally {
    view.destroy();
  }
});

for (const [modelId, nativeWisp] of [["qwen2.5-coder-0.5b", false], ["orvlet/Wisp-2.1-1.5B-Pro-MLX", true], ["orvlet/Nonian-Scale-1.0-1.5B-MLX-8bit", true]] as const) {
  test(`CodeMirror accepts a Tab completion over loopback HTTP for ${modelId}`, async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const server = createServer((request, response) => {
      let raw = "";
      request.on("data", (chunk: Buffer) => (raw += chunk.toString("utf8")));
      request.on("end", () => {
        bodies.push({ ...JSON.parse(raw), path: request.url, authorization: request.headers.authorization });
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ choices: [{ text: "total + item.price;\n  }" }] }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const service = createEditorCompletionService({
      fileAllowed: async () => true,
      currentModel: async () => ({ providerId: "local", modelId }),
      describeProvider: () => ({ providerId: "local", name: "llama.cpp", apiType: "openai-chat-completions", baseUrl, local: true, keyless: true, privacyFilter: false, engine: nativeWisp }),
      engineEndpoint: async () => ({ baseUrl, token: "editor-fixture" }),
      generateText: async () => {
        throw new Error("the chat path must not be used");
      },
    });
    const latencies: number[] = [];
    const view = editor("function sum(items) {\n  let total = 0;\n  for (const item of items) {\n    total = \n  }\n}\n", {
      delayMs: 60,
      request: async (request) => {
        const result = await service.complete({
          ...request,
          workspacePath: "/tmp/project",
          path: "/tmp/project/sum.js",
          fileName: "sum.js",
          languageId: "js",
          multiline: true,
          maxLines: 8,
          fimFormat: "auto",
        });
        return result.status === "ok" ? { status: "ok", text: result.text, latencyMs: result.latencyMs } : { status: "none" };
      },
      cancel: (requestId) => void service.cancel({ requestId }),
      onLatency: (ms) => latencies.push(ms),
    }, 81);
    try {
      type(view, " ");
      const deadline = Date.now() + 5_000;
      while (!ghost.currentGhost(view.state).suggestion && Date.now() < deadline) await sleep(20);
      assert.equal(ghost.currentGhost(view.state).suggestion?.text, "total + item.price;", "the closing brace that repeats the file is cut");
      assert.equal(bodies.length, 1);
      if (nativeWisp) {
        assert.equal(bodies[0]!.path, "/v1/fim/completions");
        assert.equal(bodies[0]!.authorization, "Bearer editor-fixture");
        assert.equal(bodies[0]!.temperature, 0);
        assert.equal(bodies[0]!.fim_format, "spm");
        assert.match(String(bodies[0]!.prefix), /^function sum/u);
      } else assert.match(String(bodies[0]!.prompt), /^<\|fim_prefix\|>function sum/u);
      assert.equal(latencies.length, 1);
      key(view, "Tab", 9);
      assert.equal(view.state.doc.line(4).text, "    total =  total + item.price;");
    } finally {
      view.destroy();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
}

test("completion context is cut at line boundaries to the protocol limits", () => {
  const long = `${"a".repeat(50)}\n`.repeat(400);
  const state = EditorState.create({ doc: long + long });
  const { prefix, suffix } = ghost.completionContext(state.doc, long.length);
  assert.ok(prefix.length <= 8_000 && prefix.startsWith("a") && prefix.endsWith("\n"));
  assert.ok(suffix.length <= 2_000 && suffix.endsWith("a"));
});

test("typing through a long line retains the anchored prefix within the protocol limit", () => {
  const doc = EditorState.create({ doc: "x".repeat(14_000) }).doc;
  const first = ghost.completionContext(doc, 10_100).prefix;
  const next = ghost.completionContext(doc, 10_101).prefix;
  assert.ok(first.length > 5_000 && next.length <= 8_000);
  assert.equal(next, first + "x");
});

test("streaming previews render pending ghost text and Escape cancels and clears them", async () => {
  let emit: (text: string) => void = () => undefined;
  let release: (res: GhostResponse) => void = () => undefined;
  const cancelled: string[] = [];
  const view = editor("const x = ", {
    delayMs: 30,
    streaming: true,
    request: (_req, preview) => {
      emit = preview;
      return new Promise<GhostResponse>((resolve) => (release = resolve));
    },
    cancel: (id) => cancelled.push(id),
  });
  try {
    type(view, "1");
    await sleep(60);
    emit(" + 2");
    assert.equal(ghost.currentGhost(view.state).suggestion?.text, " + 2");
    assert.equal(ghost.currentGhost(view.state).suggestion?.pending, true);
    const esc = key(view, "Escape", 27);
    assert.equal(esc.defaultPrevented, true);
    assert.equal(ghost.currentGhost(view.state).suggestion, null);
    assert.equal(cancelled.length, 1);
    release({ status: "cancelled" });
    await sleep(10);
    assert.equal(ghost.currentGhost(view.state).suggestion, null);
  } finally {
    view.destroy();
  }
});

test("streaming previews continue seamlessly when typed through, cancel on divergence, and cancel remaining stream on Tab accept", async () => {
  let emit: (text: string) => void = () => undefined;
  let release: (res: GhostResponse) => void = () => undefined;
  const requests: GhostRequest[] = [];
  const cancelled: string[] = [];
  const view = editor("const x = ", {
    delayMs: 30,
    streaming: true,
    request: (req, preview) => {
      requests.push(req);
      emit = preview;
      return new Promise<GhostResponse>((resolve) => (release = resolve));
    },
    cancel: (id) => cancelled.push(id),
  });
  try {
    type(view, "1");
    await sleep(60);
    assert.equal(requests.length, 1);
    emit(" + 2");
    assert.equal(ghost.currentGhost(view.state).suggestion?.text, " + 2");
    assert.equal(ghost.currentGhost(view.state).suggestion?.pending, true);
    // Typing what the stream already predicted advances ghost text without cancelling or re-requesting.
    type(view, " +");
    assert.equal(cancelled.length, 0);
    assert.equal(ghost.currentGhost(view.state).suggestion?.text, " 2");
    assert.equal(ghost.currentGhost(view.state).suggestion?.pending, true);
    // Subsequent streaming chunks project cleanly past the typed-through prefix.
    emit(" + 2 * 3;");
    assert.equal(ghost.currentGhost(view.state).suggestion?.text, " 2 * 3;");
    assert.equal(ghost.currentGhost(view.state).suggestion?.pending, true);
    // Accepting the streamed preview with Tab inserts it and cancels the remaining stream immediately.
    const tab = key(view, "Tab", 9);
    assert.equal(tab.defaultPrevented, true);
    assert.equal(view.state.doc.toString(), "const x = 1 + 2 * 3;");
    assert.equal(ghost.currentGhost(view.state).suggestion, null);
    assert.equal(cancelled.length, 1);
    release({ status: "cancelled" });
    await sleep(10);

    // Divergent typing while streaming immediately cancels the stale stream and schedules a fresh request.
    type(view, "\nconst y = ");
    await sleep(60);
    assert.equal(requests.length, 2);
    emit("x + 1;");
    assert.equal(ghost.currentGhost(view.state).suggestion?.text, "x + 1;");
    type(view, "z");
    assert.equal(cancelled.length, 2);
    assert.equal(ghost.currentGhost(view.state).suggestion, null);
    release({ status: "cancelled" });
    await sleep(60);
    assert.equal(requests.length, 3);
  } finally {
    view.destroy();
  }
});
