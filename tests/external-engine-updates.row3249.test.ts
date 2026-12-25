import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp,mkdir,writeFile,readFile,chmod,rm,realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inventoryExternalEngines } from "../packages/desktop/src/main/managedEngines/externalEngineInventory.ts";
import { createManagedEngineManager } from "../packages/desktop/src/main/managedEngines/managedEngineManager.ts";
import { externalEngineRequestSchema,externalEngineConfirmSchema } from "../packages/shared/src/managed-engine-installs.ts";
import { checkExternalRelease } from "../packages/desktop/src/main/managedEngines/externalEngineUpdates.ts";
async function fixture(t:test.TestContext){
 const home=await realpath(await mkdtemp(join(tmpdir(),"external-owner-")));t.after(()=>rm(home,{recursive:true,force:true}));
 const brew=join(home,"brew/bin/brew");await mkdir(join(home,"brew/bin"),{recursive:true});await mkdir(join(home,"engines"));
 await writeFile(join(home,"version"),"0.9.0");
 await writeFile(brew,`#!${process.execPath}\nconst fs=require('node:fs');const p=require('node:path');const home=process.env.HOME;const args=process.argv.slice(2);fs.appendFileSync(p.join(home,'calls'),JSON.stringify(args)+'\\n');if(args[0]==='info'){console.error('metadata diagnostic on stderr');if(process.env.HOMEBREW_NO_INSTALL_FROM_API!=='1')throw new Error('metadata must remain local');console.log(JSON.stringify({formulae:[{name:'llama.cpp',full_name:'llama.cpp',versions:{stable:'1.0.0'},installed:[{version:fs.readFileSync(p.join(home,'version'),'utf8')}],linked_keg:fs.readFileSync(p.join(home,'version'),'utf8'),dependencies:['ggml']}],casks:[]}));}else if(args.includes('--dry-run'))console.log('Upgrade llama.cpp 0.9.0 -> 1.0.0; required dependency ggml');else if(args[0]==='upgrade'){fs.writeFileSync(p.join(home,'version'),'1.0.0');console.log('named owner fixture updated');}else process.exit(2);\n`);await chmod(brew,0o755);
 let fetches=0;let latest="v1.0.0";const release=()=>({id:1,tag_name:latest,html_url:`https://github.com/ggml-org/llama.cpp/releases/tag/${latest}`,draft:false,prerelease:false,published_at:"2026-11-17T00:00:00Z",assets:[]});
 const manager=createManagedEngineManager({root:join(home,"engines"),recipes:[],logger:{info(){},warn(){}},readEnvironment:async()=>({HOME:home,PATH:process.env.PATH}),externalLocations:{brewPaths:[brew],appsRoot:join(home,"Applications"),pythonRoots:[]},fetchImpl:(async url=>{fetches++;return new Response(JSON.stringify(String(url).includes("?per_page=")?[release()]:String(url).includes("/commits/")?{sha:"a".repeat(40)}:release()));}) as typeof fetch});
 t.after(()=>manager.dispose());await manager.start();
 return {home,manager,fetches:()=>fetches,move:()=>{latest="v1.1.0";},calls:async()=>JSON.parse('['+(await readFile(join(home,"calls"),"utf8")).trim().split('\n').join(',')+']') as string[][]};
}
test("real metadata files expose every external owner/copy, without engine execution or product conflation",async t=>{
 const home=await mkdtemp(join(tmpdir(),"external-files-"));t.after(()=>rm(home,{recursive:true,force:true}));
 const roots:[string,"uv-tool"|"shared-python"|"development",string?][]=[];
 for(const [name,version,owner]of [["mtplx","2.12.3","uv-tool"],["rapid-mlx","1.0.4","uv-tool"],["mlx-lm","0.32.2","shared-python"],["omlx","0.5.8.dev2","development"]] as const){
  const root=join(home,name);const dist=join(root,"lib/python3.12/site-packages",`${name.replaceAll('-','_')}-${version}.dist-info`);await mkdir(dist,{recursive:true});await writeFile(join(dist,"METADATA"),`Name: ${name}\nVersion: ${version}\nRequires-Dist: mlx>=0.31\n`);if(owner==="uv-tool")await writeFile(join(root,"uv-receipt.toml"),`[tool]\nrequirements = [{ name = "${name}" }]\n`);roots.push([root,owner,owner==="uv-tool"?name:undefined]);
 }
 const apps=join(home,"Applications");await mkdir(join(apps,"Bionic.app/Contents"),{recursive:true});await writeFile(join(apps,"Bionic.app/Contents/Info.plist"),"fixture");
 const commands:readonly string[][]=[];const result=await inventoryExternalEngines({home,brewPaths:[],pythonRoots:roots,appsRoot:apps,run:async argv=>{(commands as string[][]).push([...argv]);assert.equal(argv[0],"/usr/bin/plutil");return "1.1.10+8";}});
 assert.equal(result.errors.length,0);assert.equal(result.copies.length,5);assert.equal(new Set(result.copies.map(c=>c.installId)).size,5);assert.equal(result.copies.find(c=>c.engine==="bionic")?.version,"1.1.10+8");assert.equal(commands.length,1);
 const shared=result.copies.find(c=>c.owner==="shared-python")!;assert.match(shared.updateMessage,/shared pip\/conda/u);assert.equal(shared.tool,undefined);
 const bionic=await checkExternalRelease(result.copies.find(c=>c.engine==="bionic")!,"stable",(async()=>{throw new Error("Bionic must not fetch LM Studio releases");})as typeof fetch,new AbortController().signal);assert.equal(bionic.release?.state,"unknown");assert.equal(bionic.release?.latest,undefined);
});
test("strict identity requests cannot inject argv, paths or package names",()=>{
 const request={engine:"llama.cpp",installId:"a".repeat(64)};assert.equal(externalEngineRequestSchema.safeParse(request).success,true);
 for(const field of ["path","command","package","executable","channel"])assert.equal(externalEngineRequestSchema.safeParse({...request,[field]:"injected"}).success,false);
 assert.equal(externalEngineConfirmSchema.safeParse({...request,token:"not-issued"}).success,false);
});
test("Main previews without mutation, rejects negative confirmation and changed preimages, then executes only the named disposable owner",async t=>{
 const f=await fixture(t);await f.manager.status();assert.equal(f.fetches(),0);await f.manager.refreshExternal();assert.equal(f.fetches(),0);
 const copy=(await f.manager.status()).updates!.external!.copies[0]!;assert.equal(copy.version,"0.9.0");const request={engine:copy.engine,installId:copy.installId};
 const p=await f.manager.previewExternal(request);assert.equal(await readFile(join(f.home,"version"),"utf8"),"0.9.0");assert.equal(p.targetVersion,"1.0.0");assert.match(p.constraints.join(' '),/required dependencies/u);
 // Dismissing the preview is no command. A fabricated confirmation is rejected.
 await assert.rejects(f.manager.updateExternal({...request,token:"00000000-0000-4000-8000-000000000000"}),/expired or changed/u);
 assert.equal((await f.calls()).filter(a=>a[0]==="upgrade"&&!a.includes("--dry-run")).length,0);
 await writeFile(join(f.home,"version"),"0.9.1");await assert.rejects(f.manager.updateExternal({...request,token:p.token}),/changed after preview/u);
 const valid=await f.manager.previewExternal(request);const updated=await f.manager.updateExternal({...request,token:valid.token});assert.equal(updated.updates!.external!.operation?.state,"succeeded");assert.equal(updated.updates!.external!.copies[0]!.version,"1.0.0");
 assert.deepEqual((await f.calls()).filter(a=>a[0]==="upgrade"&&!a.includes("--dry-run")),[["upgrade","--formula","llama.cpp"]]);
 await assert.rejects(f.manager.updateExternal({...request,token:valid.token}),/expired or changed/u);assert.match(await readFile(join(f.home,"engines/last-external-update.log"),"utf8"),/named owner fixture updated/u);
});
test("channel change invalidates a previously confirmed plan and upstream movement fails closed",async t=>{
 const f=await fixture(t);await f.manager.refreshExternal();const c=(await f.manager.status()).updates!.external!.copies[0]!;const request={engine:c.engine,installId:c.installId};
 const p=await f.manager.previewExternal(request);f.move();await assert.rejects(f.manager.updateExternal({...request,token:p.token}),/changed after preview/u);
 const p2=await f.manager.previewExternal(request);await f.manager.setReleaseChannel({engine:c.engine,channel:"preview"});await assert.rejects(f.manager.updateExternal({...request,token:p2.token}),/expired or changed/u);assert.equal(await readFile(join(f.home,"version"),"utf8"),"0.9.0");
});

