import { CommandInbox } from "../src/orvlet-protocol-v4/command-inbox.ts";
import { lookupScheduledAdmission, persistScheduledAdmission } from "../src/orvlet-protocol/scheduled-admission.ts";
// Actual SQLite, protocol owner, CommandInbox and Core; scripted loopback inference only.
// No installed agent/model binary or native app is used. Safe mode disables external integrations.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { SqliteSessionStore } from "@orvlet/adapters/storage";

import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { OrvletProtocolAgentServer } from "../src/orvlet-protocol/server.ts";
import { createAcpHome, startFakeModel } from "./acp-harness.ts";
import { AutomationRepo } from "../../../../../packages/services/src/session/automationRepo.ts";
import { createScheduledTaskDeliveryMethods } from "../../../../../packages/services/src/orvlet-agent/scheduledTaskDelivery.ts";
import { deliverDurableCronPrompt } from "../../../../../packages/desktop/src/host/cronContextDelivery.ts";
import { SCHEDULED_ADMISSION_ENTRY } from "../src/orvlet-protocol/scheduled-admission.ts";

// Test-only inert platform ports: keep the actual app/Core/session owner, without detection probes.
mock.module("../src/app/debug-runtime.ts",{namedExports:{createAppDebugPort:async()=>undefined}});
mock.module("../src/app/mobile-device-runtime.ts",{namedExports:{createAppMobileDevicePort:async()=>undefined}});
const {createOrvletApp}=await import("../src/app/create-app.ts");
const {completeModelFlag}=await import("../src/acp/entrypoint.ts");

