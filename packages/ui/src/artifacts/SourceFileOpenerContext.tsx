import { createContext, useContext, type ReactNode } from "react";
import type { FileCodeViewerSource } from "@/lib/codeViewer.js";
interface SourceOwner { workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string; taskId: string | null }
interface SourceOpener { canOpen(source: FileCodeViewerSource, taskId: string): boolean; open(source: FileCodeViewerSource, taskId: string): void }
const Context = createContext<SourceOpener | null>(null);
export function SourceFileOpenerProvider(props: SourceOwner & { onOpen?: (source: FileCodeViewerSource) => void; children: ReactNode }) {
  const canOpen = (source: FileCodeViewerSource, taskId: string) => Boolean(props.onOpen && props.taskId === taskId &&
    (props.workspaceIdentity?.trim() || props.workspacePath) === (source.workspaceIdentity?.trim() || source.workspacePath) &&
    props.workspacePath === source.workspacePath && props.remoteSessionId === source.workspaceRemoteSessionId);
  return <Context.Provider value={{ canOpen, open(source, taskId) { if (canOpen(source, taskId)) props.onOpen?.(source); } }}>{props.children}</Context.Provider>;
}
export function useSourceFileOpener() { return useContext(Context); }
