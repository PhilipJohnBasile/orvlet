/**
 * Precedence, shadowing, duplicates and statuses for inherited config (specs/config-inheritance.md).
 * Pure: the Host discovers files and passes them in; this module decides what is in effect and
 * builds both the settings-page view and the runtime bundle from the same decision.
 */
import { documentSourceDecisions } from "./document-sources.js";
import { scanForPromptInjection, type InjectionFinding } from "./injection-scan.js";
import {
  CONFIG_INHERITANCE_VERSION,
  INHERITED_CONTEXT_MAX_CHARS,
  INHERITED_TOOL_LABELS,
  INHERITED_TOOLS,
  LISTED_ONLY_KINDS,
  type ConfigInheritanceFile,
  type ExternalInheritedTool,
  type InheritedActivation,
  type InheritedContextBundle,
  type InheritedItemKind,
  type InheritedItemStatus,
  type InheritedItemView,
  type InheritedMcpDetails,
  type InheritedScope,
  type InheritedSourceGroupView,
  type InheritedTool,
  type WorkspaceInheritanceSettings,
} from "./schema.js";

/** One file or entry found by the Host, before any decision. */
export interface DiscoveredInheritedItem {
  id: string;
  tool: InheritedTool;
  scope: InheritedScope;
  kind: InheritedItemKind;
  name: string;
  path: string;
  displayPath: string;
  sizeBytes: number;
  truncated: boolean;
  activation?: InheritedActivation;
  /** SHA-256 of bytes observed by the existing bounded source read, not a full-file claim. */
  observedRevision?: string;
  /** Instruction or rule text (imports expanded, capped). */
  text?: string;
  /** Folder that scoped-rule globs are relative to. */
  baseDirectory?: string;
  mcp?: Omit<InheritedMcpDetails, "approvedHash">;
  skillDirectory?: string;
  /** Read-only text (permission lists). */
  detail?: string;
  /** A discovery note shown as the status reason, e.g. a missing `applyTo`. */
  note?: string;
  /**
   * The source file itself turns this MCP server off (OpenCode `enabled: false`). The item is
   * listed as Off with this reason and cannot be turned on here.
   */
  sourceDisabledReason?: string;
  /** Orvlet's own files (specs/instruction-controls.md); `note` holds the reason or size warning. */
  nativeState?: "shadowed" | "notLoaded" | "ignored";
}

/** Names and texts Orvlet itself provides; inherited items with the same name or text lose. */
export interface NativeInventory {
  /** Orvlet instruction texts the runtime loads itself (AGENTS.md), for duplicate detection. */
  instructionTexts: ReadonlyArray<{ displayPath: string; text: string }>;
  /** Orvlet skill name → display path. */
  skillNames: ReadonlyMap<string, string>;
  /** Orvlet MCP server name → display path. */
  mcpServerNames: ReadonlyMap<string, string>;
}

export interface ResolveInheritanceInput {
  items: readonly DiscoveredInheritedItem[];
  settings: ConfigInheritanceFile;
  workspaceKey: string;
  native: NativeInventory;
  folderTrusted: boolean;
}

export interface ResolvedInheritance {
  sources: InheritedSourceGroupView[];
  items: InheritedItemView[];
  bundle: InheritedContextBundle;
}

const TOOL_ORDER = new Map<InheritedTool, number>(INHERITED_TOOLS.map((tool, index) => [tool, index]));

/** Lower is stronger. Orvlet < project external (by tool) < user external (by tool). */
export function inheritedPrecedenceRank(tool: InheritedTool, scope: InheritedScope): number {
  if (tool === "orvlet") return 0;
  const toolIndex = TOOL_ORDER.get(tool) ?? INHERITED_TOOLS.length;
  return (scope === "project" ? 100 : 200) + toolIndex;
}

/** Line endings, trailing whitespace and surrounding blank lines do not make texts different. */
export function normalizeInheritedText(text: string): string {
  return text
    .replace(/^﻿/u, "")
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
}

export function inheritedItemLabel(item: Pick<DiscoveredInheritedItem, "name" | "tool" | "scope">): string {
  const scope = item.scope === "project" ? "project" : "user";
  return `${item.name} (${INHERITED_TOOL_LABELS[item.tool]}, ${scope})`;
}

