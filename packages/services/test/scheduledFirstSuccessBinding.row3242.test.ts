import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { AutomationRepo } from "../src/session/automationRepo.js";

async function fixture(t: import("node:test").TestContext, mode: "one-continuing-task" | "fresh-provider-session-every-run-in-one-task" = "one-continuing-task") {
  const dir=await mkdtemp(join(tmpdir(),"row3242-first-success-"));
  const repo=new AutomationRepo(join(dir,"index.sqlite"));
  t.after(async()=>{repo.close();await rm(dir,{recursive:true,force:true});});
  const automation=await repo.create({title:"First success",prompt:"fixture",cronExpr:"* * * * *",recurring:true,
    workspacePath:dir,contextMode:mode},{nextRunAt:Date.now()+100000});
  async function admit() {
    const claim=await repo.runNow(automation.automationId,{now:Date.now()});assert.ok(claim);
    const saved=await repo.reserveContextOperation({automationId:automation.automationId,operationId:claim.run.runId,
      revision:automation.contextRevision!,workspaceKey:automation.workspaceKey,prompt:"fixture",
      modelSelection:{providerId:"fixture",modelId:"fixture"}});
    await repo.authorizeContextOperation(claim.run.runId);
    await repo.settleContextOperation(claim.run.runId,"accepted");
    return saved.operation;
  }
  async function legacyParallel(first: Awaited<ReturnType<typeof admit>>) {
    const claim=await repo.runNow(automation.automationId,{now:Date.now()});assert.ok(claim);
    const operation={...first,operationId:claim.run.runId,promptCommandId:claim.run.runId};
    const db=new DatabaseSync(join(dir,"index.sqlite"));
    try{
      db.prepare("INSERT INTO automation_context_operations(operation_id,automation_id,instance_id,phase,operation_json,updated_at) VALUES(?,?,?,?,?,?)")
        .run(operation.operationId,automation.automationId,first.reservation.instanceId,"admitting",JSON.stringify(operation),Date.now());
      db.prepare("UPDATE automations SET context_operation_id=? WHERE automation_id=?").run(operation.operationId,automation.automationId);
    }finally{db.close();}
    return operation;
  }
  return {repo,automation,admit,legacyParallel};
}

test("accepted admission before execution remains provisional and durable",async(t)=>{
  const {repo,automation,admit}=await fixture(t),op=await admit();
  assert.equal((await repo.get(automation.automationId))?.targetTaskId,undefined);
  assert.equal((await repo.getContextOperation(op.operationId))?.phase,"accepted");
  assert.equal((await repo.pendingContextOperation(automation.automationId))?.operation.reservation.taskId,op.reservation.taskId);
});

for(const mode of ["one-continuing-task","fresh-provider-session-every-run-in-one-task"] as const) for(const outcome of ["failed","stopped"] as const) test(`${mode}: first ${outcome} rotates provisional identity; only later success binds`,async(t)=>{
  const {repo,automation,admit}=await fixture(t,mode),first=await admit();
  await repo.markManualRunDispatched({runId:first.operationId,sessionId:first.reservation.taskId,dispatchedAt:Date.now()});
  await repo.settleRunTerminalOutcome({runId:first.operationId,automationId:automation.automationId,
    workspaceKey:automation.workspaceKey,taskId:first.reservation.taskId,outcome});
  assert.equal((await repo.get(automation.automationId))?.targetTaskId,undefined);
  const second=await admit();assert.notEqual(second.reservation.taskId,first.reservation.taskId);
  await repo.settleRunTerminalOutcome({runId:second.operationId,automationId:automation.automationId,
    workspaceKey:automation.workspaceKey,taskId:second.reservation.taskId,outcome:"succeeded"});
  assert.equal((await repo.get(automation.automationId))?.targetTaskId,second.reservation.taskId);
  // Terminal state is immutable: a late success for the failed/stopped first run cannot bind it.
  await repo.settleRunTerminalOutcome({runId:first.operationId,automationId:automation.automationId,
    workspaceKey:automation.workspaceKey,taskId:first.reservation.taskId,outcome:"succeeded"});
  assert.equal((await repo.get(automation.automationId))?.targetTaskId,second.reservation.taskId);
  await repo.markManualRunDispatched({runId:second.operationId,sessionId:second.reservation.taskId,dispatchedAt:Date.now()});
  const third=await admit();assert.equal(third.reservation.taskId,second.reservation.taskId);
  assert.equal(third.reservation.allowCreate,false);
});

