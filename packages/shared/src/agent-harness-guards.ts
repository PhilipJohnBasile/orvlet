/* oxlint-disable eslint(max-lines) -- The council-owned file keeps the episode, edit and verification contracts together. */
import { z } from "zod";
import { canonicalizeCapsuleData, hashClaimCapsuleReceiptData } from "./claim-capsule.js";

const MAX_TOOL_JSON = 256_000;
const MAX_JSON_DEPTH = 64;
const STALL_REFUSALS = 8;

type ArgumentResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: "malformed-json" | "invalid-arguments"; message: string };

/** Accept only finite JSON numbers and bound the depth before recursive canonicalization. */
function parseBoundedJson(raw: string): unknown {
  if (raw.length > MAX_TOOL_JSON) throw new RangeError("Tool JSON is too large.");
  const value: unknown = JSON.parse(raw);
  const remaining = [{ value, depth: 0 }];
  for (let index = 0; index < remaining.length; index++) {
    const entry = remaining[index]!;
    if (entry.depth > MAX_JSON_DEPTH || typeof entry.value === "number" && !Number.isFinite(entry.value)) {
      throw new RangeError("Tool JSON is outside supported limits.");
    }
    if (entry.value && typeof entry.value === "object") {
      for (const nested of Object.values(entry.value)) remaining.push({ value: nested, depth: entry.depth + 1 });
    }
  }
  return value;
}

export function parseToolArguments<T>(raw: string, schema: z.ZodType<T>): ArgumentResult<T> {
  let value: unknown;
  try {
    value = parseBoundedJson(raw);
  } catch {
    return { ok: false, code: "malformed-json", message: "Tool arguments must be valid JSON within the size and depth limits." };
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, code: "invalid-arguments", message: "Tool arguments must be a JSON object." };
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const codes = [...new Set(parsed.error.issues.map((issue) => issue.code))].join(", ");
    return { ok: false, code: "invalid-arguments", message: `Tool arguments do not match the schema (${codes}).` };
  }
  return { ok: true, value: parsed.data };
}

function canonicalToolSchema(json: string): { names: Set<string>; bytes: string } {
  const raw = parseBoundedJson(json);
  const tools = z.array(z.record(z.string(), z.unknown())).min(1).max(512).parse(raw);
  const names = new Set<string>();
  for (const tool of tools) {
    const candidate = tool.type === "function" ? tool.function : tool;
    const parsed = z.object({ name: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/) }).parse(candidate);
    if (names.has(parsed.name)) throw new Error("Duplicate tool name.");
    names.add(parsed.name);
  }
  return { names, bytes: canonicalizeCapsuleData(raw) };
}

interface PhasePolicy {
  name: string;
  maxDispatches: number;
  toolCaps: Readonly<Record<string, number>>;
}

type DispatchRefusal = {
  status: "refused" | "aborted";
  notice: string;
  stallStreak: number;
};
type DispatchPermit<T> = {
  status: "admitted";
  ticket: symbol;
  value: T;
  remaining: number;
  notice: string;
};

