import { useCallback, useEffect, useRef, useState } from "react";
import type { IProviderSettingsService } from "@orvlet/services";
import {
  orvletRelevanceRequestSchema,
  orvletRelevanceResultSchema,
  type OrvletRelevanceRequest,
  type OrvletRelevanceResult,
} from "@orvlet/shared/orvlet-engine-relevance";

type Service = Pick<
  IProviderSettingsService,
  "rankOrvletEngineDocuments" | "cancelOrvletEngineDocumentRanking"
>;
type Run = { id: string; owner: Service; context?: string; stopped: boolean };
const message = (error: unknown) =>
  error instanceof Error ? error.message : "Ranking could not finish. Try again.";

/** Transient panel state; the Host owns correlation and the native engine owns execution. */
export function useRelevance(service: Service, selectedModel?: string) {
  const [phase, setPhase] = useState<"idle" | "ranking" | "stopping">("idle");
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [result, setResult] = useState<OrvletRelevanceResult | null>(null);
  const active = useRef<Run | null>(null);
  const owner = useRef(service);
  owner.current = service;
  const context = useRef(selectedModel);
  context.current = selectedModel;

  useEffect(() => {
    setPhase("idle");
    setError(null);
    setNote(null);
    setResult(null);
    return () => {
      const run = active.current;
      if (run?.owner === service && run.context === selectedModel) {
        active.current = null;
        run.stopped = true;
        void service.cancelOrvletEngineDocumentRanking(run.id).catch(() => {
          /* The panel is closed; no late UI update. */
        });
      }
    };
  }, [service, selectedModel]);

  const rank = useCallback(
    async (input: Omit<OrvletRelevanceRequest, "requestId">) => {
      if (active.current || owner.current !== service) return;
      const request = orvletRelevanceRequestSchema.safeParse({
        ...input,
        requestId: crypto.randomUUID(),
      });
      if (!request.success) {
        setError(request.error.issues[0]?.message ?? "Check the query and documents.");
        return;
      }
      const run: Run = {
        id: request.data.requestId,
        owner: service,
        context: selectedModel,
        stopped: false,
      };
      active.current = run;
      setPhase("ranking");
      setError(null);
      setNote(null);
      setResult(null);
      const current = () =>
        active.current === run &&
        owner.current === service &&
        context.current === selectedModel &&
        !run.stopped;
      try {
        const response = orvletRelevanceResultSchema.parse(
          await service.rankOrvletEngineDocuments(request.data),
        );
        if (!current()) return;
        if (response.requestId !== run.id || response.model !== request.data.model)
          throw new Error("The ranking response belongs to a different request.");
        setResult(response);
      } catch (failure) {
        if (current()) setError(message(failure));
      } finally {
        if (current()) {
          active.current = null;
          setPhase("idle");
        }
      }
    },
    [service, selectedModel],
  );

  const stop = useCallback(async () => {
    const run = active.current;
    if (!run || run.stopped || run.owner !== service || owner.current !== service) return;
    run.stopped = true;
    setPhase("stopping");
    setResult(null);
    try {
      await service.cancelOrvletEngineDocumentRanking(run.id);
      if (active.current === run && owner.current === service) setNote("Ranking stopped.");
    } catch (failure) {
      if (active.current === run && owner.current === service)
        setError(
          `The response was stopped, but the engine could not confirm cancellation. ${message(failure)}`,
        );
    } finally {
      if (active.current === run && owner.current === service) {
        active.current = null;
        setPhase("idle");
      }
    }
  }, [service]);

  const clear = useCallback(() => {
    if (!active.current) {
      setError(null);
      setNote(null);
      setResult(null);
    }
  }, []);
  return { phase, busy: phase !== "idle", error, note, result, rank, stop, clear };
}
