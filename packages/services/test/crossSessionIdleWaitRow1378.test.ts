import assert from "node:assert/strict";
import test from "node:test";
import { Emitter, type Event } from "@orvlet/rpc";
import { waitForCrossSessionIdleOwner, type CrossSessionIdleOwnerTarget } from "../src/orvlet-agent/crossSessionIdleWait.js";
const target: CrossSessionIdleOwnerTarget = {sessionId:"target",workspacePath:"/private/owned"};
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
function deferred<T>() { let resolve!: (value:T)=>void; let reject!: (error:unknown)=>void;const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject}; }
function fixture(owner=target) {
  let active=0;
  const tracked=()=>{const emitter=new Emitter<CrossSessionIdleOwnerTarget>();const event:Event<CrossSessionIdleOwnerTarget>=listener=>{active++;const disposable=emitter.event(listener);let released=false;return {dispose(){if(released)return;released=true;active--;disposable.dispose();}};};return {emitter,event};};
  const turn=tracked(),ready=tracked(),lost=tracked();const state=deferred<{live:boolean;running:boolean}>();let lookups=0;
  const wait=(signal?:AbortSignal,initiallyRunning=false,timeoutMs=20000)=>waitForCrossSessionIdleOwner({target:owner,signal,initiallyRunning,timeoutMs,readInitialState(){lookups++;return state.promise;},onTurnStarted:turn.event,onReady:ready.event,onRouteLost:lost.event});
  return {wait,turn,ready,lost,state,get active(){return active;},get lookups(){return lookups;}};
}
test("real turn and ready during pending lookup are retained until liveness qualifies",async()=>{
 const f=fixture();const pending=f.wait();assert.equal(f.active,3);await tick();f.turn.emitter.fire(target);f.ready.emitter.fire(target);f.state.resolve({live:true,running:false});assert.equal(await pending,"idle");assert.equal(f.active,0);
});
test("buffered ready cannot qualify a deleted owner",async()=>{const f=fixture();const pending=f.wait();f.turn.emitter.fire(target);f.ready.emitter.fire(target);f.state.resolve({live:false,running:false});assert.equal(await pending,"stale_target");assert.equal(f.active,0);});
test("initial idle and a ready without a turn do not settle; later actual turn does",async()=>{const f=fixture();const pending=f.wait();let complete=false;void pending.then(()=>{complete=true;});f.ready.emitter.fire(target);f.state.resolve({live:true,running:false});await tick();assert.equal(complete,false);f.turn.emitter.fire(target);assert.equal(complete,false);f.ready.emitter.fire(target);assert.equal(await pending,"idle");assert.equal(f.active,0);});
test("a newer turn invalidates an older buffered ready",async()=>{const f=fixture();const pending=f.wait(undefined,true);let complete=false;void pending.then(()=>{complete=true;});f.ready.emitter.fire(target);f.turn.emitter.fire(target);f.state.resolve({live:true,running:true});await tick();assert.equal(complete,false);f.ready.emitter.fire(target);assert.equal(await pending,"idle");});
test("already running adapter state and running lookup both preserve real ready",async()=>{for(const initial of [true,false]){const f=fixture();const pending=f.wait(undefined,initial);f.ready.emitter.fire(target);f.state.resolve({live:true,running:!initial});assert.equal(await pending,"idle");assert.equal(f.active,0);}});
test("pre-abort neither subscribes nor starts lookup",async()=>{const f=fixture();const c=new AbortController();const reason=Error("pre-abort");c.abort(reason);await assert.rejects(f.wait(c.signal),error=>error===reason);assert.equal(f.active,0);assert.equal(f.lookups,0);});
test("abort while lookup hangs immediately releases all subscriptions; late callback cannot revive",async()=>{const f=fixture();const c=new AbortController();const pending=f.wait(c.signal);await tick();assert.equal(f.lookups,1);const reason=Error("lookup abort");c.abort(reason);await assert.rejects(pending,error=>error===reason);assert.equal(f.active,0);f.turn.emitter.fire(target);f.ready.emitter.fire(target);f.state.resolve({live:true,running:true});await tick();assert.equal(f.active,0);});
test("wrong session and path-equal wrong remote identity or session cannot settle",async()=>{
 const owner={...target,workspaceIdentity:"ssh:owned",remoteSessionId:"remote-one"};const f=fixture(owner);const pending=f.wait();f.state.resolve({live:true,running:false});await tick();
 for(const wrong of [{...owner,sessionId:"other"},{...owner,workspaceIdentity:"ssh:other"},{...owner,remoteSessionId:"remote-two"},{...owner,remoteSessionId:undefined}]){f.turn.emitter.fire(wrong);f.ready.emitter.fire(wrong);f.lost.emitter.fire(wrong);}
 assert.equal(f.active,3);f.turn.emitter.fire(owner);f.ready.emitter.fire(owner);assert.equal(await pending,"idle");assert.equal(f.active,0);
});
test("authoritative route exit settles stale even during lookup and late readiness cannot revive",async()=>{const f=fixture();const pending=f.wait();f.lost.emitter.fire(target);assert.equal(await pending,"stale_target");assert.equal(f.active,0);f.state.resolve({live:true,running:true});f.ready.emitter.fire(target);await tick();assert.equal(f.active,0);});
test("lookup rejection releases subscriptions and retains original error",async()=>{const f=fixture();const pending=f.wait();await tick();const reason=Error("index failed");f.state.reject(reason);await assert.rejects(pending,error=>error===reason);assert.equal(f.active,0);});
test("timeout includes hanging lookup and releases subscriptions",async()=>{const f=fixture();assert.equal(await f.wait(undefined,false,5),"timeout");assert.equal(f.active,0);f.state.resolve({live:true,running:true});await tick();assert.equal(f.active,0);});
test("synchronous registration emission releases the returned final disposable",async()=>{
 const turn=new Emitter<CrossSessionIdleOwnerTarget>(),ready=new Emitter<CrossSessionIdleOwnerTarget>();let route!:Emitter<CrossSessionIdleOwnerTarget>;let listeners=0;
 route=new Emitter({onWillAddFirstListener(){listeners++;route.fire(target);},onDidRemoveLastListener(){listeners--;}});
 const outcome=await waitForCrossSessionIdleOwner({target,initiallyRunning:false,timeoutMs:20000,async readInitialState(){throw Error("Lookup must not run after registration settled");},onTurnStarted:turn.event,onReady:ready.event,onRouteLost:route.event});assert.equal(outcome,"stale_target");assert.equal(listeners,0);
});
test("subscription callback failure releases earlier subscriptions",async()=>{const f=fixture();const reason=Error("subscription failed");await assert.rejects(waitForCrossSessionIdleOwner({target,initiallyRunning:false,timeoutMs:20000,async readInitialState(){return {live:true,running:false};},onTurnStarted:f.turn.event,onReady(){throw reason;},onRouteLost:f.lost.event}),error=>error===reason);assert.equal(f.active,0);});
