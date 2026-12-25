// Settings > Environments > Runner environments (specs/cloud-runner-environments-row944-v153.md).
// The window's Local Host owns every profile; this section keeps only the returned projection and
// connects to a runner only when the user asks for a check or a provision.
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Pencil, Plus, RefreshCw, Server, Trash2 } from "lucide-react";
import type {
  RunnerEnvironmentOperationResult,
  RunnerEnvironmentProfile,
  RunnerEnvironmentSummary,
} from "@orvlet/shared";
import type { IEnvironmentService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { RunnerEnvironmentSettingsDialogs } from "@/environments/RunnerEnvironmentSettingsDialogs.row944.js";

export type RunnerEnvironmentSettingsProfile = RunnerEnvironmentProfile;
export type RunnerEnvironmentSettingsSummary = RunnerEnvironmentSummary;
export type RunnerEnvironmentSettingsOperation = RunnerEnvironmentOperationResult;
/** The runner methods of the Local Host's `IEnvironmentService` this section calls. */
export type RunnerEnvironmentSettingsService = Pick<
  IEnvironmentService,
  | "listRunnerEnvironments"
  | "saveRunnerEnvironment"
  | "removeRunnerEnvironment"
  | "checkRunnerEnvironment"
  | "provisionRunnerEnvironment"
>;

export interface RunnerEnvironmentDraft {
  name: string;
  host: string;
  directory: string;
  port: string;
  identityFile: string;
  sshConfigFile: string;
  repository: string;
  ref: string;
  setup: string;
  env: string;
  orvletCommand: string;
  /** Remote code mode (specs/remote-code-mode.md): RunCode programs may run on this runner. */
  codeMode: boolean;
  /** The runner's Node for code mode; empty means `node`. */
  nodeCommand: string;
  description: string;
}

const EMPTY_DRAFT: RunnerEnvironmentDraft = {
  name: "",
  host: "",
  directory: "",
  port: "",
  identityFile: "",
  sshConfigFile: "",
  repository: "",
  ref: "",
  setup: "",
  env: "",
  orvletCommand: "",
  codeMode: false,
  nodeCommand: "",
  description: "",
};

/** "Repository: <url> (<ref>) · Setup script: 3 lines", or the "No …" forms. */
export function describeRunnerSetup(environment: RunnerEnvironmentSettingsProfile): string {
  const repository = environment.repository
    ? `Repository: ${environment.repository}${environment.ref ? ` (${environment.ref})` : ""}`
    : "No repository";
  if (!environment.setup?.trim()) return `${repository} · No setup script`;
  const lines = environment.setup.split(/\r?\n/u).filter((line) => line.trim()).length;
  return `${repository} · Setup script: ${lines} ${lines === 1 ? "line" : "lines"}`;
}

/** "Code mode: on (Node: <command>)" for a runner opted in to remote code mode. */
export function describeRunnerCodeMode(environment: RunnerEnvironmentSettingsProfile): string {
  return `Code mode: on (Node: ${environment.nodeCommand ?? "node"})`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function draftFrom(summary: RunnerEnvironmentSettingsSummary): RunnerEnvironmentDraft {
  const environment = summary.environment;
  return {
    name: environment.name,
    host: environment.host,
    directory: environment.directory,
    port: environment.port === undefined ? "" : String(environment.port),
    identityFile: environment.identityFile ?? "",
    sshConfigFile: environment.sshConfigFile ?? "",
    repository: environment.repository ?? "",
    ref: environment.ref ?? "",
    setup: environment.setup ?? "",
    env: Object.entries(environment.env ?? {}).map(([name, value]) => `${name}=${value}`).join("\n"),
    orvletCommand: environment.orvletCommand ?? "",
    codeMode: environment.codeMode === true,
    nodeCommand: environment.nodeCommand ?? "",
    description: environment.description ?? "",
  };
}

function parseVariables(text: string): Record<string, string> | undefined {
  const lines = text.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return undefined;
  const entries: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const line of lines) {
    const equals = line.indexOf("=");
    if (equals <= 0) throw new Error(`Use NAME=value for each environment variable: ${line}`);
    const name = line.slice(0, equals).trim();
    if (Object.hasOwn(entries, name)) throw new Error(`The variable ${name} appears more than once.`);
    entries[name] = line.slice(equals + 1);
  }
  return entries;
}

function profileFrom(draft: RunnerEnvironmentDraft): RunnerEnvironmentSettingsProfile {
  const port = draft.port.trim() ? Number(draft.port) : undefined;
  const env = parseVariables(draft.env);
  return {
    name: draft.name.trim(),
    host: draft.host.trim(),
    directory: draft.directory.trim(),
    ...(port === undefined ? {} : { port }),
    ...(draft.identityFile.trim() ? { identityFile: draft.identityFile.trim() } : {}),
    ...(draft.sshConfigFile.trim() ? { sshConfigFile: draft.sshConfigFile.trim() } : {}),
    ...(draft.repository.trim() ? { repository: draft.repository.trim() } : {}),
    ...(draft.ref.trim() ? { ref: draft.ref.trim() } : {}),
    ...(draft.setup ? { setup: draft.setup } : {}),
    ...(env ? { env } : {}),
    ...(draft.orvletCommand.trim() ? { orvletCommand: draft.orvletCommand.trim() } : {}),
    // Off is the absent key, so switching code mode off removes it from the file.
    ...(draft.codeMode ? { codeMode: true } : {}),
    ...(draft.nodeCommand.trim() ? { nodeCommand: draft.nodeCommand.trim() } : {}),
    ...(draft.description.trim() ? { description: draft.description.trim() } : {}),
  };
}

export function RunnerEnvironmentsSettingsSection({
  service,
}: {
  service: RunnerEnvironmentSettingsService | null;
}) {
  const [profiles, setProfiles] = useState<RunnerEnvironmentSettingsSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [draft, setDraft] = useState<RunnerEnvironmentDraft>(EMPTY_DRAFT);
  const [editing, setEditing] = useState<RunnerEnvironmentSettingsSummary | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [busyName, setBusyName] = useState<string | null>(null);
  const [pendingProvision, setPendingProvision] = useState<RunnerEnvironmentSettingsSummary | null>(null);
  const [pendingRemoval, setPendingRemoval] = useState<RunnerEnvironmentSettingsSummary | null>(null);
  const [operation, setOperation] = useState<RunnerEnvironmentSettingsOperation | null>(null);
  const [operationError, setOperationError] = useState<string | null>(null);
  const generation = useRef(0);

  const refresh = useCallback(async () => {
    if (!service) return;
    const request = ++generation.current;
    setLoading(true);
    try {
      const next = await service.listRunnerEnvironments();
      if (generation.current !== request) return;
      setProfiles(next);
      setLoadError(null);
    } catch (error) {
      if (generation.current !== request) return;
      setLoadError(errorMessage(error));
    } finally {
      if (generation.current === request) setLoading(false);
    }
  }, [service]);

  useEffect(() => {
    setProfiles([]);
    setLoadError(null);
    if (!service) return;
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      generation.current += 1;
      window.removeEventListener("focus", onFocus);
    };
  }, [refresh, service]);

  const changeDraft = <K extends keyof RunnerEnvironmentDraft>(field: K, value: RunnerEnvironmentDraft[K]) => {
    setDraft((current) => ({ ...current, [field]: value }));
    setFormError(null);
  };

  const openAdd = () => {
    setEditing(null);
    setDraft(EMPTY_DRAFT);
    setFormError(null);
    setFormOpen(true);
  };

  const openEdit = (profile: RunnerEnvironmentSettingsSummary) => {
    setEditing(profile);
    setDraft(draftFrom(profile));
    setFormError(null);
    setFormOpen(true);
  };

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!service) return;
    setSaving(true);
    setFormError(null);
    try {
      // An edit always saves the profile it opened: the Host matches the save by name and checks
      // the identity the user saw, so a changed name would act on another profile.
      const environment = editing
        ? { ...profileFrom(draft), name: editing.environment.name }
        : profileFrom(draft);
      await service.saveRunnerEnvironment({
        environment,
        ...(editing ? { replace: true, expectedIdentity: editing.identity } : {}),
      });
      setFormOpen(false);
      await refresh();
    } catch (error) {
      setFormError(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const runOperation = async (
    profile: RunnerEnvironmentSettingsSummary,
    kind: "check" | "provision",
  ) => {
    if (!service || busyName) return;
    setBusyName(profile.environment.name);
    setOperation(null);
    setOperationError(null);
    try {
      const result = kind === "check"
        ? await service.checkRunnerEnvironment({ name: profile.environment.name, expectedIdentity: profile.identity })
        : await service.provisionRunnerEnvironment({ name: profile.environment.name, expectedIdentity: profile.identity });
      setOperation(result);
      await refresh();
    } catch (error) {
      setOperationError(errorMessage(error));
    } finally {
      setBusyName(null);
      setPendingProvision(null);
    }
  };

  const remove = async () => {
    if (!service || !pendingRemoval || busyName) return;
    const profile = pendingRemoval;
    setBusyName(profile.environment.name);
    setOperation(null);
    setOperationError(null);
    try {
      await service.removeRunnerEnvironment({ name: profile.environment.name, expectedIdentity: profile.identity });
      setPendingRemoval(null);
      await refresh();
    } catch (error) {
      setOperationError(errorMessage(error));
    } finally {
      setBusyName(null);
    }
  };

  return (
    <SettingsSubsection
      title="Runner environments"
      description="Connect to a machine you own over SSH. Orvlet does not rent or provision cloud machines."
    >
      <SettingsRow
        label="Self-hosted runners"
        description="Profiles are saved locally and become available to new agent sessions through the RemoteExec tool. SSH credentials stay with your SSH setup."
        control={
          <div className="flex items-center gap-1">
            <Button size="icon-sm" variant="ghost" aria-label="Reload runner environments" title="Reload" disabled={!service || loading} onClick={() => void refresh()}>
              <RefreshCw className="size-4" />
            </Button>
            <Button size="sm" disabled={!service} onClick={openAdd} data-testid="runner-environment-add">
              <Plus className="size-3.5" />
              Add environment
            </Button>
          </div>
        }
      />
      {!service ? (
        <div className="px-4 py-3 text-ui-base text-foreground-subtle" data-testid="runner-environment-unavailable">
          Runner environments are unavailable from this Host.
        </div>
      ) : loading && profiles.length === 0 ? (
        <div className="px-4 py-3 text-ui-base text-foreground-subtle" role="status">Loading runner environments…</div>
      ) : profiles.length === 0 ? (
        <div className="px-4 py-3 text-ui-base text-foreground-subtle" data-testid="runner-environment-empty">
          No runner environments are configured. Add an SSH host you already control to make its folder available for explicit provisioning and remote commands.
        </div>
      ) : (
        <div className="divide-y divide-border" data-testid="runner-environment-list">
          {profiles.map((profile) => {
            const name = profile.environment.name;
            const provision = profile.provision;
            const isBusy = busyName === name;
            return (
              <article key={`${name}:${profile.identity}`} className="min-w-0 px-4 py-3" data-testid={`runner-environment-${name}`}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h4 className="flex items-center gap-2 text-ui-base font-medium text-foreground">
                      <Server className="size-4 shrink-0 text-foreground-subtle" />
                      {name}
                    </h4>
                    <p className="mt-1 break-all font-mono text-ui-sm text-foreground-subtle">{profile.identity}</p>
                    <p className="mt-1 break-all text-ui-sm text-foreground-subtle" data-testid={`runner-environment-${name}-setup`}>
                      {describeRunnerSetup(profile.environment)}
                    </p>
                    {profile.environment.description ? <p className="mt-1 text-ui-sm text-foreground-subtle">{profile.environment.description}</p> : null}
                    {profile.environment.codeMode === true ? (
                      <p className="mt-1 break-all text-ui-sm text-foreground-subtle" data-testid={`runner-environment-${name}-code-mode`}>
                        {describeRunnerCodeMode(profile.environment)}
                      </p>
                    ) : null}
                    <p className="mt-1 text-ui-sm text-foreground-subtle">
                      {provision
                      ? `Last provisioned ${provision.provisionedAt} (exit code ${provision.exitCode ?? "unknown"})`
                        : "Not provisioned for this runner identity"}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    <Button size="sm" variant="outline" disabled={Boolean(busyName)} onClick={() => void runOperation(profile, "check")}>
                      Check connection
                    </Button>
                    <Button size="sm" disabled={Boolean(busyName)} onClick={() => { setOperation(null); setOperationError(null); setPendingProvision(profile); }}>
                      Provision
                    </Button>
                    <Button size="icon-sm" variant="ghost" aria-label={`Edit ${name}`} title={`Edit ${name}`} disabled={isBusy} onClick={() => openEdit(profile)}>
                      <Pencil className="size-4" />
                    </Button>
                    <Button size="icon-sm" variant="ghost" aria-label={`Remove ${name}`} title={`Remove ${name}`} disabled={isBusy} onClick={() => { setOperationError(null); setPendingRemoval(profile); }}>
                      <Trash2 className="size-4" />
                    </Button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
      {loadError ? <p className="px-4 py-3 text-ui-sm text-destructive" role="alert">Could not load runner environments: {loadError}</p> : null}
      {operationError ? <p className="px-4 py-3 text-ui-sm text-destructive" role="alert">{operationError}</p> : null}
      {operation ? (
        <div className="mx-4 mb-4 rounded-lg border border-border bg-card p-3" data-testid="runner-environment-operation">
          <div className="text-ui-sm font-medium text-foreground">
            {operation.name}: {operation.exitCode === 0 ? "completed" : `failed (exit code ${operation.exitCode ?? "unknown"})`}
            {operation.timedOut ? " · timed out" : ""}
            {operation.cancelled ? " · cancelled" : ""}
          </div>
          {operation.stdout ? <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-ui-xs text-foreground-subtle">{operation.stdout}</pre> : null}
          {operation.stderr ? <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-ui-xs text-destructive">{operation.stderr}</pre> : null}
        </div>
      ) : null}

      <RunnerEnvironmentSettingsDialogs
        formOpen={formOpen}
        setFormOpen={setFormOpen}
        editing={editing}
        draft={draft}
        changeDraft={changeDraft}
        save={(event) => void save(event)}
        saving={saving}
        formError={formError}
        pendingProvision={pendingProvision}
        setPendingProvision={setPendingProvision}
        pendingRemoval={pendingRemoval}
        setPendingRemoval={setPendingRemoval}
        busyName={busyName}
        runProvision={() => pendingProvision && void runOperation(pendingProvision, "provision")}
        remove={() => void remove()}
      />
    </SettingsSubsection>
  );
}

/** The section on the window's Local Host (base services), also while a remote workspace is active. */
export function RunnerEnvironmentsSettings() {
  const services = useOptionalBaseWorkspaceServices();
  return <RunnerEnvironmentsSettingsSection service={services?.environmentService ?? null} />;
}
