import assert from "node:assert/strict";
import test, {type TestContext} from "node:test";
import {mkdtemp} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import type {ForkCommitBundle, SessionEntryInfo} from "@orvlet/contracts";
import {SqliteSessionStore} from "../src/storage/session-store/sqlite-session-store.js";

const busy = /Session storage connection is busy/;
function latch() {let resolve!:()=>void;const promise=new Promise<void>(r=>{resolve=r;});return {promise,resolve};}
async function fixture(t:TestContext, fail=false) {
 const directory=await mkdtemp(join(tmpdir(),"orvlet-row1166-connection-admission-"));const path=join(directory,"session.sqlite");
 let db=await SqliteSessionStore.openStartup({dbPath:path,...(fail?{forkCommitFaultAt:"beforeCommit" as const}:{})});
 for(const id of ["root","unrelated"])await db.createSession({id,projectID:"synthetic",slug:id,directory,title:"Synthetic admission test",version:"test"} as never);
 t.after(()=>db.close());
 const entry=(id:string):SessionEntryInfo=>({id,sessionID:"unrelated" as never,type:"synthetic/admission" as never,time:{created:1,updated:1},data:{value:id}});
 const bundle=(id="child",command="command"):ForkCommitBundle=>({child:{id,parentID:"root",projectID:"synthetic",slug:id,directory,title:"Synthetic fork",version:"test"} as never,messages:[],entries:[],commandFact:{parentSessionId:"root",sourceCommandId:command,ack:{commandId:command,result:{type:"forkAssistant",sessionId:id}} as never,metadata:{} as never}});
 return {get db(){return db;},entry,bundle,reopen:async()=>{db.close();db=await SqliteSessionStore.openStartup({dbPath:path});}};
}

test("same instance unrelated write refuses during suspended preparation and compensation; accepted rows survive rollback and reopen",async t=>{
 const f=await fixture(t,true);await f.db.saveSessionEntry(f.entry("accepted-before"));
 const prepared=latch(),continuePrepare=latch(),compensating=latch(),continueCompensation=latch();let file="prior";
 const result=f.db.commitForkBundle(f.bundle(),{prepare:async()=>{file="prepared";prepared.resolve();await continuePrepare.promise;},rollback:async()=>{compensating.resolve();await continueCompensation.promise;file="prior";}});
 const failure=assert.rejects(result,/injected fork commit fault: beforeCommit/);
 await prepared.promise;await assert.rejects(f.db.saveSessionEntry(f.entry("refused-preparation")),busy);
 continuePrepare.resolve();await compensating.promise;await assert.rejects(f.db.saveSessionEntry(f.entry("refused-compensation")),busy);assert.throws(()=>f.db.close(),busy);
 continueCompensation.resolve();await failure;assert.equal(file,"prior");
 await f.db.saveSessionEntry(f.entry("accepted-after"));await f.reopen();
 assert.deepEqual((await f.db.sessionEntries({sessionID:"unrelated" as never})).map(e=>e.id),["accepted-before","accepted-after"]);
 assert.equal(await f.db.getSession("child" as never),null);assert.deepEqual(await f.db.sessionEntries({sessionID:"root" as never,type:"v4/command_fact"}),[]);
});

test("same instance other public writes and an already acquired journal handle cannot enter a suspended fork",async t=>{
 const f=await fixture(t,true),journal=f.db.workflowJournalStore();const entered=latch(),release=latch();
 const result=f.db.commitForkBundle(f.bundle(),{prepare:async()=>{entered.resolve();await release.promise;},rollback:async()=>undefined});const failure=assert.rejects(result,/injected fork/);
 await entered.promise;
 await assert.rejects(f.db.saveMessage({id:"other-message",sessionID:"unrelated",role:"user",time:{created:1}} as never),busy);
 await assert.rejects(f.db.updateTodos({sessionID:"unrelated" as never,todos:[]}),busy);
 await assert.rejects(f.db.setRevert({sessionID:"unrelated" as never,revert:{messageID:"other-message" as never}}),busy);
 assert.throws(()=>f.db.saveProjectPermissionMode({projectID:"synthetic" as never,mode:"read-only" as never}),busy);
 assert.throws(()=>journal.createRun({runId:"other-run",parentSessionId:"unrelated",args:{},caps:{maxConcurrency:1},spentTokens:0,status:"running"} as never),busy);
 await assert.rejects(f.db.getSession("unrelated" as never),busy);
 release.resolve();await failure;
 journal.createRun({runId:"accepted-run",parentSessionId:"unrelated",args:{},caps:{maxConcurrency:1},spentTokens:0,status:"running"} as never);
 assert.equal(journal.getRun("other-run"),undefined);assert.equal(journal.getRun("accepted-run")!.runId,"accepted-run");
 assert.equal((await f.db.messages({sessionID:"unrelated" as never})).length,0);assert.equal((await f.db.getSession("unrelated" as never))!.revert,undefined);
});

