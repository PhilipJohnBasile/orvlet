/**
 * Settings → Coding agents → Use a local model (specs/agent-launchers.md): start another coding
 * agent installed on this Mac pointed at a model on this Mac or the local network, set up its own
 * configuration (with a preview and a backup) or restore it, and check that it works. Every action
 * is the user's; the Local Host owns launches, files and checks.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AGENT_LAUNCHER_PROTOCOL_LABELS,
  AGENT_LAUNCHER_PROTOCOLS,
  type AgentLauncherCheckRecord,
  type AgentLauncherListItem,
  type AgentLauncherListResult,
  type AgentLauncherProtocol,
  type AgentLauncherRequest,
  type AgentLauncherSetupPreview,
} from "@orvlet/shared/agent-launchers";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { evaluateAgentPromptFit, type AgentPromptFit } from "@orvlet/shared/agent-prompt-fit";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { requestAgentLaunchTerminal } from "@/agent-launchers/agentLaunchRequests.js";
import { useServices } from "@/hooks/useServices.js";
import { useProviderSettingsServiceView } from "@/hooks/useProviderSettingsView.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { errorText, isLocalAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { AgentLauncherEngineKeys } from "@/settings/AgentLauncherEngineKeys.js";
import { AgentLauncherChecks, checkAllTargets } from "@/settings/AgentLauncherChecks.js";
import { AgentLauncherTargetRow } from "@/settings/AgentLauncherTargetRow.js";
import {
  launcherProtocolOf,
  localLauncherEndpoints,
  type LocalLauncherEndpointOption,
} from "@/settings/agentLauncherEndpoints.js";
import { agentLauncherCheckMatrixMarkdown } from "@orvlet/shared/agent-launcher-extras";

export { checkAllTargets };
export { launcherProtocolOf, localLauncherEndpoints, type LocalLauncherEndpointOption };

const CUSTOM = "__custom__";

function checkLabel(check: AgentLauncherCheckRecord): string {
  if (check.result === "passed") return `Passed in ${(check.durationMs / 1000).toFixed(1)} s`;
  if (check.timedOut) return "Timed out";
  return check.exitCode === null ? "Failed" : `Failed (exit code ${check.exitCode})`;
}

export function AgentLaunchersSection({
  workspacePath,
  workspaceIdentity,
  onLeaveSettings,
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string;
  onLeaveSettings?: () => void;
}) {
  const services = useOptionalBaseWorkspaceServices();
  const service = services?.agentLauncherService ?? null;
  const { providerSettingsService } = useServices();
  const providerRead = useProviderSettingsServiceView(providerSettingsService);
  const endpoints = useMemo(
    () => (providerRead.state.status === "ready" ? localLauncherEndpoints(providerRead.state.view.providers) : []),
    [providerRead.state],
  );
  const requestConfirmation = useConfirmDialog();
  const [list, setList] = useState<AgentLauncherListResult | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [source, setSource] = useState<string>(CUSTOM);
  const [customUrl, setCustomUrl] = useState("http://127.0.0.1:11434/v1");
  const [protocol, setProtocol] = useState<AgentLauncherProtocol>("openai-chat");
  const [model, setModel] = useState("");
  const [preview, setPreview] = useState<AgentLauncherSetupPreview | null>(null);
  const [restoreConfirm, setRestoreConfirm] = useState<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => () => {
    mountedRef.current = false;
  }, []);

  const refresh = useCallback(async () => {
    if (!service) return;
    try {
      setList(await service.list());
      setLoadError(null);
    } catch (error) {
      setLoadError(errorText(error));
    }
  }, [service]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Pick the first local provider once the list is known, keeping a user's choice.
  useEffect(() => {
    if (source !== CUSTOM || endpoints.length === 0 || model) return;
    const first = endpoints[0]!;
    setSource(first.providerId);
    setProtocol(first.protocol);
    setModel(first.models[0] ?? "");
  }, [endpoints, source, model]);

  const selected = endpoints.find((entry) => entry.providerId === source) ?? null;
  const baseUrl = selected?.source === "provider" ? selected.baseUrl ?? "" : selected ? "" : customUrl.trim();
  const engineSource = selected?.source === "orvlet-engine";
  const local = isLocalAuthoringTarget(workspaceIdentity ? { workspaceIdentity } : {});

  if (!service) {
    return (
      <SettingsSubsection title="Use a local model">
        <p className="p-3 text-ui-base text-foreground-subtle" data-testid="agent-launchers-unavailable">
          Agent launchers are available in the desktop app on this Mac.
        </p>
      </SettingsSubsection>
    );
  }

  const request = (targetId: AgentLauncherListItem["id"]): AgentLauncherRequest => ({
    targetId,
    endpoint: engineSource ? { source: "orvlet-engine", protocol } : { baseUrl, protocol },
    model: model.trim(),
  });

  const act = async (key: string, action: () => Promise<void>) => {
    setBusy(key);
    try {
      await action();
    } catch (error) {
      const message = errorText(error);
      logger.warn("[agent-launchers] action failed", { key });
      toast(message, { variant: "warning" });
    } finally {
      setBusy(null);
    }
  };

  const fitOf = (target: AgentLauncherListItem): AgentPromptFit =>
    evaluateAgentPromptFit({
      agentId: target.id,
      contextTokens: selected && model.trim() ? selected.contextByModel[model.trim()] : null,
      measurement: target.promptMeasurement
        ? { agentId: target.id, agentVersion: target.promptMeasurement.agentVersion, tokens: target.promptMeasurement.tokens, measuredAt: target.promptMeasurement.measuredAt, ...(target.promptMeasurement.source ? { source: target.promptMeasurement.source } : {}) }
        : null,
    });

  const launch = (target: AgentLauncherListItem) =>
    act(`launch:${target.id}`, async () => {
      const fit = fitOf(target);
      if (fit.state === "wont-fit") {
        const proceed = await requestConfirmation({
          title: `${target.title} may not fit this model`,
          description: `${target.title}'s startup prompt takes about ${fit.promptTokens.toLocaleString("en-US")} tokens and the model holds ${(fit.contextTokens ?? 0).toLocaleString("en-US")}. The session may fail or be cut off. Launch anyway?`,
          confirmLabel: "Launch anyway",
        });
        if (!proceed) return;
      }
      if (!workspacePath || !local) throw new Error("Launching another agent needs a local project. Open a project folder first.");
      const prepared = await service.prepareLaunch({
        request: request(target.id),
        cwd: workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
      });
      const handled = requestAgentLaunchTerminal({ launchId: prepared.launchId, title: prepared.title, cwd: prepared.cwd });
      if (!handled) throw new Error("Open a project window to launch an agent in its terminal.");
      toast(`Started ${prepared.title} in the terminal.${prepared.contextNote ? ` ${prepared.contextNote}` : ""}${prepared.measuringPromptFit ? " Its startup prompt size is measured during this first launch." : ""}`);
      onLeaveSettings?.();
    });

  const setUp = (target: AgentLauncherListItem) =>
    act(`setup:${target.id}`, async () => {
      setPreview(await service.previewSetup({ request: request(target.id) }));
    });

  const apply = () =>
    act("apply", async () => {
      if (!preview) return;
      await service.applySetup({ request: request(preview.targetId), beforeSha256: preview.beforeSha256, previewSha256: preview.previewSha256 });
      toast(`Updated ${preview.path}. Restore puts the previous file back.`);
      setPreview(null);
      await refresh();
    });

  const restore = (target: AgentLauncherListItem, force: boolean) =>
    act(`restore:${target.id}`, async () => {
      try {
        const result = await service.restoreSetup({ targetId: target.id, ...(force ? { force: true } : {}) });
        toast(result.restored === "deleted" ? `Removed ${target.setupPath ?? "the file"}; it did not exist before.` : `Restored ${target.setupPath ?? "the file"}.`);
        setRestoreConfirm(null);
        await refresh();
      } catch (error) {
        if (!force && /Restore anyway/.test(errorText(error))) {
          setRestoreConfirm(target.id);
          return;
        }
        throw error;
      }
    });

  const check = (target: AgentLauncherListItem) =>
    act(`check:${target.id}`, async () => {
      const result = await service.check({ request: request(target.id) });
      toast(`${target.title}: ${checkLabel(result)}`, result.result === "passed" ? undefined : { variant: "warning" });
      await refresh();
    });

  const ready = Boolean((engineSource || baseUrl) && model.trim());

  const checkAll = () =>
    act("check-all", async () => {
      const targets = checkAllTargets(list?.targets ?? [], protocol);
      if (targets.length === 0) throw new Error("No installed agent can be checked with this endpoint.");
      let passed = 0;
      let notRun = 0;
      for (const target of targets) {
        if (!mountedRef.current) return;
        try {
          const result = await service.check({ request: request(target.id) });
          if (result.result === "passed") passed += 1;
        } catch (error) {
          notRun += 1;
          logger.warn("[agent-launchers] check skipped", { targetId: target.id, error: errorText(error) });
        }
      }
      await refresh();
      toast(
        `${passed} of ${targets.length} agents passed${notRun > 0 ? `; ${notRun} could not be checked` : ""}.`,
        passed === targets.length ? undefined : { variant: "warning" },
      );
    });

  const copyMatrix = () =>
    act("copy-matrix", async () => {
      await navigator.clipboard.writeText(agentLauncherCheckMatrixMarkdown(list?.checks ?? []));
      toast("Copied the check results as a Markdown table.");
    });

  const copyEngineAgentKey = (id: string) =>
    act(`copy-engine-key:${id}`, async () => {
      const key = await service.copyEngineAgentKey(id);
      await navigator.clipboard.writeText(key);
      toast("Copied the Engine agent key. It can be used for inference until revoked.");
    });

  const revokeEngineAgentKey = (id: string) =>
    act(`revoke-engine-key:${id}`, async () => {
      await service.revokeEngineAgentKey(id);
      toast("Revoked the Engine agent key.");
      await refresh();
    });

  return (
    <SettingsSubsection
      title="Use a local model"
      description="Start another coding agent on this Mac pointed at a model on this Mac or your local network. Launch changes no files. Set up writes the agent's own configuration after showing the change, and keeps a backup you can restore. The built-in Orvlet Engine uses one revocable inference key per agent; Copy key and Revoke are explicit actions."
    >
      <div className="space-y-4 p-3" data-testid="agent-launchers">
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block space-y-1 text-ui-sm text-foreground-subtle">
            <span>Model server</span>
            <Select
              value={source}
              onValueChange={(value) => {
                setSource(value);
                const next = endpoints.find((entry) => entry.providerId === value);
                if (next) {
                  setProtocol(next.protocol);
                  setModel(next.models[0] ?? "");
                }
              }}
            >
              <SelectTrigger data-testid="agent-launchers-source">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {endpoints.map((entry) => (
                  <SelectItem key={entry.providerId} value={entry.providerId}>
                    {entry.name}
                  </SelectItem>
                ))}
                <SelectItem value={CUSTOM}>Another endpoint…</SelectItem>
              </SelectContent>
            </Select>
          </label>
          <label className="block space-y-1 text-ui-sm text-foreground-subtle">
            <span>Protocol</span>
            <Select value={protocol} onValueChange={(value) => setProtocol(value as AgentLauncherProtocol)}>
              <SelectTrigger data-testid="agent-launchers-protocol">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {AGENT_LAUNCHER_PROTOCOLS.map((entry) => (
                  <SelectItem key={entry} value={entry}>
                    {AGENT_LAUNCHER_PROTOCOL_LABELS[entry]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
          {selected?.source === "provider" ? (
            <p className="break-all font-mono text-ui-sm text-foreground-subtle select-text sm:col-span-2">{selected.baseUrl}</p>
          ) : engineSource ? (
            <p className="text-ui-sm text-foreground-subtle sm:col-span-2">Built-in Orvlet Engine · loopback API-key gateway</p>
          ) : (
            <label className="block space-y-1 text-ui-sm text-foreground-subtle sm:col-span-2">
              <span>Endpoint URL</span>
              <Input value={customUrl} onChange={(event) => setCustomUrl(event.target.value)} data-testid="agent-launchers-url" />
            </label>
          )}
          <label className="block space-y-1 text-ui-sm text-foreground-subtle sm:col-span-2">
            <span>Model</span>
            {selected && selected.models.length > 0 ? (
              <Select value={model} onValueChange={setModel}>
                <SelectTrigger data-testid="agent-launchers-model">
                  <SelectValue placeholder="Choose a model" />
                </SelectTrigger>
                <SelectContent>
                  {selected.models.map((entry) => (
                    <SelectItem key={entry} value={entry}>
                      {entry}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <Input value={model} placeholder="Model id as the server lists it" onChange={(event) => setModel(event.target.value)} data-testid="agent-launchers-model-input" />
            )}
          </label>
        </div>
        {loadError ? <p className="text-ui-sm text-destructive">{loadError}</p> : null}
        {list?.stateError ? <p className="text-ui-sm text-destructive">{list.stateError}</p> : null}
        <AgentLauncherEngineKeys
          keys={list?.agentKeys ?? []}
          busy={busy !== null}
          onCopy={(id) => void copyEngineAgentKey(id)}
          onRevoke={(id) => void revokeEngineAgentKey(id)}
        />
        <ul className="space-y-2">
          {(list?.targets ?? []).map((target) => (
            <AgentLauncherTargetRow
              key={target.id}
              target={target}
              protocol={protocol}
              ready={ready}
              busy={busy}
              restoreConfirm={restoreConfirm === target.id}
              preview={preview?.targetId === target.id ? preview : null}
              fit={fitOf(target)}
              onLaunch={() => void launch(target)}
              onSetup={() => void setUp(target)}
              onCheck={() => void check(target)}
              onRestore={(force) => void restore(target, force)}
              onCancelRestore={() => setRestoreConfirm(null)}
              onApply={() => void apply()}
              onCancelPreview={() => setPreview(null)}
            />
          ))}
        </ul>
        <AgentLauncherChecks
          list={list}
          protocol={protocol}
          ready={ready}
          busy={busy}
          onCheckAll={() => void checkAll()}
          onCopy={() => void copyMatrix()}
        />
      </div>
    </SettingsSubsection>
  );
}
