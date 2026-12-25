import { checkKnowledgeCitations, citationTurnSnapshot } from "./knowledge-citation-operation.js";
// `session/checkCitations` (specs/citation-check.md): checks the `file:line` references and code
// quotes of one assistant message against the files of the session's own workspace. Read-only:
// no model, no network, no writes. Paths resolve inside the workspace's real folder only; files that
// may contain secrets are never read. Only model-visible messages are read.

import { open, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import type { MessageWithParts, SessionId } from "@orvlet/contracts";
import { isSecretFilePath, modelVisibleMessages } from "@orvlet/shared";
import {
  CITATION_CHECK_MAX_FILE_BYTES,
  CITATION_CHECK_MAX_TEXT_CHARS,
  citationCheckParamsSchema,
  countCitationStatuses,
  extractCitations,
  judgeCitation,
  type CitationCheckResult,
  type CitationFile,
} from "@orvlet/shared/citation-check";
import { isPathInsideOrEqual } from "@orvlet/shared/node";
import type { OrvletProtocolAgentServerContext } from "./server-types.js";
import { ProtocolRequestError, parseParams } from "./server-types.js";

const TEXT_SNIFF_BYTES = 8 * 1024;

function messageText(message: MessageWithParts): string {
  return message.parts
    .flatMap((part) => (part.type === "text" && typeof (part as { text?: unknown }).text === "string" ? [(part as { text: string }).text] : []))
    .join("\n");
}

async function readCitedFile(realRoot: string, cited: string): Promise<CitationFile> {
  const candidate = isAbsolute(cited) ? cited : join(realRoot, cited);
  let real: string;
  try {
    real = await realpath(candidate);
  } catch {
    return { ok: false, detail: "No such file in this project." };
  }
  // A path (or a link) that leaves the project is treated like a missing file.
  if (!isPathInsideOrEqual(realRoot, real)) return { ok: false, detail: "No such file in this project." };
  const resolvedPath = relative(realRoot, real).split(sep).join("/");
  if (isSecretFilePath(real) || isSecretFilePath(resolvedPath)) {
    return { ok: false, detail: "Not checked: the file may contain secrets." };
  }
  const info = await stat(real).catch(() => null);
  if (!info?.isFile()) return { ok: false, detail: "No such file in this project." };
  if (info.size > CITATION_CHECK_MAX_FILE_BYTES) return { ok: false, detail: "The file is larger than 4 MiB." };
  const handle = await open(real, "r");
  try {
    const bytes = await handle.readFile();
    if (bytes.subarray(0, TEXT_SNIFF_BYTES).includes(0)) return { ok: false, detail: "Not a text file." };
    const text = bytes.toString("utf8");
    const lines = text.split(/\r?\n/u);
    // A final newline does not add a line.
    if (lines.length > 1 && lines.at(-1) === "") lines.pop();
    return { ok: true, resolvedPath, lines };
  } finally {
    await handle.close();
  }
}

export async function checkSessionCitations(
  context: Pick<OrvletProtocolAgentServerContext, "deps"> & Partial<Pick<OrvletProtocolAgentServerContext, "requestClient">>,
  rawParams: unknown,
  now: () => number = Date.now,
): Promise<CitationCheckResult> {
  const params = parseParams(citationCheckParamsSchema, rawParams);
  const store = context.deps.sessionStore;
  if (!store?.getSession || !store.messages) throw new ProtocolRequestError(-32603, "This host cannot read task history.");
  const session = await store.getSession(params.sessionId as SessionId);
  if (!session) throw new ProtocolRequestError(-32004, "The task was not found.");
  // A session of another workspace is never read, even when its path matches.
  const sessionKey = session.workspaceID?.trim() || session.path || session.directory;
  if (sessionKey !== params.workspace.workspaceKey) {
    throw new ProtocolRequestError(-32004, "This task does not belong to this project.");
  }
  const messages = modelVisibleMessages(await store.messages({ sessionID: params.sessionId as SessionId }));
  const shown = params.answerText?.trim();
  const matching = shown ? messages.filter((candidate) => candidate.info.role === "assistant" && messageText(candidate).includes(shown)) : [];
  if (!params.messageId && matching.length > 1) throw new ProtocolRequestError(-32004, "This answer is ambiguous in task history. Reopen the task to obtain its message identity.");
  const message = params.messageId
    ? messages.find((candidate) => String(candidate.info.id) === params.messageId)
    : [...messages]
        .reverse()
        .find((candidate) => candidate.info.role === "assistant" && (shown ? messageText(candidate).includes(shown) : messageText(candidate).trim()));
  if (!message) throw new ProtocolRequestError(-32004, "The answer was not found in this task.");
  if (message.info.role !== "assistant") throw new ProtocolRequestError(-32602, "Only an assistant answer can be checked.");
  if (shown && !messageText(message).includes(shown)) throw new ProtocolRequestError(-32004, "This answer changed. Refresh its references.");

  const snapshot = citationTurnSnapshot(messages, String(message.info.id));
  if (params.expectedRevision && params.expectedRevision !== snapshot.revision) throw new ProtocolRequestError(-32004, "This answer changed. Refresh its references.");
  const fullText = messageText(message);
  const { citations, truncated } = extractCitations(fullText);
  let realRoot: string;
  try {
    realRoot = await realpath(params.workspace.workspacePath);
  } catch {
    throw new ProtocolRequestError(-32004, "The project folder is not available.");
  }
  const files = new Map<string, CitationFile>();
  for (const citation of citations) {
    const path = citation.reference?.path;
    if (!path || files.has(path)) continue;
    files.set(path, await readCitedFile(realRoot, path).catch(() => ({ ok: false as const, detail: "The file could not be read." })));
  }
  const referenced = [...files.values()].filter((file): file is CitationFile & { ok: true } => file.ok);
  const items = citations.map((citation, index) =>
    judgeCitation(`c${index + 1}`, citation, { get: (path) => files.get(path), referenced: () => referenced }),
  );
  items.push(...await checkKnowledgeCitations(context, params, snapshot.messages, fullText, items.length));
  const currentSession = await store.getSession(params.sessionId as SessionId);
  const current = citationTurnSnapshot(modelVisibleMessages(await store.messages({ sessionID: params.sessionId as SessionId })), String(message.info.id));
  if (!currentSession || (currentSession.workspaceID?.trim() || currentSession.path || currentSession.directory) !== sessionKey || current.revision !== snapshot.revision) {
    throw new ProtocolRequestError(-32004, "This answer changed while its references were checked. Refresh its references.");
  }
  return {
    version: 1,
    answerRevision: snapshot.revision,
    messageId: String(message.info.id),
    checkedAt: now(),
    citations: items,
    counts: countCitationStatuses(items),
    truncated: truncated || fullText.length > CITATION_CHECK_MAX_TEXT_CHARS,
  };
}
