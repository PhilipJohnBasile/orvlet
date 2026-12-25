import { useCallback, useEffect, useRef, useState } from "react";
import type { IProviderSettingsService } from "@orvlet/services";
import {
  orvletTextPredictionRequestSchema,
  orvletTextPredictionResultSchema,
  type OrvletTextPredictionRequest,
  type OrvletTextPredictionResult,
} from "@orvlet/shared/orvlet-engine-bert-tasks";

type Service = Pick<
  IProviderSettingsService,
  "predictOrvletEngineText" | "cancelOrvletEngineTextPrediction"
>;
type Input =
  | Omit<Extract<OrvletTextPredictionRequest, { task: "detect-replaced" }>, "requestId">
  | Omit<Extract<OrvletTextPredictionRequest, { task: "classify" }>, "requestId">
  | Omit<Extract<OrvletTextPredictionRequest, { task: "fill-mask" }>, "requestId">
  | Omit<Extract<OrvletTextPredictionRequest, { task: "next-sentence" }>, "requestId">;
type Run = { id: string; owner: Service; context?: string; stopped: boolean };
const message = (error: unknown) =>
  error instanceof Error ? error.message : "Prediction could not finish. Try again.";

/** Transient view state; correlation and execution remain with the existing Host and engine. */
export function useTextPrediction(service: Service, selectedModel?: string) {
  const [phase, setPhase] = useState<"idle" | "predicting" | "stopping">("idle");
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [result, setResult] = useState<OrvletTextPredictionResult | null>(null);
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
        void service.cancelOrvletEngineTextPrediction(run.id).catch(() => {
          /* Closed views receive no late update. */
        });
      }
    };
  }, [service, selectedModel]);
  const predict = useCallback(
    async (input: Input) => {
      if (active.current || owner.current !== service) return;
      const request = orvletTextPredictionRequestSchema.safeParse({
        ...input,
        requestId: crypto.randomUUID(),
      });
      if (!request.success) {
        setError(request.error.issues[0]?.message ?? "Check the prediction text.");
        return;
      }
      const run: Run = {
        id: request.data.requestId,
        owner: service,
        context: selectedModel,
        stopped: false,
      };
      active.current = run;
      setPhase("predicting");
      setError(null);
      setNote(null);
      setResult(null);
      const current = () =>
        active.current === run &&
        owner.current === service &&
        context.current === selectedModel &&
        !run.stopped;
      try {
        const response = orvletTextPredictionResultSchema.parse(
          await service.predictOrvletEngineText(request.data),
        );
        if (!current()) return;
        if (
          response.requestId !== run.id ||
          response.model !== request.data.model ||
          response.task !== request.data.task
        )
          throw new Error("The prediction response belongs to a different request.");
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
      await service.cancelOrvletEngineTextPrediction(run.id);
      if (active.current === run && owner.current === service) setNote("Prediction stopped.");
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
  return { phase, busy: phase !== "idle", error, note, result, predict, stop, clear };
}
