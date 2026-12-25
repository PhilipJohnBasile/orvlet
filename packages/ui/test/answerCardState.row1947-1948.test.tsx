// Card state across restarts and in-place revision (specs/intelligent-answers.md, rows 1947 and 1948).
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/answerCardState.row1947-1948.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ConversationRow, ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import { applyAnswerCardPatch, parseAnswerCardPatch } from "@orvlet/shared/answer-cards/revision";
import { answerCardPatchFromToolInput } from "@orvlet/shared/answer-card-tool";
import { clearAnswerCardStateOfTask, readAnswerCardState, writeAnswerCardState } from "../src/visualization/answerCardStateStorage.js";
import { InteractiveAnswerStateProvider, createAnswerInteractionStore, type AnswerInteractionPersistence } from "../src/visualization/InteractiveAnswerState.js";
import { answerCardStateTarget } from "../src/visualization/answerCardStateStorage.js";
import { AnswerCardRevisionContext, resolveAnswerCardRevisions } from "../src/v4/answerCardRevisions.js";
import { AnswerCardToolRow } from "../src/v4/AnswerCardToolRow.js";
import type { ConversationRowRenderContext } from "../src/v4/conversationRowContext.js";

class MemoryStorage {
  items = new Map<string, string>();
  getItem = (key: string) => this.items.get(key) ?? null;
  setItem = (key: string, value: string) => void this.items.set(key, value);
  removeItem = (key: string) => void this.items.delete(key);
}

const scopeKey = JSON.stringify(["/ws", "task-1", "7"]);
const stateKey = JSON.stringify([scopeKey, { type: "tool", id: "note" }]);
const persistenceOn = (storage: MemoryStorage): AnswerInteractionPersistence => ({
  load(key) {
    const target = answerCardStateTarget(key);
    return target ? (readAnswerCardState(target.address, target.componentKey, storage) as never) : undefined;
  },
  save(key, state) {
    const target = answerCardStateTarget(key);
    if (target) writeAnswerCardState(target.address, target.componentKey, state, storage);
  },
});

test("values set in a card are restored by a new owner on the same record, per workspace, session and row", () => {
  const storage = new MemoryStorage();
  const before = createAnswerInteractionStore(256, persistenceOn(storage));
  before.update(stateKey, () => ({ values: { name: "Ada", agree: true }, checked: { a: true }, tool: { timer: { phase: "running" } } }));
  const after = createAnswerInteractionStore(256, persistenceOn(storage));
  assert.deepEqual(after.get(stateKey), { values: { name: "Ada", agree: true }, checked: { a: true }, tool: { timer: { phase: "running" } } });
  const otherRow = JSON.stringify([JSON.stringify(["/ws", "task-1", "8"]), { type: "tool", id: "note" }]);
  const otherWorkspace = JSON.stringify([JSON.stringify(["/other", "task-1", "7"]), { type: "tool", id: "note" }]);
  assert.deepEqual(after.get(otherRow), {});
  assert.deepEqual(after.get(otherWorkspace), {});
  assert.equal([...storage.items.keys()].every((key) => key.startsWith("orvlet-answer-card-state:v1:")), true);
});

test("clearing a task removes its record and nothing else; oversized or corrupt records are ignored", () => {
  const storage = new MemoryStorage();
  const address = { workspaceKey: "/ws", taskId: "task-1", rowId: "7" };
  writeAnswerCardState(address, "c1", { values: { a: 1 } }, storage);
  writeAnswerCardState({ ...address, taskId: "task-2" }, "c1", { values: { a: 2 } }, storage);
  clearAnswerCardStateOfTask("/ws", "task-1", storage);
  assert.equal(readAnswerCardState(address, "c1", storage), undefined);
  assert.deepEqual(readAnswerCardState({ ...address, taskId: "task-2" }, "c1", storage), { values: { a: 2 } });
  clearAnswerCardStateOfTask("/ws", "task-2", storage);
  assert.equal(storage.items.size, 0, "the file goes with its last session");
  writeAnswerCardState(address, "big", { values: { text: "x".repeat(40_000) } }, storage);
  assert.equal(readAnswerCardState(address, "big", storage), undefined);
  storage.setItem([...storage.items.keys()][0] ?? "orvlet-answer-card-state:v1:%2Fws", "{not json");
  assert.equal(readAnswerCardState(address, "c1", storage), undefined);
});

