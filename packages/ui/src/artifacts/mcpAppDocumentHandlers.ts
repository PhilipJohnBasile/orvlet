/**
 * The document co-editing handlers of the MCP Apps bridge (specs/mcp-apps.md, "Document
 * co-editing from a side panel", row 1621), delegated from `McpAppNegotiatedHandlers`. A
 * proposal is validated against a fresh read, approved by the user and only then written
 * through the port's revision-guarded save; declines and refusals write nothing.
 */
import {
  MCP_APP_DOCUMENT_METHODS,
  applyDocumentProposal,
  buildDocumentSnapshot,
  parseDocumentExport,
  parseDocumentProposal,
  parseDocumentRange,
  parseDocumentStep,
  summarizeDocumentExport,
  summarizeDocumentProposal,
  summarizeDocumentStep,
} from "./mcpAppDocumentCoedit.js";
import type {
  McpAppCapabilityNotice,
  McpAppDocumentApply,
  McpAppDocumentExportOutcome,
  McpAppDocumentStepOutcome,
  McpAppNegotiatedErrorKind,
  McpAppNegotiatedPorts,
  McpAppPromptAnswer,
} from "./mcpAppNegotiatedHandlers.js";

type RequestId = string | number | undefined;
type DocumentPort = NonNullable<McpAppNegotiatedPorts["documentCoedit"]>;

export interface McpAppDocumentHandlerContext {
  serverName: string;
  port: DocumentPort;
  reply(id: RequestId, result: unknown): void;
  fail(id: RequestId, kind: McpAppNegotiatedErrorKind, message: string): void;
  notice(notice: McpAppCapabilityNotice): void;
  isClosed(): boolean;
  /** Ends full screen so Orvlet's approval question is visible. */
  exitFullscreenForPrompt(): void;
  /** The shared prompt back-off (cooldown and decline cap) for the "document" kind. */
  promptBlocked(): string | null;
  recordDecline(): void;
}

export class McpAppDocumentHandlers {
  private proposalPending = false;

  constructor(private readonly context: McpAppDocumentHandlerContext) {}

  async handle(id: RequestId, method: string, params: Record<string, unknown>): Promise<void> {
    const { port, serverName } = this.context;
    // Undo/redo and export exist only when the document's Host provides them (row 1621).
    const isStep = method === MCP_APP_DOCUMENT_METHODS.undo || method === MCP_APP_DOCUMENT_METHODS.redo;
    const isExport = method === MCP_APP_DOCUMENT_METHODS.export;
    if (
      (isStep && !(port.undo && port.redo)) ||
      (isExport && !(port.targetState && port.exportCopy))
    ) {
      this.context.fail(id, "methodNotFound", `Method not supported: ${method}`);
      return;
    }
    const read = await port.read();
    if ("error" in read) {
      this.context.notice({
        capability: "document",
        message: `${serverName} could not use ${port.path}: ${read.error}.`,
      });
      this.context.fail(id, "denied", read.error);
      return;
    }
    if (method === MCP_APP_DOCUMENT_METHODS.get) {
      this.context.reply(id, buildDocumentSnapshot(port.path, read.revision, read.text));
      return;
    }
    if (method === MCP_APP_DOCUMENT_METHODS.readRange) {
      const parsed = parseDocumentRange(params);
      if (!parsed.ok) {
        this.context.fail(id, "invalidParams", parsed.message);
        return;
      }
      const { offset, length } = parsed.value;
      if (offset + length > read.text.length) {
        this.context.fail(id, "invalidParams", "The range runs past the end of the document");
        return;
      }
      this.context.reply(id, {
        path: port.path,
        revision: read.revision,
        offset,
        text: read.text.slice(offset, offset + length),
      });
      return;
    }
    if (isStep) {
      await this.handleStep(id, method === MCP_APP_DOCUMENT_METHODS.undo ? "undo" : "redo", params, read);
      return;
    }
    if (isExport) {
      await this.handleExport(id, params, read);
      return;
    }
    await this.handleProposal(id, params, read);
  }

  /** A stale base refuses before anything is asked; the app rereads. True when refused. */
  private staleBase(id: RequestId, baseRevision: string, read: { revision: string }, what: string): boolean {
    if (baseRevision === read.revision) return false;
    const { port, serverName } = this.context;
    this.context.notice({
      capability: "document",
      message: `${what} from ${serverName} for ${port.path} was not applied: the document changed since the app read it.`,
    });
    this.context.fail(
      id,
      "denied",
      "The document changed since the app read it; read it again and try against the new revision",
    );
    return true;
  }