function workspaceSettings(input: ResolveInheritanceInput): WorkspaceInheritanceSettings {
  return (
    input.settings.workspaces[input.workspaceKey] ?? { projectSources: {}, items: {}, mcpApprovals: {} }
  );
}

export function isInheritedSourceEnabled(
  settings: ConfigInheritanceFile,
  workspace: WorkspaceInheritanceSettings,
  tool: ExternalInheritedTool,
  scope: InheritedScope,
): boolean {
  return scope === "user" ? settings.userSources[tool] === true : workspace.projectSources[tool] !== false;
}

function carriesText(kind: InheritedItemKind): boolean {
  return kind === "instructions" || kind === "rule";
}

interface Decision {
  item: DiscoveredInheritedItem;
  status: InheritedItemStatus;
  statusReason?: string;
  shadowedBy?: string;
  enabled: boolean;
  toggleable: boolean;
  findings: InjectionFinding[];
  approvedHash?: string;
}

function formatFindings(findings: readonly InjectionFinding[]): string {
  return findings.map((finding) => finding.label).join("; ");
}

export function resolveInheritance(input: ResolveInheritanceInput): ResolvedInheritance {
  const workspace = workspaceSettings(input);
  const ordered = input.items
    .map((item, index) => ({ item, index }))
    .toSorted(
      (left, right) =>
        inheritedPrecedenceRank(left.item.tool, left.item.scope) -
          inheritedPrecedenceRank(right.item.tool, right.item.scope) || left.index - right.index,
    )
    .map(({ item }) => item);

  const decisions: Decision[] = ordered.map((item) => decideBase(item, input, workspace));

  // Named clashes: the strongest candidate that is otherwise active wins.
  const winners = new Map<string, Decision>();
  for (const decision of decisions) {
    const { item } = decision;
    if (decision.status !== "active") continue;
    if (item.kind !== "skill" && item.kind !== "mcpServer") continue;
    const nativeName =
      item.kind === "skill" ? input.native.skillNames.get(item.name) : input.native.mcpServerNames.get(item.name);
    if (nativeName) {
      decision.status = "shadowed";
      decision.shadowedBy = `Orvlet: ${nativeName}`;
      decision.statusReason = `Shadowed by Orvlet ${item.kind === "skill" ? "skill" : "MCP server"} “${item.name}” (${nativeName})`;
      continue;
    }
    const key = `${item.kind}\u0000${item.name}`;
    const winner = winners.get(key);
    if (winner) {
      decision.status = "shadowed";
      decision.shadowedBy = winner.item.id;
      decision.statusReason = `Shadowed by ${inheritedItemLabel(winner.item)} at ${winner.item.displayPath}`;
      continue;
    }
    winners.set(key, decision);
  }

  // Duplicate text and the total size budget, in precedence order.
  const seenTexts = new Map<string, string>();
  for (const native of input.native.instructionTexts) {
    const normalized = normalizeInheritedText(native.text);
    if (normalized && !seenTexts.has(normalized)) seenTexts.set(normalized, native.displayPath);
  }
  let budget = INHERITED_CONTEXT_MAX_CHARS;
  for (const decision of decisions) {
    const { item } = decision;
    if (!carriesText(item.kind) || item.tool === "orvlet" || decision.status !== "active") continue;
    if (item.activation?.mode === "onRequest" || item.activation?.mode === "manual") continue;
    const normalized = normalizeInheritedText(item.text ?? "");
    const duplicateOf = seenTexts.get(normalized);
    if (duplicateOf) {
      decision.status = "shadowed";
      decision.shadowedBy = duplicateOf;
      decision.statusReason = `Same text as ${duplicateOf}`;
      continue;
    }
    seenTexts.set(normalized, item.displayPath);
    if (normalized.length > budget) {
      decision.status = "off";
      decision.statusReason = "Off: over the size limit for inherited instructions";
      continue;
    }
    budget -= normalized.length;
  }

  const items = decisions.map((decision) => toView(decision));
  return {
    items,
    sources: buildSourceGroups(input, workspace),
    bundle: buildBundle(decisions),
  };
}

/** An ignored file is a link out of the project (specs/instruction-controls.md, "Links"). */
const NATIVE_STATE_STATUS = { shadowed: "shadowed", notLoaded: "off", ignored: "blocked" } as const;

