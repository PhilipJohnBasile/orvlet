import { inspectOfficialLlmsterDistribution } from "./managedLlmsterDistribution.js";
import { resolveMlxLmPackageRelease } from "./managedEnginePackageReleases.js";
/** Stateless official metadata adapter. Main alone owns channel choices and accepted builds. */
import { z } from "zod";
import type { ManagedEngineRecipe, ManagedEngineReleaseChannel, ManagedEngineReleaseCheck, ManagedEngineRevision } from "@orvlet/shared/managed-engine-installs";
const SOURCES: Readonly<Record<string, string>> = {
  "llama.cpp":"ggml-org/llama.cpp", comfyui:"Comfy-Org/ComfyUI", ollama:"ollama/ollama", omlx:"jundot/omlx", "rapid-mlx":"raullenchai/Rapid-MLX", mtplx:"youssofal/MTPLX", "mlx-serve":"ddalcu/mlx-serve", "vllm-metal":"vllm-project/vllm-metal", sglang:"sgl-project/sglang", "mlx-lm":"ml-explore/mlx-lm", exo:"exo-explore/exo", mistralrs:"EricLBuehler/mistral.rs", splash:"incoai/splash", "splash-app":"incoai/splash",
};
const tag = z.string().max(96).regex(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/u);
const sha = z.string().regex(/^[a-f0-9]{40}$/u);
const releaseSchema = z.object({id:z.number().int().positive(),tag_name:tag,name:z.string().max(512).nullable().optional(),draft:z.boolean(),prerelease:z.boolean(),html_url:z.string().max(512),published_at:z.string().datetime().nullable(),assets:z.array(z.object({name:z.string().max(256),browser_download_url:z.string().max(1024),digest:z.string().max(100).nullable().optional()})).max(200)});
type Release = z.infer<typeof releaseSchema>;
export class ReleaseCheckError extends Error {
  constructor(message:string, readonly state:"error"|"rate-limited"="error", readonly retryAfter?:number){super(message);}
}
export async function officialEngineJson(url:string, fetchImpl:typeof fetch, signal?:AbortSignal):Promise<unknown>{
  const response=await fetchImpl(url,{redirect:"error",credentials:"omit",headers:{Accept:url.startsWith("https://pypi.org/")?"application/json":"application/vnd.github+json","X-GitHub-Api-Version":"2022-11-28"},signal:signal?AbortSignal.any([signal,AbortSignal.timeout(8000)]):AbortSignal.timeout(8000)});
  if(response.status===404)return undefined;
  if(response.status===429||(response.status===403&&response.headers.get("x-ratelimit-remaining")==="0")){
    const seconds=Number(response.headers.get("retry-after"));const reset=Number(response.headers.get("x-ratelimit-reset"))*1000;
    const retryAfter=Number.isFinite(reset)&&reset>Date.now()?Math.min(reset,Date.now()+86400000):Date.now()+Math.min(86400,Math.max(60,Number.isFinite(seconds)?seconds:60))*1000;
    throw new ReleaseCheckError("Official metadata request was rate-limited. Retry explicitly later.","rate-limited",retryAfter);
  }
  if(!response.ok)throw new ReleaseCheckError(`Official metadata request failed (HTTP ${response.status}).`);
  const limit=4*1024**2;
  if(Number(response.headers.get("content-length"))>limit)throw new ReleaseCheckError("Official metadata exceeds the size limit.");
  const reader=response.body?.getReader();if(!reader)throw new ReleaseCheckError("Official metadata has no response body.");
  let size=0;const chunks:Uint8Array[]=[];
  try{for(;;){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>limit)throw new ReleaseCheckError("Official metadata exceeds the size limit.");chunks.push(part.value);}}
  finally{await reader.cancel().catch(()=>{});}
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
/** Published tags only: flag mistakes must never opt stable users into rc/dev releases. */
export function officialReleaseChannel(id:string, release:Pick<Release,"tag_name"|"prerelease"|"name">):ManagedEngineReleaseChannel {
  const value=release.tag_name.toLowerCase();
  if(/(?:nightly|\bdev\d*|snapshot|canary|rolling)/u.test(value)||/\b(?:nightly|development)\b/iu.test(release.name??"")||(id==="llama.cpp"&&/^b\d+$/u.test(value)))return "nightly";
  if(release.prerelease||/(?:alpha|beta|preview|rc\d*|pre-release)/u.test(value))return "preview";
  return "stable";
}
function validateRelease(repo:string,release:Release):void {
  if(release.draft||!release.published_at||release.html_url!==`https://github.com/${repo}/releases/tag/${encodeURIComponent(release.tag_name)}`)throw new ReleaseCheckError("Official published release identity did not match the expected repository.");
}
function artifactFor(recipe:ManagedEngineRecipe,repo:string,release:Release):ManagedEngineRevision["artifact"] {
  if(recipe.buildKind!=="release-mistralrs"&&recipe.buildKind!=="release-mlx-serve"&&recipe.buildKind!=="python-vllm-metal")return undefined;
  const candidates=release.assets.filter(a=>recipe.buildKind==="release-mistralrs"?a.name==="mistralrs-metal-aarch64-apple-darwin.tar.gz":recipe.buildKind==="release-mlx-serve"?a.name==="mlx-serve-bin-macos-arm64.tar.gz":/^vllm_metal-[A-Za-z0-9.+_-]+-cp312-cp312-macosx_\d+_\d+_arm64\.whl$/u.test(a.name));
  if(candidates.length!==1)throw new ReleaseCheckError("This release does not publish one compatible official Apple Silicon artifact for this recipe.");
  const asset=candidates[0]!;
  const url=new URL(asset.browser_download_url);
  if(url.origin!=="https://github.com"||url.username||url.password||url.search||url.hash||url.pathname!==`/${repo}/releases/download/${encodeURIComponent(release.tag_name)}/${encodeURIComponent(asset.name)}`||!/^sha256:[a-f0-9]{64}$/u.test(asset.digest??""))throw new ReleaseCheckError("The compatible official artifact has no validated upstream SHA-256 or its URL identity changed.");
  return {url:asset.browser_download_url,sha256:asset.digest!.slice(7)};
}
/** CLI and desktop releases share tags, but never share an artifact identity. */
function splashArtifact(id: string, release: Release): { url: string; sha256: string } {
  const name = id === "splash-app" ? `Splash-${release.tag_name}.dmg` : `splash-${release.tag_name}-arm64-macos26.tar.gz`;
  const assets = release.assets.filter(asset => asset.name === name);
  const asset = assets[0];
  if (assets.length !== 1 || !asset || asset.browser_download_url !== `https://github.com/incoai/splash/releases/download/${encodeURIComponent(release.tag_name)}/${encodeURIComponent(name)}` || !/^sha256:[a-f0-9]{64}$/u.test(asset.digest ?? "")) {
    throw new ReleaseCheckError("The official Splash release has no unique checksummed artifact for this product and platform.");
  }
  return { url: asset.browser_download_url, sha256: asset.digest!.slice(7) };
}
async function resolveRelease(id:string,repo:string,recipe:ManagedEngineRecipe|undefined,release:Release,channel:ManagedEngineReleaseChannel,fetchImpl:typeof fetch,signal?:AbortSignal):Promise<ManagedEngineReleaseCheck>{
  validateRelease(repo,release);
  if(officialReleaseChannel(id,release)!==channel)throw new ReleaseCheckError("The upstream release changed channel. Check again before installing.");
  const checkedAt=new Date().toISOString();
  const commit=z.object({sha}).parse(await officialEngineJson(`https://api.github.com/repos/${repo}/commits/${encodeURIComponent(release.tag_name)}`,fetchImpl,signal)).sha;
  const latest={tag:release.tag_name,url:release.html_url,publishedAt:release.published_at!,releaseId:release.id,commit,...(id === "splash" || id === "splash-app" ? { artifacts: [splashArtifact(id, release)] } : {})};
  if(!recipe)return {state:"checked",checkedAt,latest,message:"Published official release; this catalog entry has no managed installation recipe yet."};
  if(recipe.sourceUrl!==`https://github.com/${repo}.git`)throw new ReleaseCheckError("Recipe source does not match the official metadata allowlist.");
  const artifact=artifactFor(recipe,repo,release);
  const resolvedRevision:ManagedEngineRevision={tag:release.tag_name,commit,...(artifact?{artifact}:{}),officialRelease:{channel,releaseId:release.id,url:release.html_url,publishedAt:release.published_at!,checkedAt}};
  return {state:"checked",checkedAt,latest,resolvedRevision,message:"Official immutable release resolved. Installation uses this engine's local recipe and requires preview and confirmation."};
}
async function resolveManagedMlxLm(recipe:ManagedEngineRecipe|undefined,channel:ManagedEngineReleaseChannel,fetchImpl:typeof fetch,signal?:AbortSignal,exactVersion?:string):Promise<ManagedEngineReleaseCheck> {
  const result=resolveMlxLmPackageRelease(await officialEngineJson("https://pypi.org/pypi/mlx-lm/json",fetchImpl,signal),channel,"mlx-lm",exactVersion);
  if(!recipe||!result.latest)return result;
  const wheels=result.latest.artifacts?.filter(a=>a.url.endsWith(`/mlx_lm-${result.latest!.tag}-py3-none-any.whl`))??[];
  if(wheels.length!==1)throw new ReleaseCheckError("Official MLX LM release must publish one non-yanked universal wheel.");
  const release=releaseSchema.parse(await officialEngineJson(`https://api.github.com/repos/ml-explore/mlx-lm/releases/tags/v${encodeURIComponent(result.latest.tag)}`,fetchImpl,signal));
  const resolved=await resolveRelease("mlx-lm","ml-explore/mlx-lm",recipe,release,channel,fetchImpl,signal);
  if(release.tag_name!==`v${result.latest.tag}`||!resolved.resolvedRevision)throw new ReleaseCheckError("MLX LM source and distribution versions differ.");
  return {...resolved,publishedChannels:result.publishedChannels,resolvedRevision:{...resolved.resolvedRevision,artifact:wheels[0]!},message:"Official MLX LM wheel checksum and immutable source resolved. Preview and confirmation are required."};
}
export async function checkOfficialEngineRelease(id:string,recipe:ManagedEngineRecipe|undefined,fetchImpl:typeof fetch,channel:ManagedEngineReleaseChannel="stable",signal?:AbortSignal):Promise<ManagedEngineReleaseCheck>{
  if(id==="lmstudio-llmster")return inspectOfficialLlmsterDistribution(fetchImpl,channel,signal);
  const checkedAt=new Date().toISOString();const repo=Object.hasOwn(SOURCES,id)?SOURCES[id]:undefined;
  if(!repo)return {state:"unknown",checkedAt,message:"No validated distribution-specific official release feed for this entry. SDK/bootstrap versions are not daemon versions."};
  try{
    if(id==="mlx-lm")return await resolveManagedMlxLm(recipe,channel,fetchImpl,signal);
    const candidates=z.array(releaseSchema).max(30).parse(await officialEngineJson(`https://api.github.com/repos/${repo}/releases?per_page=30`,fetchImpl,signal));
    // Stable can be outside the development-heavy enumeration (notably llama.cpp).
    const latest=await officialEngineJson(`https://api.github.com/repos/${repo}/releases/latest`,fetchImpl,signal);
    if(latest!==undefined)candidates.push(releaseSchema.parse(latest));
    const published=candidates.filter(r=>!r.draft&&r.published_at);
    for(const r of published)validateRelease(repo,r);
    const publishedChannels=[...new Set(published.map(r=>officialReleaseChannel(id,r)))];
    const release=published.filter(r=>officialReleaseChannel(id,r)===channel).sort((a,b)=>Date.parse(b.published_at!)-Date.parse(a.published_at!)||b.id-a.id)[0];
    if(!release)return {state:"no-release",checkedAt,publishedChannels,message:`No ${channel} release found in the latest official release plus first 30 published entries. This does not prove that this channel never exists.`};
    return {...await resolveRelease(id,repo,recipe,release,channel,fetchImpl,signal),publishedChannels};
  }catch(error){return {state:error instanceof ReleaseCheckError?error.state:"error",checkedAt,message:error instanceof ReleaseCheckError?error.message:error instanceof Error&&error.name==="TimeoutError"?"Official metadata request timed out.":"Official metadata could not be validated or reached.",...(error instanceof ReleaseCheckError&&error.retryAfter?{retryAfter:new Date(error.retryAfter).toISOString()}: {})};}
}
/** Confirm the exact displayed release, not a newer result or a moving tag. */
export async function revalidateOfficialEngineRelease(recipe:ManagedEngineRecipe,revision:ManagedEngineRevision,fetchImpl:typeof fetch,signal:AbortSignal):Promise<void>{
  if (recipe.engine === "lmstudio-llmster") {
    const checked = await inspectOfficialLlmsterDistribution(fetchImpl, "stable", signal);
    if (checked.resolvedRevision?.commit !== revision.commit || JSON.stringify(checked.resolvedRevision.artifact) !== JSON.stringify(revision.artifact)) throw new Error("Official llmster identity or checksum changed after preview.");
    return;
  }
  const receipt=revision.officialRelease;if(!receipt)return;
  const repo=Object.hasOwn(SOURCES,recipe.engine)?SOURCES[recipe.engine]:undefined;if(!repo)throw new Error("No official release source for this engine.");
  const release=releaseSchema.parse(await officialEngineJson(`https://api.github.com/repos/${repo}/releases/${receipt.releaseId}`,fetchImpl,signal));
  const result=recipe.engine==="mlx-lm" ? await resolveManagedMlxLm(recipe,receipt.channel,fetchImpl,signal,revision.tag.replace(/^v/u,"")) : await resolveRelease(recipe.engine,repo,recipe,release,receipt.channel,fetchImpl,signal);
  const resolved=result.resolvedRevision;
  if(recipe.engine==="mlx-lm" && (release.id!==receipt.releaseId || release.tag_name!==revision.tag || resolved?.officialRelease?.releaseId!==receipt.releaseId)) throw new Error("The official MLX LM release identity changed after preview.");
  if(!resolved||resolved.commit!==revision.commit||resolved.tag!==revision.tag||resolved.officialRelease?.url!==receipt.url||resolved.officialRelease.publishedAt!==receipt.publishedAt||JSON.stringify(resolved.artifact)!==JSON.stringify(revision.artifact))throw new Error("The official release identity or checksum changed after preview. Check again; the working build was preserved.");
}
export function compareEngineVersions(current:string,latest:string):"current"|"newer"|"ahead"|"unknown"{
 if(current===latest)return "current";
 const parse=(v:string)=>{const b=/^b(\d+)$/u.exec(v);if(b)return {kind:"b",parts:[Number(b[1])]};const s=/^v?(\d+)\.(\d+)\.(\d+)$/u.exec(v);return s?{kind:"v",parts:s.slice(1).map(Number)}:undefined;};
 const a=parse(current),b=parse(latest);if(!a||!b||a.kind!==b.kind)return "unknown";
 for(let i=0;i<a.parts.length;i++){if(a.parts[i]!==b.parts[i])return b.parts[i]!>a.parts[i]!?"newer":"ahead";}return "current";
}
