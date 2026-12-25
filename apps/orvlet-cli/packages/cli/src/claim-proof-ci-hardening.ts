// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Hardening-section evaluators for `orvlet claim verify-hardened` / `proof-ci` (#3417).
import {
  hashUniqueAuditSuite,
  resolveSpeculativePolicy,
  validateSpeculativeReachability,
  validateStagingSnapshot,
  verifyHubCommit,
  verifyIsolatedWitness,
  verifySandboxProbes,
  type AuditLexer,
  type ParentVerifierPin,
  type StagingFilePin,
} from "@orvlet/shared/verifier-receipt-hardening";
import {
  loadStagingSnapshotBytes,
  verifySnapshotLocalImports,
  type LocalImportRequirement,
} from "./claim-staging-snapshot.js";

export interface ProofCiViolation {
  readonly gate: string;
  readonly reason: string;
}

const asObj = (val: unknown): Record<string, unknown> =>
  typeof val === "object" && val !== null && !Array.isArray(val) ? (val as Record<string, unknown>) : {};

/** Deterministic full-coverage lexer for `hashUniqueAuditSuite` (`FM #51`). */
export const defaultAuditLexer: AuditLexer = function* (source: string, language: string) {
  const hashComments = /^(?:python|py|ruby|rb|sh|bash|zsh|yaml|toml|r)$/iu.test(language.trim());
  let idx = 0;
  while (idx < source.length) {
    const rest = source.slice(idx);
    const ws = /^\s+/u.exec(rest);
    if (ws) {
      yield { kind: "whitespace", text: ws[0] };
      idx += ws[0].length;
      continue;
    }
    if (rest.startsWith("//") || (hashComments && rest.startsWith("#"))) {
      const nl = rest.indexOf("\n");
      const text = nl === -1 ? rest : rest.slice(0, nl);
      yield { kind: "comment", text };
      idx += text.length;
      continue;
    }
    if (rest.startsWith("/*")) {
      const end = rest.indexOf("*/", 2);
      const text = end === -1 ? rest : rest.slice(0, end + 2);
      yield { kind: "comment", text };
      idx += text.length;
      continue;
    }
    const quote = rest[0];
    if (quote === '"' || quote === "'" || quote === "`") {
      let end = 1;
      while (end < rest.length) {
        if (rest[end] === "\\") {
          end += 2;
          continue;
        }
        if (rest[end] === quote) {
          end += 1;
          break;
        }
        end += 1;
      }
      const text = rest.slice(0, Math.min(end, rest.length));
      yield { kind: "code", text };
      idx += text.length;
      continue;
    }
    const word = /^[A-Za-z0-9_$]+/u.exec(rest);
    const text = word ? word[0] : rest[0]!;
    yield { kind: "code", text };
    idx += text.length;
  }
};

function resolvePin(rawPin: unknown, fallbackPubKey: string | undefined): ParentVerifierPin {
  const rec = asObj(rawPin);
  return {
    ownerPublicKey: typeof rec.ownerPublicKey === "string" && rec.ownerPublicKey.trim() ? rec.ownerPublicKey : (fallbackPubKey ?? ""),
    verifierRevisionSha256: typeof rec.verifierRevisionSha256 === "string" ? rec.verifierRevisionSha256 : "",
    candidateRevision: typeof rec.candidateRevision === "string" ? rec.candidateRevision : "",
    sandboxProfileSha256: typeof rec.sandboxProfileSha256 === "string" ? rec.sandboxProfileSha256 : "",
  };
}

