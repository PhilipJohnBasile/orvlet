/**
 * Settings → Media → Transcribe (specs/local-music-yue2.md, "Transcribe"): turns an audio file of the
 * active project into a reference transcript on a local music tool route that supports it. The Local
 * Host runs the tool; nothing leaves this Mac.
 */
import { useEffect, useState } from "react";
import type { IMediaCreationService } from "@orvlet/services";
import type { MediaWorkspaceRef } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { SettingsNoProjectNotice } from "@/settings/SettingsNoProjectNotice.js";

export function MediaTranscribeTab({ service, workspace }: { service: IMediaCreationService; workspace: MediaWorkspaceRef }) {
  const [routes, setRoutes] = useState<{ routeId: string; label: string }[] | null>(null);
  const [routeId, setRouteId] = useState("");
  const [audioPath, setAudioPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [transcript, setTranscript] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    service
      .listTranscribeRoutes({ workspace })
      .then((list) => {
        if (!live) return;
        setRoutes(list);
        setRouteId((current) => current || list[0]?.routeId || "");
      })
      .catch((error: unknown) => {
        logger.warn("media transcribe routes failed", error);
        if (live) setRoutes([]);
      });
    return () => {
      live = false;
    };
  }, [service, workspace]);

  if (routes === null) return <SettingsNoProjectNotice>Reading transcription routes…</SettingsNoProjectNotice>;
  if (routes.length === 0) {
    return (
      <SettingsNoProjectNotice testId="media-transcribe-none">
        No local music route offers transcription. Add `transcribe` to the note of a local music tool route that supports the transcribe command.
      </SettingsNoProjectNotice>
    );
  }
  const run = async (): Promise<void> => {
    setBusy(true);
    setMessage(null);
    setTranscript(null);
    try {
      const result = await service.transcribe({ workspace, routeId, audioPath: audioPath.trim() });
      if (result.ok) {
        setTranscript(result.text);
        setMessage(`Transcribed in ${result.seconds.toFixed(1)} s.`);
      } else setMessage(result.message);
    } catch (error) {
      setMessage((error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/u, ""));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingsGroupCard>
      <div className="px-4 py-3 text-ui-base font-medium text-foreground">Transcribe audio</div>
      <SettingsRow
        label="Route"
        description="Local tool that transcribes"
        control={
          <Select value={routeId} onValueChange={setRouteId}>
            <SelectTrigger data-testid="media-transcribe-route" aria-label="Transcription route">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {routes.map((route) => (
                <SelectItem key={route.routeId} value={route.routeId}>
                  {route.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      <SettingsRow
        label="Audio file"
        description="Path inside the project, for example .orvlet/media/<job>/song.wav"
        control={<Input value={audioPath} onChange={(event) => setAudioPath(event.target.value)} data-testid="media-transcribe-path" aria-label="Audio file path" />}
      />
      <SettingsRow
        label="Run"
        description="One local run; nothing is uploaded"
        control={
          <Button onClick={() => void run()} disabled={busy || audioPath.trim() === ""} data-testid="media-transcribe-run">
            {busy ? "Transcribing…" : "Transcribe"}
          </Button>
        }
      />
      {message ? <p className="border-t border-border px-4 py-3 text-ui-base text-foreground-subtle" data-testid="media-transcribe-message">{message}</p> : null}
      {transcript ? <pre className="max-h-80 overflow-auto border-t border-border px-4 py-3 text-ui-xs" data-testid="media-transcribe-output">{transcript}</pre> : null}
    </SettingsGroupCard>
  );
}
