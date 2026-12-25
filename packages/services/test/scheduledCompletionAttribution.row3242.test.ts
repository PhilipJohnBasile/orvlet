import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Emitter } from "@orvlet/rpc";
import { orvletSessionStateSnapshotSchema, ORVLET_PROTOCOL_NAME, ORVLET_PROTOCOL_VERSION } from "@orvlet/shared";
import { encodeTopicWireFrames, sessionsIndexTopicFrameSchema, type ConversationSnapshot, type SessionsIndexTopicWireCandidate } from "@orvlet/shared/orvlet-protocol-v4";
import type { ScheduledRunOperation } from "@orvlet/shared/scheduled-delivery";
import { SessionsIndexProjection } from "../../../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-v4/sessions-index-projection.js";
import { createOrvletTaskIndexSyncer } from "../src/orvlet-agent/orvletTaskIndexSyncer.js";
import { createOrvletTaskServiceAdapter } from "../src/orvlet-agent/orvletTaskServiceAdapter.js";
import { createScheduledTaskDeliveryMethods } from "../src/orvlet-agent/scheduledTaskDelivery.js";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import { AutomationRepo } from "../src/session/automationRepo.js";
import type { IOrvletAgentService, OrvletAgentConversationRowsRangeParams } from "../src/orvlet-agent/orvletAgent.js";
import { matchesCronRunCompletion } from "../../desktop/src/host/cronRunLifecycle.js";
import { readTrustedOrvletAgentV4Connection } from "../src/orvlet-agent/orvletAgentConnectionScope.js";
const tick=()=>new Promise<void>(resolve=>setImmediate(resolve));
const route={workspacePath:"/same/path",workspaceIdentity:"remote:original",remoteSessionId:"original-lease"};
function ownerSnapshot(phase: string, sourceCommandId: string): ConversationSnapshot {
  return {sessionId:"task",meta:{title:"Task",titleSource:"custom"},control:{phase,sessionEnded:false,activeWorks:[],lastError:null,apiRetry:null},
    config:{provider:"fixture",model:"fixture",thought:"",thoughtLevels:[],followupMode:"queue",mode:"build"},
    usage:{contextWindow:null,cumulative:{inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0}},
    rows:{window:[{kind:"turnHeader",rowId:7,createdAtSeq:42,turnId:"owner-turn",sourceCommandId,state:phase==="running"?"running":"completedSuccess",startedAt:1}],totalCount:1,firstRowId:7},
    queue:{items:[]},plan:null,subagents:{revision:0,childSessionIds:[],running:[],endedTotal:0},pendingInteractions:[],backgroundWorks:[],goal:null} as unknown as ConversationSnapshot;
}
function taskSnapshot() {
  return orvletSessionStateSnapshotSchema.parse({protocol:{name:ORVLET_PROTOCOL_NAME,version:ORVLET_PROTOCOL_VERSION},
    session:{sessionId:"task",workspace:{...route,workspaceKey:route.workspaceIdentity},sessionKind:"interactive",title:"Task",mode:"build",status:"idle",createdAt:1,updatedAt:1},
    settings:{model:{available:[]},thoughtLevel:{enabled:false,available:[]},mode:{current:"build"}},
    projection:{sessionId:"task",status:"idle",mode:"build",turnCount:0,totalTokenCount:0,contextUsed:0,contextWindow:200000,pendingPermissions:[],activeToolCalls:[],backgroundJobs:[]},
    runtime:{eventSeq:0,stateRevision:0,pendingRequestIds:[]},messages:[]});
}
test("owner projection through real syncer and adapter settles the exact frozen input without a session stream",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"row3242-completion-"));const repo=new TaskIndexRepo(join(dir,"index.sqlite"));
  const index=new Emitter<SessionsIndexTopicWireCandidate>(),config=new Emitter<never>();
  let providerEffects=0;
  const agent={onDynamicSessionsIndexFrame:()=>index.event,onDynamicWorkspaceConfigFrame:()=>config.event,
    subscribeSessionsIndexV4:async()=>({ack:{subscriptionId:"index",mode:"snapshot",logEpoch:"epoch"}}),
    subscribeWorkspaceConfigV4:async()=>({ack:{subscriptionId:"config",mode:"snapshot",logEpoch:"config-epoch"}}),
    unsubscribeSessionsIndexV4:async()=>{},unsubscribeWorkspaceConfigV4:async()=>{},listSessions:async()=>[],
    createSession:async()=>taskSnapshot(),readSession:async()=>taskSnapshot(),
    async sendConversationCommandV4(params:{envelope:{commandId:string}}){assert.equal(params.envelope.commandId,"frozen-prompt");providerEffects++;return{status:"accepted"};},
    async queryConversationCommandsV4(){return{results:[{result:{status:"accepted",reasonCode:"receipt.scheduledAccepted"}}]};},
    disposeAll(){}} as unknown as IOrvletAgentService;
  const syncer=createOrvletTaskIndexSyncer({agentService:agent,taskIndexRepo:repo});
  const service=createOrvletTaskServiceAdapter({orvletAgentService:agent,taskIndexRepo:repo,taskIndexSyncer:syncer});
  const received:unknown[]=[];const listener=service.onDynamicTaskTerminalOutcome("task")(event=>received.push(event));
  const projection=new SessionsIndexProjection(route.workspaceIdentity,"epoch");
  function deliver(phase:string,seq:number,source="frozen-prompt",subscriptionId="index"){
    projection.upsertFromConversation(ownerSnapshot(phase,source),{createdAt:1,lastActivityAt:1});
    const frame=sessionsIndexTopicFrameSchema.parse({topic:"sessions-index/"+route.workspaceIdentity,subscriptionId,fromSeq:seq,toSeq:seq,sentAt:1,
      payload:{kind:"snapshot",snapshot:projection.getSnapshot()}});
    for(const wire of encodeTopicWireFrames(frame,{deliveryKind:seq===0?"initial":"online",topic:frame.topic,subscriptionId,
      logicalFrameId:"frame-"+seq,logicalFrameOrdinal:seq+1,measurePhysicalFrameBytes:wire=>Buffer.byteLength(JSON.stringify(wire))}))index.fire(wire);
  }
  try{
    const preparedOperation={...operation,promptCommandId:"frozen-prompt"};
    await service.prepareScheduledTask(preparedOperation);await tick();await tick();
    deliver("completedSuccess",0);await tick();assert.deepEqual(received,[],"terminal baseline stays silent");
    assert.equal(await service.admitScheduledPrompt(preparedOperation),"accepted");
    assert.equal(providerEffects,1);
    deliver("running",1);deliver("completedSuccess",2,"wrong-input","stale-index");await tick();assert.equal(received.length,0);
    deliver("completedSuccess",2);await tick();assert.equal(received.length,1);
    const result=received[0] as Parameters<typeof matchesCronRunCompletion>[1]&{turnId:string;turnSequence:number};
    assert.equal(result.inputId,"frozen-prompt");assert.equal(result.turnId,"owner-turn");assert.equal(result.turnSequence,42);
    const expected={...route,taskId:"task",expectedInputId:"frozen-prompt"};
    assert.equal(matchesCronRunCompletion(expected,result),true);
    assert.equal(matchesCronRunCompletion({...expected,expectedInputId:"scheduler-run-id"},result),false);
    assert.equal(matchesCronRunCompletion({...expected,workspaceIdentity:"remote:other"},result),false);
    assert.equal(matchesCronRunCompletion({...expected,remoteSessionId:"newer-lease"},result),false);
    deliver("running",3,"failed-input");deliver("error",4,"failed-input");await tick();
    assert.equal((received[1] as {outcome:string}).outcome,"failed");
    deliver("running",5,"stopped-input");deliver("completedInterrupted",6,"stopped-input");await tick();
    assert.equal((received[2] as {outcome:string}).outcome,"stopped");
    deliver("running",7,"");deliver("completedSuccess",8,"");await tick();
    assert.equal((received[3] as {inputId?:string}).inputId,undefined,"legacy source identity is never inferred from another input");
    const corrected=projection.upsertFromConversation(ownerSnapshot("completedSuccess","corrected-source"),{createdAt:1,lastActivityAt:1});
    assert.equal(corrected.length,1,"source identity correction must not be conflated away");
  }finally{listener.dispose();service.disposeAll();syncer.disposeAll();await tick();repo.close();index.dispose();config.dispose();await rm(dir,{recursive:true,force:true});}
});