test("real Homebrew public metadata accepts nullable auto_updates and retains all named formula/cask copies",async()=>{
 const {readFile}=await import("node:fs/promises");
 const retained=JSON.parse(await readFile(new URL("./fixtures/external-engine-owner-metadata.row3249.json",import.meta.url),"utf8"));
 for(const c of retained.casks)for(const artifact of c.artifacts??[])if(typeof artifact.target==="string")artifact.target=artifact.target.replace("/Applications/","/disposable-apps/");
 const result=await inventoryExternalEngines({home:"/disposable-home",brewPaths:["/opt/homebrew/bin/brew"],pythonRoots:[],appsRoot:"/disposable-apps",run:async argv=>{assert.deepEqual(argv,["/opt/homebrew/bin/brew","info","--json=v2","--installed"]);return JSON.stringify(retained);}});
 assert.deepEqual(result.errors,[]);assert.ok(result.copies.some(c=>c.owner==="homebrew-formula"&&c.engine==="llama.cpp"));assert.ok(result.copies.some(c=>c.owner==="homebrew-cask"&&c.engine==="mlx-serve"));assert.equal(result.copies.find(c=>c.owner==="homebrew-cask"&&c.engine==="mlx-serve")?.tool,"/opt/homebrew/bin/brew");assert.equal(result.copies.find(c=>c.engine==="vmlx")?.tool,undefined);
});