/** Callers send the returned canonical string unchanged on every model request. */
export function createAgentEpisodeGuard(
  turnZeroToolsJson: string,
  phases: readonly PhasePolicy[],
  editTools: readonly string[],
  refusalAccounting: "call" | "model-turn" = "call",
) {
  if (refusalAccounting !== "call" && refusalAccounting !== "model-turn") {
    throw new Error("Invalid episode refusal accounting mode.");
  }
  const initial = canonicalToolSchema(turnZeroToolsJson);
  const toolsSha256 = hashClaimCapsuleReceiptData(JSON.parse(initial.bytes));
  const editors = new Set(editTools);
  const phaseNames = new Set<string>();
  const policies = phases.map(({ name, maxDispatches, toolCaps }) => {
    if (!name.trim() || name.length > 128 || phaseNames.has(name) ||
        !Number.isSafeInteger(maxDispatches) || maxDispatches < 0 || maxDispatches > 4096) {
      throw new Error("Invalid episode phase.");
    }
    phaseNames.add(name);
    const caps = new Map(Object.entries(toolCaps));
    for (const [tool, limit] of caps) {
      if (!initial.names.has(tool) || !Number.isSafeInteger(limit) || limit < 0 || limit > maxDispatches) {
        throw new Error("Invalid phase tool cap.");
      }
    }
    return { name, maxDispatches, caps };
  });
  if (!policies.length || [...editors].some((tool) => !initial.names.has(tool))) {
    throw new Error("Invalid episode tool configuration.");
  }

  let phaseIndex = 0;
  let current = policies[phaseIndex]!;
  let dispatches = 0;
  const toolCounts = new Map<string, number>();
  const inFlight = new Map<symbol, string>();
  const argumentsSeen = new Set<string>();
  let editEpoch = 0;
  let stallStreak = 0;
  let aborted = false;
  let activeModelTurn: number | undefined;
  let lastRefusalTurn: number | undefined;

  function refuseDispatch(notice: string): DispatchRefusal {
    if (!aborted && (refusalAccounting === "call" || lastRefusalTurn !== activeModelTurn)) {
      stallStreak++;
      lastRefusalTurn = activeModelTurn;
    }
    if (stallStreak >= STALL_REFUSALS) aborted = true;
    if (aborted) inFlight.clear();
    return {
      status: aborted ? "aborted" : "refused",
      notice: !aborted ? notice : refusalAccounting === "model-turn"
        ? "Episode stopped after eight model turns with refusals and no successful edit."
        : "Episode stopped after eight consecutive zero-edit refusals.",
      stallStreak,
    };
  }

  return {
    toolsSha256,
    toolsForTurn(proposedToolsJson: string, modelTurn?: number): string {
      if (canonicalToolSchema(proposedToolsJson).bytes !== initial.bytes) {
        throw new Error("The episode tool schema changed after turn zero.");
      }
      if (refusalAccounting === "model-turn") {
        if (typeof modelTurn !== "number" || !Number.isSafeInteger(modelTurn) || modelTurn < 0) {
          throw new Error("A model turn is required for this episode.");
        }
        if (aborted || activeModelTurn !== undefined && modelTurn < activeModelTurn) {
          throw new Error("This model turn cannot be opened.");
        }
        if (modelTurn !== activeModelTurn && inFlight.size > 0) {
          throw new Error("The current model turn still has unsettled tool tickets.");
        }
        activeModelTurn = modelTurn;
      }
      return initial.bytes;
    },
    advancePhase(name: string): boolean {
      const next = policies[phaseIndex + 1];
      if (aborted || inFlight.size || next?.name !== name) return false;
      phaseIndex++;
      current = next;
      dispatches = 0;
      toolCounts.clear();
      return true;
    },
    dispatch<T>(tool: string, rawArguments: string, schema: z.ZodType<T>, modelTurn?: number): DispatchRefusal | DispatchPermit<T> {
      if (refusalAccounting === "model-turn" && (activeModelTurn === undefined || modelTurn !== activeModelTurn)) {
        return { status: aborted ? "aborted" : "refused", notice: "Tool call does not belong to the current model turn.", stallStreak };
      }
      const cap = current.caps.get(tool) ?? 0;
      const used = toolCounts.get(tool) ?? 0;
      if (aborted || dispatches >= current.maxDispatches || used >= cap) {
        return refuseDispatch(`Tool unavailable in ${current.name}. 0 calls remaining for this tool.`);
      }
      const parsed = parseToolArguments(rawArguments, schema);
      if (!parsed.ok) return refuseDispatch(parsed.message);
      let key: string;
      try {
        key = hashClaimCapsuleReceiptData([tool, z.json().parse(parsed.value)]);
      } catch {
        return refuseDispatch("Validated tool arguments must remain JSON data.");
      }
      if (argumentsSeen.has(key)) return refuseDispatch("Repeated tool call without a successful edit.");
      if (argumentsSeen.size >= 4096) return refuseDispatch("Tool history is full for this edit epoch.");
      argumentsSeen.add(key);
      dispatches++;
      toolCounts.set(tool, used + 1);
      const ticket = Symbol(tool);
      inFlight.set(ticket, tool);
      const remaining = Math.min(current.maxDispatches - dispatches, cap - used - 1);
      return { status: "admitted", ticket, value: parsed.value, remaining, notice: `${remaining} calls remaining for this tool.` };
    },
    complete(ticket: symbol, outcome: "success" | "failed" | "edited"): boolean {
      const tool = inFlight.get(ticket);
      if (!tool || outcome === "edited" && !editors.has(tool)) return false;
      inFlight.delete(ticket);
      if (outcome === "edited") {
        // Outstanding callbacks belong to the previous edit epoch.
        inFlight.clear();
        editEpoch++;
        stallStreak = 0;
        argumentsSeen.clear();
      }
      return true;
    },
    state() {
      return { phase: current.name, editEpoch, stallStreak, aborted };
    },
    temperature(currentTemperature: number): number {
      return stallStreak > 0 && currentTemperature === 0 ? 0.25 : currentTemperature;
    },
  };
}

