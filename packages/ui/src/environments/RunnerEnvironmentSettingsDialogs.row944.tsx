import type { FormEvent } from "react";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Switch } from "@/components/ui/switch.js";
import { Textarea } from "@/components/ui/textarea.js";
import type {
  RunnerEnvironmentDraft,
  RunnerEnvironmentSettingsSummary,
} from "@/environments/RunnerEnvironmentsSettingsSection.row944.js";

function ProfileField({
  label,
  value,
  onChange,
  placeholder,
  required = false,
  readOnly = false,
  hint,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  required?: boolean;
  readOnly?: boolean;
  hint?: string;
}) {
  return (
    <label className="grid min-w-0 gap-1.5 text-ui-sm font-medium text-foreground">
      <span>{label}</span>
      <Input
        value={value}
        required={required}
        readOnly={readOnly}
        placeholder={placeholder}
        aria-label={label}
        onChange={(event) => {
          if (!readOnly) onChange(event.currentTarget.value);
        }}
      />
      {hint ? <span className="font-normal text-foreground-subtle">{hint}</span> : null}
    </label>
  );
}

export function RunnerEnvironmentSettingsDialogs({
  formOpen,
  setFormOpen,
  editing,
  draft,
  changeDraft,
  save,
  saving,
  formError,
  pendingProvision,
  setPendingProvision,
  pendingRemoval,
  setPendingRemoval,
  busyName,
  runProvision,
  remove,
}: {
  formOpen: boolean;
  setFormOpen: (open: boolean) => void;
  editing: RunnerEnvironmentSettingsSummary | null;
  draft: RunnerEnvironmentDraft;
  changeDraft: <K extends keyof RunnerEnvironmentDraft>(field: K, value: RunnerEnvironmentDraft[K]) => void;
  save: (event: FormEvent<HTMLFormElement>) => void;
  saving: boolean;
  formError: string | null;
  pendingProvision: RunnerEnvironmentSettingsSummary | null;
  setPendingProvision: (profile: RunnerEnvironmentSettingsSummary | null) => void;
  pendingRemoval: RunnerEnvironmentSettingsSummary | null;
  setPendingRemoval: (profile: RunnerEnvironmentSettingsSummary | null) => void;
  busyName: string | null;
  runProvision: () => void;
  remove: () => void;
}) {
  return (
    <>
      <Dialog open={formOpen} onOpenChange={setFormOpen}>
        <DialogContent className="max-h-[min(88vh,780px)] w-[min(760px,calc(100vw-2rem))] max-w-none overflow-y-auto" data-testid="runner-environment-form">
          <DialogHeader>
            <DialogTitle>{editing ? "Edit runner environment" : "Add runner environment"}</DialogTitle>
            <DialogDescription>Use an SSH destination and folder on a machine you already own. Batch mode and strict host-key checking are enforced.</DialogDescription>
          </DialogHeader>
          <form className="space-y-4" onSubmit={save}>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {/* The name keys receipts, runner tasks, routines and RemoteExec, so Edit keeps it. */}
              <ProfileField
                label="Name"
                value={draft.name}
                required
                readOnly={editing !== null}
                hint={editing ? "To rename it, add an environment with the new name and remove this one." : undefined}
                onChange={(value) => changeDraft("name", value)}
                placeholder="build-box"
              />
              <ProfileField label="SSH destination" value={draft.host} required onChange={(value) => changeDraft("host", value)} placeholder="user@host or SSH alias" />
              <ProfileField label="Remote folder" value={draft.directory} required onChange={(value) => changeDraft("directory", value)} placeholder="~/runners/project" />
              <ProfileField label="SSH port" value={draft.port} onChange={(value) => changeDraft("port", value)} placeholder="22" />
              <ProfileField label="Identity file path" value={draft.identityFile} onChange={(value) => changeDraft("identityFile", value)} placeholder="Optional absolute path" />
              <ProfileField label="SSH config file path" value={draft.sshConfigFile} onChange={(value) => changeDraft("sshConfigFile", value)} placeholder="Optional absolute path" />
              <ProfileField label="Repository" value={draft.repository} onChange={(value) => changeDraft("repository", value)} placeholder="Optional Git URL or runner path" />
              <ProfileField label="Branch or tag" value={draft.ref} onChange={(value) => changeDraft("ref", value)} placeholder="Optional ref" />
              <ProfileField label="Orvlet command on runner" value={draft.orvletCommand} onChange={(value) => changeDraft("orvletCommand", value)} placeholder="orvlet" />
              <ProfileField label="Description" value={draft.description} onChange={(value) => changeDraft("description", value)} />
            </div>
            {/* Remote code mode (specs/remote-code-mode.md): opt-in per runner, off by default. */}
            <div className="grid grid-cols-1 gap-3 rounded-lg border border-border p-3 sm:grid-cols-2" data-testid="runner-environment-code-mode">
              <div className="flex min-w-0 items-start gap-3 sm:col-span-2">
                <Switch
                  id="runner-environment-code-mode-switch"
                  checked={draft.codeMode}
                  aria-label="Run code mode on this runner"
                  onCheckedChange={(checked) => changeDraft("codeMode", checked === true)}
                />
                <label htmlFor="runner-environment-code-mode-switch" className="grid min-w-0 gap-1 text-ui-sm font-medium text-foreground">
                  <span>Run code mode on this runner</span>
                  <span className="font-normal text-foreground-subtle">
                    New tasks get the RemoteRunCode tool: a RunCode program runs on this runner next to its files, and every tool call it makes is still approved on this Mac. Needs Node 22 or later on the runner.
                  </span>
                </label>
              </div>
              <ProfileField
                label="Node command on runner"
                value={draft.nodeCommand}
                onChange={(value) => changeDraft("nodeCommand", value)}
                placeholder="node"
                hint="Optional. The runner's Node for code mode, without shell special characters."
              />
            </div>
            <label className="grid gap-1.5 text-ui-sm font-medium text-foreground">
              <span>Setup script</span>
              <Textarea value={draft.setup} aria-label="Setup script" rows={5} onChange={(event) => changeDraft("setup", event.currentTarget.value)} placeholder="Optional. Runs on the runner after the folder and repository are ready." />
            </label>
            <label className="grid gap-1.5 text-ui-sm font-medium text-foreground">
              <span>Non-secret environment variables</span>
              <Textarea value={draft.env} aria-label="Non-secret environment variables" rows={3} onChange={(event) => changeDraft("env", event.currentTarget.value)} placeholder="NAME=value, one per line" />
              <span className="font-normal text-foreground-subtle">Use non-secret values only; profiles are stored in a local private config file. Keep secrets in the runner's own shell profile or secret store.</span>
            </label>
            {formError ? <p className="text-ui-sm text-destructive" role="alert">{formError}</p> : null}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={saving} onClick={() => setFormOpen(false)}>Cancel</Button>
              <Button type="submit" disabled={saving}>{saving ? "Saving…" : editing ? "Save changes" : "Add environment"}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={pendingProvision !== null} onOpenChange={(open) => { if (!open && !busyName) setPendingProvision(null); }}>
        <DialogContent data-testid="runner-environment-provision-confirm">
          <DialogHeader>
            <DialogTitle>Provision runner environment?</DialogTitle>
            <DialogDescription>
              Orvlet will connect to the saved SSH host, create the configured folder, clone the configured repository only when safe, and run the setup script.
            </DialogDescription>
          </DialogHeader>
          {pendingProvision ? (
            <div className="space-y-2 text-ui-sm">
              <div><span className="font-medium">Destination:</span> <code className="break-all">{pendingProvision.identity}</code></div>
              <div><span className="font-medium">Remote folder:</span> <code className="break-all">{pendingProvision.environment.directory}</code></div>
              {pendingProvision.environment.repository ? <div><span className="font-medium">Repository:</span> <code className="break-all">{pendingProvision.environment.repository}{pendingProvision.environment.ref ? ` (${pendingProvision.environment.ref})` : ""}</code></div> : null}
              {pendingProvision.environment.setup ? <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-card p-2 font-mono text-ui-xs">{pendingProvision.environment.setup}</pre> : <p>No setup script is configured.</p>}
            </div>
          ) : null}
          <DialogFooter>
            <Button variant="outline" disabled={Boolean(busyName)} onClick={() => setPendingProvision(null)}>Cancel</Button>
            <Button disabled={Boolean(busyName) || !pendingProvision} onClick={runProvision}>
              {busyName ? "Provisioning…" : "Confirm provision"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={pendingRemoval !== null} onOpenChange={(open) => { if (!open && !busyName) setPendingRemoval(null); }}>
        <DialogContent data-testid="runner-environment-remove-confirm">
          <DialogHeader>
            <DialogTitle>Remove runner profile?</DialogTitle>
            <DialogDescription>
              {pendingRemoval ? `Remove ${pendingRemoval.environment.name} (${pendingRemoval.identity}) from Orvlet? This removes only the local profile; nothing on the runner will be deleted.` : "Remove this local runner profile?"}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" disabled={Boolean(busyName)} onClick={() => setPendingRemoval(null)}>Cancel</Button>
            <Button variant="destructive" disabled={Boolean(busyName) || !pendingRemoval} onClick={remove}>
              {busyName ? "Removing…" : "Remove profile"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
