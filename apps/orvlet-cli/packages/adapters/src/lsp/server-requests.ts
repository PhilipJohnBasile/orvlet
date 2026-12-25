// Answers to server-to-client requests (specs/lsp.md "Client protocol").

import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import { JSON_RPC_METHOD_NOT_FOUND, LspResponseError, isRecord } from "./jsonrpc.js";

const ACKNOWLEDGED_REQUESTS = new Set([
  "client/registerCapability",
  "client/unregisterCapability",
  "window/workDoneProgress/create",
  "window/showMessageRequest",
  "workspace/codeLens/refresh",
  "workspace/semanticTokens/refresh",
  "workspace/inlayHint/refresh",
  "workspace/diagnostic/refresh",
]);

/** Servers never write files: `workspace/applyEdit` is always refused. */
export function answerServerRequest(
  method: string,
  params: unknown,
  rootPath: string,
  settings: unknown,
): unknown {
  if (ACKNOWLEDGED_REQUESTS.has(method)) return null;
  switch (method) {
    case "workspace/configuration":
      return configurationItems(params, settings);
    case "workspace/workspaceFolders":
      return [{ uri: pathToFileURL(rootPath).href, name: basename(rootPath) }];
    case "workspace/applyEdit":
      return { applied: false, failureReason: "Orvlet applies edits only through its Edit tool" };
    default:
      throw new LspResponseError(JSON_RPC_METHOD_NOT_FOUND, `Unhandled method ${method}`);
  }
}

function configurationItems(params: unknown, settings: unknown): unknown[] {
  const items = isRecord(params) && Array.isArray(params.items) ? params.items : [];
  return items.map((item) => {
    if (!isRecord(item) || typeof item.section !== "string" || item.section.length === 0) {
      return settings ?? null;
    }
    let value: unknown = settings;
    for (const part of item.section.split(".")) {
      value = isRecord(value) ? value[part] : undefined;
    }
    return value ?? null;
  });
}
