import test from "node:test";
import assert from "node:assert/strict";
import { resolveMlxLmPackageRelease } from "../packages/desktop/src/main/managedEngines/managedEnginePackageReleases.ts";
import { checkOfficialEngineRelease, compareEngineVersions, officialReleaseChannel, revalidateOfficialEngineRelease } from "../packages/desktop/src/main/managedEngines/managedEngineUpdates.ts";
import { managedEngineRecipe } from "../packages/shared/src/managed-engine-installs.ts";
import { createManagedEngineManager } from "../packages/desktop/src/main/managedEngines/managedEngineManager.ts";
import { mkdtemp,rm,realpath } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
const recipe=managedEngineRecipe("llama.cpp");const revision={tag:"v1.0.0",commit:"b1b770d90d94cad9e9ea5b993bdbc383a522fb28"};
const release={id:1,tag_name:revision.tag,html_url:`https://github.com/ggml-org/llama.cpp/releases/tag/${revision.tag}`,draft:false,prerelease:false,published_at:"2026-11-13T10:20:19Z",target_commitish:"untrusted-moving-branch",assets:[]};
test("official latest resolves the tag to an immutable commit without a checked-in pin, never target_commitish or commands",async()=>{
 const requests:string[]=[];const fetcher=(async(url,init)=>{requests.push(String(url));assert.equal(init?.redirect,"error");assert.equal(init?.credentials,"omit");return new Response(JSON.stringify(String(url).includes("?per_page=")?[release]:String(url).includes("/commits/")?{sha:revision.commit}:release));})as typeof fetch;
 const result=await checkOfficialEngineRelease("llama.cpp",recipe,fetcher);assert.equal(result.resolvedRevision?.commit,revision.commit);assert.equal(result.latest?.commit,revision.commit);assert.equal(requests.length,3);assert.ok(requests[2]!.endsWith(`/commits/${revision.tag}`));assert.equal(compareEngineVersions("v0.7.0",revision.tag),"newer");
});
test("new source revisions are resolved dynamically; malformed, redirected identity and oversized metadata fail closed",async()=>{
 const check=(r:unknown,commit="f".repeat(40))=>checkOfficialEngineRelease("llama.cpp",recipe,(async url=>new Response(JSON.stringify(String(url).includes("?per_page=")?[r]:String(url).includes("/commits/")?{sha:commit}:r)))as typeof fetch);
 assert.equal((await check(release)).resolvedRevision?.commit,"f".repeat(40));
 assert.equal((await check({...release,html_url:"https://attacker.invalid/release"})).state,"error");
 assert.equal((await check({...release,prerelease:true})).state,"no-release");
 assert.equal((await checkOfficialEngineRelease("llama.cpp",recipe,(async()=>new Response("x".repeat(4*1024**2+1)))as typeof fetch)).state,"error");
 const unknown=await checkOfficialEngineRelease("unknown",undefined,(async()=>{throw new Error("must not fetch");})as typeof fetch);assert.equal(unknown.state,"unknown");
});
test("official artifact digests are immutable resolution inputs; rate limiting is explicit and never retried",async()=>{
 const r=managedEngineRecipe("vllm-metal");const rev=r.revisions[0]!;const metadata={...release,tag_name:rev.tag,html_url:`https://github.com/vllm-project/vllm-metal/releases/tag/${rev.tag}`,assets:[{name:rev.artifact!.url.split("/").at(-1),browser_download_url:rev.artifact!.url,digest:"sha256:"+"0".repeat(64)}]};
 const result=await checkOfficialEngineRelease("vllm-metal",r,(async url=>new Response(JSON.stringify(String(url).includes("?per_page=")?[metadata]:String(url).includes("/commits/")?{sha:rev.commit}:metadata)))as typeof fetch);assert.equal(result.resolvedRevision?.artifact?.sha256,"0".repeat(64));
 let calls=0;const limited=await checkOfficialEngineRelease("llama.cpp",recipe,(async()=>{calls++;return new Response("",{status:429,headers:{"retry-after":"120"}});})as typeof fetch);assert.equal(calls,1);assert.equal(limited.state,"rate-limited");assert.ok(limited.retryAfter);
});
test("Main checks are explicit, coalesced, cooled down, offline-aware and cannot publish after disposal",async t=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),"updates-owner-")));t.after(()=>rm(root,{recursive:true,force:true}));let calls=0;let releaseRequest:()=>void=()=>{};let started:()=>void=()=>{};
 const pending=new Promise<void>(r=>{releaseRequest=r;});const observed=new Promise<void>(r=>{started=r;});
 const manager=createManagedEngineManager({root,recipes:[recipe],logger:{info(){},warn(){}},isExecutable:async()=>false,readEnvironment:async()=>({}),fetchImpl:(async url=>{calls++;started();await pending;return new Response(JSON.stringify(String(url).includes("?per_page=")?[release]:String(url).includes("/commits/")?{sha:revision.commit}:release));})as typeof fetch});
 await manager.start();await manager.status();assert.equal(calls,0);const first=manager.checkForUpdates();const second=manager.checkForUpdates();assert.equal(first,second);await observed;await manager.dispose();releaseRequest();await first;assert.equal((await manager.status()).updates!.rows.find(x=>x.id==="llama.cpp")!.state,"unchecked");
 const offline=createManagedEngineManager({root,recipes:[recipe],logger:{info(){},warn(){}},isExecutable:async()=>false,isOffline:()=>true});await offline.checkForUpdates();assert.equal((await offline.status()).updates!.rows.find(x=>x.id==="llama.cpp")!.state,"offline");await offline.checkForUpdates();assert.equal((await offline.status()).updates!.revision,2);await offline.dispose();
});
test("dynamic preview to stable downgrade and rollback use the production queue, survive restart and preserve old data",async t=>{
 const {omlxFixture}=await import("./fixtures/managed-omlx-fixture.row3249.ts");const {mkdir,writeFile,readFile}=await import("node:fs/promises");
 const f=await omlxFixture();t.after(()=>rm(f.directory,{recursive:true,force:true}));
 const old=f.recipe.revisions[0]!;const preview={...f.recipe.revisions[1]!,tag:"v0.7.3rc1"};
 const comfy={...managedEngineRecipe("comfyui"),revisions:[old]};let moving=false;
 const oldRelease={...release,id:10,tag_name:old.tag,html_url:`https://github.com/Comfy-Org/ComfyUI/releases/tag/${old.tag}`};
 const preRelease={...release,id:11,prerelease:true,tag_name:preview.tag,html_url:`https://github.com/Comfy-Org/ComfyUI/releases/tag/${preview.tag}`,published_at:"2026-11-17T10:20:19Z"};
 const options={recipes:[comfy],isExecutable:async()=>false,fetchImpl:(async url=>{
  const value=String(url);return new Response(JSON.stringify(value.includes("?per_page=")?[oldRelease,preRelease]:value.includes("/commits/")?{sha:moving?"f".repeat(40):value.endsWith(preview.tag)?preview.commit:old.commit}:value.endsWith("/11")?preRelease:oldRelease));
 })as typeof fetch};
 let m=f.manager(options);t.after(()=>m.dispose());await m.start();
 await m.install({engine:"comfyui",revision:old.commit});const original=(await m.status()).engines[0]!.current!;
 await mkdir(join(original.installPath,"src/models"));const sentinel=join(original.installPath,"src/models/user.gguf");await writeFile(sentinel,"fixture user bytes, not a model");
 await m.setReleaseChannel({engine:"comfyui",channel:"preview"});const checked=await m.resolveLatest({engine:"comfyui"});
 const row=checked.updates!.rows.find(r=>r.id==="comfyui")!;assert.equal(row.resolvedRevision?.commit,preview.commit);assert.ok(!comfy.revisions.some(r=>r.commit===preview.commit));
 assert.equal((await m.preview({engine:"comfyui",revision:preview.commit})).kind,"update");
 moving=true;await assert.rejects(m.install({engine:"comfyui",revision:preview.commit}),/identity or checksum changed/u);assert.equal((await m.status()).engines[0]!.current!.revision,old.commit);moving=false;
 await m.install({engine:"comfyui",revision:preview.commit});assert.equal((await m.status()).engines[0]!.current!.officialRelease?.channel,"preview");
 await m.dispose();m=f.manager(options);await m.start();assert.equal((await m.status()).engines[0]!.current!.revision,preview.commit);
 await m.setReleaseChannel({engine:"comfyui",channel:"stable"});await m.resolveLatest({engine:"comfyui"});
 assert.equal((await m.preview({engine:"comfyui",revision:old.commit})).kind,"swap");await m.install({engine:"comfyui",revision:old.commit});
 assert.equal((await m.status()).engines[0]!.current!.revision,old.commit);assert.equal((await m.status()).engines[0]!.previous!.revision,preview.commit);
 await m.rollback({engine:"comfyui"});assert.equal((await m.status()).engines[0]!.current!.revision,preview.commit);assert.equal(await readFile(sentinel,"utf8"),"fixture user bytes, not a model");
});
test("published channel semantics include upstream flag mistakes, RCs, dev builds and llama stable outside first30",async()=>{
 const cases:[string,string,boolean,"stable"|"preview"|"nightly"][]=[
  ["omlx","v0.8.0rc1",false,"preview"],["ollama","v0.40.17-rc1",true,"preview"],["vllm-metal","v0.33.0.dev20261117025906",true,"nightly"],["sglang","v0.5.10rc0",true,"preview"],["mlx-serve","v26.10.3-pre-release.1",true,"preview"],["llama.cpp","b12478",true,"nightly"],["comfyui","v0.45.0",false,"stable"]];
 for(const [id,tag_name,prerelease,expected]of cases)assert.equal(officialReleaseChannel(id,{tag_name,prerelease}),expected);
 const nightly={...release,id:2,tag_name:"b12478",prerelease:true,published_at:"2026-11-17T17:32:37Z",html_url:"https://github.com/ggml-org/llama.cpp/releases/tag/b12478"};
 const fetcher=(async url=>new Response(JSON.stringify(String(url).includes("?per_page=")?[nightly]:String(url).includes("/commits/")?{sha:revision.commit}:release)))as typeof fetch;
 const stable=await checkOfficialEngineRelease("llama.cpp",recipe,fetcher);assert.equal(stable.latest?.tag,"v1.0.0");
 const dev=await checkOfficialEngineRelease("llama.cpp",recipe,fetcher,"nightly");assert.equal(dev.latest?.tag,"b12478");
 const preview=await checkOfficialEngineRelease("llama.cpp",recipe,fetcher,"preview");assert.equal(preview.state,"no-release");assert.match(preview.message,/does not prove/u);
 const unsupported=await checkOfficialEngineRelease("lmstudio-llmster",undefined,fetcher,"nightly");assert.equal(unsupported.state,"unknown");
});
test("channel preference is durable, strictly validated and fences a stale all-engine response",async t=>{
 const {realpath,readFile,symlink,writeFile}=await import("node:fs/promises");
 const root=await realpath(await mkdtemp(join(tmpdir(),"updates-channel-")));t.after(()=>rm(root,{recursive:true,force:true}));
 let unblock:()=>void=()=>{};let started:()=>void=()=>{};const pending=new Promise<void>(r=>{unblock=r;});const observed=new Promise<void>(r=>{started=r;});
 const deps={root,recipes:[recipe],logger:{info(){},warn(){}},isExecutable:async()=>false,readEnvironment:async()=>({}),fetchImpl:(async url=>{started();await pending;return new Response(JSON.stringify(String(url).includes("?per_page=")?[release]:String(url).includes("/commits/")?{sha:revision.commit}:release));})as typeof fetch};
 const m=createManagedEngineManager(deps);await m.start();const checking=m.checkForUpdates();await observed;
 await assert.rejects(m.setReleaseChannel({engine:"llama.cpp",channel:"branch-head"}),/known engine/u);
 await assert.rejects(m.setReleaseChannel({engine:"__proto__",channel:"nightly"}),/known engine/u);
 await m.setReleaseChannel({engine:"llama.cpp",channel:"nightly"});unblock();await checking;
 const row=(await m.status()).updates!.rows.find(r=>r.id==="llama.cpp")!;assert.equal(row.channel,"nightly");assert.equal(row.latest,undefined);assert.equal(row.state,"unchecked");await m.dispose();
 const restarted=createManagedEngineManager(deps);await restarted.start();assert.equal((await restarted.status()).updates!.rows.find(r=>r.id==="llama.cpp")!.channel,"nightly");await restarted.dispose();
 const original=await readFile(join(root,".release-channels.json"),"utf8");await rm(join(root,".release-channels.json"));const external=join(root,"external.json");await writeFile(external,original);await symlink(external,join(root,".release-channels.json"));
 const damaged=createManagedEngineManager(deps);await assert.rejects(damaged.setReleaseChannel({engine:"llama.cpp",channel:"stable"}),/repair/u);assert.equal(await readFile(external,"utf8"),original);await damaged.dispose();
});
test("confirmation refuses a moved source tag or asset digest before admitting a build",async()=>{
 const receipt={channel:"stable" as const,releaseId:1,url:release.html_url,publishedAt:release.published_at,checkedAt:new Date().toISOString()};
 await assert.rejects(revalidateOfficialEngineRelease(recipe,{...revision,officialRelease:receipt},(async url=>new Response(JSON.stringify(String(url).includes("/commits/")?{sha:"f".repeat(40)}:release)))as typeof fetch,new AbortController().signal),/identity or checksum changed/u);
});

