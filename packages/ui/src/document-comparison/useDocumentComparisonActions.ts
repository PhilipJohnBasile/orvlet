import { useLayoutEffect, useRef } from "react";
import { isLocalAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";
import type { IPlatformService } from "@orvlet/shared";
import {
  renderDocumentComparisonCsv,
  renderDocumentComparisonMarkdown,
  type DocumentComparisonRow,
} from "@orvlet/shared/document-comparison";
import type { IDocumentComparisonService } from "@orvlet/services";
import type { ArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";
import { toast } from "@/components/ui/toast.js";

interface DocumentComparisonTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

export function useDocumentComparisonActions(params: {
  columns: string[];
  rows: DocumentComparisonRow[];
  platform: IPlatformService | null;
  service?: IDocumentComparisonService;
  target: DocumentComparisonTarget;
  taskId: string | null;
  artifactOpener: ArtifactOpener | null;
}) {
  const latest = useRef(params);
  latest.current = params;
  const chooserGeneration = useRef(0);
  const mounted = useRef(false);
  const workspaceKey = params.target.workspaceIdentity?.trim() || params.target.workspacePath;
  useLayoutEffect(() => {
    mounted.current = true;
    chooserGeneration.current += 1;
    return () => {
      mounted.current = false;
      chooserGeneration.current += 1;
    };
  }, [params.platform, params.artifactOpener, params.taskId, params.target.workspacePath, workspaceKey, params.target.remoteSessionId]);
  const openSavedArtifact = async () => {
    const current = latest.current;
    if (!mounted.current || !current.platform || !current.taskId || !current.artifactOpener?.available || !isLocalAuthoringTarget(current.target)) return;
    const admitted = {
      generation: ++chooserGeneration.current,
      platform: current.platform,
      selectFile: current.platform.selectFile,
      artifactOpener: current.artifactOpener,
      open: current.artifactOpener.open,
      taskId: current.taskId,
      workspacePath: current.target.workspacePath,
      workspaceKey: current.target.workspaceIdentity?.trim() || current.target.workspacePath,
      remoteSessionId: current.target.remoteSessionId,
    };
    const stillCurrent = () => {
      const latestParams = latest.current;
      if (!latestParams.platform || !latestParams.artifactOpener) return false;
      return mounted.current && chooserGeneration.current === admitted.generation &&
        latestParams.platform === admitted.platform && latestParams.platform.selectFile === admitted.selectFile &&
        latestParams.artifactOpener === admitted.artifactOpener && latestParams.artifactOpener.available &&
        latestParams.artifactOpener.open === admitted.open && latestParams.taskId === admitted.taskId &&
        latestParams.target.workspacePath === admitted.workspacePath &&
        (latestParams.target.workspaceIdentity?.trim() || latestParams.target.workspacePath) === admitted.workspaceKey &&
        latestParams.target.remoteSessionId === admitted.remoteSessionId && isLocalAuthoringTarget(latestParams.target);
    };
    try {
      const path = await admitted.selectFile.call(admitted.platform);
      if (!path || !stillCurrent()) return;
      if (!path.toLowerCase().endsWith(".md")) throw new Error("Choose a saved Markdown comparison.");
      admitted.open.call(admitted.artifactOpener, { kind: "file", path, title: "Document comparison" }, { taskId: admitted.taskId });
    } catch {
      if (stillCurrent()) toast("The saved comparison could not be opened.", { variant: "warning" });
    }
  };
  const exportCsv = async () => {
    if (!params.platform?.saveFile || params.rows.length === 0) return;
    try {
      const csv = renderDocumentComparisonCsv(params.columns, params.rows);
      const bytes = new TextEncoder().encode(csv);
      const result = await params.platform.saveFile({
        data: bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        ) as ArrayBuffer,
        suggestedName: "document-comparison.csv",
      });
      if (result.canceled) return;
      if (!result.success) throw new Error("save failed");
      toast("Exported the comparison as CSV.");
    } catch {
      toast("The CSV could not be saved.", { variant: "warning" });
    }
  };

  const copyMarkdown = async () => {
    try {
      const markdown = renderDocumentComparisonMarkdown(params.columns, params.rows);
      if (params.platform?.writeClipboardText) {
        await params.platform.writeClipboardText(markdown);
      } else {
        await navigator.clipboard.writeText(markdown);
      }
      toast("Copied the comparison as Markdown.");
    } catch {
      toast("The Markdown could not be copied.", { variant: "warning" });
    }
  };

  const openArtifact = async () => {
    if (
      !params.service ||
      !params.taskId ||
      !params.artifactOpener?.available ||
      params.rows.length === 0
    )
      return;
    try {
      const artifact = await params.service.saveTable({
        ...params.target,
        taskId: params.taskId,
        columns: params.columns,
        rows: params.rows,
      });
      params.artifactOpener.open(
        { kind: "file", path: artifact.path, title: artifact.title },
        { taskId: params.taskId },
      );
      toast("Opened the comparison artifact.");
    } catch {
      toast("The comparison artifact could not be saved.", { variant: "warning" });
    }
  };

  return { exportCsv, copyMarkdown, openArtifact, openSavedArtifact };
}
