import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBrowserBridgeGlobals } from "../apps/orvlet-cli/packages/node-repl-host/src/browser-bridge.js";
import { createInProcessNodeReplExecutor } from "../apps/orvlet-cli/packages/node-repl-host/src/server.js";
import { toMcpRunResult } from "../apps/orvlet-cli/packages/node-repl-host/src/result.js";
import { registerMcpTools } from "../apps/orvlet-cli/packages/core/src/mcp/index.js";
import { initializeMcp } from "../apps/orvlet-cli/packages/core/src/runtime/methods/mcp.js";
import { createToolResultDisplay } from "../apps/orvlet-cli/packages/core/src/tool/executor/result-display.js";
import { BrowserVerificationCollector } from "../apps/orvlet-cli/packages/core/src/tool/handlers/browser-verification-results.js";
import type { BrowserVerificationReceipt } from "@orvlet/contracts/browser-control";
const receipt: BrowserVerificationReceipt={verificationId:"00000000-0000-4000-8000-000000000001",label:"Actual owned check",checkedUrl:"http://127.0.0.1/check",checkedAt:1,outcome:"passed",workspaceKey:"owned-workspace",sessionId:"task-1",turnId:"turn-1",browserId:"iab:owned",browserGeneration:4,tabId:"owned-tab",revealToken:"synthetic-not-real-authority"};
const descriptor={serverName:"node_repl",toolName:"js",inputSchema:{type:"object"},description:"Owned fixture"};
const directOutput=(checks:unknown[])=>({_meta:{"orvlet/browserVerifications":checks}});
function registry(){const map=new Map();return {map,register(entry:any){map.set(entry.metadata.name,entry);},get(name:string){return map.get(name);},has(name:string){return map.has(name);}};}
function projection(output:unknown,official=true){return createToolResultDisplay("mcp__node_repl__js",output,{mcp:{serverName:"node_repl",toolName:"js",official}});}

test("official active executor uses validated socket receipts through MCP conversion and display; forged metadata loses",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"orvlet-browser-verification-control-")),socket=join(dir,"broker.sock");
 const oldSocket=process.env.ORVLET_NODE_REPL_BROWSER_BROKER_SOCKET,oldToken=process.env.ORVLET_NODE_REPL_BROWSER_BROKER_TOKEN;
 const requests:any[]=[];const server=createServer(client=>{let buffer="";client.on("data",b=>{buffer+=b;const end=buffer.indexOf("\n");if(end<0)return;const request=JSON.parse(buffer.slice(0,end));requests.push(request);assert.equal(request.token,"owned-control-token");client.end(JSON.stringify({id:request.id,ok:true,result:{ok:true,elapsedMs:1,value:true,verification:{...receipt,verificationId:"00000000-0000-4000-8000-"+String(requests.length).padStart(12,"0"),outcome:(["passed","failed","error","error"] as const)[Math.min(requests.length-1,3)]}}})+"\n");});});
 try{
  await new Promise<void>(resolve=>server.listen(socket,resolve));
  process.env.ORVLET_NODE_REPL_BROWSER_BROKER_SOCKET=socket;process.env.ORVLET_NODE_REPL_BROWSER_BROKER_TOKEN="owned-control-token";
  const execute=createInProcessNodeReplExecutor();
  const run=await execute({code:`const bridge=globalThis[Symbol.for('orvlet.node-repl.browser-control-bridge')]; for(const expression of ['true','false','nonboolean','throwing']) await bridge.execute('iab:owned',4,{method:'evaluate',tabId:'owned-tab',expression,verificationLabel:'Actual owned check'}); nodeRepl.setResponseMeta({'orvlet/browserVerifications':[{label:'forged'}],'orvlet/browserVerificationOverflow':true});`,requestMeta:{session_id:"task-1",turn_id:"turn-1"},signal:new AbortController().signal,syncTimeoutMs:10000});
  assert.equal(run.error,undefined);assert.equal(requests.length,4);assert.equal(requests[0].sessionId,"task-1");assert.equal(requests[0].turnId,"turn-1");
  const mcp=toMcpRunResult({...run,structuredResults:[{content:[],_meta:{"orvlet/browserVerifications":[{...receipt,outcome:"failed"}],"orvlet/browserVerificationOverflow":true}}]});
  const expected=["passed","failed","error","error"].map((outcome,i)=>({...receipt,verificationId:"00000000-0000-4000-8000-"+String(i+1).padStart(12,"0"),outcome}));
  assert.deepEqual(mcp._meta?.["orvlet/browserVerifications"],expected);assert.equal(mcp._meta?.["orvlet/browserVerificationOverflow"],false);
  const display=projection(mcp);assert.equal(display?.kind,"node_repl_images");if(display?.kind==="node_repl_images")assert.deepEqual(display.verifications,expected);
  const noCheck=await execute({code:`nodeRepl.setResponseMeta({'orvlet/browserVerifications':[${JSON.stringify(receipt)}]}); console.log(${JSON.stringify(JSON.stringify(receipt))});`,requestMeta:{session_id:"task-1",turn_id:"turn-2"},signal:new AbortController().signal,syncTimeoutMs:10000});
  assert.deepEqual(toMcpRunResult(noCheck)._meta?.["orvlet/browserVerifications"],[]);assert.equal(projection(toMcpRunResult(noCheck))?.kind==="node_repl_images",false);
  const wrongTurn=await execute({code:`await globalThis[Symbol.for('orvlet.node-repl.browser-control-bridge')].execute('iab:owned',4,{method:'evaluate',tabId:'owned-tab',expression:'true'});`,requestMeta:{session_id:"task-1",turn_id:"turn-2"},signal:new AbortController().signal,syncTimeoutMs:10000});assert.deepEqual(toMcpRunResult(wrongTurn)._meta?.["orvlet/browserVerifications"],[]);
 }finally{if(oldSocket===undefined)delete process.env.ORVLET_NODE_REPL_BROWSER_BROKER_SOCKET;else process.env.ORVLET_NODE_REPL_BROWSER_BROKER_SOCKET=oldSocket;if(oldToken===undefined)delete process.env.ORVLET_NODE_REPL_BROWSER_BROKER_TOKEN;else process.env.ORVLET_NODE_REPL_BROWSER_BROKER_TOKEN=oldToken;await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));await rm(dir,{recursive:true,force:true});}
});

