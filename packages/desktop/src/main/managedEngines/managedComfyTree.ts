/** ComfyUI ownership is sealed only during a fresh install; mixed user data is never adopted. */
import { createHash } from "node:crypto";
import { lstat, readdir, readFile, readlink, writeFile, unlink, rmdir } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { z } from "zod";
import type { ManagedEngineBuild } from "@orvlet/shared/managed-engine-installs";
import { sha256File } from "./managedEngineFileHash.js";
import { retainOllamaNotices } from "./managedOllamaNotices.js";
const INVENTORY = ".orvlet-comfy-files.json";
const entrySchema = z.strictObject({ path: z.string().min(1).max(2048).refine(p => !p.startsWith("/") && !p.split("/").some(v => !v || v === "." || v === "..")), kind: z.enum(["file", "directory", "link"]), sha256: z.string().regex(/^[a-f0-9]{64}$/u).optional(), target: z.string().max(2048).optional() });
type Entry = z.infer<typeof entrySchema>;
const digest = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const retained = (path: string) => /^(?:src\/)?(?:models|custom_nodes|input|output|temp|user|workflows|settings|licenses)(?:\/|$)/u.test(path)
  || /(?:^|\/)(?:LICENSE[^/]*|NOTICE[^/]*|[^/]*(?:settings|workflows)[^/]*)$/iu.test(path)
  || /\.(?:json|ya?ml|safetensors|ckpt|gguf|pth|pt)$/iu.test(path);
async function info(path: string) { return lstat(path).catch((e: NodeJS.ErrnoException) => { if (e.code === "ENOENT") return undefined; throw e; }); }
export async function sealComfyTree(root: string, revision: string): Promise<string> {
  await retainOllamaNotices(root, revision, "venv");
  const entries: Entry[] = [];
  const walk = async (prefix: string): Promise<void> => {
    for (const name of (await readdir(join(root, prefix))).sort()) {
      const path = prefix ? `${prefix}/${name}` : name;
      if (retained(path) || path === ".orvlet-incomplete" || path === INVENTORY || path === "src/.git") continue;
      if (entries.length >= 100000) throw new Error("ComfyUI ownership inventory exceeds its bound.");
      const full = join(root, path); const value = await lstat(full);
      if (value.isDirectory()) { entries.push({path,kind:"directory"}); await walk(path); }
      else if (value.isFile() && value.nlink === 1) entries.push({path,kind:"file",sha256:await sha256File(full)});
      else if (value.isSymbolicLink()) {
        const target=await readlink(full); if (!resolve(full,"..",target).startsWith(resolve(root)+sep)) throw new Error("ComfyUI ownership inventory contains an external link.");
        entries.push({path,kind:"link",target});
      } else throw new Error("ComfyUI ownership inventory contains linked or special data.");
    }
  };
  await walk(""); const bytes=Buffer.from(JSON.stringify(entries)+"\n"); if(bytes.length>32*1024**2)throw new Error("ComfyUI ownership inventory exceeds its size bound.");
  await writeFile(join(root,INVENTORY),bytes,{flag:"wx",mode:0o600}); return digest(bytes);
}
export async function validateComfyTree(build: ManagedEngineBuild, retry: boolean): Promise<Entry[]> {
  const guidance="ComfyUI legacy/unowned inventory: data was preserved. Stop the engine, back up models, workflows, custom_nodes and settings, then inspect/migrate this installation manually. Do not delete its folder.";
  if(!build.treeSha256)throw new Error(guidance);
  const manifest=join(build.installPath,INVENTORY);const value=await info(manifest);
  if(!value?.isFile()||value.nlink!==1||value.size>32*1024**2)throw new Error(guidance);
  const bytes=await readFile(manifest);if(digest(bytes)!==build.treeSha256)throw new Error("ComfyUI ownership inventory changed; data was preserved.");
  const entries=z.array(entrySchema).max(100000).parse(JSON.parse(bytes.toString("utf8")));
  const map=new Map(entries.map(e=>[e.path,e]));if(map.size!==entries.length)throw new Error("ComfyUI inventory has duplicate paths.");
  const present:Entry[]=[];
  for(const entry of entries){
    if(retained(entry.path)||entry.path===INVENTORY||entry.path===".orvlet-incomplete"||(entry.path === "src/.git" || entry.path.startsWith("src/.git/")))throw new Error("ComfyUI inventory claims retained data.");
    const parts=entry.path.split("/");let missing=false;
    for(let n=1;n<parts.length;n++){
      const parent=parts.slice(0,n).join("/");if(map.get(parent)?.kind!=="directory")throw new Error("ComfyUI inventory has unowned ancestors.");
      const v=await info(join(build.installPath,parent));if(!v){missing=true;break;}if(!v.isDirectory()||v.isSymbolicLink())throw new Error("ComfyUI inventory ancestor is linked or changed.");
    }
    const full=join(build.installPath,entry.path);const v=missing?undefined:await info(full);
    if(!v){if(retry)continue;throw new Error("ComfyUI recorded code is missing or changed.");}
    if(entry.kind==="directory"){if(!v.isDirectory()||v.isSymbolicLink())throw new Error("ComfyUI recorded directory is linked or changed.");}
    else if(entry.kind==="file"){if(!v.isFile()||v.nlink!==1||await sha256File(full)!==entry.sha256)throw new Error("ComfyUI recorded file is linked or changed.");}
    else if(!v.isSymbolicLink()||await readlink(full)!==entry.target||!resolve(full,"..",entry.target!).startsWith(resolve(build.installPath)+sep))throw new Error("ComfyUI recorded link changed.");
    present.push(entry);
  }
  return present;
}
export async function removeComfyTree(build: ManagedEngineBuild): Promise<void> {
  const entries=await validateComfyTree(build,true);
  for(const entry of entries.filter(e=>e.kind!=="directory"))await unlink(join(build.installPath,entry.path));
  for(const entry of entries.filter(e=>e.kind==="directory").sort((a,b)=>b.path.length-a.path.length))await rmdir(join(build.installPath,entry.path)).catch((e:NodeJS.ErrnoException)=>{if(e.code!=="ENOTEMPTY"&&e.code!=="ENOENT")throw e;});
  // Keep the inventory, user data and containing revision directory as the recovery/preservation receipt.
}