test("uv upgrade pins only the owning registry tool and app-only casks refuse a running helper",async()=>{
 const {externalUpdatePreview}=await import("../packages/desktop/src/main/managedEngines/externalEngineUpdates.ts");
 const base={engine:"mtplx",name:"mtplx",installId:"a".repeat(64),location:"/disposable/tools/mtplx",owner:"uv-tool" as const,packageName:"mtplx",version:"2.12.2",channel:"stable" as const,updateAvailable:true,updateMessage:"Update available",instructions:"https://pypi.org/project/mtplx/",dependencies:["mlx>=0.31"],receipt:"registry fixture",tool:"/opt/homebrew/bin/uv",ownerKey:"mtplx",release:{state:"checked" as const,message:"official package",latest:{tag:"2.12.3",url:"https://pypi.org/project/mtplx/2.12.3/",publishedAt:"2026-11-17T00:00:00Z"}}};
 const uv=await externalUpdatePreview(base,"00000000-0000-4000-8000-000000000000",async()=>{throw new Error("No uv command may run during preview");});assert.deepEqual(uv.commands[0]!.slice(0,4),["/opt/homebrew/bin/uv","tool","upgrade","mtplx==2.12.3"]);assert.ok(!uv.commands.flat().includes("--all"));assert.match(uv.constraints.join(' '),/Rollback requires/u);
 const cask={...base,engine:"mlx-serve",owner:"homebrew-cask" as const,ownerKey:"ddalcu/mlx-serve/mlx-serve",tool:"/opt/homebrew/bin/brew",location:"/Applications/MLX-Serve.app",ownerLatest:"2.12.3"};
 await assert.rejects(externalUpdatePreview(cask,uv.token,async()=>"/Applications/MLX-Serve.app/Contents/MacOS/helper"),/Close this external app/u);
 const p=await externalUpdatePreview(cask,uv.token,async argv=>argv[0]==="/bin/ps"?"/unrelated/process":"named cask dry-run");assert.deepEqual(p.commands[0],["/opt/homebrew/bin/brew","upgrade","--cask","--greedy","ddalcu/mlx-serve/mlx-serve"]);
});