function decideBase(
  item: DiscoveredInheritedItem,
  input: ResolveInheritanceInput,
  workspace: WorkspaceInheritanceSettings,
): Decision {
  const base = { item, findings: [] as InjectionFinding[] };
  if (item.tool === "orvlet") {
    const status = item.nativeState ? NATIVE_STATE_STATUS[item.nativeState] : "active";
    const loaded = status === "active";
    const statusReason = loaded ? `Loaded by Orvlet${item.note ? `. ${item.note}` : ""}` : (item.note ?? "Not loaded");
    return { ...base, status, statusReason, enabled: loaded, toggleable: false };
  }
  if (LISTED_ONLY_KINDS.has(item.kind)) {
    return {
      ...base,
      status: "notLoaded",
      statusReason: item.note ?? listedOnlyReason(item),
      enabled: false,
      toggleable: false,
    };
  }
  const tool = item.tool;
  const sourceEnabled = isInheritedSourceEnabled(input.settings, workspace, tool, item.scope);
  if (!sourceEnabled) {
    return {
      ...base,
      status: "off",
      statusReason: `${INHERITED_TOOL_LABELS[tool]} ${item.scope} sources are turned off`,
      enabled: false,
      toggleable: false,
    };
  }
  const override = workspace.items[item.id]?.enabled;
  const enabled = override ?? item.kind !== "mcpServer";
  // An on-request rule's description reaches the prompt too, so it is scanned with the body.
  const scannedText = [
    item.text ?? "",
    item.activation?.mode === "onRequest" ? item.activation.description : "",
  ].join("\n");
  const findings = carriesText(item.kind) ? scanForPromptInjection(scannedText) : [];

  if (item.kind === "mcpServer" && item.sourceDisabledReason) {
    return { ...base, status: "off", statusReason: item.sourceDisabledReason, enabled: false, toggleable: false };
  }
  if (item.kind === "mcpServer") {
    const approval = workspace.mcpApprovals[item.id];
    const approvedHash = approval?.sourceHash;
    const decision = { ...base, enabled, toggleable: true, ...(approvedHash ? { approvedHash } : {}) };
    if (!enabled) return { ...decision, status: "off", statusReason: "Off until you review and approve it" };
    if (!item.mcp || approvedHash !== item.mcp.sourceHash) {
      return {
        ...decision,
        status: "needsApproval",
        statusReason: approvedHash
          ? "The source file changed since you approved this server"
          : "Needs your approval before it can run",
      };
    }
    if (!input.folderTrusted) {
      return { ...decision, status: "blocked", statusReason: "Blocked: this folder is not trusted" };
    }
    return { ...decision, status: "active" };
  }

  if (!enabled) return { ...base, status: "off", statusReason: "Turned off", enabled, toggleable: true };
  if (findings.length > 0 && item.scope === "project") {
    return {
      ...base,
      findings,
      status: "blocked",
      statusReason: `Blocked: ${formatFindings(findings)}`,
      enabled,
      toggleable: true,
    };
  }
  if (item.activation?.mode === "manual") {
    return {
      ...base,
      findings,
      status: "notLoaded",
      statusReason: item.note ?? "Manual rule: never attached automatically",
      enabled,
      toggleable: false,
    };
  }
  return {
    ...base,
    findings,
    status: "active",
    ...(findings.length > 0
      ? { statusReason: `Warning: ${formatFindings(findings)}. Loaded because it is your own file.` }
      : item.note
        ? { statusReason: item.note }
        : {}),
    enabled,
    toggleable: true,
  };
}

/**
 * Why a listed-only item is not in effect, precisely enough to act on (specs/config-inheritance.md,
 * "Sources"): Orvlet reads commands and subagents only from its own folders.
 */
function listedOnlyReason(item: Pick<DiscoveredInheritedItem, "kind" | "tool" | "scope">): string {
  const user = item.scope === "user";
  switch (item.kind) {
    case "command":
      return (
        `Not loaded: Orvlet runs slash commands only from ${user ? "~/.orvlet/commands or ~/.agents/commands" : ".orvlet/commands or .agents/commands"}, ` +
        `not from ${INHERITED_TOOL_LABELS[item.tool]}'s folder. Copy the file there to use it as an Orvlet command` +
        (item.tool === "claude"
          ? " (Import from other agents… in Data & storage copies it for you); lines that run shell commands (!`…`) are refused"
          : "") +
        "."
      );
    case "agent":
      return (
        `Not loaded: Orvlet reads subagents only from ${user ? "~/.orvlet/agents" : ".orvlet/agents"}, not from ${INHERITED_TOOL_LABELS[item.tool]}'s folder. ` +
        "Copy the file there to use it; its tools, model and permission fields are then checked like any Orvlet subagent's."
      );
    case "hook":
      return "Not loaded: hooks from other tools never run";
    default:
      return "Not loaded: permission rules from other tools are never imported";
  }
}

