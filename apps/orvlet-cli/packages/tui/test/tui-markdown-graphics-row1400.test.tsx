import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { testRender } from "@mbears/opentui-react/test-utils";
import { MarkdownText } from "../src/app-markdown.js";
import { completedGraphicalToken, prepareTerminalMarkdown } from "../src/app-markdown-extensions.js";
import { rasterCellIntensities, TuiMarkdownGraphics, TuiMarkdownGraphicsProvider } from "../src/app-markdown-graphics.js";
import { admittedGraphicalSource, isTuiRasterRequest, TUI_RASTER_VERSION, type TuiRasterRequest, type TuiRasterResult } from "../src/app-markdown-raster.js";
async function render(element: React.ReactElement) {
  let setup!: Awaited<ReturnType<typeof testRender>>;
  await React.act(async()=>{setup=await testRender(element,{width:80,height:40});});
  return setup;
}
const fence=String.fromCharCode(96).repeat(3);
function raster(r: TuiRasterRequest): TuiRasterResult {
  return { status: "ok", requestId: r.requestId, epoch: r.epoch, sourceDigest: "a".repeat(64),
    rendererVersion: TUI_RASTER_VERSION, width: r.widthCells * 8, height: 1, rgba: new Uint8Array(r.widthCells * 8 * 4).fill(255) };
}
test("closed graphical fences preserve source; incomplete streams and ordinary code never enter the port", () => {
  const open=fence+"mermaid\nflowchart LR\nA-->B";
  assert.equal(prepareTerminalMarkdown(open, { graphics: true }), open);
  assert.equal(completedGraphicalToken({ type:"code", lang:"mermaid", text:"flowchart LR\nA-->B", raw:open }), undefined);
  const closed=open+"\n"+fence;
  assert.equal(prepareTerminalMarkdown(closed, { graphics:true }), closed);
  assert.deepEqual(completedGraphicalToken({type:"code",lang:"mermaid",text:"flowchart LR\nA-->B",raw:closed}), {
    kind:"mermaid",source:"flowchart LR\nA-->B",
  });
  assert.match(prepareTerminalMarkdown("$$\\frac{1}{2}$$", {graphics:true}), /orvlet-display-math/u);
  const ordinary=fence+"ts\n$$x$$\n"+fence;
  assert.equal(prepareTerminalMarkdown(ordinary, {graphics:true}), ordinary);
  assert.equal(completedGraphicalToken({type:"code",lang:"mermaid",text:"graph TD",raw:fence+"mermaid\ngraph TD\n"+fence.slice(1)}), undefined);
});
test("policy directives, interactive references and UTF-8 limits retain bounded text fallback", () => {
  for (const source of ["%%{init: {}}%%\ngraph TD\nA-->B", "---\nconfig:\n  securityLevel: loose\n---\ngraph TD", "graph TD\nclick A href \"https://example.org\"","graph TD\nA[<img src=x>]"]) {
    assert.equal(admittedGraphicalSource("mermaid",source),false);
    assert.match(prepareTerminalMarkdown(fence+"mermaid\n"+source+"\n"+fence,{graphics:true}), /Source:|drawn as text/u);
  }
  assert.equal(isTuiRasterRequest({version:1,requestId:"bounded",epoch:0,kind:"display-math",source:"界".repeat(12_000),widthCells:80,theme:"dark"}),false);
  const preview=prepareTerminalMarkdown("界".repeat(100_000), {graphics:true});
  assert.ok(new TextEncoder().encode(preview).length < 263_000);
  assert.match(preview,/preview truncated/u);
});
test("source/width/theme cancellation excludes late completion from cache", async () => {
  const waits: {request:TuiRasterRequest;signal:AbortSignal;resolve:(r:TuiRasterResult)=>void}[]=[];
  const owner=new TuiMarkdownGraphics({render:(request,signal)=>new Promise(resolve=>waits.push({request,signal,resolve})),dispose:async()=>{}});
  const old=new AbortController();
  const first=owner.request("mermaid","graph TD\nA-->B",80,"dark",old.signal);
  await Promise.resolve(); old.abort();
  const current=owner.request("mermaid","graph TD\nA-->B",40,"light",new AbortController().signal);
  await Promise.resolve();
  waits[1]!.resolve(raster(waits[1]!.request)); assert.ok(await current);
  waits[0]!.resolve(raster(waits[0]!.request)); assert.equal(await first,undefined);
  assert.equal(waits[0]!.signal.aborted,true);
  const again=owner.request("mermaid","graph TD\nA-->B",80,"dark",new AbortController().signal);
  await Promise.resolve(); assert.equal(waits.length,3); waits[2]!.resolve(raster(waits[2]!.request)); await again;
  await owner.dispose();
});
test("one block cancellation leaves another lease live; disposed projection refuses late result", async () => {
  let disposeCount=0;
  const waits: {request:TuiRasterRequest;signal:AbortSignal;resolve:(r:TuiRasterResult)=>void}[]=[];
  const owner=new TuiMarkdownGraphics({render:(request,signal)=>new Promise(resolve=>waits.push({request,signal,resolve})),dispose:async()=>{disposeCount++;}});
  const one=new AbortController(),two=new AbortController();
  const first=owner.request("display-math","x^2",80,"dark",one.signal);
  const second=owner.request("display-math","x^2",80,"dark",two.signal);
  await Promise.resolve();one.abort();
  assert.equal(waits[1]!.signal.aborted,false);
  await owner.dispose();assert.equal(waits[1]!.signal.aborted,true);
  for(const w of waits)w.resolve(raster(w.request));
  assert.equal(await first,undefined);assert.equal(await second,undefined);
  await owner.dispose();assert.equal(disposeCount,1);
});
test("decoded RGBA produces theme-correct cells and transparent pixels do not invent ink", () => {
  const r={width:2,height:1,rgba:new Uint8Array([255,255,255,255,0,0,0,0])};
  assert.deepEqual(Array.from(rasterCellIntensities(r,2,1,"dark")),[1,0]);
  assert.ok(rasterCellIntensities(r,2,1,"light").every(value=>Math.abs(value)<1e-6));
});
test("production Markdown renderNode enters port only after closure and retains selectable source", async () => {
  const requests:TuiRasterRequest[]=[];
  const port={render:async(r:TuiRasterRequest)=>{requests.push(r);return raster(r);},dispose:async()=>{}};
  const open=fence+"mermaid\nflowchart LR\nA-->B";
  const setup=await render(React.createElement(TuiMarkdownGraphicsProvider,{port,children:React.createElement(MarkdownText,{content:open,streaming:true})}));
  try {
    for(let at=0;at<8;at++){await setup.renderOnce();await new Promise(r=>setTimeout(r,10));}
    assert.equal(requests.length,0);
  } finally {React.act(()=>setup.renderer.destroy());}
  const closed=await render(React.createElement(TuiMarkdownGraphicsProvider,{port,children:React.createElement(MarkdownText,{content:open+"\n"+fence,streaming:false})}));
  try {
    for(let at=0;at<60 && requests.length===0;at++){await closed.renderOnce();await new Promise(r=>setTimeout(r,10));}
    assert.ok(requests.length>0);
    await closed.renderOnce();
    assert.match(closed.captureCharFrame(),/Mermaid source:/u);
    assert.match(closed.captureCharFrame(),/A-->B/u);
  } finally {React.act(()=>closed.renderer.destroy());}
});

