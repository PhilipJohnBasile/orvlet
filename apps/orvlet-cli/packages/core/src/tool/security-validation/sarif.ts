// SARIF 2.1.0 export and import of the findings ledger (specs/security-finding-validation.md,
// "SARIF 2.1.0"). Pure. An imported claim is stored as data and never becomes evidence.

import { createHash } from "node:crypto";
import {
  GIT_COMMIT_ID_PATTERN,
  SECURITY_FINDING_FINGERPRINT_PATTERN,
  SECURITY_FINDING_ID_PATTERN,
  SECURITY_FINDING_ORIGINS,
  SECURITY_LEDGER_MAX_FINDINGS,
  type SecurityFindingOrigin,
  type SecurityFindingRecord,
  type SecurityFindingState,
  type SecurityThreatModel,
} from "@orvlet/contracts";
import { findingId } from "./ledger.js";

export const SARIF_SCHEMA_URI = "https://json.schemastore.org/sarif-2.1.0.json";
export const SARIF_TOOL_NAME = "Orvlet security validation";
const FINDING_FINGERPRINT_KEY = "orvletFinding/v1";
const SCAN_FINGERPRINT_KEY = "orvletScan/v1";

export function repositoryUri(workspaceIdentity: string): string {
  return `urn:orvlet:workspace:${createHash("sha256").update(workspaceIdentity).digest("hex").slice(0, 16)}`;
}

function level(state: SecurityFindingState): "error" | "warning" | "note" {
  if (state === "reproduced" || state === "patch_proposed" || state === "patch_retested" || state === "patch_reviewed") return "error";
  if (state === "candidate") return "warning";
  return "note";
}

function kind(state: SecurityFindingState): "fail" | "review" | "pass" | "notApplicable" {
  if (state === "candidate" || state === "not_reproduced") return "review";
  if (state === "repair_verified") return "pass";
  if (state === "dismissed") return "notApplicable";
  return "fail";
}

export function exportSarif(
  findings: readonly SecurityFindingRecord[],
  model: SecurityThreatModel | undefined,
  workspaceIdentity: string,
): Record<string, unknown> {
  const threats = new Map((model?.threats ?? []).map((threat) => [threat.id, threat]));
  const byRevision = new Map<string, SecurityFindingRecord[]>();
  for (const finding of findings) {
    const list = byRevision.get(finding.revision) ?? [];
    list.push(finding);
    byRevision.set(finding.revision, list);
  }
  const runs = [...byRevision.entries()].map(([revision, list]) => {
    const ruleIds = [...new Set(list.map((finding) => finding.threatId))].sort();
    return {
      tool: {
        driver: {
          name: SARIF_TOOL_NAME,
          rules: ruleIds.map((id) => {
            const threat = threats.get(id);
            return {
              id,
              name: id,
              shortDescription: { text: threat?.title ?? id },
              ...(threat?.category ? { properties: { category: threat.category } } : {}),
            };
          }),
        },
      },
      versionControlProvenance: [{ repositoryUri: repositoryUri(workspaceIdentity), revisionId: revision }],
      originalUriBaseIds: { SRCROOT: { description: { text: "The repository root at revisionId" } } },
      results: list.map((finding) => ({
        ruleId: finding.threatId,
        ruleIndex: ruleIds.indexOf(finding.threatId),
        level: level(finding.state),
        kind: kind(finding.state),
        message: { text: `${finding.title}: ${finding.message}` },
        locations: [
          {
            physicalLocation: {
              artifactLocation: { uri: finding.file, uriBaseId: "SRCROOT" },
              region: { startLine: finding.line },
            },
          },
        ],
        partialFingerprints: {
          [FINDING_FINGERPRINT_KEY]: finding.id,
          ...(finding.fingerprint ? { [SCAN_FINGERPRINT_KEY]: finding.fingerprint } : {}),
        },
        ...(finding.state === "dismissed"
          ? {
              suppressions: [
                {
                  kind: "external",
                  status: "accepted",
                  justification: [...finding.reviews].reverse().find((review) => review.decision === "dismiss")?.note ?? "Dismissed by the user",
                },
              ],
            }
          : {}),
        properties: {
          orvlet: {
            id: finding.id,
            title: finding.title,
            message: finding.message,
            state: finding.state,
            origin: finding.importedOrigin ?? finding.origin,
            revision: finding.revision,
            blob: finding.blob,
            ...(finding.introducedIn ? { introducedIn: finding.introducedIn } : {}),
            ...(finding.rule ? { rule: finding.rule } : {}),
            ...(finding.fingerprint ? { fingerprint: finding.fingerprint } : {}),
            ...(finding.reachability ? { reachability: finding.reachability } : {}),
            ...(finding.patch ? { patchSha256: finding.patch.sha256 } : {}),
            validations: finding.validations.map(({ outputTail: _tail, ...record }) => record),
            reviews: finding.reviews,
            // An entry the tools did not trust: its claimed state and origin are not evidence.
            ...(finding.unverified ? { unverified: finding.unverified.reason } : {}),
          },
        },
      })),
    };
  });
  return { $schema: SARIF_SCHEMA_URI, version: "2.1.0", runs };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim().slice(0, max) : undefined;
}

