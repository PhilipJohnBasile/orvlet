// Settings -> Environments (specs/project-environments.md, "Interface").
import { useState } from "react";
import { FilePlus2, FolderOpen, Play, RefreshCw, ShieldCheck, ShieldOff } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { EnvironmentTrustDialog } from "@/environments/EnvironmentTrustDialog.js";
import { WorkspaceActionsEditor } from "@/environments/WorkspaceActionsEditor.js";
import { SettingSourceBadge, settingSourceOf } from "@/environments/SettingSourceBadge.js";
import { RunnerEnvironmentsSettings } from "@/environments/RunnerEnvironmentsSettingsSection.row944.js";
import { environmentShortcutLabel, workspaceDefaultsRows } from "@/environments/environmentUiModel.js";
import {
  isLocalEnvironmentWorkspace,
  useProjectEnvironment,
  type ProjectEnvironmentController,
} from "@/environments/useProjectEnvironment.js";

const TRUST_TEXT = {
  trusted: "Enabled. Commands from this file can run when you start them.",
  changed: "The file changed since you enabled it. Nothing runs until you review it again.",
  untrusted: "Not enabled. Nothing in this file runs until you review and enable it.",
} as const;

function SecretRow({
  credentialName,
  missing,
  controller,
}: {
  credentialName: string;
  missing: boolean;
  controller: ProjectEnvironmentController;
}) {
  const [value, setValue] = useState("");
  const save = () =>
    void controller.perform("Save secret", async (service) => {
      await service.setSecret({ credentialName, value });
      setValue("");
      await controller.refresh();
      toast(`Saved ${credentialName}`);
    });
  return (
    <SettingsRow
      label={<span className="font-mono">{credentialName}</span>}
      description={missing ? "No value saved. The variable is left unset." : "Saved in secure storage."}
      controlLayout="wide"
      control={
        <div className="flex w-full items-center gap-2">
          <Input
            type="password"
            value={value}
            autoComplete="off"
            placeholder={missing ? "Value" : "New value"}
            aria-label={`Value for ${credentialName}`}
            onChange={(event) => setValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && value) save();
            }}
          />
          <Button size="sm" variant="outline" disabled={!value} onClick={save}>
            Save
          </Button>
          {!missing ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={() =>
                void controller.perform("Remove secret", async (service) => {
                  await service.deleteSecret({ credentialName });
                  await controller.refresh();
                })
              }
            >
              Remove
            </Button>
          ) : null}
        </div>
      }
    />
  );
}

export function EnvironmentsSection({
  workspacePath,
  workspaceIdentity,
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
}) {
  // Runner environments are user-level profiles on this Mac's Local Host, so they stay reachable
  // without a local project (specs/cloud-runner-environments-row944-v153.md).
  return (
    <div className="min-w-0 space-y-6">
      {isLocalEnvironmentWorkspace(workspacePath, workspaceIdentity) ? (
        <EnvironmentsEditor workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} />
      ) : (
        <div className="text-ui-base text-foreground-subtle" data-testid="environments-settings-unavailable">
          Open a local project to configure its project environment. Remote projects are not supported yet.
        </div>
      )}
      <RunnerEnvironmentsSettings />
    </div>
  );
}

