import assert from "node:assert/strict";
import { test } from "node:test";
import { DesktopBrowserScreenshotSurfaceCoordinator } from "../packages/desktop/src/main/browserView/browserScreenshotSurfaceCoordinator.js";
import type { BrowserViewScreenshotSurfacePreparePayload } from "@orvlet/shared";
test("ready requires exact native human owner, execution generation, remote scope and renderer", async () => {
  let payload!: BrowserViewScreenshotSurfacePreparePayload;
  const releases: unknown[] = [];
  const coordinator = new DesktopBrowserScreenshotSurfaceCoordinator({timeoutMs: 1000,
    sendPrepare: (_window, value) => {payload=value; return true;}, sendRelease: (_window,value)=>releases.push(value)});
  const controller = new AbortController();
  const pending = coordinator.prepare({requestId:"r", windowId:7, workspaceKey:"identity", sessionId:"child",
    surfaceOwnerSessionId:"human", remoteSessionId:"remote", browserId:"iab", browserGeneration:2,
    tabId:"human-tab", webContentsId:9, viewport:{width:900,height:700}, signal:controller.signal});
  let resolved=false; void pending.then(()=>{resolved=true;});
  for (const delta of [{surfaceOwnerSessionId:"other"}, {remoteSessionId:"other"}, {browserGeneration:1}]) {
    coordinator.handleReady({windowId:7,senderWebContentsId:10,payload:{...payload,...delta,surfaceScale:1}});
    await Promise.resolve(); assert.equal(resolved,false);
  }
  coordinator.handleReady({windowId:8,senderWebContentsId:10,payload:{...payload,surfaceScale:1}});
  await Promise.resolve(); assert.equal(resolved,false);
  coordinator.handleReady({windowId:7,senderWebContentsId:10,payload:{...payload,surfaceScale:1}});
  const lease=await pending; lease.release();
  assert.equal(releases.length,1); assert.equal((releases[0] as typeof payload).surfaceOwnerSessionId,"human");
  coordinator.dispose();
});
test("malformed native shell scope fails before prepare IPC; aborted acquisition releases its exact scope", async () => {
  const prepares: unknown[]=[]; const releases: unknown[]=[];
  const coordinator=new DesktopBrowserScreenshotSurfaceCoordinator({sendPrepare:(_w,p)=>{prepares.push(p);return true;},sendRelease:(_w,p)=>releases.push(p)});
  const controller=new AbortController();
  const input={requestId:"r",windowId:7,workspaceKey:"identity",sessionId:"child",browserId:"iab",browserGeneration:2,
    tabId:"human",webContentsId:9,viewport:{width:900,height:700},signal:controller.signal};
  await assert.rejects(coordinator.prepare({...input,surfaceOwnerSessionId:""}),/valid owner scope/);
  assert.equal(prepares.length,0);
  const pending=coordinator.prepare({...input,surfaceOwnerSessionId:"human"}); controller.abort();
  await assert.rejects(pending,/cancelled/); assert.equal(releases.length,1); coordinator.dispose();
});
