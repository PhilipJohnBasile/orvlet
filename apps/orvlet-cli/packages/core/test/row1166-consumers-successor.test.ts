import assert from "node:assert/strict";
import test, {type TestContext} from "node:test";
import {mkdtemp} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {InMemorySessionEventStore, SessionEventType} from "@orvlet/contracts";
import {AgentRuntime} from "../src/runtime/agent-runtime.js";
import type {AgentRuntimeInternal} from "../src/runtime/internal.js";
import {SqliteSessionStore} from "../../adapters/src/storage/session-store/sqlite-session-store.js";
import {createPipelineScratchpadStore} from "../src/subagent/pipeline-scratchpad-v153-row-1166.js";
import {persistStableForkCompletionBoundary} from "../src/runtime/methods/stable-fork-boundary.js";
import {forkStableConversationAtMessage, createSelectionSideConversation} from "../src/runtime/methods/session-fork.js";
import {applyCheckpointRestore, checkpointConversationEffects} from "../src/runtime/methods/checkpoint-tree.js";
import {forkWorkspaceFromCheckpoint} from "../src/runtime/methods/workspace-checkpoints.js";
import {rewindConversationToMessage} from "../src/runtime/methods/rewind-message.js";
const retained = tmpdir();
async function fixture(t:TestContext) {
  const dir=await mkdtemp(join(retained,"orvlet-row1166-consumer-sqlite-")),path=join(dir,"session.sqlite");
  let db=await SqliteSessionStore.openStartup({dbPath:path});
  await db.createSession({id:"root",projectID:"synthetic",slug:"root",directory:dir,title:"Synthetic consumer test",version:"test"} as never);
  const runtimes:AgentRuntime[]=[];
  const files=new Map<string,string>(),artifacts=new Map<string,string>();
  function runtime(){const value=new AgentRuntime("root" as never,{mcp:{enabled:false},promptProfile:"full",workingDirectory:dir} as never,{eventStore:new InMemorySessionEventStore(),sessionStore:db,modelFactory:()=>{throw Error("Models are not authorized in this source fixture");}});runtimes.push(value);return value as unknown as AgentRuntimeInternal;}
  let r=runtime();
  const scratch=()=>createPipelineScratchpadStore(db,"root" as never,{now:()=>10000})!;
  async function turn(n:number,value:string,legacyAbsent=false){
    for(const [id,role] of [[`u${n}`,"user"],[`a${n}`,"assistant"]])await db.saveMessage({id,sessionID:"root",role,agent:"test",mode:"test",parentID:role==="assistant"?`u${n}`:undefined,time:{created:n*100,...(role==="assistant"?{completed:n*100+1}:{})},path:{cwd:dir,root:dir},cost:0,tokens:{input:0,output:0,reasoning:0,cache:{read:0,write:0}}} as never);
    if (legacyAbsent) return;
    await scratch().write({key:"decision",value,writer:"actor"});
    await persistStableForkCompletionBoundary(r,{boundaryMessageId:`a${n}` as never,startMessageId:`u${n}` as never,historyRoundCount:1,traceContext:{} as never});
  }
  const effects={...checkpointConversationEffects};
  checkpointConversationEffects.cancelRemovedBranchBackgroundTasks=async()=>undefined;
  checkpointConversationEffects.rebuildConversationDerivedState=async()=>undefined;
  t.after(()=>{Object.assign(checkpointConversationEffects,effects);runtimes.forEach(value=>value.beginShutdown());db.close();});
  return {path,dir,scratch,turn,files,
    workspace: async () => {
      files.set(join(dir,"note.txt"),"after second turn");
      const uri="artifact://workspace-second";
      artifacts.set(uri,JSON.stringify({version:1,kind:"workspace_file_before_change",createdAt:new Date(200).toISOString(),toolCallId:"synthetic-call",toolName:"Write",files:[{path:"note.txt",existedBefore:true,beforeContent:"after first turn",afterContent:"after second turn",structuredPatch:[]}]}));
      r.artifactStore={readToolResultArtifact:async({uri}:{uri:string})=>({content:artifacts.get(uri)!}),writeToolResultArtifact:async({toolCallId,content}:{toolCallId:string;content:string})=>{const uri=`artifact://${toolCallId}`;artifacts.set(uri,content);return {uri};}} as never;
      r.fileSystemPort={readTextFile:async({path}:{path:string})=>({content:files.get(path)!}),writeTextFile:async({path,content}:{path:string;content:string})=>{files.set(path,content);return {bytesWritten:content.length};},removeFile:async({path}:{path:string})=>{files.delete(path);}} as never;
      const event=r.createEvent(SessionEventType.CheckpointCreated,{checkpointId:"workspace-second",messageId:"a2",targetMessageId:"a2",scope:"workspace",snapshotRef:uri,fileCount:1},{} as never);
      event.timestamp=new Date(201);event.turnId=(await db.messages({sessionID:"root" as never})).find(message=>message.info.id==="a2")!.info.anchor!.turnId;
      await r.appendEvent(event,{} as never);
    },
    replaceOwner:runtime,
    get db(){return db;},get r(){return r;},reopen:async()=>{runtimes.at(-1)!.beginShutdown();db.close();db=await SqliteSessionStore.openStartup({dbPath:path});r=runtime();r.branchGeneration=(await db.getSession("root" as never))!.revert?.branchGeneration??0;},
    apply:(checkpointId:string)=>applyCheckpointRestore.call(r,{checkpointId,mode:"conversation",traceContext:{} as never}),
    boundary:async(n:number)=>(await db.messages({sessionID:"root" as never})).find(message=>message.info.id===`a${n}`)!.info.anchor!.pipelineScratchpadBoundary!,
  };
}

