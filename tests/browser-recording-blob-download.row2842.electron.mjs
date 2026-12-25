// Bounded real Electron proof; run through lane.sh app. No capture permission or app profile.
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
  process.env.ORVLET_TEST_OUT_DIR || (await mkdtemp(join(tmpdir(), "row2842-blob-"))),
);
await mkdir(output, { recursive: true });
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const preload = "packages/desktop/src/preload/browserVideoRecorder.ts";
await build({
  entryPoints: [preload],
  outfile: join(output, "preload.cjs"),
  bundle: true,
  platform: "node",
  format: "cjs",
  external: ["electron"],
});
await writeFile(
  join(output, "source-pins.json"),
  JSON.stringify(
    {
      fixture: hash(await readFile(new URL(import.meta.url))),
      preload: hash(await readFile(preload)),
      bundle: hash(await readFile(join(output, "preload.cjs"))),
      electron: hash(await readFile(require("electron"))),
    },
    null,
    2,
  ),
);
await writeFile(
  join(output, "probe.html"),
  `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'">
<script>
window.addEventListener('message', async event => {
  if(event.source !== window || event.data !== 'orvlet-browser-video-recorder:port') return;
  const port = event.ports[0]; let pending;
  port.onmessage = ({data}) => pending?.(data); port.start();
  async function send(blob, sequence) {
    const url = URL.createObjectURL(blob);
    const ack = new Promise(resolve => pending = resolve);
    port.postMessage({type:'blob', url, size:blob.size, sequence});
    const result = await ack; URL.revokeObjectURL(url);
    if(result.sequence !== sequence) throw Error('wrong acknowledgement');
  }
  try {
    for(let sequence=0;sequence<3;sequence++) {
      const bytes = new Uint8Array(1048576 + sequence*17);
      for(let i=0;i<bytes.length;i++) bytes[i]=(i*31+sequence*7)&255;
      await send(new Blob([bytes], {type:'video/webm'}), sequence);
    }
    const canvas = document.createElement('canvas'); canvas.width=160; canvas.height=90;
    const ctx=canvas.getContext('2d'); const stream=canvas.captureStream(15);
    const parts=[]; const recorder = new MediaRecorder(stream,{mimeType:'video/webm;codecs=vp8'});
    recorder.ondataavailable = e => { if(e.data.size) parts.push(e.data); };
    const stop=new Promise(resolve=>recorder.onstop=resolve); recorder.start(100);
    for(let i=0;i<8;i++) {ctx.fillStyle=i%2?'red':'blue';ctx.fillRect(0,0,160,90);await new Promise(r=>setTimeout(r,70));}
    recorder.stop(); await stop; stream.getTracks().forEach(t=>t.stop());
    await send(new Blob(parts,{type:'video/webm'}),3);
    await send(new Blob([new Uint8Array(4*1024*1024)],{type:'video/webm'}),4);
    port.postMessage({type:'done', parts:parts.length});
  } catch(error) {port.postMessage({type:'error',message:String(error.stack||error)});}
},{once:true});
</script>`,
);
await writeFile(
  join(output, "main.cjs"),
  `
const {app,BrowserWindow,MessageChannelMain,session}=require('electron');
const {readFile,writeFile,stat,chmod}=require('node:fs/promises');
const {join}=require('node:path'); const {randomUUID,createHash}=require('node:crypto');
app.setPath('userData',join(__dirname,'profile')); app.setPath('sessionData',join(__dirname,'session'));
let window,port,finished=false,pending,expected=0;
const report={versions:process.versions,downloads:[],descriptors:[],rejected:[],errors:[]};
async function finish(error){if(finished)return;finished=true;if(error)report.errors.push(String(error.stack||error));await writeFile(join(__dirname,'report.json'),JSON.stringify(report,null,2));port?.close();window?.destroy();app.exit(error?1:0);}
process.on('uncaughtException',finish);process.on('unhandledRejection',finish);
setTimeout(()=>finish(Error('15 second probe deadline')),15000);
app.whenReady().then(async()=>{
 app.setActivationPolicy('accessory');const privateSession=session.fromPartition('orvlet-browser-video-recorder-'+randomUUID());
 window=new BrowserWindow({show:false,focusable:false,webPreferences:{session:privateSession,preload:join(__dirname,'preload.cjs'),sandbox:true,contextIsolation:true,nodeIntegration:false,webSecurity:true,backgroundThrottling:false}});
 report.preferences=window.webContents.getLastWebPreferences(); window.webContents.setWindowOpenHandler(()=>({action:'deny'}));
 privateSession.on('will-download',(event,item,owner)=>{
   if(!pending || owner!==window.webContents || item.getURL()!==pending.url){event.preventDefault();report.rejected.push({url:item.getURL(),owner:owner?.id});return;}
   const desc=pending;pending=null;const path=join(__dirname,'part-'+desc.sequence+'.webm');item.setSavePath(path);
   item.once('done',async(_,state)=>{try{
    if(desc.sequence===4){if(state!=='cancelled')throw Error('cancel failed: '+state);report.downloads.push({sequence:4,state,owner:owner.id});}
    else {if(state!=='completed')throw Error('download '+state);await chmod(path,0o600);const bytes=await readFile(path);if(bytes.length!==desc.size)throw Error('length mismatch');
     let exact=true;if(desc.sequence<3)for(let i=0;i<bytes.length;i++)if(bytes[i]!==((i*31+desc.sequence*7)&255)){exact=false;break;}
     if(!exact)throw Error('byte mismatch');if(desc.sequence===3&&bytes.subarray(0,4).toString('hex')!=='1a45dfa3')throw Error('missing WebM header');
     report.downloads.push({sequence:desc.sequence,state,bytes:bytes.length,exact,sha256:createHash('sha256').update(bytes).digest('hex'),owner:owner.id});}
    port.postMessage({sequence:desc.sequence});
   }catch(error){finish(error);}});
   if(desc.sequence===4)item.cancel();
 });
 const channel=new MessageChannelMain();port=channel.port1;
 port.on('message',({data})=>{try{
  if(data?.type==='blob'){
   report.descriptors.push(data);if(pending||data.sequence!==expected++||!/^blob:(?:null|file:\\/\\/)\\/[a-f0-9-]+$/.test(data.url)||!Number.isSafeInteger(data.size)||data.size<=0||data.size>8*1024*1024)throw Error('invalid descriptor');
   pending=data;window.webContents.downloadURL(data.url);
  }else if(data?.type==='done'){report.parts=data.parts;finish();}else throw Error(data?.message||'unexpected message');
 }catch(error){finish(error);}});port.start();
 await window.loadFile(join(__dirname,'probe.html'));report.owner=window.webContents.id;
 // Negative admission: another owner in the same private session cannot choose a destination.
 const other=new BrowserWindow({show:false,webPreferences:{session:privateSession,sandbox:true,contextIsolation:true,nodeIntegration:false}});
 await other.loadURL('about:blank'); const unowned=await other.webContents.executeJavaScript("URL.createObjectURL(new Blob(['foreign']))");
 await new Promise(resolve=>{privateSession.once('will-download',()=>resolve());other.webContents.downloadURL(unowned);});other.destroy();
 window.webContents.postMessage('orvlet-browser-video-recorder:port',null,[channel.port2]);
}).catch(finish);
`,
);
const env = { ...process.env, HOME: output, USERPROFILE: output, TMPDIR: output };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(require("electron"), [join(output, "main.cjs")], {
  env,
  stdio: ["ignore", "pipe", "pipe"],
});
const watchdog = setTimeout(() => child.kill("SIGKILL"), 25000);
let stdout = "",
  stderr = "";
child.stdout.on("data", (d) => (stdout += d));
child.stderr.on("data", (d) => (stderr += d));
const exit = await new Promise((resolve, reject) => {
  child.on("error", reject);
  child.on("exit", (code, signal) => resolve({ code, signal }));
});
clearTimeout(watchdog);
await writeFile(join(output, "process.json"), JSON.stringify({ ...exit, stdout, stderr }, null, 2));
assert.equal(exit.code, 0, stderr);
const report = JSON.parse(await readFile(join(output, "report.json"), "utf8"));
assert.deepEqual(report.errors, []);
assert.deepEqual(
  report.downloads.map((x) => x.sequence),
  [0, 1, 2, 3, 4],
);
assert.ok(report.downloads.every((x) => x.owner === report.owner));
assert.equal(report.rejected.length, 1);
assert.ok(report.parts > 0);
console.log(
  JSON.stringify(
    { output, downloads: report.downloads, rejected: report.rejected, parts: report.parts },
    null,
    2,
  ),
);
