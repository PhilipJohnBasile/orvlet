// Production AutomationRepo transitions in disposable SQLite. No agent/model/native binary.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { AutomationRepo } from "../src/session/automationRepo.js";
import { deliverCronRunPrompt } from "../../desktop/src/host/cronRunTask.js";
import { deliverDurableCronPrompt, ScheduledAdmissionUncertainError } from "../../desktop/src/host/cronContextDelivery.js";
import type { ScheduledRunOperation } from "../../shared/src/scheduled-delivery.js";

const modes=["new-task-every-run","one-continuing-task","fresh-provider-session-every-run-in-one-task"] as const;
async function fixture(t:test.TestContext) {
  const dir=await mkdtemp(join(tmpdir(),"orvlet-row3242-")),path=join(dir,"tasks.sqlite");
  let repo=new AutomationRepo(path);
  t.after(async()=>{repo.close();await rm(dir,{recursive:true,force:true});});
  return {dir,path,get repo(){return repo;},restart(){repo.close();repo=new AutomationRepo(path);}};
}
const params=(workspacePath:string,contextMode:typeof modes[number])=>({
  title:"Scheduled check",cronExpr:"0 * * * *",prompt:"check",workspacePath,workspaceIdentity:"remote:fixture:/project",recurring:true,contextMode,
});
function reservation(a:any,run="first") {return {automationId:a.automationId,operationId:`${a.automationId}:${run}`,revision:a.contextRevision,workspaceKey:a.workspaceKey,
  remoteSessionId:"remote-session-exact",prompt:"check",modelSelection:{providerId:"synthetic",modelId:"fixture"},mode:"plan" as const};}
function syntheticOwner() {
  const tasks=new Map<string,string[]>(),receipts=new Set<string>(),rejected=new Set<string>();
  const sent:ScheduledRunOperation[]=[];
  return {tasks,receipts,sent,
    async prepareScheduledTask(op:ScheduledRunOperation){
      assert.equal(op.reservation.workspaceIdentity,"remote:fixture:/project");assert.equal(op.reservation.remoteSessionId,"remote-session-exact");
      if(!tasks.has(op.reservation.taskId)){assert.ok(op.reservation.allowCreate);tasks.set(op.reservation.taskId,[]);}
    },
    async queryScheduledPrompt(op:ScheduledRunOperation){return receipts.has(op.promptCommandId)?"accepted" as const:rejected.has(op.promptCommandId)?"rejected" as const:"unknown" as const;},
    async rejectScheduledPrompt(op:ScheduledRunOperation){if(receipts.has(op.promptCommandId))return "accepted" as const;rejected.add(op.promptCommandId);return "rejected" as const;},
    async admitScheduledPrompt(op:ScheduledRunOperation){assert.ok(!receipts.has(op.promptCommandId));receipts.add(op.promptCommandId);tasks.get(op.reservation.taskId)!.push(op.prompt);sent.push(op);return "accepted" as const;},
  };
}
for(const mode of modes)test(`${mode}: two runs and repository restart preserve task choice and history`,async(t)=>{
  const f=await fixture(t),a=await f.repo.create(params(f.dir,mode),{nextRunAt:null}),owner=syntheticOwner();let created=0;
  for(let i=0;i<2;i++){
    if(mode===modes[0]) await deliverCronRunPrompt({orvletTaskService:{async createTask(){return {taskId:`new-${++created}`};},async sendPrompt(){}} as never,
      automationId:a.automationId,workspacePath:f.dir,traceId:`run-${i}` as never,prompt:"check",modelSelection:{providerId:"synthetic",modelId:"fixture"},contextMode:mode});
    else {
      const input=reservation(a,String(i));
      await f.repo.ensureRunClaimed({runId:input.operationId,automationId:a.automationId,workspaceKey:a.workspaceKey,scheduledAt:i,trigger:"schedule"});
      const task=await deliverDurableCronPrompt({repo:f.repo,service:owner,reservation:input});
      await f.repo.settleRunTerminalOutcome({runId:input.operationId,automationId:a.automationId,workspaceKey:a.workspaceKey,taskId:task.taskId,outcome:"succeeded"});
    }
    if (mode !== modes[0]) await f.repo.markDispatched(a.automationId, { dispatchedAt: i + 1, nextRunAt: null, contextOperationId: reservation(a, String(i)).operationId });
    f.restart();
  }
  if(mode===modes[0])assert.equal(created,2);
  else{assert.equal(owner.tasks.size,1);assert.equal([...owner.tasks.values()][0]?.length,2);assert.equal(owner.sent[0]?.reservation.taskId,owner.sent[1]?.reservation.taskId);
    assert.ok(owner.sent.every(op=>op.contextMode===mode));}
});

