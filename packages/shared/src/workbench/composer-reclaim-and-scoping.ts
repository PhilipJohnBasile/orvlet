// Pure-CPU workbench ergonomics for ledger rows #3402 (OpenCode v2.4.2) and #3404 (T3 Code).

// 1. Esc-to-reclaim composer undo (#3402) & queued-edit stash cancel (#3404)
export interface ComposerAttachment {
  readonly id: string;
  readonly kind: "image" | "file";
  readonly name: string;
  readonly mimeType?: string;
  readonly sizeBytes?: number;
  readonly uri?: string;
}

export interface ComposerDraft { readonly text: string; readonly attachments: readonly ComposerAttachment[]; }

export interface PendingTurnSubmission {
  readonly turnId: string;
  readonly draft: ComposerDraft;
  readonly submittedAtMs: number;
  readonly mode: "active" | "queued";
  readonly hasAssistantTokens: boolean;
  readonly hasToolCalls: boolean;
}

export interface ComposerReclaimState {
  readonly draft: ComposerDraft;
  readonly pending: PendingTurnSubmission | null;
  readonly cancelledQueueTurnIds: readonly string[];
}

export type ReclaimEscapeResult =
  | { readonly reclaimed: true; readonly reclaimedTurnId: string; readonly cancelRequested: true; readonly state: ComposerReclaimState }
  | { readonly reclaimed: false; readonly reason: "no_pending_turn" | "assistant_already_started" | "unsaved_composer_edits"; readonly cancelRequested: boolean; readonly state: ComposerReclaimState };

const cloneDraft = (draft: ComposerDraft): ComposerDraft => ({ text: draft.text, attachments: draft.attachments.map((item) => ({ ...item })) });

export function createComposerReclaimState(initialDraft?: ComposerDraft): ComposerReclaimState {
  return { draft: initialDraft ? cloneDraft(initialDraft) : { text: "", attachments: [] }, pending: null, cancelledQueueTurnIds: [] };
}

export function updateComposerDraft(state: ComposerReclaimState, draft: ComposerDraft): ComposerReclaimState {
  return { ...state, draft: cloneDraft(draft) };
}

export function submitComposerDraft(state: ComposerReclaimState, turnId: string, submittedAtMs: number, mode: "active" | "queued" = "active"): ComposerReclaimState {
  return {
    ...state,
    draft: { text: "", attachments: [] },
    pending: { turnId, draft: cloneDraft(state.draft), submittedAtMs, mode, hasAssistantTokens: false, hasToolCalls: false },
  };
}

export function recordPendingTurnActivity(state: ComposerReclaimState, turnId: string, kind: "token" | "tool_call"): ComposerReclaimState {
  if (!state.pending || state.pending.turnId !== turnId) return state;
  return {
    ...state,
    pending: {
      ...state.pending,
      hasAssistantTokens: state.pending.hasAssistantTokens || kind === "token",
      hasToolCalls: state.pending.hasToolCalls || kind === "tool_call",
    },
  };
}

export function reclaimComposerOnEscape(state: ComposerReclaimState): ReclaimEscapeResult {
  const { pending, draft } = state;
  if (!pending) return { reclaimed: false, reason: "no_pending_turn", cancelRequested: false, state };
  if (pending.hasAssistantTokens || pending.hasToolCalls) return { reclaimed: false, reason: "assistant_already_started", cancelRequested: true, state };
  if (draft.text.length > 0 || draft.attachments.length > 0) return { reclaimed: false, reason: "unsaved_composer_edits", cancelRequested: true, state };
  const cancelledQueueTurnIds = pending.mode === "queued" ? [...state.cancelledQueueTurnIds, pending.turnId] : state.cancelledQueueTurnIds;
  return { reclaimed: true, reclaimedTurnId: pending.turnId, cancelRequested: true, state: { draft: cloneDraft(pending.draft), pending: null, cancelledQueueTurnIds } };
}

export function stashEditedQueuedMessage(state: ComposerReclaimState, editedDraft: ComposerDraft): ComposerReclaimState {
  const cancelId = state.pending?.mode === "queued" ? state.pending.turnId : null;
  return {
    draft: cloneDraft(editedDraft),
    pending: cancelId ? null : state.pending,
    cancelledQueueTurnIds: cancelId ? [...state.cancelledQueueTurnIds, cancelId] : state.cancelledQueueTurnIds,
  };
}

