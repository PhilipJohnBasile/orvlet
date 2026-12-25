// `attachment://<session id>/<file name>`: a file attached in another task of this workspace, read with the user's
// permission (specs/internal-references.md, "attachment://"). The permission ask is applied by the executor
// (`executor/cross-session-attachment-permission.ts`); this module only finds and decodes the attachment.
import { resolve } from "node:path";
import { CoreErrorType, createCoreError, type FilePart, type ReadTextOutput, type SessionId } from "@orvlet/contracts";
import { isPathInsideRoot, type InternalReference } from "@orvlet/shared/internal-references";
import { modelVisibleMessages } from "../../session-context/private-messages.js";
import { wrapUntrustedText } from "../executor/untrusted-web-content.js";
import type { ToolExecutionContext } from "../types.js";

/** Characters of one attachment's text a read returns. */
export const ATTACHMENT_REFERENCE_MAX_CHARS = 100_000;

type AttachmentReference = Extract<InternalReference, { kind: "attachment" }>;

function fail(message: string, code: string): never {
  throw createCoreError(CoreErrorType.ToolExecutionFailed, message, { context: { code }, recoverable: true });
}

function attachmentName(part: FilePart): string {
  if (part.filename) return part.filename;
  const source = part.source && "path" in part.source ? part.source.path : undefined;
  const tail = (source ?? "").split("/").filter(Boolean).at(-1);
  return tail ?? part.id;
}

function dataUrlText(url: string): string | undefined {
  const match = /^data:([^;,]*)((?:;[^;,]*)*),(.*)$/su.exec(url);
  if (!match) return undefined;
  try {
    const body = match[3] ?? "";
    return (match[2] ?? "").includes(";base64") ? Buffer.from(body, "base64").toString("utf8") : decodeURIComponent(body);
  } catch {
    return undefined;
  }
}

async function attachmentText(part: FilePart, context: ToolExecutionContext): Promise<string | undefined> {
  if (!part.mime.startsWith("text/") && !/(json|xml|yaml|toml|javascript|markdown)/iu.test(part.mime)) return undefined;
  const preview = part.metadata?.preview?.text;
  if (part.url.startsWith("data:")) return dataUrlText(part.url) ?? (typeof preview === "string" ? preview : undefined);
  const store = context.artifactStore;
  const uri = part.metadata?.artifactUri;
  if (store && uri) {
    try {
      const artifact = await store.readToolResultArtifact({ uri });
      return dataUrlText(artifact.content) ?? artifact.content;
    } catch {
      return typeof preview === "string" ? preview : undefined;
    }
  }
  return typeof preview === "string" ? preview : undefined;
}

export async function readAttachmentReference(
  reference: AttachmentReference,
  referenceText: string,
  context: ToolExecutionContext,
): Promise<ReadTextOutput> {
  const store = context.sessionStore;
  if (!store) fail("Attachment references are not available in this runtime.", "read_attachment_reference_unavailable");
  const session = await store.getSession(reference.sessionId as SessionId);
  // Only tasks of this workspace; another project's task is reported as not found.
  if (!session || !isPathInsideRoot(resolve(session.directory), resolve(context.workspaceRoot))) {
    fail(`No task ${reference.sessionId} was found in this workspace.`, "read_attachment_reference_not_found");
  }
  const messages = modelVisibleMessages(await store.messages({ sessionID: reference.sessionId as SessionId }));
  const files = messages.flatMap((message) => message.parts.filter((part): part is FilePart => part.type === "file"));
  const lines: string[] = [];
  let truncated = false;
  if (!reference.name) {
    lines.push(`Attachments of task ${reference.sessionId} (${files.length}):`);
    for (const file of files) lines.push(`- ${attachmentName(file)} (${file.mime})`);
    if (files.length === 0) lines.push("(none)");
    lines.push("", "Read attachment://<session id>/<file name> to open one; the user is asked first.");
    return textOutput(referenceText, lines.join("\n"), false);
  }
  const match = files.find((file) => attachmentName(file) === reference.name);
  if (!match) fail(`Task ${reference.sessionId} has no attachment named ${reference.name}.`, "read_attachment_reference_not_found");
  const text = await attachmentText(match, context);
  lines.push(`Attachment ${attachmentName(match)} (${match.mime}) from task ${reference.sessionId}, read with the user's permission.`);
  if (text === undefined) {
    lines.push("This attachment is not text, so its content is not returned here (images and documents are shown to the model by the task that owns them).");
  } else {
    truncated = text.length > ATTACHMENT_REFERENCE_MAX_CHARS;
    lines.push("", wrapUntrustedText("Read", truncated ? text.slice(0, ATTACHMENT_REFERENCE_MAX_CHARS) : text));
  }
  return textOutput(referenceText, lines.join("\n"), truncated);
}

function textOutput(filePath: string, content: string, truncated: boolean): ReadTextOutput {
  const count = content.length === 0 ? 0 : content.split("\n").length;
  return { type: "text", filePath, content, numLines: count, startLine: 1, totalLines: count, ...(truncated ? { truncated: true } : {}) };
}
