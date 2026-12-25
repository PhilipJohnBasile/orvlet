import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { useFileCoedit, type FileCoedit } from "../src/collab/coedit/useFileCoedit.js";
import { useCollabCoeditStore } from "../src/collab/coedit/collabCoeditStore.js";
import { HostCoeditSession } from "../src/collab/coedit/hostCoeditSession.js";

test("rechecking the same file path in another workspace cannot stop the active session", async () => {
  const dom = new JSDOM("<div id='root'></div>");
  const names = ["window", "document", "IS_REACT_ACT_ENVIRONMENT"];
  const prior = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  names.forEach((name) => Object.defineProperty(globalThis, name, { configurable: true, value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name] }));
  const root = createRoot(dom.window.document.getElementById("root")!);
  let state!: FileCoedit;
  let checks = 0;
  const session = new HostCoeditSession({ openCollabDoc: async () => true, closeCollabDoc() {}, sendCollabDocMessages() {} }, "s", "d", "file", "text", () => "guest", () => {});
  useCollabCoeditStore.getState().setActive({ path: "/same/file", workspaceKey: "project:a", session });
  function Harness() {
    state = useFileCoedit({ path: "/same/file", fileName: "file", workspaceKey: "project:b", workspaceIdentity: "project:b", workspacePath: "/same", isRemote: false, checkService: { checkEditFlowPaths: async () => { checks += 1; return { accepted: [], refused: [{ path: "/same/file", reason: "refused" }] }; } }, snapshot: () => ({ text: "text", version: "1" }) });
    return null;
  }
  try {
    await act(async () => root.render(createElement(Harness)));
    await act(async () => state.recheck());
    assert.equal(checks, 0);
    assert.equal(session.active, true);
    await act(async () => root.unmount());
    assert.equal(session.active, true);
  } finally {
    session.stop(); useCollabCoeditStore.getState().setActive(null);
    names.forEach((name, i) => { const descriptor = prior[i]; if (descriptor) Object.defineProperty(globalThis, name, descriptor); else Reflect.deleteProperty(globalThis, name); });
    dom.window.close();
  }
});

test("guest provenance and acknowledgements distinguish same paths in different workspaces", async () => {
  const {guestTouchedFileKey} = await import("../src/collab/coedit/collabCoeditStore.js");
  const store=useCollabCoeditStore.getState();
  useCollabCoeditStore.setState({guestTouched:new Map(),active:null,starting:null});
  const path="/same/file";
  store.markGuestTouched("project:a",path);
  const a=guestTouchedFileKey("project:a",path);
  const b=guestTouchedFileKey("project:b",path);
  const token=useCollabCoeditStore.getState().guestTouched.get(a)!;
  assert.ok(token);
  assert.equal(useCollabCoeditStore.getState().guestTouched.has(b),false);
  store.savedRecorded("project:b",path,token,true);
  assert.equal(useCollabCoeditStore.getState().guestTouched.get(a),token);
  store.savedRecorded("project:a",path,token,false);
  assert.equal(useCollabCoeditStore.getState().guestTouched.get(a),token);
  store.markGuestTouched("project:a",path);
  const newer=useCollabCoeditStore.getState().guestTouched.get(a)!;
  store.savedRecorded("project:a",path,token,true);
  assert.equal(useCollabCoeditStore.getState().guestTouched.get(a),newer,"late save cannot clear a newer guest-writing session");
  const session=new HostCoeditSession({openCollabDoc:async()=>true,closeCollabDoc(){},sendCollabDocMessages(){}},"other","other","file","text",()=>"guest",()=>{});
  try {
    store.setActive({workspaceKey:"project:b",path,session});
    store.savedRecorded("project:a",path,newer,true);
    assert.equal(useCollabCoeditStore.getState().guestTouched.has(a),false,"other workspace's active file must not retain A's mark");
    store.markGuestTouched("project:b",path);
    const activeToken=useCollabCoeditStore.getState().guestTouched.get(b)!;
    store.savedRecorded("project:b",path,activeToken,true);
    assert.equal(useCollabCoeditStore.getState().guestTouched.get(b),activeToken,"active co-edit preserves its own guest provenance");
  } finally {session.stop();useCollabCoeditStore.setState({active:null,guestTouched:new Map()});}
});

