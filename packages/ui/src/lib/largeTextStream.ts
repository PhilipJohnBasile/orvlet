// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import {
  appendTextPage, decodeTextPage, MAX_DISPLAY_LINES, PREVIEW_RANGE_BYTES,
  type DecodeRequest, type TextIndex, type TextPage,
} from "./largeTextIndex.js";

type RangeRead = (params: { path: string; offset: number; length: number }) => Promise<Uint8Array>;

function createPageReader(signal: AbortSignal) {
  if (typeof Worker === "undefined") {
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    return { read: async (request: DecodeRequest) => decodeTextPage(decoder, request), close() {} };
  }
  const worker = new Worker(new URL("./largeText.worker.ts", import.meta.url), {
    type: "module", name: "orvlet-large-text",
  });
  let fail: ((error: Error) => void) | undefined;
  let failure: Error | undefined;
  function close() {
    signal.removeEventListener("abort", close);
    worker.terminate();
    fail?.(new DOMException("Preview closed", "AbortError"));
    fail = undefined;
  }
  signal.addEventListener("abort", close, { once: true });
  worker.onerror = worker.onmessageerror = () => {
    failure = new Error("The text preview worker stopped unexpectedly.");
    fail?.(failure);
  };
  const read = (request: DecodeRequest) => new Promise<TextPage>((resolve, reject) => {
    if (failure || signal.aborted) return reject(failure ?? signal.reason);
    fail = reject;
    worker.onmessage = ({ data }: MessageEvent<TextPage | { error: string }>) => {
      fail = undefined;
      if (data && "error" in data && typeof data.error === "string") return reject(new Error(data.error));
      if (!data || !("text" in data) || typeof data.text !== "string" ||
          !(data.starts instanceof Uint32Array) || typeof data.skipLF !== "boolean" ||
          !Number.isInteger(data.breaks) || data.breaks < 0 || data.breaks > data.text.length ||
          data.starts.length !== Math.min(request.remaining, data.breaks)) {
        return reject(new Error("The text preview worker returned an invalid range."));
      }
      resolve(data);
    };
    worker.postMessage(request, [request.bytes.buffer as ArrayBuffer]);
  });
  return { read, close };
}

// Own each outgoing buffer. A service may return a slice of storage shared by other callers.
async function readPage(path: string, offset: number, size: number, read: RangeRead, signal: AbortSignal) {
  const bytes = new Uint8Array(size);
  for (let filled = 0; filled < size; ) {
    signal.throwIfAborted();
    const length = size - filled;
    const chunk = await read({ path, offset: offset + filled, length });
    signal.throwIfAborted();
    if (!chunk.byteLength || chunk.byteLength > length) {
      throw new Error("The file returned an unexpected range. Reopen it to refresh the preview.");
    }
    bytes.set(chunk, filled);
    filled += chunk.byteLength;
  }
  return bytes;
}

export async function streamTextPreview(params: {
  path: string; offset: number; end: number; index: TextIndex; signal: AbortSignal;
  readFileRange: RangeRead; onPage: (next: TextIndex, offset: number) => void;
}) {
  const { path, end, signal, readFileRange, onPage } = params;
  let { index, offset } = params;
  signal.throwIfAborted();
  const reader = createPageReader(signal);
  try {
    while (offset < end) {
      const length = Math.min(PREVIEW_RANGE_BYTES, end - offset);
      const bytes = await readPage(path, offset, length, readFileRange, signal);
      offset += length;
      const page = await reader.read({
        bytes, last: offset === end, previousCR: index.endsInCR,
        remaining: Math.max(0, MAX_DISPLAY_LINES - index.breaks),
      });
      signal.throwIfAborted();
      index = appendTextPage(index, page);
      onPage(index, offset);
    }
  } finally {
    reader.close();
  }
}
