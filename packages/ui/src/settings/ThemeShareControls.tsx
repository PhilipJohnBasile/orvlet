// Theme share string controls for Settings → Appearance → Color theme (specs/themes.md, "Theme share
// string"). Copy encodes the editor's valid theme; Paste opens a field whose string is validated before
// it fills the editor. Nothing applies by itself and nothing leaves the device except the clipboard copy.
import { useState } from "react";
import { ClipboardPaste, Copy } from "lucide-react";
import { decodeThemeShareString, encodeThemeShareString } from "@orvlet/shared/color-theme-share";
import type { UserColorTheme, UserThemeParseResult } from "@orvlet/shared/color-themes";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import { logger } from "@/logger.js";

export function ThemeShareControls({
  parsed,
  onImport,
}: {
  /** The editor's current draft, parsed. */
  parsed: UserThemeParseResult;
  /** Receives a validated imported theme; the caller fills the editor for review. */
  onImport: (theme: UserColorTheme) => void;
}) {
  const [inputShown, setInputShown] = useState(false);
  const [input, setInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  const copy = async () => {
    setError(null);
    setStatus(null);
    if (!parsed.ok) {
      setError(`Fix the theme before sharing it: ${parsed.error}`);
      return;
    }
    const encoded = encodeThemeShareString(parsed.theme);
    if (!encoded.ok) {
      setError(encoded.error);
      return;
    }
    try {
      await navigator.clipboard.writeText(encoded.text);
      setStatus("Theme share string copied.");
    } catch (copyError) {
      logger.warn("[appearance] could not copy the theme share string", copyError);
      setError("The share string could not be copied to the clipboard.");
    }
  };

  const importString = () => {
    setStatus(null);
    const decoded = decodeThemeShareString(input);
    if (!decoded.ok) {
      setError(decoded.error);
      return;
    }
    setError(null);
    onImport(decoded.theme);
    setInput("");
    setInputShown(false);
    setStatus(`Imported "${decoded.theme.name}" into the editor. Review it, then Apply theme.`);
  };

  return (
    <div className="flex flex-col gap-2" data-testid="settings-custom-theme-share">
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" onClick={() => void copy()} data-testid="settings-custom-theme-share-copy">
          <Copy className="size-4" />
          Copy theme share string
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            setError(null);
            setStatus(null);
            setInputShown((shown) => !shown);
          }}
          data-testid="settings-custom-theme-share-paste"
        >
          <ClipboardPaste className="size-4" />
          Paste theme share string
        </Button>
      </div>
      {inputShown ? (
        <div className="flex flex-col gap-2" data-testid="settings-custom-theme-share-panel">
          <Textarea
            aria-label="Theme share string"
            data-testid="settings-custom-theme-share-input"
            className="min-h-16 font-mono text-ui-sm"
            placeholder="Paste a string that starts with orvlet-theme-v1."
            value={input}
            onChange={(event) => setInput(event.target.value)}
          />
          <div className="flex justify-end">
            <Button
              type="button"
              size="sm"
              disabled={input.trim().length === 0}
              onClick={importString}
              data-testid="settings-custom-theme-share-import"
            >
              Import share string
            </Button>
          </div>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="text-ui-base text-destructive" data-testid="settings-custom-theme-share-error">
          {error}
        </p>
      ) : null}
      {status ? (
        <p role="status" className="text-ui-sm text-foreground-subtle" data-testid="settings-custom-theme-share-status">
          {status}
        </p>
      ) : null}
    </div>
  );
}
