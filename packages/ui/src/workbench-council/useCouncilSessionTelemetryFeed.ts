// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Live active-session hook feeding PromptCacheTimelineSummary (#3407) and
 * CodingAgentTurnTelemetry[] (#3428) from workspace-scoped Orvlet Agent debug rounds and
 * persisted session messages (specs/council-r7-seat2-live-desktop-wiring.md).
 *
 * Strictly browser-safe: zero @orvlet/services or @orvlet/server imports.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { OrvletMessageWithParts, SessionDebugSnapshot } from "@orvlet/shared";
import type { ConversationTopicWireCandidate } from "@orvlet/shared/orvlet-protocol-v4";
import type {
  PromptCacheInspectionOptions,
  PromptCacheTimelineSummary,
} from "@orvlet/shared/workbench/prompt-cache-inspector";
import type {
  CodingAgentTurnTelemetry,
  HarnessToolSurfacePresetId,
} from "@orvlet/shared/cli-and-ops/harness-presets-and-telemetry";
import { useOptionalServices } from "../hooks/useServices.js";
import { useOptionalBaseWorkspaceServices } from "../hooks/useWorkspaceServices.js";
import { useRemoteWorkspaceSessionStore } from "../store/remoteWorkspaceSessionStore.js";
import {
  buildHarnessTelemetryTurnsFromSessionData,
  buildPromptCacheSummaryFromSessionData,
  resolveLatestSessionModelId,
} from "./councilSessionTelemetryProjection.js";
import type { WorkbenchWorkspaceScope } from "./workbenchCouncilTypes.js";

export {
  buildHarnessTelemetryTurnsFromSessionData,
  buildPromptCacheSummaryFromSessionData,
  resolveLatestSessionModelId,
} from "./councilSessionTelemetryProjection.js";

const POLL_MS = 10_000;

function shouldRefreshForConversationFrame(
  wire: ConversationTopicWireCandidate,
  activeSessionId: string,
): boolean {
  if (wire.topic !== `conversation/${activeSessionId}`) return false;
  if (wire.kind === "complete" && wire.frame && typeof wire.frame === "object") {
    const inner = wire.frame as { delta?: { op?: unknown } };
    if (inner.delta?.op === "row.delta") return false;
  }
  return true;
}

export interface CouncilSessionTelemetryFeedResult {
  readonly promptCacheSummary?: PromptCacheTimelineSummary;
  readonly telemetryTurns?: readonly CodingAgentTurnTelemetry[];
  readonly latestModelId?: string;
}

export function useCouncilSessionTelemetryFeed(options: {
  readonly workspace: WorkbenchWorkspaceScope;
  readonly activeSessionId?: string | null;
  readonly presetId?: HarnessToolSurfacePresetId;
  readonly fallbackModelId?: string;
  readonly promptCacheOptions?: PromptCacheInspectionOptions;
  readonly enabled?: boolean;
}): CouncilSessionTelemetryFeedResult {
  const workspacePath = options.workspace.workspacePath.trim();
  const workspaceIdentity = options.workspace.workspaceIdentity?.trim() || undefined;
  const activeSessionId = options.activeSessionId?.trim() || undefined;
  const enabled = (options.enabled ?? true) && Boolean(workspacePath) && Boolean(activeSessionId);

  const contextServices = useOptionalServices();
  const baseServices = useOptionalBaseWorkspaceServices();
  const remoteAgentService = useRemoteWorkspaceSessionStore((state) => {
    if (!workspaceIdentity) return null;
    const remoteSessionId = state.sessionIdByWorkspaceIdentity[workspaceIdentity];
    return remoteSessionId ? (state.sessionsById[remoteSessionId]?.services?.orvletAgentService ?? null) : null;
  });

  // Strict remote workspace isolation: remote identities never fall back to Local Host agent service.
  const orvletAgentService = workspaceIdentity
    ? remoteAgentService
    : (baseServices?.orvletAgentService ?? contextServices?.orvletAgentService ?? null);

  const [debugSnapshot, setDebugSnapshot] = useState<SessionDebugSnapshot | null>(null);
  const [messages, setMessages] = useState<readonly OrvletMessageWithParts[]>([]);
  const aliveRef = useRef(true);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    aliveRef.current = true;
    const readDebug = orvletAgentService?.readSessionDebug?.bind(orvletAgentService);
    const readMessages = orvletAgentService?.readSessionMessages?.bind(orvletAgentService);
    if (!enabled || !activeSessionId || (typeof readDebug !== "function" && typeof readMessages !== "function")) {
      setDebugSnapshot(null);
      setMessages([]);
      return () => {
        aliveRef.current = false;
      };
    }

    const workspaceTarget = {
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
    };
    const target = {
      ...workspaceTarget,
      sessionId: activeSessionId,
    };

    let refreshInFlight = false;
    let refreshPending = false;

    const refresh = async () => {
      if (refreshInFlight) {
        refreshPending = true;
        return;
      }
      refreshInFlight = true;
      const seq = ++requestSeqRef.current;
      try {
        const [debugResult, messageResult] = await Promise.all([
          typeof readDebug === "function" ? readDebug(target).catch(() => null) : Promise.resolve(null),
          typeof readMessages === "function" ? readMessages(target).catch(() => null) : Promise.resolve(null),
        ]);
        if (!aliveRef.current || seq !== requestSeqRef.current) return;
        if (debugResult) setDebugSnapshot(debugResult);
        if (messageResult) setMessages(messageResult);
      } catch {
        // Keep last observed session telemetry on transient read errors.
      } finally {
        refreshInFlight = false;
        if (refreshPending && aliveRef.current) {
          refreshPending = false;
          void refresh();
        }
      }
    };

    void refresh();
    const timer = setInterval(() => void refresh(), POLL_MS);

    let frameDisposable: { dispose?: () => void } | undefined;
    const onDynamicConversationFrame =
      orvletAgentService?.onDynamicConversationFrame?.bind(orvletAgentService);
    if (typeof onDynamicConversationFrame === "function") {
      try {
        const conversationEvent = onDynamicConversationFrame(workspaceTarget);
        if (typeof conversationEvent === "function") {
          frameDisposable = conversationEvent((wire) => {
            if (shouldRefreshForConversationFrame(wire, activeSessionId)) {
              void refresh();
            }
          });
        }
      } catch {
        // Ignore optional conversation frame subscription failures.
      }
    }

    return () => {
      aliveRef.current = false;
      clearInterval(timer);
      frameDisposable?.dispose?.();
    };
  }, [enabled, orvletAgentService, workspacePath, workspaceIdentity, activeSessionId]);

  const rounds = debugSnapshot?.rounds ?? [];
  const networkEntries = debugSnapshot?.networkEntries ?? [];
  const latestModelId = useMemo(
    () => resolveLatestSessionModelId(messages, networkEntries),
    [messages, networkEntries],
  );
  const promptCacheSummary = useMemo(
    () =>
      buildPromptCacheSummaryFromSessionData({
        rounds,
        messages,
        options: options.promptCacheOptions,
      }),
    [rounds, messages, options.promptCacheOptions],
  );
  const telemetryTurns = useMemo(() => {
    const built = buildHarnessTelemetryTurnsFromSessionData({
      rounds,
      networkEntries,
      messages,
      presetId: options.presetId ?? "structured-tools",
      fallbackModelId: options.fallbackModelId ?? latestModelId,
    });
    return built.length > 0 ? built : undefined;
  }, [rounds, networkEntries, messages, options.presetId, options.fallbackModelId, latestModelId]);

  return {
    ...(promptCacheSummary ? { promptCacheSummary } : {}),
    ...(telemetryTurns ? { telemetryTurns } : {}),
    ...(latestModelId ? { latestModelId } : {}),
  };
}