test("actual Yjs guest edits remain attributed through refused and accepted Host save admission", async () => {
  const {mkdtemp,writeFile,rm}=await import("node:fs/promises");
  const {checkEditFlowPaths}=await import("../../services/src/editor-completions/editFlowPaths.js");
  const {CoeditPeer,coeditFromBase64,coeditToBase64}=await import("@orvlet/shared/collab-coedit-peer");
  const {guestTouchedFileKey}=await import("../src/collab/coedit/collabCoeditStore.js");
  const {recordCheckedEdit,useEditFlowStore,shouldAutoSynthesize}=await import("../src/file-editor/editFlowStore.js");
  const root=await mkdtemp("/tmp/orvlet-group13-coedit-");
  const path=`${root}/file.ts`;
  const key="project:guest-source";
  const mark=guestTouchedFileKey(key,path);
  await writeFile(path,"base");
  useCollabCoeditStore.setState({guestTouched:new Map(),active:null,starting:null});
  let guest:InstanceType<typeof CoeditPeer> | null=null;
  const host=new HostCoeditSession({openCollabDoc:async()=>true,closeCollabDoc(){},sendCollabDocMessages(payload){guest?.receive(payload.messages.map(coeditFromBase64));}},"guest-session","guest-doc","file.ts","base",()=>"Guest",()=>{}, {onGuestEdit(){useCollabCoeditStore.getState().markGuestTouched(key,path);}});
  guest=new CoeditPeer({user:{name:"Guest",color:"#123456"},send(messages){queueMicrotask(()=>host.receive({sessionId:"guest-session",docId:"guest-doc",messages:messages.map(coeditToBase64)}));}});
  try {
    assert.equal(await host.start(),true);guest.start();
    await new Promise<void>(resolve=>setImmediate(resolve));
    guest.text.insert(0,"guest:");
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.equal(host.peer.text.toString(),"guest:base");
    const token=useCollabCoeditStore.getState().guestTouched.get(mark)!;
    assert.ok(token);
    host.stop();
    const record = () => recordCheckedEdit({service:{checkEditFlowPaths},workspaceKey:key,workspacePath:root,workspaceIdentity:key,path,previous:"base",saved:"guest:base",guest:Boolean(useCollabCoeditStore.getState().guestTouched.get(mark))});
    await rm(path);
    const refused=await record();
    useCollabCoeditStore.getState().savedRecorded(key,path,token,refused);
    assert.equal(useCollabCoeditStore.getState().guestTouched.get(mark),token);
    await writeFile(path,"guest:base");
    const recorded=await record();
    useCollabCoeditStore.getState().savedRecorded(key,path,token,recorded);
    assert.equal(useCollabCoeditStore.getState().guestTouched.has(mark),false);
    useEditFlowStore.getState().record(key,{path:`${root}/other.ts`,relativePath:"other.ts",previous:"old",saved:"own"});
    const entry=useEditFlowStore.getState().workspaces[key]!;
    assert.equal(entry.files[0]?.guest,true);
    assert.equal(useEditFlowStore.getState().workspaces[root],undefined,"path is not the identity");
    assert.equal(shouldAutoSynthesize({aiCompletions:true,allowed:true,entry}),false);
  } finally {host.stop();guest.destroy();useEditFlowStore.getState().clear(key);useCollabCoeditStore.setState({guestTouched:new Map()});await rm(root,{recursive:true,force:true});}
});

test("a guest token captured with the saved snapshot cannot acknowledge edits during a pending write", async () => {
  const {guestTouchedFileKey}=await import("../src/collab/coedit/collabCoeditStore.js");
  const {useFileEditorDraftStore}=await import("../src/lib/fileEditor.js");
  const key="project:pending-save";
  const path="/same/file.ts";
  const fileKey=guestTouchedFileKey(key,path);
  const draftKey=`${key}\0${path}`;
  useCollabCoeditStore.setState({guestTouched:new Map(),active:null});
  useFileEditorDraftStore.getState().load(draftKey,"saved",{sha256:"base",size:5,mtimeMs:1},true);
  useCollabCoeditStore.getState().markGuestTouched(key,path);
  const snapshot=useFileEditorDraftStore.getState().drafts[draftKey]!;
  const token=useCollabCoeditStore.getState().guestTouched.get(fileKey);
  let release!:()=>void;
  const write=new Promise<void>(resolve=>{release=resolve;});
  const save=(async()=>{await write;useFileEditorDraftStore.getState().markSaved(draftKey,snapshot.text,{sha256:"saved",size:5,mtimeMs:2});useCollabCoeditStore.getState().savedRecorded(key,path,token,true);})();
  try {
    useFileEditorDraftStore.getState().setText(draftKey,"saved plus new guest text");
    useCollabCoeditStore.getState().markGuestTouched(key,path);
    const newer=useCollabCoeditStore.getState().guestTouched.get(fileKey);
    release();await save;
    assert.equal(useCollabCoeditStore.getState().guestTouched.get(fileKey),newer);
    assert.equal(useFileEditorDraftStore.getState().drafts[draftKey]?.text,"saved plus new guest text");
  } finally {release();await save;useFileEditorDraftStore.getState().discard(draftKey);useCollabCoeditStore.setState({guestTouched:new Map()});}
});
