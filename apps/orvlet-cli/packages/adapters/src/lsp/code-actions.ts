// lsp_code_actions (specs/lsp.md, "Tools"): code actions for a position or range with the file's
// diagnostics there as context; the chosen action's WorkspaceEdit becomes Edit proposals and is
// never applied. Server commands are listed, never run.

import type { LspCodeActionItem, LspCodeActionList, LspPositionRequest, LspRenamePlan } from "@orvlet/contracts";
import type { LspClient } from "./client.js";
import { isRecord } from "./jsonrpc.js";

export const MAX_CODE_ACTIONS = 50;
const DIAGNOSTICS_WAIT_MS = 2_000;

export interface CodeActionRequest extends LspPositionRequest {
  endLine?: number;
  endCharacter?: number;
  kind?: "quickfix" | "refactor" | "source";
  apply?: number;
}

interface LspPosition {
  line: number;
  character: number;
}

function before(left: LspPosition, right: LspPosition): boolean {
  return left.line < right.line || (left.line === right.line && left.character <= right.character);
}

function rangeOf(value: unknown): { start: LspPosition; end: LspPosition } | undefined {
  if (!isRecord(value) || !isRecord(value.start) || !isRecord(value.end)) return undefined;
  const { start, end } = value as { start: LspPosition; end: LspPosition };
  return Number.isInteger(start.line) && Number.isInteger(end.line) ? { start, end } : undefined;
}

/** Diagnostics whose range touches [start, end]. */
export function diagnosticsInRange(items: readonly unknown[], start: LspPosition, end: LspPosition): unknown[] {
  return items.filter((item) => {
    const range = isRecord(item) ? rangeOf(item.range) : undefined;
    return range !== undefined && before(range.start, end) && before(start, range.end);
  });
}

function toItem(action: Record<string, unknown>, index: number): LspCodeActionItem {
  const commandOnly = typeof action.command === "string" || (action.edit === undefined && action.data === undefined && isRecord(action.command));
  return {
    index,
    title: String(action.title),
    ...(typeof action.kind === "string" ? { kind: action.kind } : {}),
    preferred: action.isPreferred === true,
    hasEdit: action.edit !== undefined || action.data !== undefined,
    commandOnly,
  };
}

export async function runCodeActions(input: {
  client: LspClient;
  path: string;
  uri: string;
  start: LspPosition;
  end: LspPosition;
  request: CodeActionRequest;
  timeoutMs: number;
  signal?: AbortSignal;
  toPlan(edit: unknown): Promise<LspRenamePlan>;
}): Promise<LspCodeActionList> {
  const { client, uri, start, end, request } = input;
  const report = await client.fileDiagnostics(input.path, Date.now() + DIAGNOSTICS_WAIT_MS, input.signal);
  const result = await client.request(
    "textDocument/codeAction",
    {
      textDocument: { uri },
      range: { start, end },
      context: {
        diagnostics: diagnosticsInRange(report.items, start, end),
        triggerKind: 1,
        ...(request.kind ? { only: [request.kind] } : {}),
      },
    },
    input.timeoutMs,
    input.signal,
  );
  const actions = (Array.isArray(result) ? result : [])
    .filter((item): item is Record<string, unknown> => isRecord(item) && typeof item.title === "string")
    .slice(0, MAX_CODE_ACTIONS);
  const list: LspCodeActionList = { actions: actions.map((action, index) => toItem(action, index + 1)) };
  if (request.apply === undefined) return list;
  const chosen = actions[request.apply - 1];
  if (!chosen) throw new Error(`there is no action ${request.apply}; the server offered ${actions.length}`);
  let edit = chosen.edit;
  const provider = client.capabilities.codeActionProvider;
  if (edit === undefined && chosen.data !== undefined && isRecord(provider) && provider.resolveProvider === true) {
    const resolved = await client.request("codeAction/resolve", chosen, input.timeoutMs, input.signal);
    if (isRecord(resolved)) edit = resolved.edit;
  }
  if (edit === undefined) {
    throw new Error(`"${String(chosen.title)}" only runs a server command and has no edit this tool can return`);
  }
  return { ...list, applied: { index: request.apply, title: String(chosen.title), plan: await input.toPlan(edit) } };
}
