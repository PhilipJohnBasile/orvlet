// Checks an answer's references through the Host of the task's workspace (specs/citation-check.md).
// Keeps only the last result in memory; nothing is retried on its own.
import { useCallback, useEffect, useRef, useState } from "react";
import type { CitationCheckResult } from "@orvlet/shared/citation-check";
import type { IOrvletAgentService } from "@orvlet/services";
import { logger } from "@/logger.js";

export interface CitationCheckTarget {
  taskId: string;
  messageId?: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

export interface CitationCheckState {
  result: CitationCheckResult | null;
  error: string | null;
  loading: boolean;
  check(): void;
}

function errorText(error: unknown): string {
  const text = (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/u, "");
  return /Method not found/u.test(text) ? "This host cannot check references." : text;
}

export function useCitationCheck(
  service: Pick<IOrvletAgentService, "checkCitations"> | null | undefined,
  target: CitationCheckTarget | null,
  answerText: string,
): CitationCheckState {
  const [state, setState] = useState<{ result: CitationCheckResult | null; error: string | null; loading: boolean; scope?: { key: string; service: typeof service } }>({
    result: null,
    error: null,
    loading: false,
  });
  const seq = useRef(0);
  const taskId = target?.taskId ?? "";
  const workspacePath = target?.workspacePath ?? "";
  const workspaceIdentity = target?.workspaceIdentity?.trim() || undefined;
  const remoteSessionId = target?.remoteSessionId;
  const messageId = target?.messageId;
  const key = JSON.stringify([taskId, workspacePath, workspaceIdentity, remoteSessionId, messageId, answerText]);
  const identity = useRef({ key, service });
  if (identity.current.key !== key || identity.current.service !== service) {
    identity.current = { key, service };
    seq.current++;
  }
  useEffect(() => {
    setState({ result: null, error: null, loading: false });
    return () => { seq.current++; };
  }, [key, service]);
  const check = useCallback(() => {
    if (!taskId || !workspacePath || !answerText.trim()) return;
    if (!service?.checkCitations) {
      setState({ result: null, error: "This host cannot check references.", loading: false, scope: { key, service } });
      return;
    }
    const current = ++seq.current;
    setState((previous) => ({ ...previous, loading: true, error: null, scope: { key, service } }));
    service
      .checkCitations({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        sessionId: taskId,
        ...(messageId ? { messageId } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
        answerText,
      })
      .then(
        (result) => {
          if (current === seq.current) setState({ result, error: null, loading: false, scope: { key, service } });
        },
        (error: unknown) => {
          if (current !== seq.current) return;
          // Counts only: no paths or answer text in the log.
          logger.warn("[citation-check] the check failed", { taskId });
          setState({ result: null, error: errorText(error), loading: false, scope: { key, service } });
        },
      );
  }, [answerText, service, taskId, workspaceIdentity, workspacePath, remoteSessionId, messageId, key]);
  return state.scope?.key === key && state.scope.service === service
    ? { result: state.result, error: state.error, loading: state.loading, check }
    : { result: null, error: null, loading: false, check };
}
