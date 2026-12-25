/** Official mlx-lm package metadata for the catalog row; no installation side effects. */
import { z } from "zod";
import type { ManagedEngineReleaseChannel, ManagedEngineReleaseCheck } from "@orvlet/shared/managed-engine-installs";
const fileSchema=z.object({url:z.string().max(1024),filename:z.string().max(256),yanked:z.boolean(),upload_time_iso_8601:z.string().datetime(),digests:z.object({sha256:z.string().regex(/^[a-f0-9]{64}$/u)})});
const packageSchema=z.object({info:z.object({name:z.string().max(100)}),releases:z.record(z.string().max(96),z.array(fileSchema).max(200))});
function version(value:string):{key:number[];channel:ManagedEngineReleaseChannel}|undefined {
 const match=/^(\d+)\.(\d+)\.(\d+)(?:(a|b|rc)(\d+))?(?:\.post(\d+))?(?:\.dev(\d+))?$/u.exec(value);
 if(!match)return undefined;
 const parts=match.slice(1,4).map(Number);
 if(![...parts,...[match[5],match[6],match[7]].filter(v=>v!==undefined).map(Number)].every(Number.isSafeInteger))return undefined;
 const stage=match[4]==="a"?1:match[4]==="b"?2:match[4]==="rc"?3:match[7]&&!match[6]?0:4;
 return {key:[...parts,stage,Number(match[5]??0),match[6]===undefined?-1:Number(match[6]),match[7]===undefined?Infinity:Number(match[7])],channel:match[7]?"nightly":match[4]?"preview":"stable"};
}
/** Compare admitted public distribution versions; local build labels do not change public release order. */
export function comparePythonPackageVersions(current:string,latest:string):"current"|"newer"|"ahead"|"unknown" {
 const publicVersion=(value:string)=>/^[^+]+(?:\+[a-zA-Z0-9]+(?:[._-][a-zA-Z0-9]+)*)?$/u.test(value)?version(value.split("+")[0]!):undefined;
 const a=publicVersion(current),b=publicVersion(latest);if(!a||!b)return "unknown";
 for(let i=0;i<a.key.length;i++)if(a.key[i]!==b.key[i])return b.key[i]!>a.key[i]!?"newer":"ahead";
 return "current";
}
export function resolveMlxLmPackageRelease(raw:unknown,channel:ManagedEngineReleaseChannel,packageName="mlx-lm",exactVersion?:string):ManagedEngineReleaseCheck {
 const data=packageSchema.parse(raw);if(data.info.name!==packageName)throw new Error("Official package identity did not match.");const checkedAt=new Date().toISOString();
 const entries=Object.entries(data.releases);if(entries.length>2000)throw new Error("Package release count exceeds the limit.");
 const releases=entries.filter(([tag])=>exactVersion===undefined||tag===exactVersion).flatMap(([tag,files])=>{
  const parsed=version(tag);if(!parsed)return [];
  const artifacts=files.filter(f=>!f.yanked).map(f=>{
   const url=new URL(f.url);
   if(url.origin!=="https://files.pythonhosted.org"||url.username||url.password||url.search||url.hash||!url.pathname.startsWith("/packages/")||decodeURIComponent(url.pathname.split("/").at(-1)!)!==f.filename)throw new Error("Package file URL does not identify the official distribution.");
   return {url:f.url,sha256:f.digests.sha256,publishedAt:f.upload_time_iso_8601};
  });
  return artifacts.length?[{tag,parsed,artifacts}]:[];
 });
 const publishedChannels=[...new Set(releases.map(r=>r.parsed.channel))];
 const selected=releases.filter(r=>r.parsed.channel===channel).sort((a,b)=>{
  const comparison=comparePythonPackageVersions(a.tag,b.tag);
  return comparison==="newer"?1:comparison==="ahead"?-1:0;
 })[0];
 if(!selected)return {state:"no-release",checkedAt,publishedChannels,message:`No non-yanked ${channel} package release was published in the bounded official feed.`};
 return {state:"checked",checkedAt,publishedChannels,latest:{tag:selected.tag,url:`https://pypi.org/project/${packageName}/${selected.tag}/`,publishedAt:selected.artifacts.map(f=>f.publishedAt).sort()[0]!,artifacts:selected.artifacts.map(({url,sha256})=>({url,sha256}))},message:`Official ${packageName} package release and file checksums. Installation ownership is evaluated separately.`};
}
