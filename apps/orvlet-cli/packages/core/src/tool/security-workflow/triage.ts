// security_triage logic (specs/security-workflows.md): checks inputs against the repository
// without changing it. Verdicts rest on hard evidence; a missing heuristic match alone never
// rules an input out.

import { posix } from "node:path";
import type { SecurityTriageItem, SecurityTriageVerdict, SecurityTriageVerdictValue } from "@orvlet/contracts";
import { SECURITY_TRIAGE_MAX_SARIF_RESULTS } from "@orvlet/contracts";
import { extensionOf, IGNORE_COMMENT, scanLine } from "../security-scan/rules.js";
import type { ToolExecutionContext } from "../types.js";
import { readWorkspaceText } from "./common.js";
import { compareVersions, MANIFEST_FILES, versionsInFile, type FoundVersion } from "./dependency-versions.js";

interface Check {
  verdict: SecurityTriageVerdictValue;
  evidenceFor: string[];
  evidenceAgainst: string[];
}

const CLASS_HINTS: readonly (readonly [RegExp, readonly string[]])[] = [
  [/sql/iu, ["code.sql-string-building"]],
  [/(command|shell|os\s*command|exec)/iu, ["code.js-exec-interpolated", "code.shell-true", "code.os-system", "code.go-shell-exec"]],
  [/(\beval\b|code injection|dynamic code)/iu, ["code.js-eval", "code.py-eval"]],
  [/(tls|ssl|certificate|cert verif)/iu, ["code.tls-verification-disabled"]],
  [/(path traversal|directory traversal|cwe-22|zip slip)/iu, ["code.path-traversal-join"]],
  [/(secret|credential|password|token|api[ _-]?key|private key|hard-?coded)/iu, ["secret."]],
];

function hintedRules(hint: string): string[] {
  return CLASS_HINTS.filter(([pattern]) => pattern.test(hint)).flatMap(([, rules]) => rules);
}

function short(text: string): string {
  return text.length > 200 ? `${text.slice(0, 199)}…` : text;
}

/** One file and line: does a local rule match it, and does it match the class the input names? */
export async function checkLocation(
  context: ToolExecutionContext,
  location: { file: string; line?: number; hint: string },
): Promise<Check> {
  const read = await readWorkspaceText(context, location.file);
  if (read.status === "missing") return { verdict: "ruled_out", evidenceFor: [], evidenceAgainst: [`${location.file} does not exist in the repository.`] };
  if (read.status === "refused") return { verdict: "undetermined", evidenceFor: [], evidenceAgainst: [`${location.file} was not read: ${read.reason}`] };
  const lines = read.text.split(/\r?\n/u);
  if (location.line === undefined) {
    return { verdict: "undetermined", evidenceFor: [`${read.shown} exists (${lines.length} lines).`], evidenceAgainst: ["The input names no line, so no single line could be checked."] };
  }
  if (location.line < 1 || location.line > lines.length) {
    return { verdict: "ruled_out", evidenceFor: [], evidenceAgainst: [`${read.shown} has ${lines.length} lines; line ${location.line} does not exist.`] };
  }
  const text = lines[location.line - 1]!;
  const where = `${read.shown}:${location.line}`;
  if (text.includes(IGNORE_COMMENT)) {
    return { verdict: "ruled_out", evidenceFor: [], evidenceAgainst: [`${where} carries "${IGNORE_COMMENT}": the project marked this line as reviewed.`] };
  }
  const matches = scanLine(read.shown, extensionOf(read.shown), location.line, text);
  if (matches.length === 0) {
    return {
      verdict: "undetermined",
      evidenceFor: [`${where} exists.`],
      evidenceAgainst: [`No local scan rule matches ${where}; this is not proof the claim is wrong.`],
    };
  }
  const wanted = hintedRules(location.hint);
  const matching = wanted.length === 0 ? matches : matches.filter((match) => wanted.some((rule) => match.rule === rule || match.rule.startsWith(rule)));
  if (matching.length > 0) {
    return {
      verdict: "confirmed",
      evidenceFor: matching.map((match) => `${where} matches rule ${match.rule} [${match.severity}]: ${short(match.snippet)}`),
      evidenceAgainst: [],
    };
  }
  return {
    verdict: "undetermined",
    evidenceFor: [`${where} matches ${matches.map((match) => match.rule).join(", ")}.`],
    evidenceAgainst: [`The input names a different class than the rules that match ${where}.`],
  };
}

