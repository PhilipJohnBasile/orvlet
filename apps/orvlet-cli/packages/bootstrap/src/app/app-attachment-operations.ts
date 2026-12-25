import { isAbsolute } from "node:path";
import { TASK_SHARE_ATTACHMENT_PAGE_SIZE } from "@orvlet/shared/task-share-history";
import type { MessageId } from "@orvlet/contracts";
import {
  ORVLET_ATTACHMENT_FAULT_CODES,
  OrvletAttachmentFaultError,
} from "@orvlet/shared/orvlet-protocol-v4";
import { attachmentPreviewKind } from "@orvlet/shared/attachment-preview-kind";
import { createTaskShareAttachmentRecovery } from "../orvlet-protocol-v4/task-share-attachment-recovery.js";
import type { OrvletApp } from "./types.js";
import type { AppConstructionAccessors } from "./app-construction-accessors.js";

export function createAppAttachmentOperations(ports: AppConstructionAccessors): Pick<OrvletApp, "readToolResultArtifact" | "writePromptAttachment" | "resolvePromptAttachmentStoredReferences" | "readPromptAttachment" | "statPromptAttachment" | "resolvePromptAttachmentPreviewSource"> {
  const sessionStore = ports.sessionStore();
  const sessionId = ports.sessionId();
  const artifactStore = ports.artifactStore();
  const fileSystemPort = ports.fileSystemPort();
  const traceContext = ports.traceContext();
  const sharingRecovery = createTaskShareAttachmentRecovery({
    sessionId,
    messageWithParts: (input) =>
      sessionStore.messageWithParts({ ...input, messageID: input.messageID as MessageId }),
    artifactStore,
    fileSystemPort,
    traceContext,
  });
  const resolvePromptAttachment = async (input: {
    ref: string;
    mime: string;
    messageId?: string;
    attachmentIndex?: number;
  }): Promise<{ ref: string; mediaType: string; artifactUri?: string }> => {
    let ref = input.ref;
    let mediaType = input.mime;
    let artifactUri: string | undefined;
    if (input.messageId && input.attachmentIndex !== undefined) {
      // The individual attachment has been passed messages() Uncoding the entire session; long session will synchronize scanning
      // all parts, And no matter what bad is, it will also lead to a predictive goal failure session/message It is possible to read.
      const persistedMessage = await sessionStore.messageWithParts({
        sessionID: sessionId,
        messageID: input.messageId as MessageId,
      });
      const persistedAttachment = persistedMessage?.parts.filter((part) => part.type === "file")[
        input.attachmentIndex
      ];
      if (persistedAttachment?.type === "file") {
        mediaType = persistedAttachment.mime;
        // live row of ref It remains the original route; if read directly, the source file is deleted or covered
        // Hot Preview and Cold Recovery artifact The same. the same message/index Priority must be given to irreversible copies.
        artifactUri =
          persistedAttachment.metadata?.artifactUri ??
          (persistedAttachment.url.startsWith("orvlet-artifact://")
            ? persistedAttachment.url
            : undefined);
        ref =
          artifactUri ??
          (!persistedAttachment.url.startsWith("data:") ? persistedAttachment.url : input.ref);
      }
      // message row It will be first followed FilePart The Closed Closed; Target part It is not visible yet
      // Used by the current projection Authorized input.ref, It is not possible to create a short-time preview failure window.
    }
    return { ref, mediaType, ...(artifactUri ? { artifactUri } : {}) };
  };
  return {
    readToolResultArtifact: (uri) =>
      artifactStore.readToolResultArtifact({ uri, trace: traceContext }),
    // wire/staging The whole course is decoded chunk; Only complete checksum commit Only after
    // CLI Recovery in the process data-URL artifact Form and maintain provider Read the chain compatible.
    writePromptAttachment: async (input) => {
      const artifact = await artifactStore.writeToolResultArtifact({
        content: `data:${input.mime};base64,${Buffer.from(input.bytes).toString("base64")}`,
        contentType: "text/plain",
        retention: "session",
        sessionId,
        toolCallId: `prompt-attachment-upload-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
        toolName: "prompt-attachment:upload",
        trace: traceContext,
      });
      if (
        input.mime.startsWith("image/") ||
        input.mime.startsWith("video/") ||
        input.mime.split(";", 1)[0]?.trim().toLowerCase() === "application/pdf"
      ) {
        // Generous media can only rebuild cache; real IO Failure does not destroy durable data URL, The final request will be again ensure.
        void artifactStore
          .primeMediaAttachmentPath?.({
            bytes: input.bytes,
            mediaType: input.mime,
            uri: artifact.uri,
          })
          .catch(() => undefined);
      }
      return { ref: artifact.uri };
    },
    resolvePromptAttachmentStoredReferences: async (input) => {
      if (input.attachmentIndices.length > TASK_SHARE_ATTACHMENT_PAGE_SIZE || input.attachmentIndices.some((index) => !Number.isSafeInteger(index) || index < 0)) {
        throw new Error("Invalid stored attachment selection.");
      }
      const resolutions = await sharingRecovery.resolveStoredReferences(
        input.messageId,
        input.attachmentIndices,
      );
      return resolutions.map((resolved): {
        attachmentIndex: number;
        ref?: string;
        mime: string;
        bytes?: number;
        available?: boolean;
        provenance?: "stored" | "recovered-legacy";
        prepared?: boolean;
      } => resolved.available
        ? {
            attachmentIndex: resolved.attachmentIndex,
            ref: resolved.ref,
            mime: resolved.mime,
            bytes: resolved.bytes,
            provenance: resolved.provenance,
            prepared: resolved.prepared,
          }
        : {
            attachmentIndex: resolved.attachmentIndex,
            available: false,
            mime: resolved.mime,
            ...(resolved.bytes === undefined ? {} : { bytes: resolved.bytes }),
          });
    },
    readPromptAttachment: async (input) => {
      if (input.range) {
        if (input.messageId === undefined || input.attachmentIndex === undefined) {
          throw new Error("This attachment has no stored sharing copy.");
        }
        // A sharing range names exactly the owner-advertised reference. Legacy paths are read only
        // by the owner recovery above, never by the range reader.
        const shared = await sharingRecovery.resolveRead(
          input.messageId,
          input.attachmentIndex,
          input.ref,
        );
        if (!artifactStore.readPromptArtifactRange) {
          throw new Error("This attachment has no stored sharing copy.");
        }
        return artifactStore.readPromptArtifactRange({ uri: shared.ref, ...input.range });
      }
      const { ref, mediaType } = await resolvePromptAttachment(input);
      // Reading must remain session runtime within : artifact go to session store, The path to the present
      // FileSystemPort, SSH/WSL/Docker It is the right remote file system.
      if (ref.startsWith("orvlet-artifact://")) {
        const artifact = await artifactStore.readToolResultArtifact({
          uri: ref,
          // Data URL base64 and sealed-file headers are bounded before decoding.
          maxBytes: Math.ceil(input.maxBytes / 3) * 4 + 64 * 1024,
          trace: traceContext,
        });
        if (mediaType === "text/markdown" && artifact.contentType === "text/markdown") {
          const bytes = Buffer.from(artifact.content, "utf8");
          if (bytes.byteLength > input.maxBytes) throw new Error("fault.attachment.previewTooLarge");
          return { bytes, mediaType };
        }
        return decodePromptAttachmentDataUrl(artifact.content, mediaType, input.maxBytes);
      }
      const read = await fileSystemPort.readBinaryFile({
        path: ref,
        maxBytes: input.maxBytes,
        trace: traceContext,
      });
      return { bytes: read.content, mediaType };
    },
    statPromptAttachment: async (input) => {
      const { ref, mediaType, artifactUri } = await resolvePromptAttachment(input);
      if (artifactUri) {
        if (!artifactStore.statToolResultArtifact) {
          throw new OrvletAttachmentFaultError(ORVLET_ATTACHMENT_FAULT_CODES.statUnsupported);
        }
        const result = await artifactStore.statToolResultArtifact({
          uri: artifactUri,
          trace: traceContext,
        });
        return {
          totalBytes: result.bytes,
          mediaType: result.contentType || mediaType,
          ...(result.mtimeMs === undefined ? {} : { mtimeMs: result.mtimeMs }),
        };
      }
      const result = await fileSystemPort.stat({ path: ref, trace: traceContext });
      if (result.kind !== "file") {
        // directory/Symbol link/Disappeared all means “This attachment is no longer a shared file,” with the stability code thrown,
        // let share Pre-examination is processed according to determined classification, not by the wrong text guess.
        throw new OrvletAttachmentFaultError(ORVLET_ATTACHMENT_FAULT_CODES.statNotFile);
      }
      return {
        totalBytes: result.sizeBytes,
        mediaType,
        ...(result.mtimeMs === undefined ? {} : { mtimeMs: result.mtimeMs }),
      };
    },
    resolvePromptAttachmentPreviewSource: async (input) => {
      const resolved = await resolvePromptAttachment(input);
      if (!resolved.mediaType.startsWith("video/")) return { kind: "chunked" };
      if (resolved.artifactUri) {
        if (!artifactStore.ensureMediaAttachmentPath) return { kind: "chunked" };
        try {
          const materialized = await artifactStore.ensureMediaAttachmentPath({
            uri: resolved.artifactUri,
            mediaType: resolved.mediaType,
          });
          if (materialized.status === "ready" && materialized.path.trim()) {
            return {
              kind: "local_path",
              path: materialized.path,
              mediaType: resolved.mediaType,
            };
          }
        } catch {
          // artifact It remains unchanged fact; derivative failure only permits gateway Back to artifact chunk.
        }
        return { kind: "chunked" };
      }
      if (isAbsolute(resolved.ref)) {
        return {
          kind: "local_path",
          path: resolved.ref,
          mediaType: resolved.mediaType,
        };
      }
      return { kind: "chunked" };
    },
  };
}

export function decodePromptAttachmentDataUrl(
  content: string,
  fallbackMime: string,
  maxBytes: number,
): { bytes: Uint8Array; mediaType: string } {
  const commaIndex = content.indexOf(",");
  const headerParts =
    content.slice(0, "data:".length).toLowerCase() === "data:" && commaIndex >= 0
      ? content.slice("data:".length, commaIndex).split(";")
      : [];
  const mediaType = (headerParts.shift()?.trim() || fallbackMime).split(";", 1)[0]!.toLowerCase();
  const payload = commaIndex >= 0 ? content.slice(commaIndex + 1) : "";
  if (
    headerParts.at(-1)?.trim().toLowerCase() !== "base64" ||
    !/^[A-Za-z0-9+/]*={0,2}$/u.test(payload) ||
    payload.length % 4 !== 0
  ) {
    throw new Error("fault.attachment.previewArtifactInvalid");
  }
  if (attachmentPreviewKind(mediaType) === undefined) {
    throw new Error("fault.attachment.previewNotMedia");
  }
  const bytes = Buffer.from(payload, "base64");
  if (bytes.byteLength > maxBytes) {
    throw new Error("fault.attachment.previewTooLarge");
  }
  return { bytes, mediaType };
}