test("normal reachable fork remaps retained completed boundaries and child state after cold reopen",async t=>{
 const f=await fixture(t);await f.turn(1,"first");await f.turn(2,"second");await f.scratch().write({key:"decision",value:"later live state",writer:"actor"});
 const result=await forkStableConversationAtMessage.call(f.r,{forkedSessionId:"child" as never,sourceCommandId:"synthetic-fork",goalBoundary:{kind:"none"},target:{boundaryMessageId:"a2",orderedMessageIds:["u2","a2"]},traceContext:{} as never} as never);
 assert.equal(result.forkedSessionId,"child");await f.reopen();
 const child=await f.db.messages({sessionID:"child" as never});const refs=child.flatMap(message=>message.info.anchor?.pipelineScratchpadBoundary?[message.info.anchor.pipelineScratchpadBoundary]:[]);
 assert.ok(refs.length>=3);assert.ok(refs.every(reference=>reference.ownerSessionId==="child"));
 const cold=createPipelineScratchpadStore(f.db,"child" as never)!;assert.equal((await cold.read("decision"))!.value,"second");
 const oldest=refs[0]!;await cold.restoreCheckpoint(oldest);assert.equal((await cold.read("decision"))!.value,"first");assert.equal((await f.scratch().read("decision"))!.value,"later live state");
});

test("normal checkpoint apply atomically records exact prior/target refs and redo survives reopen",async t=>{
 const f=await fixture(t);await f.turn(1,"first");await f.turn(2,"second");await f.scratch().write({key:"decision",value:"prior live state",writer:"actor"});
 const prior=await f.scratch().checkpointAt({time:Infinity}),target=await f.boundary(1);
 const applied=await f.apply("turn:U1".replace("U1","u1"));assert.equal(applied.applied,true);assert.equal((await f.scratch().read("decision"))!.value,"first");
 const rows=await f.db.sessionEntries({sessionID:"root" as never,type:"runtime/checkpoint_restore"});assert.equal(rows.length,1);const record=rows[0]!.data as {restoreId:string;conversation:{scratchpad:{prior:unknown;target:unknown}}};assert.deepEqual(record.conversation.scratchpad,{prior,target});
 await f.reopen();const redo=await f.apply(`restore:${record.restoreId}`);assert.equal(redo.applied,true);assert.equal((await f.scratch().read("decision"))!.value,"prior live state");assert.deepEqual((await f.db.getSession("root" as never))!.revert!.keptMessageIDs,["u1","a1","u2","a2"]);
});

test("SQLite failure while inserting reachable restore redo rolls back branch and scratchpad",async t=>{
 const f=await fixture(t);await f.turn(1,"first");await f.turn(2,"second");const before=await f.db.sessionEntries({sessionID:"root" as never});
 const control=new DatabaseSync(f.path);control.exec("create trigger reject_restore before insert on session_entry when NEW.type = 'runtime/checkpoint_restore' begin select raise(abort, 'injected consumer redo failure'); end");control.close();
 const result=await f.apply("turn:u1");assert.equal(result.applied,false);assert.match(result.response,/injected consumer redo failure/);assert.equal((await f.db.getSession("root" as never))!.revert,undefined);assert.deepEqual(await f.db.sessionEntries({sessionID:"root" as never}),before);assert.equal((await f.scratch().read("decision"))!.value,"second");
});

