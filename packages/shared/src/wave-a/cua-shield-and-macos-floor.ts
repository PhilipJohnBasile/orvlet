export function selectComputerUseModel(agent: string | undefined, global: string | undefined, chat: string,
  available: ReadonlySet<string>) {
  const model = agent ?? global ?? chat;
  if (!model?.trim() || !available.has(model)) throw new Error("Selected Computer Use model is unavailable.");
  return model;
}

interface InputCapability {
  readonly accessibility: boolean;
  readonly keyboard: boolean;
  readonly pointerHitsTarget: boolean;
}

export function planInputRung(capability: InputCapability) {
  if (capability.accessibility === true) return "accessibility";
  if (capability.keyboard === true) return "keyboard_shortcut";
  if (capability.pointerHitsTarget === true) return "synthetic_pointer";
  throw new Error("No verified input path to the target.");
}

export type GroundingRung = ReturnType<typeof planInputRung>;
export interface BundleGroundingProfile { readonly bundleId: string; readonly bundleVersion: string; readonly rung: GroundingRung; readonly verifiedAt: number; }
const groundingIdentity = (value: string, label: string) => { if (typeof value !== "string" || !value.trim()) throw new Error(`A ${label} is required.`); return value; };
// Cached per-bundle grounding profiles (row 3374): rung last verified for one exact bundle+version.
// Lookups fail closed on version change, expiry, or unknown bundle; recording with no verified
// input path throws and stores nothing. In-memory only; no persistence.
export class BundleGroundingProfileCache {
  readonly #ttlMs: number; readonly #capacity: number; readonly #entries = new Map<string, BundleGroundingProfile>(); #last = 0;
  constructor(ttlMs: number, capacity = 64) {
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new Error("A positive grounding-profile TTL is required.");
    if (!Number.isSafeInteger(capacity) || capacity <= 0) throw new Error("A positive grounding-profile capacity is required.");
    this.#ttlMs = ttlMs; this.#capacity = capacity;
  }
  get size() { return this.#entries.size; }
  #checkNow(now: number) { if (!Number.isSafeInteger(now) || now < 0 || now < this.#last) throw new Error("Invalid monotonic timestamp."); this.#last = now; }
  static #key(bundleId: string, bundleVersion: string) { return `${bundleId}\0${bundleVersion}`; }
  record(bundleId: string, bundleVersion: string, capability: InputCapability, now: number): BundleGroundingProfile {
    const id = groundingIdentity(bundleId, "bundle identifier"), version = groundingIdentity(bundleVersion, "bundle version");
    this.#checkNow(now);
    const profile = Object.freeze({ bundleId: id, bundleVersion: version, rung: planInputRung(capability), verifiedAt: now });
    const key = BundleGroundingProfileCache.#key(id, version);
    this.#entries.delete(key); this.#entries.set(key, profile);
    while (this.#entries.size > this.#capacity) this.#entries.delete(this.#entries.keys().next().value!);
    return profile;
  }
  lookup(bundleId: string, bundleVersion: string, now: number): BundleGroundingProfile | undefined {
    const key = BundleGroundingProfileCache.#key(groundingIdentity(bundleId, "bundle identifier"), groundingIdentity(bundleVersion, "bundle version"));
    this.#checkNow(now);
    const profile = this.#entries.get(key);
    if (!profile) return undefined;
    if (now - profile.verifiedAt >= this.#ttlMs) { this.#entries.delete(key); return undefined; }
    return profile;
  }
  invalidate(bundleId: string) { const id = groundingIdentity(bundleId, "bundle identifier"); for (const [key, profile] of this.#entries) if (profile.bundleId === id) this.#entries.delete(key); }
  clear() { this.#entries.clear(); }
}

interface WindowTarget {
  readonly agent: string;
  readonly windowId: string;
  readonly settled: boolean;
  readonly captureExcluded: boolean;
  readonly frontmostFallback: boolean;
  readonly confirmed: boolean;
  readonly lockApp: boolean;
}
interface Action extends InputCapability {
  readonly key?: string;
  readonly modifiers?: readonly string[];
  readonly menu?: string;
  readonly needsApproval: boolean;
}
type PreparedAction = Readonly<{ rung: ReturnType<typeof planInputRung>; windowId: string;
  approvalRequired: boolean; input: Readonly<Action> }>;

function consequential(action: Action) {
  const chord = (action.key ?? "").replaceAll("⌘", "cmd+").replaceAll("⌥", "opt+")
    .replaceAll("⇧", "shift+").replaceAll("⌃", "ctrl+").toLowerCase().split("+").map(part => part.trim());
  const key = chord.pop()!;
  const modifiers = new Set([...chord, ...(action.modifiers ?? [])].map(value => value.trim().toLowerCase()));
  const command = ["command", "cmd", "meta", "super", "⌘"].some(value => modifiers.has(value));
  const option = ["option", "opt", "alt", "⌥"].some(value => modifiers.has(value));
  return action.needsApproval !== false || (command && (["enter", "return", "delete", "backspace", "q"].includes(key) ||
    (option && ["escape", "esc"].includes(key)))) || /^(?:force\s+quit|quit|restart)\b/iu.test(action.menu?.trim() ?? "");
}

function timestamp(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid monotonic timestamp.");
  return value;
}

export class ComputerUseController {
  readonly #timeout: number;
  #deadline = 0;
  #last = 0;
  #lease?: Readonly<{ agent: string; windowId: string; locked: boolean; captureExcluded: true }>;
  #action?: PreparedAction;
  #phase: "approval" | "ready" | "working" | undefined;
  constructor(timeoutMs: number) {
    if (!timestamp(timeoutMs)) throw new Error("A positive watchdog interval is required.");
    this.#timeout = timeoutMs;
  }

  start(target: WindowTarget, now: number) {
    if (this.#lease || !target.agent.trim() || !target.windowId.trim() || target.settled !== true ||
      target.captureExcluded !== true || typeof target.frontmostFallback !== "boolean" ||
      (target.frontmostFallback && target.confirmed !== true) ||
      typeof target.lockApp !== "boolean") throw new Error("Target shield cannot be acquired.");
    this.#deadline = timestamp(timestamp(now) + this.#timeout);
    this.#last = now;
    this.#lease = Object.freeze({ agent: target.agent, windowId: target.windowId, locked: target.lockApp, captureExcluded: true as const });
    return this.#lease;
  }

  get state() { return { lease: this.#lease, action: this.#action, phase: this.#phase }; }

  watchdog(now: number) {
    if (!this.#lease) return false;
    if (!Number.isSafeInteger(now) || now < this.#last || now >= this.#deadline) { this.stop(); return true; }
    this.#last = now;
    return false;
  }

  #check(lease: object, now: number) {
    if (this.#lease !== lease || !lease || this.watchdog(now)) throw new Error("Stale Computer Use lease.");
  }

  heartbeat(lease: object, now: number) {
    this.#check(lease, now);
    this.#deadline = timestamp(now + this.#timeout);
  }

  prepare(lease: object, action: Action, now: number) {
    this.#check(lease, now);
    if (this.#action) throw new Error("Finish the previous action first.");
    const rung = planInputRung(action);
    const approvalRequired = consequential(action);
    this.#action = Object.freeze({ windowId: this.#lease!.windowId, rung, approvalRequired,
      input: Object.freeze({ ...action, modifiers: Object.freeze([...(action.modifiers ?? [])]) }) });
    this.#phase = approvalRequired ? "approval" : "ready";
    return this.#action;
  }

  approve(lease: object, action: object, now: number) {
    this.#check(lease, now);
    if (this.#action !== action || this.#phase !== "approval") throw new Error("Stale approval.");
    this.#phase = "ready";
  }

  dispatch(lease: object, action: object, now: number) {
    this.#check(lease, now);
    if (this.#action !== action || this.#phase !== "ready") throw new Error("Input has no current approval.");
    this.#phase = "working";
    return this.#action;
  }

  verified(lease: object, action: object, success: boolean, now: number) {
    this.#check(lease, now);
    if (this.#action !== action || this.#phase !== "working") throw new Error("Stale action result.");
    if (success !== true) { this.stop(); return; }
    this.#action = undefined;
    this.#phase = undefined;
  }

  targetLost(lease: object) { if (lease === this.#lease) this.stop(); }

  /** Unconditional teardown for global Esc, Stop and app quit, including during approval or input. */
  stop() {
    this.#action = undefined;
    this.#phase = undefined;
    this.#lease = undefined;
  }
}

interface Token {
  readonly value: string;
  readonly line: number;
}

type CodeMode = { kind: "code"; interpolationDepth: number; line: number };
type TextMode = { kind: "string" | "regex"; close: string; escape: string; multiline: boolean; line: number };

/** Keep structural tokens and executable interpolation, leaving Swift literal text out of the audit. */
function tokenizeSwiftFloor(source: string) {
  const tokens: Token[] = [];
  const review = new Set<number>();
  const token = /\s+|\/\/[^\n]*|\/\*|#+\/|#*(?:"""|")|[A-Za-z_][A-Za-z_0-9]*|\d+(?:\.\d+)*|./gsy;
  const numericLiteral = /"\d+(?:\.\d+)*"/y;
  const commentEdge = /\/\*|\*\//gu;
  const stack: (CodeMode | TextMode)[] = [{ kind: "code", interpolationDepth: 0, line: 1 }];
  let line = 1;
  let offset = 0;

  function advance(end: number) {
    line += (source.slice(offset, end).match(/\n/gu) ?? []).length;
    offset = end;
  }

  while (offset < source.length) {
    const mode = stack.at(-1)!;
    if (mode.kind !== "code") {
      if (source.startsWith(mode.close, offset)) {
        advance(offset + mode.close.length);
        stack.pop();
        continue;
      }
      if (!mode.multiline && /[\r\n]/u.test(source[offset]!)) {
        review.add(mode.line);
        stack.pop();
        continue;
      }
      if (source.startsWith(mode.escape, offset)) {
        const escaped = offset + mode.escape.length;
        if (mode.kind === "string" && source[escaped] === "(") {
          tokens.push({ value: "(", line });
          stack.push({ kind: "code", interpolationDepth: 1, line });
        }
        advance(Math.min(escaped + 1, source.length));
      } else {
        if (source[offset] === "\n") line++;
        offset++;
      }
      continue;
    }

    token.lastIndex = offset;
    const value = token.exec(source)![0];
    let end = token.lastIndex;
    if (value === "/*") {
      let depth = 1;
      commentEdge.lastIndex = end;
      while (depth) {
        const next = commentEdge.exec(source);
        if (!next) {
          review.add(line);
          end = source.length;
          break;
        }
        depth += next[0] === "/*" ? 1 : -1;
        end = commentEdge.lastIndex;
      }
    } else if (/^(?:#*"|#+\/)/u.test(value)) {
      const hashes = value.match(/^#*/u)![0];
      const delimiter = value.slice(hashes.length);
      numericLiteral.lastIndex = offset;
      const numeric = value === '"' ? numericLiteral.exec(source)?.[0] : undefined;
      if (numeric) {
        tokens.push({ value: numeric, line });
        end = numericLiteral.lastIndex;
      } else {
        const regex = delimiter === "/";
        const kind = regex ? "regex" : "string";
        tokens.push({ value: regex ? "<regex>" : "<string>", line });
        stack.push({
          kind, close: delimiter + hashes, escape: regex ? "\\" : "\\" + hashes,
          multiline: delimiter !== '"', line,
        });
      }
    } else if (!value.startsWith("//") && value.trim()) {
      tokens.push({ value, line });
      if (mode.interpolationDepth > 0) {
        if (value === "(") mode.interpolationDepth++;
        else if (value === ")" && --mode.interpolationDepth === 0) stack.pop();
      }
    }
    advance(end);
  }
  for (const mode of stack.slice(1)) review.add(mode.line);
  return { tokens, review };
}

interface Source { readonly path: string; readonly text: string }
interface Finding { path: string; line: number; symbol: string }
const defaultSymbols = ["variant.displayName"];

function manifestFloor(tokens: Token[]) {
  const declarations: number[] = [];
  const constructors = tokens.flatMap((t, i) => t.value === "Package" && tokens[i + 1]?.value === "(" ? [i] : []);
  if (constructors.length !== 1) return undefined;
  let depth = 1;
  for (let k = constructors[0]! + 2; k < tokens.length && depth; k++) {
    const value = tokens[k]!.value;
    if (depth === 1 && value === "platforms" && tokens[k + 1]?.value === ":") declarations.push(k);
    if (["(", "[", "{"].includes(value)) depth++;
    if ([")", "]", "}"].includes(value)) depth--;
  }
  if (depth) return undefined;
  if (declarations.length !== 1) return undefined;
  let i = declarations[0]! + 2;
  if (tokens[i++]?.value !== "[") return undefined;
  const floors: { normalized: string; clause: string }[] = [];
  while (i < tokens.length && tokens[i]?.value !== "]") {
    if (tokens[i++]?.value !== ".") return undefined;
    const platform = tokens[i++]?.value;
    if (tokens[i++]?.value !== "(") return undefined;
    const namedFloor = tokens[i]?.value === ".";
    const value = tokens[namedFloor ? ++i : i]?.value;
    i++;
    if (tokens[i++]?.value !== ")") return undefined;
    if (platform === "macOS") {
      const version = value?.match(namedFloor ? /^v(\d+(?:_\d+)*)$/u : /^"(\d+(?:\.\d+)*)"$/u);
      if (!version) return undefined;
      floors.push({ normalized: version[1]!.replaceAll("_", "."),
        clause: `.macOS(${namedFloor ? "." : ""}${value})` });
    }
    if (tokens[i]?.value !== "]" && tokens[i++]?.value !== ",") return undefined;
  }
  return tokens[i]?.value === "]" && floors.length === 1 ? floors[0] : undefined;
}

/** Discover simple SDK-style declarations in the supplied Swift corpus without consulting an installed SDK. */
function declared27Symbols(tokens: Token[]) {
  const declared = new Map<number, string>();
  for (const [i, t] of tokens.entries()) {
    if (t.value !== "@" || tokens[i + 1]?.value !== "available") continue;
    const annotation = tokens.slice(i + 2, i + 8).map(part => part.value).join(" ");
    if (!/^\( macOS 27(?:\.\d+)* , \* \)$/u.test(annotation)) continue;
    let j = i + 8;
    while (["public", "private", "internal", "static", "final", "open"].includes(tokens[j]?.value ?? "")) j++;
    if (!["func", "struct", "class", "enum", "protocol", "var", "let"].includes(tokens[j]?.value ?? "")) continue;
    const name = tokens[j + 1]?.value;
    if (name && /^[A-Za-z_]\w*$/u.test(name)) declared.set(j + 1, name);
  }
  return declared;
}

function scanReferences(source: Source, tokens: Token[], symbols: readonly string[], review: Set<number>,
  declarations: Map<number, string>, introducedIn: 26 | 27) {
  const patterns = symbols.map(symbol => ({ symbol, parts: symbol.split(/(\.)/u) }));
  const unguarded: Finding[] = [];
  const guarded: Finding[] = [];
  const scopes = [{ available: false, guardElse: false }];
  const conditionals: { available: boolean[]; canImport?: string | undefined }[] = [];
  const annotatedDeclPattern = /(?:^| )@ available \( macOS (\d+)(?:\.\d+)* , \* \) (?:(?:private|public|internal|static|final|open) )*(?:func|class|struct|enum|extension|protocol|actor|var|let|init|subscript) [^@{};=]+$/u;
  let start = 0;
  for (const [i, token] of tokens.entries()) {
    const scope = scopes.at(-1)!;
    if (token.value === "#" && ["if", "else", "elseif", "endif"].includes(tokens[i + 1]?.value ?? "")) {
      const directive = tokens[i + 1]!.value;
      if (directive === "if") {
        const canImport = tokens[i + 2]?.value === "canImport"
          && tokens[i + 3]?.value === "("
          && /^[A-Za-z_]\w*$/u.test(tokens[i + 4]?.value ?? "")
          && tokens[i + 5]?.value === ")"
          ? tokens[i + 4]!.value
          : undefined;
        conditionals.push({ available: scopes.map(frame => frame.available), canImport });
      } else {
        const saved = directive === "endif" ? conditionals.pop() : conditionals.at(-1);
        if (directive !== "endif" && saved) saved.canImport = undefined;
        if (saved?.available.length !== scopes.length) review.add(token.line);
        scopes.forEach((frame, j) => { frame.available = saved?.available[j] ?? false; });
      }
      start = i + 2;
    } else if (token.value === "{") {
      // Recognize only unambiguous forms. Compound/unsupported controls receive conservative findings.
      const prefix = tokens.slice(Math.max(start, i - 80), i).map(t => t.value).join(" ");
      const check = /(?:^| )if # available \( macOS (\d+)(?:\.\d+)* , \* \)$/u.exec(prefix);
      const guard = /(?:^| )guard # available \( macOS (\d+)(?:\.\d+)* , \* \) else$/u.exec(prefix);
      const annotated = annotatedDeclPattern.exec(prefix);
      scopes.push({ available: scope.available || Number(check?.[1] ?? annotated?.[1]) >= introducedIn,
        guardElse: Number(guard?.[1]) >= introducedIn });
      start = i + 1;
    } else if (token.value === "}") {
      if (scopes.length === 1) review.add(token.line);
      else if (scopes.pop()!.guardElse) scopes.at(-1)!.available = true;
      start = i + 1;
    } else if (token.value === ";") start = i + 1;
    else if (!declarations.has(i)) {
      const isCanImportProbe = tokens[i - 4]?.value === "#"
        && ["if", "elseif"].includes(tokens[i - 3]?.value ?? "")
        && tokens[i - 2]?.value === "canImport"
        && tokens[i - 1]?.value === "("
        && tokens[i + 1]?.value === ")";
      if (isCanImportProbe) continue;
      for (const { symbol, parts } of patterns) {
        if (parts.every((part, j) => tokens[i + j]?.value === part)) {
          const isGuardedImport = parts.length === 1
            && tokens[i - 1]?.value === "import"
            && conditionals.some(frame => frame.canImport === symbol);
          const headerPrefix = !scope.available && !isGuardedImport
            ? tokens.slice(Math.max(start, i - 80), i).map(t => t.value).join(" ")
            : "";
          const headerAnnotated = headerPrefix ? annotatedDeclPattern.exec(headerPrefix) : null;
          const isGuardedHeader = Number(headerAnnotated?.[1]) >= introducedIn;
          (scope.available || isGuardedImport || isGuardedHeader ? guarded : unguarded).push({ path: source.path, line: token.line, symbol });
        }
      }
    }
  }
  if (scopes.length !== 1 || conditionals.length) review.add(tokens.at(-1)?.line ?? 1);
  return { guarded, unguarded };
}

/** Source-only result for the supplied manifest and catalog of symbols at the selected floor. */
export function auditMacOSFloor(manifest: Source, sources: readonly Source[], symbols: readonly string[] = defaultSymbols,
  introducedIn: 26 | 27 = 27) {
  const catalog = new Set(symbols);
  if ([...catalog].some(symbol => !/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/u.test(symbol))) throw new Error("Invalid Swift API symbol.");
  const inputs = [manifest, ...sources].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  if (new Set(inputs.map(source => source.path)).size !== inputs.length) throw new Error("Duplicate Swift source path.");
  const unguarded: Finding[] = [];
  const guarded: Finding[] = [];
  const review: { path: string; line: number }[] = [];
  let platform: ReturnType<typeof manifestFloor>;
  const parsedSources = inputs.map(source => {
    const parsed = tokenizeSwiftFloor(source.text);
    const declarations = introducedIn === 27 ? declared27Symbols(parsed.tokens) : new Map<number, string>();
    for (const name of declarations.values()) catalog.add(name);
    return { source, parsed, declarations };
  });
  const sortedCatalog = [...catalog].sort();
  for (const { source, parsed, declarations } of parsedSources) {
    if (source === manifest) platform = manifestFloor(parsed.tokens);
    const findings = scanReferences(source, parsed.tokens, sortedCatalog, parsed.review, declarations, introducedIn);
    unguarded.push(...findings.unguarded);
    guarded.push(...findings.guarded);
    for (const line of [...parsed.review].sort((a, b) => a - b)) review.push({ path: source.path, line });
  }
  const floor = platform?.normalized;
  const [major = 0, ...minor] = (floor ?? "").split(".").map(Number);
  const targets = ([15, 26, 27] as const).map(target => {
    const belowFloor = major > target || (major === target && minor.some(part => part > 0));
    const status = belowFloor || (target < introducedIn && unguarded.length) ? "blocked" :
      !floor || review.length ? "review" : "clear-for-scanned-inputs";
    return { target, belowFloor, status } as const;
  });
  return { floor, floorClause: platform?.clause, targets, unguarded, guarded, review };
}
