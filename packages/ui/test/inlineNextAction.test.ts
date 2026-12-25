import assert from "node:assert/strict";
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


const { EditorState } = await import("@codemirror/state");
const { EditorView } = await import("@codemirror/view");
const { inlineNextAction } = await import("../src/file-editor/codemirror/inlineNextAction.js");
const { createInlineNextActionSource } = await import("../src/file-editor/inlineNextActionSource.js");
const { useEditFlowStore } = await import("../src/file-editor/editFlowStore.js");

const key = "identity:a";
function prepare(stepPath = "src/next.ts", guest = false) {
  useEditFlowStore.setState({ workspaces: {} });
  const store = useEditFlowStore.getState();
  for (const relativePath of ["src/main.ts", "src/other.ts"]) store.record(key, { path: `/same/${relativePath}`, relativePath, previous: "old", saved: "saved", ...(guest ? { guest: true } : {}) });
  const revision = store.begin(key, "prediction", false)!;
  store.finish(key, { revision, requestId: "prediction", status: "ready", intent: "Rename the API", steps: [{ title: "Update the remaining caller", detail: "Use the new function name", path: stepPath, kind: "edit", preview: "export function loadUser(id: string) {\n  return db.get(id);\n}" }] });
}
function source(opened: string[], check?: () => Promise<{ accepted: { path: string; relativePath: string }[]; refused: { path: string; reason: string }[] }>, workspaceKey = key) {
  return createInlineNextActionSource({ workspaceKey, workspaceIdentity: workspaceKey, workspacePath: "/same", path: "/same/src/main.ts", service: { checkEditFlowPaths: async (request) => {
    assert.equal(request.workspaceIdentity, workspaceKey);
    return check ? check() : { accepted: request.paths.map((path) => ({ path, relativePath: "src/next.ts" })), refused: [] };
  } }, onOpenFile: (path) => opened.push(path) });
}

test("a current model next action renders inline and explicit navigation checks the owning workspace", async () => {
  prepare(); const opened: string[] = [];
  const view = new EditorView({ parent: document.getElementById("root")!, state: EditorState.create({ doc: "saved", extensions: [inlineNextAction(source(opened))] }) });
  try {
    assert.match(view.dom.textContent!, /Suggested next action: Update the remaining caller/);
    assert.equal(view.dom.querySelector(".cm-inline-next-action-kind")?.textContent, "Edit preview");
    assert.equal(view.dom.querySelector("pre")?.textContent, "export function loadUser(id: string) {\n  return db.get(id);\n}");
    const open = [...view.dom.querySelectorAll("button")].find((button) => button.textContent?.startsWith("Open"))!;
    open.click(); await Promise.resolve(); await Promise.resolve();
    assert.deepEqual(opened, ["/same/src/next.ts"]);
    const dismiss = [...view.dom.querySelectorAll("button")].find((button) => button.textContent === "Dismiss")!;
    dismiss.click(); assert.equal(view.dom.querySelector(".cm-inline-next-action"), null);
  } finally { view.destroy(); }
});

test("unsaved drafts, selections and higher-priority completions hide the inline preview", () => {
  prepare(); let blocked = false;
  const view = new EditorView({ parent: document.getElementById("root")!, state: EditorState.create({ doc: "saved", extensions: [inlineNextAction(source([]), () => blocked)] }) });
  try {
    view.dispatch({ selection: { anchor: 0, head: 2 } });
    assert.equal(view.dom.querySelector(".cm-inline-next-action"), null);
    view.dispatch({ selection: { anchor: 0 } });
    assert.ok(view.dom.querySelector(".cm-inline-next-action"));
    blocked = true; view.dispatch({}); assert.equal(view.dom.querySelector(".cm-inline-next-action"), null);
    blocked = false; view.dispatch({ changes: { from: 0, insert: "x" } });
    assert.equal(view.dom.querySelector(".cm-inline-next-action"), null);
  } finally { view.destroy(); }
});

test("workspace identity, guest exclusion, stale revisions and sent state are checked at the source", () => {
  prepare(); assert.equal(source([], undefined, "identity:b").current("saved"), null);
  const a = source([]); assert.ok(a.current("saved"));
  useEditFlowStore.getState().markSent(key, "prediction"); assert.equal(a.current("saved"), null);
  prepare(); useEditFlowStore.getState().record(key, { path: "/same/src/other.ts", relativePath: "src/other.ts", previous: "saved", saved: "new" });
  assert.equal(a.current("saved"), null);
  prepare("src/next.ts", true); assert.equal(a.current("saved"), null);
});

