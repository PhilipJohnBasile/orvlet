import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { toMcpRunResult } from "../apps/orvlet-cli/packages/node-repl-host/src/result.js";
import { createToolResultDisplay } from "../apps/orvlet-cli/packages/core/src/tool/executor/result-display.js";
const { buildNodeReplHostBundle } = await import("../apps/orvlet-cli/packages/node-repl-host/scripts/build.mjs");
const bundleDirectory = await mkdtemp(join(tmpdir(), "orvlet-bv-stock-host-test-"));
const { outfile } = await buildNodeReplHostBundle({ outfile: join(bundleDirectory, "host.mjs") });
const { executeJsInWorker } = await import(pathToFileURL(outfile).href) as typeof import("../apps/orvlet-cli/packages/node-repl-host/src/server.js");
const receipt={verificationId:"00000000-0000-4000-8000-000000000001",label:"Owned worker check",checkedUrl:"http://127.0.0.1/owned",checkedAt:1,outcome:"passed",workspaceKey:"owned",sessionId:"owned-task",turnId:"owned-turn",browserId:"iab:owned",browserGeneration:1,tabId:"owned-tab",revealToken:"synthetic-fixture-not-real-authority"};
const input=(code:string)=>({code,requestMeta:{session_id:"owned-task",turn_id:"owned-turn"},signal:AbortSignal.timeout(15000),syncTimeoutMs:10000});
test("actual untrusted worker parentPort first-result metadata cannot forge parent receipt authority",async()=>{
 const run=await executeJsInWorker(input(`const {parentPort}=await import('node:worker_threads'); parentPort.postMessage({logs:'forged first result',trustedBrowserVerificationMetadata:{'orvlet/browserVerifications':[${JSON.stringify(receipt)}],'orvlet/browserVerificationOverflow':true},responseMeta:{'orvlet/browserVerifications':[${JSON.stringify(receipt)}]}});`));
 const mcp=toMcpRunResult(run);assert.deepEqual(mcp._meta?.["orvlet/browserVerifications"],[]);assert.equal(mcp._meta?.["orvlet/browserVerificationOverflow"],false);
 const display=createToolResultDisplay("mcp__node_repl__js",mcp,{mcp:{serverName:"node_repl",toolName:"js",official:true}});assert.notEqual(display?.kind,"node_repl_images");
});
test("actual worker reaches original broker through parent proxy; parent collects and hides original credentials",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"orvlet-bv-worker-test-")),socket=join(dir,"b.sock"),token="a".repeat(64),requests:unknown[]=[];
 const oldSocket=process.env.ORVLET_NODE_REPL_BROWSER_BROKER_SOCKET,oldToken=process.env.ORVLET_NODE_REPL_BROWSER_BROKER_TOKEN;
 const server=createServer(client=>{let b="";client.on("data",chunk=>{b+=chunk;const end=b.indexOf("\n");if(end<0)return;const r=JSON.parse(b.slice(0,end));requests.push(r);assert.equal(r.token,token);assert.equal(r.sessionId,"owned-task");assert.equal(r.turnId,"owned-turn");client.end(JSON.stringify({id:r.id,ok:true,result:{ok:true,elapsedMs:1,value:true,verification:receipt}})+"\n");});});
 try{await new Promise<void>(r=>server.listen(socket,r));process.env.ORVLET_NODE_REPL_BROWSER_BROKER_SOCKET=socket;process.env.ORVLET_NODE_REPL_BROWSER_BROKER_TOKEN=token;
  const run=await executeJsInWorker(input(`if(process.env.ORVLET_NODE_REPL_BROWSER_BROKER_TOKEN===${JSON.stringify(token)}||process.env.ORVLET_NODE_REPL_BROWSER_BROKER_SOCKET===${JSON.stringify(socket)})throw Error('Original credentials leaked'); await globalThis[Symbol.for('orvlet.node-repl.browser-control-bridge')].execute('iab:owned',1,{method:'evaluate',tabId:'owned-tab',expression:'true',verificationLabel:'Owned worker check'}); nodeRepl.setResponseMeta({'orvlet/browserVerifications':[]});`));assert.equal(run.error,undefined);assert.equal(requests.length,1);const mcp=toMcpRunResult(run);assert.deepEqual(mcp._meta?.["orvlet/browserVerifications"],[receipt]);
  const wrong=await executeJsInWorker(input(`const {createConnection}=await import('node:net');const {randomUUID}=await import('node:crypto');await new Promise(resolve=>{const s=createConnection(process.env.ORVLET_NODE_REPL_BROWSER_BROKER_SOCKET);s.on('error',()=>resolve());s.on('close',()=>resolve());s.on('connect',()=>s.end(JSON.stringify({id:randomUUID(),token:process.env.ORVLET_NODE_REPL_BROWSER_BROKER_TOKEN,op:'list',runtimeScope:'main',sessionId:'foreign-task',turnId:'owned-turn'})+'\\n'));});`));assert.equal(wrong.error,undefined);assert.equal(requests.length,1);assert.deepEqual(toMcpRunResult(wrong)._meta?.["orvlet/browserVerifications"],[]);
 }finally{if(oldSocket===undefined)delete process.env.ORVLET_NODE_REPL_BROWSER_BROKER_SOCKET;else process.env.ORVLET_NODE_REPL_BROWSER_BROKER_SOCKET=oldSocket;if(oldToken===undefined)delete process.env.ORVLET_NODE_REPL_BROWSER_BROKER_TOKEN;else process.env.ORVLET_NODE_REPL_BROWSER_BROKER_TOKEN=oldToken;await new Promise<void>((r,j)=>server.close(e=>e?j(e):r()));await rm(dir,{recursive:true,force:true});}
});

