// Ledger integrity (specs/security-finding-validation.md, "Ledger integrity"). The findings ledger is
// a plain workspace file, so its states are never trusted as written: every finding the security
// tools write carries an HMAC-SHA256 seal made with a per-user key kept in Orvlet's private state
// (`~/.orvlet/cli/security-findings-seal.key`, which agent tools can never read or write) over the
// finding, the workspace identity and the ledger path, and every state must be backed by its own
// validation and review records. A head record in the same private folder keeps the last copy of
// every finding the tools wrote and a write counter, so an older sealed copy (rollback), a sealed
// finding from another ledger or repository (replay) and a removed finding (deletion) are detected:
// Orvlet's own copy is used and the tool result reports what the file had.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  SecurityLedgerHeadSchema,
  type SecurityFindingRecord,
  type SecurityFindingsLedger,
  type SecurityLedgerHead,
  type SecurityValidationRecord,
} from "@orvlet/contracts";
import { sha256 } from "./ledger.js";

export const SECURITY_SEAL_KEY_FILE_NAME = "security-findings-seal.key";
// v2 binds the workspace identity and ledger path; a v1 seal (no binding) is never accepted.
const SEAL_DOMAIN = "orvlet-security-finding-v2\0";
const HEAD_DOMAIN = "orvlet-security-ledger-head-v1\0";
const KEY_TEXT = /^[0-9a-f]{64}\n?$/u;

/** Where this user's seal key lives (always below the home folder's `.orvlet`, a private-state path). */
export function securitySealKeyPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.HOME?.trim() || homedir(), ".orvlet", "cli", SECURITY_SEAL_KEY_FILE_NAME);
}

