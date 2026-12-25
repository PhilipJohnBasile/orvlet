import { resolveStoredTaskShareRow } from "./task-share-stored-references.js";
import { withoutPrivateShellRows } from "@orvlet/shared";
import { attachmentPreviewKind } from "@orvlet/shared/attachment-preview-kind";
import { ConversationTopicPublisher } from "./conversation-topic-publisher.js";
import { ConversationV4GatewayAttachmentUploadsMethods } from "./v4-gateway-leaf-attachment-uploads.js";
import { artifactRefBelongsToSession, toShareStatFault } from "./v4-gateway-leaf-wire-helpers.js";
import { extractMarkdownArtifactImageRefs } from "@orvlet/shared";
import {
  type AttachmentRef,
  ORVLET_ATTACHMENT_FAULT_CODES,
  OrvletAttachmentFaultError,
  PROTOCOL_V4_LIMITS,
  type V4AttachmentPreviewSourceResult,
  type V4ConversationAttachmentReadResult,
  type V4ConversationAttachmentStatResult,
  v4AttachmentPreviewSourceParamsSchema,
  v4AttachmentPreviewSourceResultSchema,
  v4ConversationAttachmentReadParamsSchema,
  v4ConversationAttachmentReadResultSchema,
  v4ConversationAttachmentStatParamsSchema,
  v4ConversationAttachmentStatResultSchema,
} from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ConversationV4GatewayAttachmentPreviewsMethods extends ConversationV4GatewayAttachmentUploadsMethods {

  override async conversationAttachmentRead(
    rawParams: unknown,
  ): Promise<V4ConversationAttachmentReadResult> {
    const params = v4ConversationAttachmentReadParamsSchema.parse(rawParams);
    if (!this.host.readSessionAttachment) {
      throw new OrvletAttachmentFaultError(ORVLET_ATTACHMENT_FAULT_CODES.readUnsupported);
    }
    const existingReady = this.readyFlights.get(params.sessionId);
    const publisher = existingReady
      ? await existingReady
      : !this.host.sessionExists(params.sessionId)
        ? await this.ensureColdReadyPublisher(params.sessionId)
        : await this.hydratePublisher(params.sessionId);
    if (params.readOnlyShare && (this.disposed || this.publishers.get(params.sessionId) !== publisher)) {
      throw new Error("Task changed or sharing session is no longer active.");
    }
    const row = publisher
      .getSnapshot()
      .rows.window.find(
        (candidate) =>
          candidate.rowId === params.target.rowId && candidate.entityId === params.target.entityId,
      );
    if (row?.kind !== "userInput") {
      throw new OrvletAttachmentFaultError(ORVLET_ATTACHMENT_FAULT_CODES.shareReadNotAuthorized);
    }
    const attachment = row.attachments?.[params.attachmentIndex];
    if (!attachment || (!params.readOnlyShare && attachment.ref !== params.ref && attachment.previewRef !== params.ref)) {
      throw new OrvletAttachmentFaultError(ORVLET_ATTACHMENT_FAULT_CODES.shareReadNotAuthorized);
    }
    if (params.readOnlyShare) {
      if (!withoutPrivateShellRows(publisher.getSnapshot().rows.window).some((r) => r.rowId === row.rowId)) throw new Error("Private attachments cannot be shared.");
      const { revision: beforeRevision, seq: beforeSeq, logEpoch: beforeEpoch } = publisher.getSnapshot();
      const stored = await resolveStoredTaskShareRow(this.host, publisher, params.sessionId, row, [params.attachmentIndex]);
      const storedAttachment = stored.row.attachments?.[params.attachmentIndex];
      const resolved = stored.resolved.get(`r${row.rowId}-${params.attachmentIndex}`);
      const current = publisher.getSnapshot();
      if (this.disposed || this.publishers.get(params.sessionId) !== publisher || current.logEpoch !== beforeEpoch || current.revision !== beforeRevision || current.seq !== beforeSeq || !storedAttachment || resolved?.available === false || (storedAttachment.previewRef ?? storedAttachment.ref) !== params.ref) {
        throw new Error("Attachment changed or is not authorized for sharing.");
      }
      const payload = await this.host.readSessionAttachment(params.sessionId, {
        ref: params.ref, mime: storedAttachment.mime, maxBytes: params.limit,
        messageId: publisher.getMessageIdForRow(row.rowId) ?? undefined, attachmentIndex: params.attachmentIndex,
        range: { offset: params.offset, limit: params.limit, ...(params.binding ? { binding: params.binding } : {}) },
      });
      const after = publisher.getSnapshot();
      if (this.disposed || this.publishers.get(params.sessionId) !== publisher || beforeEpoch !== after.logEpoch || beforeRevision !== after.revision || beforeSeq !== after.seq || !payload.binding || payload.totalBytes === undefined || payload.bytes.byteLength > params.limit) throw new Error("Attachment changed during read.");
      const end = params.offset + payload.bytes.byteLength;
      return v4ConversationAttachmentReadResultSchema.parse({ dataBase64: Buffer.from(payload.bytes).toString("base64"),
        mediaType: payload.mediaType, totalBytes: payload.totalBytes, binding: payload.binding,
        nextOffset: end < payload.totalBytes ? end : null });
    }
    const messageId = publisher.getMessageIdForRow(row.rowId) ?? undefined;
    let payload: { bytes: Uint8Array; mediaType: string };
    try {
      payload = await this.readAttachmentPayload(
        params.sessionId,
        params.ref,
        attachment.mime,
        messageId,
        params.attachmentIndex,
        true,
      );
    } catch (error) {
      throw toShareStatFault(error);
    }
    if (params.offset > payload.bytes.byteLength) {
      throw new Error("fault.attachment.previewRangeInvalid");
    }
    const end = Math.min(payload.bytes.byteLength, params.offset + params.limit);
    const chunk = payload.bytes.subarray(params.offset, end);
    return v4ConversationAttachmentReadResultSchema.parse({
      dataBase64: Buffer.from(chunk).toString("base64"),
      mediaType: payload.mediaType,
      totalBytes: payload.bytes.byteLength,
      nextOffset: end < payload.bytes.byteLength ? end : null,
    });
  }

  override async conversationAttachmentStat(
    rawParams: unknown,
  ): Promise<V4ConversationAttachmentStatResult> {
    const params = v4ConversationAttachmentStatParamsSchema.parse(rawParams);
    if (!this.host.statSessionAttachment) {
      throw new OrvletAttachmentFaultError(ORVLET_ATTACHMENT_FAULT_CODES.statUnsupported);
    }
    const existingReady = this.readyFlights.get(params.sessionId);
    const publisher = existingReady
      ? await existingReady
      : !this.host.sessionExists(params.sessionId)
        ? await this.ensureColdReadyPublisher(params.sessionId)
        : await this.hydratePublisher(params.sessionId);
    const row = publisher
      .getSnapshot()
      .rows.window.find(
        (candidate) =>
          candidate.rowId === params.target.rowId && candidate.entityId === params.target.entityId,
      );
    if (row?.kind !== "userInput") {
      throw new OrvletAttachmentFaultError(ORVLET_ATTACHMENT_FAULT_CODES.shareStatNotAuthorized);
    }
    const attachment = row.attachments?.[params.attachmentIndex];
    if (!attachment || (attachment.ref !== params.ref && attachment.previewRef !== params.ref)) {
      throw new OrvletAttachmentFaultError(ORVLET_ATTACHMENT_FAULT_CODES.shareStatNotAuthorized);
    }
    const messageId = publisher.getMessageIdForRow(row.rowId) ?? undefined;
    let result: { totalBytes: number; mediaType: string; mtimeMs?: number };
    try {
      result = await this.host.statSessionAttachment(params.sessionId, {
        ref: params.ref,
        mime: attachment.mime,
        ...(messageId ? { messageId } : {}),
        attachmentIndex: params.attachmentIndex,
      });
    } catch (error) {
      // "The attachment is no longer there.” share The pre-examination is the only one that can determine the classification that is determined as a jumping, and must be thrown on the stability code;
      // otherwise service Only guess the wrong text.
      throw toShareStatFault(error);
    }
    // stat The result has been 30MiB of schema The upper limit, the super large attachments are thrown here ZodError,
    // Pre-flight share quota checks reject known capacity violations immediately rather than deferring and silently dropping content.
    // After the upper limit relief, it is still necessary to have a clear output: to give a stability code when it really exceeds the protocol can be expressed.
    if (result.totalBytes > PROTOCOL_V4_LIMITS.attachmentStatMaxBytes) {
      throw new OrvletAttachmentFaultError(ORVLET_ATTACHMENT_FAULT_CODES.shareStatTooLarge);
    }
    return v4ConversationAttachmentStatResultSchema.parse(result);
  }

  override async attachmentPreviewSource(rawParams: unknown): Promise<V4AttachmentPreviewSourceResult> {
    const params = v4AttachmentPreviewSourceParamsSchema.parse(rawParams);
    const existingReady = this.readyFlights.get(params.sessionId);
    const publisher = existingReady
      ? await existingReady
      : !this.host.sessionExists(params.sessionId)
        ? await this.ensureColdReadyPublisher(params.sessionId)
        : await this.hydratePublisher(params.sessionId);
    const resolution = this.resolveReadableMediaAttachment(
      publisher,
      params.sessionId,
      params.ref,
      params.target,
      params.attachmentIndex,
    );
    if (!resolution) {
      throw new Error("fault.attachment.previewRefNotAuthorized");
    }
    if (
      params.clientMode !== "desktop-continuous" ||
      !resolution.attachment.mime.startsWith("video/") ||
      !this.host.resolveSessionAttachmentPreviewSource
    ) {
      return { kind: "chunked" };
    }
    const result = await this.host.resolveSessionAttachmentPreviewSource(params.sessionId, {
      ref: params.ref,
      mime: resolution.attachment.mime,
      ...(resolution.messageId ? { messageId: resolution.messageId } : {}),
      ...(resolution.attachmentIndex !== undefined
        ? { attachmentIndex: resolution.attachmentIndex }
        : {}),
    });
    return v4AttachmentPreviewSourceResultSchema.parse(result);
  }

  protected override resolveReadableMediaAttachment(
    publisher: ConversationTopicPublisher,
    sessionId: string,
    ref: string,
    target?: { rowId: number; entityId: string },
    attachmentIndex?: number,
  ): { attachment: AttachmentRef; messageId?: string; attachmentIndex?: number } | null {
    const isPreviewable = (attachment: AttachmentRef) => {
      return attachmentPreviewKind(attachment.mime, attachment.fileName) !== undefined;
    };
    const matchesRef = (attachment: AttachmentRef) =>
      attachment.ref === ref || attachment.previewRef === ref;
    if (target && attachmentIndex !== undefined) {
      const row = publisher
        .getSnapshot()
        .rows.window.find(
          (candidate) => candidate.rowId === target.rowId && candidate.entityId === target.entityId,
        );
      if (row?.kind !== "userInput") return null;
      const attachment = row.attachments?.[attachmentIndex];
      if (!attachment || !isPreviewable(attachment) || !matchesRef(attachment)) {
        return null;
      }
      // The Heat renderer may also hold original ref, while hydrate The authority after row is supplemented
      // previewRef; Both belong to the same row/index, The authorisation cannot be misunderstood as trans-line reading due to different time orders of the project.
      const messageId = publisher.getMessageIdForRow(row.rowId);
      return {
        attachment,
        attachmentIndex,
        ...(messageId ? { messageId } : {}),
      };
    }

    // previous renderer no row target, It cannot be permanently positioned according to the message artifact; once
    // previewRef Existence is permitted only durable ref, It is not possible to re-planning the variable original path.
    for (const row of publisher.getSnapshot().rows.window) {
      if (row.kind === "timelineMarker" && row.marker.type === "videoAnalysis" &&
        row.marker.reportUri === ref && artifactRefBelongsToSession(ref, sessionId)) {
        return { attachment: { ref, fileName: "video-analysis.md", mime: "text/markdown", bytes: 0 } };
      }
      if (row.kind === "userInput") {
        for (const attachment of row.attachments ?? []) {
          if (!isPreviewable(attachment)) continue;
          if ((attachment.previewRef ?? attachment.ref) === ref) return { attachment };
        }
      }
      if (
        row.kind === "assistantText" &&
        artifactRefBelongsToSession(ref, sessionId) &&
        extractMarkdownArtifactImageRefs(row.text).includes(ref)
      ) {
        // assistant Markdown It can be referred to as a tool session artifact,
        // The old authorization is only to check userInput.attachments, causes a valid image to reach UI After being harden
        // Stop the current session The authority projections do accurately ref Authorized and never accepted renderer
        // Voluntary reporting artifact/path. Markdown It is a model of text, so URI authority
        // Current request must match sessionId precisely; appearing in current projection is not sufficient proof of authority.
        // Read another session of artifact.
        return {
          attachment: {
            ref,
            fileName: "assistant-image",
            mime: "image/*",
            bytes: 0,
          },
        };
      }
    }
    return null;
  }
}
