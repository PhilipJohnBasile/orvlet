// Gap-only production-owner runtime tests. Run serially through lane.sh app.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
const require = createRequire(import.meta.url);
const output = resolve(
  process.env.ORVLET_TEST_OUT_DIR || (await mkdtemp(join(tmpdir(), "row2842-recorder-"))),
);
await mkdir(join(output, "main"), { recursive: true });
await mkdir(join(output, "preload"), { recursive: true });
const source = "packages/desktop/src/main/browserView/electronBrowserWebmRecorder.ts";
await build({
  entryPoints: [source],
  outfile: join(output, "main/recorder.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  external: ["electron"],
});
await build({
  entryPoints: ["packages/desktop/src/preload/browserVideoRecorder.ts"],
  outfile: join(output, "preload/browserVideoRecorder.cjs"),
  bundle: true,
  platform: "node",
  format: "cjs",
  external: ["electron"],
});
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
await writeFile(join(output, "fixture.mjs"), await readFile(new URL(import.meta.url)));
await writeFile(join(output, "recorder.ts"), await readFile(source));
await writeFile(
  join(output, "source-pins.json"),
  JSON.stringify(
    {
      fixture: hash(await readFile(new URL(import.meta.url))),
      source: hash(await readFile(source)),
      bundle: hash(await readFile(join(output, "main/recorder.mjs"))),
      electron: hash(await readFile(require("electron"))),
    },
    null,
    2,
  ),
);
await writeFile(
  join(output, "main.cjs"),
  `
const {app,BrowserWindow}=require('electron');const assert=require('node:assert/strict');
const {readFile,writeFile,readdir,mkdir,stat}=require('node:fs/promises');const {join}=require('node:path');
app.setPath('userData',join(__dirname,'profile'));app.setPath('sessionData',join(__dirname,'session'));
const report={versions:process.versions,cases:[],errors:[],messages:[]};let finished=false,target;
async function finish(error){if(finished)return;finished=true;if(error)report.errors.push(String(error.stack||error));await writeFile(join(__dirname,'report.json'),JSON.stringify(report,null,2));for(const w of BrowserWindow.getAllWindows())w.destroy();app.exit(error?1:0);}
process.on('uncaughtException',finish);process.on('unhandledRejection',finish);setTimeout(()=>finish(Error('90 second runtime deadline')),90000);
const wait=ms=>new Promise(r=>setTimeout(r,ms));
app.whenReady().then(async()=>{
 app.setActivationPolicy('accessory');const {createElectronBrowserWebmRecorder:create}=await import('./main/recorder.mjs');
 target=new BrowserWindow({show:false,width:320,height:240,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
 await target.loadURL('data:text/html,<canvas id="c" width="320" height="240"></canvas><script>let i=0;setInterval(()=>{let x=c.getContext("2d");x.fillStyle=i++%2?"red":"blue";x.fillRect(0,0,320,240)},50)</script>');
 let recorderWindow,mode,controller,current;
 app.on('browser-window-created',(_,window)=>{
  recorderWindow=window;const ownerId=window.webContents.id;
  window.webContents.once('dom-ready',()=>window.webContents.executeJavaScript(
   "const MR=MediaRecorder;window.MediaRecorder=class extends MR{constructor(...args){super(...args);window.__recorder=this}};window.addEventListener('message',e=>{if(e.data==='orvlet-browser-video-recorder:port'){window.__testPort=e.ports[0];window.__sent=[];const p=e.ports[0],send=p.postMessage.bind(p);p.postMessage=d=>{window.__sent.push({type:d.type,size:d.size,sequence:d.sequence,payload:!!d.data});if(d.type==='blob'&&window.__testMode==='timeout')return;if(d.type==='blob'){if(window.__testMode==='bad-url')d.url='https://example.invalid/video';if(window.__testMode==='bad-sequence')d.sequence=1;if(window.__testMode==='size-mismatch')d.size++;}send(d);if(d.type==='blob'&&window.__testMode==='duplicate')send(d)};}})"
  ).catch(finish));
  window.webContents.session.on('will-download',(event,item)=>{
   const entry={case:mode,type:'download',url:item.getURL(),mime:item.getMimeType(),owner:ownerId};report.messages.push(entry);queueMicrotask(()=>entry.rejected=event.defaultPrevented);
   if(mode==='cancel-download')setImmediate(()=>current.cancel());
   if(mode==='abort-download')setImmediate(()=>controller.abort());
   if(mode==='interrupt')setImmediate(()=>item.cancel());
  });
 });
 const root=join(__dirname,'outputs');await mkdir(root);
 async function clean(name,outputExpected=false){
  await wait(30);const files=await readdir(root);assert.ok(!files.some(f=>f.startsWith('.browser-video-')),'transaction leaked: '+files);
  if(!outputExpected)await assert.rejects(stat(join(root,name+'.webm')),e=>e.code==='ENOENT');
  assert.equal(BrowserWindow.getAllWindows().length,1,'recorder window leaked');
 }
 for(const name of (process.env.ORVLET_TEST_CASES?.split(',') || ['stop','cancel','abort','cancel-download','abort-download','interrupt','renderer-loss','overflow-count','overflow-bytes','duplicate','size-mismatch','bad-url','bad-sequence','early-stop','existing-output','timeout'])){
  report.current=name;await writeFile(join(__dirname,'progress.json'),JSON.stringify(report,null,2));mode=name;controller=new AbortController();const path=join(root,name+'.webm');
  if(name==='existing-output')await writeFile(path,'preserved user bytes');
  current=await create({outputPath:path,targetFrame:target.webContents.mainFrame,viewport:{width:160,height:90},fps:15,signal:controller.signal});
  await recorderWindow.webContents.executeJavaScript('window.__testMode='+JSON.stringify(name));
  await wait(name==='stop'?350:60);
  if(name==='stop'){
   const sent=await recorderWindow.webContents.executeJavaScript('window.__sent');
   assert.ok(sent.every(x=>!x.payload));await Promise.all([current.stop(),current.stop()]);
   const bytes=await readFile(path);assert.equal(bytes.subarray(0,4).toString('hex'),'1a45dfa3');assert.ok(bytes.length>50);assert.equal((await stat(path)).mode&0o777,0o600);
   report.cases.push({name,bytes:bytes.length});await clean(name,true);continue;
  }
  if(name==='cancel')await current.cancel();
  else if(name==='abort'){controller.abort();await current.cancel();}
  else if(name==='renderer-loss'){recorderWindow.webContents.forcefullyCrashRenderer();await wait(50);await assert.rejects(current.stop());await current.cancel();}
  else if(name==='overflow-count'||name==='overflow-bytes'){
   void recorderWindow.webContents.executeJavaScript(name==='overflow-count'
    ? "for(let i=0;i<4097;i++)window.__recorder.dispatchEvent(new BlobEvent('dataavailable',{data:new Blob(['x'])}))"
    : "const e=new Event('dataavailable');Object.defineProperty(e,'data',{value:{size:256*1024*1024+1}});window.__recorder.dispatchEvent(e)").catch(()=>undefined);
   await wait(20);await assert.rejects(current.stop(),/retention limit/);await current.cancel();
  }
  else if(name==='early-stop'){
   void recorderWindow.webContents.executeJavaScript("window.__testPort.postMessage({type:'stopped'})").catch(()=>undefined);await wait(20);await assert.rejects(current.stop());await current.cancel();
  } else {
   await assert.rejects(current.stop());await current.cancel();
  }
  if(name==='existing-output')assert.equal(await readFile(path,'utf8'),'preserved user bytes');
  await clean(name,name==='existing-output');report.cases.push({name});
 }
 await finish();
}).catch(finish);
`,
);
const env = { ...process.env, HOME: output, USERPROFILE: output, TMPDIR: output };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(require("electron"), [join(output, "main.cjs")], {
  env,
  stdio: ["ignore", "pipe", "pipe"],
});
let stdout = "",
  stderr = "";
child.stdout.on("data", (d) => (stdout += d));
child.stderr.on("data", (d) => (stderr += d));
const watchdog = setTimeout(() => child.kill("SIGKILL"), 100000);
const exit = await new Promise((resolve, reject) => {
  child.on("error", reject);
  child.on("exit", (code, signal) => resolve({ code, signal }));
});
clearTimeout(watchdog);
await writeFile(join(output, "process.json"), JSON.stringify({ ...exit, stdout, stderr }, null, 2));
assert.equal(exit.code, 0, stderr);
const report = JSON.parse(await readFile(join(output, "report.json"), "utf8"));
assert.deepEqual(report.errors, []);
console.log(JSON.stringify({ output, cases: report.cases }, null, 2));
