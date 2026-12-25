import { useCallback, useEffect, useRef, useState } from "react";
import type { IPlatformService } from "@orvlet/shared";
import {
  tensorParallelPromptResultSchema,
  tensorParallelStateSchema,
  type TensorParallelConfig,
  type TensorParallelPromptResult,
  type TensorParallelState,
} from "@orvlet/shared/tensor-parallel";

type Platform = Pick<IPlatformService, "getTensorParallelState" | "startTensorParallel" | "stopTensorParallel"
  | "sendTensorParallelPrompt" | "runTensorParallelBaseline">;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Row 1633's Settings group state (specs/orvlet-engine-distributed-tensor-parallel-row-1633.md,
 * "Settings surface"). Main owns the process; this hook reads its projection once a second while
 * the tab is shown and sends the person's explicit actions. It never starts anything by itself.
 */
export function useTensorParallel(platform: Platform | null | undefined, polling: boolean) {
  const [state, setState] = useState<TensorParallelState>();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"start" | "stop" | "prompt" | "baseline" | null>(null);
  const [answer, setAnswer] = useState<TensorParallelPromptResult>();
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  const read = useCallback(async () => {
    if (!platform?.getTensorParallelState) return;
    const next = tensorParallelStateSchema.parse(await platform.getTensorParallelState());
    if (mounted.current) setState(next);
  }, [platform]);

  useEffect(() => {
    if (!polling || !platform?.getTensorParallelState) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const poll = async () => {
      try { await read(); } catch (failure) { if (mounted.current) setError(message(failure)); }
      if (!stopped) timer = setTimeout(() => void poll(), 1_000);
    };
    void poll();
    return () => { stopped = true; clearTimeout(timer); };
  }, [polling, platform, read]);

  const act = useCallback(async (kind: "start" | "stop" | "baseline", run: () => Promise<TensorParallelState> | undefined) => {
    setBusy(kind); setError(null);
    try {
      const next = await run();
      if (next && mounted.current) setState(tensorParallelStateSchema.parse(next));
    } catch (failure) {
      if (mounted.current) setError(message(failure));
    } finally {
      if (mounted.current) setBusy(null);
    }
  }, []);

  return {
    available: Boolean(platform?.getTensorParallelState),
    state, error, busy, answer,
    start: (config: TensorParallelConfig) => act("start", () => platform?.startTensorParallel?.(config)),
    stop: () => act("stop", () => platform?.stopTensorParallel?.()),
    runBaseline: (config: TensorParallelConfig) => act("baseline", () => platform?.runTensorParallelBaseline?.(config)),
    sendPrompt: async (prompt: string, maxTokens: number) => {
      if (!platform?.sendTensorParallelPrompt) return;
      setBusy("prompt"); setError(null); setAnswer(undefined);
      try {
        const result = tensorParallelPromptResultSchema.parse(await platform.sendTensorParallelPrompt({ prompt, maxTokens }));
        if (mounted.current) setAnswer(result);
        await read().catch(() => undefined);
      } catch (failure) {
        if (mounted.current) setError(message(failure));
      } finally {
        if (mounted.current) setBusy(null);
      }
    },
  };
}