test("external preview cannot bypass damaged channel preferences",async t=>{
 const f=await fixture(t);await f.manager.dispose();await writeFile(join(f.home,"engines/.release-channels.json"),"damaged preferences");
 const manager=createManagedEngineManager({root:join(f.home,"engines"),recipes:[],logger:{info(){},warn(){}},readEnvironment:async()=>({HOME:f.home}),externalLocations:{brewPaths:[],pythonRoots:[],appsRoot:join(f.home,"Applications")}});t.after(()=>manager.dispose());
 await assert.rejects(manager.previewExternal({engine:"llama.cpp",installId:"a".repeat(64)}),/repair/u);
});

test("disposal aborts only the owned inventory child and prevents late external publications",async t=>{
 const f=await fixture(t);await f.manager.dispose();const brew=join(f.home,"brew/bin/brew");await writeFile(brew,`#!${process.execPath}\nsetTimeout(()=>console.log(JSON.stringify({formulae:[],casks:[]})),5000);\n`);
 let publications=0;const manager=createManagedEngineManager({root:join(f.home,"engines"),recipes:[],logger:{info(){},warn(){}},onStatus:()=>{publications++;},readEnvironment:async()=>({HOME:f.home,PATH:process.env.PATH}),externalLocations:{brewPaths:[brew],pythonRoots:[],appsRoot:join(f.home,"Applications")}});
 const pending=manager.refreshExternal();await new Promise(resolve=>setTimeout(resolve,50));await manager.dispose();await pending;assert.equal(publications,0);
});


test("Python external channel transitions admit an exact owner preview and survive refresh/restart", async t => {
 for (const [installed,latest,channel] of [["2.12.3","2.13.0rc1","preview"],["2.13.0.dev1","2.13.0.dev2","nightly"],["2.13.0rc1","2.13.0","stable"]] as const) {
  const home=await realpath(await mkdtemp(join(tmpdir(),"external-python-channel-")));t.after(()=>rm(home,{recursive:true,force:true}));
  const root=join(home,"mtplx"),dist=join(root,"lib/python3.12/site-packages",`mtplx-${installed}.dist-info`);
  await mkdir(dist,{recursive:true});await writeFile(join(dist,"METADATA"),`Name: mtplx\nVersion: ${installed}\n`);await writeFile(join(root,"uv-receipt.toml"),'[tool]\nrequirements = [{ name = "mtplx" }]\n');
  const make=()=>createManagedEngineManager({root:join(home,"engines"),recipes:[],logger:{info(){},warn(){}},readEnvironment:async()=>({HOME:home}),externalLocations:{brewPaths:[],pythonRoots:[[root,"uv-tool","mtplx"]],appsRoot:join(home,"Applications")},fetchImpl:(async()=>new Response(JSON.stringify({info:{name:"mtplx"},releases:{[latest]:[{url:`https://files.pythonhosted.org/packages/test/mtplx-${latest}.whl`,filename:`mtplx-${latest}.whl`,yanked:false,upload_time_iso_8601:"2026-11-17T00:00:00Z",digests:{sha256:"a".repeat(64)}}]}}))) as typeof fetch});
  const manager=make();t.after(()=>manager.dispose());await manager.start();await manager.refreshExternal();
  await manager.setReleaseChannel({engine:"mtplx",channel});await manager.refreshExternal();
  let copy=(await manager.status()).updates!.external!.copies[0]!;assert.equal(copy.channel,channel,"refresh preserves selected channel");assert.equal(copy.release,undefined);
  const preview=await manager.previewExternal({engine:copy.engine,installId:copy.installId});assert.equal(preview.targetVersion,latest);assert.equal(preview.commands[0]![3],`mtplx==${latest}`);
  copy=(await manager.status()).updates!.external!.copies[0]!;assert.equal(copy.comparison,"newer");assert.equal(copy.updateAvailable,true);
  await manager.dispose();const restarted=make();t.after(()=>restarted.dispose());await restarted.start();await restarted.refreshExternal();assert.equal((await restarted.status()).updates!.external!.copies[0]!.channel,channel,"restart retains channel");
 }
});