/** The seal key, created on first use (0600, never overwritten). */
export async function loadSealKey(path: string = securitySealKeyPath()): Promise<Buffer | { error: string }> {
  const parse = (text: string): Buffer | { error: string } =>
    KEY_TEXT.test(text) ? Buffer.from(text.trim(), "hex") : { error: `The ledger seal key ${path} is not valid; findings cannot be checked. Move it aside to start a new key (existing findings then become unverified candidates).` };
  try {
    return parse(await readFile(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { error: `The ledger seal key could not be read (${(error as Error).message}).` };
  }
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, `${randomBytes(32).toString("hex")}\n`, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") return { error: `The ledger seal key could not be created (${(error as Error).message}).` };
  }
  try {
    return parse(await readFile(path, "utf8"));
  } catch (error) {
    return { error: `The ledger seal key could not be read (${(error as Error).message}).` };
  }
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined);
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** What a seal and a head record are bound to: the workspace identity and the ledger's workspace path. */
export interface LedgerBinding {
  identity: string;
  ledger: string;
}

function sealOf(finding: SecurityFindingRecord, key: Buffer, binding: LedgerBinding): string {
  const { seal: _seal, ...rest } = finding;
  return createHmac("sha256", key)
    .update(SEAL_DOMAIN)
    .update(canonical({ identity: binding.identity, ledger: binding.ledger }))
    .update("\0")
    .update(canonical(rest))
    .digest("hex");
}

export function sealFinding(finding: SecurityFindingRecord, key: Buffer, binding: LedgerBinding): SecurityFindingRecord {
  return { ...finding, seal: sealOf(finding, key, binding) };
}

function hexEqual(a: string | undefined, b: string): boolean {
  if (!a || !/^[0-9a-f]{64}$/u.test(a)) return false;
  return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

function sealMatches(finding: SecurityFindingRecord, key: Buffer, binding: LedgerBinding): boolean {
  return hexEqual(finding.seal, sealOf(finding, key, binding));
}

function passed(record: SecurityValidationRecord): boolean {
  return !record.error && !record.reproduced && record.regression?.passed !== false;
}

/** Why the finding's state is not backed by its own records, or undefined. */
export function stateEvidenceProblem(finding: SecurityFindingRecord): string | undefined {
  const state = finding.state;
  if (state === "candidate") return undefined;
  if (finding.patch && sha256(finding.patch.content) !== finding.patch.sha256) return "the stored patch does not match its hash";
  const atRevision = finding.validations.filter((record) => record.kind === "reproduce" && record.revision === finding.revision && !record.error);
  const reproduced = atRevision.some((record) => record.reproduced);
  switch (state) {
    case "reproduced":
      return reproduced ? undefined : "reproduced without a reproduction at the finding's revision";
    case "not_reproduced":
      return atRevision.some((record) => !record.reproduced) ? undefined : "not_reproduced without a reproduction run at the finding's revision";
    case "dismissed":
      return finding.reviews.at(-1)?.decision === "dismiss" ? undefined : "dismissed without the user's dismiss review";
    default:
      break;
  }
  // The patch states.
  if (!reproduced) return `${state} without a reproduction at the finding's revision`;
  const patch = finding.patch;
  if (!patch) return `${state} without a stored patch`;
  if (state === "patch_proposed") return undefined;
  const retest = [...finding.validations].reverse().find((record) => record.kind === "patch_retest" && record.patchSha256 === patch.sha256);
  if (!retest || retest.patchApplied !== true || !passed(retest)) return `${state} without a passing retest of the current patch`;
  if (state === "patch_retested") return undefined;
  const approved = finding.reviews.some((review) => review.decision === "approve_patch" && review.patchSha256 === patch.sha256);
  if (!approved) return `${state} without the user's approval of the current patch`;
  if (state === "patch_reviewed") return undefined;
  const verified = finding.validations.some(
    (record) => record.kind === "repair_verify" && record.revision !== finding.revision && record.patchSha256 === patch.sha256 && passed(record),
  );
  return verified ? undefined : "repair_verified without a passing repair verification at a later commit";
}

/** The finding kept as an unverified import candidate (nothing deleted: its records go to `unverified`). */
function downgrade(finding: SecurityFindingRecord, problem: string): SecurityFindingRecord {
  if (finding.state === "candidate" && finding.origin === "import" && finding.validations.length === 0 && finding.reviews.length === 0 && !finding.patch) {
    // Nothing to downgrade: it is already an unvalidated claim.
    return { ...finding, seal: undefined };
  }
  const { seal: _seal, patch, validations, reviews, ...rest } = finding;
  return {
    ...rest,
    origin: "import",
    importedOrigin: finding.importedOrigin ?? finding.origin,
    state: "candidate",
    importedState: finding.state,
    validations: [],
    reviews: [],
    unverified: { reason: problem, ...(patch ? { patch } : {}), validations, reviews },
  };
}

/** The finding as the tools may use it: sealed for this ledger and consistent, or downgraded to an unverified candidate. */
export function checkedFinding(finding: SecurityFindingRecord, key: Buffer, binding: LedgerBinding): { finding: SecurityFindingRecord; problem?: string } {
  const problem = !sealMatches(finding, key, binding)
    ? "it was not written by Orvlet's security tools for this ledger in this workspace on this computer (missing or wrong seal)"
    : stateEvidenceProblem(finding);
  if (!problem) return { finding };
  return { finding: downgrade(finding, problem), problem };
}

export function checkLedger(ledger: SecurityFindingsLedger, key: Buffer, binding: LedgerBinding): { ledger: SecurityFindingsLedger; downgraded: string[] } {
  const reconciled = reconcileLedger({ file: ledger, key, binding, revisionExists: () => true });
  return { ledger: reconciled.ledger, downgraded: reconciled.downgraded };
}

// ---------------- Head record (rollback, replay and deletion) ----------------

export interface ReconciledLedger {
  ledger: SecurityFindingsLedger;
  /** Findings read as unverified candidates, with the reason. */
  downgraded: string[];
  /** Differences between the file and Orvlet's head record (rollback, removal, replaced copies). */
  integrity: string[];
  /** The write counter the next write continues from. */
  sequence: number;
}

/**
 * The trusted view of a ledger. With a head record, Orvlet's own last copy of every finding wins:
 * a file copy that differs from it (an older sealed copy or an edit) is reported and replaced, a
 * finding missing from the file is reported and restored, and an entry the head never held is an
 * unverified candidate. Every finding must also be sealed for this binding, backed by its records,
 * and name a revision that exists in this repository.
 */
export function reconcileLedger(input: {
  file: SecurityFindingsLedger | undefined;
  head?: SecurityLedgerHead;
  key: Buffer;
  binding: LedgerBinding;
  revisionExists: (revision: string) => boolean;
}): ReconciledLedger {
  const { file, head, key, binding } = input;
  const downgraded: string[] = [];
  const integrity: string[] = [];
  const check = (finding: SecurityFindingRecord, extra?: string): SecurityFindingRecord => {
    const problem = extra ?? (!input.revisionExists(finding.revision) ? `its revision ${finding.revision.slice(0, 12)} is not a commit in this repository` : undefined);
    const checked = problem ? { finding: downgrade(finding, problem), problem } : checkedFinding(finding, key, binding);
    if (checked.problem) downgraded.push(`${finding.id}: ${checked.problem}`);
    return checked.finding;
  };
  const fileFindings = file?.findings ?? [];
  if (!head) {
    return { ledger: { version: 1, findings: fileFindings.map((finding) => check(finding)) }, downgraded, integrity, sequence: file?.sequence ?? 0 };
  }
  const fileById = new Map<string, SecurityFindingRecord>();
  for (const finding of fileFindings) if (!fileById.has(finding.id)) fileById.set(finding.id, finding);
  if (!file) {
    integrity.push(`The ledger file is missing; Orvlet's record of its ${head.findings.length} finding(s) (write ${head.sequence}) was used.`);
  } else if ((file.sequence ?? 0) !== head.sequence) {
    integrity.push(
      `The ledger file is write ${file.sequence ?? 0} but Orvlet's record is at write ${head.sequence}: it is an older or replaced copy, so Orvlet's record was used.`,
    );
  }
  const findings: SecurityFindingRecord[] = [];
  const headIds = new Set<string>();
  for (const recorded of head.findings) {
    headIds.add(recorded.id);
    const inFile = fileById.get(recorded.id);
    if (file && !inFile) {
      integrity.push(`${recorded.id} (${recorded.state}) was removed from the file outside the security tools; Orvlet's record was restored.`);
    } else if (inFile && canonical(inFile) !== canonical(recorded)) {
      const how = sealMatches(inFile, key, binding)
        ? `an earlier sealed copy (state ${inFile.state}) was written back`
        : `the file's copy (state ${inFile.state}) was changed outside the security tools`;
      integrity.push(`${recorded.id}: ${how}; Orvlet's record (state ${recorded.state}) was used.`);
    }
    findings.push(check(recorded));
  }
  for (const finding of fileFindings) {
    if (headIds.has(finding.id)) continue;
    headIds.add(finding.id);
    const extra = sealMatches(finding, key, binding)
      ? "it is sealed but Orvlet's record of this ledger never held it (copied from another copy of the ledger)"
      : undefined;
    findings.push(check(finding, extra));
  }
  return { ledger: { version: 1, findings }, downgraded, integrity, sequence: Math.max(head.sequence, file?.sequence ?? 0) };
}

/** Where the head record of one ledger lives: next to the seal key, so it is private state too. */
export function ledgerHeadPath(binding: LedgerBinding, keyPath: string = securitySealKeyPath()): string {
  const hash = sha256(`${binding.identity}\0${binding.ledger}`).slice(0, 32);
  return join(dirname(keyPath), `${SECURITY_SEAL_KEY_FILE_NAME}.head-${hash}.json`);
}

function headMac(head: Omit<SecurityLedgerHead, "mac">, key: Buffer): string {
  return createHmac("sha256", key).update(HEAD_DOMAIN).update(canonical(head)).digest("hex");
}

/** The head record of this ledger, none when Orvlet never wrote it, or why it cannot be used. */
export async function readLedgerHead(path: string, key: Buffer, binding: LedgerBinding): Promise<{ head?: SecurityLedgerHead } | { error: string }> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    return { error: `Orvlet's record of ${binding.ledger} could not be read (${(error as Error).message}).` };
  }
  const damaged = `Orvlet's record of ${binding.ledger} (${path}) is damaged, so the ledger cannot be checked. Move that file aside to start a new record; the ledger's findings are then checked again as written.`;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { error: damaged };
  }
  const parsed = SecurityLedgerHeadSchema.safeParse(json);
  if (!parsed.success) return { error: damaged };
  const { mac, ...rest } = parsed.data;
  if (!hexEqual(mac, headMac(rest, key)) || rest.identity !== binding.identity || rest.ledger !== binding.ledger) return { error: damaged };
  return { head: parsed.data };
}

/** Replaces the head record atomically (mode 0600). */
export async function writeLedgerHead(path: string, head: Omit<SecurityLedgerHead, "mac">, key: Buffer): Promise<void> {
  const record: SecurityLedgerHead = { ...head, mac: headMac(head, key) };
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  // The temporary name keeps the private prefix, so it is private state too.
  const temporary = `${path}.tmp-${randomBytes(6).toString("hex")}`;
  try {
    await writeFile(temporary, `${JSON.stringify(record)}\n`, { flag: "wx", mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** The ledger and head record of the next write: every finding sealed for this binding, the counter advanced. */
export function sealedWrite(
  findings: readonly SecurityFindingRecord[],
  key: Buffer,
  binding: LedgerBinding,
  previousSequence: number,
  at: string,
): { ledger: SecurityFindingsLedger; head: Omit<SecurityLedgerHead, "mac"> } {
  const sequence = previousSequence + 1;
  const sealed = findings.map((finding) => sealFinding(finding, key, binding));
  return {
    ledger: { version: 1, sequence, findings: sealed },
    head: { version: 1, identity: binding.identity, ledger: binding.ledger, sequence, findings: sealed, updatedAt: at },
  };
}
