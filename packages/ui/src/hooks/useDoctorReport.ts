import { useCallback, useEffect, useRef, useState } from "react";
import type { DoctorReport } from "@orvlet/shared/session-diagnostics";
import { logger } from "@/logger.js";
import { useServices } from "./useServices.js";

export type DoctorReportState =
  | { readonly status: "idle" }
  | { readonly status: "running"; readonly previous?: DoctorReport }
  | { readonly status: "done"; readonly report: DoctorReport }
  | { readonly status: "unavailable" }
  | { readonly status: "failed"; readonly message: string };

/**
 * `/doctor` (specs/context-and-doctor.md): runs the Host's local checks when `enabled` turns on and
 * again on `run()`. The Host that runs this workspace's agent answers; nothing is uploaded.
 */
export function useDoctorReport({
  workspacePath,
  workspaceIdentity,
  enabled,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  enabled: boolean;
}) {
  const { systemService } = useServices();
  const [state, setState] = useState<DoctorReportState>({ status: "idle" });
  const requestRef = useRef(0);

  const run = useCallback(async () => {
    const request = ++requestRef.current;
    if (!systemService.runDoctorChecks) {
      setState({ status: "unavailable" });
      return;
    }
    setState((previous) => ({
      status: "running",
      ...(previous.status === "done" ? { previous: previous.report } : {}),
    }));
    try {
      const report = await systemService.runDoctorChecks({
        ...(workspacePath ? { workspacePath } : {}),
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
      });
      if (request === requestRef.current) setState({ status: "done", report });
    } catch (error) {
      logger.error("[useDoctorReport] Doctor checks failed", error);
      if (request === requestRef.current) {
        setState({ status: "failed", message: error instanceof Error ? error.message : String(error) });
      }
    }
  }, [systemService, workspaceIdentity, workspacePath]);

  useEffect(() => {
    if (!enabled) {
      requestRef.current += 1;
      setState({ status: "idle" });
      return;
    }
    void run();
  }, [enabled, run]);

  return { state, run };
}