/** Removes hidden spans, including unterminated spans and unmatched closing markers. */
export function sanitizeThinkOnlyReply(text: string): string {
  let visible = "";
  let from = 0;
  let depth = 0;
  for (const tag of text.matchAll(/<\s*(\/?)\s*think\s*>/gi)) {
    if (!depth) visible += text.slice(from, tag.index);
    if (tag[1] === "/") {
      if (!depth) visible = "";
      else depth--;
    } else {
      depth++;
    }
    from = tag.index + tag[0].length;
  }
  if (!depth) visible += text.slice(from);
  return visible.trim() ? visible : "";
}

export function reasoningForReplay(
  message: { content: string; reasoning_content?: string },
  sameUserTurn: boolean,
): { content: string; reasoning_content?: string } {
  return sameUserTurn ? { ...message } : { content: sanitizeThinkOnlyReply(message.content) };
}

export interface VerifierRawMessage {
  readonly role: string;
  readonly content: string;
  readonly reasoning_content?: unknown;
  readonly reasoning?: unknown;
  readonly thinking?: unknown;
  readonly thought?: unknown;
  readonly scratchpad?: unknown;
  readonly [extra: string]: unknown;
}

export interface VerifierRawToolObservation {
  readonly name: string;
  readonly callFingerprint?: string;
  readonly visibility: "agent" | "private";
  readonly outcome: "ok" | "failed" | "refused" | "duplicate";
  readonly exitCode?: number;
  readonly appliedEdit?: boolean;
  readonly stdout?: string;
  readonly [extra: string]: unknown;
}

export interface VisibleVerifierMessage {
  readonly role: string;
  readonly content: string;
}

export interface VisibleVerifierToolObservation {
  readonly name: string;
  readonly callFingerprint?: string;
  readonly outcome: "ok" | "failed" | "refused" | "duplicate";
  readonly exitCode?: number;
  readonly appliedEdit?: boolean;
  readonly stdout?: string;
}

export interface VisibleVerifierProjection {
  readonly messages: VisibleVerifierMessage[];
  readonly toolObservations: VisibleVerifierToolObservation[];
  readonly hiddenReasoningFieldsStripped: number;
  readonly privateToolObservationsStripped: number;
  readonly hiddenSpansStripped: number;
}

const HIDDEN_TAG_NAMES = ["think", "scratchpad", "private", "hidden_reasoning"] as const;
const HIDDEN_MESSAGE_FIELDS = [
  "reasoning_content",
  "reasoning",
  "thinking",
  "thought",
  "scratchpad",
  "grade_reason",
  "gold_patch",
  "hidden_tests",
  "verifier_verdict",
] as const;

