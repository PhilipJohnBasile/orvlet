import type { Options } from "tsup";

// Keep the ZIP reader's CommonJS access to Node built-ins private to the disposable process.
// Main, Host and their shared ESM chunks must not inherit this loader.
export const documentWorkerBuild = {
  name: "document-extraction",
  entry: { documentExtractionWorker: "../services/src/document-extraction/documentExtractionWorker.ts" },
  outDir: "out/documents",
  format: "esm",
  platform: "node",
  target: "node22",
  splitting: false,
  noExternal: [/.*/],
  banner: {
    js: 'import { createRequire as createWorkerRequire } from "node:module"; const require = createWorkerRequire(import.meta.url);',
  },
} satisfies Options;
