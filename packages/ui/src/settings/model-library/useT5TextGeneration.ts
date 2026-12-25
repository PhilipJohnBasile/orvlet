import { useCallback, useEffect, useRef, useState } from "react";
import type { IProviderSettingsService } from "@orvlet/services";
import {
  orvletT5GenerationRequestSchema,
  orvletT5GenerationResultSchema,
  type OrvletT5GenerationRequest,
  type OrvletT5GenerationResult,
} from "@orvlet/shared/orvlet-engine-t5-tasks";

type Service = Pick<
  IProviderSettingsService,
  "generateOrvletEngineT5Text" | "cancelOrvletEngineT5Generation"
>;
type Input = Omit<OrvletT5GenerationRequest, "requestId">;
type Run = { id: string; owner: Service; context?: string; stopped: boolean };
const message = (error: unknown) =>
  error instanceof Error ? error.message : "Text generation could not finish. Try again.";

/** Transient view state; correlation and execution remain with the existing Host and engine. */
export function useT5TextGeneration(service: Service, selectedModel?: string) {
  const [phase, setPhase] = useState<"idle" | "generating" | "stopping">("idle");
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [result, setResult] = useState<OrvletT5GenerationResult | null>(null);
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
        void service.cancelOrvletEngineT5Generation(run.id).catch(() => {
          /* Closed views receive no late update. */
        });
      }
    };
  }, [service, selectedModel]);
  const generate = useCallback(
    async (input: Input) => {
      if (active.current || owner.current !== service || context.current !== selectedModel) return;
      if (input.model !== selectedModel) {
        setError("Choose the current T5 checkpoint before generating.");
        return;
      }
      const request = orvletT5GenerationRequestSchema.safeParse({
        ...input,
        requestId: crypto.randomUUID(),
      });
      if (!request.success) {
        setError(
          request.error.issues[0]?.message ?? "Check the original T5 checkpoint, task and text.",
        );
        return;
      }
      const run: Run = {
        id: request.data.requestId,
        owner: service,
        context: selectedModel,
        stopped: false,
      };
      active.current = run;
      setPhase("generating");
      setError(null);
      setNote(null);
      setResult(null);
      const current = () =>
        active.current === run &&
        owner.current === service &&
        context.current === selectedModel &&
        !run.stopped;
      try {
        const response = orvletT5GenerationResultSchema.parse(
          await service.generateOrvletEngineT5Text(request.data),
        );
        if (!current()) return;
        if (
          response.requestId !== run.id ||
          response.model !== request.data.model ||
          response.task !== (request.data.task ?? null)
        )
          throw new Error("The generated response belongs to a different request.");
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
      const confirmed = await service.cancelOrvletEngineT5Generation(run.id);
      if (active.current === run && owner.current === service)
        setNote(
          confirmed
            ? "Text generation stopped."
            : "Response stopped. No active engine request remained to cancel.",
        );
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
  return { phase, busy: phase !== "idle", error, note, result, generate, stop, clear };
}