test("independent repository connections reserve one operation and freeze original input",async(t)=>{
  const f=await fixture(t),a=await f.repo.create(params(f.dir,modes[1]),{nextRunAt:null});
  const other=new AutomationRepo(f.path);t.after(()=>other.close());const input=reservation(a);
  const first=await f.repo.reserveContextOperation(input);
  await assert.rejects(other.reserveContextOperation({...input,operationId:"different-run"}),/must be reconciled/);
  const replay=await other.reserveContextOperation({...input,prompt:"stale overwrite",modelSelection:{providerId:"different",modelId:"different"}});
  assert.deepEqual(replay,first);
  f.restart();assert.deepEqual(await f.repo.pendingContextOperation(a.automationId),first);
});

test("stale save, project move away/back, delete/recreate and tombstone fence before effects",async(t)=>{
  const f=await fixture(t),db=()=>new DatabaseSync(f.path);
  for(const change of ["save","move","recreate","tombstone"]){
    const a=await f.repo.create(params(f.dir,modes[1]),{nextRunAt:null}),input=reservation(a),reserved=await f.repo.reserveContextOperation(input);
    if(change==="save")await f.repo.update(a.automationId,{title:"old-client save",extraProjects:null});
    else if(change==="move"){
      const sql=db();sql.prepare("UPDATE automations SET workspace_key='moved' WHERE automation_id=?").run(a.automationId);
      sql.prepare("UPDATE automations SET workspace_key=? WHERE automation_id=?").run(a.workspaceKey,a.automationId);sql.close();
    }else if(change==="recreate"){
      await f.repo.delete(a.automationId);const replacement=await f.repo.create(params(f.dir,modes[1]),{nextRunAt:null});
      const sql=db();sql.prepare("UPDATE automations SET automation_id=? WHERE automation_id=?").run(a.automationId,replacement.automationId);sql.close();
    }else{
      const sql=db();sql.prepare("INSERT INTO tasks(workspace_key,workspace_path,task_id,created_at,updated_at,deleted) VALUES(?,?,?,0,0,1)")
        .run(a.workspaceKey,f.dir,reserved.operation.reservation.taskId);sql.close();
    }
    let prepared=0;
    const owner={...syntheticOwner(),async prepareScheduledTask(){prepared++;}};
    await assert.rejects(deliverDurableCronPrompt({repo:f.repo,service:owner,reservation:input}));
    assert.equal(prepared,0,change);assert.equal((await f.repo.get(a.automationId))?.targetTaskId,undefined,change);
    if(change!=="recreate")assert.equal(await f.repo.pendingContextOperation(a.automationId),null);
  }
});

test("accepted receipt survives an edit without stale binding or rejection downgrade",async(t)=>{
  const f=await fixture(t),a=await f.repo.create(params(f.dir,modes[1]),{nextRunAt:null}),input=reservation(a);
  await f.repo.reserveContextOperation(input);await f.repo.authorizeContextOperation(input.operationId);
  await f.repo.update(a.automationId,{title:"edited after authorization"});
  await f.repo.settleContextOperation(input.operationId,"accepted");
  assert.equal((await f.repo.get(a.automationId))?.targetTaskId,undefined);
  await assert.rejects(f.repo.settleContextOperation(input.operationId,"rejected"),/cannot be released/);
});

