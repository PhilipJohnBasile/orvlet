// Align-transcript handler for SessionPane (extracted from
// SessionPane.tsx, row 3494). The memo only forwards the platform
// alignment request; no pane state is written.
import { useMemo } from "react";
import {
  transcriptAlignmentFileMessage,
  type TranscriptAlignmentFileResult,
} from "@orvlet/shared";
import { toast } from "@/components/ui/toast.js";

export interface SessionPaneAlignTranscriptInput {
  alignTranscriptFile: (() => Promise<TranscriptAlignmentFileResult>) | undefined;
  remoteSessionId: string | null | undefined;
}

export function useSessionPaneAlignTranscript({
  alignTranscriptFile,
  remoteSessionId,
}: SessionPaneAlignTranscriptInput) {
  const alignTranscript = useMemo(
    () =>
      alignTranscriptFile
        ? () => {
            if (remoteSessionId) {
              toast("Transcript alignment runs on this Mac; open a local task.");
              return;
            }
            void alignTranscriptFile()
              .then((result) => {
                const message = transcriptAlignmentFileMessage(result);
                if (message) toast(message, result.ok ? undefined : { variant: "warning" });
              })
              .catch((error: unknown) =>
                toast(
                  `The transcript could not be aligned: ${error instanceof Error ? error.message : String(error)}`,
                  { variant: "warning" },
                ),
              );
          }
        : undefined,
    [alignTranscriptFile, remoteSessionId],
  );
  return { alignTranscript };
}
