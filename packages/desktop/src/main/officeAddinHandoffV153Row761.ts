// Ephemeral Office provenance (specs/office-addin-v153-row761.md), not authentication or a file ID.
export interface OfficeAddinHandoffV153Row761 {
  version: 1;
  requestId: string;
  documentId: string;
  host: "Word" | "Excel" | "PowerPoint";
  revision: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const HOSTS = new Set(["Word", "Excel", "PowerPoint"]);

/** Validate an untrusted wire envelope and return an immutable copy of its permitted fields. */
export function parseOfficeAddinHandoffV153Row761(
  value: unknown,
): OfficeAddinHandoffV153Row761 | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const fields = value as Record<string, unknown>;
  if (
    Object.keys(fields).length !== 5 ||
    fields.version !== 1 ||
    typeof fields.requestId !== "string" ||
    !UUID.test(fields.requestId) ||
    typeof fields.documentId !== "string" ||
    !UUID.test(fields.documentId) ||
    typeof fields.host !== "string" ||
    !HOSTS.has(fields.host) ||
    typeof fields.revision !== "number" ||
    !Number.isSafeInteger(fields.revision) ||
    fields.revision < 0
  )
    return null;
  return Object.freeze({
    version: 1,
    requestId: fields.requestId,
    documentId: fields.documentId,
    host: fields.host as OfficeAddinHandoffV153Row761["host"],
    revision: fields.revision,
  });
}
