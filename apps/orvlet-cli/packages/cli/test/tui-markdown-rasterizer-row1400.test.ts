import assert from "node:assert/strict";
import { test } from "node:test";
import { PNG } from "pngjs";
import type { Page, BrowserContext } from "playwright-core";
import * as contract from "@orvlet/tui";
import { TUI_RASTER_LIMITS, TUI_RASTER_VERSION, type TuiRasterRequest } from "@orvlet/tui";
import {
  createTuiMarkdownRasterizer, decodeMarkdownPng, MARKDOWN_RENDERER_ORIGIN, rendererAssetForUrl,
  type MarkdownAssets,
} from "../src/tui-markdown-rasterizer.js";
import { markdownBrowserOptions, type MarkdownBrowser } from "../src/tui-markdown-raster-launch.js";
import { tuiPreferencesFileSchema } from "../src/tui-preferences/file.js";
const request=(epoch=1):TuiRasterRequest=>({version:1,requestId:"request_"+epoch,epoch,kind:"display-math",source:"x^2",widthCells:80,theme:"dark"});
const pixels=new Uint8Array([255,0,0,255,0,255,0,128]);
const png=PNG.sync.write({width:2,height:1,data:pixels});
const browserPixels=new Uint8Array(640*4);browserPixels.set(pixels);
const browserPng=PNG.sync.write({width:640,height:1,data:browserPixels});
const assets:MarkdownAssets=new Map([["/index.html",{bytes:new TextEncoder().encode("owned"),contentType:"text/html"}]]);
function fakeBrowser(control:{evaluate?:(r:TuiRasterRequest)=>Promise<{width:number;height:number}>;close?:()=>Promise<void>}={}) {
  const events:string[]=[];let observed:TuiRasterRequest|undefined;
  const page={
    on:()=>{},routeWebSocket:async()=>{events.push("websocket-denied");},route:async()=>{events.push("route-installed");},
    goto:async()=>{events.push("load");},evaluate:async(_fn:unknown,r:TuiRasterRequest)=>{observed=r;events.push("layout");return control.evaluate?.(r)??{width:r.widthCells*8,height:1};},
    screenshot:async()=>{events.push("screenshot");return browserPng;},close:async()=>{events.push("page-close");},
  } as unknown as Page;
  const owned:MarkdownBrowser={context:{newPage:async()=>{events.push("page");return page;}} as unknown as BrowserContext,
    dispose:async()=>{events.push("browser-close-start");await control.close?.();events.push("browser-close-end");}};
  return {owned,events,get observed(){return observed;}};
}
test("production PNG decoder preserves actual encoded pixels, alpha and CRC; refuses dimensions before allocation", () => {
  assert.deepEqual(decodeMarkdownPng(png,{width:2,height:1},TUI_RASTER_LIMITS),pixels);
  const opaque=new Uint8Array([255,0,0,255,0,255,0,255]);
  const rgb=PNG.sync.write({width:2,height:1,data:opaque},{colorType:2});
  assert.equal(rgb[25],2);assert.deepEqual(decodeMarkdownPng(rgb,{width:2,height:1},TUI_RASTER_LIMITS),opaque);
  const oversized=Buffer.from(png);oversized.writeUInt32BE(1_048_577,16);
  assert.throws(()=>decodeMarkdownPng(oversized,{width:1_048_577,height:1},TUI_RASTER_LIMITS),/invalid-raster/u);
  assert.throws(()=>decodeMarkdownPng(png,{width:1,height:2},TUI_RASTER_LIMITS),/invalid-raster/u);
  const corrupt=Buffer.from(png);corrupt[corrupt.length-1]^=1;
  assert.throws(()=>decodeMarkdownPng(corrupt,{width:2,height:1},TUI_RASTER_LIMITS));
  assert.throws(()=>decodeMarkdownPng(new Uint8Array(4_194_305),{width:2,height:1},TUI_RASTER_LIMITS),/invalid-raster/u);
});
test("only exact manifest-origin GET assets are fulfilled; external, query and credential routes fail", () => {
  assert.ok(rendererAssetForUrl(assets,MARKDOWN_RENDERER_ORIGIN+"/index.html","GET"));
  for(const url of ["https://example.org/index.html",MARKDOWN_RENDERER_ORIGIN+"/index.html?x=1",MARKDOWN_RENDERER_ORIGIN+"/%2e%2e/index.html","file:///index.html","https://user:pass@orvlet-markdown.invalid/index.html"]) {
    assert.equal(rendererAssetForUrl(assets,url,"GET"),undefined);
  }
  assert.equal(rendererAssetForUrl(assets,MARKDOWN_RENDERER_ORIGIN+"/index.html","POST"),undefined);
});
test("layout request travels as data and decoded result is tagged with the matching epoch/digest", async () => {
  const fake=fakeBrowser();
  const port=createTuiMarkdownRasterizer({contract,assetManifestUrl:new URL("file:///owned/manifest.json"),settings:Promise.resolve({mode:"auto"}),env:{},
    launch:async()=>fake.owned,readAssets:async()=>assets});
  const result=await port.render(request(),new AbortController().signal);
  assert.equal(result.status,"ok");
  if(result.status==="ok"){assert.equal(result.epoch,1);assert.equal(result.rendererVersion,TUI_RASTER_VERSION);assert.deepEqual(result.rgba,browserPixels);}
  assert.deepEqual(fake.observed,request());
  assert.ok(fake.events.indexOf("route-installed")<fake.events.indexOf("load"));
  await port.dispose();assert.equal(fake.events.at(-1),"browser-close-end");
});
test("cancellation waits for owned browser cleanup before queued replacement begins", async () => {
  let releaseClose:()=>void=()=>{};let beganLayout:()=>void=()=>{};
  const started=new Promise<void>(resolve=>{beganLayout=resolve;});
  const fake=fakeBrowser({evaluate:async()=>{beganLayout();return new Promise(()=>{});},
    close:()=>new Promise(resolve=>{releaseClose=resolve;})});
  const next=fakeBrowser();let launches=0;
  const port=createTuiMarkdownRasterizer({contract,assetManifestUrl:new URL("file:///owned/manifest.json"),settings:Promise.resolve({mode:"auto"}),env:{},
    launch:async()=>++launches===1?fake.owned:next.owned,readAssets:async()=>assets});
  const cancel=new AbortController();const first=port.render(request(),cancel.signal);await started;
  const second=port.render(request(2),new AbortController().signal);cancel.abort();
  await new Promise(resolve=>setTimeout(resolve,20));assert.equal(launches,1);assert.equal(fake.events.at(-1),"browser-close-start");
  releaseClose();assert.deepEqual(await first,{status:"cancelled"});
  assert.equal((await second).status,"ok");assert.equal(launches,2);
  await port.dispose();
});
test("unavailable browser, mode off and invalid source never retry or enable model tools", async () => {
  let launched=0;
  const options={contract,assetManifestUrl:new URL("file:///owned/manifest.json"),settings:Promise.resolve({mode:"auto" as const}),env:{},
    launch:async()=>{launched++;throw new Error("fixture unavailable");},readAssets:async()=>assets};
  const port=createTuiMarkdownRasterizer(options);
  assert.deepEqual(await port.render({...request(),kind:"mermaid",source:"%%{init: {}}%%\ngraph TD"},new AbortController().signal),{status:"fallback",reason:"invalid-source"});
  assert.equal(launched,0);
  assert.deepEqual(await port.render(request(),new AbortController().signal),{status:"fallback",reason:"unavailable"});
  assert.deepEqual(await port.render(request(2),new AbortController().signal),{status:"fallback",reason:"disposed"});assert.equal(launched,1);
  const off=createTuiMarkdownRasterizer({...options,settings:Promise.resolve({mode:"off"})});
  assert.deepEqual(await off.render(request(),new AbortController().signal),{status:"fallback",reason:"unavailable"});assert.equal(launched,1);
  await port.dispose();await off.dispose();
});
test("launch contract retains Chromium sandbox and no downloads; graphics config is separate", () => {
  const options=markdownBrowserOptions("/owned/browser",{TMPDIR:"/owned/tmp"});
  assert.equal(options.chromiumSandbox,true);assert.equal(options.acceptDownloads,false);assert.equal(options.offline,true);
  assert.ok(!options.args.some(arg=>arg.includes("remote-debugging-port")||arg==="--no-sandbox"));
  assert.deepEqual(tuiPreferencesFileSchema.parse({markdownGraphics:{mode:"off"}}).markdownGraphics,{mode:"off"});
  assert.equal(tuiPreferencesFileSchema.safeParse({markdownGraphics:{mode:"auto",browserExecutable:"relative"}}).success,false);
  assert.equal(tuiPreferencesFileSchema.safeParse({markdownGraphics:{mode:"auto",browserExecutable:"/owned/browser\0"}}).success,false);
});