test("missing legacy reference with history is unavailable and never chooses latest or empty",async t=>{
 const f=await fixture(t);await f.turn(1,"first");await f.turn(2,"second");const messages=await f.db.messages({sessionID:"root" as never});const first=messages.find(message=>message.info.id==="a1")!.info;delete first.anchor!.pipelineScratchpadBoundary;await f.db.saveMessage(first);
 const result=await f.apply("turn:u1");assert.equal(result.applied,false);assert.match(result.response,/no exact scratchpad checkpoint/);assert.equal((await f.db.getSession("root" as never))!.revert,undefined);assert.equal((await f.scratch().read("decision"))!.value,"second");
});

test("explicit start boundary clears state atomically and redo returns to exact pre-restore state",async t=>{
 const f=await fixture(t);await f.turn(1,"first");const result=await f.apply("start");assert.equal(result.applied,true);assert.deepEqual(await f.scratch().list(),[]);const row=(await f.db.sessionEntries({sessionID:"root" as never,type:"runtime/checkpoint_restore"}))[0]!.data as {restoreId:string};await f.reopen();assert.equal((await f.apply(`restore:${row.restoreId}`)).applied,true);assert.equal((await f.scratch().read("decision"))!.value,"first");
});

test("projection failure after durable restore remains applied and redo record survives",async t=>{
 const f=await fixture(t);await f.turn(1,"first");await f.turn(2,"second");checkpointConversationEffects.rebuildConversationDerivedState=async()=>{throw Error("injected projection failure");};const result=await f.apply("turn:u1");assert.equal(result.applied,true);assert.match(result.response,/committed.*projection/);assert.equal(f.r.branchGeneration,1);await f.reopen();assert.equal((await f.scratch().read("decision"))!.value,"first");assert.equal((await f.db.sessionEntries({sessionID:"root" as never,type:"runtime/checkpoint_restore"})).length,1);
});

test("registered queue excludes actor writes through restore preparation and transaction",async t=>{
 const f=await fixture(t);await f.turn(1,"first");await f.turn(2,"second");let enter!:()=>void,release!:()=>void;const entered=new Promise<void>(resolve=>enter=resolve),gate=new Promise<void>(resolve=>release=resolve);const commit=f.db.commitConversationBranchBundle.bind(f.db);f.db.commitConversationBranchBundle=async (bundle,preparation)=>{enter();await gate;return commit(bundle,preparation);};
 const pending=f.apply("turn:u1");await entered;let writeFinished=false;const write=f.scratch().write({key:"decision",value:"queued later",writer:"actor"}).then(()=>{writeFinished=true;});await new Promise(resolve=>setImmediate(resolve));assert.equal(writeFinished,false);release();assert.equal((await pending).applied,true);await write;assert.equal((await f.scratch().read("decision"))!.value,"queued later");
});

test("reachable edit/retry rewind commits exact previous completed boundary",async t=>{
 const f=await fixture(t);await f.turn(1,"first");await f.turn(2,"second");await f.scratch().write({key:"decision",value:"later",writer:"actor"});const result=await rewindConversationToMessage.call(f.r,{events:[],targetMessageId:"a2" as never,traceContext:{} as never});assert.equal(result.keptMessageCount,2);assert.equal((await f.scratch().read("decision"))!.value,"first");assert.equal(f.r.branchGeneration,1);await f.reopen();assert.equal((await f.scratch().read("decision"))!.value,"first");
});


test("workspace writes compensate when the actual SQLite branch/redo transaction fails",async t=>{
 const f=await fixture(t);await f.turn(1,"first");await f.turn(2,"second");await f.workspace();
 const control=new DatabaseSync(f.path);control.exec("create trigger reject_workspace_restore before insert on session_entry when NEW.type = 'runtime/checkpoint_restore' begin select raise(abort, 'workspace redo failure'); end");control.close();
 const result=await applyCheckpointRestore.call(f.r,{checkpointId:"turn:u1",mode:"both",traceContext:{} as never});assert.equal(result.applied,false);assert.equal(f.files.get(join(f.dir,"note.txt")),"after second turn");assert.equal((await f.db.getSession("root" as never))!.revert,undefined);assert.equal((await f.scratch().read("decision"))!.value,"second");
});

