/**
 * Train → Run only while I am away (specs/model-studio-background-row2809.md, row 2809): a running fine-tune
 * pauses when the Mac is used and resumes from its exact-state checkpoint after it has been idle.
 */
import { useCallback, useEffect, useState } from "react";
import type { BackgroundTrainingView } from "@orvlet/shared";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import type { TrainCall } from "./trainCall.js";

export function TrainStudioBackground({ call }: { call: TrainCall }) {
  const [view, setView] = useState<BackgroundTrainingView | undefined>();
  const [seconds, setSeconds] = useState("");
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    const result = await call({ op: "getBackgroundTraining" });
    if (result.backgroundTraining) setView(result.backgroundTraining);
  }, [call]);
  useEffect(() => {
    void refresh().catch(() => undefined);
    const timer = setInterval(() => void refresh().catch(() => undefined), 3000);
    return () => clearInterval(timer);
  }, [refresh]);
  if (!view) return null;
  const save = async (idleOnly: boolean, idleSeconds: number) => {
    setError(null);
    try {
      const result = await call({ op: "setBackgroundTraining", settings: { idleOnly, idleSeconds } });
      if (!result.ok) throw new Error(result.error ?? "The setting was not saved.");
      if (result.backgroundTraining) setView(result.backgroundTraining);
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    }
  };
  return (
    <div className="space-y-1" data-testid="train-background" data-idle-only={view.idleOnly} data-user-active={view.userActive}>
      <label className="flex flex-wrap items-center gap-2 text-ui-sm text-foreground">
        <Checkbox checked={view.idleOnly} aria-label="Run training only while I am away" onCheckedChange={(value) => void save(value === true, view.idleSeconds)} />
        Run training only while I am away
        <span className="text-ui-xs text-foreground-subtle">(pauses when you use the Mac, resumes after</span>
        <Input
          value={seconds || String(view.idleSeconds)}
          aria-label="Idle seconds before training resumes"
          className="h-7 w-16"
          inputMode="numeric"
          onChange={(event) => setSeconds(event.target.value)}
          onBlur={() => {
            const value = Number(seconds);
            if (seconds && Number.isInteger(value)) void save(view.idleOnly, value);
            setSeconds("");
          }}
        />
        <span className="text-ui-xs text-foreground-subtle">s idle)</span>
      </label>
      {view.idleOnly ? (
        <p className="text-ui-xs text-foreground-subtle" data-testid="train-background-state">
          {view.userActive ? "You are using the Mac: training is paused." : "The Mac is idle: training may run."}
          {view.idleNow !== undefined ? ` Idle for ${view.idleNow} s.` : ""}
        </p>
      ) : null}
      {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
    </div>
  );
}
