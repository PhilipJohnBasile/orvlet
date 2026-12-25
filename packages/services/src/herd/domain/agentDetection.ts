// Agent detection for Herd panes (specs/herd.md, "Status"): which coding agent runs in a pane (from
// its foreground process name) and what state its screen shows (from manifest rules). This is a port
// of herdr's detection engine (`src/detect/manifest.rs` and `lookup_agent` in `src/detect/mod.rs`,
// github.com/herdrdev/herdr, Apache-2.0) so herdr's bundled manifests can be used unchanged. Pure.
//
// A rule matches when its region text satisfies every `contains` (case-insensitive), `regex` and
// `line_regex` (some line) entry, every `all` gate, at least one `any` gate (when present) and no
// `not` gate. Among matching rules the first with the highest priority wins. With no match, a known
// agent is idle. Rust regex syntax is translated to JavaScript; a rule whose pattern cannot be
// translated is skipped, never approximated.

export type DetectedAgentState = "working" | "blocked" | "idle" | "unknown";

export interface ManifestGate {
  all?: ManifestGate[];
  any?: ManifestGate[];
  not?: ManifestGate[];
  contains?: string[];
  regex?: string[];
  line_regex?: string[];
}

export interface ManifestRule extends ManifestGate {
  id: string;
  state?: DetectedAgentState;
  priority?: number;
  region?: string;
  skip_state_update?: boolean;
}

export interface AgentManifest {
  id: string;
  aliases?: string[];
  rules?: ManifestRule[];
}

export interface DetectionInput {
  screen: string;
  oscTitle?: string;
  oscProgress?: string;
}

export interface DetectionResult {
  agent: string;
  state: DetectedAgentState;
  ruleId: string | null;
  /** The matched rule asks callers to keep the previous state (for example a transcript viewer). */
  skipStateUpdate: boolean;
}

const PROCESS_NAMES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["pi", ["pi"]],
  ["claude", ["claude", "claude-code"]],
  ["codex", ["codex"]],
  ["gemini", ["gemini"]],
  ["cursor", ["cursor", "cursor-agent"]],
  ["devin", ["devin", "devin-cli", "devin cli"]],
  ["antigravity", ["agy", "antigravity", "antigravity-cli"]],
  ["cline", ["cline", ".cline"]],
  ["omp", ["omp"]],
  ["mastracode", ["mastracode", "mastra-code", "mastra code"]],
  ["opencode", ["opencode", "opencode2", "open-code"]],
  ["github-copilot", ["copilot", "github-copilot", "ghcs"]],
  ["kimi", ["kimi", "kimi-code", "kimi code"]],
  ["kiro", ["kiro", "kiro-cli"]],
  ["droid", ["droid"]],
  ["amp", ["amp", "amp-local"]],
  ["grok", ["grok", "grok-build"]],
  ["hermes", ["hermes", "hermes-agent"]],
  ["kilo", ["kilo", "kilo-code", "kilo code"]],
  ["qodercli", ["qodercli", "qoderclicn", "qoder", "qodercn"]],
  ["qwen", ["qwen", "qwen-code", "qwen code"]],
  ["letta", ["letta", "letta-code", "letta code"]],
  ["maki", ["maki"]],
  ["muse", ["muse", "muse-code", "muse-cli"]],
];

/** The agent id for a foreground process name (its basename), or null for shells and other programs. */
export function identifyAgent(processName: string): string | null {
  const name = processName.split("/").pop() ?? processName;
  if (/^muse-bin-\d/u.test(name)) return "muse";
  return PROCESS_NAMES.find(([, names]) => names.includes(name))?.[0] ?? null;
}

// ---------------------------------------------------------------------------------------------
// Rust regex → JavaScript

