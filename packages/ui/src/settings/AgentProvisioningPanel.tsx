/**
 * Settings → Subagents → Agent provisioning (specs/agent-profiles.md, "Agent provisioning
 * manifest"): export the user's agents as a manifest, review an incoming manifest entry by entry
 * (instructions, identity, provider, tools and permissions) before anything is written, import the
 * profiles as inactive, activate each one explicitly, or revoke what a manifest provisioned.
 * Everything runs in the Host's subagents service; the panel never reads credentials.
 */
import { useCallback, useEffect, useState } from "react";
import {
  ORVLET_AGENT_PROVIDER,
  type AgentProvisioningEntry,
  type AgentProvisioningResolution,
  type ProviderReferenceView,
} from "@orvlet/shared";
import type { ISubagentsService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { SettingsFormTextarea } from "@/settings/SettingsFormTextarea.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { readLocalFileText } from "@/lib/readLocalFileText.js";
import { usePresentationRedactor } from "@/lib/presentationMode.js";
import { logger } from "@/logger.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

type PlanResult = Awaited<ReturnType<ISubagentsService["planProvisioningImport"]>>;
type ProvisionedAgent = Awaited<ReturnType<ISubagentsService["listProvisionedAgents"]>>["agents"][number];

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/u, "");
}

const ACTION_LABEL: Record<PlanResult["plan"][number]["action"], string> = {
  create: "New",
  unchanged: "Already present",
  conflict: "Conflicts with an existing profile",
  duplicate: "Duplicate in the manifest",
  invalid: "Cannot be imported",
};

const REFERENCE_LABEL: Record<ProviderReferenceView["status"], string> = {
  ready: "configured on this Mac",
  "not-ready": "set up but not usable yet",
  disabled: "turned off",
  missing: "not set up",
  unverified: "not checked",
};

/** Everything an imported profile would do, shown before it is written or activated. */
function ProfileDetails({
  entry,
  references,
  organization,
  identity,
}: {
  entry: AgentProvisioningEntry;
  references: ProviderReferenceView[];
  organization?: string;
  identity?: string;
}) {
  const redact = usePresentationRedactor();
  const list = (values: readonly string[] | undefined, empty: string) => (values && values.length > 0 ? values.join(", ") : empty);
  const permissions = [
    entry.defaultPermissionMode === "ask" ? "Starts in Ask before changes" : "Keeps the composer's mode",
    entry.permissionMode === "plan" ? "plans before acting" : null,
    "cannot raise permissions or approve tools",
  ].filter(Boolean);
  return (
    <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-ui-sm" data-testid="agent-provisioning-details">
      <dt className="text-foreground-subtle">Identity</dt>
      <dd>
        {identity ? `Local profile ${identity}` : "Local profile (an identity is assigned on import)"}
        {organization ? ` · organization label "${redact(organization, { organizations: [organization] })}" from the manifest, not verified` : ""}
      </dd>
      <dt className="text-foreground-subtle">Description</dt>
      <dd>{entry.description}</dd>
      <dt className="text-foreground-subtle">Provider</dt>
      <dd>
        {entry.modelSelection ? `${entry.modelSelection.providerId}/${entry.modelSelection.modelId}` : "The task's model"}
        {references.length > 0
          ? ` · needs ${references.map((ref) => `${ref.provider} (${REFERENCE_LABEL[ref.status]})`).join(", ")}; credentials are never imported`
          : ""}
      </dd>
      <dt className="text-foreground-subtle">Tools</dt>
      <dd>
        {list(entry.tools, "All tools the task allows")}
        {entry.disallowedTools?.length ? ` · hidden: ${entry.disallowedTools.join(", ")}` : ""}
        {entry.skills?.length ? ` · skills: ${entry.skills.join(", ")}` : ""}
      </dd>
      <dt className="text-foreground-subtle">Permissions</dt>
      <dd>{permissions.join("; ")}</dd>
      <dt className="text-foreground-subtle">Instructions</dt>
      <dd>
        <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded bg-surface px-2 py-1 font-mono text-ui-sm">{entry.systemPrompt}</pre>
      </dd>
    </dl>
  );
}