test("a revised card inherits the previous version's values once, and keeps them in the record", () => {
  const storage = new MemoryStorage();
  const store = createAnswerInteractionStore(256, persistenceOn(storage));
  const next = JSON.stringify([scopeKey, { type: "tool", id: "note", rev: 2 }]);
  store.update(stateKey, () => ({ values: { name: "Ada" } }));
  store.inherit(next, stateKey);
  assert.deepEqual(store.get(next), { values: { name: "Ada" } });
  store.update(next, () => ({ values: { name: "Grace" } }));
  store.inherit(next, stateKey);
  assert.deepEqual(store.get(next), { values: { name: "Grace" } }, "never overwrites newer values");
  assert.deepEqual(createAnswerInteractionStore(256, persistenceOn(storage)).get(next), { values: { name: "Grace" } });
});

const card = {
  id: "note", type: "tool", title: "Note",
  state: [{ name: "note", value: "" }, { name: "other", value: "" }],
  root: { kind: "stack", children: [{ kind: "input", label: "Note", bind: "note" }, { kind: "input", label: "Other", bind: "other" }] },
};
const base = { turnId: "t1", createdAt: 1, revision: 1 };
const cardRow = (rowId: number, input: unknown, status: ToolCallRow["status"] = "success"): ToolCallRow =>
  ({ ...base, rowId, kind: "toolCall", toolCallId: `call-${rowId}`, toolName: "AnswerCard", status, inputText: JSON.stringify(input), input }) as ToolCallRow;
const patch = (ops: unknown[], id = "note") => ({ patch: { card: id, ops } });

test("patches replace, add and remove at dotted paths without touching the original, and refuse with a path", () => {
  const ok = applyAnswerCardPatch(card, { card: "note", ops: [
    { op: "replace", path: "root.children.0.label", value: "Headline" },
    { op: "add", path: "root.children.-", value: { kind: "divider" } },
    { op: "remove", path: "root.children.1" },
  ] });
  assert.ok(ok.ok);
  assert.deepEqual((ok.ok && (ok.card.root as { children: unknown[] }).children), [{ kind: "input", label: "Headline", bind: "note" }, { kind: "divider" }]);
  assert.equal(card.root.children.length, 2);
  assert.equal(card.root.children[0]!.label, "Note");
  const missing = applyAnswerCardPatch(card, { card: "note", ops: [{ op: "replace", path: "root.children.9.label", value: "x" }] });
  assert.deepEqual(missing.ok ? null : missing.path, "ops.0.path");
  assert.match(missing.ok ? "" : missing.message, /root\.children/);
  assert.equal(parseAnswerCardPatch({ card: "note", ops: [{ op: "replace", path: "id", value: "x" }] }).ok, false);
  const parsed = parseAnswerCardPatch({ card: "note", ops: [{ op: "replace", path: "title", value: "x" }, { op: "add", path: "a..b", value: 1 }] });
  assert.deepEqual(parsed.ok ? null : parsed.path, "patch.ops.1.path");
  assert.equal(parseAnswerCardPatch({ card: "note", ops: [{ op: "remove", path: "__proto__.x" }] }).ok, false);
  assert.equal(answerCardPatchFromToolInput({ card, patch: {} }), null, "card wins when both are present");
});

test("revision lineage: a patch revises the latest version; an invalid patch is refused and leaves it untouched", () => {
  const rows: ConversationRow[] = [
    cardRow(2, { card }),
    cardRow(4, patch([{ op: "replace", path: "root.children.0.label", value: "Headline" }])),
    cardRow(5, patch([{ op: "replace", path: "root.children.9.label", value: "x" }])),
    cardRow(6, patch([{ op: "replace", path: "root.children.1.kind", value: "nonsense" }])),
    cardRow(7, patch([{ op: "replace", path: "title", value: "Renamed" }])),
    cardRow(8, patch([{ op: "replace", path: "title", value: "x" }], "ghost")),
  ];
  const resolved = resolveAnswerCardRevisions(rows);
  assert.equal(resolved.get(2)!.revision, 1);
  assert.equal(resolved.get(4)!.revision, 2);
  assert.equal(resolved.get(4)!.previousRowId, 2);
  assert.equal(resolved.get(4)!.rootRowId, 2);
  assert.equal(resolved.get(5)!.card, null);
  assert.equal(resolved.get(5)!.refusal!.path, "ops.0.path");
  assert.equal(resolved.get(6)!.card, null, "a result the parser rejects is refused");
  const last = resolved.get(7)!;
  assert.equal(last.revision, 3, "refusals do not advance the revision");
  assert.equal(last.previousRowId, 4);
  assert.equal(last.card!.title, "Renamed");
  assert.equal((last.card!.root as { children: Array<{ label: string }> }).children[0]!.label, "Headline");
  assert.equal(resolved.get(8)!.refusal!.path, "patch.card");
  assert.equal(resolved.get(2)!.card, card, "the original is untouched");
});