test("uncertain transport never releases work; lost-ACK replay retains provisional task without another admission",async(t)=>{
  const f=await fixture(t),a=await f.repo.create(params(f.dir,modes[1]),{nextRunAt:null}),input=reservation(a),owner=syntheticOwner();
  let loseAck=true;
  const service={...owner,async admitScheduledPrompt(op:ScheduledRunOperation){await owner.admitScheduledPrompt(op);if(loseAck)throw Error("lost ACK");return "accepted" as const;}};
  await assert.rejects(deliverDurableCronPrompt({repo:f.repo,service,reservation:input}),ScheduledAdmissionUncertainError);
  assert.equal((await f.repo.pendingContextOperation(a.automationId))?.phase,"admitting");
  await assert.rejects(f.repo.reserveContextOperation({...input,operationId:"new-run"}),/reconciled/);
  f.restart();loseAck=false;await deliverDurableCronPrompt({repo:f.repo,service,reservation:input});
  assert.equal(owner.tasks.size,1);assert.equal(owner.sent.length,1);assert.equal((await f.repo.get(a.automationId))?.targetTaskId,undefined);
});

test("a proven rejection permits a later explicit run in the reserved task",async(t)=>{
  const f=await fixture(t),a=await f.repo.create(params(f.dir,modes[1]),{nextRunAt:null}),input=reservation(a),owner=syntheticOwner();
  await assert.rejects(deliverDurableCronPrompt({repo:f.repo,service:{...owner,async admitScheduledPrompt(){return "rejected";}},reservation:input}),/rejected before admission/);
  assert.equal((await f.repo.get(a.automationId))?.targetTaskId,undefined);assert.equal(await f.repo.pendingContextOperation(a.automationId),null);
  await assert.rejects(deliverDurableCronPrompt({repo:f.repo,service:owner,reservation:input}),/later explicit run/);
  await deliverDurableCronPrompt({repo:f.repo,service:owner,reservation:{...input,operationId:"later-run"}});
  assert.equal(owner.tasks.size,1);assert.equal(owner.sent.length,1);
});

test("legacy research old-client edits preserve profile/binding; unsupported context combinations refuse",async(t)=>{
  const f=await fixture(t);
  const auto=await f.repo.create({title:"research",prompt:"follow up",cronExpr:"0 * * * *",workspacePath:f.dir,targetTaskId:"research-task",agentProfile:"dot-research",recurring:false},{nextRunAt:null});
  const updated=await f.repo.update(auto.automationId,{title:"old editor",extraProjects:null});
  assert.equal(updated?.targetTaskId,"research-task");assert.equal(updated?.agentProfile,"dot-research");
  for(const extra of [{agentProfile:"dot-research"},{extraProjects:[{workspacePath:"/elsewhere"}]},{executionTarget:{kind:"runner",runnerIdentity:"r"}},{idleConditions:{}}])
    await assert.rejects(f.repo.create({...params(f.dir,modes[1]),...extra} as never,{nextRunAt:null}),/Stable scheduled/);
  await assert.rejects(f.repo.create(params(f.dir,"invalid" as never),{nextRunAt:null}),/Invalid scheduled/);
});

