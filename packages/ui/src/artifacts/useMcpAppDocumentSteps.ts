/**
 * The user's shared undo/redo of an MCP App's bound document (specs/mcp-apps.md, "Document
 * co-editing from a side panel", row 1621): one step reverses the last saved change whoever
 * made it, through the same document owner the bridge writes through. A fresh read names the
 * bytes the step replaces, so a document changed meanwhile conflicts instead of being clobbered.
 */
import { useCallback, useState } from "react";
import { toast } from "@/components/ui/toast.js";
import type { McpAppDocumentSource } from "./mcpAppNegotiatedPorts.js";

export function useMcpAppDocumentSteps(input: {
  getDocument(): McpAppDocumentSource | undefined;
  notice(message: string): void;
}): { busy: boolean; runStep(direction: "undo" | "redo"): void } {
  const [busy, setBusy] = useState(false);
  const runStep = useCallback(
    (direction: "undo" | "redo") => {
      const document = input.getDocument();
      const step = direction === "undo" ? document?.undo : document?.redo;
      if (!document || !step || busy) return;
      setBusy(true);
      void (async () => {
        try {
          const read = await document.read();
          if ("error" in read) {
            input.notice(`Could not ${direction} a change to ${document.relativePath}: ${read.error}.`);
            return;
          }
          const outcome = await step.call(document, read.revision);
          if (outcome.status === "applied") {
            toast(
              direction === "undo"
                ? `Undid the last change to ${document.relativePath}`
                : `Redid the change to ${document.relativePath}`,
            );
          } else if (outcome.status === "nothing") {
            input.notice(`There is nothing to ${direction} in ${document.relativePath}.`);
          } else if (outcome.status === "changed") {
            input.notice(`${document.relativePath} changed on disk, so the ${direction} was not applied.`);
          } else {
            input.notice(`The ${direction} for ${document.relativePath} could not be written.`);
          }
        } catch {
          input.notice(`The ${direction} for ${document.relativePath} could not be written.`);
        } finally {
          setBusy(false);
        }
      })();
    },
    // `input` is the caller's latest-ref accessors; only `busy` gates re-entry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [busy],
  );
  return { busy, runStep };
}
