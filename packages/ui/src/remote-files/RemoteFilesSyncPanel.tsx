/* oxlint-disable eslint(max-lines) -- Sync preview, saved jobs and publishing share the folder and option fields. */
// Remote Files: folder sync (preview, then apply), background jobs and project publishing
// (specs/remote-files.md).
import { useCallback, useEffect, useState } from "react";
import type { IRemoteFilesService } from "@orvlet/services";
import {
  DEFAULT_PUBLISH_IGNORE,
  DEFAULT_SYNC_IGNORE,
  type PublishQueueItem,
  type RemoteFilesEndpoint,
  type RemoteFilesSessionView,
  type SyncConflictRule,
  type SyncDirectionMode,
  type SyncJob,
  type SyncOptions,
  type SyncPlanView,
  type SyncRunResult,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { cn } from "@/components/lib/utils.js";
import { formatBytes, formatTime } from "./remoteFilesUi.js";

function describeRun(result: SyncRunResult): string {
  const parts = [`${result.copied} copied`, `${result.deleted} deleted`];
  if (result.skippedChanged) parts.push(`${result.skippedChanged} skipped because they changed after the preview`);
  if (result.conflicts) parts.push(`${result.conflicts} conflicts left unchanged`);
  if (result.errors.length) parts.push(`${result.errors.length} errors`);
  const trash = [result.trash.local, result.trash.remote].filter(Boolean).join(" and ");
  return `${parts.join(", ")}.${trash ? ` Replaced and deleted files were moved to ${trash}.` : ""}`;
}

function SyncOptionsFields({ options, onChange }: { options: SyncOptions; onChange: (next: SyncOptions) => void }) {
  return (
    <div className="flex flex-wrap items-center gap-3 text-ui-sm">
      <Select value={options.direction} onValueChange={(value) => onChange({ ...options, direction: value as SyncDirectionMode })}>
        <SelectTrigger size="sm" aria-label="Direction">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="upload">This Mac → server</SelectItem>
          <SelectItem value="download">Server → this Mac</SelectItem>
          <SelectItem value="two-way">Two-way</SelectItem>
        </SelectContent>
      </Select>
      {options.direction === "two-way" ? (
        <Select value={options.conflictRule} onValueChange={(value) => onChange({ ...options, conflictRule: value as SyncConflictRule })}>
          <SelectTrigger size="sm" aria-label="When both sides changed">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="skip">Conflicts: leave both unchanged</SelectItem>
            <SelectItem value="newer">Conflicts: newer file wins</SelectItem>
            <SelectItem value="local">Conflicts: this Mac wins</SelectItem>
            <SelectItem value="remote">Conflicts: server wins</SelectItem>
          </SelectContent>
        </Select>
      ) : null}
      <label className="flex items-center gap-1">
        <input type="checkbox" checked={options.deleteOrphans} onChange={(event) => onChange({ ...options, deleteOrphans: event.target.checked })} />
        Delete files missing on the other side (to the sync trash)
      </label>
      <label className="flex min-w-60 flex-1 items-center gap-1">
        Ignore
        <Input
          className="h-7 flex-1 text-ui-sm"
          aria-label="Ignore rules"
          value={options.ignore.join(", ")}
          onChange={(event) => onChange({ ...options, ignore: event.target.value.split(",").map((rule) => rule.trim()).filter(Boolean) })}
        />
      </label>
    </div>
  );
}

function PlanTable({ plan }: { plan: SyncPlanView }) {
  const [showSkipped, setShowSkipped] = useState(false);
  const items = plan.items.filter((item) => showSkipped || item.action !== "skip");
  return (
    <div className="space-y-1" data-testid="remote-files-sync-plan">
      <div className="flex items-center justify-between text-ui-sm">
        <span>
          {plan.summary.create} to create, {plan.summary.update} to update, {plan.summary.delete} to delete, {plan.summary.conflict} conflicts ·{" "}
          {formatBytes(plan.summary.bytes)} to transfer
        </span>
        <label className="flex items-center gap-1">
          <input type="checkbox" checked={showSkipped} onChange={(event) => setShowSkipped(event.target.checked)} /> Show unchanged ({plan.summary.skip})
        </label>
      </div>
      <ul className="max-h-64 overflow-y-auto rounded border border-border text-ui-sm">
        {items.length === 0 ? <li className="px-2 py-1 text-foreground-subtle">Nothing to do.</li> : null}
        {items.map((item) => (
          <li key={item.path} className="flex gap-2 px-2 py-0.5" data-testid="remote-files-sync-item" data-action={item.action}>
            <span
              className={cn(
                "w-20 shrink-0 font-medium",
                item.action === "delete" && "text-destructive",
                item.action === "conflict" && "text-warning-foreground",
              )}
            >
              {item.action}
              {item.target ? (item.target === "remote" ? " ↑" : " ↓") : ""}
            </span>
            <span className="min-w-0 flex-1 truncate">{item.path}</span>
            <span className="shrink-0 text-foreground-subtle">{item.reason}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function RemoteFilesSyncPanel({
  service,
  session,
  endpoints,
  localStartPath,
  workspaceKey,
}: {
  service: IRemoteFilesService;
  session: RemoteFilesSessionView | null;
  endpoints: RemoteFilesEndpoint[];
  localStartPath: string;
  workspaceKey: string;
}) {
  const [localRoot, setLocalRoot] = useState(localStartPath);
  const [remoteRoot, setRemoteRoot] = useState(session?.homePath ?? "");
  const [options, setOptions] = useState<SyncOptions>({ direction: "upload", deleteOrphans: false, ignore: DEFAULT_SYNC_IGNORE, conflictRule: "skip" });
  const [plan, setPlan] = useState<SyncPlanView | null>(null);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [jobs, setJobs] = useState<SyncJob[]>([]);
  const [jobDraft, setJobDraft] = useState({ name: "", automatic: false, intervalMinutes: 60, startHour: "", endHour: "", bandwidthKBps: "" });

  useEffect(() => {
    setRemoteRoot(session?.homePath ?? "");
    setPlan(null);
  }, [session?.sessionId, session?.homePath]);
  useEffect(() => {
    void service.listSyncJobs().then(setJobs);
    const subscription = service.onDidChangeSyncJobs(setJobs);
    return () => subscription.dispose();
  }, [service]);

  const guard = async (action: () => Promise<void>) => {
    setBusy(true);
    setStatus("");
    try {
      await action();
    } catch (error) {
      setStatus(getErrorMessage(error));
    } finally {
      setBusy(false);
    }
  };
  const targetLabel = session ? session.name : "another folder on this Mac";

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto">
      <section className="space-y-2">
        <h3 className="text-ui-base font-medium">Compare and sync folders</h3>
        <p className="text-ui-sm text-foreground-subtle">
          Preview first; nothing changes until you apply. Replaced and deleted files are moved to a <code>.orvlet-sync-trash</code> folder on the same side.
          {session ? "" : " Without a connection, the second folder is on this Mac too."}
        </p>
        <div className="grid gap-2 sm:grid-cols-2">
          <Input aria-label="Folder on this Mac" placeholder="Folder on this Mac" value={localRoot} onChange={(event) => setLocalRoot(event.target.value)} />
          <Input aria-label={`Folder on ${targetLabel}`} placeholder={`Folder on ${targetLabel}`} value={remoteRoot} onChange={(event) => setRemoteRoot(event.target.value)} />
        </div>
        <SyncOptionsFields options={options} onChange={setOptions} />
        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            disabled={busy || !localRoot.trim() || !remoteRoot.trim()}
            data-testid="remote-files-sync-preview"
            onClick={() => void guard(async () => setPlan(await service.previewSync({ sessionId: session?.sessionId ?? null, localRoot: localRoot.trim(), remoteRoot: remoteRoot.trim(), options })))}
          >
            Preview
          </Button>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={busy || !plan || plan.summary.create + plan.summary.update + plan.summary.delete === 0}
            data-testid="remote-files-sync-apply"
            onClick={() =>
              void guard(async () => {
                const result = await service.applySync({ planId: plan!.planId });
                setPlan(null);
                setStatus(describeRun(result));
              })
            }
          >
            Apply
          </Button>
        </div>
        {status ? <p className="text-ui-sm" role="status" data-testid="remote-files-sync-status">{status}</p> : null}
        {plan ? <PlanTable plan={plan} /> : null}
      </section>

      <section className="space-y-2">
        <h3 className="text-ui-base font-medium">Saved sync jobs</h3>
        <p className="text-ui-sm text-foreground-subtle">
          Saves the folders and options above as a job. Automatic jobs run without a preview on their schedule while Orvlet is open. A job whose server needs a
          password runs automatically only while that server is connected here.
        </p>
        <div className="flex flex-wrap items-center gap-2 text-ui-sm">
          <Input className="h-7 w-48" aria-label="Job name" placeholder="Job name" value={jobDraft.name} onChange={(event) => setJobDraft({ ...jobDraft, name: event.target.value })} />
          <label className="flex items-center gap-1">
            <input type="checkbox" checked={jobDraft.automatic} onChange={(event) => setJobDraft({ ...jobDraft, automatic: event.target.checked })} /> Run automatically every
          </label>
          <Input className="h-7 w-20" type="number" aria-label="Interval in minutes" value={jobDraft.intervalMinutes} onChange={(event) => setJobDraft({ ...jobDraft, intervalMinutes: Number(event.target.value) || 60 })} />
          minutes, between
          <Input className="h-7 w-14" aria-label="Start hour" placeholder="0" value={jobDraft.startHour} onChange={(event) => setJobDraft({ ...jobDraft, startHour: event.target.value })} />
          and
          <Input className="h-7 w-14" aria-label="End hour" placeholder="24" value={jobDraft.endHour} onChange={(event) => setJobDraft({ ...jobDraft, endHour: event.target.value })} />
          h, limit
          <Input className="h-7 w-24" aria-label="Bandwidth limit in KB/s" placeholder="no limit" value={jobDraft.bandwidthKBps} onChange={(event) => setJobDraft({ ...jobDraft, bandwidthKBps: event.target.value })} />
          KB/s
          <Button
            type="button"
            size="sm"
            disabled={busy || !jobDraft.name.trim() || !localRoot.trim() || !remoteRoot.trim()}
            onClick={() =>
              void guard(async () => {
                const start = jobDraft.startHour.trim() ? Number(jobDraft.startHour) : undefined;
                const end = jobDraft.endHour.trim() ? Number(jobDraft.endHour) : undefined;
                const bandwidth = jobDraft.bandwidthKBps.trim() ? Number(jobDraft.bandwidthKBps) : undefined;
                await service.saveSyncJob({
                  name: jobDraft.name.trim(),
                  endpointId: session ? session.endpointId : null,
                  localRoot: localRoot.trim(),
                  remoteRoot: remoteRoot.trim(),
                  options,
                  automatic: jobDraft.automatic,
                  intervalMinutes: Math.min(1440, Math.max(5, jobDraft.intervalMinutes)),
                  ...(start !== undefined || end !== undefined ? { activeHours: { start: start ?? 0, end: end ?? 24 } } : {}),
                  ...(bandwidth ? { bandwidthKBps: bandwidth } : {}),
                });
                setJobDraft({ ...jobDraft, name: "" });
              })
            }
          >
            Save job
          </Button>
        </div>
        <ul className="space-y-1" data-testid="remote-files-jobs">
          {jobs.map((job) => (
            <li key={job.id} className="flex items-center gap-2 rounded border border-border px-2 py-1 text-ui-sm">
              <div className="min-w-0 flex-1">
                <div className="font-medium">
                  {job.name} <span className="text-foreground-subtle">· {job.options.direction} · {job.endpointId ? endpoints.find((endpoint) => endpoint.id === job.endpointId)?.name ?? "missing connection" : "this Mac"}</span>
                </div>
                <div className="truncate text-foreground-subtle">
                  {job.localRoot} ⇄ {job.remoteRoot}
                  {job.automatic ? ` · every ${job.intervalMinutes} min` : " · manual"}
                  {job.bandwidthKBps ? ` · ${job.bandwidthKBps} KB/s` : ""}
                </div>
                {job.lastRun ? (
                  <div className="truncate text-foreground-subtle">
                    Last run {formatTime(job.lastRun.startedAt)}: {job.lastRun.note ?? describeRun(job.lastRun)}
                  </div>
                ) : null}
              </div>
              <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void guard(async () => setStatus(describeRun(await service.runSyncJob({ jobId: job.id }))))}>
                Run now
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => void guard(() => service.removeSyncJob({ jobId: job.id }))}>
                Remove
              </Button>
            </li>
          ))}
        </ul>
      </section>

      <PublishingSection service={service} session={session} localStartPath={localStartPath} workspaceKey={workspaceKey} />
    </div>
  );
}

function PublishingSection({
  service,
  session,
  localStartPath,
  workspaceKey,
}: {
  service: IRemoteFilesService;
  session: RemoteFilesSessionView | null;
  localStartPath: string;
  workspaceKey: string;
}) {
  const [mappingRemote, setMappingRemote] = useState("");
  const [mappingLocal, setMappingLocal] = useState(localStartPath);
  const [mappedEndpoint, setMappedEndpoint] = useState<string | null>(null);
  const [queue, setQueue] = useState<PublishQueueItem[] | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [status, setStatus] = useState("");

  const refresh = useCallback(async () => {
    const mapping = await service.getPublishingMapping({ workspaceKey });
    setMappedEndpoint(mapping?.endpointId ?? null);
    if (mapping) {
      setMappingRemote(mapping.remoteRoot);
      setMappingLocal(mapping.localRoot);
    }
    if (mapping && session && session.endpointId === mapping.endpointId) {
      const next = await service.listPublishQueue({ workspaceKey, sessionId: session.sessionId });
      setQueue(next);
      // Conflicts are never selected by default.
      setSelected(next.filter((item) => item.status !== "conflict").map((item) => item.path));
    } else {
      setQueue(null);
    }
  }, [service, workspaceKey, session]);
  useEffect(() => {
    void refresh().catch((error: unknown) => setStatus(getErrorMessage(error)));
  }, [refresh]);

  return (
    <section className="space-y-2" data-testid="remote-files-publishing">
      <h3 className="text-ui-base font-medium">Publish this project</h3>
      <p className="text-ui-sm text-foreground-subtle">
        Map a project folder to a folder on a server, then upload only the files that changed since the last publish. Files changed on the server since then are
        shown as conflicts and are not selected.
      </p>
      <div className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
        <Input aria-label="Project folder" value={mappingLocal} onChange={(event) => setMappingLocal(event.target.value)} />
        <Input aria-label="Server folder" placeholder="Server folder" value={mappingRemote} onChange={(event) => setMappingRemote(event.target.value)} />
        <Button
          type="button"
          size="sm"
          disabled={!session || !mappingRemote.trim() || !mappingLocal.trim()}
          onClick={() =>
            void service
              .setPublishingMapping({ workspaceKey, mapping: { workspaceKey, endpointId: session!.endpointId, localRoot: mappingLocal.trim(), remoteRoot: mappingRemote.trim(), ignore: DEFAULT_PUBLISH_IGNORE } })
              .then(refresh)
              .then(() => setStatus("Publishing mapping saved."))
              .catch((error: unknown) => setStatus(getErrorMessage(error)))
          }
        >
          {mappedEndpoint ? "Update mapping" : "Map to this server"}
        </Button>
      </div>
      {mappedEndpoint && (!session || session.endpointId !== mappedEndpoint) ? (
        <p className="text-ui-sm text-foreground-subtle">Connect to the mapped server to see changed files.</p>
      ) : null}
      {queue ? (
        <>
          <ul className="max-h-56 overflow-y-auto rounded border border-border text-ui-sm" data-testid="remote-files-publish-queue">
            {queue.length === 0 ? <li className="px-2 py-1 text-foreground-subtle">Everything is published.</li> : null}
            {queue.map((item) => (
              <li key={item.path} className="flex items-center gap-2 px-2 py-0.5">
                <input
                  type="checkbox"
                  aria-label={item.path}
                  checked={selected.includes(item.path)}
                  onChange={(event) => setSelected(event.target.checked ? [...selected, item.path] : selected.filter((path) => path !== item.path))}
                />
                <span className={cn("w-20 shrink-0", item.status === "conflict" && "text-destructive")}>{item.status}</span>
                <span className="min-w-0 flex-1 truncate">{item.path}</span>
                <span className="shrink-0 text-foreground-subtle">{formatBytes(item.local.size)}</span>
              </li>
            ))}
          </ul>
          <div className="flex gap-2">
            <Button
              type="button"
              size="sm"
              disabled={selected.length === 0 || !session}
              onClick={() =>
                void service
                  .publish({ workspaceKey, sessionId: session!.sessionId, paths: selected })
                  .then((result) => setStatus(`Published ${result.copied} files${result.errors.length ? `, ${result.errors.length} failed: ${result.errors[0]!.error}` : ""}.`))
                  .then(refresh)
                  .catch((error: unknown) => setStatus(getErrorMessage(error)))
              }
            >
              Publish {selected.length} files
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => void refresh()}>
              Refresh
            </Button>
          </div>
        </>
      ) : null}
      {status ? <p className="text-ui-sm" role="status">{status}</p> : null}
    </section>
  );
}