test("scheduler recovery preserves frozen operation/trigger and counts a repeated acceptance once",async(t)=>{
  const {readContextRecovery}=await import("../../desktop/src/scheduler/contextOperationRecovery.js");
  const f=await fixture(t),a=await f.repo.create(params(f.dir,modes[1]),{nextRunAt:1}),input=reservation(a);
  await f.repo.upsertRunClaimed({runId:input.operationId,automationId:a.automationId,workspaceKey:a.workspaceKey,scheduledAt:1,trigger:"schedule"});
  const reserved=await f.repo.reserveContextOperation(input);await f.repo.authorizeContextOperation(input.operationId);
  await f.repo.retainContextRecovery(a.automationId,input.operationId,1000);f.restart();
  const recovery=await readContextRecovery(f.repo,a.automationId);
  assert.equal(recovery?.request.runId,input.operationId);assert.equal(recovery?.request.prompt,input.prompt);assert.equal(recovery?.trigger,"schedule");
  await f.repo.settleContextOperation(input.operationId,"accepted");
  await f.repo.markDispatched(a.automationId,{dispatchedAt:2000,nextRunAt:3000,contextOperationId:input.operationId});
  await f.repo.markDispatched(a.automationId,{dispatchedAt:4000,nextRunAt:5000,contextOperationId:input.operationId});
  assert.equal((await f.repo.get(a.automationId))?.runCount,1);assert.equal((await f.repo.get(a.automationId))?.nextRunAt,3000);
  assert.equal((await f.repo.getRun(input.operationId))?.sessionId,reserved.operation.reservation.taskId);
});

test("manual recovery retains its trigger and cannot consume the scheduled allowance",async(t)=>{
  const {readContextRecovery}=await import("../../desktop/src/scheduler/contextOperationRecovery.js");
  const f=await fixture(t),a=await f.repo.create({...params(f.dir,modes[1]),recurring:false,maxRuns:1},{nextRunAt:1000});
  const claimed=await f.repo.runNow(a.automationId,{now:10});assert.ok(claimed);
  const input={...reservation(a),operationId:claimed.run.runId};
  await f.repo.reserveContextOperation(input);await f.repo.authorizeContextOperation(input.operationId);
  await f.repo.retainContextRecovery(a.automationId,input.operationId,20);f.restart();
  assert.equal((await readContextRecovery(f.repo,a.automationId))?.trigger,"manual");
  await f.repo.settleContextOperation(input.operationId,"accepted");
  const taskId=(await f.repo.getContextOperation(input.operationId))!.operation.reservation.taskId;
  await f.repo.markManualRunDispatched({runId:input.operationId,sessionId:taskId,dispatchedAt:30});
  await f.repo.markManualRunDispatched({runId:input.operationId,sessionId:taskId,dispatchedAt:40});
  assert.equal((await f.repo.get(a.automationId))?.runCount,1);assert.equal((await f.repo.get(a.automationId))?.lifecycleStatus,"active");
  const db=new DatabaseSync(f.path);try{assert.equal((db.prepare("SELECT scheduled_run_count AS n FROM automations WHERE automation_id=?").get(a.automationId) as any).n,0);}finally{db.close();}
});

