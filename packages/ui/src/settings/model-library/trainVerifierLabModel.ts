/**
 * Pure model of the Train -> Verifier lab card (specs/verifier-lab-surface.md): input parsing, request building and result
 * wording for the gold-set audit, the composite verifier and difficulty banding. No React, no I/O.
 */
import {
  splitCommandLine,
  verifierLabRequestWrapperSchema,
  type CompositeVerifierReport,
  type DifficultyBandReport,
  type StoredAudit,
  type VerifierAuditReport,
  type VerifierLabRequest,
  type VerifierLabRequestWrapper,
} from "@orvlet/shared";

export const labRequest = (request: VerifierLabRequest): VerifierLabRequestWrapper => verifierLabRequestWrapperSchema.parse({ op: "verifierLab", request });

/** A fraction from a text field, e.g. `0.1`; throws a message naming the field. */
export function parseFraction(text: string, label: string): number {
  const value = Number(text.trim());
  if (!text.trim() || !Number.isFinite(value) || value < 0 || value > 1) throw new Error(`${label} must be a number between 0 and 1.`);
  return value;
}

export function parseWholeNumber(text: string, label: string, min: number, max: number): number {
  const value = Number(text.trim());
  if (!text.trim() || !Number.isInteger(value) || value < min || value > max) throw new Error(`${label} must be a whole number from ${min} to ${max}.`);
  return value;
}

/** The verifier command line the user typed, as an argument vector (no shell). */
export function parseCommand(text: string, label: string): string[] {
  const argv = splitCommandLine(text);
  if (argv.length === 0) throw new Error(`Enter the ${label} command.`);
  if (!argv[0]!.startsWith("/") && argv[0]!.includes("/")) throw new Error(`The ${label} program must be an absolute path or a bare program name.`);
  return argv;
}

export const percent = (value: number | null): string => (value === null ? "n/a" : `${(value * 100).toFixed(1)}%`);

export function describeAudit(report: VerifierAuditReport): string[] {
  const lines = [
    `Gold set: ${report.good} good, ${report.bad} bad samples${report.errors ? `; the verifier errored on ${report.errors}` : ""}`,
    `False positives (bad samples passed): ${report.falsePositives} of ${report.bad} = ${percent(report.falsePositiveRate)}; 95% upper bound ${percent(report.falsePositiveUpper95)}; limit ${percent(report.maxFalsePositiveRate)}`,
    `False negatives (good samples failed): ${report.falseNegatives} of ${report.good} = ${percent(report.falseNegativeRate)}`,
  ];
  lines.push(report.usable ? "Verdict: usable. It may filter data and gate banding." : `Verdict: refused. ${report.reasons.join("; ")}`);
  return lines;
}

export const auditLabel = (audit: StoredAudit): string => `${audit.report.name} (${audit.report.usable ? "usable" : "refused"}, limit ${percent(audit.report.maxFalsePositiveRate)}, ${audit.id})`;

export function describeComposite(report: CompositeVerifierReport): string[] {
  const lines = [
    `Fitted on ${report.trainSize} gold samples, measured on ${report.heldOutSize} held-out samples`,
    `Weights: ${report.checkNames.map((name, index) => `${name} ${report.weights[index]!.toFixed(2)}`).join(", ")}; bias ${report.bias.toFixed(2)}`,
    ...report.heldOutSingles.map((single) => `Held-out ${single.name}: false positives ${percent(single.falsePositiveRate)}, false negatives ${percent(single.falseNegativeRate)}`),
    `Held-out composite: false positives ${percent(report.heldOutComposite.falsePositiveRate)}, false negatives ${percent(report.heldOutComposite.falseNegativeRate)}`,
    report.compositeBeatsBestSingle && report.bestSingle ? `The composite beats the best single check (${report.bestSingle.name}).` : "The composite does not beat the best single check.",
    ...report.notes,
    ...describeAudit(report.audit).slice(-1).map((line) => `Composite audit on held-out data: ${line.replace(/^Verdict: /u, "")}`),
  ];
  return lines;
}

export function describeBand(report: DifficultyBandReport, outputPath: string, hardRows: number): string[] {
  const { easy, medium, hard } = report.bands;
  return [
    `${report.total} rows scored with ${report.k ?? "mixed"} attempts each; ${report.unscored} unscored`,
    `Easy ${easy.size} (pass rate >= ${report.easyMin}), medium ${medium.size}, hard ${hard.size} (pass rate <= ${report.hardMax}); ${report.hardWithZeroPasses} hard rows were never solved`,
    outputPath ? `Wrote ${hardRows} hard rows to ${outputPath}. The original file was not changed.` : "No hard rows, so no file was written.",
  ];
}