test("workspace writes stay with the committed branch after projection failure",async t=>{
 const f=await fixture(t);await f.turn(1,"first");await f.turn(2,"second");await f.workspace();checkpointConversationEffects.rebuildConversationDerivedState=async()=>{throw Error("projection broke after commit");};
 const result=await applyCheckpointRestore.call(f.r,{checkpointId:"turn:u1",mode:"both",traceContext:{} as never});assert.equal(result.applied,true);assert.equal(f.files.get(join(f.dir,"note.txt")),"after first turn");assert.equal((await f.db.getSession("root" as never))!.revert!.branchGeneration,1);assert.equal((await f.scratch().read("decision"))!.value,"first");
});

test("owner replacement during fork preparation refuses before child transaction",async t=>{
 const f=await fixture(t);await f.turn(1,"first");const read=f.db.sessionEntries.bind(f.db);let once=true;f.db.sessionEntries=async input=>{const rows=await read(input);if(once&&input.type==="runtime/pipeline_scratchpad"){once=false;f.replaceOwner();}return rows;};
 await assert.rejects(forkStableConversationAtMessage.call(f.r,{forkedSessionId:"stale-child" as never,sourceCommandId:"stale-fork",goalBoundary:{kind:"none"},target:{boundaryMessageId:"a1",orderedMessageIds:["u1","a1"]},traceContext:{} as never} as never),/no longer current/);assert.equal(await f.db.getSession("stale-child" as never),null);
});

test("fork transaction failure leaves no child, copied messages or child scratchpad",async t=>{
 const f=await fixture(t);await f.turn(1,"first");const control=new DatabaseSync(f.path);control.exec("create trigger reject_child_scratch before insert on session_entry when NEW.session_id = 'failed-child' and NEW.type = 'runtime/pipeline_scratchpad' begin select raise(abort, 'child scratchpad failure'); end");control.close();
 await assert.rejects(forkStableConversationAtMessage.call(f.r,{forkedSessionId:"failed-child" as never,sourceCommandId:"failed-fork",goalBoundary:{kind:"none"},target:{boundaryMessageId:"a1",orderedMessageIds:["u1","a1"]},traceContext:{} as never} as never),/child scratchpad failure/);assert.equal(await f.db.getSession("failed-child" as never),null);assert.deepEqual(await f.db.messages({sessionID:"failed-child" as never}),[]);assert.deepEqual(await f.db.sessionEntries({sessionID:"failed-child" as never}),[]);
});

test("notification failure after checkpoint commit reports applied and preserves durable redo",async t=>{
 const f=await fixture(t);await f.turn(1,"first");await f.turn(2,"second");f.r.appendEvent=async()=>{throw Error("notification unavailable");};const result=await f.apply("turn:u1");assert.equal(result.applied,true);assert.match(result.response,/committed.*notification/);assert.equal((await f.db.sessionEntries({sessionID:"root" as never,type:"runtime/checkpoint_restore"})).length,1);assert.equal((await f.scratch().read("decision"))!.value,"first");
});


test("a queued registered tool write is refused when restore advances its branch",async t=>{
 const f=await fixture(t);await f.turn(1,"first");await f.turn(2,"second");let enter!:()=>void,release!:()=>void;const entered=new Promise<void>(resolve=>enter=resolve),gate=new Promise<void>(resolve=>release=resolve);const commit=f.db.commitConversationBranchBundle.bind(f.db);f.db.commitConversationBranchBundle=async (bundle,preparation)=>{enter();await gate;return commit(bundle,preparation);};
 const pending=f.apply("turn:u1");await entered;const tool=f.r.registry.get("ScratchpadWrite")!;const write=tool.handler({action:"set",key:"decision",value:"stale queued tool"},{} as never) as Promise<{status:string;text:string}>;release();assert.equal((await pending).applied,true);const result=await write;assert.equal(result.status,"failed");assert.match(result.text,/earlier conversation branch/);assert.equal((await f.scratch().read("decision"))!.value,"first");
 const fresh=await tool.handler({action:"set",key:"decision",value:"fresh branch tool"},{} as never) as {status:string};assert.equal(fresh.status,"success");
});