test("pending admission and cache eviction remain bounded across independent visible blocks", async () => {
  const waits: {request:TuiRasterRequest;resolve:(r:TuiRasterResult)=>void}[]=[];
  const owner=new TuiMarkdownGraphics({render:(request)=>new Promise(resolve=>waits.push({request,resolve})),dispose:async()=>{}});
  const pending=Array.from({length:8},(_,i)=>owner.request("display-math","x_"+i,80,"dark",new AbortController().signal));
  assert.equal(await owner.request("display-math","ninth",80,"dark",new AbortController().signal),undefined);
  await Promise.resolve(); assert.equal(waits.length,8);
  for(const wait of waits)wait.resolve(raster(wait.request));await Promise.all(pending);
  for(let i=8;i<33;i++){
    const result=owner.request("display-math","x_"+i,80,"dark",new AbortController().signal);
    await Promise.resolve();waits.at(-1)!.resolve(raster(waits.at(-1)!.request));await result;
  }
  const evicted=owner.request("display-math","x_0",80,"dark",new AbortController().signal);
  await Promise.resolve();assert.equal(waits.length,34);waits.at(-1)!.resolve(raster(waits.at(-1)!.request));await evicted;
  await owner.dispose();
});
test("foreign epoch, bad RGBA length and incorrect renderer version do not enter the projection", async () => {
  for(const mutate of [
    (r:Extract<TuiRasterResult,{status:"ok"}>)=>({...r,epoch:r.epoch+1}),
    (r:Extract<TuiRasterResult,{status:"ok"}>)=>({...r,rgba:new Uint8Array(1)}),
    (r:Extract<TuiRasterResult,{status:"ok"}>)=>({...r,width:1,height:4096,rgba:new Uint8Array(4096*4)}),
    (r:Extract<TuiRasterResult,{status:"ok"}>)=>({...r,rendererVersion:"foreign"}),
  ]){
    const owner=new TuiMarkdownGraphics({render:async(r)=>mutate(raster(r) as Extract<TuiRasterResult,{status:"ok"}>) as TuiRasterResult,dispose:async()=>{}});
    assert.equal(await owner.request("display-math","x",80,"dark",new AbortController().signal),undefined);
    await owner.dispose();
  }
});

