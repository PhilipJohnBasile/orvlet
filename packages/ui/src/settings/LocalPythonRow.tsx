/**
 * Settings → Voice: the local speech Python row (specs/local-speech-routes.md, "Desktop"), split
 * from LocalSpeechRows.tsx. Choosing the executable only saves its path; nothing is installed.
 */
import { Button } from "@/components/ui/button.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

/** The Python with mlx-audio: an executable file chosen with the system picker. */
export function LocalPythonRow({ path, onChange }: { path: string | undefined; onChange(path: string): Promise<void> }) {
  const platform = useOptionalPlatform();
  if (!platform?.selectFile) return null;
  const choose = async () => {
    const selected = await platform.selectFile();
    if (selected) await onChange(selected);
  };
  return (
    <SettingsRow
      label="Python"
      description="A Python with mlx-audio installed (and misaki[en] with the en_core_web_sm spaCy model for Kokoro), for example a venv's bin/python. Orvlet installs nothing into it."
      controlLayout="wide"
      control={
        <div className="flex min-w-0 items-center justify-end gap-3">
          <span className="min-w-0 truncate text-ui-base text-foreground-subtle" title={path} data-testid="settings-local-speech-python-path">
            {path ?? "Not chosen"}
          </span>
          <Button type="button" size="lg" variant="outline" data-testid="settings-local-speech-python" onClick={() => void choose()}>
            Choose…
          </Button>
        </div>
      }
    />
  );
}
