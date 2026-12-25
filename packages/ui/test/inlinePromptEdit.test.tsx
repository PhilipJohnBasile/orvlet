// specs/inline-prompt-editing.md: Edit with model in the file editor. The helpers (messages, reply,
// diff) and the real panel with an editor handle over the real draft store; the model route is
// covered through the real protocol agent in
// apps/orvlet-cli/packages/bootstrap/test/v4-inline-prompt-edit.test.ts.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/inlinePromptEdit.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { useFileEditorDraftStore } from "../src/lib/fileEditor.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import type { CodeEditorHandle } from "../src/file-editor/CodeEditorView.js";
import { InlinePromptEditAction, type InlinePromptEditHandle } from "../src/file-editor/InlinePromptEditAction.js";
import {
  buildInlineEditMessages,
  extractInlineEditReplacement,
  inlineEditDiff,
  inlineEditRange,
} from "../src/file-editor/inlinePromptEdit.js";

const FILE = ["import fs from 'node:fs';", "", "export function read(path) {", "  return fs.readFileSync(path, 'utf8');", "}", ""].join("\n");

test("the request carries the path, context, selection and instruction; the reply loses its fence", () => {
  const start = FILE.indexOf("  return");
  const end = FILE.indexOf("\n}", start);
  const [system, user] = buildInlineEditMessages({ path: "src/read.js", text: FILE, start, end, instruction: " Add error handling " });
  assert.equal(system!.role, "system");
  assert.match(system!.content, /only the replacement text/u);
  assert.match(user!.content, /^File: src\/read\.js/u);
  assert.match(user!.content, /<before>\nimport fs from 'node:fs';\n\nexport function read\(path\) \{\n\n<\/before>/u);
  assert.match(user!.content, /<selection>\n {2}return fs\.readFileSync\(path, 'utf8'\);\n<\/selection>/u);
  assert.match(user!.content, /<after>\n\n\}\n\n<\/after>/u);
  assert.match(user!.content, /Instruction: Add error handling$/u);
  assert.equal(extractInlineEditReplacement("```js\n  try {\n  } catch {}\n```\n"), "  try {\n  } catch {}");
  assert.equal(extractInlineEditReplacement("\n  plain\n"), "  plain");
  // Without a selection the current line is edited.
  const cursor = FILE.indexOf("readFileSync");
  assert.deepEqual(inlineEditRange(FILE, cursor, cursor), { start: FILE.indexOf("  return"), end: FILE.indexOf("\n}") });
  assert.deepEqual(
    inlineEditDiff("a\nb\nc", "a\nB\nc\nd").map((line) => `${line.kind}:${line.text}`),
    ["context:a", "remove:b", "add:B", "context:c", "add:d"],
  );
});

function editorOver(key: string): CodeEditorHandle & { selection: { start: number; end: number } } {
  const handle = {
    selection: { start: 0, end: 0 },
    getText: () => useFileEditorDraftStore.getState().drafts[key]!.text,
    getSelection: () => handle.selection,
    replaceRange(start: number, end: number, text: string) {
      const current = useFileEditorDraftStore.getState().drafts[key]!.text;
      useFileEditorDraftStore.getState().setText(key, current.slice(0, start) + text + current.slice(end));
      return true;
    },
    focus() {},
    openFind() {},
    findNext() {},
    isFindOpen: () => false,
  };
  return handle;
}

