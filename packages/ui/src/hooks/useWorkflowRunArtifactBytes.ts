import { useEffect, useMemo, useRef, useState } from "react";
import { PROTOCOL_V4_LIMITS } from "@orvlet/shared/orvlet-protocol-v4";
import { logger } from "@/logger.js";
import { useV4Conversation } from "@/v4/V4ConversationContext.js";

/**
 * Read the bytes of an artifact (`file` / `markdown`).
 *
 * Uses the `attachmentRead` protocol: one chunk ≤ 512 KiB, read until `nextOffset` is null.
 * The in-memory total is `ARTIFACT_CAPS.maxFileBytes` (= 20 MiB, the same as the attachment cap),
 * which is much simpler than letting each monitor read a range of the next Blob — the monitors are all
 * existing leaf components that want a Blob / ArrayBuffer, not a stream.
 *
 * ```
 * offset 0 ──read──▶ {dataBase64, mediaType, totalBytes, nextOffset}
 *        ◀──────────  decoded into Uint8Array, pushed into chunks[]
 *   nextOffset ──read──▶ …  until null
 *        ▼
 *   merge into one Uint8Array ─▶ Blob ─▶ objectUrl (revoke on unmount / version change)
 * ```
 */

/** Chunk size in bytes. It uses the same constant as the attachment, and is not cast elsewhere — the network is the upper bound. */
const CHUNK_BYTES = PROTOCOL_V4_LIMITS.attachmentChunkMaxBytes;

/**
 * How many chunks can an artifact read? 20 MiB / 512 KiB = 40 chunks; allow double that as a brake against infinite loops:
 * an implementation that never combines `nextOffset` down to null must not lock up the render thread.
 */
const MAX_CHUNKS = 96;

interface WorkflowRunArtifactBytesState {
  bytes: Uint8Array<ArrayBuffer> | null;
  blob: Blob | null;
  /** Object URL for the Blob; it is revoked automatically when `<img src>` / PdfViewer unmount or the version changes. */
  objectUrl: string | null;
  /** Record contentType from the log (do not re-sniff it from the store — the renderer relies on exact matching). */
  mediaType: string | null;
  totalBytes: number | null;
  loading: boolean;
  error: string | null;
}

function emptyState(): WorkflowRunArtifactBytesState {
  return {
    bytes: null,
    blob: null,
    objectUrl: null,
    mediaType: null,
    totalBytes: null,
    loading: false,
    error: null,
  };
}

/** base64 → bytes. The renderer uses `atob` throughout (Electron and browser Chromium). */
function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/**
 * bytes → base64. The office previews only accept `FileBinaryPreview.dataBase64`, so this path is necessary.
 *
 * Chunked (8 KiB) instead of `String.fromCharCode(...bytes)`: the latter blows up at 20 MiB with
 * "Maximum call stack size exceeded" — beginning at around two thousand arguments.
 */
export function encodeBytesToBase64(bytes: Uint8Array<ArrayBuffer>): string {
  const step = 0x2000;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += step) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + step));
  }
  return btoa(binary);
}

export function useWorkflowRunArtifactBytes(options: {
  sessionId: string;
  runId: string;
  artifactId: string;
  version: number;
  /** Close without reading and without leaving any object URL behind (the preset mark and overlay both use it to save the whole link). */
  enabled?: boolean;
}): WorkflowRunArtifactBytesState {
  const { workflowRunArtifactRead } = useV4Conversation();
  const [state, setState] = useState<WorkflowRunArtifactBytesState>(emptyState);
  // Issued object URLs must be revoked on unmount and version change; otherwise, each version leaks 20 MiB.
  const objectUrlRef = useRef<string | null>(null);

  const { artifactId, runId, sessionId, version } = options;
  const enabled =
    options.enabled !== false &&
    sessionId.length > 0 &&
    runId.length > 0 &&
    artifactId.length > 0 &&
    version > 0;

  useEffect(() => {
    const revokePrevious = () => {
      if (objectUrlRef.current !== null) {
        if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
          URL.revokeObjectURL(objectUrlRef.current);
        }
        objectUrlRef.current = null;
      }
    };
    revokePrevious();
    setState(emptyState());
    if (!enabled) return;

    let alive = true;
    setState((current) => ({ ...current, loading: true }));
    void (async () => {
      try {
        const chunks: Uint8Array<ArrayBuffer>[] = [];
        let offset = 0;
        let mediaType = "application/octet-stream";
        let totalBytes = 0;
        for (let index = 0; index < MAX_CHUNKS; index += 1) {
          const result = await workflowRunArtifactRead({
            sessionId,
            runId,
            artifactId,
            version,
            offset,
            limit: CHUNK_BYTES,
          });
          if (!alive) return;
          mediaType = result.mediaType;
          totalBytes = result.totalBytes;
          chunks.push(decodeBase64(result.dataBase64));
          if (result.nextOffset === null) break;
          offset = result.nextOffset;
        }
        if (!alive) return;
        const size = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
        const bytes = new Uint8Array(size);
        let cursor = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, cursor);
          cursor += chunk.length;
        }
        const blob = new Blob([bytes], { type: mediaType });
        // jsdom has no createObjectURL; not getting a URL is not a bug, it just means `<img>` won't work that way,
        // The two paths, Blob / bytes, are still used by PdfViewer and the office viewers.
        const objectUrl =
          typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
            ? URL.createObjectURL(blob)
            : null;
        objectUrlRef.current = objectUrl;
        setState({
          bytes,
          blob,
          objectUrl,
          mediaType,
          totalBytes,
          loading: false,
          error: null,
        });
      } catch (caught) {
        if (!alive) return;
        const message = caught instanceof Error ? caught.message : String(caught);
        logger.warn("[workflow-artifacts] Read the product byte failed", {
          artifactId,
          error: message,
          runId,
          sessionId,
          version,
        });
        setState({ ...emptyState(), error: message });
      }
    })();

    return () => {
      alive = false;
      revokePrevious();
    };
  }, [artifactId, enabled, runId, sessionId, version, workflowRunArtifactRead]);

  return useMemo(() => state, [state]);
}
