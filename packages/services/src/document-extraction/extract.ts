import { execFile } from "node:child_process";
import { mkdtemp, link, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

export const SUPPORTED_DOCUMENT_EXTENSIONS = [
  ".docx",
  ".xlsx",
  ".pptx",
  ".odt",
  ".ods",
  ".odp",
  ".rtf",
  ".epub",
  ".ipynb",
] as const;

const formats = new Set<string>(SUPPORTED_DOCUMENT_EXTENSIONS);

export async function extractDocumentSidecar(input: string, timeoutMs = 30_000): Promise<string> {
  const path = resolve(input);
  const extension = extname(path).toLowerCase();
  if (!formats.has(extension)) throw new Error("Unsupported document format.");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000)
    throw new Error("Invalid extraction deadline.");
  const directory = await mkdtemp(path + ".extract-");
  const pending = join(directory, "text");
  const source = import.meta.url.endsWith(".ts");
  const worker = fileURLToPath(new URL(source ? "./documentExtractionWorker.ts" : "./documentExtractionWorker.js", import.meta.url));
  try {
    await promisify(execFile)(
      process.execPath,
      [
        "--max-old-space-size=192",
        ...(source ? ["--import", pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href] : []),
        worker,
        path,
        extension,
        pending,
      ],
      {
        // The desktop Host runs inside Electron Helper. A document must only start a Node child.
        env: {
          ELECTRON_RUN_AS_NODE: "1",
          ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
          ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
        },
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: 4096,
      },
    );
    await link(pending, path + ".txt");
    return path + ".txt";
  } catch {
    throw new Error("Document text extraction failed.");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export const extractDocumentToSidecar = extractDocumentSidecar;