function stripTaggedSpan(text: string, tagName: string): { text: string; stripped: number } {
  let visible = "";
  let from = 0;
  let depth = 0;
  let stripped = 0;
  const re = new RegExp(`<\\s*(\\/?)\\s*${tagName}\\s*>`, "gi");
  for (const tag of text.matchAll(re)) {
    if (!depth) visible += text.slice(from, tag.index);
    if (tag[1] === "/") {
      if (!depth) {
        visible = "";
        stripped += 1;
      } else {
        depth -= 1;
      }
    } else {
      depth += 1;
      stripped += 1;
    }
    from = tag.index + tag[0].length;
  }
  if (!depth) visible += text.slice(from);
  return { text: visible.trim() ? visible : "", stripped };
}

/** Strips hidden reasoning/scratchpad/private XML spans (including unterminated tags) for verifier inputs. */
export function sanitizeVisibleVerifierText(text: string): { text: string; strippedSpans: number } {
  let current = text;
  let strippedSpans = 0;
  for (const tag of HIDDEN_TAG_NAMES) {
    const next = stripTaggedSpan(current, tag);
    current = next.text;
    strippedSpans += next.stripped;
  }
  return { text: current.trim(), strippedSpans };
}

/**
 * FM #79 (#3430): projects messages and tool observations strictly to agent-visible verifier inputs.
 * Strips reasoning/scratchpad fields, hidden XML spans, non-agent tool observations, and hidden
 * grader/oracle sidecars so learned verifiers and harvesters never condition on privileged state.
 */
export function projectVisibleVerifierInput(input: {
  readonly messages?: readonly VerifierRawMessage[];
  readonly toolObservations?: readonly VerifierRawToolObservation[];
}): VisibleVerifierProjection {
  let hiddenReasoningFieldsStripped = 0;
  let privateToolObservationsStripped = 0;
  let hiddenSpansStripped = 0;

  const messages: VisibleVerifierMessage[] = [];
  for (const raw of input.messages ?? []) {
    for (const key of HIDDEN_MESSAGE_FIELDS) {
      if (raw[key] !== undefined) hiddenReasoningFieldsStripped += 1;
    }
    for (const key of Object.keys(raw)) {
      if (key.startsWith("private_") && raw[key] !== undefined) hiddenReasoningFieldsStripped += 1;
    }
    const sanitized = sanitizeVisibleVerifierText(typeof raw.content === "string" ? raw.content : "");
    hiddenSpansStripped += sanitized.strippedSpans;
    messages.push({ role: raw.role, content: sanitized.text });
  }

  const toolObservations: VisibleVerifierToolObservation[] = [];
  for (const obs of input.toolObservations ?? []) {
    if (obs.visibility !== "agent") {
      privateToolObservationsStripped += 1;
      continue;
    }
    let cleanStdout: string | undefined;
    if (typeof obs.stdout === "string") {
      const sanitized = sanitizeVisibleVerifierText(obs.stdout);
      hiddenSpansStripped += sanitized.strippedSpans;
      cleanStdout = sanitized.text;
    }
    toolObservations.push({
      name: obs.name,
      ...(obs.callFingerprint !== undefined ? { callFingerprint: obs.callFingerprint } : {}),
      outcome: obs.outcome,
      ...(obs.exitCode !== undefined ? { exitCode: obs.exitCode } : {}),
      ...(obs.appliedEdit ? { appliedEdit: true } : {}),
      ...(cleanStdout !== undefined ? { stdout: cleanStdout } : {}),
    });
  }

  return {
    messages,
    toolObservations,
    hiddenReasoningFieldsStripped,
    privateToolObservationsStripped,
    hiddenSpansStripped,
  };
}