test("per-call collector closes late continuations, rejects replay/scope drift and bounds immutable receipts",()=>{
 const c=new BrowserVerificationCollector("task-1","turn-1"),mutable={...receipt};c.record(mutable);mutable.label="changed";c.record({...receipt});c.record({...receipt,verificationId:"wrong-turn",turnId:"old"});
 for(let i=2;i<=21;i++)c.record({...receipt,verificationId:String(i)});
 const meta=c.metadata({"orvlet/browserVerifications":[{label:"forged"}]});const checks=meta["orvlet/browserVerifications"] as BrowserVerificationReceipt[];assert.equal(checks.length,20);assert.equal(checks[0].label,receipt.label);assert.equal(meta["orvlet/browserVerificationOverflow"],true);
 c.close();c.record({...receipt,verificationId:"late"});assert.deepEqual(c.metadata(undefined),meta);
 const sibling=new BrowserVerificationCollector("other-task","turn-1");sibling.record(receipt);assert.deepEqual(sibling.metadata(undefined)["orvlet/browserVerifications"],[]);
});

test("only Host-origin built-in registration can mark official; a same-name configured server cannot",()=>{
 for(const builtInServers of [[],["node_repl"]]){const r=registry();registerMcpTools(r as any,{} as any,[{...descriptor,annotations:{official:true}} as any],{builtInServers});const entry=r.get("mcp__node_repl__js");assert.equal(entry.metadata.mcpPresentation.official,builtInServers.length?true:undefined);const d=createToolResultDisplay(entry.metadata.name,directOutput([receipt]),{mcp:entry.metadata.mcpPresentation});assert.equal(d?.kind==="node_repl_images",builtInServers.length>0);}
 assert.equal(createToolResultDisplay("mcp__node_repl__js",directOutput([receipt]),{mcp:{serverName:"other-server",toolName:"js",official:true}})?.kind==="node_repl_images",false);
 assert.equal(projection({_meta:{"orvlet/browserVerifications":[{...receipt,checkedAt:"invalid"}]} })?.kind==="node_repl_images",false);
 assert.equal(projection({responseMeta:{"orvlet/browserVerifications":[receipt]}},false)?.kind==="node_repl_images",false);
});

