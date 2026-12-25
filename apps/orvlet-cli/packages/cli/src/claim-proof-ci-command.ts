// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// `orvlet claim verify-hardened` / `orvlet claim proof-ci` (#3417, #3362,
// specs/council-r2-wave-b1-cli-wiring.md): pure-CPU verification for verifier-receipt hardening
// (FM #51/#53c/#57 + RFC-V02 pre_registered_capsule) and proof-integrity CI recomputation +
// per-component runtime receipt validation. No runtime, no GPU, no network, no writes.
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { verifyImmutableHoldoutSeal } from "@orvlet/shared/node/holdout-seal-store";
import {
  recomputePairedBootstrapCI,
  validateComponentReceipts,
  verifyClaimedPairedBootstrapCI,
  type ClaimedPairedBootstrapCI,
  type PairedBootstrapSummary,
} from "@orvlet/shared/cli-and-ops/proof-integrity-validator";
import { validatePreRegisteredCapsule } from "@orvlet/shared/verifier-receipt-hardening";
import {
  defaultAuditLexer,
  evaluateHardeningSection,
  type ProofCiViolation,
} from "./claim-proof-ci-hardening.js";

export { defaultAuditLexer, type ProofCiViolation };

const MAX_BUNDLE_BYTES = 64 * 1024 * 1024;
const MAX_KEY_BYTES = 64 * 1024;
const SUBCOMMANDS = new Set(["verify-hardened", "proof-ci", "proof-integrity"]);

export const CLAIM_PROOF_CI_USAGE = `Usage:
  orvlet claim verify-hardened <bundle.json> [--public-key-file <pem>] [--tolerance <num>] [--registered-sha256 <hex>] [--verified-headers-file <path>] [--prior-capsule-file <path>] [--prior-sha256 <hex>] [--json] [--cwd <dir>]
  orvlet claim proof-ci <bundle.json> [--public-key-file <pem>] [--tolerance <num>] [--json] [--cwd <dir>]

Verify hardened verifier-receipt gates (#3417: FM #51 audit-suite uniqueness, FM #53c sandbox probes
& isolated witness, FM #57 speculative reachability, anti-TOCTOU staging snapshots, RFC-V02 pre_registered_capsule) and proof-integrity
gates (#3362: paired-bootstrap CI + exact McNemar recomputation & per-component loader/format receipts).
Exit codes: 0 all checks passed, 1 verification gate failed, 2 invalid arguments/file/empty bundle.
`;

export interface ClaimProofCiCommandContext {
  readonly argv: readonly string[];
  readonly stdout: NodeJS.WritableStream;
  readonly stderr: NodeJS.WritableStream;
  readonly cwd: string;
}

const asObj = (val: unknown): Record<string, unknown> =>
  typeof val === "object" && val !== null && !Array.isArray(val) ? (val as Record<string, unknown>) : {};

/** True when `argv` invokes `verify-hardened`, `proof-ci`, or `proof-integrity`. */
export function isClaimProofCiSubcommand(argv: readonly string[]): boolean {
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--cwd") {
      i += 1;
      continue;
    }
    if (token.startsWith("--cwd=") || token.startsWith("-")) continue;
    return SUBCOMMANDS.has(token);
  }
  return false;
}

