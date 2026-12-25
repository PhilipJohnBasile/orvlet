// Tweaks panel under a design prototype (specs/design-mode.md, row 2891): the controls the agent declared in the prototype change the
// canvas instantly through CSS variables in the guest page, with no model call. Keep writes the values into the file through the
// reviewed workspace file write; Reset removes the live values.
import { useCallback, useEffect, useMemo, useState } from "react";
import { CheckIcon, RotateCcwIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import type { ArtifactSidePaneTab } from "@/artifacts/artifactSidePaneTab.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { recordSharedDesignRevision } from "./designShare.js";
import {
  applyTweaksToHtml,
  buildTweakApplyScript,
  buildTweakResetScript,
  defaultTweakValues,
  parseTweakManifest,
  tweakCssValue,
  type TweakControl,
  type TweakValue,
} from "./designTweaks.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

type Guest = HTMLElement & { executeJavaScript?: (code: string) => Promise<unknown> };

function runInGuest(webview: Guest | null, code: string) {
  // executeJavaScript throws before the guest's dom-ready; dom-ready applies the values again.
  try {
    void Promise.resolve(webview?.executeJavaScript?.(code)).catch(() => undefined);
  } catch {
    // The guest is not ready or is gone.
  }
}

export function DesignTweaksPanel(props: {
  tab: ArtifactSidePaneTab;
  path: string;
  entryText: string | null;
  webviewRef: { current: HTMLElement | null };
  mountUrl: string | null | undefined;
}) {
  const { tab, path, entryText, webviewRef, mountUrl } = props;
  const controls = useMemo<TweakControl[]>(() => (entryText ? parseTweakManifest(entryText) : []), [entryText]);
  const [values, setValues] = useState<Record<string, TweakValue>>({});
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const resolution = useWorkspaceServicesResolution(tab.workspacePath, tab.remoteSessionId ?? null, tab.workspaceIdentity ?? null);
  const files = resolution.services.fileService;

  // A new version of the file brings its own defaults.
  useEffect(() => {
    setValues(defaultTweakValues(controls));
    setTouched(false);
  }, [controls]);

  useEffect(() => {
    const webview = webviewRef.current as Guest | null;
    if (!webview || controls.length === 0 || !touched) return;
    const apply = () => runInGuest(webview, buildTweakApplyScript(controls, values));
    apply();
    webview.addEventListener("dom-ready", apply);
    return () => webview.removeEventListener("dom-ready", apply);
  }, [controls, mountUrl, touched, values, webviewRef]);

  const change = useCallback((id: string, value: TweakValue) => {
    setValues((current) => ({ ...current, [id]: value }));
    setTouched(true);
  }, []);
  const reset = useCallback(() => {
    runInGuest(webviewRef.current as Guest | null, buildTweakResetScript(controls));
    setValues(defaultTweakValues(controls));
    setTouched(false);
  }, [controls, webviewRef]);
  const keep = useCallback(async () => {
    if (!files) return;
    setBusy(true);
    try {
      const request = { workspaceRoot: tab.workspacePath, path: path.startsWith("/") ? path : `${tab.workspacePath.replace(/\/+$/u, "")}/${path}` };
      const current = await files.readWorkspaceTextFile(request);
      if (current.status !== "ok") throw new Error(current.message);
      const next = applyTweaksToHtml(current.content, controls, values);
      if (next === current.content) {
        toast("These values are already in the design");
        return;
      }
      const saved = await files.writeWorkspaceTextFile({ ...request, content: next, expectedSha256: current.version.sha256 });
      if (saved.status !== "saved") throw new Error("The prototype changed while you were adjusting it. Adjust again to keep the values.");
      void recordSharedDesignRevision(files, tab.workspacePath, request.path, "tweaks");
      setTouched(false);
      toast("Kept the adjustments in the design");
    } catch (error) {
      logger.warn("[design-tweaks] keeping the adjustments failed", { error: error instanceof Error ? error.message : "unknown" });
      toast(error instanceof Error ? error.message : "Could not keep the adjustments.", { variant: "warning" });
    } finally {
      setBusy(false);
    }
  }, [controls, files, path, tab.workspacePath, values]);

  if (controls.length === 0) return null;
  return (
    <section className="space-y-1 rounded-md border border-border p-2" data-testid="design-tweaks" aria-label="Tweaks">
      <div className="flex items-center gap-2 text-ui-sm">
        <span className="font-medium text-foreground">Tweaks</span>
        <Button size="xs" variant="outline" className="ml-auto" disabled={!touched || busy} data-testid="design-tweaks-reset" onClick={reset}>
          <RotateCcwIcon className="size-3.5" aria-hidden="true" />
          Reset
        </Button>
        <Button size="xs" disabled={!touched || busy || !files} data-testid="design-tweaks-keep" onClick={() => void keep()}>
          <CheckIcon className="size-3.5" aria-hidden="true" />
          Keep
        </Button>
      </div>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-x-4 gap-y-1">
        {controls.map((control) => {
          const value = values[control.id] ?? control.default;
          const shown = tweakCssValue(control, value) ?? String(control.default);
          return (
            <label key={control.id} className="flex items-center gap-2 text-ui-sm text-foreground" data-testid={`design-tweak-${control.id}`}>
              <span className="w-28 shrink-0 truncate">{control.label}</span>
              {control.type === "color" ? (
                <input type="color" aria-label={control.label} value={String(shown).slice(0, 7)} onChange={(event) => change(control.id, event.target.value)} className="h-6 w-10" data-testid={`design-tweak-input-${control.id}`} />
              ) : control.type === "range" ? (
                <input type="range" aria-label={control.label} min={control.min} max={control.max} step={control.step} value={Number(value)} onChange={(event) => change(control.id, Number(event.target.value))} className="min-w-0 flex-1" data-testid={`design-tweak-input-${control.id}`} />
              ) : (
                <Select value={String(value)} onValueChange={(nextValue) => change(control.id, nextValue)}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label={control.label} data-testid={`design-tweak-input-${control.id}`}>
<SelectValue />
</SelectTrigger>
<SelectContent>
                  {control.options.map((option) => (
                    <SelectItem value={option} key={option}>{option}</SelectItem>
                  ))}
                </SelectContent>
</Select>
              )}
              <span className="w-14 shrink-0 text-right text-foreground-subtle" data-testid={`design-tweak-value-${control.id}`}>{shown}</span>
            </label>
          );
        })}
      </div>
    </section>
  );
}