const MAX_FILE_CHARS = 2 * 1024 * 1024;
const MAX_BATCH_CHARS = 8 * 1024 * 1024;
const batchEdit = z.strictObject({
  path: z.string().min(1).max(512),
  search: z.string().min(1).max(MAX_FILE_CHARS),
  replace: z.string().max(MAX_FILE_CHARS),
});
const batchEdits = z.array(batchEdit).min(1).max(256);
export type BatchEdit = z.infer<typeof batchEdit>;

function relativeEditPath(path: string): boolean {
  return /^[A-Za-z0-9_. /-]{1,512}$/.test(path) &&
    path.split("/").every((part) => part && part !== "." && part !== ".." &&
      part === part.trim() && !part.endsWith(".") && part.toLowerCase() !== ".git");
}

function bracketsBalanced(text: string): boolean {
  const closing: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
  const stack: string[] = [];
  for (const [token] of text.matchAll(/[()[\]{}]/g)) {
    if (Object.hasOwn(closing, token)) stack.push(closing[token]!);
    else if (stack.pop() !== token) return false;
  }
  return stack.length === 0;
}

export type SyntaxValidator = (path: string, source: string) => boolean;

/** Pure copy-on-success edit. The owner publishes the returned map as a single transaction. */
export function editFilesBatch(
  files: ReadonlyMap<string, string>,
  edits: unknown,
  validateAst?: SyntaxValidator,
): { ok: true; files: ReadonlyMap<string, string>; changedPaths: string[] } |
   { ok: false; reason: "invalid-edit" | "ambiguous-search" | "invalid-syntax" | "no-change"; editIndex?: number } {
  const parsed = batchEdits.safeParse(edits);
  if (!parsed.success) return { ok: false, reason: "invalid-edit" };
  const changed = new Map<string, string>();
  let work = 0;
  for (const [index, { path, search, replace }] of parsed.data.entries()) {
    const current = changed.get(path) ?? files.get(path);
    work += (current?.length ?? 0) + search.length + replace.length;
    if (!relativeEditPath(path) || current === undefined || current.length > MAX_FILE_CHARS ||
        replace.includes("\0") || work > MAX_BATCH_CHARS) {
      return { ok: false, reason: "invalid-edit", editIndex: index };
    }
    const at = current.indexOf(search);
    if (at < 0 || current.indexOf(search, at + 1) !== -1) {
      return { ok: false, reason: "ambiguous-search", editIndex: index };
    }
    const next = current.slice(0, at) + replace + current.slice(at + search.length);
    if (next.length > MAX_FILE_CHARS) return { ok: false, reason: "invalid-edit", editIndex: index };
    changed.set(path, next);
  }
  const result = new Map(files);
  const changedPaths: string[] = [];
  for (const [path, source] of changed) {
    if (result.get(path) === source) continue;
    try {
      const code = /\.(?:pyi?|[cm]?[jt]sx?|java|swift|rs|[ch](?:pp)?|go|kt|cs|rb|sh|php|lua)$/i.test(path);
      const json = /\.json$/i.test(path);
      if (json) JSON.parse(source);
      const accepted = validateAst ? validateAst(path, source) === true : json || !code && bracketsBalanced(source);
      if (!accepted) return { ok: false, reason: "invalid-syntax" };
    } catch {
      return { ok: false, reason: "invalid-syntax" };
    }
    result.set(path, source);
    changedPaths.push(path);
  }
  return changedPaths.length ? { ok: true, files: result, changedPaths } : { ok: false, reason: "no-change" };
}

function endOfJsonObject(text: string): number {
  if (text[0] !== "{") return -1;
  let depth = 0;
  let quoted = false;
  let escape = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (escape) escape = false;
      else if (char === "\\") escape = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) return index + 1;
  }
  return -1;
}

