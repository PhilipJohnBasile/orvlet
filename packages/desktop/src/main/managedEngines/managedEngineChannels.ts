/** Preferences only; accepted builds remain solely in install.json. Called by Main's owner/queue. */
import { randomBytes } from "node:crypto";
import { lstat, mkdir, open, realpath, rename, rm } from "node:fs/promises";
import { constants } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { managedEngineReleaseChannelSchema, type ManagedEngineReleaseChannel } from "@orvlet/shared/managed-engine-installs";
const schema=z.strictObject({version:z.literal(1),channels:z.record(z.string().min(1).max(64),managedEngineReleaseChannelSchema)});
const name=".release-channels.json";
async function rootCheck(root:string):Promise<void>{
 const info=await lstat(root);
 if(!info.isDirectory()||info.isSymbolicLink()||await realpath(root)!==resolve(root))throw new Error("Release channel preferences have a linked or unexpected root. Restore the owned preferences path before changing channels.");
}
async function read(root:string):Promise<Record<string,ManagedEngineReleaseChannel>>{
 try{await rootCheck(root);}catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return {};throw error;}
 let handle;
 try{
  handle=await open(join(root,name),constants.O_RDONLY|constants.O_NOFOLLOW);
  const info=await handle.stat();if(!info.isFile()||info.nlink!==1||info.size>16384)throw new Error("Unexpected preference file type or size.");
  const value=schema.parse(JSON.parse(await handle.readFile("utf8")));if(Object.keys(value.channels).length>64)throw new Error("Too many preferences.");return value.channels;
 }catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return {};throw new Error("Release channel preferences could not be read safely. Back up and repair .release-channels.json; it was left unchanged.");}
 finally{await handle?.close();}
}
export async function readManagedEngineChannels(root:string):Promise<Record<string,ManagedEngineReleaseChannel>>{return read(root);}
export async function writeManagedEngineChannel(root:string,engine:string,channel:ManagedEngineReleaseChannel):Promise<Record<string,ManagedEngineReleaseChannel>>{
 await mkdir(root,{recursive:true,mode:0o700});await rootCheck(root);
 const channels=await read(root);const next={...channels,[engine]:channel};schema.parse({version:1,channels:next});
 const temporary=join(root,`.release-channels.${randomBytes(6).toString("hex")}.tmp`);
 try{
  const handle=await open(temporary,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);
  try{await handle.writeFile(JSON.stringify({version:1,channels:next})+"\n");await handle.sync();}finally{await handle.close();}
  // Recheck the destination immediately before atomic replacement; never follow links or adopt damaged data.
  await rootCheck(root);await read(root);await rename(temporary,join(root,name));
 }finally{await rm(temporary,{force:true});}
 return next;
}
