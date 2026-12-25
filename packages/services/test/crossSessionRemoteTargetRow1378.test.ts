import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Emitter } from "@orvlet/rpc";
import { encodeTopicWireFrames, sessionsIndexTopicFrameSchema, type SessionsIndexTopicWireCandidate, type SessionPhase } from "@orvlet/shared/orvlet-protocol-v4";
import { createOrvletTaskIndexSyncer } from "../src/orvlet-agent/orvletTaskIndexSyncer.js";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import type { IOrvletAgentService } from "../src/orvlet-agent/orvletAgent.js";
const tick=()=>new Promise<void>(resolve=>setImmediate(resolve));
test("public syncer factory carries actual remote lease through subscription and produced turn/ready targets",async()=>{
 const temp=await mkdtemp(join(tmpdir(),"row1378-remote-owner-"));const repo=new TaskIndexRepo(join(temp,"tasks-index.sqlite"));
 const target={workspacePath:"/private/same-path",workspaceIdentity:"ssh:owned",remoteSessionId:"actual-remote-lease"};
 const index=new Emitter<SessionsIndexTopicWireCandidate>();const config=new Emitter<never>();const calls:Array<Record<string,unknown>>=[];
 const agentService={
  onDynamicSessionsIndexFrame(input:typeof target){calls.push({kind:"index-listener",...input});return index.event;},
  onDynamicWorkspaceConfigFrame(){return config.event;},
  async subscribeSessionsIndexV4(input:typeof target){calls.push({kind:"index-subscribe",...input});return {ack:{subscriptionId:"owned-index",mode:"snapshot",logEpoch:"owned-epoch"}};},
  async subscribeWorkspaceConfigV4(){return {ack:{subscriptionId:"owned-config",mode:"snapshot",logEpoch:"config-epoch"}};},
  async unsubscribeSessionsIndexV4(){},async unsubscribeWorkspaceConfigV4(){},
  async listSessions(){return [];},
  async readSession(){throw Error("Full transcript is outside this topic-producer test");},
 } as unknown as IOrvletAgentService;
 const syncer=createOrvletTaskIndexSyncer({agentService,taskIndexRepo:repo});const events:Array<{kind:string;target:unknown}>=[];
 const turn=syncer.onSessionTurnStarted(event=>events.push({kind:"turn",target:event.target}));const ready=syncer.onSessionReadyEvent(event=>events.push({kind:"ready",target:event.target}));
 function deliver(phase:SessionPhase,seq:number){
  const summary={sessionId:"owned-task",workspaceId:target.workspaceIdentity,title:"Owned",phase,sessionEnded:false,hasBackgroundWork:false,createdAt:1,lastActivityAt:seq+1};
  const frame=sessionsIndexTopicFrameSchema.parse({topic:"sessions-index/"+target.workspaceIdentity,subscriptionId:"owned-index",fromSeq:seq,toSeq:seq,sentAt:seq+1,payload:{kind:"snapshot",snapshot:{protocolVersion:1,workspaceId:target.workspaceIdentity,logEpoch:"owned-epoch",sessions:[summary]}}});
  for(const wire of encodeTopicWireFrames(frame,{deliveryKind:seq===0?"initial":"online",topic:frame.topic,subscriptionId:frame.subscriptionId,logicalFrameId:"owned-"+seq,logicalFrameOrdinal:seq+1,measurePhysicalFrameBytes:wire=>Buffer.byteLength(JSON.stringify(wire))}))index.fire(wire);
 }
 try{
  syncer.ensureSessionSubscription({...target,sessionId:"owned-task"});await tick();await tick();
  for(const call of calls){assert.equal(call.remoteSessionId,target.remoteSessionId);assert.equal(call.workspaceIdentity,target.workspaceIdentity);}
  assert.ok(calls.some(call=>call.kind==="index-subscribe"));
  deliver("completedSuccess",0);await tick();assert.deepEqual(events,[],"Cold completed baseline is not a new idle transition");
  deliver("running",1);deliver("completedSuccess",2);await tick();
  assert.deepEqual(events,[{kind:"turn",target:{...target,sessionId:"owned-task"}},{kind:"ready",target:{...target,sessionId:"owned-task"}}]);
 }finally{turn.dispose();ready.dispose();syncer.disposeAll();await tick();repo.close();await rm(temp,{recursive:true,force:true});index.dispose();config.dispose();}
});