  /**
   * Asks the approval question under the shared prompt rules. Returns the answer, or null when
   * the request was already answered here (pending, blocked, or the mount closed).
   */
  private async ask(
    id: RequestId,
    input: {
      summary: { title: string; description: string };
      confirmLabel: string;
      blockedWhat: string;
      declinedMessage: string;
      busyMessage: string;
    },
  ): Promise<"allowed" | null> {
    if (this.proposalPending) {
      this.context.fail(id, "rateLimited", "Another document request is still waiting");
      return null;
    }
    const blocked = this.context.promptBlocked();
    if (blocked) {
      this.context.notice({ capability: "document", message: `${input.blockedWhat} was not asked: ${blocked}.` });
      this.context.reply(id, { isError: true });
      return null;
    }
    this.context.exitFullscreenForPrompt();
    this.proposalPending = true;
    let answer: McpAppPromptAnswer;
    try {
      answer = await this.context.port.confirm({ ...input.summary, confirmLabel: input.confirmLabel });
    } catch {
      answer = "declined";
    } finally {
      this.proposalPending = false;
    }
    if (this.context.isClosed()) return null;
    if (answer === "allowed") return "allowed";
    if (answer === "declined") this.context.recordDecline();
    this.context.notice({
      capability: "document",
      message: answer === "busy" ? input.busyMessage : input.declinedMessage,
    });
    this.context.reply(id, { isError: true });
    return null;
  }

  private async handleStep(
    id: RequestId,
    direction: "undo" | "redo",
    params: Record<string, unknown>,
    read: { revision: string; text: string },
  ): Promise<void> {
    const { port, serverName } = this.context;
    const parsed = parseDocumentStep(params, direction);
    if (!parsed.ok) {
      this.context.notice({
        capability: "document",
        message: `${serverName} asked to ${direction} a change to ${port.path}: ${parsed.message}.`,
      });
      this.context.fail(id, "invalidParams", parsed.message);
      return;
    }
    if (this.staleBase(id, parsed.value.baseRevision, read, direction === "undo" ? "An undo" : "A redo")) return;
    const allowed = await this.ask(id, {
      summary: summarizeDocumentStep({ serverName, path: port.path, direction }),
      confirmLabel: direction === "undo" ? "Undo change" : "Redo change",
      blockedWhat: `${direction === "undo" ? "Undoing" : "Redoing"} a change to ${port.path}`,
      declinedMessage: `You declined to ${direction} the change; ${port.path} was not changed.`,
      busyMessage: `${direction === "undo" ? "Undo" : "Redo"} for ${port.path} was not asked: another Orvlet prompt was open, so nothing was asked.`,
    });
    if (allowed === null) return;
    let outcome: McpAppDocumentStepOutcome;
    try {
      outcome = await (direction === "undo" ? port.undo! : port.redo!)(read.revision);
    } catch {
      outcome = { status: "failed" };
    }
    if (this.context.isClosed()) return;
    if (outcome.status === "applied") {
      this.context.reply(id, { revision: outcome.revision });
      return;
    }
    const reason =
      outcome.status === "nothing"
        ? `there is nothing to ${direction}`
        : outcome.status === "changed"
          ? "the document changed before the write, so nothing was overwritten"
          : outcome.status === "stale"
            ? "the app was closed or reloaded first"
            : "the file could not be written";
    this.context.notice({
      capability: "document",
      message: `${direction === "undo" ? "Undo" : "Redo"} for ${port.path} was not applied: ${reason}.`,
    });
    this.context.reply(id, { isError: true });
  }

