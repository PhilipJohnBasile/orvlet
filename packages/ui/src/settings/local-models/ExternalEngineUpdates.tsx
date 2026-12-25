import { useState } from "react";
import type { ExternalEngineCopy, ExternalEnginePreview, ManagedEngineReleaseChannel } from "@orvlet/shared/managed-engine-installs";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog.js";
import { SegmentedControl } from "@/components/ui/segmented-control.js";
import { plainManagedEngineError, type ManagedEnginesController } from "./useManagedEngines.js";

/** Renderer holds only a temporary preview; Main owns identity, admission and execution. */
export function ExternalEngineUpdates({controller}:{controller:ManagedEnginesController}) {
 const [preview,setPreview]=useState<ExternalEnginePreview|null>(null);
 const [busy,setBusy]=useState(false);const [error,setError]=useState<string|null>(null);
 const inventory=controller.status?.updates?.external;
 const perform=async(action:()=>Promise<unknown>)=>{setBusy(true);setError(null);try{await action();}catch(e){setError(plainManagedEngineError(e));}finally{setBusy(false);}};
 const showPreview=(copy:ExternalEngineCopy)=>perform(async()=>{if(!controller.api.previewExternal)throw new Error("External update preview is unavailable.");setPreview(await controller.api.previewExternal({engine:copy.engine,installId:copy.installId}));});
 return <section className="space-y-2 border-t border-border pt-3" data-testid="external-engine-updates">
  <div className="flex items-center justify-between gap-2"><p className="text-ui-base font-medium">External installations</p><Button type="button" size="sm" variant="outline" disabled={busy||!controller.api.refreshExternal||inventory?.operation?.state==="updating"} data-testid="external-engine-refresh" onClick={()=>void perform(()=>controller.run(api=>{if(!api.refreshExternal)throw new Error("External inventory is unavailable.");return api.refreshExternal();}))}>Refresh installed copies</Button></div>
  <p className="text-ui-sm text-foreground-subtle">Read local installer and app metadata, then use Check for updates above for official releases. Each copy stays with its existing owner.</p>
  {inventory?.scannedAt?<p className="text-ui-sm text-foreground-subtle">Inventory read: {new Date(inventory.scannedAt).toLocaleString()}</p>:<p className="text-ui-sm text-foreground-subtle">Local inventory has not been read yet.</p>}
  {error?<p role="alert" className="text-ui-sm text-destructive">{error}</p>:null}
  {inventory?.errors.map(message=><p key={message} className="break-all text-ui-sm text-warning">{message}</p>)}
  {inventory?.copies.map(copy=><div key={copy.installId} className="space-y-1 border-t border-border py-2" data-testid={`external-copy-${copy.installId}`}>
   <p className="text-ui-base font-medium">{copy.name} · External</p>
   <p className="text-ui-sm">Owner: {copy.owner}{copy.packageName?` · ${copy.packageName}`:""} · Installed: {copy.version??"Unknown"}</p>
   <p className="break-all text-ui-sm text-foreground-subtle">{copy.location}</p>
   <SegmentedControl<ManagedEngineReleaseChannel> label={`${copy.name} external release channel at ${copy.location}`} value={copy.channel} options={[{value:"stable",label:"Stable",disabled:busy},{value:"preview",label:"Preview / RC",disabled:busy},{value:"nightly",label:"Development",disabled:busy}]} onValueChange={channel=>void perform(()=>controller.run(api=>{if(!api.setReleaseChannel)throw new Error("Channel choices are unavailable.");return api.setReleaseChannel({engine:copy.engine,channel});}))}/>
   <p className="text-ui-sm">Official {copy.channel}: {copy.release?.latest?.tag??"Unknown"} · {copy.release?.state??"unchecked"}{copy.comparison?` · ${copy.comparison==="newer"?"Upstream update available":copy.comparison==="current"?"Current at this check":copy.comparison==="ahead"?"Installed version is ahead":"Version ordering unknown"}`:""}</p>
   {copy.ownerLatest?<p className="text-ui-sm">Owner-packaged stable: {copy.ownerLatest} (local installer metadata)</p>:null}
   {copy.release?.checkedAt?<p className="text-ui-sm text-foreground-subtle">Checked: {new Date(copy.release.checkedAt).toLocaleString()} · {copy.release.latest?.url}</p>:null}
   {copy.inventoryError?<p className="text-ui-sm text-warning">{copy.inventoryError}</p>:null}
   <p className="text-ui-sm text-foreground-subtle">{copy.release?.message} {copy.updateMessage}</p>
   <a className="text-ui-sm underline" href={copy.instructions} target="_blank" rel="noreferrer">Public owner instructions</a>
   {copy.updateAvailable?<Button type="button" size="sm" variant="outline" disabled={busy||inventory.operation?.state==="updating"} data-testid={`external-preview-${copy.installId}`} onClick={()=>void showPreview(copy)}>Preview owner update…</Button>:null}
  </div>)}
  {inventory?.operation?<div role="status" className="space-y-1"><p className="text-ui-sm">{inventory.operation.state}: {inventory.operation.message}</p><pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all text-ui-sm">{inventory.operation.logTail.join("\n")}</pre></div>:null}
  <Dialog open={preview!==null} onOpenChange={open=>{if(!open&&!busy)setPreview(null);}}><DialogContent className="max-h-[85vh] overflow-y-auto" data-testid="external-engine-preview"><DialogTitle>Update this external copy?</DialogTitle><DialogDescription>Review the existing owner's changes and rollback limits. Only Confirm update invokes the updater.</DialogDescription>
   {preview?<><p className="break-all text-ui-sm">{preview.copy.name} · {preview.copy.owner} · {preview.copy.location}</p><p className="text-ui-sm">{preview.copy.version} → {preview.targetVersion} · {preview.copy.channel}</p>{preview.constraints.map(c=><p key={c} className="text-ui-sm">{c}</p>)}<pre className="whitespace-pre-wrap break-all text-ui-sm">{preview.commands.map(argv=>argv.join(" ")).join("\n")}</pre><pre className="max-h-52 overflow-auto whitespace-pre-wrap break-all text-ui-sm">{preview.ownerPlan.join("\n")}</pre>{error?<p role="alert" className="text-ui-sm text-destructive">{error}</p>:null}<div className="flex justify-end gap-2"><Button type="button" size="sm" variant="outline" disabled={busy} data-testid="external-engine-preview-cancel" onClick={()=>setPreview(null)}>Cancel</Button><Button type="button" size="sm" disabled={busy} data-testid="external-engine-preview-confirm" onClick={()=>void perform(async()=>{await controller.run(api=>{if(!api.updateExternal)throw new Error("External updates are unavailable.");return api.updateExternal({engine:preview.engine,installId:preview.installId,token:preview.token});});setPreview(null);})}>{busy?"Updating…":"Confirm update"}</Button></div></>:null}
  </DialogContent></Dialog>
 </section>;
}
