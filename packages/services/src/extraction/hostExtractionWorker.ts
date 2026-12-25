// Worker thread for CPU-bound extraction on the Local Host (specs/code-map.md, "Extraction";
// specs/knowledge-collections.md, "What is indexed"): Tree-sitter parsing of code map files, Office
// document text, and the user's Find in files expression (specs/find-in-files.md). It runs one task at a time; the client enforces a time budget per task
// and terminates the worker when a task exceeds it, so the Host's event loop never runs these.
import { parentPort } from "node:worker_threads";
import { extractOfficeDocumentText } from "@orvlet/shared/office-text";
import { applyWorkspaceReplace, findInText } from "@orvlet/shared/workspace-find-replace";
import { createInProcessCodeMapParser, type CodeMapParser } from "../code-map/codeMapParser.js";
import type { ExtractionTask } from "./extractionTask.js";

let parser: Promise<CodeMapParser> | undefined;

async function run(task: ExtractionTask): Promise<unknown> {
  if (task.kind === "readSession") {
    const { readTaskMessagesCold } = await import("../session/appControlIdempotency.js");
    return readTaskMessagesCold(task.params, task.scope);
  }
  if (task.kind === "parse") {
    parser ??= createInProcessCodeMapParser();
    return (await parser).parse(task.text, task.language);
  }
  if (task.kind === "regexFind") return findInText(task.text, new RegExp(task.source, task.flags), task.limit);
  if (task.kind === "regexReplace") {
    return applyWorkspaceReplace(task.text, new RegExp(task.source, task.flags), task.replacement);
  }
  return extractOfficeDocumentText(task.bytes, task.officeKind);
}

parentPort?.on("message", (message: { id: number; task: ExtractionTask }) => {
  run(message.task).then(
    (result) => parentPort?.postMessage({ id: message.id, ok: true, result }),
    (error: unknown) =>
      parentPort?.postMessage({ id: message.id, ok: false, error: error instanceof Error ? error.message : String(error) }),
  );
});

// Loaded: the client starts each task's time budget only after this.
parentPort?.postMessage({ ready: true });