function EnvironmentsEditor({
  workspacePath,
  workspaceIdentity,
}: {
  workspacePath: string;
  workspaceIdentity?: string | null;
}) {
  const platform = usePlatform();
  const controller = useProjectEnvironment({ workspacePath, workspaceIdentity });
  const { state, ref, perform, refresh, available, error } = controller;
  const [trustOpen, setTrustOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  if (!available) {
    return <div className="text-ui-base text-foreground-subtle">Project environments are not available here.</div>;
  }
  if (!state) {
    return <div className="text-ui-base text-foreground-subtle">{error ?? "Loading project environment..."}</div>;
  }
  const file = state.file;
  const definition = file.status === "ok" ? file.definition : null;
  const secretNames = definition ? [...new Set(Object.values(definition.secrets))] : [];

  return (
    <div className="min-w-0 space-y-6" data-testid="environments-settings">
      <div className="text-ui-base leading-6 text-foreground-subtle">
        A project environment is a checked-in file, .orvlet/environment.toml, that declares a setup
        script, a worktree cleanup script, header actions and dev servers. Commands run on this
        computer as local processes and only after you enable the exact file content.
      </div>

      <SettingsSubsection title="Environment file" description={workspacePath}>
        <SettingsRow
          label={<span className="font-mono text-ui-sm">{file.filePath}</span>}
          description={
            file.status === "missing"
              ? "This project has no environment file."
              : file.status === "invalid"
                ? "The file is invalid. Nothing in it can run until it is fixed."
                : `${definition?.name ? `${definition.name}: ` : ""}${definition?.actions.length ?? 0} actions, ${definition?.servers.length ?? 0} dev servers${definition?.setup ? ", setup script" : ""}${definition?.cleanup ? ", cleanup script" : ""}.`
          }
          detail={
            file.status === "invalid" ? (
              <ul className="list-disc space-y-0.5 pl-5 text-ui-sm text-foreground-subtle" data-testid="environments-issues">
                {file.issues.map((issue) => (
                  <li key={issue}>{issue}</li>
                ))}
              </ul>
            ) : undefined
          }
          control={
            <div className="flex items-center gap-1">
              {file.status === "missing" ? (
                <Button
                  size="sm"
                  variant="outline"
                  data-testid="environments-create-file"
                  onClick={() =>
                    void perform("Create environment file", async (service) => {
                      await service.createEnvironmentFile(ref!);
                      await refresh();
                    })
                  }
                >
                  <FilePlus2 className="size-3.5" />
                  Create file
                </Button>
              ) : (
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label="Show project folder"
                  title="Show project folder"
                  onClick={() => void platform.openInFileManager(workspacePath)}
                >
                  <FolderOpen className="size-4" />
                </Button>
              )}
              <Button size="icon-sm" variant="ghost" aria-label="Reload" title="Reload" onClick={() => void refresh()}>
                <RefreshCw className="size-4" />
              </Button>
            </div>
          }
        />
        {file.status === "ok" ? (
          <SettingsRow
            label="Enable for this project"
            description={TRUST_TEXT[state.trust]}
            control={
              state.trust === "trusted" ? (
                <Button
                  size="sm"
                  variant="outline"
                  data-testid="environments-disable"
                  onClick={() =>
                    void perform("Disable environment", async (service) => {
                      await service.disableProjectEnvironment(ref!);
                      await refresh();
                    })
                  }
                >
                  <ShieldOff className="size-3.5" />
                  Disable
                </Button>
              ) : (
                <Button size="sm" data-testid="environments-review" onClick={() => setTrustOpen(true)}>
                  <ShieldCheck className="size-3.5" />
                  Review and enable
                </Button>
              )
            }
          />
        ) : null}
        {definition?.setup ? (
          <SettingsRow
            label="Setup script"
            description="Runs at the project root on demand, and in each new worktree."
            detail={<pre className="overflow-x-auto font-mono text-ui-sm text-foreground-subtle">{definition.setup.script}</pre>}
            control={
              <Button
                size="sm"
                variant="outline"
                disabled={state.trust !== "trusted"}
                onClick={() =>
                  void perform("Run setup", async (service) => {
                    await service.runSetup(ref!);
                    toast("Setup started. Follow its output from the Environment button in the header.");
                  })
                }
              >
                <Play className="size-3.5" />
                Run now
              </Button>
            }
          />
        ) : null}
      </SettingsSubsection>

      {definition && (definition.actions.length > 0 || definition.servers.length > 0) ? (
        <SettingsSubsection title="Actions and dev servers" description="Shown in the project header.">
          {definition.actions.map((action) => (
            <SettingsRow
              key={`action-${action.id}`}
              label={action.name}
              description={<span className="font-mono text-ui-sm">{action.command}</span>}
              control={
                <span className="text-ui-sm text-foreground-subtle">
                  {action.shortcut ? environmentShortcutLabel(action.shortcut) : "No shortcut"}
                </span>
              }
            />
          ))}
          {definition.servers.map((server) => (
            <SettingsRow
              key={`server-${server.id}`}
              label={`Dev server: ${server.name}`}
              description={<span className="font-mono text-ui-sm">{server.command}</span>}
              control={
                <span className="text-ui-sm text-foreground-subtle">
                  {server.url ?? (server.port ? `Port ${server.port}` : "URL from output")}
                </span>
              }
            />
          ))}
        </SettingsSubsection>
      ) : null}

      {definition && workspaceDefaultsRows(definition).length > 0 ? (
        <SettingsSubsection
          title="Workspace defaults"
          description="Defaults this workspace imports from the repository file. Edit them in the file; a project's own choice still wins where one exists."
        >
          <div data-testid="environments-workspace-defaults">
            {workspaceDefaultsRows(definition).map((row) => (
              <SettingsRow
                key={row.id}
                label={row.label}
                description={row.value}
                control={<SettingSourceBadge source="repository" />}
              />
            ))}
          </div>
        </SettingsSubsection>
      ) : null}

      {definition ? <WorkspaceActionsEditor controller={controller} actions={definition.actions} /> : null}

      {secretNames.length > 0 ? (
        <SettingsSubsection
          title="Secrets"
          description="Values are kept in the operating system's secure storage on this computer, never in the file."
        >
          {secretNames.map((name) => (
            <SecretRow
              key={name}
              credentialName={name}
              missing={state.missingSecrets.includes(name)}
              controller={controller}
            />
          ))}
        </SettingsSubsection>
      ) : null}

      <SettingsSubsection title="Browser check">
        <SwitchRow
          label="Let the agent check UI changes in the browser"
          description="On by default. When a dev server is running, the agent screenshots the preview, checks it for errors and confirms the change works before finishing each response. Normal approvals still apply. auto_verify = false in the environment file turns it off for the project."
          checked={state.autoVerify}
          disabled={state.autoVerifySource === "file"}
          testId="environments-auto-verify"
          onChange={async (enabled) => {
            await perform("Change browser check", async (service) => {
              await service.setAutoVerify({ ...ref!, enabled });
              await refresh();
            });
          }}
        />
        <div className="px-4 pb-3">
          <SettingSourceBadge
            source={settingSourceOf(state.autoVerifySource)}
            onReset={() =>
              void perform("Reset browser check", async (service) => {
                await service.setAutoVerify({ ...ref!, enabled: null });
                await refresh();
              })
            }
          />
        </div>
      </SettingsSubsection>

      <EnvironmentTrustDialog
        open={trustOpen}
        state={state}
        busy={busy}
        onOpenChange={setTrustOpen}
        onEnable={(contentHash) => {
          setBusy(true);
          void perform("Enable environment", async (service) => {
            await service.enableProjectEnvironment({ ...ref!, contentHash });
            setTrustOpen(false);
          }).finally(() => {
            setBusy(false);
            void refresh();
          });
        }}
      />
    </div>
  );
}