// 2. Per-site "Always Allow" web-fetch scoping (#3402)
export interface WebFetchScopeRule {
  readonly origin: string;
  readonly protocol: "http:" | "https:";
  readonly host: string;
  readonly port: string;
  readonly grantedAtMs: number;
  readonly grantedBy?: string;
}

export interface WebFetchAuditEvent {
  readonly atMs: number;
  readonly action: "grant" | "revoke" | "allow" | "deny" | "reject";
  readonly target: string;
  readonly normalizedOrigin?: string;
  readonly reason: string;
}

export interface WebFetchPermissionStore {
  readonly rules: Readonly<Record<string, WebFetchScopeRule>>;
  readonly audit: readonly WebFetchAuditEvent[];
}

export type NormalizedWebOriginResult =
  | { readonly ok: true; readonly origin: string; readonly protocol: "http:" | "https:"; readonly host: string; readonly port: string }
  | { readonly ok: false; readonly reason: string };

const HOSTNAME_PATTERN = /^[a-z0-9.-]+$|^\[[0-9a-f:]+\]$/u;

export function normalizeWebFetchOrigin(rawUrl: string): NormalizedWebOriginResult {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: false, reason: "URL cannot be empty." };
  if (trimmed.includes("*")) return { ok: false, reason: "Wildcard origins are prohibited." };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "Malformed URL." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: `Unsupported scheme "${parsed.protocol}"; only http and https are allowed.` };
  }
  if (parsed.username || parsed.password) return { ok: false, reason: "Embedded credentials in URL are not allowed." };
  const host = parsed.hostname.toLowerCase();
  if (!host || host.includes("*") || host.startsWith(".") || host.endsWith(".") || host.includes("..") || !HOSTNAME_PATTERN.test(host)) {
    return { ok: false, reason: "Invalid or unsafe hostname." };
  }
  const isDefaultPort = (parsed.protocol === "https:" && (parsed.port === "" || parsed.port === "443")) || (parsed.protocol === "http:" && (parsed.port === "" || parsed.port === "80"));
  const port = isDefaultPort ? "" : parsed.port;
  return { ok: true, origin: `${parsed.protocol}//${host}${port ? `:${port}` : ""}`, protocol: parsed.protocol, host, port };
}

export const createWebFetchPermissionStore = (): WebFetchPermissionStore => ({ rules: {}, audit: [] });

export function grantAlwaysAllowWebFetch(store: WebFetchPermissionStore, rawUrl: string, nowMs: number, grantedBy?: string): {
  readonly ok: boolean; readonly origin?: string; readonly reason: string; readonly store: WebFetchPermissionStore;
} {
  const normalized = normalizeWebFetchOrigin(rawUrl);
  if (!normalized.ok) {
    return { ok: false, reason: normalized.reason, store: { ...store, audit: [...store.audit, { atMs: nowMs, action: "reject", target: rawUrl, reason: normalized.reason }] } };
  }
  const rule: WebFetchScopeRule = { origin: normalized.origin, protocol: normalized.protocol, host: normalized.host, port: normalized.port, grantedAtMs: nowMs, ...(grantedBy ? { grantedBy } : {}) };
  const reason = "Granted exact-origin Always Allow rule.";
  return {
    ok: true,
    origin: normalized.origin,
    reason,
    store: { rules: { ...store.rules, [normalized.origin]: rule }, audit: [...store.audit, { atMs: nowMs, action: "grant", target: rawUrl, normalizedOrigin: normalized.origin, reason }] },
  };
}

