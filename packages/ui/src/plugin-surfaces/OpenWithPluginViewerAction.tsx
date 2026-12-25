// "Open with <viewer>" in the file preview when an enabled plugin registers a viewer for the file's
// extension (specs/plugin-surfaces.md, "File viewers"). Nothing opens automatically; the viewer gets
// the base name and the text with secrets removed, never a path.
import { useState } from "react";
import { PuzzleIcon } from "lucide-react";
import { toast } from "@/components/ui/toast.js";
import { PLUGIN_VIEWER_MAX_FILE_BYTES, pluginViewerData, pluginViewersForFile } from "@orvlet/shared/plugin-surfaces";
import { Button } from "@/components/ui/button.js";
import { useArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";
import { usePluginSurfaces } from "./usePluginSurfaces.js";

const READ_CHUNK_BYTES = 256 * 1024;

export interface ViewerFileReader {
  stat(params: { path: string }): Promise<{ type: "file" | "directory"; size?: number }>;
  readFileRange(params: { path: string; offset: number; length: number }): Promise<Uint8Array>;
}

/** The file as UTF-8 text, or an English reason it cannot go to a viewer. */
export async function readFileForPluginViewer(reader: ViewerFileReader, path: string): Promise<{ text: string } | { error: string }> {
  const info = await reader.stat({ path });
  if (info.type !== "file") return { error: "Only files can be opened with a plugin viewer." };
  if ((info.size ?? 0) > PLUGIN_VIEWER_MAX_FILE_BYTES) return { error: "The file is larger than 1 MiB; plugin viewers open files up to 1 MiB." };
  const chunks: Uint8Array[] = [];
  let offset = 0;
  while (offset <= PLUGIN_VIEWER_MAX_FILE_BYTES) {
    const chunk = await reader.readFileRange({ path, offset, length: READ_CHUNK_BYTES });
    if (chunk.length === 0) break;
    chunks.push(chunk);
    offset += chunk.length;
  }
  if (offset > PLUGIN_VIEWER_MAX_FILE_BYTES) return { error: "The file is larger than 1 MiB; plugin viewers open files up to 1 MiB." };
  const bytes = new Uint8Array(offset);
  let position = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, position);
    position += chunk.length;
  }
  if (bytes.includes(0)) return { error: "This file is not a text file; plugin viewers open text files." };
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
  } catch {
    return { error: "This file is not a text file; plugin viewers open text files." };
  }
}

export function OpenWithPluginViewerAction(props: {
  path: string;
  fileName: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remote: boolean;
  reader: ViewerFileReader | null;
}) {
  const opener = useArtifactOpener();
  const local = !props.remote && Boolean(opener?.available) && !opener?.remote;
  const surfaces = usePluginSurfaces(
    local ? { workspacePath: props.workspacePath, ...(props.workspaceIdentity ? { workspaceIdentity: props.workspaceIdentity } : {}) } : null,
  );
  const [busy, setBusy] = useState(false);
  const viewers = pluginViewersForFile(surfaces, props.fileName);
  if (!local || !opener || !props.reader || viewers.length === 0) return null;
  const reader = props.reader;
  const open = async (viewer: (typeof viewers)[number]) => {
    setBusy(true);
    try {
      const read = await readFileForPluginViewer(reader, props.path);
      if ("error" in read) {
        toast(read.error);
        return;
      }
      const data = pluginViewerData(props.fileName, read.text);
      opener.open({
        kind: "plugin-surface",
        pluginId: viewer.pluginId,
        pluginName: viewer.pluginName,
        surfaceKind: "viewer",
        surfaceId: viewer.id,
        title: `${data.input.fileName} · ${viewer.title}`,
        // One tab per viewer and file; the key is local to this window and never reaches the page.
        toolCallId: `file:${props.path}`,
        toolInput: data.input,
        toolResultText: data.resultText,
      });
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {viewers.slice(0, 3).map((viewer) => (
        <Button
          key={`${viewer.pluginId}:${viewer.id}`}
          type="button"
          size="sm"
          variant="ghost"
          disabled={busy}
          className="shrink-0 text-foreground-subtle hover:text-foreground"
          data-testid="open-with-plugin-viewer"
          onClick={() => void open(viewer)}
        >
          <PuzzleIcon className="size-3.5" />
          Open with {viewer.title}
        </Button>
      ))}
    </>
  );
}
