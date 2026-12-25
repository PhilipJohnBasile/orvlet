/** Stateless owner adapters. Main retains inventory, channel choices, queue and preview admission. */
import { createHash } from "node:crypto";
import type { ExternalEnginePreview, ManagedEngineReleaseChannel } from "@orvlet/shared/managed-engine-installs";
import { checkOfficialEngineRelease, compareEngineVersions, officialEngineJson } from "./managedEngineUpdates.js";
import { comparePythonPackageVersions, resolveMlxLmPackageRelease } from "./managedEnginePackageReleases.js";
import { externalCopyView, type ExternalInstallation, type ExternalRun } from "./externalEngineInventory.js";
const PYPI=new Set(["rapid-mlx","mtplx","mlx-lm","mlx-vlm","mlx-audio","mlx","exo","sglang","vllm-metal"]);
const GH:Readonly<Record<string,string>>={"ollama-app":"ollama","omlx-app":"omlx","mlx-serve-app":"mlx-serve",ollama:"ollama",omlx:"omlx","llama.cpp":"llama.cpp","mlx-serve":"mlx-serve"};
export async function checkExternalRelease(copy:ExternalInstallation,channel:ManagedEngineReleaseChannel,fetchImpl:typeof fetch,signal:AbortSignal):Promise<ExternalInstallation>{
 let release;
 try{
  if(copy.packageName&&PYPI.has(copy.packageName)&&["uv-tool","shared-python","development"].includes(copy.owner))release=resolveMlxLmPackageRelease(await officialEngineJson(`https://pypi.org/pypi/${copy.packageName}/json`,fetchImpl,signal),channel,copy.packageName);
  else release=await checkOfficialEngineRelease(GH[copy.engine]??copy.engine,undefined,fetchImpl,channel,signal);
 }catch(error){release={state:"error" as const,checkedAt:new Date().toISOString(),message:error instanceof Error?error.message:String(error)};}
 const latest=release.latest?.tag;const compare=copy.packageName&&PYPI.has(copy.packageName)&&["uv-tool","shared-python","development"].includes(copy.owner)?comparePythonPackageVersions:compareEngineVersions;const comparison=copy.version&&latest?compare(copy.version,latest):undefined;
 const ownerTarget=(copy.owner==="homebrew-formula"||copy.owner==="homebrew-cask")?copy.ownerLatest:copy.owner==="uv-tool"?latest:undefined;
 const available=!!copy.tool&&!!copy.ownerKey&&!copy.inventoryError&&!!copy.version&&!!ownerTarget&&compare(copy.version,ownerTarget)==="newer"&&(!["homebrew-formula","homebrew-cask"].includes(copy.owner)||channel==="stable")&&(release.state==="checked"||(["homebrew-formula","homebrew-cask"].includes(copy.owner)&&release.state==="unknown"));
 return {...copy,channel,release,comparison,updateAvailable:available,updateMessage:available?release.state==="unknown"?"Owner-packaged update available from local installer metadata; upstream comparison is unknown. Preview the named owner plan before confirming.":"An update is available through this installation's existing owner. Preview the exact plan before confirming.":(copy.owner==="homebrew-formula"||copy.owner==="homebrew-cask")&&channel!=="stable"?"Update method not implemented for this Homebrew release channel; the formula packages stable only.":(copy.owner==="homebrew-formula"||copy.owner==="homebrew-cask")&&comparison==="newer"&&copy.version===copy.ownerLatest?"Upstream is newer; this Homebrew formula already has its owner-supported version. Wait for the formula or use public owner instructions.":copy.updateMessage};
}
export function externalSeal(copy:ExternalInstallation):string {return createHash("sha256").update(JSON.stringify({...copy,release:copy.release?{...copy.release,checkedAt:undefined}:undefined})).digest("hex");}
export async function externalUpdatePreview(copy:ExternalInstallation,token:string,run:ExternalRun):Promise<ExternalEnginePreview>{
 if(!copy.updateAvailable||!copy.tool||!copy.ownerKey||!copy.version)throw new Error(copy.updateMessage);
 const targetVersion=(copy.owner==="homebrew-formula"||copy.owner==="homebrew-cask")?copy.ownerLatest!:copy.release!.latest!.tag;
 const command=(copy.owner==="homebrew-formula"||copy.owner==="homebrew-cask")?[copy.tool,"upgrade",...(copy.owner==="homebrew-cask"?["--cask","--greedy"]:["--formula"]),copy.ownerKey]:[copy.tool,"tool","upgrade",`${copy.ownerKey}==${targetVersion}`,"--no-config","--no-python-downloads","--no-sources","--default-index","https://pypi.org/simple"];
 if(copy.owner==="homebrew-cask"){
  const processes=await run(["/bin/ps","-axo","comm="]);
  if(processes.split("\n").some(path=>path.trim().startsWith(copy.location+"/")))throw new Error("Close this external app and its helpers before previewing or confirming its Homebrew cask update. Orvlet will not stop it.");
 }
 const ownerPlan=(copy.owner==="homebrew-formula"||copy.owner==="homebrew-cask")?(await run([copy.tool,"upgrade","--dry-run",...(copy.owner==="homebrew-cask"?["--cask","--greedy"]:["--formula"]),copy.ownerKey])).split("\n").filter(Boolean):["uv resolves the named tool's dependencies under its existing receipt constraints. Exact dependency changes are not known until its resolver runs.",...copy.dependencies];
 return {engine:copy.engine,installId:copy.installId,token,expiresAt:new Date(Date.now()+5*60000).toISOString(),copy:externalCopyView(copy),targetVersion,commands:[command],ownerPlan,constraints:[
  `Only ${copy.ownerKey} owned by ${copy.owner} is selected; installed ${copy.version}, requested ${targetVersion}.`,
  (copy.owner==="homebrew-formula"||copy.owner==="homebrew-cask")?"Homebrew may upgrade required dependencies. A cask replaces its signed app and has no guaranteed retained app backup; use a separate owner backup if required. Automatic metadata updates and cleanup are disabled. Old kegs are retained; owner rollback may require a retained keg/formula and is not guaranteed.":"uv owns dependency resolution for this isolated tool. Existing tool constraints are retained. No shared pip or conda environment is changed. Rollback requires a deliberate owner command for the previous version and compatible dependencies; Orvlet does not guarantee transactional rollback.",
  "No server restart, model load or managed-install record change. A partial owner failure is reported without automatic retry or rollback.",
 ]};
}
