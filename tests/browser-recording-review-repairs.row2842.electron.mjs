// Constructor fault injection tests real Electron cleanup; outer cases use the unmodified real factory.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { build } from "esbuild";

const require = createRequire(import.meta.url);
const output = resolve(process.env.ORVLET_TEST_OUT_DIR || `/tmp/recording-repairs-${process.pid}`);
await mkdir(join(output, "main"), { recursive: true });
const source = process.env.ORVLET_RECORDER_REPAIR_SOURCE || "packages/desktop/src/main/browserView/electronBrowserWebmRecorder.ts";
const text = await readFile(source, "utf8");
const common = { bundle: true, platform: "node", format: "esm", external: ["electron"] };
const pins = { fixture: createHash("sha256").update(await readFile(new URL(import.meta.url))).digest("hex"),
  recorderSource: createHash("sha256").update(text).digest("hex"), setupOnly: Boolean(process.env.ORVLET_RECORDER_REPAIR_SOURCE), bundles: {} };
for (const [mode, expression] of [["window", "new BrowserWindow({"], ["channel", "new MessageChannelMain()"]]) {
  assert.ok(text.includes(expression));
  const replacement = mode === "window" ? '(()=>{throw Error("injected window constructor failure")})({' : '(()=>{throw Error("injected channel constructor failure")})()';
  await build({ ...common, stdin: { contents: text.replace(expression, replacement), resolveDir: resolve("packages/desktop/src/main/browserView"), loader: "ts" },
    outfile: join(output, "main", `${mode}.mjs`) });
}
await build({ ...common, entryPoints: ["packages/desktop/src/main/browserView/electronBrowserWebmRecorder.ts"], outfile: join(output, "main/recorder.mjs") });
await build({ ...common, entryPoints: ["packages/desktop/src/main/browserView/browserVideoRecorder.ts"], outfile: join(output, "main/outer.mjs") });
await build({ bundle: true, platform: "node", format: "cjs", external: ["electron"], entryPoints: ["packages/desktop/src/preload/browserVideoRecorder.ts"], outfile: join(output, "preload/browserVideoRecorder.cjs") });
for (const name of ["window", "channel", "recorder", "outer"]) pins.bundles[name] = createHash("sha256").update(await readFile(join(output, "main", name + ".mjs"))).digest("hex");
await writeFile(join(output, "pins.json"), JSON.stringify(pins, null, 2));
await writeFile(join(output, "main.cjs"), `
const {app,BrowserWindow}=require('electron'),assert=require('node:assert/strict');
const {mkdir,readdir,readFile,writeFile,stat}=require('node:fs/promises'),{join}=require('node:path');
app.setPath('userData',join(__dirname,'profile'));app.setPath('sessionData',join(__dirname,'session'));
const report={cases:[],errors:[]};let done=false,target;
async function finish(error){if(done)return;done=true;if(error)report.errors.push(String(error.stack||error));await writeFile(join(__dirname,'report.json'),JSON.stringify(report,null,2));for(const w of BrowserWindow.getAllWindows())w.destroy();app.exit(error?1:0)}
process.on('uncaughtException',finish);process.on('unhandledRejection',finish);setTimeout(()=>finish(Error('45 second deadline')),45000);
app.whenReady().then(async()=>{
 app.setActivationPolicy('accessory');target=new BrowserWindow({show:false,width:320,height:240,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
 await target.loadURL('data:text/html,<canvas id="c" width="320" height="240"></canvas><script>let i=0;setInterval(()=>{let x=c.getContext("2d");x.fillStyle=i++%2?"red":"blue";x.fillRect(0,0,320,240)},30)</script>');
 for(const name of ['window','channel']){
  const root=join(__dirname,name);await mkdir(root);const {createElectronBrowserWebmRecorder:create}=await import('./main/'+name+'.mjs');
  await assert.rejects(create({outputPath:join(root,'capture.webm'),targetFrame:target.webContents.mainFrame,viewport:{width:160,height:90},fps:15,signal:new AbortController().signal}),/injected/);
  const remaining=await readdir(root),windows=BrowserWindow.getAllWindows().length;
  report.cases.push({name,remaining,windows,passed:remaining.length===0&&windows===1});
  for(const window of BrowserWindow.getAllWindows())if(window!==target)window.destroy();
 }
 if(!${JSON.stringify(pins.setupOnly)}){
  const {recordBrowserVideo:record}=await import('./main/outer.mjs'),{createElectronBrowserWebmRecorder:create}=await import('./main/recorder.mjs');
  const root=join(__dirname,'outer');await mkdir(root);const existing=join(root,'existing.webm');await writeFile(existing,'preserved external output');
  const run=(id,signal,factory=create)=>record({tempRoot:root,recordingId:id,targetFrame:target.webContents.mainFrame,viewport:{width:160,height:90},fps:15,signal,executeScenario:()=>new Promise(r=>setTimeout(r,250)),createRecorder:factory});
  const aborted=new AbortController();aborted.abort();let calls=0;
  await assert.rejects(run('existing',aborted.signal,async()=>{calls++;throw Error('must not construct')}),/cancelled/);assert.equal(calls,0);
  assert.equal(await readFile(existing,'utf8'),'preserved external output');report.cases.push({name:'outer-pre-abort-preserves-existing',passed:true});
  await assert.rejects(run('existing',new AbortController().signal),/EEXIST/);
  assert.equal(await readFile(existing,'utf8'),'preserved external output');assert.deepEqual(await readdir(root),['existing.webm']);
  assert.equal(BrowserWindow.getAllWindows().length,1);report.cases.push({name:'outer-real-factory-existing-output',passed:true});
  const result=await run('complete',new AbortController().signal),bytes=await readFile(result.path);
  assert.equal(result.path,join(root,'complete.webm'));assert.equal(bytes.subarray(0,4).toString('hex'),'1a45dfa3');assert.equal((await stat(result.path)).mode&0o777,0o600);
  assert.deepEqual((await readdir(root)).sort(),['complete.webm','existing.webm']);assert.equal(BrowserWindow.getAllWindows().length,1);
  report.cases.push({name:'outer-real-factory-success',passed:true,bytes:bytes.length,artifact:result});
 }
 assert.ok(report.cases.every(c=>c.passed),'every construction/outer ownership case must pass');report.passed=true;await finish();
}).catch(finish);
`);
const env = { ...process.env, HOME: output, USERPROFILE: output, TMPDIR: output }; delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(require("electron"), [join(output, "main.cjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
const watchdog = setTimeout(() => child.kill("SIGKILL"), 55_000);
let stdout = "", stderr = "";
child.stdout.on("data", data => { stdout += data; }); child.stderr.on("data", data => { stderr += data; });
const exit = await new Promise((resolveExit, reject) => { child.on("error", reject); child.on("exit", (code, signal) => resolveExit({ code, signal })); });
clearTimeout(watchdog); await writeFile(join(output, "process.json"), JSON.stringify({ ...exit, stdout, stderr }, null, 2));
assert.equal(exit.code, 0, JSON.stringify(exit));
const report = JSON.parse(await readFile(join(output, "report.json"), "utf8")); assert.equal(report.passed, true);
