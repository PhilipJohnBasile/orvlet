// Pure helpers of the Deliverables dialog and gallery (specs/present-deliverables.md).
import { getArtifactKindForPath } from "@orvlet/shared/artifacts";
import { isOutsideWorkspace } from "@/ToolCallBlocks/renderers/presentDeliverables.js";
import type { TaskOutput, TaskOutputKind } from "@orvlet/services";

export type GalleryFilter = "all" | "images" | "artifacts" | "documents" | "files" | "links";

export const GALLERY_FILTERS: ReadonlyArray<{ id: GalleryFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "images", label: "Images" },
  { id: "artifacts", label: "Artifacts" },
  { id: "documents", label: "Documents" },
  { id: "files", label: "Files" },
  { id: "links", label: "Links" },
];

/** The service kinds each filter asks for; `undefined` means every kind. */
export function galleryFilterKinds(filter: GalleryFilter): TaskOutputKind[] | undefined {
  switch (filter) {
    case "all":
      return undefined;
    case "images":
      return ["image"];
    case "artifacts":
      return ["artifact"];
    case "documents":
      return ["document", "report"];
    case "files":
      return ["file", "diff"];
    case "links":
      return ["link"];
  }
}

const IMAGE_EXTENSION = /\.(png|jpe?g|gif|webp|avif|bmp)$/i;

export function isImageOutput(output: Pick<TaskOutput, "kind" | "path">): boolean {
  return Boolean(output.path && (output.kind === "image" || IMAGE_EXTENSION.test(output.path)));
}

export function absoluteOutputPath(workspacePath: string, path: string): string {
  if (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path)) return path;
  return `${workspacePath.replace(/[\\/]+$/, "")}/${path.replace(/^\.\//, "")}`;
}

export type OutputOpenTarget =
  | { type: "artifact"; path: string; title: string; outsideWorkspace: boolean }
  | { type: "file"; path: string; title: string; outsideWorkspace: boolean }
  | { type: "link"; url: string }
  | null;

export function outputOpenTarget(output: TaskOutput, workspacePath: string): OutputOpenTarget {
  if (output.action === "deleted") return null;
  if (output.path) {
    const path = absoluteOutputPath(workspacePath, output.path);
    const title = path.split(/[\\/]/).pop() ?? path;
    const outsideWorkspace = isOutsideWorkspace(workspacePath, output.path);
    return getArtifactKindForPath(path) !== null
      ? { type: "artifact", path, title, outsideWorkspace }
      : { type: "file", path, title, outsideWorkspace };
  }
  if (output.url) {
    try {
      const url = new URL(output.url);
      if (url.protocol === "http:" || url.protocol === "https:") return { type: "link", url: url.href };
    } catch {
      return null;
    }
  }
  return null;
}

/** Groups a task's outputs by kind in a fixed order for the Deliverables list. */
export function groupOutputsByKind(outputs: readonly TaskOutput[]): Array<{ kind: TaskOutputKind; label: string; outputs: TaskOutput[] }> {
  const order: Array<[TaskOutputKind, string]> = [
    ["artifact", "Artifacts"],
    ["image", "Images"],
    ["document", "Documents"],
    ["file", "Files"],
    ["diff", "Diffs"],
    ["report", "Reports"],
    ["link", "Links"],
  ];
  return order
    .map(([kind, label]) => ({ kind, label, outputs: outputs.filter((output) => output.kind === kind) }))
    .filter((group) => group.outputs.length > 0);
}