test("external SQLite scratchpad mutation before fork commit invalidates its guarded parent source",async t=>{
 const f=await fixture(t);await f.turn(1,"first");const commit=f.db.commitForkBundle.bind(f.db);f.db.commitForkBundle=async (bundle,preparation)=>{const other=await SqliteSessionStore.openStartup({dbPath:f.path});try{const source=(await other.sessionEntries({sessionID:"root" as never,type:"runtime/pipeline_scratchpad"})).at(-1)!;const snapshot=source.data as {revision:number;recordedAt:number;entries:unknown};await other.saveSessionEntry({...source,id:"pipeline-scratchpad:external-source",data:{...snapshot,snapshotId:"external-source",revision:snapshot.revision+1}});}finally{other.close();}return commit(bundle,preparation);};
 await assert.rejects(forkStableConversationAtMessage.call(f.r,{forkedSessionId:"external-child" as never,sourceCommandId:"external-fork",goalBoundary:{kind:"none"},target:{boundaryMessageId:"a1",orderedMessageIds:["u1","a1"]},traceContext:{} as never} as never),/source or conversation branch changed/);assert.equal(await f.db.getSession("external-child" as never),null);
});


test("selection side conversation copies no scratchpad authority",async t=>{
 const f=await fixture(t);await f.turn(1,"first");const result=await createSelectionSideConversation.call(f.r,{sourceCommandId:"selection-side",traceContext:{} as never} as never);const child=await f.db.messages({sessionID:result.forkedSessionId});assert.ok(child.length>0);assert.ok(child.every(message=>message.info.anchor?.pipelineScratchpadBoundary===undefined));assert.deepEqual(await f.db.sessionEntries({sessionID:result.forkedSessionId,type:"runtime/pipeline_scratchpad"}),[]);
});


test("legacy workspace message fork reaches atomic child remapping and workspace restore",async t=>{
 const f=await fixture(t);await f.turn(1,"first");await f.turn(2,"second");await f.workspace();
 const result=await forkWorkspaceFromCheckpoint.call(f.r,{sourceCommandId:"legacy-workspace-command",forkedSessionId:"workspace-child" as never,targetMessageId:"a1" as never,traceContext:{} as never});assert.equal(result.forkedSessionId,"workspace-child");assert.equal(f.files.get(join(f.dir,"note.txt")),"after first turn");assert.equal(result.restoredFiles.length,1);
 const child=createPipelineScratchpadStore(f.db,"workspace-child" as never)!;assert.equal((await child.read("decision"))!.value,"first");assert.equal((await f.scratch().read("decision"))!.value,"second");const copied=await f.db.messages({sessionID:"workspace-child" as never});assert.ok(copied.flatMap(message=>message.info.anchor?.pipelineScratchpadBoundary?[message.info.anchor.pipelineScratchpadBoundary]:[]).every(reference=>reference.ownerSessionId==="workspace-child"));
});

test("legacy workspace fork compensates file writes if child transaction fails",async t=>{
 const f=await fixture(t);await f.turn(1,"first");await f.turn(2,"second");await f.workspace();const control=new DatabaseSync(f.path);control.exec("create trigger reject_workspace_child before insert on session_entry when NEW.session_id = 'failed-workspace-child' and NEW.type = 'runtime/pipeline_scratchpad' begin select raise(abort, 'workspace child transaction failure'); end");control.close();
 await assert.rejects(forkWorkspaceFromCheckpoint.call(f.r,{sourceCommandId:"failed-workspace-command",forkedSessionId:"failed-workspace-child" as never,targetMessageId:"a1" as never,traceContext:{} as never}),/workspace child transaction failure/);assert.equal(f.files.get(join(f.dir,"note.txt")),"after second turn");assert.equal(await f.db.getSession("failed-workspace-child" as never),null);assert.deepEqual(await f.db.sessionEntries({sessionID:"failed-workspace-child" as never}),[]);
});

test("legacy fork missing admitted identity fails before workspace or child effects",async t=>{
 const f=await fixture(t);await f.turn(1,"first");await f.turn(2,"second");await f.workspace();await assert.rejects(forkWorkspaceFromCheckpoint.call(f.r,{forkedSessionId:"missing-command-child" as never,targetMessageId:"a1" as never,traceContext:{} as never}),/exact admitted source command identity/);assert.equal(f.files.get(join(f.dir,"note.txt")),"after second turn");assert.equal(await f.db.getSession("missing-command-child" as never),null);
});

