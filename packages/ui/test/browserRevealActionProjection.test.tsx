import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { BrowserVerificationReceipt, IPlatformService } from "@orvlet/shared";
import { BrowserVerificationCard } from "../src/browser-use/BrowserVerificationCard.js";
import { ToolCallBlock } from "../src/ToolCallBlocks.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ArtifactOpenerProvider } from "../src/artifacts/ArtifactOpenerContext.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { ConfirmDialogHost } from "../src/ConfirmDialog.js";
import { toolCallRowToLegacyNode } from "../src/v4/toolCallRowAdapter.js";
import { toolCallRowSchema } from "@orvlet/shared/orvlet-protocol-v4";
import { projectToolCallNodeForDisplay } from "../src/ToolCallBlocks/secretMasking.js";
import { readBrowserVerificationEvidence } from "../src/browser-use/browserVerificationEvidence.js";
import { testDom } from "./domGlobals.js";
Object.assign(globalThis, { React });
testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
const secret="sk-proj-Q7rT2mX9vLp4Kd8Wz3Hn6Yb1";
const receipt: BrowserVerificationReceipt={verificationId:"00000000-0000-4000-8000-000000000001",label:"Owned check",
 checkedUrl:"http://127.0.0.1/checked?api_key="+secret,checkedAt:1,outcome:"passed",message:"Bearer "+secret,
 workspaceKey:"remote:project",remoteSessionId:"remote-1",sessionId:"task-1",turnId:"turn-1",
 browserId:"iab:agent",browserGeneration:4,tabId:"tab-1",revealToken:"a".repeat(64)};
function source(){return toolCallRowToLegacyNode(toolCallRowSchema.parse({kind:"toolCall",rowId:1,turnId:"turn-1",createdAt:1,createdAtSeq:1,
 toolCallId:"tool-1",toolName:"mcp__node_repl__js",status:"success",inputText:"",input:{title:"Owned check",code:""},
 output:{text:"Owned check finished",display:{kind:"node_repl_images",verifications:[receipt]}}}));}
test("display projection changes signed bytes while source action evidence stays intact",()=>{
 const node=source();const before=JSON.stringify(node);const display=projectToolCallNodeForDisplay(node);
 const raw=readBrowserVerificationEvidence(node.toolCall)[0]!;const shown=readBrowserVerificationEvidence(display.node.toolCall)[0]!;
 assert.ok(display.maskedCount>0);assert.notEqual(shown.revealToken,raw.revealToken);assert.notEqual(JSON.stringify(shown),JSON.stringify(raw));
 assert.deepEqual(raw,receipt);assert.ok(Object.isFrozen(raw));assert.equal(JSON.stringify(node),before);
});
test("actual tool card uses original action bytes before and after Show/Hide; presentation remains separate",async()=>{
 const node=source(),before=JSON.stringify(node),calls: unknown[]=[];
 const container=testDom.window.document.createElement("div");testDom.window.document.body.append(container);const root=createRoot(container);
 const platform={browserViewRevealVerification:async(request:unknown)=>{calls.push(request);return {revealed:true};}} as IPlatformService;
 const flush=()=>act(async()=>{await new Promise(resolve=>setTimeout(resolve,10));});
 const click=async(button:Element|null)=>{assert.ok(button);await act(async()=>{(button as HTMLButtonElement).click();});await flush();};
 const revealButton=()=>[...container.querySelectorAll("button")].find(b=>b.textContent==="Reveal checked tab")!;
 try{
  await act(async()=>root.render(<OrvletIntlProvider><PlatformProvider platform={platform}><ArtifactOpenerProvider available taskId="task-1"
   workspacePath="/same/path" workspaceIdentity="remote:project" remoteSessionId="remote-1" onOpen={()=>assert.fail("No artifact navigation")}>
   <ToolCallBlock toolCallNode={node} workspacePath="/same/path" /></ArtifactOpenerProvider></PlatformProvider><ConfirmDialogHost /></OrvletIntlProvider>));await flush();
  assert.equal(container.innerHTML.includes(secret),false);assert.equal(container.innerHTML.includes(receipt.revealToken!),false);
  await click(revealButton());assert.deepEqual(calls[0],{verification:receipt,workspaceKey:receipt.workspaceKey,remoteSessionId:"remote-1",sessionId:"task-1",turnId:"turn-1"});
  await click(container.querySelector('[data-testid="secret-reveal"]'));
  await click([...testDom.window.document.querySelectorAll('[data-testid="secret-reveal-confirm"] button')].find(b=>b.textContent?.startsWith("Show secrets"))??null);
  assert.equal(container.innerHTML.includes(secret),true);assert.equal(container.innerHTML.includes(receipt.revealToken!),false);
  await click(revealButton());assert.deepEqual(calls[1],calls[0]);
  await click(container.querySelector('[data-testid="secret-hide"]'));assert.equal(container.innerHTML.includes(secret),false);
  await click(revealButton());assert.deepEqual(calls[2],calls[0]);assert.equal(JSON.stringify(node),before);
 }finally{await act(async()=>root.unmount());container.remove();}
});

test("missing source action or mismatched raw owner cannot reveal through matching display",async()=>{
 const container=testDom.window.document.createElement("div");testDom.window.document.body.append(container);const root=createRoot(container);
 let calls=0;const platform={browserViewRevealVerification:async()=>{calls++;return {revealed:true};}} as IPlatformService;
 const shown=readBrowserVerificationEvidence(projectToolCallNodeForDisplay(source()).node.toolCall)[0]!;
 try{
  for(const action of [null,{...receipt,sessionId:"other-task"},{...receipt,verificationId:"00000000-0000-4000-8000-000000000002"}]){
   await act(async()=>root.render(<PlatformProvider platform={platform}><ArtifactOpenerProvider available taskId="task-1"
    workspaceIdentity="remote:project" remoteSessionId="remote-1" onOpen={()=>assert.fail("No navigation")}>
    <BrowserVerificationCard verification={shown} actionVerification={action} /></ArtifactOpenerProvider></PlatformProvider>));
   const button=container.querySelector<HTMLButtonElement>("button")!;assert.equal(button.disabled,true);
   await act(async()=>button.click());assert.equal(calls,0);assert.equal(container.innerHTML.includes(secret),false);
  }
 }finally{await act(async()=>root.unmount());container.remove();}
});