export function AgentProvisioningPanel({
  service,
  onChanged,
}: {
  service: ISubagentsService;
  onChanged: () => void | Promise<void>;
}) {
  const platform = useOptionalPlatform();
  const fileService = useOptionalServices()?.fileService ?? null;
  const redact = usePresentationRedactor();
  const [text, setText] = useState("");
  const [plan, setPlan] = useState<PlanResult | null>(null);
  const [choices, setChoices] = useState<Record<string, AgentProvisioningResolution>>({});
  const [exported, setExported] = useState<string | null>(null);
  const [exportCount, setExportCount] = useState(0);
  const [provisioned, setProvisioned] = useState<ProvisionedAgent[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = useCallback(async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (failure) {
      logger.warn("Agent provisioning failed", { message: errorText(failure) });
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }, []);

  const reload = useCallback(async () => {
    setProvisioned((await service.listProvisionedAgents()).agents);
  }, [service]);
  useEffect(() => {
    void reload().catch((failure: unknown) => setError(errorText(failure)));
  }, [reload]);

  const doExport = () =>
    run(async () => {
      const result = await service.exportProvisioningManifest({ organizationName: "Local agents" });
      setExported(result.text);
      setExportCount(result.count);
    });

  const saveExport = () =>
    run(async () => {
      if (exported === null || !platform?.saveFile) return;
      const saved = await platform.saveFile({
        data: new TextEncoder().encode(exported).buffer as ArrayBuffer,
        suggestedName: "orvlet-agents.provisioning.json",
      });
      if (saved.success && saved.path) toast(`Saved ${exportCount} agent${exportCount === 1 ? "" : "s"} to ${saved.path}`);
    });

  const review = () =>
    run(async () => {
      setPlan(await service.planProvisioningImport({ text }));
      setChoices({});
    });

  // A manifest handed over as a file (specs/agent-profiles.md, "Agent provisioning manifest"):
  // read the file the user chose, then review it exactly like a pasted one.
  const openManifestFile = () =>
    run(async () => {
      if (!platform?.selectFile || !fileService) return;
      const path = await platform.selectFile();
      if (!path) return;
      setText(await readLocalFileText(fileService, path, 4 * 1024 * 1024));
      setPlan(null);
      toast(`Read ${path}. Review the manifest before importing.`);
    });

  const apply = () =>
    run(async () => {
      const result = await service.applyProvisioningImport({ text, resolutions: choices, provider: ORVLET_AGENT_PROVIDER });
      const written = result.results.filter((r) => r.outcome === "created" || r.outcome === "replaced" || r.outcome === "kept-both").length;
      const failed = result.results.filter((r) => r.outcome === "failed");
      toast(`Imported ${written} inactive agent${written === 1 ? "" : "s"} from ${redact(result.organization, { organizations: [result.organization] })}. Activate each one after checking it.`);
      if (failed.length > 0) setError(`Not imported: ${failed.map((r) => `${r.name} (${r.reason ?? "failed"})`).join(", ")}`);
      setPlan(null);
      setText("");
      await reload();
      await onChanged();
    });

  const activate = (name: string) =>
    run(async () => {
      setProvisioned((await service.activateProvisionedAgent({ name })).agents);
      toast(`${name} is active.`);
      await onChanged();
    });

  const revoke = () =>
    run(async () => {
      const result = await service.revokeProvisioning({ text });
      const removed = result.results.filter((r) => r.outcome === "removed").length;
      const kept = result.results.filter((r) => r.outcome === "kept-modified" || r.outcome === "kept-not-provisioned").length;
      toast(`Removed ${removed} agent${removed === 1 ? "" : "s"}${kept ? `; kept ${kept} that this manifest did not provision or that changed` : ""}. Removed agents stay in Recently deleted.`);
      setPlan(null);
      await reload();
      await onChanged();
    });

  return (
    <section className="space-y-3" data-testid="agent-provisioning-panel">
      <h3 className="text-ui-lg font-semibold text-foreground">Agent provisioning</h3>
      <p className="text-ui-base leading-6 text-foreground-subtle">
        Share your agents as a manifest, or review a manifest someone gave you before anything is written. A manifest lists
        profiles and provider references only: it never contains a secret, never raises permissions, and imported agents stay
        inactive until you activate them.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void doExport()}>
          Export agents
        </Button>
        {platform?.selectFile ? (
          <Button type="button" size="sm" variant="outline" disabled={busy} data-testid="agent-provisioning-open-file" onClick={() => void openManifestFile()}>
            Open manifest file…
          </Button>
        ) : null}
      </div>
      {exported !== null ? (
        <>
          <SettingsFormTextarea readOnly aria-label="Exported provisioning manifest" value={exported} className="max-h-48 font-mono text-ui-sm" />
          {platform?.saveFile ? (
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void saveExport()}>
                Save manifest as a file
              </Button>
            </div>
          ) : null}
        </>
      ) : null}
      <SettingsFormTextarea
        aria-label="Provisioning manifest to import"
        placeholder="Paste a provisioning manifest (JSON) to review"
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          setPlan(null);
        }}
        className="max-h-48 font-mono text-ui-sm"
      />
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" disabled={busy || text.trim().length === 0} onClick={() => void review()}>
          Review import
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={busy || text.trim().length === 0} onClick={() => void revoke()}>
          Revoke imported agents
        </Button>
      </div>
      {error ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {error}
        </p>
      ) : null}
      {plan ? (
        <div className="space-y-2" data-testid="agent-provisioning-plan">
          <p className="text-ui-sm text-foreground">Manifest labeled "{redact(plan.organization, { organizations: [plan.organization] })}" (not verified)</p>
          <ul className="space-y-1">
            {plan.plan.map((item, index) => (
              <li key={`${item.name}-${index}`} className="rounded-md border border-border px-2 py-1 text-ui-sm" data-testid="agent-provisioning-plan-entry">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    <span className="text-foreground">{item.name}</span>
                    <span className="text-foreground-subtle"> · {ACTION_LABEL[item.action]}</span>
                  </span>
                  {item.action === "conflict" ? (
                    <Select value={choices[item.name] ?? "skip"} onValueChange={(nextValue) => setChoices((current) => ({ ...current, [item.name]: nextValue as AgentProvisioningResolution }))}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label={`How to import ${item.name}`}>
<SelectValue />
</SelectTrigger>
<SelectContent>
                      <SelectItem value="skip">Keep mine (skip)</SelectItem>
                      <SelectItem value="replace">Replace (old version stays in History)</SelectItem>
                      <SelectItem value="keep-both">Keep both</SelectItem>
                    </SelectContent>
</Select>
                  ) : null}
                </div>
                {item.reason ? <p className="text-foreground-subtle">{item.reason}</p> : null}
                {item.needsSetup.length > 0 ? (
                  <p className="text-foreground-subtle">Needs provider setup: {item.needsSetup.join(", ")}. Credentials are not imported.</p>
                ) : null}
                {item.entry && item.action !== "invalid" ? (
                  <ProfileDetails entry={item.entry} references={item.references} organization={plan.organization} {...(item.entry.id ? { identity: item.entry.id } : {})} />
                ) : null}
              </li>
            ))}
          </ul>
          <Button type="button" size="sm" disabled={busy || !plan.plan.some((item) => item.action === "create" || item.action === "conflict")} onClick={() => void apply()}>
            Import as inactive
          </Button>
        </div>
      ) : null}
      {provisioned.length > 0 ? (
        <div className="space-y-2" data-testid="agent-provisioning-imported">
          <h5 className="text-ui-sm font-medium text-foreground">Imported agents</h5>
          <ul className="space-y-1">
            {provisioned.map((agent) => (
              <li key={agent.id} className="rounded-md border border-border px-2 py-1 text-ui-sm" data-testid="agent-provisioning-imported-entry">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    <span className="text-foreground">{agent.name}</span>
                    <span className="text-foreground-subtle"> · {agent.active ? "Active" : "Inactive: check it, then activate"}</span>
                  </span>
                  {!agent.active ? (
                    <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void activate(agent.name)} aria-label={`Activate ${agent.name}`}>
                      Activate
                    </Button>
                  ) : null}
                </div>
                {!agent.active ? (
                  <ProfileDetails entry={agent.profile} references={agent.references} {...(agent.organization ? { organization: agent.organization } : {})} identity={agent.id} />
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