export function revokeWebFetchOrigin(store: WebFetchPermissionStore, rawUrlOrOrigin: string, nowMs: number): {
  readonly revoked: boolean; readonly origin?: string; readonly store: WebFetchPermissionStore;
} {
  const normalized = normalizeWebFetchOrigin(rawUrlOrOrigin);
  if (!normalized.ok) {
    return { revoked: false, store: { ...store, audit: [...store.audit, { atMs: nowMs, action: "reject", target: rawUrlOrOrigin, reason: normalized.reason }] } };
  }
  const existed = Object.prototype.hasOwnProperty.call(store.rules, normalized.origin);
  const nextRules: Record<string, WebFetchScopeRule> = { ...store.rules };
  delete nextRules[normalized.origin];
  const reason = existed ? "Revoked origin rule." : "No matching origin rule existed.";
  return { revoked: existed, origin: normalized.origin, store: { rules: nextRules, audit: [...store.audit, { atMs: nowMs, action: "revoke", target: rawUrlOrOrigin, normalizedOrigin: normalized.origin, reason }] } };
}

export function evaluateWebFetchPermission(store: WebFetchPermissionStore, rawUrl: string, nowMs: number): {
  readonly allowed: boolean; readonly matchedOrigin?: string; readonly reason: string; readonly store: WebFetchPermissionStore;
} {
  const normalized = normalizeWebFetchOrigin(rawUrl);
  if (!normalized.ok) {
    return { allowed: false, reason: normalized.reason, store: { ...store, audit: [...store.audit, { atMs: nowMs, action: "reject", target: rawUrl, reason: normalized.reason }] } };
  }
  const allowed = store.rules[normalized.origin] !== undefined;
  const reason = allowed ? "Matched exact origin Always Allow rule." : "Origin is not allowlisted.";
  return {
    allowed,
    ...(allowed ? { matchedOrigin: normalized.origin } : {}),
    reason,
    store: { ...store, audit: [...store.audit, { atMs: nowMs, action: allowed ? "allow" : "deny", target: rawUrl, normalizedOrigin: normalized.origin, reason }] },
  };
}

// 3. Resilient scheduled automations & auto-unarchive (#3402)
export type AutomationFailureKind = "transient_error" | "timeout_hard_killed" | "invalid_session" | "invalid_directory" | "invalid_setup";

export interface AutomationDeadLetter {
  readonly atMs: number;
  readonly kind: AutomationFailureKind;
  readonly message: string;
  readonly hardKilled: boolean;
  readonly attempt: number;
}

export interface ScheduledAutomationRecord {
  readonly id: string;
  readonly enabled: boolean;
  readonly pausedReason?: "invalid_session" | "invalid_directory" | "invalid_setup";
  readonly intervalMs: number;
  readonly nextRunAtMs: number;
  readonly consecutiveFailures: number;
  readonly backoffMs: number;
  readonly deadLetters: readonly AutomationDeadLetter[];
}

export interface AutomationBackoffPolicy { readonly baseBackoffMs?: number; readonly maxBackoffMs?: number; readonly maxDeadLetters?: number; }
export type AutomationRunOutcome = { readonly ok: true } | { readonly ok: false; readonly kind: AutomationFailureKind; readonly message: string };

const PAUSING_FAILURES = new Set<AutomationFailureKind>(["invalid_session", "invalid_directory", "invalid_setup"]);

export function recordAutomationRunOutcome(
  schedules: readonly ScheduledAutomationRecord[],
  scheduleId: string,
  outcome: AutomationRunOutcome,
  nowMs: number,
  policy: AutomationBackoffPolicy = {},
): readonly ScheduledAutomationRecord[] {
  const baseBackoffMs = Math.max(1_000, policy.baseBackoffMs ?? 15_000);
  const maxBackoffMs = Math.max(baseBackoffMs, policy.maxBackoffMs ?? 3_600_000);
  const maxDeadLetters = Math.max(1, policy.maxDeadLetters ?? 20);
  return schedules.map((item) => {
    if (item.id !== scheduleId) return item;
    if (outcome.ok) return { ...item, consecutiveFailures: 0, backoffMs: 0, nextRunAtMs: nowMs + item.intervalMs };
    const nextFailures = item.consecutiveFailures + 1;
    const deadLetters = [...item.deadLetters, { atMs: nowMs, kind: outcome.kind, message: outcome.message, hardKilled: outcome.kind === "timeout_hard_killed", attempt: nextFailures }].slice(-maxDeadLetters);
    if (PAUSING_FAILURES.has(outcome.kind)) {
      return { ...item, enabled: false, pausedReason: outcome.kind as "invalid_session" | "invalid_directory" | "invalid_setup", consecutiveFailures: nextFailures, deadLetters };
    }
    const backoffMs = Math.min(maxBackoffMs, baseBackoffMs * 2 ** (nextFailures - 1));
    return { ...item, enabled: true, consecutiveFailures: nextFailures, backoffMs, nextRunAtMs: nowMs + Math.max(item.intervalMs, backoffMs), deadLetters };
  });
}

