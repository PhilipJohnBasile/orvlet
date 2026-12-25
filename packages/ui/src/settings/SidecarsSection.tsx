import { useEffect, useState } from "react";
import type { SidecarRuntime, SidecarsCommand, SidecarsState } from "@orvlet/shared";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsFormTextarea } from "@/settings/SettingsFormTextarea.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { newSidecarForm, sidecarFormToDefinition, sidecarToForm, type SidecarFormState } from "@/settings/sidecarForm.js";

type RunCommand = (command: SidecarsCommand, success?: string) => Promise<boolean>;

const STATUS_TEXT: Record<SidecarRuntime["status"], string> = {
  running: "Running",
  stopped: "Stopped",
  waiting: "Restarting soon",
  blocked: "Stopped after repeated failures",
  scheduled: "Scheduled",
  disabled: "Off",
};

function newId(): string {
  return `sc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function describeRuntime(runtime: SidecarRuntime): string {
  const parts = [runtime.definition.kind === "service" ? "Service" : `Scheduled (${runtime.definition.schedule ?? ""})`, STATUS_TEXT[runtime.status]];
  if (runtime.pid) parts.push(`pid ${runtime.pid}`);
  if (runtime.nextRunAt) parts.push(`next run ${new Date(runtime.nextRunAt).toLocaleString()}`);
  if (runtime.lastExit) parts.push(`last exit ${runtime.lastExit.signal ?? `code ${runtime.lastExit.code}`}`);
  if (runtime.restarts > 0) parts.push(`${runtime.restarts} ${runtime.restarts === 1 ? "restart" : "restarts"}`);
  return parts.join(" · ");
}

/**
 * Settings → Sidecars (specs/sidecars.md): programs Main starts, restarts or runs on a schedule, with
 * the `orvlet` command available to them. Desktop only. Tasks a sidecar asks for are confirmed in
 * Orvlet; a sidecar never answers approvals.
 */
export function SidecarsSection() {
  const platform = useOptionalPlatform();
  const [state, setState] = useState<SidecarsState | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<SidecarFormState | null>(null);
  const [openLogs, setOpenLogs] = useState<string | null>(null);
  const [removing, setRemoving] = useState<SidecarRuntime | null>(null);

  useEffect(() => {
    if (!platform?.getSidecarsState) return;
    let disposed = false;
    void platform
      .getSidecarsState()
      .then((next) => {
        if (!disposed) setState(next);
      })
      .catch((error: unknown) => logger.warn("[sidecars] state read failed", error));
    const dispose = platform.onSidecarsStateChanged?.((next) => setState(next));
    return () => {
      disposed = true;
      dispose?.();
    };
  }, [platform]);

  if (!platform?.getSidecarsState || !platform.runSidecarsCommand) {
    return (
      <p className="text-ui-base text-foreground-subtle" data-testid="settings-sidecars-unsupported">
        Sidecars are available in the Orvlet desktop app.
      </p>
    );
  }
  if (!state) return <p className="text-ui-base text-foreground-subtle">Loading…</p>;
  const runSidecars = platform.runSidecarsCommand;

  const run: RunCommand = async (command, success) => {
    setBusy(true);
    try {
      const result = await runSidecars(command);
      setState(result.state);
      if (!result.ok) {
        toast(result.message, { variant: "warning" });
        return false;
      }
      if (success) toast(success);
      return true;
    } catch (error) {
      logger.warn("[sidecars] command failed", { type: command.type, error });
      toast("Orvlet could not change the sidecars.", { variant: "warning" });
      return false;
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-8" data-testid="settings-sidecars">
      <SettingsSubsection
        title="Your sidecars"
        description="Programs Orvlet starts and keeps running, or runs on a schedule, while Orvlet runs. A sidecar runs with your permissions. It can use only orvlet rpc and orvlet send to start or message tasks when Settings → MCP → Use Orvlet from other apps is on; you confirm each new task and message in Orvlet, and approvals are answered only here. Environment values are saved in a plain file on this Mac. Do not put passwords, tokens or API keys there."
      >
        {state.error ? (
          <p className="px-4 py-3 text-ui-base text-foreground-subtle" role="status" data-testid="settings-sidecars-error">
            {state.error}
          </p>
        ) : null}
        {editing ? (
          <SidecarForm form={editing} busy={busy} onChange={setEditing} onCancel={() => setEditing(null)} run={run} />
        ) : (
          <SettingsRow
            label="Add sidecar"
            description="A program with its arguments. Nothing runs until you save it enabled."
            control={
              <Button variant="outline" disabled={busy || Boolean(state.error)} data-testid="settings-sidecars-add" onClick={() => setEditing(newSidecarForm(newId()))}>
                Add sidecar
              </Button>
            }
          />
        )}
      </SettingsSubsection>
      {state.sidecars.map((runtime) => (
        <div key={runtime.definition.id} className="space-y-2" data-testid="settings-sidecar" data-sidecar-id={runtime.definition.id} data-sidecar-status={runtime.status}>
          <SettingsRow
            label={runtime.definition.name}
            description={describeRuntime(runtime)}
            controlLayout="wide"
            control={
              <div className="flex flex-wrap justify-end gap-2">
                {runtime.definition.kind === "service" ? (
                  runtime.status === "running" ? (
                    <>
                      <Button size="sm" variant="outline" disabled={busy} onClick={() => void run({ type: "restart", id: runtime.definition.id })}>
                        Restart
                      </Button>
                      <Button size="sm" variant="outline" disabled={busy} data-testid="settings-sidecar-stop" onClick={() => void run({ type: "stop", id: runtime.definition.id })}>
                        Stop
                      </Button>
                    </>
                  ) : (
                    <Button size="sm" variant="outline" disabled={busy || !runtime.definition.enabled} data-testid="settings-sidecar-start" onClick={() => void run({ type: "start", id: runtime.definition.id })}>
                      Start
                    </Button>
                  )
                ) : runtime.status === "running" ? (
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => void run({ type: "stop", id: runtime.definition.id })}>
                    Stop
                  </Button>
                ) : (
                  <Button size="sm" variant="outline" disabled={busy} data-testid="settings-sidecar-run-now" onClick={() => void run({ type: "runNow", id: runtime.definition.id })}>
                    Run now
                  </Button>
                )}
                <Button size="sm" variant="outline" disabled={busy} onClick={() => setOpenLogs(openLogs === runtime.definition.id ? null : runtime.definition.id)} data-testid="settings-sidecar-logs">
                  {openLogs === runtime.definition.id ? "Hide output" : "Show output"}
                </Button>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => setEditing(sidecarToForm(runtime.definition))}>
                  Edit
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  data-testid="settings-sidecar-remove"
                  onClick={() => setRemoving(runtime)}
                >
                  Remove
                </Button>
              </div>
            }
          />
          {openLogs === runtime.definition.id ? (
            <pre
              className="mx-4 max-h-72 overflow-auto rounded-lg border border-border bg-background p-3 font-mono text-ui-sm text-foreground select-text"
              data-testid="settings-sidecar-output"
              tabIndex={0}
              role="region"
              aria-label={`Output of ${runtime.definition.name}`}
            >
              {runtime.logs.length > 0 ? runtime.logs.join("\n") : "No output yet."}
            </pre>
          ) : null}
        </div>
      ))}
      <AlertDialog open={removing !== null} onOpenChange={(open) => (open ? undefined : setRemoving(null))}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove “{removing?.definition.name}”?</AlertDialogTitle>
            <AlertDialogDescription>The sidecar is stopped first. Its program and files are not touched.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              data-testid="settings-sidecar-remove-confirm"
              onClick={() => {
                const target = removing;
                setRemoving(null);
                if (target) void run({ type: "remove", id: target.definition.id }, "Sidecar removed.");
              }}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function SidecarForm({
  form,
  busy,
  onChange,
  onCancel,
  run,
}: {
  form: SidecarFormState;
  busy: boolean;
  onChange: (form: SidecarFormState) => void;
  onCancel: () => void;
  run: RunCommand;
}) {
  const [problem, setProblem] = useState<string | null>(null);
  const set = <K extends keyof SidecarFormState>(key: K, value: SidecarFormState[K]) => onChange({ ...form, [key]: value });
  const save = async () => {
    const converted = sidecarFormToDefinition(form);
    if (!converted.ok) {
      setProblem(converted.message);
      return;
    }
    setProblem(null);
    if (await run({ type: "save", sidecar: converted.definition }, "Sidecar saved.")) onCancel();
  };
  const text = (label: string, key: "name" | "command" | "cwd" | "schedule", placeholder: string, description?: string) => (
    <SettingsRow
      label={label}
      description={description}
      controlLayout="wide"
      control={<Input aria-label={label} value={form[key]} placeholder={placeholder} disabled={busy} data-testid={`settings-sidecar-form-${key}`} onChange={(event) => set(key, event.target.value)} />}
    />
  );
  return (
    <div className="space-y-1 py-2" data-testid="settings-sidecar-form">
      {text("Name", "name", "CI watcher")}
      {text("Program", "command", "/usr/local/bin/my-watcher", "The absolute path of the program. It runs without a shell.")}
      <SettingsRow
        label="Arguments"
        description="One per line."
        controlLayout="wide"
        control={<SettingsFormTextarea aria-label="Arguments" rows={3} value={form.args} disabled={busy} data-testid="settings-sidecar-form-args" onChange={(event) => set("args", event.target.value)} />}
      />
      {text("Working folder", "cwd", "Your home folder")}
      <SettingsRow
        label="Environment"
        description="NAME=value, one per line. Saved variables show as NAME= (leave the value empty to keep it). Do not put passwords, tokens or API keys here: they are saved in a plain file."
        controlLayout="wide"
        control={<SettingsFormTextarea aria-label="Environment" rows={3} value={form.env} disabled={busy} data-testid="settings-sidecar-form-env" onChange={(event) => set("env", event.target.value)} />}
      />
      <SettingsRow
        label="Runs"
        controlLayout="wide"
        control={
          <Select value={form.kind} disabled={busy} onValueChange={(value) => set("kind", value as SidecarFormState["kind"])}>
            <SelectTrigger size="lg" className="w-full min-w-0 justify-between" aria-label="Runs" data-testid="settings-sidecar-form-kind">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="service">All the time</SelectItem>
              <SelectItem value="scheduled">On a schedule</SelectItem>
            </SelectContent>
          </Select>
        }
      />
      {form.kind === "service" ? (
        <SettingsRow
          label="Restart"
          controlLayout="wide"
          control={
            <Select value={form.restart} disabled={busy} onValueChange={(value) => set("restart", value as SidecarFormState["restart"])}>
              <SelectTrigger size="lg" className="w-full min-w-0 justify-between" aria-label="Restart" data-testid="settings-sidecar-form-restart">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="on-failure">When it fails</SelectItem>
                <SelectItem value="always">Whenever it exits</SelectItem>
                <SelectItem value="never">Never</SelectItem>
              </SelectContent>
            </Select>
          }
        />
      ) : (
        text("Schedule", "schedule", "0 9 * * 1-5", "Cron: minute hour day month weekday, in local time.")
      )}
      <SwitchRow label="Enabled" description="Start it now and whenever Orvlet starts." checked={form.enabled} disabled={busy} testId="settings-sidecar-form-enabled" onChange={(checked) => set("enabled", checked)} />
      {problem ? (
        <p className="px-4 py-2 text-ui-sm text-destructive" role="alert" data-testid="settings-sidecar-form-problem">
          {problem}
        </p>
      ) : null}
      <div className="flex gap-2 px-4 py-2">
        <Button disabled={busy} data-testid="settings-sidecar-form-save" onClick={() => void save()}>
          Save
        </Button>
        <Button variant="outline" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
