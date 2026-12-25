// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Sandboxed local published-theme registry (`{userData}/themes/`, specs/themes.md, WS-2E).
 * Uses `O_NOFOLLOW | O_NONBLOCK` reads, bounded file sizes, raster image magic-byte validation,
 * and atomic write/rollback so theme switches never follow symlinks or leave corrupt files.
 */
import { constants } from "node:fs";
import { mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import {
  CUSTOM_THEME_BACKGROUND_MAX_BYTES,
  checkPublishedThemeContrast,
  isPublishableThemeId,
  publishedThemeFileSchema,
  type PublishedThemeFile,
} from "@orvlet/shared/custom-theme-css";
import type { PublishedThemeSummary } from "@orvlet/shared/mcp-bridge-theme";

const MAX_THEME_JSON_BYTES = 160 * 1024;
const MAX_PUBLISHED_THEMES = 32;
const MAX_TOTAL_THEME_BYTES = 2 * 1024 * 1024;
const NO_FOLLOW_READ_FLAGS =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const TEMP_WRITE_FLAGS =
  constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);

export interface ResolvedBackgroundAsset {
  dataUrl: string;
  mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  byteLength: number;
}

export interface PublishedThemeRecord {
  id: string;
  theme: PublishedThemeFile;
  contrastWarnings: string[];
  resolvedBackgroundDataUrl?: string;
}

export interface PublishThemeOutcome extends PublishedThemeRecord {
  revert: () => Promise<void>;
}

export interface CustomThemeStore {
  listPublishedThemes(): Promise<PublishedThemeSummary[]>;
  readTheme(themeId: string): Promise<PublishedThemeRecord | null>;
  publishTheme(themeId: string, rawTheme: unknown): Promise<PublishThemeOutcome>;
  deleteTheme(themeId: string): Promise<boolean>;
  resolveBackgroundAsset(backgroundImagePath: string): Promise<ResolvedBackgroundAsset>;
}

export function detectRasterImageMime(
  buffer: Uint8Array,
): ResolvedBackgroundAsset["mimeType"] | null {
  if (buffer.byteLength >= 8) {
    if (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    ) {
      return "image/png";
    }
  }
  if (buffer.byteLength >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buffer.byteLength >= 12 &&
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return "image/webp";
  }
  if (
    buffer.byteLength >= 6 &&
    buffer[0] === 0x47 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x38 &&
    (buffer[4] === 0x37 || buffer[4] === 0x39) &&
    buffer[5] === 0x61
  ) {
    return "image/gif";
  }
  return null;
}

