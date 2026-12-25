// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3148: area picker and JSON export for the custom theme editor (Settings > Appearance > Color theme).
// Pick an area: the next click anywhere in the app is captured (nothing underneath is activated) and the color
// tokens that paint that area are listed; choosing one writes it into the editor's JSON for editing.
import { useCallback, useEffect, useState } from "react";
import { Download, Pipette } from "lucide-react";
import type { ThemeAppearance } from "@orvlet/shared/color-themes";
import { Button } from "@/components/ui/button.js";
import { exportThemeJson, inspectElementColors, themeJsonWithToken, type InspectedColor } from "@/lib/themeInspector.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";

export function ThemeInspectorControls({
  draftText,
  appearance,
  onDraftChange,
}: {
  draftText: string;
  appearance: ThemeAppearance;
  onDraftChange: (text: string) => void;
}) {
  const platform = usePlatform();
  const [picking, setPicking] = useState(false);
  const [result, setResult] = useState<{ label: string; colors: InspectedColor[] } | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    if (!picking) return undefined;
    let highlighted: HTMLElement | null = null;
    const clear = () => {
      if (highlighted) highlighted.style.outline = "";
      highlighted = null;
    };
    const isInside = (target: EventTarget | null) => target instanceof Element && target.closest("[data-theme-inspector]") !== null;
    const onMove = (event: MouseEvent) => {
      if (isInside(event.target) || !(event.target instanceof HTMLElement)) return;
      clear();
      highlighted = event.target;
      highlighted.style.outline = "2px solid var(--color-ring, #0a84ff)";
    };
    const onClick = (event: MouseEvent) => {
      if (isInside(event.target) || !(event.target instanceof HTMLElement)) return;
      event.preventDefault();
      event.stopPropagation();
      const target = event.target;
      clear();
      const label = target.getAttribute("aria-label") || target.getAttribute("data-testid") || target.tagName.toLowerCase();
      setResult({ label, colors: inspectElementColors(target) });
      setPicking(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPicking(false);
    };
    document.addEventListener("mousemove", onMove, true);
    document.addEventListener("click", onClick, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      clear();
      document.removeEventListener("mousemove", onMove, true);
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [picking]);

  const exportJson = useCallback(async () => {
    setStatus(null);
    const body = exportThemeJson(draftText);
    if (body === null) {
      setStatus("Fix the theme JSON before exporting it.");
      return;
    }
    if (!platform.saveFile) {
      setStatus("Saving files needs the desktop app.");
      return;
    }
    try {
      const bytes = new TextEncoder().encode(body);
      const saved = await platform.saveFile({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, suggestedName: "orvlet-theme.json" });
      setStatus(saved.canceled ? "Export cancelled." : saved.success ? `Theme exported${saved.path ? ` to ${saved.path}` : ""}.` : (saved.error ?? "The theme could not be exported."));
    } catch (error) {
      logger.warn("[appearance] theme export failed", error);
      setStatus(error instanceof Error ? error.message : String(error));
    }
  }, [draftText, platform]);

  return (
    <div data-theme-inspector="" className="flex flex-col gap-2" data-testid="settings-theme-inspector">
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant={picking ? "default" : "outline"} data-testid="settings-theme-inspector-pick" onClick={() => setPicking((value) => !value)}>
          <Pipette className="size-4" />
          {picking ? "Click an area (Esc cancels)" : "Pick an area…"}
        </Button>
        <Button type="button" size="sm" variant="outline" data-testid="settings-custom-theme-export" onClick={() => void exportJson()}>
          <Download className="size-4" />
          Export theme JSON…
        </Button>
      </div>
      {status ? <p className="text-ui-sm text-foreground-subtle" data-testid="settings-theme-export-status">{status}</p> : null}
      {result ? (
        <div className="flex flex-col gap-1 rounded-md border border-border p-2 text-ui-sm" data-testid="settings-theme-inspector-result">
          <span className="text-foreground-subtle">Colors of {result.label}</span>
          {result.colors.map((color) => (
            <div key={color.role} className="flex flex-wrap items-center gap-2" data-testid="settings-theme-inspector-color" data-role={color.role}>
              <span className="w-20 capitalize text-foreground-subtle">{color.role}</span>
              <span className="font-mono">{color.value}</span>
              {color.tokens.length === 0 ? <span className="text-foreground-subtlest">no matching token</span> : null}
              {color.tokens.slice(0, 6).map((token) => (
                <button
                  key={token}
                  type="button"
                  data-testid="settings-theme-inspector-token"
                  data-token={token}
                  className="rounded border border-border px-1.5 py-0.5 font-mono hover:bg-surface-hover"
                  onClick={() => onDraftChange(themeJsonWithToken(draftText, appearance, token, color.value))}
                >
                  {token}
                </button>
              ))}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
