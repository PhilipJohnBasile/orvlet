import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile, readFile, realpath, rm, lstat, unlink, link, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { managedEngineRecipe, type ManagedEngineBuild } from "../packages/shared/src/managed-engine-installs.ts";
import { createManagedEngineManager } from "../packages/desktop/src/main/managedEngines/managedEngineManager.ts";
const hash = (v: string) => createHash("sha256").update(v).digest("hex");
async function fixture(t: test.TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "comfy-remove-"))); t.after(() => rm(root, { recursive: true, force: true }));
  const recipe = managedEngineRecipe("comfyui"); const revision = recipe.revisions[0]!; const directory = join(root, "comfyui", revision.commit);
  await mkdir(join(directory, "src"), { recursive: true }); await mkdir(join(directory, "venv/bin"), { recursive: true });
  const entries = [{path:"src",kind:"directory"},{path:"venv",kind:"directory"},{path:"venv/bin",kind:"directory"},{path:"src/main.py",kind:"file",sha256:hash("code")},{path:"venv/bin/python",kind:"file",sha256:hash("python")}];
  await writeFile(join(directory,"src/main.py"),"code"); await writeFile(join(directory,"venv/bin/python"),"python");
  const inventory = JSON.stringify(entries)+"\n"; await writeFile(join(directory,".orvlet-comfy-files.json"),inventory);
  const build: ManagedEngineBuild = {revision:revision.commit,tag:revision.tag,recipeVersion:recipe.recipeVersion,sourceUrl:recipe.sourceUrl,installPath:directory,executablePath:join(directory,"venv/bin/python"),executableSha256:hash("python"),treeSha256:hash(inventory),builtAt:new Date(0).toISOString(),buildDevices:[]};
  const recordPath=join(root,"comfyui/install.json"); const record={version:1,engine:"comfyui",current:build,updatedAt:new Date(0).toISOString()}; await writeFile(recordPath,JSON.stringify(record));
  const preserved=["src/models/m.gguf","src/custom_nodes/plugin.py","src/user/workflows/w.json","src/settings.json","src/unknown/nested/data","LICENSE","logs.txt"];
  for(const p of preserved){await mkdir(join(directory,p,".."),{recursive:true});await writeFile(join(directory,p),"preserved:"+p);}
  const manager=()=>createManagedEngineManager({root,logger:{info(){},warn(){}},portAnswers:async()=>false});
  return {root,directory,recordPath,record,build,preserved,manager};
}
test("ComfyUI removes recorded code/env while preserving mixed user data and unknown bytes",async t=>{
  const f=await fixture(t);const before=await Promise.all(f.preserved.map(async p=>({p,bytes:await readFile(join(f.directory,p)),ino:(await lstat(join(f.directory,p))).ino})));
  const m=f.manager();await m.start();await m.remove({engine:"comfyui"});
  await assert.rejects(readFile(f.build.executablePath),{code:"ENOENT"});
  for(const x of before){assert.deepEqual(await readFile(join(f.directory,x.p)),x.bytes);assert.equal((await lstat(join(f.directory,x.p))).ino,x.ino);}
  const restart=f.manager();await restart.start();assert.equal((await restart.status()).engines.find(e=>e.engine==="comfyui")!.current,undefined);
  assert.equal(await readFile(join(f.directory,"src/models/m.gguf"),"utf8"),"preserved:src/models/m.gguf");
});
for(const tamper of ["legacy","inventory","code","hardlink","ancestor-link"]){test(`ComfyUI refuses ${tamper} without deleting mixed data`,async t=>{
  const f=await fixture(t);
  if(tamper==="legacy"){f.record.current={...f.build,treeSha256:undefined};await writeFile(f.recordPath,JSON.stringify(f.record));}
  if(tamper==="inventory")await writeFile(join(f.directory,".orvlet-comfy-files.json"),"[]");
  if(tamper==="code")await writeFile(f.build.executablePath,"changed");
  if(tamper==="hardlink")await link(f.build.executablePath,join(f.root,"external"));
  if(tamper==="ancestor-link"){await rm(join(f.directory,"venv"),{recursive:true});await symlink(join(f.directory,"src"),join(f.directory,"venv"));}
  await assert.rejects(f.manager().remove({engine:"comfyui"}),/inventory|legacy|changed|linked|ownership/u);
  assert.equal(await readFile(join(f.directory,"src/models/m.gguf"),"utf8"),"preserved:src/models/m.gguf");
});}
test("ComfyUI pending removal recovers missing code without traversing retained links or hardlinks",async t=>{
  const f=await fixture(t);await writeFile(f.recordPath,JSON.stringify({...f.record,removalPending:true}));await unlink(join(f.directory,"src/main.py"));
  const external=join(f.root,"outside");await writeFile(external,"outside");await symlink(external,join(f.directory,"src/custom_nodes/linked"));await link(external,join(f.directory,"src/models/hardlink"));
  const m=f.manager();await m.start();await assert.rejects(m.startEngine({engine:"comfyui"}),/incomplete removal/u);await m.remove({engine:"comfyui"});
  assert.equal(await readFile(external,"utf8"),"outside");assert.equal((await lstat(join(f.directory,"src/custom_nodes/linked"))).isSymbolicLink(),true);assert.equal((await lstat(join(f.directory,"src/models/hardlink"))).nlink,2);
});
test("fresh ComfyUI inventory excludes mutable user roots and cannot adopt linked code",async t=>{
 const f=await fixture(t);await unlink(join(f.directory,".orvlet-comfy-files.json"));
 await writeFile(join(f.directory,"src/LICENSE"),"fixture license");
 const {sealComfyTree}=await import("../packages/desktop/src/main/managedEngines/managedComfyTree.ts");
 await symlink("/outside",join(f.directory,"src/bad.py"));await assert.rejects(sealComfyTree(f.directory,f.build.revision),/external link/u);await unlink(join(f.directory,"src/bad.py"));
 const seal=await sealComfyTree(f.directory,f.build.revision);assert.match(seal,/^[a-f0-9]{64}$/u);
 const entries=JSON.parse(await readFile(join(f.directory,".orvlet-comfy-files.json"),"utf8")) as {path:string}[];
 assert.ok(!entries.some(e=>e.path.startsWith("src/models")||e.path.startsWith("src/custom_nodes")||e.path.endsWith("settings.json")||e.path==="LICENSE"));
});
