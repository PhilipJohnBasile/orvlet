// Open web UI for a running managed engine (specs/managed-engine-installs-row-1631.md, operation 6).
// Main opens only its own running engine's loopback address; the renderer sends the engine id only.
import { useState } from "react";
import { ExternalLinkIcon } from "lucide-react";
import type { ManagedEngineStatus } from "@orvlet/shared/managed-engine-installs";
import { Button } from "@/components/ui/button.js";
import { plainManagedEngineError, type ManagedEnginesController } from "./useManagedEngines.js";

export function ManagedEngineWebUiButton({
  controller,
  engine,
  onError,
}: {
  controller: ManagedEnginesController;
  engine: ManagedEngineStatus;
  onError: (message: string | null) => void;
}) {
  const [busy, setBusy] = useState(false);
  if (engine.engine === "mistralrs" || engine.engine === "ollama" || engine.engine === "omlx" || engine.engine === "rapid-mlx" || engine.engine === "mtplx" || engine.engine === "mlx-serve" || engine.engine === "vllm-metal" || engine.engine === "sglang" || engine.engine === "mlx-lm" || engine.server.state !== "running" || !controller.api.openWebUi) return null;
  const open = async () => {
    setBusy(true);
    onError(null);
    try {
      await controller.api.openWebUi?.({ engine: engine.engine });
    } catch (reason) {
      onError(plainManagedEngineError(reason));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={busy}
      data-testid={`managed-engine-web-ui-${engine.engine}`}
      onClick={() => void open()}
    >
      <ExternalLinkIcon data-icon="inline-start" aria-hidden="true" />
      Open web UI
    </Button>
  );
}