const context = { sessionId: "task-1", workspacePath: "/ws", theme: "light" } as unknown as ConversationRowRenderContext;
const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

test("a revised card shows a marker and a previous-version link and keeps the user's value for an unchanged control", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const rows = [cardRow(2, { card }), cardRow(4, patch([{ op: "replace", path: "root.children.1.label", value: "Second" }]))];
  const revisions = resolveAnswerCardRevisions(rows);
  const render = (row: ToolCallRow) =>
    act(async () =>
      root.render(
        <AnswerCardRevisionContext.Provider value={revisions}>
          <InteractiveAnswerStateProvider scopeKey="owner">
            <AnswerCardToolRow row={row} context={context} />
          </InteractiveAnswerStateProvider>
        </AnswerCardRevisionContext.Provider>,
      ),
    );
  await render(rows[0]!);
  await settle();
  const input = container.querySelector("input") as HTMLInputElement;
  assert.ok(input);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, "kept text");
    input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
  assert.equal(container.querySelector('[data-testid="answer-card-revision-marker"]'), null, "the first version has no marker");
  await act(async () => root.unmount());
  const second = createRoot(container);
  await act(async () =>
    second.render(
      <AnswerCardRevisionContext.Provider value={revisions}>
        <InteractiveAnswerStateProvider scopeKey="owner">
          <AnswerCardToolRow row={rows[0]!} context={context} />
          <AnswerCardToolRow row={rows[1]!} context={context} />
        </InteractiveAnswerStateProvider>
      </AnswerCardRevisionContext.Provider>,
    ),
  );
  await settle();
  const marker = container.querySelector('[data-testid="answer-card-revision-marker"]')!;
  assert.match(marker.textContent ?? "", /Revision 2/);
  assert.ok([...marker.querySelectorAll("button")].some((button) => button.textContent === "Previous version"));
  const inputs = [...container.querySelectorAll("input")] as HTMLInputElement[];
  assert.equal(inputs.length, 4);
  assert.equal(inputs[2]!.value, "kept text", "the revised card keeps the value of its unchanged control");
  assert.match(container.textContent ?? "", /Second/);
  await act(async () => second.unmount());
});

test("a refused patch shows the field path and the earlier card stays", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const rows = [cardRow(2, { card }), cardRow(4, patch([{ op: "replace", path: "root.children.9.label", value: "x" }]))];
  const revisions = resolveAnswerCardRevisions(rows);
  await act(async () =>
    root.render(
      <AnswerCardRevisionContext.Provider value={revisions}>
        <InteractiveAnswerStateProvider scopeKey="owner2">
          <AnswerCardToolRow row={rows[0]!} context={context} />
          <AnswerCardToolRow row={rows[1]!} context={context} />
        </InteractiveAnswerStateProvider>
      </AnswerCardRevisionContext.Provider>,
    ),
  );
  await settle();
  assert.match(container.querySelector('[data-testid="answer-card-revision-refused"]')!.textContent ?? "", /ops\.0\.path/);
  assert.equal(container.querySelectorAll("input").length, 2);
  await act(async () => root.unmount());
});

test("a patch the tool refused (error row) shows the refusal line with the tool's field path", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const refused = {
    ...cardRow(6, patch([{ op: "replace", path: "root.children.9.label", value: "x" }]), "error"),
    error: { code: "tool_error", message: 'The patch was not applied: ops.0.path: no field "9" at root.children. Fix it and call AnswerCard again.' },
  } as ToolCallRow;
  const rows: ConversationRow[] = [cardRow(2, { card }), refused];
  await act(async () =>
    root.render(
      <AnswerCardRevisionContext.Provider value={resolveAnswerCardRevisions(rows)}>
        <InteractiveAnswerStateProvider scopeKey="owner3">
          <AnswerCardToolRow row={rows[0]!} context={context} />
          <AnswerCardToolRow row={refused} context={context} />
        </InteractiveAnswerStateProvider>
      </AnswerCardRevisionContext.Provider>,
    ),
  );
  await settle();
  const text = container.querySelector('[data-testid="answer-card-revision-refused"]')!.textContent ?? "";
  assert.match(text, /ops\.0\.path/u);
  assert.match(text, /earlier card is unchanged/u);
  assert.equal(container.querySelectorAll("input").length, 2, "the original card is drawn once and untouched");
  await act(async () => root.unmount());
});