async function readBoundedRegularFile(
  filePath: string,
  maxBytes: number,
  options: { budget?: { remaining: number }; prefixBytes?: number } = {},
): Promise<Buffer> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filePath, NO_FOLLOW_READ_FLAGS);
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new Error("Theme asset must be a regular file.");
    }
    if (info.size > Math.min(maxBytes, options.budget?.remaining ?? maxBytes)) {
      throw new Error(`Theme file exceeds the ${Math.round(maxBytes / 1024)} KB size limit.`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunk = Buffer.alloc(
      Math.min(options.prefixBytes ?? 64 * 1024, Math.max(1, info.size || 4096)),
    );
    while (true) {
      const length = Math.min(
        chunk.length,
        options.budget?.remaining ?? chunk.length,
        options.prefixBytes === undefined ? chunk.length : options.prefixBytes - total,
      );
      if (length === 0) {
        if (options.budget && (await handle.stat()).size > total) {
          throw new Error("Published themes directory exceeds the 2 MiB total storage limit.");
        }
        break;
      }
      const { bytesRead } = await handle.read(chunk, 0, length, null);
      if (bytesRead === 0) break;
      if (options.budget) options.budget.remaining -= bytesRead;
      total += bytesRead;
      if (total > maxBytes) {
        throw new Error(`Theme file exceeds the ${Math.round(maxBytes / 1024)} KB size limit.`);
      }
      chunks.push(Buffer.from(chunk.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, total);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ELOOP") {
      throw new Error("Refusing to follow symbolic link for theme file.");
    }
    throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(tempPath, TEMP_WRITE_FLAGS, 0o600);
    await handle.writeFile(content, "utf8");
    await handle.close();
    handle = null;
    await rename(tempPath, filePath);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

function themeFilePath(themesDir: string, themeId: string): string {
  if (!isPublishableThemeId(themeId)) {
    throw new Error(`Invalid published theme id "${themeId}".`);
  }
  const target = resolve(themesDir, `${themeId}.json`);
  const base = resolve(themesDir);
  if (!target.startsWith(`${base}/`) && !target.startsWith(`${base}\\`)) {
    throw new Error("Theme path escaped the themes directory.");
  }
  return target;
}

export function createCustomThemeStore(options: {
  themesDir: string;
  now?: () => Date;
}): CustomThemeStore {
  const { themesDir } = options;
  const now = options.now ?? (() => new Date());

  const readBackgroundAsset = async (backgroundImagePath: string, signatureOnly = false) => {
    const trimmed = backgroundImagePath.trim();
    if (!trimmed || trimmed.includes("\0") || trimmed.includes("..")) {
      throw new Error("Background image path must be a safe local file path.");
    }
    if (/^(?:https?:|file:|data:|javascript:|\/\/)/iu.test(trimmed)) {
      throw new Error("Remote or URL background images are blocked; choose a local raster image.");
    }
    const candidatePath = isAbsolute(trimmed) ? resolve(trimmed) : resolve(themesDir, trimmed);
    const bytes = await readBoundedRegularFile(candidatePath, CUSTOM_THEME_BACKGROUND_MAX_BYTES,
      signatureOnly ? { prefixBytes: 12 } : {});
    const mimeType = detectRasterImageMime(bytes);
    if (!mimeType) {
      throw new Error("Background image must be a valid PNG, JPEG, WebP, or GIF raster file.");
    }
    return { bytes, mimeType };
  };

  const resolveBackgroundAsset = async (backgroundImagePath: string): Promise<ResolvedBackgroundAsset> => {
    const { bytes, mimeType } = await readBackgroundAsset(backgroundImagePath);
    return {
      dataUrl: `data:${mimeType};base64,${bytes.toString("base64")}`,
      mimeType,
      byteLength: bytes.byteLength,
    };
  };

  const readTheme = async (
    themeId: string,
    budget?: { remaining: number },
  ): Promise<PublishedThemeRecord | null> => {
    if (!isPublishableThemeId(themeId)) return null;
    const filePath = themeFilePath(themesDir, themeId);
    let rawBuffer: Buffer;
    try {
      rawBuffer = await readBoundedRegularFile(filePath, MAX_THEME_JSON_BYTES, { budget });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") return null;
      throw error;
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(rawBuffer.toString("utf8"));
    } catch {
      throw new Error(`Published theme "${themeId}" is not valid JSON.`);
    }
    const parsed = publishedThemeFileSchema.safeParse(decoded);
    if (!parsed.success) {
      throw new Error(
        `Published theme "${themeId}" failed validation: ${parsed.error.issues[0]?.message ?? "invalid theme"}.`,
      );
    }
    const theme = parsed.data;
    const contrastWarnings = checkPublishedThemeContrast(theme).map((warning) => warning.message);
    let resolvedBackgroundDataUrl: string | undefined;
    if (theme.backgroundImagePath && budget) {
      await readBackgroundAsset(theme.backgroundImagePath, true);
    } else if (theme.backgroundImagePath) {
      const asset = await resolveBackgroundAsset(theme.backgroundImagePath);
      resolvedBackgroundDataUrl = asset.dataUrl;
    }
    return {
      id: themeId,
      theme,
      contrastWarnings,
      ...(resolvedBackgroundDataUrl ? { resolvedBackgroundDataUrl } : {}),
    };
  };

  const listPublishedThemes = async (): Promise<PublishedThemeSummary[]> => {
    let entries: string[];
    try {
      entries = await readdir(themesDir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") return [];
      throw error;
    }
    const summaries: PublishedThemeSummary[] = [];
    const budget = { remaining: MAX_TOTAL_THEME_BYTES };
    let examined = 0;
    for (const entry of entries.sort()) {
      if (!entry.endsWith(".json")) continue;
      const themeId = entry.slice(0, -".json".length);
      if (!isPublishableThemeId(themeId)) continue;
      if (examined >= MAX_PUBLISHED_THEMES || budget.remaining === 0) break;
      examined += 1;
      try {
        const record = await readTheme(themeId, budget);
        if (!record) continue;
        summaries.push({
          id: record.id,
          name: record.theme.name,
          hasCss: Boolean(record.theme.css?.trim()),
          hasBackgroundImage: Boolean(record.theme.backgroundImagePath),
          ...(record.theme.updatedAt ? { updatedAt: record.theme.updatedAt } : {}),
          contrastWarningCount: record.contrastWarnings.length,
        });
      } catch {
        // Skip unreadable or symlinked entries without crashing theme listing.
      }
    }
    return summaries;
  };

  const publishTheme = async (themeId: string, rawTheme: unknown): Promise<PublishThemeOutcome> => {
    const filePath = themeFilePath(themesDir, themeId);
    const parsed = publishedThemeFileSchema.safeParse(rawTheme);
    if (!parsed.success) {
      throw new Error(parsed.error.issues[0]?.message ?? "Theme payload is invalid.");
    }
    const theme: PublishedThemeFile = {
      ...parsed.data,
      updatedAt: now().toISOString(),
    };
    let resolvedBackgroundDataUrl: string | undefined;
    if (theme.backgroundImagePath) {
      const asset = await resolveBackgroundAsset(theme.backgroundImagePath);
      resolvedBackgroundDataUrl = asset.dataUrl;
    }

    await mkdir(themesDir, { recursive: true, mode: 0o700 });
    const serialized = `${JSON.stringify(theme, null, 2)}\n`;
    const serializedBytes = Buffer.byteLength(serialized, "utf8");
    if (serializedBytes > MAX_THEME_JSON_BYTES) {
      throw new Error("Published theme exceeds the 160 KB file limit.");
    }

    let previousContent: string | null = null;
    try {
      previousContent = (await readBoundedRegularFile(filePath, MAX_THEME_JSON_BYTES)).toString("utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT") throw error;
    }

    const existingEntries = await readdir(themesDir).catch(() => [] as string[]);
    const jsonFiles = existingEntries.filter((name) => name.endsWith(".json"));
    if (previousContent === null && jsonFiles.length >= MAX_PUBLISHED_THEMES) {
      throw new Error(`At most ${MAX_PUBLISHED_THEMES} published themes may be stored.`);
    }
    let totalBytes = serializedBytes;
    for (const fileName of jsonFiles) {
      if (fileName === `${themeId}.json`) continue;
      try {
        const buf = await readBoundedRegularFile(join(themesDir, fileName), MAX_THEME_JSON_BYTES);
        totalBytes += buf.byteLength;
      } catch {
        // Ignore broken entries in quota sum.
      }
    }
    if (totalBytes > MAX_TOTAL_THEME_BYTES) {
      throw new Error("Published themes directory exceeds the 2 MiB total storage limit.");
    }

    await atomicWriteFile(filePath, serialized);
    const contrastWarnings = checkPublishedThemeContrast(theme).map((warning) => warning.message);

    const revert = async (): Promise<void> => {
      if (previousContent === null) {
        await unlink(filePath).catch(() => undefined);
      } else {
        await atomicWriteFile(filePath, previousContent).catch(() => undefined);
      }
    };

    return {
      id: themeId,
      theme,
      contrastWarnings,
      ...(resolvedBackgroundDataUrl ? { resolvedBackgroundDataUrl } : {}),
      revert,
    };
  };

  const deleteTheme = async (themeId: string): Promise<boolean> => {
    const filePath = themeFilePath(themesDir, themeId);
    try {
      await unlink(filePath);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") return false;
      throw error;
    }
  };

  return {
    listPublishedThemes,
    readTheme,
    publishTheme,
    deleteTheme,
    resolveBackgroundAsset,
  };
}
