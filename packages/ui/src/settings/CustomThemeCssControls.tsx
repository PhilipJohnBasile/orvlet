// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Settings -> Appearance -> Custom CSS & Local Background controls (specs/themes.md, WS-2E).
 * Enforces local-only sandboxed CSS (<= 100 KB, no @import or remote URLs) and local raster images.
 */
import { useMemo, useRef, useState, type ChangeEvent } from "react";
import { ImageIcon, RotateCcw, TriangleAlert } from "lucide-react";
import type { AppearancePreferences } from "@orvlet/shared/appearance-preferences";
import {
  CUSTOM_THEME_BACKGROUND_MAX_BYTES,
  CUSTOM_THEME_CSS_MAX_BYTES,
  validateCustomThemeCss,
} from "@orvlet/shared/custom-theme-css";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import { applyThemeBackgroundDataUrl } from "@/lib/customThemeCssRuntime.js";

const ALLOWED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export function CustomThemeCssControls({
  preferences,
  onSave,
}: {
  preferences: AppearancePreferences;
  onSave: (patch: Partial<AppearancePreferences>) => void;
}) {
  const savedCss = preferences.customThemeCss ?? "";
  const [cssDraft, setCssDraft] = useState(savedCss);
  const [bgError, setBgError] = useState<string | null>(null);
  const [bgStatus, setBgStatus] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const validation = useMemo(() => {
    if (!cssDraft.trim()) return { ok: true as const, css: "", byteLength: 0 };
    return validateCustomThemeCss(cssDraft);
  }, [cssDraft]);

  const byteCount = useMemo(() => new TextEncoder().encode(cssDraft).byteLength, [cssDraft]);
  const dirty = cssDraft !== savedCss;

  const handleBackgroundFile = (event: ChangeEvent<HTMLInputElement>) => {
    setBgError(null);
    setBgStatus(null);
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (!ALLOWED_IMAGE_MIMES.has(file.type)) {
      setBgError("Choose a local PNG, JPEG, WebP, or GIF image (SVG is blocked).");
      return;
    }
    if (file.size > CUSTOM_THEME_BACKGROUND_MAX_BYTES) {
      setBgError("Background image exceeds the 16 MiB limit.");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = typeof reader.result === "string" ? reader.result : "";
      if (!applyThemeBackgroundDataUrl(dataUrl)) {
        setBgError("Could not apply that local background image.");
        return;
      }
      setBgStatus(`Applied local background: ${file.name}`);
    };
    reader.onerror = () => setBgError("Could not read the selected image file.");
    reader.readAsDataURL(file);
  };

  return (
    <div
      className="flex flex-col gap-3 border-t border-border px-1 py-3"
      data-testid="settings-custom-theme-css"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-ui-base font-medium text-foreground">
          Sandboxed custom CSS &amp; background
        </span>
        <span className="font-mono text-ui-xs text-foreground-subtlest">
          {byteCount.toLocaleString()} / {CUSTOM_THEME_CSS_MAX_BYTES.toLocaleString()} bytes
        </span>
      </div>
      <p className="text-ui-sm text-foreground-subtle">
        Local CSS overlay applied over your active theme. Remote URLs, <code>@import</code>,{" "}
        <code>expression()</code>, and SVG data URIs are statically blocked. Use{" "}
        <code>var(--theme-background-image)</code> to reference a verified local background image.
      </p>
      <Textarea
        aria-label="Custom theme CSS"
        data-testid="settings-custom-theme-css-input"
        className="min-h-28 font-mono text-ui-sm"
        placeholder={`:root {\n  /* Example: subtle rounded surfaces */\n  --radius: 0.75rem;\n}`}
        value={cssDraft}
        onChange={(event) => setCssDraft(event.target.value)}
      />
      {!validation.ok ? (
        <p
          role="alert"
          className="flex items-center gap-1.5 text-ui-sm text-destructive"
          data-testid="settings-custom-theme-css-error"
        >
          <TriangleAlert className="size-3.5 shrink-0" />
          {validation.error}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            className="hidden"
            data-testid="settings-custom-theme-bg-file"
            onChange={handleBackgroundFile}
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="settings-custom-theme-bg-pick"
            onClick={() => fileInputRef.current?.click()}
          >
            <ImageIcon className="size-3.5" />
            Choose local background…
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="settings-custom-theme-bg-clear"
            onClick={() => {
              applyThemeBackgroundDataUrl(undefined);
              setBgStatus(null);
              setBgError(null);
            }}
          >
            <RotateCcw className="size-3.5" />
            Clear background
          </Button>
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={!savedCss && !cssDraft}
            data-testid="settings-custom-theme-css-clear"
            onClick={() => {
              setCssDraft("");
              onSave({ customThemeCss: "" });
            }}
          >
            Clear CSS
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!validation.ok || !dirty}
            data-testid="settings-custom-theme-css-apply"
            onClick={() => {
              if (validation.ok) onSave({ customThemeCss: cssDraft });
            }}
          >
            Apply CSS
          </Button>
        </div>
      </div>
      {bgStatus ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="settings-custom-theme-bg-status">
          {bgStatus}
        </p>
      ) : null}
      {bgError ? (
        <p role="alert" className="text-ui-sm text-destructive" data-testid="settings-custom-theme-bg-error">
          {bgError}
        </p>
      ) : null}
    </div>
  );
}