for (const trigger of ["skip", "ask", "manual"] as const) test(`accepted ${trigger} operation remains recoverable after acceptance until once-only scheduler settlement`, async (t) => {
  const { readContextRecovery } = await import("../../desktop/src/scheduler/contextOperationRecovery.js");
  const f = await fixture(t);
  const now = 1000;
  const a = await f.repo.create({ ...params(f.dir, modes[1]), catchUpPolicy: trigger === "manual" ? "skip" : trigger }, { nextRunAt: trigger === "manual" ? now + 3600000 : now });
  let runId = `${a.automationId}:${now}`;
  if (trigger === "manual") {
    const claimed = await f.repo.runNow(a.automationId, { now }); assert.ok(claimed); runId = claimed.run.runId;
  } else {
    assert.equal((await f.repo.claimDue(now)).length, 1);
    await f.repo.upsertRunClaimed({ runId, automationId: a.automationId, workspaceKey: a.workspaceKey, scheduledAt: now, trigger: "schedule" });
  }
  const input = { ...reservation(a), operationId: runId };
  const owner = syntheticOwner();
  await deliverDurableCronPrompt({ repo: f.repo, service: owner, reservation: input });
  f.restart();
  assert.ok((await f.repo.claimDue(now + 700000)).some((entry) => entry.automationId === a.automationId));
  const recovery = await readContextRecovery(f.repo, a.automationId);
  assert.ok(recovery, "accepted work must bypass ordinary missed-run policy after result loss");
  assert.equal(recovery.request.runId, runId);
  assert.equal(recovery.trigger, trigger === "manual" ? "manual" : "schedule");
  await deliverDurableCronPrompt({ repo: f.repo, service: owner, reservation: input });
  assert.equal(owner.sent.length, 1, "recovery reads the original acceptance without another admission");
  for (let i = 0; i < 2; i++) {
    if (trigger === "manual") await f.repo.markManualRunDispatched({ runId, dispatchedAt: now + 700000 });
    else await f.repo.markDispatched(a.automationId, { dispatchedAt: now + 700000, nextRunAt: now + 800000, contextOperationId: runId });
  }
  assert.equal((await f.repo.get(a.automationId))?.runCount, 1);
  assert.equal((await f.repo.getRun(runId))?.dispatchStatus, "dispatched");
  assert.equal(await readContextRecovery(f.repo, a.automationId), null);
  const db = new DatabaseSync(f.path);
  try { assert.equal((db.prepare("SELECT scheduled_run_count AS n FROM automations WHERE automation_id=?").get(a.automationId) as any).n, trigger === "manual" ? 0 : 1); }
  finally { db.close(); }
});

test("row3257: stored schemas survive restart and reach ordinary and durable scheduled delivery", async (t) => {
  const f = await fixture(t);
  const outputSchema = { type: "object", properties: { count: { type: "integer" } }, additionalProperties: false };
  const ordinary = await f.repo.create({ ...params(f.dir, modes[0]), outputSchema }, { nextRunAt: null });
  const continuing = await f.repo.create({ ...params(f.dir, modes[1]), outputSchema }, { nextRunAt: null });
  f.restart();
  const stored = await f.repo.get(ordinary.automationId, ordinary.workspaceKey);
  assert.deepEqual(stored?.outputSchema, outputSchema);
  let delivered: unknown;
  await deliverCronRunPrompt({
    orvletTaskService: {
      async createTask() { return { taskId: "ordinary" }; },
      async sendPrompt(input: { outputSchema?: unknown }) { delivered = input.outputSchema; },
    } as never,
    workspacePath: f.dir,
    automationId: ordinary.automationId,
    traceId: "ordinary-trace" as never,
    modelSelection: { providerId: "synthetic", modelId: "fixture" },
    prompt: "check",
    outputSchema: stored?.outputSchema,
  });
  assert.deepEqual(delivered, outputSchema);

  const input = reservation(continuing);
  await f.repo.ensureRunClaimed({ runId: input.operationId, automationId: continuing.automationId, workspaceKey: continuing.workspaceKey, scheduledAt: 1, trigger: "schedule" });
  const owner = syntheticOwner();
  await deliverDurableCronPrompt({ repo: f.repo, service: owner, reservation: input });
  assert.deepEqual(owner.sent[0]?.outputSchema, outputSchema);
  assert.equal(owner.sent[0]?.mode, "plan");

  await assert.rejects(f.repo.update(ordinary.automationId, { outputSchema: { type: "bad" } }), /valid JSON Schema/u);
  await assert.rejects(f.repo.update(ordinary.automationId, { outputSchema: { description: "é".repeat(16_384) } }), /32 KB/u);
  await assert.rejects(f.repo.update(ordinary.automationId, { prompt: "/compact" }), /control command/u);
  assert.deepEqual((await f.repo.update(ordinary.automationId, { title: "Changed" }))?.outputSchema, outputSchema);
  await f.repo.update(continuing.automationId, { outputSchema: null });
  f.restart();
  assert.equal((await f.repo.get(continuing.automationId))?.outputSchema, undefined);
  assert.deepEqual((await f.repo.getContextOperation(input.operationId))?.operation.outputSchema, outputSchema);
});