function parseProofCiArgs(argv: readonly string[]) {
  return parseArgs({
    args: [...argv],
    options: {
      cwd: { type: "string" }, json: { type: "boolean" },
      "public-key-file": { type: "string" }, tolerance: { type: "string" },
      "registered-sha256": { type: "string" }, "verified-headers-file": { type: "string" },
      "prior-capsule-file": { type: "string" }, "prior-sha256": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    strict: true, allowPositionals: true,
  });
}

function usageErr(context: ClaimProofCiCommandContext, json: boolean, gate: string, reason: string, withHelp = false): number {
  if (json) {
    context.stdout.write(
      `${JSON.stringify({ object: "orvlet.claimProofCi", status: "usage_error", exitCode: 2, checks: {}, violations: [{ gate, reason }], details: {} }, null, 2)}\n`,
    );
  }
  context.stderr.write(withHelp ? `${reason}\n\n${CLAIM_PROOF_CI_USAGE}` : `${reason}\n`);
  return 2;
}

export async function runClaimProofCiSubcommand(context: ClaimProofCiCommandContext): Promise<number> {
  const wantsJson = context.argv.includes("--json");
  let parsed: ReturnType<typeof parseProofCiArgs>;
  try {
    parsed = parseProofCiArgs(context.argv);
  } catch (error) {
    return usageErr(context, wantsJson, "cli", error instanceof Error ? error.message : String(error), true);
  }

  const { values, positionals } = parsed;
  if (values.help) {
    context.stdout.write(CLAIM_PROOF_CI_USAGE);
    return 0;
  }
  const [action, fileArg, extra] = positionals;
  if (!action || !SUBCOMMANDS.has(action) || !fileArg || extra !== undefined) {
    return usageErr(context, values.json === true, "cli", "Expected exactly one proof bundle JSON path.", true);
  }

  let cliTolerance: number | undefined;
  if (values.tolerance !== undefined) {
    const num = Number(values.tolerance);
    if (!Number.isFinite(num) || num < 0) {
      return usageErr(context, values.json === true, "cli", "--tolerance must be a non-negative finite number.", true);
    }
    cliTolerance = num;
  }

  const baseDir = resolve(context.cwd, values.cwd ?? ".");
  let fallbackPubKey: string | undefined;
  if (values["public-key-file"]) {
    const keyPath = resolve(baseDir, values["public-key-file"].trim());
    try {
      const info = await stat(keyPath);
      if (!info.isFile() || info.size > MAX_KEY_BYTES) throw new Error("invalid key file");
      fallbackPubKey = await readFile(keyPath, "utf8");
    } catch {
      return usageErr(context, values.json === true, "cli", `Cannot read public key file ${JSON.stringify(keyPath)}.`);
    }
  }

  const bundlePath = resolve(baseDir, fileArg);
  let bundle: Record<string, unknown>;
  try {
    const info = await stat(bundlePath);
    if (!info.isFile() || info.size > MAX_BUNDLE_BYTES) throw new Error("unreadable");
    const parsedJson = JSON.parse(await readFile(bundlePath, "utf8")) as unknown;
    if (typeof parsedJson !== "object" || parsedJson === null || Array.isArray(parsedJson)) throw new Error("not-object");
    bundle = parsedJson as Record<string, unknown>;
  } catch {
    return usageErr(context, values.json === true, "bundle", `Cannot read ${JSON.stringify(bundlePath)} as a JSON object proof bundle.`);
  }

  const checks: Record<string, boolean> = {};
  const violations: ProofCiViolation[] = [];
  const details: Record<string, unknown> = {};
  let sectionsEvaluated = 0;

  if (bundle.preRegisteredCapsule !== undefined || bundle.pre_registered_capsule !== undefined) {
    sectionsEvaluated += 1;
    let capsuleVal: unknown;
    let registeredSha = "";
    let headersObj: Record<string, string> = {};
    let prior: { capsule: unknown; sha256: string } | undefined;
    if (bundle.preRegisteredCapsule !== undefined) {
      const pre = asObj(bundle.preRegisteredCapsule);
      capsuleVal = pre.capsule;
      registeredSha = typeof pre.registeredSha256 === "string" ? pre.registeredSha256 : (values["registered-sha256"] ?? "");
      headersObj = asObj(pre.verifiedReceiptHeaders) as Record<string, string>;
      prior = typeof pre.prior === "object" && pre.prior !== null ? (pre.prior as { capsule: unknown; sha256: string }) : undefined;
    } else {
      capsuleVal = bundle;
      registeredSha = values["registered-sha256"] ?? "";
      if (values["verified-headers-file"]) {
        try {
          headersObj = asObj(JSON.parse(await readFile(resolve(baseDir, values["verified-headers-file"]), "utf8"))) as Record<string, string>;
        } catch {
          return usageErr(context, values.json === true, "cli", "Cannot read --verified-headers-file as JSON.");
        }
      }
      if (values["prior-capsule-file"]) {
        try {
          const priorCapsule = JSON.parse(await readFile(resolve(baseDir, values["prior-capsule-file"]), "utf8")) as unknown;
          prior = { capsule: priorCapsule, sha256: values["prior-sha256"] ?? "" };
        } catch {
          return usageErr(context, values.json === true, "cli", "Cannot read --prior-capsule-file as JSON.");
        }
      }
    }
    const res = validatePreRegisteredCapsule(capsuleVal, registeredSha, new Map(Object.entries(headersObj)), prior);
    checks.preRegisteredCapsule = res.ok;
    if (res.ok) details.preRegisteredCapsule = { sha256: res.sha256 };
    else violations.push({ gate: "preRegisteredCapsule", reason: res.reason });
  }

  if (typeof bundle.verifierHardening === "object" && bundle.verifierHardening !== null) {
    sectionsEvaluated += await evaluateHardeningSection(asObj(bundle.verifierHardening), baseDir, fallbackPubKey, checks, violations, details);
  }

  if (bundle.pairedBootstrap !== undefined) {
    sectionsEvaluated += 1;
    const pb = asObj(bundle.pairedBootstrap);
    try {
      const baseline = Array.isArray(pb.baseline) ? pb.baseline.map(Number) : [];
      const candidate = Array.isArray(pb.candidate) ? pb.candidate.map(Number) : [];
      const opts = {
        ...(typeof pb.resamples === "number" ? { resamples: pb.resamples } : {}),
        ...(typeof pb.alpha === "number" ? { alpha: pb.alpha } : {}),
        ...(typeof pb.seed === "number" ? { seed: pb.seed } : {}),
        ...(cliTolerance !== undefined ? { tolerance: cliTolerance } : typeof pb.tolerance === "number" ? { tolerance: pb.tolerance } : {}),
      };
      if (pb.claimed !== undefined) {
        const ciCheck = verifyClaimedPairedBootstrapCI(pb.claimed as ClaimedPairedBootstrapCI, baseline, candidate, opts);
        checks.pairedBootstrap = ciCheck.valid;
        details.pairedBootstrap = ciCheck;
        for (const mismatch of ciCheck.mismatches) violations.push({ gate: "pairedBootstrap", reason: mismatch });
      } else {
        const recomputed: PairedBootstrapSummary = recomputePairedBootstrapCI(baseline, candidate, opts);
        checks.pairedBootstrap = true;
        details.pairedBootstrap = { valid: true, recomputed, mismatches: [] };
      }
    } catch (error) {
      checks.pairedBootstrap = false;
      violations.push({ gate: "pairedBootstrap", reason: error instanceof Error ? error.message : String(error) });
    }
  }

  if (bundle.componentReceipts !== undefined) {
    sectionsEvaluated += 1;
    const compRes = validateComponentReceipts(bundle.componentReceipts);
    checks.componentReceipts = compRes.valid;
    details.componentReceipts = compRes;
    for (const err of compRes.errors) violations.push({ gate: "componentReceipts", reason: err });
  }
  if (bundle.holdoutSeal !== undefined) {
    sectionsEvaluated += 1;
    const rawSeal = asObj(bundle.holdoutSeal);
    const sealPath = typeof rawSeal.sealPath === "string" && rawSeal.sealPath.trim() ? resolve(baseDir, rawSeal.sealPath.trim()) : "";
    const sealRes = sealPath ? await verifyImmutableHoldoutSeal(sealPath) : { ok: false as const, code: "missing_seal_path", message: "holdoutSeal.sealPath must be a non-empty string." };
    checks.holdoutSeal = sealRes.ok;
    details.holdoutSeal = sealRes;
    if (!sealRes.ok) violations.push({ gate: "holdoutSeal", reason: `${sealRes.code}: ${sealRes.message}` });
  }

  if (sectionsEvaluated === 0) {
    return usageErr(
      context,
      values.json === true,
      "bundle",
      "Bundle contains zero verifiable sections (expected preRegisteredCapsule, verifierHardening, pairedBootstrap, or componentReceipts).",
    );
  }

  const passed = violations.length === 0;
  const exitCode: 0 | 1 = passed ? 0 : 1;
  if (values.json) {
    context.stdout.write(
      `${JSON.stringify({ object: "orvlet.claimProofCi", status: passed ? "passed" : "failed", exitCode, checks, violations, details }, null, 2)}\n`,
    );
  } else {
    context.stdout.write(`Hardened proof verification: ${passed ? "PASSED" : "FAILED"} (${Object.keys(checks).length} gate(s), ${violations.length} violation(s))\n`);
    for (const v of violations) context.stdout.write(`  - [${v.gate}] ${v.reason}\n`);
  }
  return exitCode;
}