/** Reads the complete block suffix after an optional JSON argument object. */
export function harvestTrailingSearchReplace(raw: string):
  { ok: true; edits: BatchEdit[] } | { ok: false; message: string } {
  if (raw.length > MAX_TOOL_JSON) return { ok: false, message: "Search/replace response is too large." };
  let text = raw.trimStart();
  if (text.startsWith("{")) {
    const end = endOfJsonObject(text);
    try {
      if (end < 0) throw new Error("Missing JSON boundary.");
      parseBoundedJson(text.slice(0, end));
    } catch {
      return { ok: false, message: "Malformed JSON before the trailing edit blocks." };
    }
    text = text.slice(end).trimStart();
  }
  const lines = text.split(/(?<=\n)/);
  const markers = new Set(["<<<<<<< SEARCH", "=======", ">>>>>>> REPLACE"]);
  let cursor = 0;
  const line = () => lines[cursor++]?.replace(/\r?\n$/, "");
  function section(endMarker: string): string | undefined {
    const start = cursor;
    while (cursor < lines.length) {
      const current = line()!;
      if (current === endMarker) return lines.slice(start, cursor - 1).join("").replace(/\r?\n$/, "");
      if (markers.has(current)) return undefined;
    }
    return undefined;
  }
  const edits: BatchEdit[] = [];
  while (cursor < lines.length) {
    const path = line()!;
    if (!path.trim()) continue;
    const opened = line() === "<<<<<<< SEARCH";
    const search = opened ? section("=======") : undefined;
    const replace = search ? section(">>>>>>> REPLACE") : undefined;
    if (!relativeEditPath(path) || !search || replace === undefined || edits.length >= 256) {
      return { ok: false, message: "Expected a path, a nonempty SEARCH body, and a closed REPLACE block." };
    }
    edits.push({ path, search, replace });
  }
  return edits.length ? { ok: true, edits } : { ok: false, message: "No trailing SEARCH/REPLACE blocks were found." };
}

const OBSERVATION_CHAR_LIMIT = 72_000;
const OBSERVATION_OMISSION = "[Observation text omitted]";

export function compactMiddleObservations<T extends { role: string; content: string }>(messages: readonly T[]): T[] {
  let excess = messages.reduce((sum, message) => sum + (message.role === "tool" ? message.content.length : 0), 0)
    - OBSERVATION_CHAR_LIMIT;
  if (excess <= 0) return [...messages];
  const output = [...messages];
  // Visit middle observations first, then the ends if the retained observations still exceed the limit.
  const indexes = messages.flatMap((message, index) => message.role === "tool" ? [index] : []);
  const ordered = [...indexes.slice(1, -1), ...indexes.slice(0, 1), ...indexes.slice(Math.max(1, indexes.length - 1))];
  for (const index of ordered) {
    if (excess <= 0) break;
    const message = messages[index]!;
    const length = Math.max(0, message.content.length - excess);
    if (length === message.content.length) continue;
    const edges = Math.max(0, length - OBSERVATION_OMISSION.length);
    const head = Math.ceil(edges / 2);
    const tail = Math.floor(edges / 2);
    const content = length < OBSERVATION_OMISSION.length ? "" :
      message.content.slice(0, head) + OBSERVATION_OMISSION + (tail ? message.content.slice(-tail) : "");
    output[index] = { ...message, content };
    excess -= message.content.length - content.length;
  }
  return output;
}

export function repositoryTestVerdict(ran: number, failed: number, exitCode: number) {
  if (!Number.isSafeInteger(ran) || ran < 0 || !Number.isSafeInteger(failed) || failed < 0 || failed > ran) {
    throw new RangeError("Invalid repository test counts.");
  }
  return { repo_tests_ran: ran, repo_tests_ok: ran > 0 && failed === 0 && exitCode === 0 };
}

const VERIFY_WALL_MS = 180_000;
const REVISION_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const VERIFY_SHA = /^[0-9a-f]{64}$/;

