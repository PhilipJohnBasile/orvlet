// VM/protocol source evidence; this does not substitute for native Office acceptance.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { parseOfficeAddinHandoffV153Row761 } from "../packages/desktop/src/main/officeAddinHandoffV153Row761.js";

const source = await readFile(
  new URL("../packages/desktop/resources/office-addin-v153-row761/taskpane.js", import.meta.url),
  "utf8",
);
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
class Element {
  value = "";
  textContent = "";
  disabled = false;
  children: Element[] = [];
  listeners = new Map<string, () => void>();
  addEventListener(event: string, listener: () => void) {
    this.listeners.set(event, listener);
  }
  emit(event: string) {
    this.listeners.get(event)?.();
  }
  replaceChildren() {
    this.children = [];
    this.value = "";
  }
  append(child: Element) {
    this.children.push(child);
    if (this.children.length === 1) this.value = child.value;
  }
}
function fixture() {
  const ids = [
    "result",
    "office-status",
    "selection",
    "insert-text",
    "workspace",
    "request",
    "task-identity",
    "read-selection",
    "ask-orvlet",
    "replace-selection",
  ];
  const elements = new Map(ids.map((id) => [id, new Element()]));
  const element = (id: string) => elements.get(id)!;
  element("request").value = "Summarize";
  let ready!: (info: { host: string }) => void;
  const reads: Array<(result: unknown) => void> = [];
  let writes = 0;
  const officeDocument = {
    url: "",
    getSelectedDataAsync(_type: string, callback: (result: unknown) => void) {
      reads.push(callback);
    },
    setSelectedDataAsync(_text: string, _options: unknown, callback: (result: unknown) => void) {
      writes++;
      callback({ status: "ok" });
    },
  };
  const office = {
    context: { document: officeDocument },
    CoercionType: { Text: "text" },
    AsyncResultStatus: { Succeeded: "ok" },
    onReady(callback: typeof ready) {
      ready = callback;
    },
  };
  const asks: Array<{ payload: any; signal: AbortSignal; resolve: (payload: unknown) => void }> =
    [];
  const loads: Array<(payload: unknown) => void> = [];
  vm.runInNewContext(source, {
    document: { getElementById: element, createElement: () => new Element() },
    window: { Office: office },
    crypto: { randomUUID },
    AbortController,
    fetch: async (url: string, init?: RequestInit) => {
      if (url === "/api/workspaces")
        return { ok: true, json: () => new Promise((resolve) => loads.push(resolve)) };
      return {
        ok: true,
        json: () =>
          new Promise((resolve) =>
            asks.push({
              payload: JSON.parse(String(init?.body)),
              signal: init!.signal as AbortSignal,
              resolve,
            }),
          ),
      };
    },
  });
  return {
    element,
    office,
    asks,
    loads,
    reads,
    ready: (host: string) => ready({ host }),
    writes: () => writes,
    async open(host = "Word") {
      ready({ host });
      await settle();
      loads.at(-1)!({
        workspaces: [
          { workspace: "remote:A", name: "Same" },
          { workspace: "/same/path", name: "Same" },
        ],
      });
      await settle();
    },
    async read(text = "Selected text") {
      element("read-selection").emit("click");
      reads.at(-1)!({ status: "ok", value: text });
      await settle();
    },
    async ask() {
      element("ask-orvlet").emit("click");
      await settle();
      return asks.at(-1)!;
    },
  };
}

test("immutable handoff protocol validates every field and rejects unsupported envelopes", () => {
  const input = {
    version: 1,
    requestId: randomUUID(),
    documentId: randomUUID(),
    host: "Word",
    revision: 0,
  };
  const parsed = parseOfficeAddinHandoffV153Row761(input)!;
  assert.ok(Object.isFrozen(parsed));
  input.host = "Excel";
  assert.equal(parsed.host, "Word");
  for (const value of [
    null,
    [],
    {},
    { ...input, version: 2 },
    { ...input, requestId: "path" },
    { ...input, documentId: "file.docx" },
    { ...input, host: "Outlook" },
    { ...input, revision: -1 },
    { ...input, revision: 1.5 },
    { ...input, extra: true },
  ])
    assert.equal(parseOfficeAddinHandoffV153Row761(value), null);
});

