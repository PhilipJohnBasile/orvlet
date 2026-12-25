// Ring group state for Settings (specs/orvlet-engine-distributed-thunderbolt-v153-row-1187.md,
// "Ring groups in Settings"): reads Main's projection through IPlatformService, follows its change
// events and sends validated commands. Reading never starts a rank.
import { useCallback, useEffect, useState } from "react";
import type { MlxRingCommand, MlxRingCommandResult, MlxRingState } from "@orvlet/shared/orvlet-engine-mlx-ring";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";

export interface MlxRingGroupController {
  supported: boolean;
  state: MlxRingState | null;
  busy: boolean;
  /** Sends one command; resolves with Main's result, or null when the call itself failed. */
  run(command: MlxRingCommand): Promise<MlxRingCommandResult | null>;
  selectFile?: () => Promise<string | null>;
  selectDirectory?: () => Promise<string | null>;
}

export function useMlxRingGroup(): MlxRingGroupController {
  const platform = useOptionalPlatform();
  const read = platform?.getMlxRingState;
  const send = platform?.runMlxRingCommand;
  const subscribe = platform?.onMlxRingStateChanged;
  const [state, setState] = useState<MlxRingState | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!read) return;
    let disposed = false;
    void read()
      .then((next) => {
        if (!disposed) setState(next);
      })
      .catch((error: unknown) => logger.warn("[ModelLibrary] Reading the ring group state failed", error));
    const dispose = subscribe?.((next) => {
      if (!disposed) setState(next);
    });
    return () => {
      disposed = true;
      dispose?.();
    };
  }, [read, subscribe]);

  const run = useCallback(
    async (command: MlxRingCommand) => {
      if (!send) return null;
      setBusy(true);
      try {
        const result = await send(command);
        setState(result.state);
        return result;
      } catch (error) {
        logger.warn("[ModelLibrary] A ring group command failed", { type: command.type, error });
        return null;
      } finally {
        setBusy(false);
      }
    },
    [send],
  );

  return {
    supported: Boolean(read && send),
    state,
    busy,
    run,
    ...(platform?.selectFile ? { selectFile: () => platform.selectFile() } : {}),
    ...(platform?.selectDirectory ? { selectDirectory: () => platform.selectDirectory() } : {}),
  };
}
