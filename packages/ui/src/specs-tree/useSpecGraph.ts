// Specs tree (specs/spec-graph.md): reads the Local Host's spec graph of the open project. The Host
// reads the files; this hook keeps only the last answer and drops late answers for another project.
import { useCallback, useEffect, useRef, useState } from "react";
import type { ISpecGraphService } from "@orvlet/services";
import type { SpecGraphResult, SpecGraphWorkspaceRef } from "@orvlet/shared/spec-graph-view";

export type SpecGraphLoadState =
  | { status: "loading" }
  | { status: "ready"; result: SpecGraphResult }
  | { status: "error"; message: string };

export interface UseSpecGraph {
  state: SpecGraphLoadState;
  reload(): void;
}

export function useSpecGraph(service: ISpecGraphService | null, workspace: SpecGraphWorkspaceRef | null): UseSpecGraph {
  const [state, setState] = useState<SpecGraphLoadState>({ status: "loading" });
  const epoch = useRef(0);
  const workspacePath = workspace?.workspacePath;
  const workspaceIdentity = workspace?.workspaceIdentity;
  const remoteSessionId = workspace?.remoteSessionId;

  const reload = useCallback(() => {
    const current = ++epoch.current;
    if (!service || !workspacePath) {
      setState({ status: "ready", result: { state: "unavailable", reason: "no-workspace", message: "" } });
      return;
    }
    setState({ status: "loading" });
    service
      .graph({
        workspace: {
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          ...(remoteSessionId ? { remoteSessionId } : {}),
        },
      })
      .then((result) => {
        if (current === epoch.current) setState({ status: "ready", result });
      })
      .catch((error: unknown) => {
        if (current === epoch.current) {
          setState({ status: "error", message: (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/u, "") });
        }
      });
  }, [remoteSessionId, service, workspaceIdentity, workspacePath]);

  useEffect(() => {
    reload();
    return () => {
      epoch.current += 1;
    };
  }, [reload]);

  return { state, reload };
}