function normalizeUri(uri: string): string {
  const stripped = uri.replace(/^file:\/\//u, "");
  try {
    return decodeURIComponent(stripped);
  } catch {
    return stripped;
  }
}

interface SarifResult {
  label: string;
  file?: string;
  line?: number;
  hint: string;
}

function sarifResults(json: unknown): SarifResult[] {
  const results: SarifResult[] = [];
  const runs = (json as { runs?: unknown })?.runs;
  if (!Array.isArray(runs)) return results;
  for (const run of runs) {
    const items = (run as { results?: unknown })?.results;
    if (!Array.isArray(items)) continue;
    for (const result of items as Record<string, unknown>[]) {
      const location = (result.locations as Record<string, unknown>[] | undefined)?.[0]?.physicalLocation as
        | { artifactLocation?: { uri?: string }; region?: { startLine?: number } }
        | undefined;
      const uri = location?.artifactLocation?.uri;
      const ruleId = typeof result.ruleId === "string" ? result.ruleId : "";
      const message = (result.message as { text?: string } | undefined)?.text ?? "";
      const line = location?.region?.startLine;
      const file = uri ? normalizeUri(uri) : undefined;
      results.push({
        label: `${ruleId || "result"} ${file ?? "(no location)"}${line ? `:${line}` : ""}`,
        ...(file ? { file } : {}),
        ...(typeof line === "number" ? { line } : {}),
        hint: `${ruleId} ${message}`,
      });
    }
  }
  return results;
}

const REFERENCE = /(?<![\w./-])((?:[\w@.-]+\/)*[\w@.-]+\.[A-Za-z][A-Za-z0-9]{0,7})(?::(\d{1,6}))?(?![\w/])/gu;
const CODE_EXTENSIONS = new Set(["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts", "py", "go", "java", "kt", "rb", "php", "cs", "rs", "swift", "sh", "yaml", "yml", "json", "toml", "tf", "c", "h", "cc", "cpp", "vue", "svelte"]);

/** `path` and `path:line` references in free text. */
export function extractReferences(text: string): { file: string; line?: number }[] {
  const found = new Map<string, { file: string; line?: number }>();
  for (const match of text.matchAll(REFERENCE)) {
    const file = match[1]!;
    const extension = file.slice(file.lastIndexOf(".") + 1).toLowerCase();
    if (!CODE_EXTENSIONS.has(extension) || /^\d+\.\d+/u.test(file) || file.startsWith("http")) continue;
    const line = match[2] ? Number(match[2]) : undefined;
    found.set(`${file}:${line ?? ""}`, { file, ...(line ? { line } : {}) });
  }
  return [...found.values()].slice(0, 10);
}

async function checkText(context: ToolExecutionContext, text: string): Promise<Check> {
  const references = extractReferences(text);
  if (references.length === 0) {
    return { verdict: "undetermined", evidenceFor: [], evidenceAgainst: ["The input names no file or line that could be checked against the repository."] };
  }
  const checks: Check[] = [];
  for (const reference of references) checks.push(await checkLocation(context, { ...reference, hint: text }));
  const evidenceFor = checks.flatMap((check) => check.evidenceFor);
  const evidenceAgainst = checks.flatMap((check) => check.evidenceAgainst);
  if (checks.some((check) => check.verdict === "confirmed")) {
    return { verdict: "confirmed", evidenceFor: checks.filter((check) => check.verdict === "confirmed").flatMap((check) => check.evidenceFor), evidenceAgainst };
  }
  if (checks.every((check) => check.verdict === "ruled_out")) return { verdict: "ruled_out", evidenceFor, evidenceAgainst };
  return { verdict: "undetermined", evidenceFor, evidenceAgainst };
}

const ADVISORY_ID = /^(?:CVE-\d{4}-\d{4,}|GHSA-[2-9cfghjmpqrvwx]{4}-[2-9cfghjmpqrvwx]{4}-[2-9cfghjmpqrvwx]{4})$/iu;

async function checkAdvisory(context: ToolExecutionContext, item: SecurityTriageItem): Promise<Check> {
  const id = item.ref.trim();
  if (!ADVISORY_ID.test(id)) {
    return { verdict: "undetermined", evidenceFor: [], evidenceAgainst: [`${id} is not a CVE or GHSA id.`] };
  }
  if (!item.package) {
    return {
      verdict: "undetermined",
      evidenceFor: [],
      evidenceAgainst: [`Orvlet bundles no advisory data, so ${id} cannot be matched to a package; name the affected package and the first fixed version.`],
    };
  }
  const versions: FoundVersion[] = [];
  const checkedFiles: string[] = [];
  for (const file of MANIFEST_FILES) {
    const read = await readWorkspaceText(context, file, 8 * 1024 * 1024);
    if (read.status !== "ok") continue;
    checkedFiles.push(file);
    versions.push(...versionsInFile(file, read.text, item.package));
  }
  if (checkedFiles.length === 0) {
    return { verdict: "undetermined", evidenceFor: [], evidenceAgainst: ["The repository has no recognised manifest or lock file at its top level."] };
  }
  if (versions.length === 0) {
    return { verdict: "ruled_out", evidenceFor: [], evidenceAgainst: [`${item.package} is not listed in ${checkedFiles.join(", ")}.`] };
  }
  if (!item.fixed_in) {
    return { verdict: "undetermined", evidenceFor: versions.map((found) => `${found.file} has ${item.package} ${found.version}.`), evidenceAgainst: ["No fixed version was given, so the version cannot be compared."] };
  }
  const vulnerable = (found: FoundVersion): boolean =>
    compareVersions(found.version, item.fixed_in!) < 0 && (!item.introduced_in || compareVersions(found.version, item.introduced_in) >= 0);
  const locked = versions.filter((found) => !found.range);
  const pool = locked.length > 0 ? locked : versions;
  const hit = pool.filter(vulnerable);
  const line = (found: FoundVersion) => `${found.file} has ${item.package} ${found.version}${found.range ? " (declared range)" : " (locked)"}.`;
  if (locked.length > 0 && hit.length > 0) {
    return { verdict: "confirmed", evidenceFor: [...hit.map(line), `${id} is fixed in ${item.fixed_in}.`], evidenceAgainst: pool.filter((found) => !vulnerable(found)).map(line) };
  }
  if (locked.length > 0) return { verdict: "ruled_out", evidenceFor: [], evidenceAgainst: [...pool.map(line), `Every locked version is at or above ${item.fixed_in}${item.introduced_in ? ` or below ${item.introduced_in}` : ""}.`] };
  if (hit.length === 0) return { verdict: "ruled_out", evidenceFor: [], evidenceAgainst: [...pool.map(line), `The declared range starts at or above ${item.fixed_in}.`] };
  return { verdict: "undetermined", evidenceFor: pool.map(line), evidenceAgainst: ["Only a declared range was found and no lock file pins the installed version."] };
}

function finish(index: number, item: SecurityTriageItem, label: string, check: Check): SecurityTriageVerdict {
  return { index, kind: item.kind, input: short(label).slice(0, 500), verdict: check.verdict, evidenceFor: check.evidenceFor.slice(0, 20), evidenceAgainst: check.evidenceAgainst.slice(0, 20) };
}

/** One verdict per input; a SARIF file contributes one input per result. */
export async function triageItems(
  context: ToolExecutionContext,
  items: readonly SecurityTriageItem[],
): Promise<{ verdicts: SecurityTriageVerdict[]; notes: string[] }> {
  const verdicts: SecurityTriageVerdict[] = [];
  const notes: string[] = [];
  for (const item of items) {
    if (context.abortSignal.aborted) break;
    if (item.kind === "sarif") {
      const read = await readWorkspaceText(context, item.ref, 16 * 1024 * 1024);
      if (read.status !== "ok") {
        verdicts.push(finish(verdicts.length, item, item.ref, { verdict: "undetermined", evidenceFor: [], evidenceAgainst: [read.status === "missing" ? `${item.ref} does not exist.` : read.reason] }));
        continue;
      }
      let json: unknown;
      try {
        json = JSON.parse(read.text);
      } catch {
        verdicts.push(finish(verdicts.length, item, item.ref, { verdict: "undetermined", evidenceFor: [], evidenceAgainst: [`${read.shown} is not valid JSON.`] }));
        continue;
      }
      const results = sarifResults(json);
      if (results.length > SECURITY_TRIAGE_MAX_SARIF_RESULTS) notes.push(`${read.shown} has ${results.length} results; only the first ${SECURITY_TRIAGE_MAX_SARIF_RESULTS} were checked.`);
      if (results.length === 0) notes.push(`${read.shown} has no SARIF results to check.`);
      for (const result of results.slice(0, SECURITY_TRIAGE_MAX_SARIF_RESULTS)) {
        const check: Check = result.file
          ? await checkLocation(context, { file: posix.normalize(result.file), ...(result.line ? { line: result.line } : {}), hint: result.hint })
          : { verdict: "undetermined", evidenceFor: [], evidenceAgainst: ["The SARIF result has no file location."] };
        verdicts.push(finish(verdicts.length, item, `${read.shown}: ${result.label}`, check));
      }
    } else if (item.kind === "advisory") {
      verdicts.push(finish(verdicts.length, item, item.ref, await checkAdvisory(context, item)));
    } else {
      verdicts.push(finish(verdicts.length, item, item.ref, await checkText(context, `${item.ref}\n${item.text ?? ""}`)));
    }
  }
  return { verdicts, notes };
}
