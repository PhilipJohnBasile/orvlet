// Settings → Media → Create → Text to motion (specs/motion-generation-row1454.md). The Host admits
// the user-placed model and generates the BVH; with no model placed the Host's message names the
// missing manifest and no generation is offered.
import { useState } from "react";
import type { GeneratedMotionBvh } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { useMotionGeneration } from "@/hooks/useMotionGeneration.js";
import { logger } from "@/logger.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";

function saveText(text: string, filename: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function MotionGenerationSettingsGroup() {
  const { availability, unavailable, generate } = useMotionGeneration();
  const [prompt, setPrompt] = useState("");
  const [duration, setDuration] = useState("2");
  const [result, setResult] = useState<GeneratedMotionBvh | null>(null);
  const [busy, setBusy] = useState(false);

  if (unavailable) return null;

  const run = async () => {
    setBusy(true);
    try {
      setResult(await generate(prompt.trim(), Number(duration)));
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      logger.warn("[motion-generation] generation failed", { error: message });
      toast(message, { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSubsection
      title="Text to motion"
      description="Generate a skeletal animation (BVH and glTF) from a prompt with a licensed text-to-motion model you place on this Mac. Orvlet downloads nothing."
    >
      {availability ? (
        <div className="space-y-3 px-4 py-3" data-testid="settings-motion-generation">
          {availability.state === "ready" ? (
            <>
              <p className="text-ui-base text-foreground">
                <span className="font-medium">{availability.modelName}</span>
                <span className="text-foreground-subtle"> — {availability.license}</span>
              </p>
              <p className="text-ui-sm text-foreground-subtle">
                {availability.generatedBy === "runtime"
                  ? "Runs the model's own program from its folder on this Mac."
                  : "Test fixture engine: scripted curves, not a learned model."}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  aria-label="Motion prompt"
                  placeholder="a person waving"
                  value={prompt}
                  onChange={(event) => setPrompt(event.target.value)}
                  className="max-w-sm"
                />
                <Input
                  aria-label="Duration in seconds"
                  inputMode="decimal"
                  value={duration}
                  onChange={(event) => setDuration(event.target.value)}
                  className="w-24"
                />
                <Button type="button" variant="outline" disabled={busy || !prompt.trim()} onClick={() => void run()}>
                  Generate BVH
                </Button>
              </div>
              {result ? (
                <div className="space-y-2">
                  <p className="text-ui-sm text-foreground-subtle">
                    {result.jointCount} joints, {result.frameCount} frames at {result.fps} fps, from {result.modelName} ({result.license}).
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" variant="outline" size="sm" onClick={() => saveText(result.bvh, "motion.bvh", "text/plain")}>
                      Save BVH
                    </Button>
                    <Button type="button" variant="outline" size="sm" onClick={() => saveText(result.gltf, "motion.gltf", "model/gltf+json")}>
                      Save glTF
                    </Button>
                  </div>
                  <textarea
                    aria-label="Generated BVH"
                    readOnly
                    value={result.bvh}
                    rows={8}
                    className="w-full rounded-md border border-input-border bg-input px-3 py-2 font-mono text-ui-sm text-foreground"
                  />
                </div>
              ) : null}
            </>
          ) : (
            <p className="text-ui-base text-foreground-subtle" data-testid="settings-motion-generation-missing">
              {availability.message}
            </p>
          )}
        </div>
      ) : null}
    </SettingsSubsection>
  );
}