test("legacy fork replay does not reapply workspace writes",async t=>{
 const f=await fixture(t);await f.turn(1,"first");await f.turn(2,"second");await f.workspace();const options={sourceCommandId:"replayed-workspace-command",forkedSessionId:"replayed-workspace-child" as never,targetMessageId:"a1" as never,traceContext:{} as never};await forkWorkspaceFromCheckpoint.call(f.r,options);f.files.set(join(f.dir,"note.txt"),"edited after fork commit");const replay=await forkWorkspaceFromCheckpoint.call(f.r,options);assert.equal(replay.forkedSessionId,"replayed-workspace-child");assert.equal(f.files.get(join(f.dir,"note.txt")),"edited after fork commit");assert.equal(replay.restoredFiles.length,0);
});


test("legacy explicit workspace checkpoint fork uses retained completed scratchpad boundary",async t=>{
 const f=await fixture(t);await f.turn(1,"first");await f.turn(2,"second");await f.workspace();const result=await forkWorkspaceFromCheckpoint.call(f.r,{sourceCommandId:"explicit-checkpoint-command",forkedSessionId:"checkpoint-child" as never,targetCheckpointId:"workspace-second",traceContext:{} as never});assert.equal(result.targetCheckpointId,"workspace-second");assert.equal((await createPipelineScratchpadStore(f.db,"checkpoint-child" as never)!.read("decision"))!.value,"second");const childMessages=await f.db.messages({sessionID:"checkpoint-child" as never});assert.ok(childMessages.some(message=>(message.info.metadata?.forkOrigin as {messageId?:string}|undefined)?.messageId==="a2"));assert.equal(f.files.get(join(f.dir,"note.txt")),"after first turn");
});

test("admitted runtime slash fork forwards its exact existing input identity",async t=>{
 const f=await fixture(t);await f.turn(1,"first");await f.turn(2,"second");await f.workspace();await f.r.executeRewindCommand("/fork workspace-second",{action:"fork",targetCheckpointId:"workspace-second"} as never,"slash-fork-turn" as never,{} as never,undefined,"exact-admitted-fork-input");const fact=(await f.db.sessionEntries({sessionID:"root" as never,type:"v4/command_fact"})).find(entry=>entry.id==="v4_command_fact:child:root:exact-admitted-fork-input");assert.ok(fact);const data=fact.data as {ack:{commandId:string;result:{sessionId:string}}};assert.equal(data.ack.commandId,"exact-admitted-fork-input");assert.equal((await createPipelineScratchpadStore(f.db,data.ack.result.sessionId as never)!.read("decision"))!.value,"second");
});


test("a throwing branch registry after durable restore never compensates committed workspace",async t=>{
 const f=await fixture(t);await f.turn(1,"first");await f.turn(2,"second");await f.workspace();f.r.runtimeTaskRegistry.setActiveBranchGeneration=()=>{throw Error("registry refresh failure");};const result=await applyCheckpointRestore.call(f.r,{checkpointId:"turn:u1",mode:"both",traceContext:{} as never});assert.equal(result.applied,true);assert.match(result.response,/committed/);assert.equal(f.files.get(join(f.dir,"note.txt")),"after first turn");assert.equal((await f.scratch().read("decision"))!.value,"first");assert.equal((await f.db.getSession("root" as never))!.revert!.branchGeneration,1);
});


test("legacy fork parent notification failure preserves committed child and workspace and is surfaced",async t=>{
 const f=await fixture(t);await f.turn(1,"first");await f.turn(2,"second");await f.workspace();f.r.appendEvent=async()=>{throw Error("fork notification failure");};const result=await forkWorkspaceFromCheckpoint.call(f.r,{sourceCommandId:"notification-workspace-command",forkedSessionId:"notification-workspace-child" as never,targetMessageId:"a1" as never,traceContext:{} as never});assert.match(result.response,/Fork committed.*notification failed/);assert.equal(f.files.get(join(f.dir,"note.txt")),"after first turn");assert.ok(await f.db.getSession("notification-workspace-child" as never));assert.equal((await createPipelineScratchpadStore(f.db,"notification-workspace-child" as never)!.read("decision"))!.value,"first");
});


