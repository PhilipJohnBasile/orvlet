// Tasks the Host's extraction worker runs (see hostExtractionWorker.ts).
import type { CodeMapLanguage } from "@orvlet/shared";
import type { OfficeDocumentKind } from "@orvlet/shared/office-text";

export type ExtractionTask =
  | { kind: "readSession"; params: import("../session/appControlSessionTypes.js").ReadTaskMessagesColdParams;
      scope: import("../session/appControlSessionTypes.js").ColdPageScope }
  | { kind: "parse"; text: string; language: CodeMapLanguage }
  | { kind: "office"; bytes: Uint8Array; officeKind: OfficeDocumentKind }
  // Find in files (specs/find-in-files.md): the user's expression runs here, never on the Host's
  // event loop, so a catastrophic pattern costs only the task's time budget.
  | { kind: "regexFind"; source: string; flags: string; text: string; limit: number }
  | { kind: "regexReplace"; source: string; flags: string; text: string; replacement: string };
