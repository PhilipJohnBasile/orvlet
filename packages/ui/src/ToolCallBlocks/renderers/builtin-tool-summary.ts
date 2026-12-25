const TOOL_LABELS = {
  security_scan: "Security scan",
  security_baseline: "Security baseline",
  security_trace: "Security trace",
  security_history: "Security history",
  security_finding: "Security finding",
  security_validate: "Security validation",
  security_review: "Security review",
  security_triage: "Security triage",
  security_compare: "Security comparison",
  security_report: "Security report",
  security_hardening: "Security hardening",
  security_export: "Security export",
  csvfanout: "CSV fan-out",
  inspectimage: "Image inspection",
  ast_grep: "Structural search",
  ast_edit: "Structural edit",
  contextcheckpoint: "Context checkpoint",
  contextrewind: "Context rewind",
  agentdata: "Agent data",
  terminalstart: "Start terminal",
  terminalread: "Read terminal",
  terminalwrite: "Write to terminal",
  terminallist: "List terminals",
  terminalclose: "Close terminal",
  imagesearch: "Image search",
  memoryretain: "Retain memory",
  memoryreflect: "Reflect on memory",
  memoryedit: "Edit memory",
  scam_review: "Scam review",
  campaign_report: "Campaign report",
  campaign_change_file: "Campaign change file",
  merchant_feeds: "Merchant feeds",
} as const;

type BuiltinToolName = keyof typeof TOOL_LABELS;

export function readBuiltinToolName(name: string | null | undefined): BuiltinToolName | null {
  const key = name?.trim().toLowerCase();
  return key && Object.hasOwn(TOOL_LABELS, key) ? key as BuiltinToolName : null;
}

export function builtinToolLabel(name: BuiltinToolName): string {
  return TOOL_LABELS[name];
}

function inputField(input: unknown, key: string): string | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

const FINDING_LINE = /^(.+?):(\d+) \[(high|medium|low)\] (.+?) — (.+) \(([\w:-]+)\)$/u;
const SCAN_COUNTS = /(\d+) high, (\d+) medium, (\d+) low\.$/u;

interface SecurityFindingSummary {
  location: string;
  severity: "high" | "medium" | "low";
  rule: string;
  message: string;
  fingerprint: string;
}

export function readSecurityScanSummary(output: string) {
  const [heading = "", ...lines] = output.split("\n");
  const counts = SCAN_COUNTS.exec(heading);
  const findings: SecurityFindingSummary[] = [];
  for (const line of lines) {
    const match = FINDING_LINE.exec(line);
    if (!match) continue;
    const [, file, lineNumber, severity, rule, message, fingerprint] = match;
    if (severity !== "high" && severity !== "medium" && severity !== "low") continue;
    findings.push({ location: `${file}:${lineNumber}`, severity, rule: rule!, message: message!, fingerprint: fingerprint! });
    if (findings.length === 20) break;
  }
  return {
    counts: counts
      ? { high: counts[1]!, medium: counts[2]!, low: counts[3]! }
      : /^No(?: new)? findings in /u.test(heading) ? { high: "0", medium: "0", low: "0" } : undefined,
    findings,
    baseline: lines.find((line) => line.startsWith("Baseline ")),
  };
}

export function readSecurityComparison(output: string) {
  const lines = output.split("\n");
  return {
    removed: lines.filter((line) => line.startsWith("  - ")).slice(0, 20).map((line) => line.slice(4)),
    added: lines.filter((line) => line.startsWith("  + ")).slice(0, 20).map((line) => line.slice(4)),
  };
}

export function readBuiltinToolSummary(name: BuiltinToolName, input: unknown, output?: string): string | undefined {
  const lines = output?.trim().split("\n") ?? [];
  const heading = lines[0];
  if (name === "agentdata") {
    // The result body can contain the private stored value. Keep it out of the collapsed summary.
    return [inputField(input, "action"), inputField(input, "key")].filter(Boolean).join(" · ") || undefined;
  }
  if (name === "inspectimage") {
    return lines.find((line) => line.startsWith("View: "))?.split(". View key ")[0]
      ?? (heading?.startsWith("InspectImage ") ? heading.split(", sha256 ")[0]?.replace(/ pixels$/u, " pixels)") : undefined)
      ?? inputField(input, "file_path");
  }
  if (name === "csvfanout") {
    return heading?.startsWith("Ran ") ? heading : inputField(input, "file_path");
  }
  if (name.startsWith("terminal")) {
    // Only use headings produced by the terminal formatter, never raw process output.
    return heading && /^(Terminal \S+:|\d+ terminals? in this session|No terminals are open)/u.test(heading)
      ? heading
      : inputField(input, "terminal_id");
  }
  if (name === "imagesearch") return inputField(input, "query");
  if (name.startsWith("memory")) {
    return [inputField(input, "action"), inputField(input, "name") ?? inputField(input, "focus")]
      .filter(Boolean).join(" · ") || undefined;
  }
  if (name === "scam_review") return lines.find((line) => line.startsWith("Assessment: ")) ?? lines.find((line) => line.startsWith("Scam review"));
  if (name === "campaign_report") return lines.find((line) => line.startsWith("Campaign report grouped"))?.split(" Formulas:")[0];
  if (name === "merchant_feeds") return lines.find((line) => line.startsWith("Product: ") || line.startsWith("Cart draft for ")) ?? heading;
  // Wrapped connector output starts with an untrusted-content marker. Never show it as a summary.
  return lines.find((line) => !line.startsWith("<") && !line.startsWith("    ") && line.trim().length > 0);
}
