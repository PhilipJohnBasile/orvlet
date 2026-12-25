// Structural hardening options per class of finding (specs/security-workflows.md, "security_hardening").
// Static knowledge: each option is rated on residual risk, performance, compatibility and migration
// cost. The ratings are general engineering judgement, not measurements of the user's code.

import type { SecurityHardeningOption } from "@orvlet/contracts";

type Level = "low" | "medium" | "high";
type Rating = { level: Level; note: string };

interface OptionSpec {
  id: string;
  title: string;
  summary: string;
  risk: Rating;
  perf: Rating;
  compat: Rating;
  cost: Rating;
  recommended?: true;
}

export interface HardeningClass {
  id: string;
  title: string;
  /** A rule id matches when it equals an entry or starts with an entry that ends in ".". */
  rules: readonly string[];
  options: readonly OptionSpec[];
}

const r = (level: Level, note: string): Rating => ({ level, note });

export const HARDENING_CLASSES: readonly HardeningClass[] = [
  {
    id: "sql-injection",
    title: "SQL built from strings",
    rules: ["code.sql-string-building"],
    options: [
      { id: "parameterize-call-sites", title: "Parameterize each query where it is written", summary: "Replace string building with placeholders and bound parameters at every call site.", risk: r("medium", "Each new query can regress; nothing enforces the rule."), perf: r("low", "Prepared statements are usually as fast or faster."), compat: r("low", "Same database and driver."), cost: r("medium", "Touch every affected query.") },
      { id: "data-access-layer", title: "Route all data access through one repository layer", summary: "Only the layer holds SQL; callers pass typed values and the layer binds them.", risk: r("low", "One reviewed place builds queries; callers cannot concatenate."), perf: r("low", "A thin layer adds negligible cost."), compat: r("medium", "Callers change to the layer's API."), cost: r("high", "Introduce the layer and migrate every caller."), recommended: true },
      { id: "query-builder-lint", title: "Adopt a query builder and a lint rule that bans raw strings", summary: "Use the builder for new code and fail CI on raw SQL concatenation.", risk: r("low", "The lint rule blocks regressions."), perf: r("low", "Builders compile to parameterized SQL."), compat: r("medium", "A new dependency and conventions."), cost: r("medium", "Convert queries gradually.") },
    ],
  },
  {
    id: "command-injection",
    title: "Shell commands built from strings",
    rules: ["code.js-exec-interpolated", "code.shell-true", "code.os-system", "code.go-shell-exec"],
    options: [
      { id: "argument-arrays", title: "Pass arguments as an array, never through a shell", summary: "Use execFile, spawn, subprocess with a list, or exec.Command with separate arguments.", risk: r("low", "No shell parses the input, so metacharacters are inert."), perf: r("low", "Avoids spawning a shell."), compat: r("medium", "Commands that relied on pipes or globbing need rewriting."), cost: r("medium", "Rewrite each call."), recommended: true },
      { id: "command-allowlist", title: "Wrap process launching in an allowlisted command runner", summary: "One helper accepts only named commands with validated arguments.", risk: r("low", "Callers cannot run arbitrary programs."), perf: r("low", "Validation is cheap."), compat: r("high", "Every caller must use the runner's vocabulary."), cost: r("high", "Design the vocabulary and migrate callers.") },
      { id: "sandbox-process", title: "Keep the call but run it in a restricted sandbox", summary: "Leave the command shape and confine the child process (filesystem and network limits).", risk: r("medium", "Injection still runs, only with less reach."), perf: r("medium", "Sandbox start-up adds latency."), compat: r("low", "Behaviour is unchanged."), cost: r("low", "Configuration only.") },
    ],
  },
  {
    id: "dynamic-code",
    title: "Code built and run at run time",
    rules: ["code.js-eval", "code.py-eval"],
    options: [
      { id: "remove-dynamic-code", title: "Replace eval with a data format and a fixed dispatcher", summary: "Parse JSON or a small expression grammar and dispatch to named functions.", risk: r("low", "Input is never executed."), perf: r("low", "Parsing is faster than compiling code."), compat: r("medium", "Callers that sent code must send data."), cost: r("medium", "Design the grammar and migrate callers."), recommended: true },
      { id: "isolated-evaluator", title: "Evaluate in an isolated worker with no ambient authority", summary: "Run untrusted expressions in a separate process or VM context with no file or network access.", risk: r("medium", "Escapes of the isolate remain possible."), perf: r("medium", "Process or context start-up cost."), compat: r("low", "Existing expressions keep working."), cost: r("medium", "Build and maintain the worker.") },
    ],
  },
  {
    id: "transport-security",
    title: "TLS certificate verification disabled",
    rules: ["code.tls-verification-disabled"],
    options: [
      { id: "trust-store", title: "Enable verification and trust the right authority", summary: "Turn verification on and add the private certificate authority to the trust store.", risk: r("low", "Connections are authenticated again."), perf: r("low", "Verification cost is negligible."), compat: r("medium", "Endpoints with invalid certificates start failing."), cost: r("low", "Configuration plus certificate rollout."), recommended: true },
      { id: "certificate-pinning", title: "Pin the expected certificate or key", summary: "Accept only the pinned certificate or public key for that endpoint.", risk: r("low", "Even a rogue authority cannot intercept."), perf: r("low", "A fingerprint comparison."), compat: r("high", "Rotation requires coordinated updates."), cost: r("medium", "Pin management and rotation process.") },
    ],
  },
  {
    id: "path-handling",
    title: "File paths built from request input",
    rules: ["code.path-traversal-join"],
    options: [
      { id: "resolve-and-contain", title: "Resolve the path and require it to stay inside one base folder", summary: "Normalize, resolve symbolic links and reject anything outside the base.", risk: r("low", "Traversal and symlink escapes are refused."), perf: r("low", "A few file-system calls."), compat: r("low", "Valid requests are unchanged."), cost: r("low", "One helper used at each call site."), recommended: true },
      { id: "opaque-identifiers", title: "Stop accepting paths; accept opaque ids that map to files", summary: "Clients send an id; the server looks up the file it owns.", risk: r("low", "No client-controlled path exists."), perf: r("low", "A lookup per request."), compat: r("high", "The API contract changes."), cost: r("high", "Add the id store and migrate clients.") },
    ],
  },
  {
    id: "secrets",
    title: "Credentials in source",
    rules: ["secret."],
    options: [
      { id: "secret-store", title: "Move secrets to a secret store and rotate them", summary: "Load credentials at run time from a store or environment and rotate every exposed value.", risk: r("low", "Source no longer holds live credentials after rotation."), perf: r("low", "Read once at start-up."), compat: r("medium", "Deployments must provide the secrets."), cost: r("medium", "Provision the store, change deployments and rotate."), recommended: true },
      { id: "scan-and-block", title: "Keep the code and block commits that add secrets", summary: "Add a pre-commit and CI scan; rotate only values that leaked.", risk: r("high", "Existing exposed values remain valid until rotated."), perf: r("low", "A scan per commit."), compat: r("low", "No runtime change."), cost: r("low", "Add the scanners.") },
    ],
  },
];

const OTHER: HardeningClass = {
  id: "other",
  title: "Other findings",
  rules: [],
  options: [
    { id: "review-and-fix", title: "Review each finding and fix it where it stands", summary: "No structural pattern is known for these rules; fix each finding in place after review.", risk: r("medium", "Depends on the review."), perf: r("low", "Usually none."), compat: r("low", "Local changes."), cost: r("medium", "Per finding."), recommended: true },
  ],
};

export function classOfRule(rule: string): HardeningClass {
  return (
    HARDENING_CLASSES.find((entry) => entry.rules.some((pattern) => (pattern.endsWith(".") ? rule.startsWith(pattern) : rule === pattern))) ?? OTHER
  );
}

export function optionsOf(entry: HardeningClass): SecurityHardeningOption[] {
  return entry.options.map((option) => ({
    id: option.id,
    title: option.title,
    summary: option.summary,
    residualRisk: { level: option.risk.level, note: option.risk.note },
    performance: { level: option.perf.level, note: option.perf.note },
    compatibility: { level: option.compat.level, note: option.compat.note },
    migrationCost: { level: option.cost.level, note: option.cost.note },
    recommended: option.recommended === true,
  }));
}