test("unsafe model paths never produce an open action", async () => {
  for (const path of ["../outside", "/outside", "C:/outside", "src\\..\\outside", ".env", "bad\0file"]) {
    prepare(path); let checks = 0;
    const a = source([], async () => { checks += 1; return { accepted: [], refused: [] }; });
    const action = a.current("saved")!;
    assert.equal(action.path, undefined);
    await a.open(action, () => "saved"); assert.equal(checks, 0);
  }
});

test("a changed draft or disposed editor during a Host path check cannot navigate", async () => {
  for (const next of ["changed", null]) {
    prepare(); const opened: string[] = [];
    let release!: (value: { accepted: { path: string; relativePath: string }[]; refused: [] }) => void;
    const a = source(opened, () => new Promise((resolve) => { release = resolve; }));
    let text: string | null = "saved";
    const pending = a.open(a.current("saved")!, () => text);
    text = next;
    release({ accepted: [{ path: "/same/src/next.ts", relativePath: "src/next.ts" }], refused: [] });
    await pending; assert.deepEqual(opened, []);
  }
});

test("Host refusals and errors cannot open a suggested path", async () => {
  prepare(); const opened: string[] = [];
  for (const check of [async () => ({ accepted: [], refused: [{ path: "/same/src/next.ts", reason: "secret symlink" }] }), async () => { throw new Error("unavailable"); }]) {
    const a = source(opened, check); await a.open(a.current("saved")!, () => "saved");
  }
  assert.deepEqual(opened, []);
});

test("anchored edits expose review only for the current file and a unique saved snippet", () => {
  prepare("src/main.ts");
  const store = useEditFlowStore.getState();
  const entry = store.workspaces[key]!;
  store.finish(key, {revision:entry.revision,requestId:"prediction",status:"ready",intent:"Finish",steps:[{title:"Change",path:"src/main.ts",kind:"edit",edit:{original:"saved",replacement:"new\ncode"}}]});
  let review: {original:string;replacement:string;isCurrent:()=>boolean} | undefined;
  const a = createInlineNextActionSource({workspaceKey:key,workspacePath:"/same",path:"/same/src/main.ts",service:{checkEditFlowPaths:async()=>({accepted:[],refused:[]})},onOpenFile(){},onReviewEdit(edit){review=edit;}});
  const action = a.current("saved")!;
  assert.deepEqual(action.edit,{original:"saved",replacement:"new\ncode"});
  const view = new EditorView({parent:document.getElementById("root")!,state:EditorState.create({doc:"saved",extensions:[inlineNextAction(a)]})});
  try {
    const button = [...view.dom.querySelectorAll("button")].find(button=>button.textContent === "Review edit")!;
    assert.ok(button);
    button.click();
  } finally {view.destroy();}
  // A disposed editor cannot accept the captured review; obtain a fresh active-source capture.
  assert.equal(review?.isCurrent(),false);
  a.review!(action,()=>"saved");
  assert.equal(review?.isCurrent(),true);
  assert.equal(review?.replacement,"new\ncode");
  store.record(key,{path:"/same/src/other.ts",relativePath:"src/other.ts",previous:"saved",saved:"updated"});
  assert.equal(review?.isCurrent(),false);
  review=undefined;
  a.review!(action,()=>"saved");
  assert.equal(review,undefined);
  prepare("src/next.ts");
  assert.equal(a.current("saved")?.edit,undefined);
});

test("a sample without a unique exact current-file anchor cannot be reviewed", () => {
  prepare("src/main.ts");
  const store = useEditFlowStore.getState();
  store.record(key,{path:"/same/src/main.ts",relativePath:"src/main.ts",previous:"saved",saved:"same same"});
  const revision=store.begin(key,"ambiguous",false)!;
  store.finish(key,{revision,requestId:"ambiguous",status:"ready",intent:"Finish",steps:[{title:"Change",path:"src/main.ts",kind:"edit",edit:{original:"same",replacement:"new"}}]});
  const a=createInlineNextActionSource({workspaceKey:key,workspacePath:"/same",path:"/same/src/main.ts",service:{checkEditFlowPaths:async()=>({accepted:[],refused:[]})},onOpenFile(){},onReviewEdit(){throw new Error("must not review");}});
  assert.equal(a.current("same same")?.edit,undefined);
});