const operation:ScheduledRunOperation={operationId:"scheduler-run-id",promptCommandId:"frozen-command-id",revision:"revision",
  reservation:{...route,workspaceKey:route.workspaceIdentity,automationId:"schedule",instanceId:"instance",taskId:"task",taskReservationId:"reservation",allowCreate:false},
  prompt:"Never replay",modelSelection:{providerId:"fixture",modelId:"fixture"},contextMode:"one-continuing-task"};
test("cold terminal reconciliation reads the original frozen source with trusted existing-only history and no replay",async()=>{
  let reads=0,scopes=0;const requests:OrvletAgentConversationRowsRangeParams[]=[];
  const agent={onAgentRuntimeLifecycle(){scopes++;return{dispose(){scopes--;}};},
    async conversationRowsRangeV4(params:OrvletAgentConversationRowsRangeParams){
      assert.ok(readTrustedOrvletAgentV4Connection(params));requests.push(params);reads++;
      return {rows:reads===1?[{kind:"turnHeader",rowId:9,createdAtSeq:9,turnId:"newer",sourceCommandId:"different-input",state:"completedSuccess"}]:
        [{kind:"turnHeader",rowId:7,createdAtSeq:42,turnId:"original-turn",sourceCommandId:operation.promptCommandId,state:"completedSuccess"}],
        atSeq:50,atRevision:10,atLogEpoch:"original-epoch",hasMore:reads===1};
    },createSession(){assert.fail("recovery cannot create or resume a task");},sendConversationCommandV4(){assert.fail("recovery cannot replay a prompt");}} as unknown as IOrvletAgentService;
  const service=createScheduledTaskDeliveryMethods({agent,toMode:()=>undefined,prepared:async()=>{}});
  const result=await service.queryScheduledPromptCompletion(operation);
  assert.equal(result?.inputId,operation.promptCommandId);assert.equal(result?.turnId,"original-turn");assert.equal(result?.turnSequence,42);
  assert.equal(result?.outcome,"succeeded");assert.equal(scopes,0);assert.equal(reads,2);
  for(const request of requests){assert.equal(request.runtimePolicy,"existing-only");assert.equal(request.remoteSessionId,route.remoteSessionId);assert.equal(request.workspaceIdentity,route.workspaceIdentity);}
  assert.equal(requests[1]?.beforeRowId,9);
});
test("a changed owner epoch during cold pagination stays unresolved",async()=>{
  let reads=0;
  const agent={onAgentRuntimeLifecycle(){return{dispose(){}};},async conversationRowsRangeV4(){reads++;return{
    rows:[{kind:"turnHeader",rowId:10-reads,createdAtSeq:1,turnId:"turn",sourceCommandId:reads===1?"other":operation.promptCommandId,state:"completedSuccess"}],
    atSeq:1,atRevision:1,atLogEpoch:reads===1?"old":"new",hasMore:true};}} as unknown as IOrvletAgentService;
  const service=createScheduledTaskDeliveryMethods({agent,toMode:()=>undefined,prepared:async()=>{}});
  assert.equal(await service.queryScheduledPromptCompletion(operation),null);
});
test("delayed A terminal, heartbeat and release cannot mutate B claim; terminal outcomes are monotonic",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"row3242-claim-"));let repo=new AutomationRepo(join(dir,"index.sqlite"));
  try{
    const a=await repo.create({title:"Claim",prompt:"fixture",cronExpr:"* * * * *",recurring:true,workspacePath:dir,contextMode:"one-continuing-task"},{nextRunAt:Date.now()+100000});
    const first=await repo.runNow(a.automationId,{now:Date.now()});assert.ok(first);
    await repo.markManualRunDispatched({runId:first.run.runId,sessionId:"task",dispatchedAt:Date.now()});
    await repo.releaseManualClaim(a.automationId,a.workspaceKey,first.run.runId);
    const second=await repo.runNow(a.automationId,{now:Date.now()});assert.ok(second);
    await repo.markManualRunDispatched({runId:second.run.runId,sessionId:"task",dispatchedAt:Date.now()});
    repo.close();repo=new AutomationRepo(join(dir,"index.sqlite"));
    const reader=new DatabaseSync(join(dir,"index.sqlite"));
    const before=reader.prepare("SELECT running,claimed_at,manual_claim_run_id FROM automations WHERE automation_id=?").get(a.automationId);
    await repo.settleRunTerminalOutcome({runId:first.run.runId,automationId:a.automationId,workspaceKey:a.workspaceKey,taskId:"task",outcome:"succeeded"});
    await repo.touchManualClaim(a.automationId,a.workspaceKey,first.run.runId);
    await repo.releaseManualClaim(a.automationId,a.workspaceKey,first.run.runId);
    assert.equal(await repo.isClaimed(a.automationId),true);
    assert.deepEqual(reader.prepare("SELECT running,claimed_at,manual_claim_run_id FROM automations WHERE automation_id=?").get(a.automationId),before);
    reader.close();
    await repo.markRunOutcome(first.run.runId,"running");await repo.markRunOutcome(first.run.runId,"failed");
    assert.equal((await repo.getRun(first.run.runId))?.outcome,"succeeded");
    await assert.rejects(repo.settleRunTerminalOutcome({runId:second.run.runId,automationId:a.automationId,workspaceKey:a.workspaceKey,taskId:"other-task",outcome:"succeeded"}),/does not match/u);
    assert.equal(await repo.isClaimed(a.automationId),true);
    await repo.settleRunTerminalOutcome({runId:second.run.runId,automationId:a.automationId,workspaceKey:a.workspaceKey,taskId:"task",outcome:"stopped"});
    assert.equal(await repo.isClaimed(a.automationId),false);
  }finally{repo.close();await rm(dir,{recursive:true,force:true});}
});