export function selectDueAutomations(schedules: readonly ScheduledAutomationRecord[], nowMs: number): readonly ScheduledAutomationRecord[] {
  return schedules.filter((item) => item.enabled && item.nextRunAtMs <= nowMs).sort((a, b) => a.nextRunAtMs - b.nextRunAtMs || a.id.localeCompare(b.id));
}

export type SessionUnarchiveTrigger = "user_message" | "incoming_reply" | "skill" | "shell_command" | "scheduled_trigger" | "read_only_inspect";

export function evaluateAutoUnarchive(session: { readonly id: string; readonly archived: boolean }, trigger: SessionUnarchiveTrigger): {
  readonly shouldUnarchive: boolean; readonly nextArchived: boolean; readonly reason: string;
} {
  if (!session.archived) return { shouldUnarchive: false, nextArchived: false, reason: "Session is already active." };
  if (trigger === "read_only_inspect") return { shouldUnarchive: false, nextArchived: true, reason: "Read-only inspection preserves archived state." };
  return { shouldUnarchive: true, nextArchived: false, reason: `Auto-unarchived session on ${trigger}.` };
}

// 4. T3 Code UX Ergonomics (#3404)
export type ChatTableFormat = "tsv" | "csv" | "markdown";

const escapeCsvCell = (value: string): string => (/[",\r\n]/u.test(value) ? `"${value.replaceAll("\"", "\"\"")}"` : value);
const sanitizeTsvCell = (value: string): string => value.replace(/\r?\n|\t/gu, " ");
const sanitizeMarkdownCell = (value: string): string => value.replace(/\r?\n/gu, " ").replaceAll("|", "\\|");

export function serializeChatTable(headers: readonly string[], rows: readonly (readonly string[])[], format: ChatTableFormat): string {
  const colCount = Math.max(headers.length, ...rows.map((r) => r.length), 0);
  if (colCount === 0) return "";
  const normalizeRow = (cells: readonly string[]): string[] => Array.from({ length: colCount }, (_, idx) => cells[idx] ?? "");
  const normHeaders = normalizeRow(headers);
  const normRows = rows.map(normalizeRow);
  if (format === "tsv") return [normHeaders, ...normRows].map((row) => row.map(sanitizeTsvCell).join("\t")).join("\n");
  if (format === "csv") return [normHeaders, ...normRows].map((row) => row.map(escapeCsvCell).join(",")).join("\r\n");
  const mdHeaders = normHeaders.map(sanitizeMarkdownCell);
  const mdRows = normRows.map((row) => row.map(sanitizeMarkdownCell));
  const widths = Array.from({ length: colCount }, (_, col) => Math.max(3, mdHeaders[col]?.length ?? 0, ...mdRows.map((row) => row[col]?.length ?? 0)));
  const formatLine = (cells: readonly string[]): string => `| ${cells.map((cell, idx) => cell.padEnd(widths[idx] ?? 3, " ")).join(" | ")} |`;
  return [formatLine(mdHeaders), `| ${widths.map((w) => "-".repeat(w)).join(" | ")} |`, ...mdRows.map(formatLine)].join("\n");
}

export interface ComposerEditBuffer { readonly text: string; readonly selectionStart: number; readonly selectionEnd: number; readonly mode: "markdown" | "plain_text"; }

const WRAP_DELIMITERS = new Set(["*", "_", "`", "~"]);

export function normalizePlainTextComposerInput(text: string): string {
  return text.replace(/\r\n?/gu, "\n").replace(/[\u200B-\u200D\uFEFF]/gu, "");
}

export function applyComposerInput(buffer: ComposerEditBuffer, input: string): ComposerEditBuffer {
  const start = Math.max(0, Math.min(buffer.selectionStart, buffer.text.length));
  const end = Math.max(start, Math.min(buffer.selectionEnd, buffer.text.length));
  const normalizedInput = buffer.mode === "plain_text" ? normalizePlainTextComposerInput(input) : input;
  if (buffer.mode === "markdown" && start < end && WRAP_DELIMITERS.has(normalizedInput)) {
    const wrapped = `${normalizedInput}${buffer.text.slice(start, end)}${normalizedInput}`;
    return { ...buffer, text: `${buffer.text.slice(0, start)}${wrapped}${buffer.text.slice(end)}`, selectionStart: start + 1, selectionEnd: end + 1 };
  }
  if (buffer.mode === "markdown" && start === end && normalizedInput === "\n") {
    const lineStart = buffer.text.lastIndexOf("\n", start - 1) + 1;
    const currentLine = buffer.text.slice(lineStart, start);
    const bulletMatch = /^(\s*(?:[-*+]|(\d+)\.)\s+)/u.exec(currentLine);
    if (bulletMatch) {
      const prefix = bulletMatch[2] ? `${currentLine.slice(0, currentLine.indexOf(bulletMatch[2]))}${Number(bulletMatch[2]) + 1}. ` : (bulletMatch[1] ?? "");
      const insert = `\n${prefix}`;
      const caret = start + insert.length;
      return { ...buffer, text: `${buffer.text.slice(0, start)}${insert}${buffer.text.slice(end)}`, selectionStart: caret, selectionEnd: caret };
    }
  }
  const caret = start + normalizedInput.length;
  return { ...buffer, text: `${buffer.text.slice(0, start)}${normalizedInput}${buffer.text.slice(end)}`, selectionStart: caret, selectionEnd: caret };
}

export interface PrDiffExpansionKey { readonly repo: string; readonly prNumber: number; readonly filePath: string; }
export type PrDiffExpansionState = Readonly<Record<string, boolean>>;

export function buildPrDiffExpansionKey(key: PrDiffExpansionKey): string {
  return `${key.repo.trim().toLowerCase()}#${Math.trunc(key.prNumber)}:${key.filePath.trim().replaceAll("\\", "/").replace(/^\.\/+/u, "")}`;
}

export function setPrDiffFileExpanded(state: PrDiffExpansionState, key: PrDiffExpansionKey, expanded: boolean): PrDiffExpansionState {
  return { ...state, [buildPrDiffExpansionKey(key)]: expanded };
}

export function isPrDiffFileExpanded(state: PrDiffExpansionState, key: PrDiffExpansionKey, defaultExpanded = false): boolean {
  const canonical = buildPrDiffExpansionKey(key);
  return Object.prototype.hasOwnProperty.call(state, canonical) ? Boolean(state[canonical]) : defaultExpanded;
}

export function reconcilePrDiffRefresh(state: PrDiffExpansionState, repo: string, prNumber: number, refreshedFilePaths: readonly string[]): PrDiffExpansionState {
  const prefix = `${repo.trim().toLowerCase()}#${Math.trunc(prNumber)}:`;
  const activeKeys = new Set(refreshedFilePaths.map((filePath) => buildPrDiffExpansionKey({ repo, prNumber, filePath })));
  const next: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(state)) {
    if (!k.startsWith(prefix) || activeKeys.has(k)) next[k] = v;
  }
  return next;
}

const LOGIN_SHELL_CLI_ALLOWLIST = new Set([
  "GH_CONFIG_DIR", "GH_HOST", "GLAB_CONFIG_DIR", "GITLAB_HOST", "AZURE_CONFIG_DIR",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "HOME", "PATH",
  "LANG", "LC_ALL", "TERM", "NO_COLOR", "COLORTERM", "EDITOR", "VISUAL",
]);
const SECRET_ENV_NAME_PATTERN = /(TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|ACCESS_KEY|CREDENTIAL|COOKIE|AUTH_HEADER|SESSION_KEY)/iu;

export interface FilteredCliEnvResult { readonly forwarded: Readonly<Record<string, string>>; readonly strippedSecretKeys: readonly string[]; readonly ignoredKeys: readonly string[]; }

export function filterLoginShellCliEnv(loginEnv: Readonly<Record<string, string | undefined>>): FilteredCliEnvResult {
  const forwarded: Record<string, string> = {};
  const strippedSecretKeys: string[] = [];
  const ignoredKeys: string[] = [];
  for (const key of Object.keys(loginEnv).sort()) {
    const value = loginEnv[key];
    if (value === undefined) continue;
    if (SECRET_ENV_NAME_PATTERN.test(key)) strippedSecretKeys.push(key);
    else if (LOGIN_SHELL_CLI_ALLOWLIST.has(key)) forwarded[key] = value;
    else ignoredKeys.push(key);
  }
  return { forwarded, strippedSecretKeys, ignoredKeys };
}

export interface NetBirdPeerCandidate { readonly address: string; readonly interfaceName?: string; readonly port?: number; readonly cidrRoute?: string; }
export interface NetBirdValidationResult {
  readonly valid: boolean;
  readonly kind: "cgnat_ipv4" | "ula_ipv6" | "netbird_fqdn" | "invalid";
  readonly normalizedAddress?: string;
  readonly isNetBirdInterface: boolean;
  readonly reason: string;
}

function parseIpv4Octets(address: string): readonly number[] | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

function isValidCidr(cidr: string): boolean {
  const [ip, prefixStr, extra] = cidr.split("/");
  if (!ip || !prefixStr || extra !== undefined || !/^\d{1,3}$/u.test(prefixStr)) return false;
  const prefix = Number(prefixStr);
  if (parseIpv4Octets(ip)) return prefix >= 8 && prefix <= 32;
  return /^[0-9a-f:]+$/iu.test(ip) && ip.includes(":") && prefix >= 8 && prefix <= 128;
}

export function validateNetBirdPeerAddress(candidate: NetBirdPeerCandidate): NetBirdValidationResult {
  const addr = candidate.address.trim().toLowerCase().replace(/^\[|\]$/gu, "");
  const isNetBirdInterface = /^(wt\d+|netbird\d*|nb[-_a-z0-9]*)$/u.test((candidate.interfaceName ?? "").trim().toLowerCase());
  if (!addr) return { valid: false, kind: "invalid", isNetBirdInterface, reason: "Peer address is empty." };
  if (candidate.port !== undefined && (!Number.isInteger(candidate.port) || candidate.port < 1 || candidate.port > 65_535)) {
    return { valid: false, kind: "invalid", isNetBirdInterface, reason: "Port must be an integer between 1 and 65535." };
  }
  if (candidate.cidrRoute !== undefined && !isValidCidr(candidate.cidrRoute.trim())) {
    return { valid: false, kind: "invalid", isNetBirdInterface, reason: "Invalid CIDR route syntax." };
  }
  const octets = parseIpv4Octets(addr);
  if (octets) {
    const [a = -1, b = -1] = octets;
    return a === 100 && b >= 64 && b <= 127
      ? { valid: true, kind: "cgnat_ipv4", normalizedAddress: addr, isNetBirdInterface, reason: "Valid NetBird CGNAT IPv4 peer address." }
      : { valid: false, kind: "invalid", isNetBirdInterface, reason: "IPv4 peer address must fall inside NetBird CGNAT 100.64.0.0/10." };
  }
  if (addr.includes(":")) {
    return /^fd[0-9a-f]{2}:[0-9a-f:]+$/u.test(addr) && !addr.includes(":::")
      ? { valid: true, kind: "ula_ipv6", normalizedAddress: addr, isNetBirdInterface, reason: "Valid IPv6 ULA mesh address." }
      : { valid: false, kind: "invalid", isNetBirdInterface, reason: "IPv6 peer address must be a valid ULA (fd00::/8) address." };
  }
  if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.(?:netbird\.cloud|netbird\.selfhosted)$/u.test(addr)) {
    return { valid: true, kind: "netbird_fqdn", normalizedAddress: addr, isNetBirdInterface, reason: "Valid NetBird peer FQDN." };
  }
  return { valid: false, kind: "invalid", isNetBirdInterface, reason: "Address is not a valid NetBird CGNAT IP, ULA IPv6, or NetBird FQDN." };
}