async function fixture(t: test.TestContext) {
  const originalEnv={...process.env},forbiddenLaunches:string[]=[];
  for (const name of ["spawn","exec","execFile","fork","spawnSync","execSync","execFileSync"] as const) {
    t.mock.method(childProcess,name,()=>{forbiddenLaunches.push(name);throw new Error("Synthetic scheduled tests cannot launch child binaries.");});
  }
  syncBuiltinESMExports();
  const providerRequests:Record<string,unknown>[]=[];
  const capture=(body:Record<string,unknown>)=>{providerRequests.push(body);return {text:["Ready."]};};
  const model=await startFakeModel([], {skipMemoryExtraction:true,respond:capture,respondWithoutTools:capture});
  const home=await createAcpHome(model.port,undefined,{modelProperties:{contextWindow:32768}});
  home.env.ORVLET_SAFE_MODE="1";
  const configPath=home.env.ORVLET_PERSONAL_PROVIDER_CONFIG_FILE!;
  const config=JSON.parse(await readFile(configPath,"utf8"));
  const second=structuredClone(config.config.providerConfigRules.providerRules[0]);second.providerId="fixture-other";
  config.config.providerConfigRules.providerRules.push(second);
  await writeFile(configPath,JSON.stringify(config));
  const providers=await startProcessProviderRegistryRuntime(home.env);
  const indexPath=join(home.home,"tasks-index.sqlite");
  let repo=new AutomationRepo(indexPath),store:SqliteSessionStore,server:OrvletProtocolAgentServer;
  let seq=0,activations=0,crashAfterAdmissionCommit=false;
  const commandAcks:any[]=[],notifications:any[]=[];
  const apps:any[]=[],eventStores:any[]=[];
  async function startOwner() {
    store=await SqliteSessionStore.openStartup({dbPath:home.env.ORVLET_SESSION_DB_PATH!});
    const append=store.appendSessionEntryOnce.bind(store);
    store.appendSessionEntryOnce=async(...args)=>{
      const inserted=await append(...args);
      if(crashAfterAdmissionCommit && args[0].entry.type===SCHEDULED_ADMISSION_ENTRY){crashAfterAdmissionCommit=false;throw new Error("Synthetic owner crash after durable admission commit");}
      return inserted;
    };
    server=new OrvletProtocolAgentServer({cwd:home.workspace,env:home.env,sessionStore:store,version:"synthetic-row3242",
      requiresProviderRequestAuth:()=>false,
      createOrvletApp:async(options)=>{
        activations++;eventStores.push(options?.eventStore);
        const app=await createOrvletApp({...options,safeMode:true,env:home.env,sessionStore:store,
          providerRegistry:providers.runtime.registryService,
          runtimeConfig:{...options?.runtimeConfig,memory:{enabled:false},titleGeneration:{enabled:false},modelStreaming:"on"} as never});
        apps.push(app);return app;
      }});
    server.setNotificationSink(message=>{
      notifications.push(message);
      if (!("method" in message) || !("id" in message)) return;
      const params=message.params as {keyId?:string}|undefined;
      void (async()=>{
        const result=message.method==="automation/list" ? {automations:await repo.list()}
          : String(message.method).includes("StorageKey") ? {ok:true,keyId:params?.keyId,key:Buffer.alloc(32,7).toString("base64")} : {nativeSearchEnhancementsEnabled:false};
        await server.handleMessage({id:message.id,result} as never);
      })();
    });
  }
  async function call(method:string,params:unknown):Promise<any> {
    const response:any=await server.handleMessage({id:++seq,method,params} as never);
    if(response?.error) throw new Error(`${method}: ${JSON.stringify(response.error)}`);
    return response?.result;
  }
  await startOwner();
  const service=createScheduledTaskDeliveryMethods({
    agent:{
      createSession:async(p:any)=>call("session/create",{sessionId:p.sessionId,scheduledTask:p.scheduledTask,
        workspace:{workspacePath:p.workspacePath,workspaceIdentity:p.workspaceIdentity,workspaceKey:p.workspaceIdentity?.trim()||p.workspacePath},model:p.model,mode:p.mode}),
      queryConversationCommandsV4:async(p:any)=>call("v4/commands/query",{commands:p.commands}),
      sendConversationCommandV4:async(p:any)=>{const ack=await call("v4/command",p.envelope);commandAcks.push(ack);return ack;},
    } as never,toMode:m=>m as never,prepared:async()=>{},
  });
  t.after(async()=>{ await server.shutdown();await store.close();repo.close();providers.dispose();await model.close();await home.cleanup();
    for(const key of Object.keys(process.env)) if(!(key in originalEnv))delete process.env[key];Object.assign(process.env,originalEnv);t.diagnostic(`Blocked ${forbiddenLaunches.length} environment-probe child launch attempts; none executed.`);t.mock.restoreAll();syncBuiltinESMExports(); });
  return {home,model,providerRequests,commandAcks,notifications,service,get app(){return apps.at(-1);},async events(id:string){return eventStores.at(-1)?.getEvents(id);},async idle(){
      for(let i=0;i<500;i++){if(!apps.at(-1)?.runtime.hasActiveOrQueuedTurnWork())return;await new Promise(r=>setTimeout(r,10));}
      assert.fail("synthetic scheduled turn did not settle");
    },crashAfterAdmission(){crashAfterAdmissionCommit=true;},get store(){return store;},get repo(){return repo;},get activations(){return activations;},
    async restart(){await server.shutdown();await store.close();repo.close();repo=new AutomationRepo(indexPath);await startOwner();},
    async create(contextMode="one-continuing-task") {
      const a=await repo.create({title:"check",cronExpr:"0 * * * *",workspacePath:home.workspace,prompt:"Reply with the word ready.",recurring:true,contextMode:contextMode as never},{nextRunAt:Date.now()});
      return {automationId:a.automationId,operationId:`${a.automationId}:1234567890000`,revision:a.contextRevision!,workspaceKey:a.workspaceKey,prompt:a.prompt,modelSelection:completeModelFlag({providerId:"fixture",modelId:"fixture-model"},providers.runtime.registryService as never)!,mode:"plan" as const};
    }};
}

test("reserved task creation cold-resumes through the actual session owner",async(t)=>{
  const f=await fixture(t),reservation=await f.create();
  const saved=await f.repo.reserveContextOperation(reservation);
  await f.service.prepareScheduledTask(saved.operation);
  assert.equal(f.activations,1);
  await f.restart();
  await f.service.prepareScheduledTask(saved.operation);
  assert.equal(f.activations,2,"cold activation must run through resumeSession/createOrvletApp");
  assert.ok(await f.store.getSession(saved.operation.reservation.taskId as never));
});

