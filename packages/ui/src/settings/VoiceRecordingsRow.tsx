import { Copy, Trash2, Clock } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";

import type { VoiceRecentDictation } from "@orvlet/shared";

/**
 * Settings → Voice → Recent dictations (specs/voice-input.md): the final text of the last dictations,
 * which Main keeps in memory only. Copy puts one back on the clipboard to paste again.
 */
export function VoiceRecordingsSubsection({
  recordings = [],
  onClear,
}: {
  recordings?: VoiceRecentDictation[];
  onClear: () => void;
}) {
  const handleCopy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast("Dictation transcript copied to clipboard.");
    } catch {
      toast("Could not copy to clipboard.", { variant: "warning" });
    }
  };

  return (
    <SettingsSubsection
      title="Recent dictations"
      description="The text of your last dictations, kept in memory until Orvlet quits. Audio is never kept, and nothing is written to disk or sent to a server."
    >
      <div className="space-y-2 p-4" data-testid="settings-voice-recent-recordings">
        {recordings.length > 0 ? (
          <div className="space-y-2">
            <div className="flex justify-end pb-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onClear}
                className="gap-1.5 text-ui-sm text-foreground-subtle hover:text-foreground"
                aria-label="Clear recent dictation history"
              >
                <Trash2 className="size-3.5" />
                <span>Clear history</span>
              </Button>
            </div>
            <div className="divide-y divide-line rounded-lg border border-line bg-panel">
              {recordings.map((item) => (
                <div key={item.id} className="flex items-start justify-between gap-4 p-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-1.5 text-ui-sm text-foreground-subtle">
                      <Clock className="size-3" />
                      <span>{new Date(item.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
                      {item.durationSeconds ? <span>· {Math.round(item.durationSeconds)}s</span> : null}
                    </div>
                    <p className="line-clamp-2 text-ui-base text-foreground font-mono select-text">{item.text}</p>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void handleCopy(item.text)}
                    aria-label="Copy transcript"
                    className="shrink-0"
                  >
                    <Copy className="size-3.5" />
                    <span>Copy</span>
                  </Button>
                </div>
              ))}
            </div>
          </div>
        ) : (
          <p className="py-2 text-ui-base text-foreground-subtle">
            No dictations since Orvlet started.
          </p>
        )}
      </div>
    </SettingsSubsection>
  );
}