test("success binds atomically before dispatch accounting, duplicate terminal cannot release a newer claim",async(t)=>{
  const {repo,automation,admit}=await fixture(t),first=await admit();
  const finish=()=>repo.settleRunTerminalOutcome({runId:first.operationId,automationId:automation.automationId,
    workspaceKey:automation.workspaceKey,taskId:first.reservation.taskId,outcome:"succeeded"});
  await Promise.all([finish(),finish()]);
  assert.equal((await repo.get(automation.automationId))?.targetTaskId,first.reservation.taskId);
  assert.equal((await repo.getRun(first.operationId))?.outcome,"succeeded");
  await repo.markManualRunDispatched({runId:first.operationId,sessionId:first.reservation.taskId,dispatchedAt:Date.now()});
  const second=await admit();await finish();assert.equal(await repo.isClaimed(automation.automationId),true);
  assert.equal(second.reservation.taskId,first.reservation.taskId);
});

test("foreign task and stale revision cannot bind the successful run",async(t)=>{
  const {repo,automation,admit}=await fixture(t),op=await admit();
  await assert.rejects(repo.settleRunTerminalOutcome({runId:op.operationId,automationId:automation.automationId,
    workspaceKey:automation.workspaceKey,taskId:"foreign",outcome:"succeeded"}),/does not match/);
  assert.equal((await repo.get(automation.automationId))?.targetTaskId,undefined);
  await repo.update(automation.automationId,{prompt:"new intent"});
  await repo.settleRunTerminalOutcome({runId:op.operationId,automationId:automation.automationId,
    workspaceKey:automation.workspaceKey,taskId:op.reservation.taskId,outcome:"succeeded"});
  assert.equal((await repo.get(automation.automationId))?.targetTaskId,undefined);
});

for(const mode of ["one-continuing-task","fresh-provider-session-every-run-in-one-task"] as const) test(`${mode}: explicit target survives a failed run`,async(t)=>{
  const {repo,automation}=await fixture(t);
  const bound=await repo.create({title:"Explicit",prompt:"fixture",cronExpr:"* * * * *",recurring:true,workspacePath:automation.workspacePath,
    contextMode:mode,targetTaskId:"explicit-task"},{nextRunAt:Date.now()+100000});
  const claim=await repo.runNow(bound.automationId,{now:Date.now()});assert.ok(claim);
  const saved=await repo.reserveContextOperation({automationId:bound.automationId,operationId:claim.run.runId,revision:bound.contextRevision!,
    workspaceKey:bound.workspaceKey,prompt:"fixture",modelSelection:{providerId:"fixture",modelId:"fixture"}});
  await repo.authorizeContextOperation(claim.run.runId);await repo.settleContextOperation(claim.run.runId,"accepted");
  await repo.settleRunTerminalOutcome({runId:claim.run.runId,automationId:bound.automationId,workspaceKey:bound.workspaceKey,
    taskId:saved.operation.reservation.taskId,outcome:"failed"});
  assert.equal((await repo.get(bound.automationId))?.targetTaskId,"explicit-task");
});

