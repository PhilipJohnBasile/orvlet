import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ShieldAlertIcon, SparklesIcon } from "lucide-react";
import type { ArtifactSummary } from "@orvlet/services";
import {
  LIVE_ARTIFACT_BRIDGE_CHANNEL,
  LIVE_ARTIFACT_LIMITS,
  type LiveArtifactCapability,
  type LiveArtifactDeclaration,
  type LiveArtifactDecision,
  type LiveArtifactRecord,
} from "@orvlet/shared/live-artifacts";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { parseModelPickerValue } from "@/lib/orvletSessionProjection.js";
import { logger } from "@/logger.js";
import { selectWorkspaceOrvletState, useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import type { ArtifactSidePaneTab } from "./artifactSidePaneTab.js";
import { ARTIFACT_WEBVIEW_PARTITION } from "./artifactWebview.js";
import { LiveArtifactBridgeHost, describeLiveArtifactCapability } from "./liveArtifactBridge.js";
import {
  LIVE_ARTIFACT_MODEL_QUERY_SOURCE,
  LIVE_ARTIFACT_MODEL_TIMEOUT_MS,
  buildLiveArtifactModelMessages,
  reportedLiveArtifactTokens,
} from "./liveArtifactModel.js";

interface PendingConsent {
  capability: LiveArtifactCapability;
  resolve: (decision: LiveArtifactDecision) => void;
}

const CAPABILITY_LABELS: Record<LiveArtifactCapability, string> = {
  state: "Keep data",
  model: "Ask the model",
  tools: "Call tools",
  downloads: "Save files",
};

function formatTokens(value: number): string {
  return value.toLocaleString("en-US");
}

/**
 * A live artifact (specs/live-artifacts.md): the sandboxed page, its consent prompts and the Page
 * permissions strip. Decisions, rules, budget and state are owned by the host's artifact service;
 * this view only holds the prompt that is open and the bridge's in-flight counters.
 */
export function LiveArtifactView(props: {
  tab: ArtifactSidePaneTab;
  summary: ArtifactSummary;
  declaration: LiveArtifactDeclaration;
  mountUrl: string;
}) {
  const { tab, summary, declaration, mountUrl } = props;
  const services = useWorkspaceServices(tab.workspacePath, tab.remoteSessionId, tab.workspaceIdentity);
  const artifactService = services.artifactService;
  const platform = useOptionalPlatform();
  const saveFileGuarded = platform?.saveFileGuarded;
  const mountUrlRef = useRef(mountUrl);
  mountUrlRef.current = mountUrl;
  const agent = services.orvletAgentService;
  const webviewRef = useRef<ElectronWebviewTag | null>(null);
  const [record, setRecord] = useState<LiveArtifactRecord | null>(null);
  const [consents, setConsents] = useState<PendingConsent[]>([]);
  const [activity, setActivity] = useState<string | null>(null);
  const [warning, setWarning] = useState<string[] | null>(null);
  const scope = useMemo(() => ({ taskId: tab.taskId, artifactId: summary.artifactId }), [summary.artifactId, tab.taskId]);
  const taskModelValue = useOrvletSessionStore((storeState) => {
    const options = selectWorkspaceOrvletState(storeState, tab.workspacePath, tab.workspaceIdentity)
      .taskConfigOptionsByTaskId[tab.taskId];
    const value = options?.find((option) => option.category === "model" && option.type === "select")?.currentValue;
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
  });

  const readRecord = useCallback(async () => {
    if (!artifactService) throw new Error("Artifacts are not available for this workspace");
    const next = await artifactService.readLiveArtifact(scope);
    setRecord(next);
    return next;
  }, [artifactService, scope]);

  useEffect(() => {
    void readRecord().catch((error: unknown) => logger.warn("[live-artifact] could not read its data", { error: String(error) }));
  }, [readRecord]);

  const setDecision = useCallback(
    async (capability: LiveArtifactCapability, decision: LiveArtifactDecision | null) => {
      if (!artifactService) return;
      setRecord(
        await artifactService.setLiveArtifactDecision({
          ...scope,
          capability,
          decision,
          // "Allowed" covers the tools this version declared (specs/live-artifacts.md, "Consent").
          ...(capability === "tools" ? { tools: [...declaration.tools] } : {}),
        }),
      );
    },
    [artifactService, declaration, scope],
  );

  const resolveTaskModel = useCallback(async () => {
    if (taskModelValue) return parseModelPickerValue(taskModelValue);
    const snapshot = await agent.readSession({
      workspacePath: tab.workspacePath,
      ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
      ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
      sessionId: tab.taskId,
      runtimePolicy: "start-if-needed",
    } as Parameters<typeof agent.readSession>[0]);
    const model = snapshot.settings.model.current ?? snapshot.session.model;
    if (!model) throw new Error("Choose a model for this task first");
    return model;
  }, [agent, tab.remoteSessionId, tab.taskId, tab.workspaceIdentity, tab.workspacePath, taskModelValue]);

  const bridge = useMemo(() => {
    if (!artifactService) return null;
    const post = (message: unknown) => {
      try {
        (webviewRef.current as unknown as { send?: (channel: string, json: string) => void })?.send?.(
          LIVE_ARTIFACT_BRIDGE_CHANNEL,
          JSON.stringify(message),
        );
      } catch (error) {
        logger.warn("[live-artifact] could not deliver a response", { error: String(error) });
      }
    };
    return new LiveArtifactBridgeHost({
      declaration,
      readRecord,
      requestConsent: (capability) =>
        new Promise<LiveArtifactDecision>((resolve) => {
          setConsents((current) => [
            ...current,
            {
              capability,
              resolve: (decision) => {
                void setDecision(capability, decision).finally(() => resolve(decision));
              },
            },
          ]);
        }),
      state: async (operation) => {
        const result = await artifactService.liveArtifactState({ ...scope, operation });
        if (result.ok && result.changed) void readRecord().catch(() => undefined);
        return result;
      },
      reserveModelTokens: async (tokens) => {
        const result = await artifactService.reserveLiveArtifactModelTokens({ ...scope, tokens });
        setRecord(result.record);
        return result;
      },
      settleModelTokens: async (reservedTokens, usedTokens) => {
        const next = await artifactService.settleLiveArtifactModelTokens({ ...scope, reservedTokens, usedTokens });
        setRecord(next);
        return next;
      },
      askModel: async ({ prompt, maxOutputTokens }) => {
        setActivity("Asking the task's model…");
        try {
          const selection = await resolveTaskModel();
          const result = await agent.generateWorkspaceText({
            workspacePath: tab.workspacePath,
            ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
            ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
            selection,
            messages: buildLiveArtifactModelMessages(prompt),
            querySource: LIVE_ARTIFACT_MODEL_QUERY_SOURCE,
            maxOutputTokens,
            requestTimeoutMs: LIVE_ARTIFACT_MODEL_TIMEOUT_MS,
          });
          const usedTokens = reportedLiveArtifactTokens(result.usage);
          return { text: result.text, ...(usedTokens !== undefined ? { usedTokens } : {}) };
        } finally {
          setActivity(null);
        }
      },
      callTool: async ({ name, arguments: args, allowedByArtifactRule }) => {
        if (!agent.callLiveArtifactTool) throw new Error("Tool calls from pages are not available in this window");
        setActivity(allowedByArtifactRule ? `Running ${name}…` : `Waiting for your approval in the task: ${name}`);
        try {
          return await agent.callLiveArtifactTool({
            workspacePath: tab.workspacePath,
            ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
            ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
            sessionId: tab.taskId,
            toolName: name,
            arguments: args,
            artifactTitle: summary.title,
            allowedByArtifactRule,
          } as Parameters<NonNullable<typeof agent.callLiveArtifactTool>>[0]);
        } finally {
          setActivity(null);
        }
      },
      ...(saveFileGuarded
        ? {
            saveDownload: async ({ name, bytes }: { name: string; bytes: Uint8Array }) => {
              const shownUrl = mountUrlRef.current;
              const result = await saveFileGuarded(
                { data: bytes.slice().buffer as ArrayBuffer, suggestedName: name },
                () => mountUrlRef.current === shownUrl,
              );
              if (result.success) return "saved" as const;
              if (result.canceled) return "cancelled" as const;
              if (result.error === "stale_scene" || result.error === "stale_owner") return "stale" as const;
              return "failed" as const;
            },
          }
        : {}),
      onUntrustedContentWarning: (signals) => setWarning(signals),
      post,
    });
  }, [agent, artifactService, declaration, readRecord, resolveTaskModel, saveFileGuarded, scope, setDecision, summary.title, tab.remoteSessionId, tab.taskId, tab.workspaceIdentity, tab.workspacePath]);

  useEffect(() => {
    const webview = webviewRef.current;
    if (!webview || !bridge) return;
    const onMessage = (event: Event) => {
      const ipc = event as ElectronWebviewIpcMessageEvent;
      if (ipc.channel !== LIVE_ARTIFACT_BRIDGE_CHANNEL) return;
      void bridge.receive(ipc.args[0]);
    };
    webview.addEventListener("ipc-message", onMessage);
    return () => {
      webview.removeEventListener("ipc-message", onMessage);
      bridge.dispose();
    };
  }, [bridge, mountUrl]);

  // A consent prompt still open when the view goes away counts as "not now": nothing is stored.
  useEffect(() => () => setConsents([]), [mountUrl]);

  const consent = consents[0] ?? null;
  const answerConsent = (decision: LiveArtifactDecision) => {
    if (!consent) return;
    setConsents((current) => current.slice(1));
    consent.resolve(decision);
  };

  const budget = record?.modelBudget ?? { limitTokens: LIVE_ARTIFACT_LIMITS.modelBudgetTokens, usedTokens: 0 };

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="live-artifact-view">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-3 py-1.5 text-ui-xs" data-testid="live-artifact-permissions">
        <span className="flex items-center gap-1 font-medium text-foreground">
          <SparklesIcon className="size-3.5" /> Page permissions
        </span>
        {declaration.capabilities.map((capability) => {
          const stored = record?.decisions[capability];
          // "On" for tools covers only the tools named when the user allowed it.
          const decision =
            capability === "tools" &&
            stored === "allowed" &&
            !declaration.tools.every((tool) => record?.toolsConsented?.includes(tool))
              ? undefined
              : stored;
          return (
            <span key={capability} className="flex items-center gap-1 text-muted-foreground" data-testid={`live-capability-${capability}`}>
              {CAPABILITY_LABELS[capability]}:{" "}
              {decision === "allowed" ? "On" : decision === "denied" ? "Off" : "Asks first"}
              {decision !== undefined ? (
                <button
                  type="button"
                  className="underline"
                  onClick={() => void setDecision(capability, decision === "allowed" ? "denied" : "allowed")}
                >
                  {decision === "allowed" ? "Turn off" : "Turn on"}
                </button>
              ) : null}
            </span>
          );
        })}
        {declaration.capabilities.includes("model") ? (
          <span className="flex items-center gap-1 text-muted-foreground" data-testid="live-model-budget">
            Model: {formatTokens(budget.usedTokens)} of {formatTokens(budget.limitTokens)} tokens used
            {budget.usedTokens > 0 && artifactService ? (
              <button
                type="button"
                className="underline"
                onClick={() => void artifactService.resetLiveArtifactModelUsage(scope).then(setRecord)}
              >
                Reset usage
              </button>
            ) : null}
          </span>
        ) : null}
        {declaration.capabilities.includes("state") && record ? (
          <span className="text-muted-foreground">
            Data: {record.stateKeyCount === 0 ? 0 : Math.max(1, Math.ceil(record.stateBytes / 1024))} of{" "}
            {LIVE_ARTIFACT_LIMITS.stateMaxBytes / 1024} KiB
          </span>
        ) : null}
        {declaration.capabilities.includes("tools") && record?.decisions.tools === "allowed"
          ? declaration.tools.map((tool) => (
              <label key={tool} className="flex items-center gap-1 text-muted-foreground">
                <Checkbox
                  checked={record.alwaysAllowTools.includes(tool)}
                  data-testid={`live-tool-rule-${tool}`}
                  onCheckedChange={(checked) =>
                    artifactService
                      ? void artifactService
                          .setLiveArtifactToolRule({ ...scope, toolName: tool, alwaysAllow: checked === true })
                          .then(setRecord)
                      : undefined
                  }
                />
                Always allow {tool} for this page
              </label>
            ))
          : null}
      </div>
      {consent ? (
        <div className="flex flex-wrap items-center gap-2 border-b border-border bg-muted/40 px-3 py-2" data-testid="live-artifact-consent">
          <p className="min-w-0 flex-1 text-ui-sm">
            <span className="font-medium">This page wants to: </span>
            {describeLiveArtifactCapability(consent.capability, declaration, budget.limitTokens)}
          </p>
          <Button size="xs" variant="outline" data-testid="live-consent-deny" onClick={() => answerConsent("denied")}>
            Don&apos;t allow
          </Button>
          <Button size="xs" data-testid="live-consent-allow" onClick={() => answerConsent("allowed")}>
            Allow
          </Button>
        </div>
      ) : null}
      {activity ? (
        <p className="border-b border-border px-3 py-1 text-ui-xs text-muted-foreground" data-testid="live-artifact-activity">
          {activity}
        </p>
      ) : null}
      {warning ? (
        <p className="flex items-center gap-1 border-b border-border px-3 py-1 text-ui-xs text-warning" data-testid="live-artifact-warning">
          <ShieldAlertIcon className="size-3.5" />
          A tool result sent to this page looks like a prompt-injection attempt ({warning.join(", ") || "unknown signals"}).
        </p>
      ) : null}
      <div className="relative min-h-0 flex-1">
        <webview
          key={mountUrl}
          ref={(element) => {
            webviewRef.current = element as unknown as ElectronWebviewTag | null;
          }}
          src={mountUrl}
          partition={ARTIFACT_WEBVIEW_PARTITION}
          className="h-full w-full bg-white"
          data-testid="artifact-webview"
        />
      </div>
    </div>
  );
}
