// "Add input" on the design canvas (specs/design-mode.md, row 2894): attach images and DOCX/PPTX/XLSX files through the platform file
// dialog and send the agent one design request that names them.
import { useEffect, useRef, useState } from "react";
import { PaperclipIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import type { ArtifactSidePaneTab } from "@/artifacts/artifactSidePaneTab.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useReviewComments } from "@/hooks/useReviewComments.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { isWebElementContextAddToChatEvent, WEB_ELEMENT_CONTEXT_ADD_TO_CHAT_EVENT } from "@/lib/webElementContext.js";
import { buildDesignInputRequest, toDesignCaptureInput, toDesignInput, type DesignInput } from "./designInputRequest.js";

export function DesignInputsButton({ tab, target }: { tab: ArtifactSidePaneTab; target: string | null }) {
  const platform = usePlatform();
  const resolution = useWorkspaceServicesResolution(tab.workspacePath, tab.remoteSessionId ?? null, tab.workspaceIdentity ?? null);
  const remoteSessionId = resolution.remoteSessionId ?? tab.remoteSessionId;
  const comments = useReviewComments({
    taskId: tab.taskId,
    workspacePath: tab.workspacePath,
    ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
    ...(remoteSessionId ? { remoteSessionId } : {}),
  });
  const [inputs, setInputs] = useState<DesignInput[]>([]);
  const [note, setNote] = useState("");
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const [capturing, setCapturing] = useState(false);
  const captureCount = useRef(0);
  const addPaths = (paths: string[]) => {
    const next: DesignInput[] = [];
    let skipped = 0;
    for (const path of paths) {
      const input = toDesignInput(path, tab.workspacePath);
      if (input) next.push(input);
      else skipped += 1;
    }
    if (skipped > 0) toast(`${skipped} file${skipped === 1 ? "" : "s"} skipped: use images, DOCX, PPTX or XLSX.`, { variant: "warning" });
    if (next.length > 0) setInputs((current) => [...current, ...next.filter((entry) => !current.some((known) => known.path === entry.path))]);
  };

  // Drop files onto the canvas: Electron exposes the path through platform.getPathForFile.
  useEffect(() => {
    const canvas = document.querySelector('[data-testid="design-canvas"]');
    if (!canvas) return undefined;
    const hasFiles = (event: Event) => Array.from((event as DragEvent).dataTransfer?.types ?? []).includes("Files");
    const onOver = (event: Event) => {
      if (hasFiles(event)) event.preventDefault();
    };
    const onDrop = (event: Event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      const files = Array.from((event as DragEvent).dataTransfer?.files ?? []);
      const paths = files.map((file) => platform.getPathForFile?.(file)?.trim() ?? "").filter(Boolean);
      if (paths.length === 0) {
        toast("The dropped files could not be read.", { variant: "warning" });
        return;
      }
      setOpen(true);
      addPaths(paths);
    };
    canvas.addEventListener("dragover", onOver);
    canvas.addEventListener("drop", onDrop);
    return () => {
      canvas.removeEventListener("dragover", onOver);
      canvas.removeEventListener("drop", onDrop);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [platform, tab.workspacePath]);

  // Capture from browser pane: while armed, an element picked in the Browser pane (Pick element) is attached as text.
  useEffect(() => {
    if (!capturing) return undefined;
    const onPicked = (event: Event) => {
      if (!isWebElementContextAddToChatEvent(event)) return;
      const detail = event.detail;
      event.preventDefault();
      captureCount.current += 1;
      setInputs((current) => [...current, toDesignCaptureInput(detail, captureCount.current)]);
      setCapturing(false);
      toast("Captured the element from the Browser pane");
    };
    window.addEventListener(WEB_ELEMENT_CONTEXT_ADD_TO_CHAT_EVENT, onPicked);
    return () => window.removeEventListener(WEB_ELEMENT_CONTEXT_ADD_TO_CHAT_EVENT, onPicked);
  }, [capturing]);

  const pick = async () => {
    try {
      const paths = platform.selectFiles ? await platform.selectFiles() : [await platform.selectFile()].filter((value): value is string => Boolean(value));
      addPaths(paths);
    } catch (error) {
      logger.warn("[design-inputs] choosing files failed", { error: error instanceof Error ? error.message : "unknown" });
      toast("The files could not be chosen.", { variant: "warning" });
    }
  };
  const send = async () => {
    if (busy || inputs.length === 0) return;
    setBusy(true);
    try {
      const sent = await comments.sendPrompt(buildDesignInputRequest(inputs, target, note), []);
      if (sent.ok) {
        toast("Sent the inputs to the agent");
        setInputs([]);
        setNote("");
        setOpen(false);
      } else toast(sent.reason || "The request could not be sent.", { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Button size="xs" variant="outline" data-testid="design-inputs-open" onClick={() => setOpen((value) => !value)}>
        <PaperclipIcon className="size-3.5" aria-hidden="true" /> Add input
      </Button>
      {open ? (
        <div className="flex w-full flex-wrap items-center gap-2 text-ui-sm" data-testid="design-inputs-panel">
          <Button size="xs" variant="outline" data-testid="design-inputs-pick" onClick={() => void pick()}>
            Choose files
          </Button>
          <Button size="xs" variant="outline" data-testid="design-inputs-capture" aria-pressed={capturing} onClick={() => setCapturing((value) => !value)}>
            {capturing ? "Pick an element in the Browser pane..." : "Capture from browser pane"}
          </Button>
          <ul className="flex flex-wrap gap-2" data-testid="design-inputs-list">
            {inputs.map((input) => (
              <li key={input.path} data-testid="design-input-item" data-kind={input.kind} className="rounded border border-border px-1.5 py-0.5">
                {input.name}
                <button type="button" aria-label={`Remove ${input.name}`} className="ml-1 text-foreground-subtle" onClick={() => setInputs((current) => current.filter((entry) => entry.path !== input.path))}>
                  ×
                </button>
              </li>
            ))}
          </ul>
          <input
            className="min-w-40 flex-1 rounded border border-border bg-transparent px-1.5 py-0.5"
            aria-label="Notes for the agent"
            placeholder="Notes (optional)"
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
          <Button size="xs" disabled={busy || inputs.length === 0} data-testid="design-inputs-send" onClick={() => void send()}>
            Send to agent
          </Button>
        </div>
      ) : null}
    </>
  );
}
