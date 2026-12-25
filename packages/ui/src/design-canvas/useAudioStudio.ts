// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The audio studio's one service path (specs/audio-studio.md, "Interface"): every request goes to
// the Host through the artifact service; requests run one at a time so an edit never races an
// export, and a long job carries a job id that Cancel names.
import { useCallback, useMemo, useRef, useState } from "react";
import type { AudioStudioRequest, AudioStudioResponse } from "@orvlet/shared/audio-studio";
import type { ArtifactSidePaneTab } from "@/artifacts/artifactSidePaneTab.js";
import { toast } from "@/components/ui/toast.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

export const studioJobId = () => `job-${Math.random().toString(16).slice(2, 10)}`;

export function useAudioStudio(tab: ArtifactSidePaneTab) {
  const { artifactService } = useWorkspaceServices(tab.workspacePath, tab.remoteSessionId, tab.workspaceIdentity);
  const scope = useMemo(
    () => ({ taskId: tab.taskId, workspacePath: tab.workspacePath, ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}) }),
    [tab.taskId, tab.workspacePath, tab.workspaceIdentity],
  );
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [activeJob, setActiveJob] = useState<string | null>(null);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const available = Boolean(artifactService?.audioStudio);

  /** Sends one request; failures become the visible message and a toast, and resolve to null. */
  const call = useCallback(
    <T extends AudioStudioResponse>(request: AudioStudioRequest, options: { quiet?: boolean } = {}): Promise<T | null> => {
      const jobId = "jobId" in request && typeof request.jobId === "string" ? request.jobId : null;
      const run = queue.current.then(async () => {
        if (!artifactService?.audioStudio) return null;
        setBusy(true);
        if (jobId) setActiveJob(jobId);
        try {
          const response = (await artifactService.audioStudio({ ...scope, request })) as T;
          setMessage("");
          return response;
        } catch (error) {
          const text = error instanceof Error ? error.message : String(error);
          setMessage(text);
          if (!options.quiet) toast(text, { variant: "warning" });
          return null;
        } finally {
          if (jobId) setActiveJob(null);
          setBusy(false);
        }
      });
      queue.current = run.catch(() => undefined);
      return run;
    },
    [artifactService, scope],
  );

  /** Cancel bypasses the queue: it must reach the Host while the job runs. */
  const cancel = useCallback(() => {
    if (!activeJob || !artifactService?.audioStudio) return;
    void artifactService.audioStudio({ ...scope, request: { kind: "cancel", jobId: activeJob } }).catch((error) => {
      logger.warn("[audio-studio] cancel failed", error);
    });
  }, [activeJob, artifactService, scope]);

  return { available, call, cancel, busy, message, setMessage, activeJob };
}

export type AudioStudioCalls = ReturnType<typeof useAudioStudio>;