type CheckRequest = {
  kind: "run-base" | "run-patch";
  ticket: symbol;
  attempt: number;
  revision: string;
  checkSha256: string;
  remainingMs: number;
};
type VerifyDecision =
  | CheckRequest
  | { kind: "retry" | "verified" | "timed-out" | "exhausted" | "stale" | "invalid"; remainingMs: number };

const verifyOutcome = z.strictObject({
  revision: z.string(),
  checkSha256: z.string(),
  cleanCheckout: z.literal(true),
  result: z.enum(["pass", "assertion-failed", "infrastructure-failed", "timeout"]),
  assertionsRan: z.number().int().nonnegative(),
});

/** The trusted runner executes only the issued revision/check and enforces the remaining deadline. */
export function createVerifyLoop(baseSha: string, startMs: number, maxAttempts = 3) {
  if (!REVISION_SHA.test(baseSha) || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 3 ||
      !Number.isFinite(startMs) || !Number.isFinite(startMs + VERIFY_WALL_MS)) {
    throw new RangeError("Invalid Verify-Loop limits or base revision.");
  }
  let attempt = 0;
  let patchSha = "";
  let active: CheckRequest | undefined;
  let terminal: VerifyDecision | undefined;
  let lastMs = startMs;

  function checkTime(nowMs: number): VerifyDecision | undefined {
    if (terminal) return terminal;
    if (!Number.isFinite(nowMs) || nowMs < lastMs) terminal = Object.freeze({ kind: "invalid", remainingMs: 0 });
    else if (nowMs - startMs >= VERIFY_WALL_MS) terminal = Object.freeze({ kind: "timed-out", remainingMs: 0 });
    else lastMs = nowMs;
    if (terminal) active = undefined;
    return terminal;
  }

  function remaining(): number {
    return VERIFY_WALL_MS - (lastMs - startMs);
  }

  function issue(kind: CheckRequest["kind"], revision: string, checkSha256: string): CheckRequest {
    active = Object.freeze({ kind, ticket: Symbol(kind), attempt, revision, checkSha256, remainingMs: remaining() });
    return active;
  }

  function failedAttempt(): VerifyDecision {
    active = undefined;
    if (attempt < maxAttempts) return { kind: "retry", remainingMs: remaining() };
    terminal = Object.freeze({ kind: "exhausted", remainingMs: remaining() });
    return terminal;
  }

  return {
    begin(nowMs: number, patch: string, checkSha256: string): VerifyDecision {
      const stopped = checkTime(nowMs);
      if (stopped) return stopped;
      if (active || !REVISION_SHA.test(patch) || patch === baseSha || !VERIFY_SHA.test(checkSha256)) {
        return { kind: "invalid", remainingMs: remaining() };
      }
      attempt++;
      patchSha = patch;
      return issue("run-base", baseSha, checkSha256);
    },
    report(nowMs: number, ticket: symbol, input: unknown): VerifyDecision {
      if (!terminal && (!active || active.ticket !== ticket)) return { kind: "stale", remainingMs: remaining() };
      const stopped = checkTime(nowMs);
      if (stopped) return stopped;
      if (!active || active.ticket !== ticket) return { kind: "stale", remainingMs: remaining() };
      const parsed = verifyOutcome.safeParse(input);
      if (!parsed.success || parsed.data.revision !== active.revision || parsed.data.checkSha256 !== active.checkSha256 ||
          !parsed.data.assertionsRan) return failedAttempt();
      if (active.kind === "run-base" && parsed.data.result === "assertion-failed") {
        return issue("run-patch", patchSha, active.checkSha256);
      }
      if (active.kind === "run-patch" && parsed.data.result === "pass") {
        active = undefined;
        terminal = Object.freeze({ kind: "verified", remainingMs: remaining() });
        return terminal;
      }
      return failedAttempt();
    },
    tick(nowMs: number): VerifyDecision | undefined {
      return checkTime(nowMs);
    },
  };
}