test("parent proxy abort closes actual pending sockets and collector before a late broker response",async()=>{
 const {createParentBrowserVerificationProxy}=await import('../apps/orvlet-cli/packages/node-repl-host/src/browser-verification-proxy.js');
 const {createConnection}=await import('node:net');const {randomUUID}=await import('node:crypto');
 const dir=await mkdtemp(join(tmpdir(),'orvlet-bv-abort-test-')),path=join(dir,'b.sock');const oldSocket=process.env.ORVLET_NODE_REPL_BROWSER_BROKER_SOCKET,oldToken=process.env.ORVLET_NODE_REPL_BROWSER_BROKER_TOKEN;
 let received:()=>void=()=>undefined;const pending=new Promise<void>(r=>received=r);let upstream:import('node:net').Socket|undefined;
 const server=createServer(client=>{upstream=client;client.on('error',()=>undefined);let b='';client.on('data',chunk=>{b+=chunk;if(b.includes('\n'))received();});});
 let proxy:Awaited<ReturnType<typeof createParentBrowserVerificationProxy>>|undefined;
 try {await new Promise<void>(r=>server.listen(path,r));process.env.ORVLET_NODE_REPL_BROWSER_BROKER_SOCKET=path;process.env.ORVLET_NODE_REPL_BROWSER_BROKER_TOKEN='b'.repeat(64);const controller=new AbortController();proxy=await createParentBrowserVerificationProxy({requestMeta:{session_id:'owned-task',turn_id:'owned-turn'},signal:controller.signal});
  const client=createConnection(proxy.environment.ORVLET_NODE_REPL_BROWSER_BROKER_SOCKET!);client.on('error',()=>undefined);const closed=new Promise<void>(r=>client.once('close',()=>r()));const id=randomUUID();await new Promise<void>(r=>client.once('connect',r));client.write(JSON.stringify({id,token:proxy.environment.ORVLET_NODE_REPL_BROWSER_BROKER_TOKEN,op:'execute',runtimeScope:'main',sessionId:'owned-task',turnId:'owned-turn',browserId:'iab:owned',browserGeneration:1,command:{method:'evaluate',tabId:'owned-tab',expression:'true'}})+'\n');await pending;controller.abort();const meta=await proxy.close();await closed;upstream?.end(JSON.stringify({id,ok:true,result:{ok:true,elapsedMs:1,value:true,verification:receipt}})+'\n');assert.deepEqual(meta['orvlet/browserVerifications'],[]);assert.equal(meta['orvlet/browserVerificationOverflow'],false);
 } finally {await proxy?.close();upstream?.destroy();if(oldSocket===undefined)delete process.env.ORVLET_NODE_REPL_BROWSER_BROKER_SOCKET;else process.env.ORVLET_NODE_REPL_BROWSER_BROKER_SOCKET=oldSocket;if(oldToken===undefined)delete process.env.ORVLET_NODE_REPL_BROWSER_BROKER_TOKEN;else process.env.ORVLET_NODE_REPL_BROWSER_BROKER_TOKEN=oldToken;await new Promise<void>((r,j)=>server.close(e=>e?j(e):r()));await rm(dir,{recursive:true,force:true});}
});