for (const host of ["Word", "Excel", "PowerPoint"])
  test(`${host} handoff binds selected context and exact workspace to actual task without automatic insertion`, async () => {
    const f = fixture();
    await f.open(host);
    await f.read();
    const attempt = await f.ask();
    assert.equal(attempt.payload.workspace, "remote:A");
    assert.equal(attempt.payload.handoff.host, host);
    assert.ok(parseOfficeAddinHandoffV153Row761(attempt.payload.handoff));
    attempt.resolve({
      status: "started",
      taskId: "actual-task",
      workspace: attempt.payload.workspace,
      handoff: attempt.payload.handoff,
    });
    await settle();
    assert.equal(f.element("task-identity").textContent, "Orvlet task: actual-task");
    assert.equal(f.writes(), 0);
    f.element("insert-text").value = "Reviewed answer";
    f.element("replace-selection").emit("click");
    await settle();
    assert.equal(f.writes(), 1);
  });

for (const change of ["workspace", "selection", "request", "document", "url"])
  test(`${change} change suppresses late task identity`, async () => {
    const f = fixture();
    await f.open();
    await f.read();
    const attempt = await f.ask();
    if (change === "document") f.office.context.document = { ...f.office.context.document };
    else if (change === "url") f.office.context.document.url = "changed.docx";
    else {
      f.element(change).value = change === "workspace" ? "/same/path" : "Edited";
      f.element(change).emit(change === "workspace" ? "change" : "input");
      assert.equal(attempt.signal.aborted, true);
    }
    attempt.resolve({
      status: "started",
      taskId: "stale-task",
      workspace: attempt.payload.workspace,
      handoff: attempt.payload.handoff,
    });
    await settle();
    assert.equal(f.element("task-identity").textContent, "");
  });

test("wrong response identity refuses retry until another selection read", async () => {
  const f = fixture();
  await f.open();
  await f.read();
  const attempt = await f.ask();
  attempt.resolve({
    status: "started",
    taskId: "wrong-task",
    workspace: attempt.payload.workspace,
    handoff: { ...attempt.payload.handoff, requestId: randomUUID() },
  });
  await settle();
  assert.equal(f.element("task-identity").textContent, "");
  assert.equal(f.element("ask-orvlet").disabled, true);
  f.element("ask-orvlet").emit("click");
  await settle();
  assert.equal(f.asks.length, 1);
});

test("newer reads and user edits outrank delayed Office selection callbacks", async () => {
  const f = fixture();
  await f.open();
  f.element("read-selection").emit("click");
  const old = f.reads.at(-1)!;
  await f.read("New selection");
  old({ status: "ok", value: "Old selection" });
  await settle();
  assert.equal(f.element("selection").value, "New selection");
  f.element("read-selection").emit("click");
  f.element("selection").value = "Edited draft";
  f.element("selection").emit("input");
  f.reads.at(-1)!({ status: "ok", value: "Delayed selection" });
  await settle();
  assert.equal(f.element("selection").value, "Edited draft");
  assert.equal(f.element("ask-orvlet").disabled, true);
});

test("unsupported Office readiness suppresses a previous workspace response and any ask", async () => {
  const f = fixture();
  f.ready("Word");
  await settle();
  const old = f.loads.at(-1)!;
  f.ready("Outlook");
  old({ workspaces: [{ workspace: "remote:A", name: "Old" }] });
  await settle();
  assert.equal(f.element("workspace").disabled, true);
  assert.equal(f.element("ask-orvlet").disabled, true);
  f.element("ask-orvlet").emit("click");
  await settle();
  assert.equal(f.asks.length, 0);
});
