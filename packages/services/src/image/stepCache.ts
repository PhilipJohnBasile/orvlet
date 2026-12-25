// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface StepCacheKeyInput {
  modelId: string;
  revision?: string;
  prompt: string;
  negativePrompt?: string;
  seed: number;
  width: number;
  height: number;
  steps: number;
  guidance: number;
  strength?: number;
  stepIndex: number;
  sourceImageSha256?: string;
  referenceImageSha256s?: readonly string[];
  maskSha256?: string;
}

export interface CachedStepEntry {
  key: string;
  stepIndex: number;
  sha256: string;
  bytes: number;
  createdAt: number;
  payload?: Uint8Array;
  filePath?: string;
}

export interface StepCacheStats {
  hits: number;
  misses: number;
  evictions: number;
  corruptions: number;
  entries: number;
  totalBytes: number;
}

export interface ImageEditStepCacheOptions {
  maxEntries?: number;
  maxBytes?: number;
  cacheDir?: string;
  now?: () => number;
}

function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * Bounded content-addressed LRU cache for image editing intermediate steps/latents.
 * Reuses identical steps across repeated edits and evicts oldest entries by count or byte budget.
 */
export class ImageEditStepCache {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly cacheDir: string | undefined;
  private readonly now: () => number;
  private readonly entries = new Map<string, CachedStepEntry>();
  private totalBytes = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private corruptions = 0;

  constructor(options: ImageEditStepCacheOptions = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? 64);
    this.maxBytes = Math.max(1024, options.maxBytes ?? 256 * 1024 * 1024);
    this.cacheDir = options.cacheDir;
    this.now = options.now ?? (() => Date.now());
  }

  static computeKey(input: StepCacheKeyInput): string {
    const canonical = {
      modelId: input.modelId.trim(),
      revision: input.revision?.trim() ?? "",
      prompt: input.prompt.trim().replace(/\s+/gu, " "),
      negativePrompt: (input.negativePrompt ?? "").trim().replace(/\s+/gu, " "),
      seed: input.seed,
      width: input.width,
      height: input.height,
      steps: input.steps,
      guidance: input.guidance,
      strength: input.strength ?? 1,
      stepIndex: input.stepIndex,
      sourceImageSha256: input.sourceImageSha256 ?? "",
      referenceImageSha256s: [...(input.referenceImageSha256s ?? [])],
      maskSha256: input.maskSha256 ?? "",
    };
    return sha256Hex(JSON.stringify(canonical));
  }

  async put(key: string, stepIndex: number, payload: Uint8Array): Promise<CachedStepEntry> {
    if (!/^[a-f0-9]{64}$/u.test(key)) {
      throw new Error(`Invalid step cache key: ${key}`);
    }
    if (payload.byteLength > this.maxBytes) {
      throw new Error(`Step payload (${payload.byteLength} bytes) exceeds maxBytes (${this.maxBytes}).`);
    }
    const existing = this.entries.get(key);
    if (existing) {
      this.entries.delete(key);
      this.totalBytes -= existing.bytes;
    }

    const digest = sha256Hex(payload);
    let filePath: string | undefined;
    if (this.cacheDir) {
      await mkdir(this.cacheDir, { recursive: true });
      filePath = join(this.cacheDir, `${key}.bin`);
      const tmp = `${filePath}.${process.pid}.tmp`;
      await writeFile(tmp, payload);
      await rename(tmp, filePath);
    }

    const entry: CachedStepEntry = {
      key,
      stepIndex,
      sha256: digest,
      bytes: payload.byteLength,
      createdAt: this.now(),
      ...(filePath ? { filePath } : { payload: new Uint8Array(payload) }),
    };

    await this.evictUntilFits(entry.bytes);
    this.entries.set(key, entry);
    this.totalBytes += entry.bytes;
    return { ...entry };
  }

  async get(key: string): Promise<{ hit: true; entry: CachedStepEntry; payload: Uint8Array } | { hit: false }> {
    const existing = this.entries.get(key);
    if (!existing) {
      this.misses += 1;
      return { hit: false };
    }
    let payload: Uint8Array;
    if (existing.payload) {
      payload = new Uint8Array(existing.payload);
    } else if (existing.filePath) {
      try {
        payload = new Uint8Array(await readFile(existing.filePath));
      } catch {
        await this.removeEntry(key, existing);
        this.misses += 1;
        this.corruptions += 1;
        return { hit: false };
      }
    } else {
      await this.removeEntry(key, existing);
      this.misses += 1;
      return { hit: false };
    }

    if (sha256Hex(payload) !== existing.sha256) {
      await this.removeEntry(key, existing);
      this.misses += 1;
      this.corruptions += 1;
      return { hit: false };
    }

    // Touch LRU order.
    this.entries.delete(key);
    this.entries.set(key, existing);
    this.hits += 1;
    return { hit: true, entry: { ...existing }, payload };
  }

  async invalidate(key: string): Promise<boolean> {
    const existing = this.entries.get(key);
    if (!existing) return false;
    await this.removeEntry(key, existing);
    return true;
  }

  async clear(): Promise<void> {
    for (const [k, v] of [...this.entries.entries()]) {
      await this.removeEntry(k, v);
    }
  }

  stats(): StepCacheStats {
    return {
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      corruptions: this.corruptions,
      entries: this.entries.size,
      totalBytes: this.totalBytes,
    };
  }

  private async removeEntry(key: string, entry: CachedStepEntry): Promise<void> {
    this.entries.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
    if (entry.filePath) {
      await unlink(entry.filePath).catch(() => undefined);
    }
  }

  private async evictUntilFits(incomingBytes: number): Promise<void> {
    while (this.entries.size >= this.maxEntries || this.totalBytes + incomingBytes > this.maxBytes) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      if (!oldest) break;
      await this.removeEntry(oldestKey, oldest);
      this.evictions += 1;
    }
  }
}