test("the panel generates a proposal, shows the diff, accepts once, rejects and refuses a changed file", async () => {
  const key = "inline-edit-test";
  useFileEditorDraftStore.getState().load(key, FILE, { mtimeMs: 1, size: FILE.length } as never, true);
  const editor = editorOver(key);
  const editorRef = { current: editor };
  const panelRef = createRef<InlinePromptEditHandle>();
  const requests: string[] = [];
  const replies = ["```js\n  try {\n    return fs.readFileSync(path, 'utf8');\n  } catch { return null; }\n```"];
  const streamedPieces: string[] = [];
  let releaseStream!: () => void;
  const generate = async (messages: { content: string }[], _signal: AbortSignal, onDelta: (delta: string) => void) => {
    requests.push(messages[1]!.content);
    const reply = replies.shift() ?? "  return null;";
    if (requests.length === 1) {
      // Stream the first reply in two pieces and wait, so the test sees the partial text.
      onDelta(reply.slice(0, 10));
      streamedPieces.push(reply.slice(0, 10));
      await new Promise<void>((resolve) => (releaseStream = resolve));
      onDelta(reply.slice(10));
    }
    return reply;
  };
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <InlinePromptEditAction ref={panelRef} editorRef={editorRef} draftKey={key} path="src/read.js" composing={false} generate={generate} modelLabel="qwen" />
      </OrvletIntlProvider>,
    ),
  );
  const doc = testDom.window.document;
  const q = (id: string) => doc.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const typeInstruction = async (value: string) => {
    const input = q("inline-edit-instruction") as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, value);
      input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
  };
  const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  try {
    const start = FILE.indexOf("  return");
    editor.selection = { start, end: FILE.indexOf("\n}", start) };
    await act(async () => panelRef.current!.open());
    assert.ok(q("inline-edit-panel"), "⌘K opens the panel");
    await typeInstruction("Add error handling");
    await act(async () => q("inline-edit-generate")!.click());
    await settle();
    assert.equal(q("inline-edit-streaming")?.textContent, streamedPieces[0], "the reply streams in");
    assert.equal((q("inline-edit-accept") as HTMLButtonElement).disabled, true, "no Accept before the reply is complete");
    await act(async () => releaseStream());
    await settle();
    assert.equal(q("inline-edit-streaming"), null);
    assert.equal(requests.length, 1);
    assert.match(requests[0]!, /Instruction: Add error handling/u);
    const diff = [...q("inline-edit-diff")!.querySelectorAll<HTMLElement>("[data-kind]")].map((line) => line.dataset.kind);
    // The old line comes back indented inside the try block, so it is a removal and three additions.
    assert.deepEqual(diff, ["remove", "add", "add", "add"]);
    assert.equal(useFileEditorDraftStore.getState().drafts[key]!.text, FILE, "nothing changes before Accept");

    await act(async () => q("inline-edit-accept")!.click());
    const accepted = useFileEditorDraftStore.getState().drafts[key]!.text;
    assert.match(accepted, /export function read\(path\) \{\n {2}try \{\n {4}return fs\.readFileSync\(path, 'utf8'\);\n {2}\} catch \{ return null; \}\n\}/u);
    assert.equal(q("inline-edit-panel"), null, "the panel closes after Accept");

    // Reject leaves the draft as it is.
    editor.selection = { start: 0, end: accepted.indexOf("\n") };
    await act(async () => panelRef.current!.open());
    await typeInstruction("Use require");
    await act(async () => q("inline-edit-generate")!.click());
    await settle();
    await act(async () => q("inline-edit-reject")!.click());
    assert.equal(useFileEditorDraftStore.getState().drafts[key]!.text, accepted);

    // The file changes after generation: Accept refuses.
    await act(async () => panelRef.current!.open());
    await typeInstruction("Anything");
    await act(async () => q("inline-edit-generate")!.click());
    await settle();
    useFileEditorDraftStore.getState().setText(key, `// edited meanwhile\n${accepted}`);
    await act(async () => q("inline-edit-accept")!.click());
    assert.match(q("inline-edit-error")!.textContent ?? "", /The file changed since the edit was generated/u);
    assert.equal(useFileEditorDraftStore.getState().drafts[key]!.text, `// edited meanwhile\n${accepted}`);
  } finally {
    await act(async () => root.unmount());
  }
});

test("without a default model the panel says how to set one and cannot generate", async () => {
  const key = "inline-edit-no-model";
  useFileEditorDraftStore.getState().load(key, "x\n", { mtimeMs: 1, size: 2 } as never, true);
  const panelRef = createRef<InlinePromptEditHandle>();
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <InlinePromptEditAction ref={panelRef} editorRef={{ current: editorOver(key) }} draftKey={key} path="x.txt" composing={false} generate={null} modelLabel={null} />
      </OrvletIntlProvider>,
    ),
  );
  try {
    await act(async () => panelRef.current!.open());
    const doc = testDom.window.document;
    assert.match(doc.querySelector('[data-testid="inline-edit-error"]')?.textContent ?? "", /Choose a default model/u);
    assert.equal((doc.querySelector('[data-testid="inline-edit-generate"]') as HTMLButtonElement).disabled, true);
  } finally {
    await act(async () => root.unmount());
  }
});

