// Settings → Model library → Engine builds (specs/agent-built-inference-engines.md, "Local Host
// service, window and agent tool"): reads the Local Host's engine-build runs and sends the user's
// explicit commands. The Host owns every run; this hook keeps only the last views it read. While an
// evaluation runs it re-reads that run every few seconds (a local Host call, never a network one).
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  EngineBuildHostRequest,
  EngineBuildHostResult,
  EngineBuildRunSummaryView,
  EngineBuildRunView,
} from "@orvlet/shared/engine-builds-host";
import { useOptionalServices } from "@/hooks/useServices.js";

const EVALUATION_REFRESH_MS = 3_000;

export function engineBuildErrorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/u, "");
}

export function useEngineBuilds() {
  const service = useOptionalServices()?.engineBuildHostService ?? null;
  const [runs, setRuns] = useState<EngineBuildRunSummaryView[]>([]);
  const [availability, setAvailability] = useState<{ available: boolean; reason?: string } | null>(null);
  const [run, setRun] = useState<EngineBuildRunView | null>(null);
  const [chat, setChat] = useState<{ text: string; finishReason: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const selectedRunId = useRef<string | null>(null);

  const call = useCallback(
    async (request: EngineBuildHostRequest): Promise<EngineBuildHostResult | null> => {
      if (!service) {
        setError("Engine builds are not available in this window.");
        return null;
      }
      return service.handle(request);
    },
    [service],
  );

  const reloadRuns = useCallback(async () => {
    try {
      const result = await call({ op: "listRuns" });
      if (result?.op !== "listRuns") return;
      setRuns(result.runs);
      setAvailability({ available: result.available, ...(result.reason ? { reason: result.reason } : {}) });
    } catch (caught) {
      setError(engineBuildErrorText(caught));
    }
  }, [call]);

  const act = useCallback(
    async (label: string, request: EngineBuildHostRequest) => {
      setBusy(label);
      setError(null);
      try {
        const result = await call(request);
        if (result && "run" in result) {
          selectedRunId.current = result.run.runId;
          setRun(result.run);
          if (result.op === "chat") setChat({ text: result.text, finishReason: result.finishReason });
        }
        await reloadRuns();
        return result;
      } catch (caught) {
        setError(engineBuildErrorText(caught));
        return null;
      } finally {
        setBusy(null);
      }
    },
    [call, reloadRuns],
  );

  const openRun = useCallback((runId: string) => act("open", { op: "getRun", runId }), [act]);

  useEffect(() => {
    void reloadRuns();
  }, [reloadRuns]);

  // While an evaluation runs, re-read its run so the attempt's outcome appears without a click.
  const evaluating = run?.evaluating !== undefined;
  useEffect(() => {
    if (!evaluating || !service) return;
    const timer = setInterval(() => {
      const runId = selectedRunId.current;
      if (!runId) return;
      void service.handle({ op: "getRun", runId }).then(
        (result) => {
          if ("run" in result && result.run.runId === selectedRunId.current) setRun(result.run);
        },
        () => {},
      );
    }, EVALUATION_REFRESH_MS);
    return () => clearInterval(timer);
  }, [evaluating, service]);

  return { available: Boolean(service), availability, runs, run, chat, busy, error, act, openRun, reloadRuns };
}