test("claim migration restores only one provable legacy outstanding manual run",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"row3242-legacy-claim-")),path=join(dir,"index.sqlite");let repo=new AutomationRepo(path);
  try{
    const a=await repo.create({title:"Legacy",prompt:"fixture",cronExpr:"* * * * *",recurring:true,workspacePath:dir,contextMode:"one-continuing-task"},{nextRunAt:Date.now()+100000});
    const claim=await repo.runNow(a.automationId,{now:Date.now()});assert.ok(claim);
    await repo.markManualRunDispatched({runId:claim.run.runId,sessionId:"original-task",dispatchedAt:Date.now()});
    repo.close();
    const legacy=new DatabaseSync(path);
    legacy.exec("ALTER TABLE automations DROP COLUMN manual_claim_run_id");
    legacy.prepare("DELETE FROM tasks_schema_migration WHERE id=?").run("0024_automation_manual_claim_owner");legacy.close();
    repo=new AutomationRepo(path);
    await repo.settleRunTerminalOutcome({runId:claim.run.runId,automationId:a.automationId,workspaceKey:a.workspaceKey,taskId:"original-task",outcome:"succeeded"});
    assert.equal(await repo.isClaimed(a.automationId),false,"the restored exact run can release its own claim");
    assert.equal((await repo.getRun(claim.run.runId))?.outcome,"succeeded");
  }finally{repo.close();await rm(dir,{recursive:true,force:true});}
});