test("registered legacy no-history restore and redo preserve absence without fabricated snapshots",async t=>{
 const f=await fixture(t);await f.turn(1,"unused",true);await f.turn(2,"unused",true);const result=await f.apply("turn:u1");assert.equal(result.applied,true);assert.deepEqual(await f.db.sessionEntries({sessionID:"root" as never,type:"runtime/pipeline_scratchpad"}),[]);const records=await f.db.sessionEntries({sessionID:"root" as never,type:"runtime/checkpoint_restore"});assert.equal(records.length,1);const record=records[0]!.data as {restoreId:string;conversation:{scratchpad?:unknown}};assert.equal(record.conversation.scratchpad,undefined);await f.reopen();assert.equal((await f.apply(`restore:${record.restoreId}`)).applied,true);assert.deepEqual(await f.db.sessionEntries({sessionID:"root" as never,type:"runtime/pipeline_scratchpad"}),[]);assert.deepEqual((await f.db.getSession("root" as never))!.revert!.keptMessageIDs,["u1","a1","u2","a2"]);
});


test("external redo insertion during workspace preparation invalidates the exact prepared restore set",async t=>{
 const f=await fixture(t);await f.turn(1,"first");await f.turn(2,"second");await f.workspace();const port=f.r.fileSystemPort!;const write=port.writeTextFile.bind(port);let once=true;port.writeTextFile=async(input,options)=>{const result=await write(input,options);if(once){once=false;const other=await SqliteSessionStore.openStartup({dbPath:f.path});try{await other.saveSessionEntry({id:"external-restore-entry",sessionID:"root" as never,type:"runtime/checkpoint_restore",touchSession:false,time:{created:500,updated:500},data:{version:1,restoreId:"external"}});}finally{other.close();}}return result;};
 const result=await applyCheckpointRestore.call(f.r,{checkpointId:"turn:u1",mode:"both",traceContext:{} as never});assert.equal(result.applied,false);assert.match(result.response,/state changed/);assert.equal((await f.db.getSession("root" as never))!.revert,undefined);assert.equal(f.files.get(join(f.dir,"note.txt")),"after second turn");assert.equal((await f.scratch().read("decision"))!.value,"second");
});


test("fork after rewind uses the retained historical boundary despite same-time later snapshots",async t=>{
 const f=await fixture(t);await f.turn(1,"first");await f.turn(2,"second");await f.apply("turn:u1");await f.scratch().write({key:"decision",value:"later after rewind",writer:"actor"});const fork=await forkStableConversationAtMessage.call(f.r,{forkedSessionId:"rewound-child" as never,sourceCommandId:"rewound-fork",goalBoundary:{kind:"none"},target:{boundaryMessageId:"a1",orderedMessageIds:["u1","a1"]},traceContext:{} as never} as never);assert.equal(fork.forkedSessionId,"rewound-child");assert.equal((await createPipelineScratchpadStore(f.db,"rewound-child" as never)!.read("decision"))!.value,"first");assert.equal((await f.scratch().read("decision"))!.value,"later after rewind");
});

test("files-only checkpoint restore leaves scratchpad and conversation branch unchanged",async t=>{
 const f=await fixture(t);await f.turn(1,"first");await f.turn(2,"second");await f.workspace();const before=await f.db.sessionEntries({sessionID:"root" as never,type:"runtime/pipeline_scratchpad"});const result=await applyCheckpointRestore.call(f.r,{checkpointId:"turn:u1",mode:"files",traceContext:{} as never});assert.equal(result.applied,true);assert.equal(result.applied&&result.conversationChanged,false);assert.equal(f.files.get(join(f.dir,"note.txt")),"after first turn");assert.equal((await f.scratch().read("decision"))!.value,"second");assert.deepEqual(await f.db.sessionEntries({sessionID:"root" as never,type:"runtime/pipeline_scratchpad"}),before);assert.equal((await f.db.getSession("root" as never))!.revert,undefined);
});


test("legacy goal compatibility remains atomic and retains child-local identities and status derivation",async t=>{
 const f=await fixture(t);await f.turn(1,"unused",true);await f.turn(2,"unused",true);const parent=await f.db.setTarget({sessionID:"root" as never,objective:"Synthetic legacy objective",status:"complete"});await forkWorkspaceFromCheckpoint.call(f.r,{sourceCommandId:"legacy-goal-command",forkedSessionId:"legacy-goal-child" as never,targetMessageId:"a1" as never,traceContext:{} as never});const child=await f.db.readTarget({sessionID:"legacy-goal-child" as never});assert.ok(child);assert.equal(child.sessionID,"legacy-goal-child");assert.notEqual(child.targetID,parent.targetID);assert.equal(child.objective,parent.objective);assert.equal(child.status,"active");assert.equal((await f.db.readTarget({sessionID:"root" as never}))!.status,"complete");
});
