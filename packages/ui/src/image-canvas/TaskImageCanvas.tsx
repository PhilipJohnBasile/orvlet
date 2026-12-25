import { useCallback, useEffect, useMemo, useState } from "react";
import { ImageIcon } from "lucide-react";
import type { IFileService, TaskOutput } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { useReviewComments, type ReviewCommentsTarget } from "@/hooks/useReviewComments.js";
import { absoluteOutputPath, isImageOutput } from "@/deliverables/taskOutputsView.js";
import { ImageCanvasViewer } from "./ImageCanvasViewer.js";
import type { CanvasImage } from "./ImageCanvasTile.js";
import { IMAGE_CANVAS_MAX_IMAGES } from "./imageCanvasModel.js";

export function taskCanvasImages(outputs: readonly TaskOutput[]): TaskOutput[] {
  return outputs
    .filter((output) => isImageOutput(output) && output.action !== "deleted")
    .sort((left, right) => right.createdAt - left.createdAt)
    .slice(0, IMAGE_CANVAS_MAX_IMAGES);
}

/** The Deliverables entry: the button and the viewer wired to the task's review comment store. */
export function TaskImageCanvas(props: {
  outputs: readonly TaskOutput[];
  fileService: IFileService | undefined;
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
}) {
  const { outputs, fileService, remoteSessionId, workspaceIdentity, ...rest } = props;
  const candidates = useMemo(() => taskCanvasImages(outputs), [outputs]);
  const target: ReviewCommentsTarget = {
    ...rest,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    ...(remoteSessionId ? { remoteSessionId } : {}),
  };
  if (candidates.length === 0) return null;
  return <TaskImageCanvasEntry candidates={candidates} fileService={fileService} target={target} />;
}

function TaskImageCanvasEntry({ candidates, fileService, target }: { candidates: TaskOutput[]; fileService: IFileService | undefined; target: ReviewCommentsTarget }) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<Record<string, { src: string | null; failed: boolean }>>({});
  const state = useReviewComments(target);

  useEffect(() => {
    if (!open || !fileService) return;
    let cancelled = false;
    for (const output of candidates) {
      const path = output.path!;
      void fileService
        .readMediaPreview({ path: absoluteOutputPath(target.workspacePath, path) })
        .then((preview) => {
          if (!cancelled) setLoaded((all) => ({ ...all, [path]: { src: `data:${preview.mediaType};base64,${preview.dataBase64}`, failed: false } }));
        })
        .catch(() => {
          if (!cancelled) setLoaded((all) => ({ ...all, [path]: { src: null, failed: true } }));
        });
    }
    return () => {
      cancelled = true;
    };
  }, [candidates, fileService, open, target.workspacePath]);

  const images: CanvasImage[] = candidates.map((output) => ({
    path: output.path!,
    title: output.title || output.path!.split("/").pop() || "Image",
    src: loaded[output.path!]?.src ?? null,
    failed: loaded[output.path!]?.failed ?? false,
  }));
  const onAdd = useCallback((anchor: Parameters<typeof state.add>[0], body: string) => state.add(anchor, body), [state]);
  if (!state.available) return null;
  return (
    <>
      <Button size="xs" variant="outline" data-testid="task-outputs-image-canvas" onClick={() => setOpen(true)}>
        <ImageIcon className="size-3.5" />
        Image canvas
      </Button>
      <ImageCanvasViewer
        open={open}
        onOpenChange={setOpen}
        images={images}
        comments={state.comments}
        onAdd={onAdd}
        onRemove={(id) => state.remove(id)}
        onSendEdit={(edit) => state.sendPrompt(edit.prompt, edit.commentIds)}
      />
    </>
  );
}