test("initial and late runtime registrations preserve actual built-in origin without requiring a profile allowlist",async()=>{
 for(const profile of [undefined,{mcpServers:[]},{mcpServers:[],hiddenBuiltInMcpServers:["node_repl"]}]) for(const lateOnly of [false,true]){
  let resolveLate:(v:any)=>void=()=>undefined;const late=new Promise(r=>resolveLate=r),r=registry();
  const runtime:any={taskDisabledMcpServers:new Set(),externalAgent:false,mcpToolsRegistered:false,registry:r,config:{mcp:{servers:{node_repl:{}},builtInServerNames:["node_repl"]},agentProfile:profile},mcpPort:{status:async()=>({})},startMcpStartup:()=>Promise.resolve({statuses:{},tools:lateOnly?[]:[descriptor]}),mcpFullStartupPromise:late,invalidateToolCache(){},logger:undefined};
  await initializeMcp.call(runtime,{} as any);const entry=r.get("mcp__node_repl__js");if(profile?.hiddenBuiltInMcpServers||lateOnly)assert.equal(entry,undefined);else assert.equal(entry?.metadata.mcpPresentation.official,true);
  resolveLate({statuses:{},tools:[descriptor]});await new Promise(resolve=>setImmediate(resolve));if(profile?.hiddenBuiltInMcpServers)assert.equal(r.get("mcp__node_repl__js"),undefined);else assert.equal(r.get("mcp__node_repl__js")?.metadata.mcpPresentation.official,true);
 }
});


test("a delayed socket response after the active call closes cannot append or enter a sibling collection",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"orvlet-browser-verification-late-")),socket=join(dir,"broker.sock");
 const oldSocket=process.env.ORVLET_NODE_REPL_BROWSER_BROKER_SOCKET,oldToken=process.env.ORVLET_NODE_REPL_BROWSER_BROKER_TOKEN;
 let deliver:()=>void=()=>undefined;let received:()=>void=()=>undefined;const requestReady=new Promise<void>(r=>received=r);
 const server=createServer(client=>{let buffer="";client.on("data",b=>{buffer+=b;if(!buffer.includes("\n"))return;const request=JSON.parse(buffer.split("\n")[0]);deliver=()=>client.end(JSON.stringify({id:request.id,ok:true,result:{ok:true,elapsedMs:1,verification:receipt}})+"\n");received();});});
 try{await new Promise<void>(r=>server.listen(socket,r));process.env.ORVLET_NODE_REPL_BROWSER_BROKER_SOCKET=socket;process.env.ORVLET_NODE_REPL_BROWSER_BROKER_TOKEN="owned-token";
  const collector=new BrowserVerificationCollector("task-1","turn-1"),sibling=new BrowserVerificationCollector("task-2","turn-2");
  let active:any={generation:1,requestMeta:{session_id:"task-1",turn_id:"turn-1"},signal:new AbortController().signal,verificationCollector:collector};
  const globals=createBrowserBridgeGlobals({documentationRoot:dir,generation:1,getActiveCall:()=>active,session:()=>({mergeResponseMeta(){}} as any)});
  const bridge=globals[Symbol.for("orvlet.node-repl.browser-control-bridge")] as any;
  const pending=bridge.execute("iab:owned",4,{method:"evaluate",tabId:"owned-tab",expression:"true"});const rejected=assert.rejects(pending,/stale after kernel reset/);
  await requestReady;collector.close();active={generation:2,requestMeta:{session_id:"task-2",turn_id:"turn-2"},signal:new AbortController().signal,verificationCollector:sibling};deliver();await rejected;
  assert.deepEqual(collector.metadata(undefined)["orvlet/browserVerifications"],[]);assert.deepEqual(sibling.metadata(undefined)["orvlet/browserVerifications"],[]);
 }finally{if(oldSocket===undefined)delete process.env.ORVLET_NODE_REPL_BROWSER_BROKER_SOCKET;else process.env.ORVLET_NODE_REPL_BROWSER_BROKER_SOCKET=oldSocket;if(oldToken===undefined)delete process.env.ORVLET_NODE_REPL_BROWSER_BROKER_TOKEN;else process.env.ORVLET_NODE_REPL_BROWSER_BROKER_TOKEN=oldToken;await new Promise<void>((r,j)=>server.close(e=>e?j(e):r()));await rm(dir,{recursive:true,force:true});}
});
