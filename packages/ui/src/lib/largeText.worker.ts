// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { decodeTextPage, type DecodeRequest } from "./largeTextIndex.js";

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
self.onmessage = ({ data }: MessageEvent<DecodeRequest>) => {
  try {
    const page = decodeTextPage(decoder, data);
    self.postMessage(page, { transfer: [page.starts.buffer as ArrayBuffer] });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : "Could not decode this file." });
  }
};