export async function evaluateHardeningSection(
  section: Record<string, unknown>,
  baseDir: string,
  fallbackPubKey: string | undefined,
  checks: Record<string, boolean>,
  violations: ProofCiViolation[],
  details: Record<string, unknown>,
): Promise<number> {
  let count = 0;

  if (section.auditSuite !== undefined) {
    count += 1;
    const suite = asObj(section.auditSuite);
    const famObj = asObj(suite.expectedFamilies) as Record<string, string>;
    const res = hashUniqueAuditSuite(suite.cases, new Map(Object.entries(famObj)), defaultAuditLexer);
    checks.auditSuite = res.ok;
    if (res.ok) details.auditSuite = { N: res.N, N_eff: res.N_eff, audit_suite_sha256: res.audit_suite_sha256 };
    else violations.push({ gate: "auditSuite", reason: res.reason });
  }

  if (section.sandboxProbes !== undefined) {
    count += 1;
    const sb = asObj(section.sandboxProbes);
    const rawExpected = asObj(sb.expectedProbeSources) as Record<string, Record<"filesystem" | "network" | "exec", string>>;
    const res = verifySandboxProbes(
      sb.evidence,
      new Map(Object.entries(rawExpected)),
      typeof sb.auditSuiteSha256 === "string" ? sb.auditSuiteSha256 : "",
      sb.attestation,
      resolvePin(sb.pin, fallbackPubKey),
    );
    checks.sandboxProbes = res.ok;
    if (res.ok) details.sandboxProbes = { probeCount: res.probeCount };
    else violations.push({ gate: "sandboxProbes", reason: res.reason });
  }

  if (section.isolatedWitness !== undefined) {
    count += 1;
    const wit = asObj(section.isolatedWitness);
    const res = verifyIsolatedWitness(
      wit.evidence,
      typeof wit.channelText === "string" ? wit.channelText : "",
      typeof wit.expectedNonceHex === "string" ? wit.expectedNonceHex : "",
      wit.attestation,
      resolvePin(wit.pin, fallbackPubKey),
    );
    checks.isolatedWitness = res.ok;
    if (!res.ok) violations.push({ gate: "isolatedWitness", reason: res.reason });
  }

  if (section.speculativeReachability !== undefined) {
    count += 1;
    const spec = asObj(section.speculativeReachability);
    const pol = resolveSpeculativePolicy(spec.policy);
    const reach = validateSpeculativeReachability(spec.receipt, spec.policy);
    checks.speculativeReachability = pol.ok && reach.ok;
    if (pol.ok && reach.ok) details.speculativePolicy = { version: pol.version, digest: pol.digest };
    else violations.push({ gate: "speculativeReachability", reason: !pol.ok ? pol.reason : !reach.ok ? reach.reason : "invalid" });
  }

  if (section.stagingSnapshot !== undefined) {
    count += 1;
    const st = asObj(section.stagingSnapshot);
    const rawFiles = asObj(st.files) as Record<string, string>;
    const rawBase64 = asObj(st.filesBase64) as Record<string, string>;
    const rawPins = asObj(st.pins) as Record<string, StagingFilePin>;
    const cfg = asObj(st.config);
    const entrypoints = Array.isArray(cfg.entrypoints) ? cfg.entrypoints.map(String) : [];
    const reqImports = Array.isArray(st.requiredLocalImports) ? (st.requiredLocalImports as LocalImportRequirement[]) : undefined;
    const loaded = await loadStagingSnapshotBytes({
      baseDir,
      ...(typeof st.stageDir === "string" && st.stageDir.trim() ? { stageDir: st.stageDir.trim() } : {}),
      utf8Files: rawFiles,
      base64Files: rawBase64,
    });
    if (!loaded.ok) {
      checks.stagingSnapshot = false;
      violations.push({ gate: "stagingSnapshot", reason: loaded.reason });
    } else {
      const snapRes = validateStagingSnapshot(
        loaded.files,
        new Map(Object.entries(rawPins)),
        {
          shortlistPath: typeof cfg.shortlistPath === "string" ? cfg.shortlistPath : "",
          shortlist_k: typeof cfg.shortlist_k === "number" ? cfg.shortlist_k : -1,
          entrypoints,
        },
        (snapshot) => {
          if (st.localImportsValid === false) return false;
          return verifySnapshotLocalImports(snapshot, entrypoints, reqImports);
        },
      );
      if (!snapRes.ok) {
        checks.stagingSnapshot = false;
        violations.push({ gate: "stagingSnapshot", reason: snapRes.reason });
      } else if (st.hubCommit !== undefined) {
        const hc = asObj(st.hubCommit);
        const hcPin = asObj(hc.pin);
        const hubRes = verifyHubCommit(
          snapRes.snapshot,
          hc.commit,
          {
            revision: typeof hcPin.revision === "string" ? hcPin.revision : "",
            snapshotSha256: typeof hcPin.snapshotSha256 === "string" ? hcPin.snapshotSha256 : snapRes.snapshot.snapshotSha256,
          },
          typeof hc.envRevisionOverride === "string" ? hc.envRevisionOverride : undefined,
        );
        checks.stagingSnapshot = hubRes.ok;
        if (hubRes.ok) details.stagingSnapshot = { snapshotSha256: snapRes.snapshot.snapshotSha256, revision: hubRes.revision };
        else violations.push({ gate: "hubCommit", reason: hubRes.reason });
      } else {
        checks.stagingSnapshot = true;
        details.stagingSnapshot = { snapshotSha256: snapRes.snapshot.snapshotSha256 };
      }
    }
  }

  return count;
}