/** Translates the Rust regex subset used by manifests; returns null when it cannot be translated. */
export function translateRustRegex(pattern: string): RegExp | null {
  let source = pattern;
  let flags = "u";
  const leading = /^\(\?([imsx]+)\)/u.exec(source);
  if (leading) {
    if (leading[1]!.includes("x")) return null;
    for (const flag of leading[1]!) if (!flags.includes(flag)) flags += flag;
    source = source.slice(leading[0].length);
  }
  // Inline flag groups elsewhere, possessive or lookbehind-free Rust features JS lacks.
  if (/\(\?[imsx]+\)/u.test(source) || /\[\[:[a-z]+:\]\]/u.test(source) || /\\[pP]\{[A-Z][a-z]+=/u.test(source)) {
    return null;
  }
  source = source.replace(/\\x\{([0-9A-Fa-f]{1,6})\}/gu, (_, hex: string) => `\\u{${hex}}`);
  // Rust's `\z` is end of input; `\A` start of input.
  source = source.replace(/\\z/gu, "$(?![\\s\\S])").replace(/\\A/gu, "^(?<![\\s\\S])");
  try {
    return new RegExp(source, flags);
  } catch {
    return null;
  }
}

interface CompiledGate {
  all: CompiledGate[];
  any: CompiledGate[];
  not: CompiledGate[];
  contains: string[];
  regex: RegExp[];
  lineRegex: RegExp[];
}

function compileGate(gate: ManifestGate): CompiledGate | null {
  const nested = (gates: ManifestGate[] | undefined) => {
    const compiled = (gates ?? []).map(compileGate);
    return compiled.every((entry) => entry !== null) ? (compiled as CompiledGate[]) : null;
  };
  const regex = (gate.regex ?? []).map(translateRustRegex);
  const lineRegex = (gate.line_regex ?? []).map(translateRustRegex);
  const all = nested(gate.all);
  const any = nested(gate.any);
  const not = nested(gate.not);
  if (!all || !any || !not || regex.some((entry) => !entry) || lineRegex.some((entry) => !entry)) return null;
  return {
    all,
    any,
    not,
    contains: (gate.contains ?? []).map((needle) => needle.toLowerCase()),
    regex: regex as RegExp[],
    lineRegex: lineRegex as RegExp[],
  };
}

function gateMatches(gate: CompiledGate, text: string, lower: string): boolean {
  if (!gate.contains.every((needle) => lower.includes(needle))) return false;
  if (!gate.regex.every((regex) => regex.test(text))) return false;
  if (gate.lineRegex.length > 0) {
    const lines = rustLines(text);
    if (!gate.lineRegex.every((regex) => lines.some((line) => regex.test(line)))) return false;
  }
  if (!gate.all.every((nested) => gateMatches(nested, text, lower))) return false;
  if (gate.any.length > 0 && !gate.any.some((nested) => gateMatches(nested, text, lower))) return false;
  return !gate.not.some((nested) => gateMatches(nested, text, lower));
}

// ---------------------------------------------------------------------------------------------
// Regions (herdr's `region`). Lines follow Rust's `str::lines` (no empty last line after a final
// newline, `\r\n` accepted) and regions are slices of the original text, so trailing newlines are kept.

function rustLines(content: string): string[] {
  if (content === "") return [];
  const parts = content.split("\n");
  if (parts.at(-1) === "") parts.pop();
  return parts.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

/** Offset of line `index` in `content` (herdr's `line_start_offset`: each line counts its length plus one). */
function lineStart(content: string, all: string[], index: number): number {
  let offset = 0;
  for (let i = 0; i < Math.min(index, all.length); i += 1) offset += all[i]!.length + 1;
  return Math.min(offset, content.length);
}

const sliceFrom = (content: string, all: string[], index: number) => content.slice(lineStart(content, all, index));

function isHorizontalRule(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  let count = 0;
  for (const char of trimmed) {
    if (char !== "─") break;
    count += 1;
  }
  if (count === 0) return false;
  const suffix = [...trimmed].slice(count).join("").trimStart();
  return suffix === "" || count >= 3;
}

const codexPromptLine = (line: string) => line === "›" || line.startsWith("› ");
const codexBlockMarkerLine = (line: string) => /^[•■✗✓]/u.test(line);

function lastIndex(all: string[], test: (line: string) => boolean, end = all.length): number {
  for (let i = end - 1; i >= 0; i -= 1) if (test(all[i]!)) return i;
  return -1;
}

function currentCodexPromptIndex(all: string[]): number | null {
  const index = lastIndex(all, codexPromptLine);
  if (index < 0) return null;
  return all.slice(index + 1).some(codexBlockMarkerLine) ? null : index;
}

function promptBoxTopBorderIndex(all: string[]): number | null {
  let borders = 0;
  for (let i = all.length - 1; i >= 0; i -= 1) {
    if (isHorizontalRule(all[i]!)) {
      borders += 1;
      if (borders === 2) return i;
    }
  }
  return null;
}

function aboveTopBorder(content: string): string {
  const all = rustLines(content);
  const top = promptBoxTopBorderIndex(all);
  return top === null ? content : content.slice(0, lineStart(content, all, top));
}

export function detectionRegion(input: DetectionInput, spec: string | undefined): string {
  const name = (spec ?? "whole_recent").trim();
  if (name === "osc_title") return input.oscTitle ?? "";
  if (name === "osc_progress") return input.oscProgress ?? "";
  const content = input.screen;
  const all = rustLines(content);
  switch (name) {
    case "whole_recent":
      return content;
    case "after_last_prompt_marker": {
      const index = lastIndex(all, codexPromptLine);
      return index < 0 ? content : sliceFrom(content, all, index + 1);
    }
    case "before_current_prompt_marker": {
      const index = currentCodexPromptIndex(all);
      return index === null ? content : content.slice(0, lineStart(content, all, index));
    }
    case "whole_recent_without_current_prompt_marker":
      return currentCodexPromptIndex(all) === null ? content : "";
    case "current_prompt_block_marker": {
      const index = currentCodexPromptIndex(all);
      if (index === null) return "";
      const block = lastIndex(all, codexBlockMarkerLine, index);
      return block < 0 ? "" : all[block]!;
    }
    case "after_current_prompt_block_marker": {
      const index = currentCodexPromptIndex(all);
      if (index === null) return "";
      const block = lastIndex(all, codexBlockMarkerLine, index);
      return block < 0 ? "" : sliceFrom(content, all, block);
    }
    case "prompt_box_body": {
      const top = promptBoxTopBorderIndex(all);
      if (top === null) return "";
      const relative = all.slice(top + 1).findIndex(isHorizontalRule);
      const endIndex = relative < 0 ? all.length : top + 1 + relative;
      return content.slice(lineStart(content, all, top + 1), lineStart(content, all, endIndex));
    }
    case "above_prompt_box":
      return aboveTopBorder(content);
    case "last_non_empty_above_prompt_box":
      return [...rustLines(aboveTopBorder(content))].reverse().find((line) => line.trim()) ?? "";
    case "after_last_horizontal_rule": {
      let end = 0;
      let offset = 0;
      for (const line of rustLines(content)) {
        const next = offset + line.length + 1;
        if (isHorizontalRule(line)) end = Math.min(next, content.length);
        offset = next;
      }
      return content.slice(end);
    }
    default: {
      const bottom = /^bottom_lines\((\d+)\)$/u.exec(name);
      if (bottom) return sliceFrom(content, all, Math.max(0, all.length - Number(bottom[1])));
      const bottomNonEmpty = /^bottom_non_empty_lines\((\d+)\)$/u.exec(name);
      if (bottomNonEmpty) {
        const want = Number(bottomNonEmpty[1]);
        let seen = 0;
        let start = -1;
        for (let i = all.length - 1; i >= 0 && seen < want; i -= 1) {
          if (all[i]!.trim()) {
            seen += 1;
            start = i;
          }
        }
        return start < 0 ? "" : sliceFrom(content, all, start);
      }
      const top = /^top_non_empty_lines\(([1-9]\d{0,4})\)$/u.exec(name);
      if (top) {
        const want = Number(top[1]);
        let seen = 0;
        let end = -1;
        for (let i = 0; i < all.length && seen < want; i += 1) {
          if (all[i]!.trim()) {
            seen += 1;
            end = i;
          }
        }
        return end < 0 ? "" : content.slice(0, lineStart(content, all, end + 1));
      }
      return "";
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Manifests

export interface CompiledManifest {
  id: string;
  aliases: string[];
  rules: Array<{ rule: ManifestRule; gate: CompiledGate }>;
  /** Rules skipped because a pattern could not be translated. */
  skippedRules: string[];
}

export function compileManifest(manifest: AgentManifest): CompiledManifest {
  const rules: CompiledManifest["rules"] = [];
  const skippedRules: string[] = [];
  for (const rule of manifest.rules ?? []) {
    const gate = compileGate(rule);
    if (gate) rules.push({ rule, gate });
    else skippedRules.push(rule.id);
  }
  return { id: manifest.id, aliases: manifest.aliases ?? [], rules, skippedRules };
}

/** The state a pane's screen shows for `agent`, using the manifest for that agent (or an alias). */
export function detectAgentState(
  manifests: readonly CompiledManifest[],
  agent: string,
  input: DetectionInput,
): DetectionResult {
  const manifest = manifests.find((entry) => entry.id === agent || entry.aliases.includes(agent));
  let matched: ManifestRule | null = null;
  for (const { rule, gate } of manifest?.rules ?? []) {
    const text = detectionRegion(input, rule.region);
    if (!gateMatches(gate, text, text.toLowerCase())) continue;
    if (!matched || (rule.priority ?? 0) > (matched.priority ?? 0)) matched = rule;
  }
  if (!matched) return { agent, state: manifest ? "idle" : "unknown", ruleId: null, skipStateUpdate: false };
  return {
    agent,
    state: matched.state ?? "unknown",
    ruleId: matched.id,
    skipStateUpdate: matched.skip_state_update === true,
  };
}