test("a file that may contain secrets is sent only after the user ticks the warning", async () => {
  const key = "inline-edit-secret";
  useFileEditorDraftStore.getState().load(key, "API_KEY=abc\n", { mtimeMs: 1, size: 12 } as never, true);
  const editor = editorOver(key);
  editor.selection = { start: 0, end: 11 };
  const panelRef = createRef<InlinePromptEditHandle>();
  const sent: string[] = [];
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <InlinePromptEditAction
          ref={panelRef}
          editorRef={{ current: editor }}
          draftKey={key}
          path="/work/app/.env"
          composing={false}
          generate={async (messages) => {
            sent.push(messages[1]!.content);
            return "API_KEY=xyz";
          }}
          modelLabel="cloud-model"
        />
      </OrvletIntlProvider>,
    ),
  );
  const doc = testDom.window.document;
  const q = (id: string) => doc.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  try {
    await act(async () => panelRef.current!.open());
    assert.match(q("inline-edit-secret-warning")!.textContent ?? "", /may contain secrets.*cloud-model/u);
    const input = q("inline-edit-instruction") as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, "Rotate the key");
      input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    assert.equal((q("inline-edit-generate") as HTMLButtonElement).disabled, true, "nothing can be sent before the tick");
    await act(async () => q("inline-edit-generate")!.click());
    assert.equal(sent.length, 0);
    await act(async () => (q("inline-edit-secret-consent") as HTMLInputElement).click());
    await act(async () => q("inline-edit-generate")!.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    assert.equal(sent.length, 1);
  } finally {
    await act(async () => root.unmount());
  }
});

test("an anchored prediction uses the existing diff review without another request", async () => {
  const key = "predicted-edit-review";
  const load = () => useFileEditorDraftStore.getState().load(key,"before\nold();\nafter\n",{mtimeMs:1,size:23,sha256:"version"},true);
  load();
  const panelRef = createRef<InlinePromptEditHandle>();
  let requests = 0;
  const root = createRoot(testDom.window.document.getElementById("root")!);
  const render = async (composing: boolean) => act(async()=>root.render(<OrvletIntlProvider><InlinePromptEditAction ref={panelRef} editorRef={{current:editorOver(key)}} draftKey={key} path="src/api.ts" composing={composing} generate={async()=>{requests++;return "unused";}} modelLabel="local" /></OrvletIntlProvider>));
  await render(false);
  const query = (id:string) => testDom.window.document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
  let current = true;
  const review = () => panelRef.current!.review({original:"old();",replacement:"next();\nnextAgain();",isCurrent:()=>current});
  try {
    await act(async()=>review());
    assert.match(query("inline-edit-diff").textContent!,/nextAgain/);
    assert.equal(requests,0);
    await act(async()=>query("inline-edit-reject").click());
    assert.equal(useFileEditorDraftStore.getState().drafts[key]!.text,"before\nold();\nafter\n");
    await act(async()=>review());
    current=false;
    await render(true);
    await act(async()=>panelRef.current!.open());
    await render(false);
    await act(async()=>query("inline-edit-accept").click());
    assert.match(query("inline-edit-error").textContent!,/file changed/i);
    assert.equal(useFileEditorDraftStore.getState().drafts[key]!.text,"before\nold();\nafter\n");
    current=true;
    await act(async()=>review());
    await act(async()=>query("inline-edit-accept").click());
    assert.equal(useFileEditorDraftStore.getState().drafts[key]!.text,"before\nnext();\nnextAgain();\nafter\n");
    assert.equal(requests,0);
  } finally {await act(async()=>root.unmount());useFileEditorDraftStore.getState().discard(key);}
});
