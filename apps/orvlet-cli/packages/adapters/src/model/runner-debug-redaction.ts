import { sanitizeModelNetworkHeaders } from "./runner-network-headers.js";

export function sanitizeModelIODebugRecord(
  record: Record<string, unknown>,
  redactCredentials?: (value: string) => string,
): Record<string, unknown> {
  const request = sanitizeModelIOSectionHeaders(asRecord(record.request));
  const response = sanitizeModelIOSectionHeaders(asRecord(record.response));
  return redactModelIOImageAndVideoData({
    ...record,
    ...(request ? { request } : {}),
    ...(response ? { response } : {}),
  }, redactCredentials) as Record<string, unknown>;
}

function sanitizeModelIOSectionHeaders(
  section: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!section || !Object.hasOwn(section, "headers")) {
    return section;
  }
  return {
    ...section,
    headers: sanitizeModelNetworkHeaders(section.headers),
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

// within dataUrl, AI SDK image/file and provider wire The media is different
// Distributed in the calling party de-allergy will be missed image/video form; united in model-I/O Closing the border to process.
function redactModelIOImageAndVideoData(
  value: unknown,
  redactCredentials?: (value: string) => string,
): unknown {
  if (typeof value === "string") return redactCredentials?.(value) ?? value;
  if (Array.isArray(value)) {
    return value.map((item) => redactModelIOImageAndVideoData(item, redactCredentials));
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  const record = value as Record<string, unknown>;
  const rawDataMediaType =
    record.type === "base64" && typeof record.media_type === "string"
      ? record.media_type
      : (record.type === "file" || record.type === "image") && typeof record.mediaType === "string"
        ? record.mediaType
        : undefined;
  const rawDataKey = record.type === "image" ? "image" : "data";
  const isRawImageOrVideo = isImageOrVideoMimeType(rawDataMediaType);
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(record)) {
    const safeKey = redactCredentials?.(key) ?? key;
    if (typeof child === "string") {
      const dataUrlMimeType = readDataUrlMimeType(child);
      if (isImageOrVideoMimeType(dataUrlMimeType)) {
        const summary = `[${key} omitted from model-io: ${dataUrlMimeType}, ${child.length} chars]`;
        result[safeKey] = redactCredentials?.(summary) ?? summary;
        continue;
      }
      if (key === rawDataKey && isRawImageOrVideo) {
        const summary = `[${key} omitted from model-io: ${rawDataMediaType}, ${child.length} chars]`;
        result[safeKey] = redactCredentials?.(summary) ?? summary;
        continue;
      }
    }
    result[safeKey] = redactModelIOImageAndVideoData(child, redactCredentials);
  }
  return result;
}

function readDataUrlMimeType(dataUrl: string): string {
  const match = /^data:([^;,]+)[;,]/.exec(dataUrl);
  return match?.[1] ?? "unknown";
}

function isImageOrVideoMimeType(mimeType: string | undefined): boolean {
  // MIME type The size of the writing is not sensitive, and the direct comparison will allow the non-standard size of the written writing to circumvent the log de-sensitive.
  const normalized = mimeType?.trim().toLowerCase();
  return normalized?.startsWith("image/") === true || normalized?.startsWith("video/") === true;
}

const REDACTED_METADATA_USER_ID = "[REDACTED]";

// Orvlet no longer sends Anthropic metadata.user_id. A user-supplied provider option can still
// carry one, so debug records keep redacting it before anything is written to disk.
export function redactAnthropicRequestMetadata(value: unknown): unknown {
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as unknown;
      const redacted = redactAnthropicRequestMetadata(parsed);
      return redacted === parsed ? value : JSON.stringify(redacted);
    } catch {
      return value;
    }
  }
  if (!isRecord(value)) {
    return value;
  }

  let result = value;
  const wireMetadata = isRecord(value.metadata) ? value.metadata : undefined;
  if (wireMetadata && wireMetadata.user_id !== undefined) {
    result = {
      ...result,
      metadata: {
        ...wireMetadata,
        user_id: REDACTED_METADATA_USER_ID,
      },
    };
  }

  const providerOptions = isRecord(value.providerOptions) ? value.providerOptions : undefined;
  const anthropicOptions = isRecord(providerOptions?.anthropic)
    ? providerOptions.anthropic
    : undefined;
  const providerMetadata = isRecord(anthropicOptions?.metadata)
    ? anthropicOptions.metadata
    : undefined;
  if (providerOptions && anthropicOptions && providerMetadata?.userId !== undefined) {
    result = {
      ...result,
      providerOptions: {
        ...providerOptions,
        anthropic: {
          ...anthropicOptions,
          metadata: {
            ...providerMetadata,
            userId: REDACTED_METADATA_USER_ID,
          },
        },
      },
    };
  }

  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