test("an ordinary same-instance operation already in flight prevents fork effects and retains its acknowledged write",async t=>{
 const f=await fixture(t);let effects=0;
 const write=f.db.saveSessionEntry(f.entry("in-flight-accepted"));
 await assert.rejects(f.db.commitForkBundle(f.bundle(),{prepare:async()=>{effects++;},rollback:async()=>undefined}),busy);
 await write;assert.equal(effects,0);assert.equal((await f.db.sessionEntries({sessionID:"unrelated" as never}))[0].id,"in-flight-accepted");
 assert.equal((await f.db.commitForkBundle(f.bundle())).commitDisposition,"committed");await f.reopen();assert.equal((await f.db.sessionEntries({sessionID:"unrelated" as never}))[0].id,"in-flight-accepted");
});

test("preparation exception and compensation exception roll back and naturally release connection admission",async t=>{
 const f=await fixture(t);const entered=latch(),release=latch();
 const result=f.db.commitForkBundle(f.bundle(),{prepare:async()=>{throw Error("preparation failed");},rollback:async()=>{entered.resolve();await release.promise;throw Error("compensation failed");}});
 const failure=assert.rejects(result,(error:unknown)=>{assert(error instanceof AggregateError);assert.match(String(error.errors[0]),/preparation failed/);assert.match(String(error.errors[1]),/compensation failed/);return true;});
 await entered.promise;await assert.rejects(f.db.saveSessionEntry(f.entry("refused-failed-compensation")),busy);release.resolve();await failure;
 await f.db.saveSessionEntry(f.entry("accepted-after-compensation-error"));assert.equal(await f.db.getSession("child" as never),null);assert.equal((await f.db.commitForkBundle(f.bundle())).commitDisposition,"committed");
});

test("bounded preparation signal abort retains admission until effects and compensation settle, then releases it",async t=>{
 const f=await fixture(t),realTimeout=AbortSignal.timeout.bind(AbortSignal);t.mock.method(AbortSignal,"timeout",()=>realTimeout(5));const entered=latch(),compensating=latch(),release=latch();let restored=false;
 const result=f.db.commitForkBundle(f.bundle(),{prepare:async signal=>{entered.resolve();await new Promise<void>(resolve=>signal.addEventListener("abort",()=>resolve(),{once:true}));signal.throwIfAborted();},rollback:async()=>{compensating.resolve();await release.promise;restored=true;}});
 const failure=assert.rejects(result,/TimeoutError|timed out/);await entered.promise;await assert.rejects(f.db.saveSessionEntry(f.entry("refused-before-timeout")),busy);
 const keepAlive=setTimeout(()=>undefined,30);await compensating.promise;clearTimeout(keepAlive);await assert.rejects(f.db.saveSessionEntry(f.entry("refused-abort-compensation")),busy);release.resolve();await failure;
 assert(restored);await f.db.saveSessionEntry(f.entry("accepted-after-timeout"));await f.reopen();assert.equal(await f.db.getSession("child" as never),null);assert.equal((await f.db.sessionEntries({sessionID:"unrelated" as never}))[0].id,"accepted-after-timeout");
});

test("same-instance competing fork refuses before effects; committed replay releases admission without workspace callbacks",async t=>{
 const f=await fixture(t),entered=latch(),release=latch();let duplicateEffects=0;
 const first=f.db.commitForkBundle(f.bundle(),{prepare:async()=>{entered.resolve();await release.promise;},rollback:async()=>{throw Error("Success must not compensate");}});
 await entered.promise;await assert.rejects(f.db.commitForkBundle(f.bundle("other-child","other-command"),{prepare:async()=>{duplicateEffects++;},rollback:async()=>undefined}),busy);release.resolve();assert.equal((await first).commitDisposition,"committed");
 const replay=await f.db.commitForkBundle(f.bundle("ignored-child"),{prepare:async()=>{duplicateEffects++;},rollback:async()=>{throw Error("Replay must not compensate");}});assert.equal(replay.commitDisposition,"replayed");assert.equal(replay.id,"child");assert.equal(duplicateEffects,0);await f.db.saveSessionEntry(f.entry("accepted-after-replay"));assert.equal(await f.db.getSession("other-child" as never),null);
});
