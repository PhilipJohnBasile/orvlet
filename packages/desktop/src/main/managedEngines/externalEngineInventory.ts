/** Bounded metadata reads only. Never invokes an inference executable or imports Python code. */
import { readFile, readdir, lstat, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { ExternalEngineCopy } from "@orvlet/shared/managed-engine-installs";
export type ExternalRun = (argv:readonly string[],network?:boolean)=>Promise<string>;
export interface ExternalInventoryOptions {readonly home:string;readonly run:ExternalRun;readonly brewPaths?:readonly string[];readonly appsRoot?:string;readonly pythonRoots?:readonly [string,ExternalEngineCopy["owner"],string?][];}
export interface ExternalInstallation extends ExternalEngineCopy {readonly receipt:string;readonly tool?:string;readonly ownerKey?:string;}
const PACKAGES:Readonly<Record<string,string>>={"llama.cpp":"llama.cpp",ollama:"ollama",omlx:"omlx","rapid-mlx":"rapid-mlx",mtplx:"mtplx","mlx-serve":"mlx-serve","mlx-lm":"mlx-lm","mlx-vlm":"mlx-vlm","mlx-audio":"mlx-audio",exo:"exo","vllm-metal":"vllm-metal",sglang:"sglang",splash:"splash","splash-app":"splash-app",vmlx:"vmlx",magnitude:"magnitude",openvino:"openvino",ggml:"ggml",mlx:"mlx"};
const APPS:Readonly<Record<string,{engine:string;name:string}>>={"Splash.app":{engine:"splash-app",name:"Splash desktop"},"Ollama.app":{engine:"ollama-app",name:"Ollama desktop"},"oMLX.app":{engine:"omlx-app",name:"oMLX desktop"},"MLX-Serve.app":{engine:"mlx-serve-app",name:"native MLX-Serve desktop"},"Rapid-MLX Desktop.app":{engine:"rapid-mlx-app",name:"Rapid-MLX desktop"},"vMLX.app":{engine:"vmlx",name:"vMLX desktop"},"Magnitude.app":{engine:"magnitude",name:"Magnitude desktop and bundled CLI"},"Bionic.app":{engine:"bionic",name:"Bionic desktop"},"LM Studio.app":{engine:"lmstudio-app",name:"LM Studio desktop"}};
const safeVersion=z.string().min(1).max(96).regex(/^[A-Za-z0-9][A-Za-z0-9._+,!-]*$/u);
const brewSchema=z.object({formulae:z.array(z.object({name:z.string().max(100),full_name:z.string().max(200),versions:z.object({stable:z.string().nullable()}),installed:z.array(z.object({version:z.string().max(96)})).max(40),linked_keg:z.string().nullable().optional(),dependencies:z.array(z.string().max(200)).max(200).optional(),pinned:z.boolean().optional()})).max(3000),casks:z.array(z.object({token:z.string().max(100),full_token:z.string().max(200).optional(),version:z.string().max(96),installed:z.union([z.string(),z.array(z.string()).max(40)]).nullable(),auto_updates:z.boolean().nullish(),artifacts:z.array(z.record(z.string(),z.unknown())).max(100).optional()})).max(1000)});
export async function boundedMetadata(path:string,limit=1024*1024):Promise<string>{const st=await lstat(path);if(!st.isFile()||st.isSymbolicLink()||st.size>limit)throw new Error("Metadata is linked, not a file, or exceeds the read limit.");return readFile(path,"utf8");}
function copy(engine:string,name:string,owner:ExternalEngineCopy["owner"],location:string,receipt:string,extra:Partial<ExternalInstallation>={}):ExternalInstallation {
 return {engine,name,owner,location,receipt,installId:createHash("sha256").update(JSON.stringify([engine,owner,location])).digest("hex"),channel:"stable",updateAvailable:false,updateMessage:"Update method not implemented for this installation owner.",instructions:`https://github.com/search?q=${encodeURIComponent(engine)}` ,dependencies:[],...extra};
}
async function brewMetadata(brew:string,options:ExternalInventoryOptions,errors:string[]):Promise<z.infer<typeof brewSchema>> {
 try{return brewSchema.parse(JSON.parse(await options.run([brew,"info","--json=v2","--installed"])));}
 catch(original){
  const prefix=dirname(dirname(brew));const result:z.infer<typeof brewSchema>={formulae:[],casks:[]};
  const failures:string[]=[];
  for(const [directory,kind]of [["Cellar","--formula"],["Caskroom","--cask"]] as const){
   const entries=await readdir(join(prefix,directory),{withFileTypes:true}).catch(()=>[]);
   if(entries.length>3000)throw new Error("Homebrew installed directory exceeds the inventory bound.");
   for(const entry of entries){
    if(!entry.isDirectory()||!Object.hasOwn(PACKAGES,entry.name))continue;
    try{const data=brewSchema.parse(JSON.parse(await options.run([brew,"info","--json=v2",kind,entry.name])));result.formulae.push(...data.formulae);result.casks.push(...data.casks);}
    catch(error){failures.push(`Homebrew known-engine metadata (${entry.name}): ${error instanceof Error?error.message:String(error)}`);}
   }
  }
  if(!result.formulae.length&&!result.casks.length)throw original;
  errors.push("Homebrew full installed inventory is unavailable; showing present known-engine metadata from local definitions only.",...failures);
  return result;
 }
}
export async function inventoryExternalEngines(options:ExternalInventoryOptions):Promise<{copies:ExternalInstallation[];errors:string[]}> {
 const copies:ExternalInstallation[]=[];const errors:string[]=[];const ownedApps=new Set<string>();
 for(const brew of options.brewPaths??["/opt/homebrew/bin/brew","/usr/local/bin/brew"]){
  if(!await lstat(brew).catch(()=>undefined))continue;
  try{
   const data=await brewMetadata(brew,options,errors);const prefix=brew.slice(0,-9);
   for(const f of data.formulae){const engine=PACKAGES[f.name];if(!engine||!f.installed.length)continue;
    const location=join(prefix,"Cellar",f.name);const ownerKey=f.full_name;
    if(!/^[A-Za-z0-9][A-Za-z0-9@+._/-]*$/u.test(ownerKey)||ownerKey.includes(".."))continue;
    copies.push(copy(engine,f.name,"homebrew-formula",location,JSON.stringify(f),{version:f.linked_keg??f.installed.at(-1)?.version,ownerLatest:f.versions.stable??undefined,packageName:f.name,tool:brew,ownerKey,dependencies:f.dependencies??[],updateMessage:f.pinned?"This Homebrew formula is pinned. Unpin deliberately outside Orvlet before updating.":"Check the owner-supported stable version before previewing.",instructions:`https://formulae.brew.sh/formula/${f.name}`,inventoryError:f.pinned?"Homebrew formula is pinned.":undefined}));
    const active=f.linked_keg??f.installed.at(-1)?.version;
    for(const retained of f.installed.filter(k=>k.version!==active))copies.push(copy(engine,`${f.name} (retained keg)`,"homebrew-formula",join(location,retained.version),JSON.stringify(f),{version:retained.version,packageName:f.name,ownerLatest:f.versions.stable??undefined,instructions:`https://formulae.brew.sh/formula/${f.name}`,updateMessage:"Retained Homebrew keg; update the active formula copy through its existing owner. This kept version is not independently upgraded.",dependencies:f.dependencies??[]}));
   }
   for(const c of data.casks){if(!c.installed)continue;const app=Object.entries(APPS).find(([,v])=>(v.engine === c.token || v.engine.replace(/-app$/u,"")===c.token));const engine=PACKAGES[c.token]??app?.[1].engine;if(!engine)continue;
    const location=app?join(options.appsRoot??"/Applications",app[0]):join(prefix,"Caskroom",c.token);ownedApps.add(location);
    if(!/^[A-Za-z0-9][A-Za-z0-9@+._/-]*$/u.test(c.full_token??c.token)||(c.full_token??c.token).includes(".."))continue;
    const safeCask=!!app&&!!c.artifacts?.length&&c.artifacts.every(a=>Object.keys(a).every(k=>k==="app"||k==="target"||k==="zap")&&(!a.app||(Array.isArray(a.app)&&a.app.length===1&&a.app[0]===app[0]))&&(!a.target||a.target===location));
    copies.push(copy(engine,app?.[1].name??c.token,"homebrew-cask",location,JSON.stringify(c),{version:Array.isArray(c.installed)?c.installed.at(-1):c.installed,ownerLatest:c.version,packageName:c.token,tool:safeCask?brew:undefined,ownerKey:safeCask?(c.full_token??c.token):undefined,instructions:c.token==="mlx-serve"?"https://github.com/ddalcu/mlx-serve":c.token==="vmlx"?"https://mlx.studio/":`https://formulae.brew.sh/cask/${c.token}`,updateMessage:safeCask?"Check this app-only Homebrew cask before previewing. It must be closed during update.":"Update method not implemented: this cask has lifecycle artifacts requiring a dedicated safe plan. Use its existing Homebrew owner explicitly."}));
   }
  }catch(e){errors.push(`Homebrew metadata (${brew}): ${e instanceof Error?e.message:String(e)}`);}
 }
 const pythonRoots=options.pythonRoots??[
  ["/opt/anaconda3","shared-python"],["/opt/anaconda3/envs/speech","shared-python"],
  [join(options.home,"git/omlx/.venv"),"development"],[join(options.home,"git/mlx-serve/.venv"),"development"],[join(options.home,"git/mlx-lm/.venv"),"development"],
  ...["mtplx","rapid-mlx","omlx","exo","mlx-lm"].map(p=>[join(options.home,".local/share/uv/tools",p),"uv-tool",p] as [string,"uv-tool",string])];
 const seenSites=new Set<string>();
 for(const [root,owner,primary]of pythonRoots){
  if(!await lstat(root).catch(()=>undefined))continue;
  try{
   const receipt=primary?await boundedMetadata(join(root,"uv-receipt.toml")):"";
   const lib=join(root,"lib");const versions=(await readdir(lib)).filter(n=>/^python3\.\d+$/u.test(n)).slice(0,8);
   for(const py of versions){const site=await realpath(join(lib,py,"site-packages"));if(seenSites.has(site))continue;seenSites.add(site);const entries=await readdir(site);if(entries.length>4000)throw new Error("Distribution inventory exceeds the limit.");
    for(const entry of entries.filter(n=>n.endsWith(".dist-info"))){const normalized=entry.split(/-\d/u)[0]!.replaceAll("_","-");if(!PACKAGES[normalized])continue;
     const path=join(site,entry,"METADATA");const meta=await boundedMetadata(path);const name=/^Name: (.+)$/mu.exec(meta)?.[1]?.toLowerCase().replaceAll("_","-");const version=/^Version: (.+)$/mu.exec(meta)?.[1];if(name!==normalized||!safeVersion.safeParse(version).success)throw new Error("Invalid package distribution identity.");
     const deps=[...meta.matchAll(/^Requires-Dist: (.+)$/gmu)].map(m=>m[1]!).slice(0,200);
     const direct=await lstat(join(site,entry,"direct_url.json")).catch(()=>undefined);
     const registry=primary===name&&!direct&&receipt.includes(`name = "${primary}"`)&&!/git\+|editable|directory|url\s*=|index\s*=/u.test(receipt);
     copies.push(copy(PACKAGES[name]!,name,owner,owner==="uv-tool"?await realpath(root):site,receipt+meta,{packageName:name,version,dependencies:deps,tool:registry?"/opt/homebrew/bin/uv":undefined,ownerKey:registry?primary:undefined,instructions:`https://pypi.org/project/${name}/`,updateMessage:owner==="development"?"Update method not implemented: source checkout and lockfile own this environment.":owner==="shared-python"?"Update method not implemented: shared pip/conda dependencies require a reviewed compatibility and rollback plan.":primary!==name?`Dependency owned by uv tool ${primary}; update the owning tool, never this dependency independently.`:registry?"Check the selected official package channel before previewing.":"Update method not implemented: uv receipt is not a simple registry-owned tool."}));
    }
   }
  }catch(e){errors.push(`Python metadata (${root}): ${e instanceof Error?e.message:String(e)}`);}
 }
 for(const [bundle,identity]of Object.entries(APPS)){const location=join(options.appsRoot??"/Applications",bundle);if(ownedApps.has(location)||!await lstat(location).catch(()=>undefined))continue;
  try{const plist=join(location,"Contents/Info.plist");await realpath(plist);const raw=await options.run(["/usr/bin/plutil","-extract","CFBundleShortVersionString","raw","-o","-",plist]);const version=safeVersion.parse(raw.trim());copies.push(copy(identity.engine,identity.name,"manual-app",location,await boundedMetadata(plist).catch(()=>version),{version,instructions:identity.engine==="vmlx"?"https://mlx.studio/":identity.engine==="bionic"||identity.engine==="lmstudio-app"?"https://lmstudio.ai/":identity.engine==="rapid-mlx-app"?"https://rapidmlx.com/":identity.engine==="magnitude"?"https://github.com/magnitudedev/magnitude":identity.engine==="omlx-app"?"https://github.com/jundot/omlx":identity.engine==="mlx-serve-app"?"https://github.com/ddalcu/mlx-serve":"https://ollama.com/",updateMessage:"Update method not implemented: use this signed app's official updater. No app replacement or service restart is performed."}));}
  catch{copies.push(copy(identity.engine,identity.name,"manual-app",location,"unreadable",{inventoryError:"App bundle version metadata could not be read.",instructions:"https://github.com/"}));}
 }
 for(const [engine,name,path,instructions]of [
  ["lmstudio-lms","LM Studio lms CLI",join(options.home,".lmstudio/bin/lms"),"https://lmstudio.ai/docs/cli"],
  ["magnitude-cli","Magnitude CLI",join(options.home,".magnitude/bin/magnitude"),"https://github.com/magnitudedev/magnitude"],
  ["omlx-wrapper","oMLX wrapper",join(options.home,".omlx/bin/omlx"),"https://github.com/jundot/omlx"],
 ] as const){if(!await lstat(path).catch(()=>undefined))continue;const target=await realpath(path).catch(()=>path);const app=copies.find(c=>target.startsWith(c.location+"/"));copies.push(copy(engine,name,"unknown",path,target,{version:app?.version,instructions,updateMessage:app?`Bundled entrypoint owned by ${app.name}; use that app's updater.`:"Update method not implemented: executable is present but its independent version/owner is unknown. No CLI is invoked because it may start a daemon."}));}
 return {copies,errors};
}

export function externalCopyView(copy:ExternalInstallation):ExternalEngineCopy {
 const {receipt:_receipt,tool:_tool,ownerKey:_ownerKey,...view}=copy;
 return view;
}