test("official package channels exclude yanked releases and preserve published file checksums",()=>{
 const file={url:"https://files.pythonhosted.org/packages/ab/cd/mlx_lm.whl",filename:"mlx_lm.whl",yanked:false,upload_time_iso_8601:"2026-11-17T10:20:19Z",digests:{sha256:"a".repeat(64)}};
 const feed={info:{name:"mlx-lm"},releases:{"0.32.2":[file],"0.33.0rc1":[file],"0.34.0.dev3":[file],"9.9.9":[{...file,yanked:true}]}};
 assert.equal(resolveMlxLmPackageRelease(feed,"stable").latest?.tag,"0.32.2");assert.equal(resolveMlxLmPackageRelease(feed,"preview").latest?.tag,"0.33.0rc1");assert.equal(resolveMlxLmPackageRelease(feed,"nightly").latest?.tag,"0.34.0.dev3");assert.equal(resolveMlxLmPackageRelease(feed,"nightly").latest?.artifacts?.[0]?.sha256,"a".repeat(64));
 assert.throws(()=>resolveMlxLmPackageRelease({...feed,info:{name:"attacker"}},"stable"));
 assert.throws(()=>resolveMlxLmPackageRelease({...feed,releases:{"0.32.2":[{...file,url:"https://attacker.invalid/packages/ab/mlx_lm.whl"}]}},"stable"));
});