test("repeated disposal shares process cleanup and cannot acknowledge an in-flight close early", async () => {
  let release:()=>void=()=>{};
  const fake=fakeBrowser({close:()=>new Promise(resolve=>{release=resolve;})});
  const port=createTuiMarkdownRasterizer({contract,assetManifestUrl:new URL("file:///owned/manifest.json"),settings:Promise.resolve({mode:"auto"}),env:{},
    launch:async()=>fake.owned,readAssets:async()=>assets});
  assert.equal((await port.render(request(),new AbortController().signal)).status,"ok");
  let finished=false;const first=port.dispose();const second=port.dispose().then(()=>{finished=true;});
  await new Promise(resolve=>setTimeout(resolve,10));assert.equal(finished,false);
  release();await Promise.all([first,second]);assert.equal(fake.events.filter(event=>event==="browser-close-start").length,1);
});
test("failed cleanup disables replacement even after a source cancellation", async () => {
  let started:()=>void=()=>{};const layout=new Promise<void>(resolve=>{started=resolve;});
  const fake=fakeBrowser({evaluate:async()=>{started();return new Promise(()=>{});},close:async()=>{throw new Error("fixture cleanup failed");}});
  let launches=0;
  const port=createTuiMarkdownRasterizer({contract,assetManifestUrl:new URL("file:///owned/manifest.json"),settings:Promise.resolve({mode:"auto"}),env:{},
    launch:async()=>{launches++;return fake.owned;},readAssets:async()=>assets});
  const abort=new AbortController();const first=port.render(request(),abort.signal);await layout;abort.abort();
  await first;
  assert.deepEqual(await port.render(request(2),new AbortController().signal),{status:"fallback",reason:"disposed"});
  assert.equal(launches,1);await assert.rejects(port.dispose(), /cleanup/u);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}
const delayedContract = { ...contract, TUI_RASTER_LIMITS: { ...TUI_RASTER_LIMITS, launchMs: 10, cleanupMs: 80 } } as typeof contract;
const delayedOptions = { contract: delayedContract, assetManifestUrl: new URL("file:///owned/manifest.json"),
  settings: Promise.resolve({ mode: "auto" as const }), env: {}, readAssets: async () => assets };

test("late launch remains owned until dispose closes its browser and cleanup settles", async () => {
  const launched = deferred<MarkdownBrowser>(), cleanup = deferred<void>(), began = deferred<void>();
  const events: string[] = [];
  const port = createTuiMarkdownRasterizer({ ...delayedOptions, launch: () => launched.promise });
  try {
    assert.deepEqual(await port.render(request(), new AbortController().signal), { status: "fallback", reason: "unavailable" });
    const disposing = port.dispose().then(() => { events.push("dispose-acknowledged"); });
    launched.resolve({ context: {} as BrowserContext, dispose: async () => {
      events.push("late-close-start"); began.resolve(); await cleanup.promise; events.push("late-close-end");
    } });
    await began.promise;
    assert.equal(events.includes("dispose-acknowledged"), false);
    cleanup.resolve(); await disposing;
    assert.deepEqual(events, ["late-close-start", "late-close-end", "dispose-acknowledged"]);
  } finally { cleanup.resolve(); launched.resolve({ context: {} as BrowserContext, dispose: async () => {} }); }
});

test("late rejected launch owns no browser and allows normal disposal", async () => {
  const launched = deferred<MarkdownBrowser>();
  const port = createTuiMarkdownRasterizer({ ...delayedOptions, launch: () => launched.promise });
  assert.deepEqual(await port.render(request(), new AbortController().signal), { status: "fallback", reason: "unavailable" });
  const disposal = port.dispose(); launched.reject(new Error("controlled refusal before process"));
  await disposal; await port.dispose();
});

test("failed late owned close is retained by repeated disposal and blocks replacement", async () => {
  const launched = deferred<MarkdownBrowser>(); let closes = 0; let launches = 0;
  const port = createTuiMarkdownRasterizer({ ...delayedOptions, launch: () => { launches++; return launched.promise; } });
  assert.deepEqual(await port.render(request(), new AbortController().signal), { status: "fallback", reason: "unavailable" });
  const disposal = port.dispose();
  launched.resolve({ context: {} as BrowserContext, dispose: async () => { closes++; throw new Error("controlled child close failure"); } });
  await assert.rejects(disposal, /cleanup/u); await assert.rejects(port.dispose(), /cleanup/u);
  assert.deepEqual(await port.render(request(2), new AbortController().signal), { status: "fallback", reason: "disposed" });
  assert.equal(closes, 1); assert.equal(launches, 1);
});

test("unsettled launch rejects bounded disposal and still closes a subsequently owned browser", async () => {
  const launched = deferred<MarkdownBrowser>(), closed = deferred<void>();
  const port = createTuiMarkdownRasterizer({ ...delayedOptions, launch: () => launched.promise });
  assert.deepEqual(await port.render(request(), new AbortController().signal), { status: "fallback", reason: "unavailable" });
  const disposal = port.dispose(); await assert.rejects(disposal, /cleanup-unsettled/u);
  launched.resolve({ context: {} as BrowserContext, dispose: async () => { closed.resolve(); } });
  await closed.promise; await assert.rejects(port.dispose(), /cleanup-unsettled/u);
});

test("active owned close failure cannot later acknowledge disposal success", async () => {
  let closes = 0;
  const port = createTuiMarkdownRasterizer({ ...delayedOptions, launch: async () => ({
    context: { newPage: async () => { throw new Error("controlled page failure"); } } as unknown as BrowserContext,
    dispose: async () => { closes++; throw new Error("controlled child remains live"); },
  }) });
  assert.deepEqual(await port.render(request(), new AbortController().signal), { status: "fallback", reason: "disposed" });
  await assert.rejects(port.dispose(), /cleanup/u); await assert.rejects(port.dispose(), /cleanup/u);
  assert.equal(closes, 1);
});
