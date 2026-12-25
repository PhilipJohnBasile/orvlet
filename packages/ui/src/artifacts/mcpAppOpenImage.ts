// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Validation for in-page image lightbox notifications sent from visual replies over the MCP Apps
// bridge (`orvlet/notifications/open-image`, specs/visual-replies.md).

export interface McpAppOpenImageRequest {
  index?: number;
  src?: string;
  name?: string;
  fallbackFromHtml?: boolean;
  images?: ReadonlyArray<{ src: string; name: string }>;
}

const OPEN_IMAGE_SRC_PATTERN =
  /^(?:data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml);base64,[a-z0-9+/=\s]+|https?:\/\/\S+)$/iu;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeOpenImageSrc(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && OPEN_IMAGE_SRC_PATTERN.test(value.trim());
}

export function parseOpenImageNotification(params: Record<string, unknown>): McpAppOpenImageRequest | null {
  const index =
    typeof params.index === "number" && Number.isInteger(params.index) && params.index >= 0
      ? params.index
      : undefined;
  const name = typeof params.name === "string" && params.name.trim() ? params.name.trim().slice(0, 160) : undefined;
  const src = isSafeOpenImageSrc(params.src) ? params.src.trim() : undefined;
  const fallbackFromHtml = params.fallbackFromHtml === true;
  const images = Array.isArray(params.images)
    ? params.images
        .slice(0, 64)
        .flatMap((entry) => {
          if (!isRecord(entry) || !isSafeOpenImageSrc(entry.src)) return [];
          const entryName =
            typeof entry.name === "string" && entry.name.trim() ? entry.name.trim().slice(0, 160) : "Image";
          return [{ src: entry.src.trim(), name: entryName }];
        })
    : undefined;
  if (!src && !fallbackFromHtml && (!images || images.length === 0)) return null;
  return {
    ...(index !== undefined ? { index } : {}),
    ...(src ? { src } : {}),
    ...(name ? { name } : {}),
    ...(fallbackFromHtml ? { fallbackFromHtml: true } : {}),
    ...(images && images.length > 0 ? { images } : {}),
  };
}