test("production width below admission cancels pending raster and excludes its late reply on restore", async () => {
  const waits: {request:TuiRasterRequest;signal:AbortSignal;resolve:(r:TuiRasterResult)=>void}[]=[];
  const port={render:(request:TuiRasterRequest,signal:AbortSignal)=>new Promise<TuiRasterResult>(resolve=>waits.push({request,signal,resolve})),dispose:async()=>{}};
  const setup=await render(React.createElement(TuiMarkdownGraphicsProvider,{port,children:React.createElement(MarkdownText,{content:fence+"mermaid\ngraph TD\nA-->B\n"+fence})}));
  try {
    for(let i=0;i<50 && !waits.length;i++){await setup.renderOnce();await new Promise(resolve=>setTimeout(resolve,10));}
    assert.equal(waits.length,1);
    setup.resize(10,40);
    for(let i=0;i<5 && !waits[0]!.signal.aborted;i++)await setup.renderOnce();
    assert.equal(waits[0]!.signal.aborted,true);
    waits[0]!.resolve(raster(waits[0]!.request));await Promise.resolve();await setup.renderOnce();
    setup.resize(80,40);
    for(let i=0;i<50 && waits.length<2;i++){await setup.renderOnce();await new Promise(resolve=>setTimeout(resolve,10));}
    assert.equal(waits.length,2);assert.equal(waits[1]!.request.widthCells,80);
    waits[1]!.resolve(raster(waits[1]!.request));await setup.renderOnce();
  } finally {React.act(()=>setup.renderer.destroy());}
});