for(const checkpoint of ["reservation","creation","prompt-admitted","acceptance-recorded"] as const) test(`owner restart at ${checkpoint} converges on the original task and input`,async(t)=>{
  const f=await fixture(t),reservation=await f.create();
  const saved=await f.repo.reserveContextOperation(reservation),op=saved.operation;
  if(checkpoint!=="reservation")await f.service.prepareScheduledTask(op);
  if(checkpoint==="prompt-admitted" || checkpoint==="acceptance-recorded") {
    await f.repo.authorizeContextOperation(op.operationId);
    assert.equal(await f.service.admitScheduledPrompt(op),"accepted");
    await f.idle();
    if(checkpoint==="acceptance-recorded")await f.repo.settleContextOperation(op.operationId,"accepted");
  }
  await f.restart();
  const task=await deliverDurableCronPrompt({repo:f.repo,service:f.service,reservation});
  assert.equal(task.taskId,op.reservation.taskId);
  assert.equal((await f.repo.get(reservation.automationId))?.targetTaskId,undefined,"admission is provisional until successful terminal settlement");
  const receipts=await f.store.sessionEntries({sessionID:task.taskId as never,type:SCHEDULED_ADMISSION_ENTRY});
  assert.equal(receipts.length,1);assert.equal((receipts[0]!.data as any).operation.promptCommandId,op.promptCommandId);
  // A second lost-result replay cannot enqueue a second prompt after admission.
  await deliverDurableCronPrompt({repo:f.repo,service:f.service,reservation});
  assert.equal((await f.store.sessionEntries({sessionID:task.taskId as never,type:SCHEDULED_ADMISSION_ENTRY})).length,1);
  await f.idle();assert.equal(f.providerRequests.length,1);assert.equal((await f.store.listSessions()).length,1);
});

test("independent first-run contenders refuse before effects; same-operation contenders share admission",async(t)=>{
  const f=await fixture(t),reservation=await f.create();
  const contender=new AutomationRepo(join(f.home.home,"tasks-index.sqlite"));t.after(()=>contender.close());
  const reserved=await f.repo.reserveContextOperation(reservation);
  await assert.rejects(contender.reserveContextOperation({...reservation,operationId:`${reservation.operationId}-different`}),/must be reconciled/);
  assert.equal(f.activations,0,"the losing run cannot create or load a runtime");
  const [a,b]=await Promise.all([
    deliverDurableCronPrompt({repo:f.repo,service:f.service,reservation}),
    deliverDurableCronPrompt({repo:contender,service:f.service,reservation}),
  ]);
  assert.equal(a.taskId,reserved.operation.reservation.taskId);assert.equal(b.taskId,a.taskId);
  assert.equal(f.activations,1,"same-operation replay reuses the sole active session owner");
  assert.equal((await f.store.sessionEntries({sessionID:a.taskId as never,type:SCHEDULED_ADMISSION_ENTRY})).length,1);
});

test("an owner crash after receipt commit and before enqueue cannot release accepted work",async(t)=>{
  const f=await fixture(t),reservation=await f.create();
  f.crashAfterAdmission();
  const task=await deliverDurableCronPrompt({repo:f.repo,service:f.service,reservation});
  assert.equal((await f.repo.get(reservation.automationId))?.targetTaskId,undefined,"a receipt committed before enqueue is not successful execution");
  const before=f.providerRequests.length;
  await f.restart();
  await deliverDurableCronPrompt({repo:f.repo,service:f.service,reservation});
  assert.equal(f.providerRequests.length,before,"a committed receipt with an interrupted executor must not resubmit");
  const receipt=(await f.store.sessionEntries({sessionID:task.taskId as never,type:SCHEDULED_ADMISSION_ENTRY}))[0]!;
  assert.equal((receipt.data as any).operation.prompt,reservation.prompt,"the original admitted input remains durable");
});