export interface SarifImport {
  findings: SecurityFindingRecord[];
  problems: string[];
}

/**
 * Candidates from a SARIF 2.1.0 document. `threatIds` are the threat model's ids; results naming
 * another rule are reported and skipped. Every imported finding is a candidate.
 */
export function importSarif(json: unknown, threatIds: ReadonlySet<string>, now: string): SarifImport | { error: string } {
  if (!isRecord(json) || json.version !== "2.1.0" || !Array.isArray(json.runs)) return { error: "The file is not a SARIF 2.1.0 log (version 2.1.0 with runs)." };
  const findings: SecurityFindingRecord[] = [];
  const problems: string[] = [];
  let count = 0;
  for (const [runIndex, run] of json.runs.entries()) {
    if (!isRecord(run) || !Array.isArray(run.results)) continue;
    const provenance = Array.isArray(run.versionControlProvenance) && isRecord(run.versionControlProvenance[0]) ? run.versionControlProvenance[0] : undefined;
    const runRevision = text(provenance?.revisionId, 40);
    for (const [resultIndex, result] of run.results.entries()) {
      const where = `runs[${runIndex}].results[${resultIndex}]`;
      if (++count > SECURITY_LEDGER_MAX_FINDINGS) {
        problems.push(`More than ${SECURITY_LEDGER_MAX_FINDINGS} results; the rest were not imported.`);
        return { findings, problems };
      }
      if (!isRecord(result)) {
        problems.push(`${where}: not an object.`);
        continue;
      }
      const orvlet = isRecord(result.properties) && isRecord(result.properties.orvlet) ? result.properties.orvlet : {};
      const ruleId = text(result.ruleId, 64);
      const location = Array.isArray(result.locations) && isRecord(result.locations[0]) ? result.locations[0] : undefined;
      const physical = isRecord(location?.physicalLocation) ? location.physicalLocation : undefined;
      const file = text(isRecord(physical?.artifactLocation) ? physical.artifactLocation.uri : undefined, 4096);
      const startLine = isRecord(physical?.region) ? physical.region.startLine : undefined;
      const message = text(isRecord(result.message) ? result.message.text : undefined, 2000);
      const revision = text(orvlet.revision, 40) ?? runRevision;
      if (!ruleId || !file || typeof startLine !== "number" || !Number.isInteger(startLine) || startLine < 1 || !message) {
        problems.push(`${where}: ruleId, a physical location with startLine and message.text are required.`);
        continue;
      }
      if (!threatIds.has(ruleId)) {
        problems.push(`${where}: the rule ${ruleId} is not a threat in the threat model.`);
        continue;
      }
      if (!revision || !GIT_COMMIT_ID_PATTERN.test(revision)) {
        problems.push(`${where}: no full commit id (properties.orvlet.revision or versionControlProvenance[0].revisionId).`);
        continue;
      }
      if (file.includes("://") || file.startsWith("/") || file.split("/").includes("..")) {
        problems.push(`${where}: the location must be a path relative to the repository root.`);
        continue;
      }
      const blob = text(orvlet.blob, 40);
      const originalOrigin = text(orvlet.origin, 20);
      const importedOrigin = SECURITY_FINDING_ORIGINS.includes(originalOrigin as SecurityFindingOrigin) ? (originalOrigin as SecurityFindingOrigin) : undefined;
      const fingerprints = isRecord(result.partialFingerprints) ? result.partialFingerprints : {};
      const declaredId = text(fingerprints[FINDING_FINGERPRINT_KEY], 20);
      const scanFingerprint = text(orvlet.fingerprint, 30) ?? text(fingerprints[SCAN_FINGERPRINT_KEY], 30);
      const introducedIn = text(orvlet.introducedIn, 40);
      const claimed = text(orvlet.state, 100) ?? (Array.isArray(result.suppressions) && result.suppressions.length > 0 ? "suppressed" : text(result.kind, 100));
      // The original id is kept when it is well formed, so a round trip keeps the identity.
      const id = declaredId && SECURITY_FINDING_ID_PATTERN.test(declaredId)
        ? declaredId
        : findingId({ threatId: ruleId, file, line: startLine, revision, origin: "import" });
      findings.push({
        id,
        threatId: ruleId,
        title: text(orvlet.title, 200) ?? ruleId,
        message: text(orvlet.message, 2000) ?? message,
        file,
        line: startLine,
        revision,
        blob: blob && GIT_COMMIT_ID_PATTERN.test(blob) ? blob : "0".repeat(40),
        ...(introducedIn && GIT_COMMIT_ID_PATTERN.test(introducedIn) ? { introducedIn } : {}),
        origin: "import",
        ...(importedOrigin && importedOrigin !== "import" ? { importedOrigin } : {}),
        ...(text(orvlet.rule, 200) ? { rule: text(orvlet.rule, 200)! } : {}),
        ...(scanFingerprint && SECURITY_FINDING_FINGERPRINT_PATTERN.test(scanFingerprint) ? { fingerprint: scanFingerprint } : {}),
        state: "candidate",
        ...(claimed ? { importedState: claimed } : {}),
        validations: [],
        reviews: [],
        createdAt: now,
        updatedAt: now,
      });
    }
  }
  return { findings, problems };
}