  private async handleExport(
    id: RequestId,
    params: Record<string, unknown>,
    read: { revision: string; text: string },
  ): Promise<void> {
    const { port, serverName } = this.context;
    const parsed = parseDocumentExport(params, port.path);
    if (!parsed.ok) {
      this.context.notice({
        capability: "document",
        message: `${serverName} asked to export ${port.path}: ${parsed.message}.`,
      });
      this.context.fail(id, "invalidParams", parsed.message);
      return;
    }
    if (this.staleBase(id, parsed.value.baseRevision, read, "An export")) return;
    const target = await port.targetState!(parsed.value.targetPath);
    if ("error" in target) {
      this.context.notice({
        capability: "document",
        message: `${serverName} could not export ${port.path} to ${parsed.value.targetPath}: ${target.error}.`,
      });
      this.context.fail(id, "denied", target.error);
      return;
    }
    const allowed = await this.ask(id, {
      summary: summarizeDocumentExport({
        serverName,
        path: port.path,
        targetPath: parsed.value.targetPath,
        replaces: target.exists,
      }),
      confirmLabel: "Export document",
      blockedWhat: `Exporting ${port.path}`,
      declinedMessage: `You declined the export; ${parsed.value.targetPath} was not written.`,
      busyMessage: `Exporting ${port.path} was not asked: another Orvlet prompt was open, so nothing was asked.`,
    });
    if (allowed === null) return;
    let outcome: McpAppDocumentExportOutcome;
    try {
      outcome = await port.exportCopy!(
        read.revision,
        parsed.value.targetPath,
        target.exists ? target.revision : null,
      );
    } catch {
      outcome = { status: "failed" };
    }
    if (this.context.isClosed()) return;
    if (outcome.status === "exported") {
      this.context.reply(id, { revision: outcome.revision, targetPath: parsed.value.targetPath });
      return;
    }
    const reason =
      outcome.status === "changed-target"
        ? "the export target changed on disk, so nothing was written over it"
        : outcome.status === "changed-source"
          ? "the document changed before the export, so nothing was written"
          : outcome.status === "stale"
            ? "the app was closed or reloaded first"
            : "the file could not be written";
    this.context.notice({
      capability: "document",
      message: `${port.path} was not exported to ${parsed.value.targetPath}: ${reason}.`,
    });
    this.context.reply(id, { isError: true });
  }

  private refuse(id: RequestId, message: string): void {
    const { port, serverName } = this.context;
    this.context.notice({
      capability: "document",
      message: `${serverName} proposed edits to ${port.path} that were refused: ${message}.`,
    });
    this.context.fail(id, "invalidParams", message);
  }

  private async handleProposal(
    id: RequestId,
    params: Record<string, unknown>,
    read: { revision: string; text: string },
  ): Promise<void> {
    const { port, serverName } = this.context;
    const parsed = parseDocumentProposal(params);
    if (!parsed.ok) return this.refuse(id, parsed.message);
    if (parsed.value.baseRevision !== read.revision) {
      this.context.notice({
        capability: "document",
        message: `Edits from ${serverName} to ${port.path} were not applied: the document changed since the app read it.`,
      });
      this.context.fail(
        id,
        "denied",
        "The document changed since the app read it; read it again and propose against the new revision",
      );
      return;
    }
    const applied = applyDocumentProposal(read.text, parsed.value.edits);
    if (!applied.ok) return this.refuse(id, applied.message);
    if (this.proposalPending) {
      this.context.fail(id, "rateLimited", "Another edit proposal is still waiting");
      return;
    }
    const blocked = this.context.promptBlocked();
    if (blocked) {
      this.context.notice({
        capability: "document",
        message: `Edits from ${serverName} to ${port.path} were not asked: ${blocked}.`,
      });
      this.context.reply(id, { isError: true });
      return;
    }
    this.context.exitFullscreenForPrompt();
    this.proposalPending = true;
    let answer: McpAppPromptAnswer;
    try {
      answer = await port.confirm(
        summarizeDocumentProposal({
          serverName,
          path: port.path,
          edits: parsed.value.edits,
          before: read.text,
          after: applied.value,
        }),
      );
    } catch {
      answer = "declined";
    } finally {
      this.proposalPending = false;
    }
    if (this.context.isClosed()) return;
    if (answer !== "allowed") {
      if (answer === "declined") this.context.recordDecline();
      this.context.notice({
        capability: "document",
        message:
          answer === "busy"
            ? `Edits from ${serverName} to ${port.path} were not asked: another Orvlet prompt was open, so nothing was asked.`
            : `You declined the edits from ${serverName}; ${port.path} was not changed.`,
      });
      this.context.reply(id, { isError: true });
      return;
    }
    let outcome: McpAppDocumentApply;
    try {
      outcome = await port.apply(read.revision, applied.value);
    } catch {
      outcome = { status: "failed" };
    }
    if (this.context.isClosed()) return;
    if (outcome.status === "applied") {
      this.context.reply(id, { revision: outcome.revision });
      return;
    }
    const reason =
      outcome.status === "changed"
        ? "the document changed before the write, so nothing was overwritten"
        : outcome.status === "stale"
          ? "the app was closed or reloaded first"
          : "the file could not be written";
    this.context.notice({
      capability: "document",
      message: `Edits from ${serverName} to ${port.path} were not applied: ${reason}.`,
    });
    this.context.reply(id, { isError: true });
  }
}
