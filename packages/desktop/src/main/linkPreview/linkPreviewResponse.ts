// Main-only bounded response decoding; compressed responses must finish successfully.
import type { IncomingMessage } from "node:http";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import type { LinkPreviewFailure } from "@orvlet/shared";

export class PreviewError extends Error {
  constructor(readonly reason: LinkPreviewFailure) {
    super(reason);
  }
}
export interface PreviewResponse {
  status: number;
  headers: IncomingMessage["headers"];
  body: Buffer;
  truncated: boolean;
}

export function readPreviewResponse(
  response: IncomingMessage,
  maxBytes: number,
  signal: AbortSignal,
  stopAt?: (text: string) => boolean,
): Promise<PreviewResponse> {
  return new Promise((resolve, reject) => {
    const encoding = String(response.headers["content-encoding"] ?? "identity")
      .trim()
      .toLowerCase();
    const decoder =
      encoding === "gzip"
        ? createGunzip()
        : encoding === "deflate"
          ? createInflate()
          : encoding === "br"
            ? createBrotliDecompress()
            : null;
    if (encoding !== "identity" && !decoder) {
      response.destroy();
      reject(new PreviewError("network"));
      return;
    }
    const source = decoder ?? response;
    const chunks: Buffer[] = [];
    let encodedBytes = 0,
      decodedBytes = 0,
      truncated = false,
      done = false,
      text = "";
    const cleanup = () => {
      signal.removeEventListener("abort", aborted);
      response.unpipe();
      response.destroy();
      decoder?.destroy();
    };
    const fail = (error: unknown) => {
      if (done) return;
      done = true;
      cleanup();
      reject(error);
    };
    const finish = () => {
      if (done) return;
      done = true;
      cleanup();
      resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: Buffer.concat(chunks),
        truncated,
      });
    };
    const aborted = () => fail(new PreviewError("timeout"));
    if (signal.aborted) {
      aborted();
      return;
    }
    signal.addEventListener("abort", aborted, { once: true });
    response.on("error", fail);
    response.on("aborted", () => fail(new PreviewError("network")));
    decoder?.on("error", () => fail(new PreviewError("network")));
    if ((decoder || !stopAt) && Number(response.headers["content-length"] ?? 0) > maxBytes) {
      fail(new PreviewError("tooLarge"));
      return;
    }
    if (decoder)
      response.on("data", (chunk: Buffer) => {
        encodedBytes += chunk.length;
        if (encodedBytes > maxBytes) fail(new PreviewError("tooLarge"));
      });
    source.on("data", (chunk: Buffer) => {
      if (done) return;
      const room = maxBytes - decodedBytes;
      if (chunk.length > room && (decoder || !stopAt)) {
        fail(new PreviewError("tooLarge"));
        return;
      }
      const piece = chunk.subarray(0, room);
      chunks.push(piece);
      decodedBytes += piece.length;
      if (stopAt && !decoder) {
        text += piece.toString("utf8");
        if (chunk.length > room || stopAt(text)) {
          truncated = chunk.length > room;
          finish();
        }
      }
    });
    source.on("end", finish);
    if (decoder) response.pipe(decoder);
  });
}