test("Python external release checks admit Preview, Development and final transitions", async () => {
 for (const [installed,latest,channel] of [["2.12.3","2.13.0rc1","preview"],["2.13.0.dev1","2.13.0.dev2","nightly"],["2.13.0rc1","2.13.0","stable"]] as const) {
  const copy={engine:"mtplx",name:"mtplx",installId:"a".repeat(64),location:"/disposable/mtplx",owner:"uv-tool" as const,packageName:"mtplx",version:installed,channel,updateAvailable:false,updateMessage:"Check releases",instructions:"https://pypi.org/project/mtplx/",dependencies:[],receipt:"registry",tool:"/opt/homebrew/bin/uv",ownerKey:"mtplx"};
  const checked=await checkExternalRelease(copy,channel,(async()=>new Response(JSON.stringify({info:{name:"mtplx"},releases:{[latest]:[{url:`https://files.pythonhosted.org/packages/test/mtplx-${latest}.whl`,filename:`mtplx-${latest}.whl`,yanked:false,upload_time_iso_8601:"2026-11-17T00:00:00Z",digests:{sha256:"a".repeat(64)}}]}}))) as typeof fetch,new AbortController().signal);
  assert.equal(checked.comparison,"newer",`${installed} -> ${latest}`);assert.equal(checked.updateAvailable,true);
 }
});

test("Python public ordering preserves prerelease, post and development precedence", async () => {
 const {comparePythonPackageVersions:compare}=await import("../packages/desktop/src/main/managedEngines/managedEnginePackageReleases.ts");
 const sequence=["1.0.0.dev1","1.0.0a1.dev1","1.0.0a1","1.0.0b1","1.0.0rc1.dev1","1.0.0rc1","1.0.0","1.0.0.post1.dev1","1.0.0.post1","1.0.1.dev1"];
 for(let i=1;i<sequence.length;i++){assert.equal(compare(sequence[i-1]!,sequence[i]!),"newer");assert.equal(compare(sequence[i]!,sequence[i-1]!),"ahead");}
 assert.equal(compare("1.0.0+cpu","1.0.0"),"current");assert.equal(compare("not-a-version","1.0.0"),"unknown");assert.equal(compare("999999999999999999999.0.0","1.0.0"),"unknown");
});


test("missing unrelated Homebrew definitions fall back to present known-engine metadata only",async t=>{
 const home=await mkdtemp(join(tmpdir(),"external-brew-fallback-"));t.after(()=>rm(home,{recursive:true,force:true}));const brew=join(home,"bin/brew");await mkdir(join(home,"bin"));await writeFile(brew,"fixture");await mkdir(join(home,"Cellar/llama.cpp"),{recursive:true});await mkdir(join(home,"Cellar/unrelated"));
 const calls:string[][]=[];const result=await inventoryExternalEngines({home,brewPaths:[brew],pythonRoots:[],appsRoot:join(home,"Applications"),run:async argv=>{calls.push([...argv]);if(argv.includes("--installed"))throw new Error("unrelated formula unavailable");assert.deepEqual(argv,[brew,"info","--json=v2","--formula","llama.cpp"]);return JSON.stringify({formulae:[{name:"llama.cpp",full_name:"llama.cpp",versions:{stable:"1.0.0"},installed:[{version:"1.0.0"}],linked_keg:"1.0.0"}],casks:[]});}});
 assert.equal(result.copies.length,1);assert.equal(result.copies[0]!.version,"1.0.0");assert.equal(calls.length,2);assert.match(result.errors.join(" "),/known-engine/u);
});