test("a one-or-two-cell width shift keeps the finished layout; a real resize requests a new one", async () => {
  const requests:TuiRasterRequest[]=[];
  const port={render:async(r:TuiRasterRequest)=>{requests.push(r);return {...raster(r),height:64,rgba:new Uint8Array(r.widthCells*8*64*4).fill(255)} as TuiRasterResult;},dispose:async()=>{}};
  const setup=await render(React.createElement(TuiMarkdownGraphicsProvider,{port,children:React.createElement(MarkdownText,{content:fence+"mermaid\ngraph TD\nA-->B\n"+fence})}));
  try {
    for(let i=0;i<60 && requests.length<1;i++){await setup.renderOnce();await new Promise(resolve=>setTimeout(resolve,10));}
    for(let i=0;i<10;i++){await setup.renderOnce();await new Promise(resolve=>setTimeout(resolve,10));}
    assert.equal(requests.length,1);
    const firstWidth=requests[0]!.widthCells;
    // The layout changes (for example a scrollbar appears): the block keeps its layout and redraws it.
    for(const width of [79,80,79,80,79]){
      setup.resize(width,40);
      for(let i=0;i<6;i++){await setup.renderOnce();await new Promise(resolve=>setTimeout(resolve,10));}
    }
    assert.equal(requests.length,1,"no new renderer request for a small width change");
    assert.doesNotMatch(setup.captureCharFrame(),/drawn as text/u,"the finished layout is not replaced by the text fallback");
    setup.resize(40,40);
    for(let i=0;i<60 && requests.length<2;i++){await setup.renderOnce();await new Promise(resolve=>setTimeout(resolve,10));}
    assert.equal(requests.length,2);
    assert.ok(requests[1]!.widthCells<firstWidth-10);
  } finally {React.act(()=>setup.renderer.destroy());}
});

async function semanticFallbackFrame(content: string, reason: "unavailable" | "render-failed", width = 80) {
  const requests: TuiRasterRequest[] = [];
  let disposals = 0;
  const port = { render: async (request: TuiRasterRequest): Promise<TuiRasterResult> => {
    requests.push(request); return { status: "fallback", reason };
  }, dispose: async () => { disposals++; } };
  const setup = await render(React.createElement(TuiMarkdownGraphicsProvider, { port,
    children: React.createElement(MarkdownText, { content, streaming: false }) }));
  try {
    if (width !== 80) setup.resize(width, 40);
    // Ordinary Markdown's grammar/layout can settle after the raster fallback does. Inspect
    // actual rendered semantics, not an arbitrary frame count or a manually seeded result.
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      if (content.includes("mermaid") ? frame.includes("Diagram (Mermaid, drawn as text)") : /α\s*\+\s*β/u.test(frame)) break;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    const frame = setup.captureCharFrame();
    if (width >= 20) assert.ok(requests.length > 0, "closed production block reaches the public raster port");
    return frame;
  } finally {
    React.act(() => setup.renderer.destroy());
    await Promise.resolve(); assert.equal(disposals, 1);
  }
}

test("unavailable browser keeps the ordinary semantic diagram and selectable original source", async () => {
  const source = "flowchart LR\nA[Start]-->B[Done]";
  const frame = await semanticFallbackFrame(fence + "mermaid\n" + source + "\n" + fence, "unavailable");
  assert.match(frame, /Diagram \(Mermaid, drawn as text\)/u);
  assert.match(frame, /Start.*Done/u); assert.match(frame, /Mermaid source:/u); assert.match(frame, /A\[Start\]-->B\[Done\]/u);
});

test("unavailable or failed graphics keep semantic Unicode math next to its source", async () => {
  for (const reason of ["unavailable", "render-failed"] as const) {
    const frame = await semanticFallbackFrame("$$\\alpha + \\beta$$", reason);
    assert.match(frame, /α\s*\+\s*β/u); assert.match(frame, /Math source:/u); assert.match(frame, /\\alpha \+ \\beta/u);
  }
});

test("width refusal retains semantic math without admitting a graphical request", async () => {
  const frame = await semanticFallbackFrame("$$\\alpha + \\beta$$", "unavailable", 10);
  assert.match(frame, /α\s*\+\s*β/u);
});

test("presentation teardown observes rejected cleanup while the effect port retains failure", async () => {
  const failure = new Error("controlled cleanup-failed");
  const disposal = Promise.reject(failure); void disposal.catch(() => {});
  const port = { render: async (): Promise<TuiRasterResult> => ({ status: "fallback", reason: "unavailable" }), dispose: () => disposal };
  const setup = await render(React.createElement(TuiMarkdownGraphicsProvider, { port,
    children: React.createElement(MarkdownText, { content: "$$x$$" }) }));
  React.act(() => setup.renderer.destroy());
  await new Promise(resolve => setTimeout(resolve, 0));
  await assert.rejects(port.dispose(), /cleanup-failed/u);
});
