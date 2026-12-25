// Attaches a file editor view to its language server (specs/file-editor.md, "Language
// intelligence") and reports the status for the toolbar. The view is reconfigured through the
// "lsp" compartment; the connection is released when the file, setting or port changes.
import { useEffect, type MutableRefObject } from "react";
import type { Extension } from "@codemirror/state";
import { logger } from "@/logger.js";
import { attachLanguageServer, type LanguageServerPort } from "./codemirror/lsp/languageServerClients.js";
import { languageClientExtensions, languageFeatures } from "./codemirror/lsp/languageFeatures.js";
import type { LanguageFeatureDeps } from "./codemirror/lsp/languageFeatureDeps.js";
import { pathToFileUri } from "./codemirror/lsp/workspaceEdit.js";

/** What the toolbar shows about the file's language server (specs/file-editor.md). */
export interface LanguageServerStatus {
  kind: "off" | "unavailable" | "connecting" | "connected" | "none" | "stopped" | "failed" | "blocked" | "untrusted" | "duplicate";
  text: string;
  serverName?: string;
  /** A built-in server that would handle this file, and its install command. */
  suggestion?: { serverName: string; installCommand?: string };
}

export interface CodeEditorLanguageServer {
  /** Null when this workspace has no editor language servers (a remote workspace). */
  port: LanguageServerPort | null;
  unavailableMessage?: string;
  deps: Omit<LanguageFeatureDeps, "workspacePath" | "filePath" | "report">;
}

interface LatestProps {
  languageServer?: CodeEditorLanguageServer | null;
  onLanguageServerStatus?(status: LanguageServerStatus): void;
  onStatus(message: string, tone: "info" | "error"): void;
}

export function useLanguageServerAttachment(input: {
  enabled: boolean;
  port: LanguageServerPort | null;
  workspacePath: string;
  workspaceIdentity?: string;
  path: string;
  reconfigure(extension: Extension): void;
  latest: MutableRefObject<LatestProps>;
  /** Changes when the user trusted the folder, so the connection is tried again. */
  retryKey?: number;
}): void {
  const { enabled, port, workspacePath, workspaceIdentity, path, reconfigure, latest, retryKey } = input;
  useEffect(() => {
    const report = (status: LanguageServerStatus) => latest.current.onLanguageServerStatus?.(status);
    if (!enabled) {
      reconfigure([]);
      report({ kind: "off", text: "" });
      return;
    }
    if (!port) {
      reconfigure([]);
      report({ kind: "unavailable", text: latest.current.languageServer?.unavailableMessage ?? "Language servers run only for local projects." });
      return;
    }
    let cancelled = false;
    let release: (() => void) | null = null;
    let stopListening: (() => void) | null = null;
    report({ kind: "connecting", text: "Starting the language server…" });
    const deps: LanguageFeatureDeps = {
      workspacePath,
      filePath: path,
      openFile: (target, line, column) => latest.current.languageServer?.deps.openFile(target, line, column),
      readFile: (target) => latest.current.languageServer?.deps.readFile(target) ?? Promise.resolve({ error: "The editor closed." }),
      writeFile: (target, content, sha) => latest.current.languageServer?.deps.writeFile(target, content, sha) ?? Promise.resolve("failed"),
      hasUnsavedDraft: (target) => latest.current.languageServer?.deps.hasUnsavedDraft(target) ?? true,
      confirmOtherFiles: (request) => latest.current.languageServer?.deps.confirmOtherFiles(request) ?? Promise.resolve(false),
      get fixWithAgent() {
        return latest.current.languageServer?.deps.fixWithAgent ?? null;
      },
      report: (message, tone) => latest.current.onStatus(message, tone),
    };
    void attachLanguageServer({
      port: port,
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      filePath: path,
      fileUri: pathToFileUri(path),
      clientExtensions: languageClientExtensions(),
    })
      .then((attachment) => {
        if (attachment.status !== "ready") {
          if (cancelled) return;
          const result = attachment.result;
          report({
            kind: attachment.status,
            text: attachment.message,
            ...(result && "serverName" in result && result.serverName ? { serverName: result.serverName } : {}),
            ...(result?.status === "none" && result.suggestion
              ? { suggestion: { serverName: result.suggestion.serverName, ...(result.suggestion.installCommand ? { installCommand: result.suggestion.installCommand } : {}) } }
              : {}),
          });
          return;
        }
        if (cancelled) {
          attachment.release();
          return;
        }
        release = attachment.release;
        reconfigure(languageFeatures(attachment.client, attachment.uri, attachment.languageId, deps));
        report({ kind: "connected", text: attachment.serverName, serverName: attachment.serverName });
        stopListening = attachment.onStopped((message) => {
          reconfigure([]);
          // The Host stops servers of a folder whose trust was revoked; offer to trust it again.
          if (/no longer trusted/u.test(message)) report({ kind: "untrusted", text: message, serverName: attachment.serverName });
          else report({ kind: "stopped", text: "The language server stopped.", serverName: attachment.serverName });
          logger.warn("[FileEditor] the language server stopped", { server: attachment.serverName, message: message.slice(0, 200) });
        });
      })
      .catch((error: unknown) => {
        if (!cancelled) report({ kind: "failed", text: `The language server could not start: ${String(error)}` });
      });
    return () => {
      cancelled = true;
      stopListening?.();
      reconfigure([]);
      release?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, port, workspacePath, workspaceIdentity, path, retryKey]);
}