function toView(decision: Decision): InheritedItemView {
  const { item } = decision;
  return {
    id: item.id,
    tool: item.tool,
    scope: item.scope,
    kind: item.kind,
    name: item.name,
    path: item.path,
    displayPath: item.displayPath,
    status: decision.status,
    ...(decision.statusReason ? { statusReason: decision.statusReason.slice(0, 1024) } : {}),
    ...(decision.shadowedBy ? { shadowedBy: decision.shadowedBy } : {}),
    ...(item.activation ? { activation: item.activation } : {}),
    enabled: decision.enabled,
    toggleable: decision.toggleable,
    sizeBytes: item.sizeBytes,
    truncated: item.truncated,
    findings: decision.findings.slice(0, 32),
    ...(item.mcp
      ? { mcp: { ...item.mcp, ...(decision.approvedHash ? { approvedHash: decision.approvedHash } : {}) } }
      : {}),
    ...(item.detail ? { detail: item.detail.slice(0, 8192) } : {}),
  };
}

function buildSourceGroups(
  input: ResolveInheritanceInput,
  workspace: WorkspaceInheritanceSettings,
): InheritedSourceGroupView[] {
  const counts = new Map<string, { tool: InheritedTool; scope: InheritedScope; count: number }>();
  for (const item of input.items) {
    const key = `${item.tool}:${item.scope}`;
    const entry = counts.get(key) ?? { tool: item.tool, scope: item.scope, count: 0 };
    entry.count += 1;
    counts.set(key, entry);
  }
  return [...counts.values()]
    .toSorted(
      (left, right) =>
        inheritedPrecedenceRank(left.tool, left.scope) - inheritedPrecedenceRank(right.tool, right.scope),
    )
    .map(({ tool, scope, count }) => ({
      tool,
      scope,
      enabled: tool === "orvlet" ? true : isInheritedSourceEnabled(input.settings, workspace, tool, scope),
      toggleable: tool !== "orvlet",
      itemCount: count,
    }));
}

function buildBundle(decisions: readonly Decision[]): InheritedContextBundle {
  const bundle: InheritedContextBundle = {
    version: CONFIG_INHERITANCE_VERSION,
    instructions: [],
    scopedRules: [],
    onRequestRules: [],
    blockedNotices: [],
    skills: [],
  };
  bundle.documentSources = documentSourceDecisions(decisions);
  for (const decision of decisions) {
    const { item } = decision;
    // Orvlet's own AGENTS.md files are loaded by the runtime; its rules travel in the bundle
    // (specs/scoped-rules.md).
    if (item.tool === "orvlet" && item.kind !== "rule") continue;
    const label = inheritedItemLabel(item);
    if (decision.status === "blocked" && carriesText(item.kind)) {
      bundle.blockedNotices.push(
        `${item.displayPath} (${INHERITED_TOOL_LABELS[item.tool]}) was not loaded: it contains text that looks like a prompt injection (${formatFindings(decision.findings)}).`.slice(
          0,
          1024,
        ),
      );
      continue;
    }
    if (decision.status !== "active") continue;
    if (item.kind === "skill" && item.skillDirectory) {
      bundle.skills.push({ id: item.id, name: item.name, directory: item.skillDirectory });
      continue;
    }
    if (!carriesText(item.kind)) continue;
    const activation = item.activation ?? { mode: "always" as const };
    if (activation.mode === "onRequest") {
      bundle.onRequestRules.push({
        id: item.id,
        label,
        sourcePath: item.path,
        description: activation.description,
      });
      continue;
    }
    const text = (item.text ?? "").trim();
    if (!text) continue;
    if (activation.mode === "glob") {
      bundle.scopedRules.push({
        id: item.id,
        label,
        sourcePath: item.path,
        baseDirectory: item.baseDirectory ?? item.path,
        globs: activation.globs,
        text,
      });
      continue;
    }
    if (activation.mode === "always") {
      bundle.instructions.push({ id: item.id, label, sourcePath: item.path, text });
    }
  }
  return bundle;
}