test("earlier failure preserves another admitted provisional run and its later success",async(t)=>{
  const {repo,automation,admit,legacyParallel}=await fixture(t),first=await admit();
  await repo.markManualRunDispatched({runId:first.operationId,sessionId:first.reservation.taskId,dispatchedAt:Date.now()});
  await repo.releaseManualClaim(automation.automationId,automation.workspaceKey,first.operationId);
  const second=await legacyParallel(first);await repo.settleContextOperation(second.operationId,"accepted");
  assert.equal(second.reservation.taskId,first.reservation.taskId);
  await repo.settleRunTerminalOutcome({runId:first.operationId,automationId:automation.automationId,workspaceKey:automation.workspaceKey,taskId:first.reservation.taskId,outcome:"failed"});
  assert.equal((await repo.pendingContextOperation(automation.automationId))?.operation.operationId,second.operationId);
  assert.equal((await repo.get(automation.automationId))?.targetTaskId,undefined);
  await repo.settleRunTerminalOutcome({runId:second.operationId,automationId:automation.automationId,workspaceKey:automation.workspaceKey,taskId:second.reservation.taskId,outcome:"succeeded"});
  assert.equal((await repo.get(automation.automationId))?.targetTaskId,second.reservation.taskId);
});

for(const outcome of ["succeeded","failed","stopped"] as const) test(`terminal ${outcome} before acceptance preserves first-success semantics`,async(t)=>{
  const {repo,automation}=await fixture(t);
  const claim=await repo.runNow(automation.automationId,{now:Date.now()});assert.ok(claim);
  const saved=await repo.reserveContextOperation({automationId:automation.automationId,operationId:claim.run.runId,revision:automation.contextRevision!,
    workspaceKey:automation.workspaceKey,prompt:"fixture",modelSelection:{providerId:"fixture",modelId:"fixture"}});
  await repo.authorizeContextOperation(claim.run.runId);
  await repo.settleRunTerminalOutcome({runId:claim.run.runId,automationId:automation.automationId,workspaceKey:automation.workspaceKey,
    taskId:saved.operation.reservation.taskId,outcome});
  assert.equal((await repo.get(automation.automationId))?.targetTaskId,undefined);
  await repo.settleContextOperation(claim.run.runId,"accepted");
  assert.equal((await repo.get(automation.automationId))?.targetTaskId,outcome==="succeeded"?saved.operation.reservation.taskId:undefined);
});

test("earlier failure cannot rotate a legacy newer owner whose success precedes acceptance",async(t)=>{
  const {repo,automation,admit,legacyParallel}=await fixture(t),first=await admit();
  await repo.markManualRunDispatched({runId:first.operationId,sessionId:first.reservation.taskId,dispatchedAt:Date.now()});
  await repo.releaseManualClaim(automation.automationId,automation.workspaceKey,first.operationId);
  const second=await legacyParallel(first);
  await repo.settleRunTerminalOutcome({runId:second.operationId,automationId:automation.automationId,workspaceKey:automation.workspaceKey,
    taskId:second.reservation.taskId,outcome:"succeeded"});
  await repo.settleRunTerminalOutcome({runId:first.operationId,automationId:automation.automationId,workspaceKey:automation.workspaceKey,
    taskId:first.reservation.taskId,outcome:"failed"});
  await repo.settleContextOperation(second.operationId,"accepted");
  assert.equal((await repo.get(automation.automationId))?.targetTaskId,second.reservation.taskId);
});

for(const mode of ["one-continuing-task","fresh-provider-session-every-run-in-one-task"] as const) test(`${mode}: unbound accepted work refuses a different reservation until terminal`,async(t)=>{
  const {repo,automation,admit}=await fixture(t,mode),first=await admit();
  await repo.markManualRunDispatched({runId:first.operationId,sessionId:first.reservation.taskId,dispatchedAt:Date.now()});
  await repo.releaseManualClaim(automation.automationId,automation.workspaceKey,first.operationId);
  await assert.rejects(admit(),/must finish/);
  assert.equal((await repo.get(automation.automationId))?.targetTaskId,undefined);
  assert.equal((await repo.getContextOperation(first.operationId))?.phase,"accepted");
});
