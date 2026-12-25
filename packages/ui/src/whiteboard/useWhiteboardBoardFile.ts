// The board file behind a whiteboard (specs/whiteboard-shared-board.md; ledger row 2370): reads
// the workspace copy when the pane opens, saves every edit, and adopts a newer copy written by the
// assistant's Whiteboard tool. The project-relative path is `.orvlet/whiteboards/<board id>.json`.
import { useEffect, useRef, useState } from "react";
import type { IFileService } from "@orvlet/services";
import {
  boardToFile,
  parseWhiteboardFile,
  whiteboardBoardPath,
  type BoardShape,
} from "@orvlet/shared/whiteboard-board";
import { toEditorText } from "@/lib/fileEditor.js";
import { useWhiteboardStore } from "@/store/whiteboardStore.js";
import type { WhiteboardDocument, WhiteboardStroke } from "@/lib/whiteboard.js";

export type WhiteboardFileStatus = { tone: "info" | "error"; text: string } | null;

type BoardFileService = Pick<IFileService, "readWorkspaceTextFile" | "writeWorkspaceTextFile">;

const SAVE_DEBOUNCE_MS = 350;
const EXTERNAL_POLL_MS = 1_200;

export function useWhiteboardBoardFile(input: {
  workspacePath: string;
  workspaceIdentity?: string;
  boardId: string;
  board: WhiteboardDocument | undefined;
  fileService: BoardFileService | null;
  onStatus: (status: WhiteboardFileStatus) => void;
}): { saving: boolean } {
  const { workspacePath, workspaceIdentity, boardId, board, fileService, onStatus } = input;
  const path = whiteboardBoardPath(boardId);
  const [saving, setSaving] = useState(false);
  const versionRef = useRef<string | null>(null);
  const skipNextSaveRef = useRef(false);
  const lastSavedRef = useRef<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadSnapshot = useWhiteboardStore((state) => state.replaceBoardContent);

  // The pane's board object changes on every edit; the serialized text is what gets saved.
  const serialized = board ? boardToFile(board, board.shapes ?? []) : null;

  useEffect(() => {
    if (!fileService) return;
    let disposed = false;
    versionRef.current = null;
    lastSavedRef.current = null;
    const read = async () => {
      try {
        const result = await fileService.readWorkspaceTextFile({ workspaceRoot: workspacePath, path });
        if (disposed) return;
        if (result.status !== "ok") {
          if (result.status !== "missing") onStatus({ tone: "error", text: result.message });
          return;
        }
        versionRef.current = result.version.sha256;
        const parsed = parseWhiteboardFile(toEditorText(result.content));
        if (!parsed.ok) {
          onStatus({ tone: "error", text: `The board file could not be read: ${parsed.problem}` });
          return;
        }
        const file = parsed.value;
        const current = useWhiteboardStore.getState().getBoard({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), boardId });
        if (current && file.updatedAt <= current.updatedAt) return;
        skipNextSaveRef.current = true;
        lastSavedRef.current = toEditorText(result.content);
        loadSnapshot({
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          boardId,
          name: file.name,
          strokes: file.strokes as WhiteboardStroke[],
          shapes: file.shapes as BoardShape[],
          updatedAt: file.updatedAt,
        });
      } catch (error) {
        if (!disposed) onStatus({ tone: "error", text: error instanceof Error ? error.message : String(error) });
      }
    };
    void read();
    const timer = setInterval(() => void read(), EXTERNAL_POLL_MS);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
    // The board's own edits drive a separate effect; this one only follows the file.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boardId, fileService, path, workspacePath, workspaceIdentity]);

  useEffect(() => {
    if (!fileService || !serialized) return;
    if (skipNextSaveRef.current) {
      skipNextSaveRef.current = false;
      return;
    }
    if (serialized === lastSavedRef.current) return;
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    const text = serialized;
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setSaving(true);
      const write = async () => {
        try {
          const first = await fileService.writeWorkspaceTextFile({
            workspaceRoot: workspacePath,
            path,
            content: text,
            expectedSha256: versionRef.current ?? "",
            ...(versionRef.current === null ? { overwrite: true } : {}),
          });
          if (first.status === "saved") {
            versionRef.current = first.version.sha256;
            lastSavedRef.current = text;
            onStatus(null);
            return;
          }
          if (first.status === "conflict") {
            // Another writer got there first (the assistant's tool or another window). Keep its text
            // if it is newer; otherwise overwrite with this pane's newer board.
            const read = await fileService.readWorkspaceTextFile({ workspaceRoot: workspacePath, path });
            if (read.status !== "ok") {
              onStatus({ tone: "error", text: "The board file changed and could not be re-read." });
              return;
            }
            versionRef.current = read.version.sha256;
            const parsed = parseWhiteboardFile(toEditorText(read.content));
            const current = useWhiteboardStore.getState().getBoard({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), boardId });
            if (parsed.ok && current && parsed.value.updatedAt > current.updatedAt) {
              skipNextSaveRef.current = true;
              loadSnapshot({
                workspacePath,
                ...(workspaceIdentity ? { workspaceIdentity } : {}),
                boardId,
                name: parsed.value.name,
                strokes: parsed.value.strokes as WhiteboardStroke[],
                shapes: parsed.value.shapes as BoardShape[],
                updatedAt: parsed.value.updatedAt,
              });
              lastSavedRef.current = toEditorText(read.content);
              return;
            }
            const retry = await fileService.writeWorkspaceTextFile({
              workspaceRoot: workspacePath,
              path,
              content: text,
              expectedSha256: versionRef.current,
              overwrite: true,
            });
            if (retry.status === "saved") {
              versionRef.current = retry.version.sha256;
              lastSavedRef.current = text;
              onStatus(null);
              return;
            }
            onStatus({ tone: "error", text: "The board could not be saved." });
            return;
          }
          onStatus({ tone: "error", text: first.message });
        } catch (error) {
          onStatus({ tone: "error", text: `The board could not be saved: ${error instanceof Error ? error.message : String(error)}` });
        } finally {
          setSaving(false);
        }
      };
      void write();
    }, SAVE_DEBOUNCE_MS);
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, [boardId, fileService, loadSnapshot, onStatus, path, serialized, workspaceIdentity, workspacePath]);

  return { saving };
}
