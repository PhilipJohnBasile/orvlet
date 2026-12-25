// Workspace providers (row 3080, specs/worktrees.md "Workspace providers"): declare a command pair that creates and
// removes an isolated folder, choose it for this project, create workspaces and remove them with the worktree rules.
import { useCallback, useEffect, useState } from "react";
import {
  validateWorkspaceProvider,
  type GitWorkflowSettings,
  type WorkspaceProviderDefinition,
  type WorkspaceProviderEntry,
} from "@orvlet/shared";
import { LoaderIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { requestOpenWorktreeTask } from "@/git-action-menu/worktreeTaskEvents.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { logger } from "@/logger.js";

const lines = (text: string): string[] => text.split("\n").map((line) => line.trim()).filter(Boolean);

export function GitPaneWorkspaceProviders({ workspacePath, workspaceIdentity }: { workspacePath: string; workspaceIdentity?: string }) {
  const { gitService } = useServices();
  const { settings, update } = useSettings();
  const confirm = useConfirmDialog();
  const stored: GitWorkflowSettings = settings?.gitWorkflow ?? {};
  const providers = stored.workspaceProviders ?? [];
  const projectKey = workspaceIdentity?.trim() || workspacePath;
  const chosenId = stored.projectWorkspaceProviders?.[projectKey];
  const chosen = providers.find((provider) => provider.id === chosenId);
  const [entries, setEntries] = useState<WorkspaceProviderEntry[]>([]);
  const [busy, setBusy] = useState(false);
  const [declaring, setDeclaring] = useState(false);
  const [form, setForm] = useState({ id: "", name: "", createProgram: "", createArgs: "", removeProgram: "", removeArgs: "" });
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setEntries(await gitService.listProviderWorkspaces({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) }));
    } catch (failure) {
      logger.warn("[workspace-provider] list failed", { error: getErrorMessage(failure) });
    }
  }, [gitService, workspaceIdentity, workspacePath]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const save = async (patch: Partial<GitWorkflowSettings>, message: string) => {
    try {
      await update({ gitWorkflow: { ...stored, ...patch } });
      toast(message);
    } catch (failure) {
      toast(getErrorMessage(failure), { variant: "warning" });
    }
  };

  const declare = async () => {
    const provider: WorkspaceProviderDefinition = {
      id: form.id.trim(),
      name: form.name.trim(),
      create: { program: form.createProgram.trim(), args: lines(form.createArgs) },
      remove: { program: form.removeProgram.trim(), args: lines(form.removeArgs) },
    };
    const issue = validateWorkspaceProvider(provider) ?? (providers.some((entry) => entry.id === provider.id) ? "That id is already declared." : null);
    setError(issue);
    if (issue) return;
    await save(
      { workspaceProviders: [...providers, provider], projectWorkspaceProviders: { ...stored.projectWorkspaceProviders, [projectKey]: provider.id } },
      `Declared ${provider.name} and chose it for this project.`,
    );
    setDeclaring(false);
  };

  const create = async () => {
    if (!chosen) return;
    setBusy(true);
    try {
      const result = await gitService.createProviderWorkspace({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), providerId: chosen.id });
      if (result.metadata.readiness.state === "ready") {
        toast(`Created ${result.metadata.name} with ${chosen.name}.`);
        requestOpenWorktreeTask({ worktreePath: result.metadata.path });
      } else {
        toast(result.metadata.readiness.message, { variant: "warning" });
      }
    } catch (failure) {
      toast(getErrorMessage(failure), { variant: "warning" });
    } finally {
      setBusy(false);
      void refresh();
    }
  };

  const remove = async (entry: WorkspaceProviderEntry) => {
    setBusy(true);
    try {
      const base = { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), id: entry.metadata.id };
      let result = await gitService.removeProviderWorkspace(base);
      if (result.status === "dirty") {
        const approved = await confirm({
          title: "Discard changes and remove workspace?",
          description: `${result.message} Removing it permanently deletes: ${result.dirtyPaths.join(", ")}${result.dirtyCount > result.dirtyPaths.length ? ` and ${result.dirtyCount - result.dirtyPaths.length} more` : ""}.`,
          confirmLabel: "Discard and remove",
          confirmVariant: "destructive",
        });
        if (approved) result = await gitService.removeProviderWorkspace({ ...base, discardChanges: true });
      }
      toast(result.message, result.status === "removed" ? undefined : { variant: "warning" });
    } catch (failure) {
      toast(getErrorMessage(failure), { variant: "warning" });
    } finally {
      setBusy(false);
      void refresh();
    }
  };

  const field = (key: keyof typeof form, label: string, multiline = false) => (
    <label className="flex flex-col gap-0.5 text-ui-sm text-foreground-subtle">
      {label}
      {multiline ? (
        <Textarea rows={3} value={form[key]} onChange={(event) => setForm({ ...form, [key]: event.target.value })} data-testid={`workspace-provider-${key}`} />
      ) : (
        <Input value={form[key]} onChange={(event) => setForm({ ...form, [key]: event.target.value })} data-testid={`workspace-provider-${key}`} />
      )}
    </label>
  );

  return (
    <div className="flex flex-col gap-2" data-testid="workspace-providers-section">
      <div className="flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-ui-sm font-medium text-foreground">Workspace provider</span>
          <Select
            value={chosenId ?? "__none__"}
            onValueChange={(value) => {
              const selectedValue = value === "__none__" ? "" : value;
              const next = { ...stored.projectWorkspaceProviders };
              if (selectedValue) next[projectKey] = selectedValue;
              else delete next[projectKey];
              void save(
                { projectWorkspaceProviders: next },
                selectedValue ? "Workspace provider chosen for this project." : "This project uses no workspace provider.",
              );
            }}
          >
            <SelectTrigger
              aria-label="Workspace provider for this project"
              data-testid="workspace-provider-select"
              className="h-7 w-auto min-w-[7rem] text-ui-sm"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end">
              <SelectItem value="__none__">None</SelectItem>
              {providers.map((provider) => (
                <SelectItem key={provider.id} value={provider.id}>{provider.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="outline" className="shrink-0 whitespace-nowrap" onClick={() => setDeclaring((open) => !open)} data-testid="workspace-provider-declare">
            Declare provider…
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="shrink-0 whitespace-nowrap"
            disabled={!chosen || busy}
            title={!chosen ? "Choose a workspace provider first" : undefined}
            onClick={() => void create()}
            data-testid="workspace-provider-create"
          >
            {busy ? <LoaderIcon className="animate-spin" /> : <PlusIcon />}
            New isolated workspace
          </Button>
        </div>
      </div>
      {declaring ? (
        <div className="flex flex-col gap-1.5 rounded-md border border-border p-2" data-testid="workspace-provider-form">
          <p className="text-ui-sm text-foreground-subtle">
            A provider is a pair of commands run on this Mac without a shell. One argument per line; {"{source}"}, {"{path}"} and {"{name}"} are replaced.
          </p>
          {field("id", "Id (for example cow-clone)")}
          {field("name", "Name")}
          {field("createProgram", "Create program")}
          {field("createArgs", "Create arguments (must include {path})", true)}
          {field("removeProgram", "Remove program")}
          {field("removeArgs", "Remove arguments (must include {path})", true)}
          {error ? <p className="text-ui-sm text-destructive" role="alert" data-testid="workspace-provider-error">{error}</p> : null}
          <div>
            <Button type="button" size="sm" onClick={() => void declare()} data-testid="workspace-provider-save">Save provider</Button>
          </div>
        </div>
      ) : null}
      <ul className="flex flex-col gap-1" data-testid="workspace-provider-list">
        {entries.map((entry) => (
          <li key={entry.metadata.id} className="flex items-center gap-2 rounded-md border border-border px-2 py-1" data-testid="workspace-provider-row">
            <span className="min-w-0 flex-1 truncate text-ui-base" title={entry.metadata.path}>{entry.metadata.name} · {entry.metadata.providerName}</span>
            {entry.metadata.readiness.state === "blocked" ? <Badge variant="outline" title={entry.metadata.readiness.message}>Blocked</Badge> : null}
            {entry.dirtyCount > 0 ? <Badge variant="outline" data-testid="workspace-provider-dirty">{entry.dirtyCount} changed</Badge> : null}
            {entry.exists && entry.metadata.readiness.state === "ready" ? (
              <Button type="button" size="sm" variant="ghost" onClick={() => requestOpenWorktreeTask({ worktreePath: entry.metadata.path })}>Open</Button>
            ) : null}
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void remove(entry)} data-testid="workspace-provider-remove">
              <Trash2Icon />
              Remove…
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}