test("fresh context excludes sentinel through actual provider switch and cold owner restart",async(t)=>{
  const f=await fixture(t),reservation=await f.create("fresh-provider-session-every-run-in-one-task");
  reservation.prompt="SENTINEL_3242_PRIVATE_HISTORY. Reply only ready.";
  const first=await deliverDurableCronPrompt({repo:f.repo,service:f.service,reservation});await f.idle();
  assert.equal(f.providerRequests.length,1,JSON.stringify({messages:await f.store.messages({sessionID:first.taskId as never}),acks:f.commandAcks,events:await f.events(first.taskId),requests:f.notifications.filter(n=>n.id)}));assert.ok(JSON.stringify(f.providerRequests[0]).includes("SENTINEL_3242_PRIVATE_HISTORY"));
  await f.repo.ensureRunClaimed({runId:reservation.operationId,automationId:reservation.automationId,workspaceKey:reservation.workspaceKey,scheduledAt:Date.now(),trigger:"schedule"});
  await f.repo.settleRunTerminalOutcome({runId:reservation.operationId,automationId:reservation.automationId,workspaceKey:reservation.workspaceKey,taskId:first.taskId,outcome:"succeeded"});
  await f.repo.markDispatched(reservation.automationId,{dispatchedAt:Date.now(),nextRunAt:null,contextOperationId:reservation.operationId});
  await f.restart();
  const second=await deliverDurableCronPrompt({repo:f.repo,service:f.service,reservation:{...reservation,
    operationId:`${reservation.operationId}-second`,prompt:"Reply only ready.",modelSelection:{...reservation.modelSelection,providerId:"fixture-other",modelId:"fixture-model"}}});
  await f.idle();assert.equal(second.taskId,first.taskId);assert.equal(f.providerRequests.length,2);
  assert.ok(!JSON.stringify(f.providerRequests[1]).includes("SENTINEL_3242_PRIVATE_HISTORY"));
  assert.ok(JSON.stringify({messages:await f.store.messages({sessionID:first.taskId as never}),acks:f.commandAcks,events:await f.events(first.taskId),requests:f.notifications.filter(n=>n.id)}).includes("SENTINEL_3242_PRIVATE_HISTORY"),"visible stored history remains");
});

test("independent CommandInbox owners use the SQLite receipt CAS before any effect",async(t)=>{
  const f=await fixture(t),input=await f.create(),saved=await f.repo.reserveContextOperation(input),op=saved.operation;
  await f.service.prepareScheduledTask(op);
  const other=await SqliteSessionStore.openStartup({dbPath:f.home.env.ORVLET_SESSION_DB_PATH!});
  try{
    const inboxes=[f.store,other].map(store=>new CommandInbox({getRevision:()=>0,getLogEpoch:()=>"epoch",lookupScheduledCommand:key=>lookupScheduledAdmission(store,key)}));
    const envelope={commandId:op.promptCommandId,clientId:"synthetic",sessionId:op.reservation.taskId,issuedAt:1,type:"sendText",payload:{text:op.prompt}};
    const admissions=await Promise.all(inboxes.map(inbox=>inbox.handle(envelope)));let effects=0;
    await Promise.all(admissions.map(async(admission,i)=>{
      assert.equal(admission.kind,"execute");if(admission.kind!=="execute")return;
      try{await persistScheduledAdmission(i===0?f.store:other,op);effects++;admission.settle({status:"accepted"});}
      catch{admission.settle({status:"failed",reasonCode:"fault.command.executionFailed"});}
    }));
    assert.equal(effects,1,"only the atomic receipt winner may enqueue provider effects");
    for(const inbox of inboxes){const q=await inbox.query([{sessionId:op.reservation.taskId,commandId:op.promptCommandId}]);
      assert.equal((q[0]!.result as any).status,"accepted","the durable receipt supersedes a losing transient failure");}
    assert.equal((await f.store.sessionEntries({sessionID:op.reservation.taskId as never,type:SCHEDULED_ADMISSION_ENTRY})).length,1);
  }finally{await other.close();}
});

