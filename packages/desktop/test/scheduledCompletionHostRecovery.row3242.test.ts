// Executes the actual Host tracking/recovery functions with real SQLite and an inert owner query.
// No Electron, provider, agent binary or child process is launched.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { Emitter } from "@orvlet/rpc";
import { AutomationRepo } from "@orvlet/services/session/automationRepo";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import * as lifecycle from "../src/host/cronRunLifecycle.js";
import { createScheduledTaskDeliveryMethods } from "../../services/src/orvlet-agent/scheduledTaskDelivery.js";
import type { IOrvletAgentService } from "../../services/src/orvlet-agent/orvletAgent.js";
import type { OrvletTaskTerminalOutcome } from "../../services/src/session/orvletTaskService.js";

test("actual cold Host recovery settles the saved accepted input once, without prompt replay or historical index events",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"row3242-host-cold-")),path=join(dir,"tasks.sqlite");let repo=new AutomationRepo(path);
  const terminal=new Emitter<OrvletTaskTerminalOutcome>();const warnings:unknown[]=[];let reads=0,liveListeners=0;
  const activities:boolean[]=[];const subscriptions=new Map<string,{dispose():void}>();
  try{
    const automation=await repo.create({title:"Cold",prompt:"original",cronExpr:"* * * * *",recurring:true,workspacePath:dir,contextMode:"one-continuing-task"},{nextRunAt:Date.now()+100000});
    const claim=await repo.runNow(automation.automationId,{now:Date.now()});assert.ok(claim);
    const saved=await repo.reserveContextOperation({automationId:automation.automationId,operationId:claim.run.runId,revision:automation.contextRevision!,workspaceKey:automation.workspaceKey,prompt:"original",modelSelection:{providerId:"fixture",modelId:"fixture"}});
    await repo.authorizeContextOperation(claim.run.runId);await repo.settleContextOperation(claim.run.runId,"accepted");
    await repo.markManualRunDispatched({runId:claim.run.runId,sessionId:saved.operation.reservation.taskId,dispatchedAt:Date.now()});
    repo.close();
    // A historical valid operation can carry a different frozen prompt command ID from its run ID.
    const db=new DatabaseSync(path);const frozen={...saved.operation,promptCommandId:"persisted-distinct-command"};
    db.prepare("UPDATE automation_context_operations SET operation_json=? WHERE operation_id=?").run(JSON.stringify(frozen),claim.run.runId);db.close();
    repo=new AutomationRepo(path);
    const agent={onAgentRuntimeLifecycle(){return{dispose(){}};},async conversationRowsRangeV4(input:{sessionId:string;runtimePolicy?:string}){
      reads++;assert.equal(liveListeners,1,"the live listener is installed before querying durable terminal state");assert.equal(input.runtimePolicy,"existing-only");
      return{rows:[{kind:"turnHeader",rowId:7,createdAtSeq:42,turnId:"persisted-turn",sourceCommandId:frozen.promptCommandId,state:"completedSuccess"}],atSeq:50,atRevision:10,atLogEpoch:"persisted-epoch",hasMore:false};
    },createSession(){assert.fail("cold recovery cannot create or resume");},sendConversationCommandV4(){assert.fail("cold recovery cannot submit");}} as unknown as IOrvletAgentService;
    const delivery=createScheduledTaskDeliveryMethods({agent,toMode:()=>undefined,prepared:async()=>{}});
    const service={...delivery,onDynamicTaskTerminalOutcome:()=> (listener:(result:OrvletTaskTerminalOutcome)=>void)=>{
      liveListeners++;const d=terminal.event(listener);return{dispose(){liveListeners--;d.dispose();}};
    },setTaskUnread:async()=>{}};
    const source=await readFile(new URL("../src/host/index.ts",import.meta.url),"utf8");
    const begin=source.indexOf("function cronRunSubscriptionKey("),end=source.indexOf("/** A session the bot",begin);
    assert.ok(begin>0&&end>begin);
    const compiled=ts.transpileModule(source.slice(begin,end)+"\nexports.reconcile=reconcileOutstandingCronContextRuns;",{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
    const exports:{reconcile?:()=>Promise<void>}={};
    runInNewContext(compiled,{exports,...lifecycle,activeServices:{},hasDisposedHostResources:false,cronAutomationRepo:repo,cronRunSubscriptions:subscriptions,
      postCronRunActivity:(_:string,active:boolean)=>activities.push(active),IOrvletTaskService:"task-service",
      resolveAutomationTargetServices:(route:{workspacePath:string})=>{assert.equal(route.workspacePath,dir);return{getOptional:()=>service};},
      windowRemoteConnectionRegistry:{getSession:()=>undefined},isRemoteWorkspaceIdentity,
      logger:{warn:(...args:unknown[])=>warnings.push(args),info(){}},setInterval,clearInterval,setTimeout,clearTimeout});
    await exports.reconcile!();
    for(let i=0;i<100&&(await repo.getRun(claim.run.runId))?.outcome!=="succeeded";i++)await new Promise(resolve=>setTimeout(resolve,2));
    assert.equal((await repo.getRun(claim.run.runId))?.outcome,"succeeded");assert.equal(await repo.isClaimed(automation.automationId),false);
    assert.equal((await repo.get(automation.automationId))?.runCount,1);assert.equal(liveListeners,0);assert.equal(subscriptions.size,0);
    await exports.reconcile!();assert.equal(reads,1,"settled runs are not reconciled twice");assert.equal(warnings.length,0);assert.deepEqual(activities,[true,false]);
  }finally{for(const d of subscriptions.values())d.dispose();terminal.dispose();repo.close();await rm(dir,{recursive:true,force:true});}
});
