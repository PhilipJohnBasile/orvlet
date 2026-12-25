export {
  SUPPORTED_DOCUMENT_EXTENSIONS,
  extractDocumentSidecar,
  extractDocumentToSidecar,
} from "./extract.js";

export {
  ATTACHMENT_SIDECAR_HANDOFF_HEADER,
  DEFAULT_SIDECAR_HANDOFF_TIMEOUT_MS,
  DOCUMENT_SIDECAR_EXTENSIONS,
  MAX_SIDECAR_HANDOFF_TIMEOUT_MS,
  appendAttachmentSidecarHandoff,
  formatAttachmentSidecarHandoffBlock,
  formatAttachmentSidecarHandoffLine,
  isSupportedDocumentSidecarPath,
  prepareAttachmentSidecarHandoff,
  resolveAttachmentSidecarLocalPath,
  type AttachmentSidecarHandoffResult,
  type DocumentSidecarDescriptor,
  type DocumentSidecarExtension,
  type DocumentSidecarHandoffAttachmentInput,
  type ExtractedDocumentSidecarDescriptor,
  type FallbackDocumentSidecarDescriptor,
  type PrepareAttachmentSidecarHandoffOptions,
} from "./attachmentSidecarHandoff.js";