for(const outcome of ["succeeded","failed","stopped"] as const) test(`terminal ${outcome} before dispatched accounting survives late running and duplicate accounting`,async()=>{
  const dir=await mkdtemp(join(tmpdir(),"row3242-before-accounting-"));const repo=new AutomationRepo(join(dir,"index.sqlite"));
  try{
    const automation=await repo.create({title:"Fast terminal",prompt:"fixture",cronExpr:"* * * * *",recurring:true,workspacePath:dir,contextMode:"one-continuing-task"},{nextRunAt:Date.now()+100000});
    const claim=await repo.runNow(automation.automationId,{now:Date.now()});assert.ok(claim);
    const saved=await repo.reserveContextOperation({automationId:automation.automationId,operationId:claim.run.runId,revision:automation.contextRevision!,workspaceKey:automation.workspaceKey,prompt:"fixture",modelSelection:{providerId:"fixture",modelId:"fixture"}});
    await repo.authorizeContextOperation(claim.run.runId);await repo.settleContextOperation(claim.run.runId,"accepted");
    assert.equal((await repo.getRun(claim.run.runId))?.dispatchStatus,"claimed");
    await repo.settleRunTerminalOutcome({runId:claim.run.runId,automationId:automation.automationId,workspaceKey:automation.workspaceKey,taskId:saved.operation.reservation.taskId,outcome,error:outcome === "failed" ? "original-terminal-error" : undefined});
    await repo.markRunOutcome(claim.run.runId,"running");
    assert.equal(await repo.markManualRunDispatched({runId:claim.run.runId,sessionId:saved.operation.reservation.taskId,dispatchedAt:Date.now()}),true);
    assert.equal(await repo.markManualRunDispatched({runId:claim.run.runId,sessionId:saved.operation.reservation.taskId,dispatchedAt:Date.now()}),false);
    await repo.markRunDispatch({runId:claim.run.runId,dispatchStatus:"dispatched"});
    await repo.upsertRunClaimed({runId:claim.run.runId,automationId:automation.automationId,workspaceKey:automation.workspaceKey,scheduledAt:claim.run.scheduledAt ?? null,trigger:"manual"});
    assert.equal((await repo.getRun(claim.run.runId))?.outcome,outcome);
    assert.equal((await repo.getRun(claim.run.runId))?.dispatchStatus,"dispatched");
    if(outcome === "failed") assert.equal((await repo.getRun(claim.run.runId))?.error,"original-terminal-error");
    assert.equal((await repo.get(automation.automationId))?.runCount,1);assert.equal(await repo.isClaimed(automation.automationId),false);
  }finally{repo.close();await rm(dir,{recursive:true,force:true});}
});
