import { ExternalEngineUpdates } from "./ExternalEngineUpdates.js";
import { useState } from "react";
import {
  managedEngineReleaseChannelSchema,
  type ManagedEngineReleaseChannel,
  type ManagedEngineRevision,
  type ManagedEngineStatus,
} from "@orvlet/shared/managed-engine-installs";
import { Button } from "@/components/ui/button.js";
import { SegmentedControl } from "@/components/ui/segmented-control.js";
import { plainManagedEngineError, type ManagedEnginesController } from "./useManagedEngines.js";

/** Explicit latest resolution shared by the existing install button and update surface. */
export async function resolveManagedEngineRelease(api:ManagedEnginesController["api"],engine:ManagedEngineStatus["engine"]) {
  if(!api.resolveLatest)throw new Error("Official release resolution is unavailable in this build.");
  const status=await api.resolveLatest({engine});
  const revision=status.updates?.rows.find(row=>row.id===engine)?.resolvedRevision;
  if(!revision)throw new Error("No installable official release was resolved for the selected channel.");
  return {status,revision};
}

/** Official release facts and choices are projected by the existing Main owner. */
export function ManagedEngineUpdates({ controller, onPreview }: {controller:ManagedEnginesController;onPreview:(engine:ManagedEngineStatus,revision:ManagedEngineRevision)=>void}) {
  const [error,setError]=useState<string|null>(null);
  const [busy,setBusy]=useState(false);
  const updates=controller.status?.updates;
  const run=async(command:Parameters<ManagedEnginesController["run"]>[0])=>{setError(null);setBusy(true);try{await controller.run(command);}catch(e){setError(plainManagedEngineError(e));}finally{setBusy(false);}};
  return <div className="space-y-2 rounded-md border border-border p-3" data-testid="managed-engine-updates">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="text-ui-base font-medium text-foreground">Installed and official releases</p>
      <Button type="button" variant="outline" size="sm" disabled={busy||!controller.api.checkForUpdates||updates?.checking} data-testid="managed-engine-check-updates" onClick={()=>void run(api=>{if(!api.checkForUpdates)throw new Error("Update checks are unavailable in this build.");return api.checkForUpdates();})}>{updates?.checking?"Checking official sources…":"Check for updates"}</Button>
    </div>
    <p className="text-ui-sm text-foreground-subtle">Choose a release channel, then check official sources. Stable is the default. Downloads require preview and confirmation. External installs are shown separately and stay under your control.</p>
    {updates?.nextCheckAt?<p className="text-ui-xs text-foreground-subtle">Next all-engine check: {new Date(updates.nextCheckAt).toLocaleString()}</p>:null}
    {error?<p role="alert" className="text-ui-sm text-destructive">{error}</p>:null}
    {updates?.rows.map(row=>{
      const engine=controller.status?.engines.find(e=>e.engine===row.id);
      const canUpdate=row.state==="checked"&&row.resolvedRevision&&row.resolvedRevision.commit!==engine?.current?.revision;
      return <div key={row.id} className="space-y-1 border-t border-border py-2" data-testid={`managed-update-${row.id}`}>
        <p className="text-ui-base font-medium text-foreground">{row.name}</p>
        {row.channel ? (
          <div className="flex flex-wrap items-center gap-2 text-ui-sm text-foreground-subtle">
            <span>Release channel</span>
            <SegmentedControl<ManagedEngineReleaseChannel>
              label={`${row.name} release channel`}
              testId={`managed-channel-${row.id}`}
              value={row.channel}
              options={[
                { value: "stable", label: "Stable (default)", disabled: busy || !!engine?.operation || !controller.api.setReleaseChannel },
                { value: "preview", label: "Beta / Preview / RC", disabled: busy || !!engine?.operation || !controller.api.setReleaseChannel },
                { value: "nightly", label: "Nightly / Development", disabled: busy || !!engine?.operation || !controller.api.setReleaseChannel },
              ]}
              onValueChange={(nextChannel) => {
                const channel = managedEngineReleaseChannelSchema.safeParse(nextChannel);
                if (channel.success) {
                  void run((api) => {
                    if (!api.setReleaseChannel) throw new Error("Channel selection is unavailable.");
                    return api.setReleaseChannel({ engine: row.id, channel: channel.data });
                  });
                }
              }}
            />
          </div>
        ) : null}
        {row.channel&&row.channel!=="stable"?<p className="text-ui-sm text-warning">Preview and development builds may be less reliable. Your current build stays installed until you confirm a change.</p>:null}
        <p className="break-all text-ui-sm text-foreground">{row.management==="bundled"?"App/source build":row.management==="managed"?"Managed installed":row.management==="not-managed"?"Not managed":"Not installed"}{row.installed?`: ${row.installed.tag} · ${row.installed.commit}`:""}</p>
        <p className="text-ui-sm text-foreground">Official {row.channel??"release"}: {row.latest?row.latest.tag:row.state==="bundled"?"Updated with Orvlet":"Unknown"} · {row.state}</p>
        {row.latest?<p className="break-all text-ui-xs text-foreground-subtle">{row.latest.commit?`${row.latest.commit} · `:""}{row.latest.url} · Released: {row.latest.publishedAt ? new Date(row.latest.publishedAt).toLocaleString() : "Not published by upstream"}</p>:null}
        {row.latest?.artifacts?.map(artifact=><p key={artifact.url} className="break-all text-ui-xs text-foreground-subtle">Official package SHA-256: {artifact.sha256}</p>)}
        {row.resolvedRevision?.artifact?<p className="break-all text-ui-xs text-foreground-subtle">Official artifact {row.resolvedRevision.artifact.sha512 ? "SHA-512" : "SHA-256"}: {row.resolvedRevision.artifact.sha512 ?? row.resolvedRevision.artifact.sha256}</p>:null}
        {row.publishedChannels?<p className="text-ui-xs text-foreground-subtle">Channels observed in the bounded official feed: {row.publishedChannels.join(", ")||"none"}. Other channels may have no matching published release.</p>:null}
        {row.checkedAt?<p className="text-ui-xs text-foreground-subtle">Checked: {new Date(row.checkedAt).toLocaleString()}</p>:null}
        <p className="text-ui-sm text-foreground-subtle">{row.comparison==="current"&&row.state==="checked"?"Up to date at this check. ":row.comparison==="newer"?"Update available. ":row.comparison==="ahead"?"Switching to this release is an intentional downgrade; confirm it in the preview. ":row.comparison==="unknown"?"Version ordering is unknown; compare the exact releases before confirming a switch. ":""}{row.message}</p>
        {row.externalPaths.map(path=><p key={path} className="break-all text-ui-xs text-foreground-subtle">External PATH install (see external inventory for owner/version; unclassified copies stay unknown): {path}</p>)}
        {row.id==="comfyui"&&engine?.current&&!engine.current.treeSha256?<p className="text-ui-sm text-foreground-subtle">Legacy ComfyUI ownership is unsealed. Its data stays in the previous folder; rollback and removal require ownership recovery. No existing files are adopted.</p>:null}
        {engine?<Button type="button" variant="outline" size="sm" disabled={busy||!!engine.operation||!controller.api.resolveLatest} data-testid={`managed-official-resolve-${row.id}`} onClick={()=>void run(api=>{if(!api.resolveLatest)throw new Error("Official release resolution is unavailable.");return api.resolveLatest({engine:engine.engine});})}>Check selected channel</Button>:null}
        {canUpdate&&engine?<Button type="button" variant="outline" size="sm" disabled={busy||!!engine.operation||engine.removalPending||engine.enrolledLaunchActive} data-testid={`managed-official-update-${row.id}`} onClick={()=>onPreview(engine,row.resolvedRevision!)}>{row.comparison==="ahead"?"Switch":engine.current?"Update":"Install"} to {row.resolvedRevision!.tag}…</Button>:null}
      </div>;
    })}
    <ExternalEngineUpdates controller={controller}/>
  </div>;
}
