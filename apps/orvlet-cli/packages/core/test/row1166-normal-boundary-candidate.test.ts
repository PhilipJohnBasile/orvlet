import assert from "node:assert/strict";
import test from "node:test";
import { InMemorySessionEventStore, type SessionStorePort, type SessionInfo, type SessionEntryInfo, type MessageWithParts } from "@orvlet/contracts";
import { AgentRuntime } from "../src/runtime/agent-runtime.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import { persistStableForkCompletionBoundary } from "../src/runtime/methods/stable-fork-boundary.js";
import { createPipelineScratchpadStore } from "../src/subagent/pipeline-scratchpad-v153-row-1166.js";
function fixture(options: Record<string, unknown> = {}) {
  const sessions = new Map<string, SessionInfo>(); const entries: SessionEntryInfo[] = [];
  const messages: MessageWithParts[] = [
    {info:{id:"u" as never,sessionID:"root" as never,role:"user",agent:"test",time:{created:1}},parts:[]},
    {info:{id:"a" as never,sessionID:"root" as never,role:"assistant",parentID:"u" as never,mode:"test",agent:"test",path:{cwd:"/private/tmp/test",root:"/private/tmp/test"},cost:0,tokens:{input:0,output:0,reasoning:0,cache:{read:0,write:0}},time:{created:2,completed:3}},parts:[]},
  ] as MessageWithParts[];
  const store = {
    getSession: async (id: string) => sessions.get(id) ?? null,
    messages: async () => structuredClone(messages),
    saveMessage: async (info: MessageWithParts["info"]) => { messages.find(m => m.info.id === info.id)!.info = structuredClone(info); },
    sessionEntries: async ({sessionID,type}: {sessionID:string;type?:string}) => structuredClone(entries.filter(e => e.sessionID === sessionID && (!type || e.type === type))),
    saveSessionEntry: async (entry: SessionEntryInfo) => { entries.push(structuredClone(entry)); },
  } as unknown as SessionStorePort;
  const runtimes: AgentRuntime[] = [];
  function runtime(id = "root", extra: Record<string, unknown> = {}) {
    const config = {mcp:{enabled:false},promptProfile:"full",...options,...extra};
    sessions.set(id,{id,parentID:extra.parentSessionId,taskType:extra.taskType??"interactive"} as SessionInfo);
    const r = new AgentRuntime(id as never,config as never,{eventStore:new InMemorySessionEventStore(),sessionStore:store,modelFactory:()=>{throw Error("No model invocation authorized");}});
    runtimes.push(r); return r as unknown as AgentRuntimeInternal;
  }
  async function boundary(r:AgentRuntimeInternal){await persistStableForkCompletionBoundary(r,{boundaryMessageId:"a" as never,startMessageId:"u" as never,historyRoundCount:1,traceContext:{} as never});return messages[1]!.info.anchor?.pipelineScratchpadBoundary;}
  return {store,entries,messages,runtime,boundary,close:()=>runtimes.forEach(r=>r.beginShutdown())};
}
test("normal completed-turn seam captures explicit empty state without storing values in anchor",async t=>{const f=fixture();t.after(f.close);const r=f.runtime();const ref=await f.boundary(r);assert.deepEqual(ref,{version:1,ownerSessionId:"root",snapshotId:null,revision:0});assert.equal(f.entries.length,0);assert.deepEqual(f.messages[1]!.info.anchor?.orderedMessageIds,["u","a"]);});
test("exact completed boundary stays immutable across later same-time writes and restore",async t=>{const f=fixture();t.after(f.close);const r=f.runtime();const s=createPipelineScratchpadStore(f.store,"root" as never,{now:()=>500})!;await s.write({key:"decision",value:"early",writer:"actor"});const ref=await f.boundary(r);await s.write({key:"decision",value:"late",writer:"actor"});assert.equal(ref?.revision,1);await s.restoreCheckpoint(ref);assert.equal((await s.read("decision"))?.value,"early");assert.equal(JSON.stringify(ref).includes("decision"),false);});
test("write-only tool profile still captures internal maintenance reference",async t=>{const f=fixture({toolAllowlist:["ScratchpadWrite"]});t.after(f.close);const r=f.runtime();assert.equal(r.registry.has("ScratchpadRead"),false);assert.equal((await f.boundary(r))?.ownerSessionId,"root");});
test("child boundary and temporary tasks never acquire independent scratchpad metadata",async t=>{const f=fixture();t.after(f.close);f.runtime();const child=f.runtime("child",{parentSessionId:"root",taskType:"subagent_child"});f.messages.forEach(m=>{m.info.sessionID="child" as never;});assert.equal(await f.boundary(child),undefined);const tmp=fixture({ephemeral:true});t.after(tmp.close);assert.equal(await tmp.boundary(tmp.runtime()),undefined);});
test("owner replacement refuses boundary publication",async t=>{const f=fixture();t.after(f.close);const old=f.runtime();f.runtime();await assert.rejects(f.boundary(old),/no longer owns/);assert.equal(f.messages[1]!.info.anchor,undefined);});
test("branch change during storage read refuses before anchor write",async t=>{const f=fixture();t.after(f.close);const r=f.runtime();const read=f.store.sessionEntries!;f.store.sessionEntries=async input=>{const result=await read(input);r.branchGeneration++;return result;};await assert.rejects(f.boundary(r),/earlier conversation branch/);assert.equal(f.messages[1]!.info.anchor,undefined);});
test("missing completed transcript segment leaves legacy metadata absent",async t=>{const f=fixture();t.after(f.close);const r=f.runtime();delete (f.messages[1]!.info as {time:{completed?:number}}).time.completed;assert.equal(await f.boundary(r),undefined);assert.equal(f.messages[1]!.info.anchor,undefined);});

test("anchor persistence failure prevents completed boundary acceptance",async t=>{const f=fixture();t.after(f.close);const r=f.runtime();f.store.saveMessage=async()=>{throw Error("injected anchor write failure");};await assert.rejects(f.boundary(r),/anchor write failure/);assert.equal(f.messages[1]!.info.anchor,undefined);assert.equal(f.entries.length,0);});

test("branch change during preceding goal read cannot capture a new branch for old messages",async t=>{const f=fixture();t.after(f.close);const r=f.runtime();f.store.readTarget=async()=>{r.branchGeneration++;return null;};await assert.rejects(f.boundary(r),/earlier conversation branch/);assert.equal(f.messages[1]!.info.anchor,undefined);});

test("queued actor write after boundary capture cannot change its exact snapshot",async t=>{const f=fixture();t.after(f.close);const r=f.runtime();const s=createPipelineScratchpadStore(f.store,"root" as never,{now:()=>700})!;await s.write({key:"decision",value:"before",writer:"actor-a"});let enter!:()=>void,release!:()=>void;const entered=new Promise<void>(resolve=>{enter=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});const read=f.store.sessionEntries!;let blocked=false;f.store.sessionEntries=async input=>{const result=await read(input);if(!blocked){blocked=true;enter();await gate;}return result;};const pending=f.boundary(r);await entered;const later=s.write({key:"decision",value:"after",writer:"actor-b"});release();const ref=await pending;await later;assert.equal(ref!.revision,1);assert.equal((await s.read("decision"))!.value,"after");await s.restoreCheckpoint(ref);assert.equal((await s.read("decision"))!.value,"before");});