for(const conflict of ["goal","queued","in-flight"] as const)test(`fresh owner admission refuses ${conflict} without acceptance or provider effects`,async(t)=>{
  const f=await fixture(t),input=await f.create("fresh-provider-session-every-run-in-one-task"),saved=await f.repo.reserveContextOperation(input),op=saved.operation;
  await f.service.prepareScheduledTask(op);const runtime=f.app.runtime;
  if(conflict==="goal")await f.store.setTarget({sessionID:op.reservation.taskId as never,objective:"Keep this existing goal",status:"complete"});
  if(conflict==="queued"){
    await runtime.setQueueAutoDrain({autoDrain:false,traceContext:runtime.rootTraceContext});
    assert.equal((await runtime.enqueueDeferredInput("Keep this queued user input")).kind,"queued");
  }
  if(conflict==="in-flight")assert.equal(runtime.acquireForegroundPromotionLease({leaseId:"synthetic-existing-admission",mode:"idle-only",promotedInputId:"user-input"}).kind,"acquired");
  try{
    await assert.rejects(deliverDurableCronPrompt({repo:f.repo,service:f.service,reservation:input}),/rejected before admission/);
    const receipts=await f.store.sessionEntries({sessionID:op.reservation.taskId as never,type:SCHEDULED_ADMISSION_ENTRY});
    assert.equal(receipts.filter(r=>(r.data as any).disposition==="accepted").length,0);
    assert.equal(receipts.filter(r=>(r.data as any).disposition==="rejected").length,1);
    assert.equal(f.providerRequests.length,0);assert.equal((await f.repo.get(input.automationId))?.targetTaskId,undefined);
    if(conflict==="goal")assert.equal((await f.store.readTarget({sessionID:op.reservation.taskId as never}))?.objective,"Keep this existing goal");
    if(conflict==="queued")assert.equal((await runtime.rebuildProjection()).pendingSteerInputs.length,1);
  }finally{if(conflict==="in-flight")runtime.releaseForegroundPromotionLease("synthetic-existing-admission");}
});

test("an authorization failure racing an accepted owner receipt cannot release accepted work",async(t)=>{
  const f=await fixture(t),input=await f.create();let race=true;
  const service={...f.service,async queryScheduledPrompt(op:any){
    const earlier=await f.service.queryScheduledPrompt(op);
    if(race && earlier==="unknown"){
      race=false;await f.repo.authorizeContextOperation(op.operationId);
      assert.equal(await f.service.admitScheduledPrompt(op),"accepted");
      await f.repo.update(input.automationId,{title:"edit during competing authorization"});
    }
    return earlier;
  }};
  const task=await deliverDurableCronPrompt({repo:f.repo,service,reservation:input});await f.idle();
  assert.equal((await f.repo.getContextOperation(input.operationId))?.phase,"accepted");
  assert.equal((await f.store.sessionEntries({sessionID:task.taskId as never,type:SCHEDULED_ADMISSION_ENTRY}))[0]?.data &&
    ((await f.store.sessionEntries({sessionID:task.taskId as never,type:SCHEDULED_ADMISSION_ENTRY}))[0]!.data as any).disposition,"accepted");
  assert.equal(f.providerRequests.length,1);assert.equal((await f.repo.get(input.automationId))?.targetTaskId,undefined,"the stale revision cannot bind");
});

test("an immutable rejection wins before provider admission and survives owner restart",async(t)=>{
  const f=await fixture(t),input=await f.create(),saved=await f.repo.reserveContextOperation(input),op=saved.operation;
  await f.service.prepareScheduledTask(op);await f.repo.authorizeContextOperation(op.operationId);
  assert.equal(await f.service.rejectScheduledPrompt(op),"rejected");
  assert.equal(await f.service.admitScheduledPrompt(op),"rejected");await f.restart();
  assert.equal(await f.service.prepareScheduledTask({...op,reservation:{...op.reservation,allowCreate:false}}),undefined);
  assert.equal(await f.service.queryScheduledPrompt(op),"rejected");
  assert.equal(f.providerRequests.length,0);
});

test("an omitted run mode preserves the bound task's existing Plan permission state",async(t)=>{
  const f=await fixture(t),input=await f.create();
  const first=await deliverDurableCronPrompt({repo:f.repo,service:f.service,reservation:input});await f.idle();
  assert.equal(f.app.runtime.getPlanEnabled(),true);
  await f.repo.ensureRunClaimed({runId:input.operationId,automationId:input.automationId,workspaceKey:input.workspaceKey,scheduledAt:Date.now(),trigger:"schedule"});
  await f.repo.settleRunTerminalOutcome({runId:input.operationId,automationId:input.automationId,workspaceKey:input.workspaceKey,taskId:first.taskId,outcome:"succeeded"});
  await f.repo.markDispatched(input.automationId,{dispatchedAt:Date.now(),nextRunAt:null,contextOperationId:input.operationId});
  const second=await deliverDurableCronPrompt({repo:f.repo,service:f.service,reservation:{...input,operationId:`${input.operationId}-default-mode`,mode:undefined}});await f.idle();
  assert.equal(second.taskId,first.taskId);assert.equal(f.app.runtime.getPlanEnabled(),true);
});
