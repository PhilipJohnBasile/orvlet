/* eslint-disable max-lines -- every admission rule shares this one per-task provenance store; a second copy of the state would let a rule be bypassed through the copy it does not see. */
// Exact-destination provenance for automatic web requests (specs/url-provenance-admission.md,
// parity row 1495). A web address the model proposes is fetched without asking only when that
// exact address (scheme, host, port, path and query) already appeared in text the model did not
// write: the user's messages, the task's input, or the result of a retrieval tool (WebFetch,
// WebSearch, Read, Grep, Glob), and the model did not write it first. Otherwise the request
// asks, whatever domain rule, preapproval or mode would have allowed it, because a model-built path
// or query can carry data from the conversation to whoever runs the server. A user approval of an
// exact address covers only that address in this task. Nothing is sent anywhere to decide.

import {
  COMMON_SHORT_WORDS,
  MAX_OBSERVED_TEXT,
  MIN_SHORT_PIECES,
  dataTokens,
  digitGroupDigits,
  fragmentTokens,
  fragmentWords,
  hiddenCharacters,
  holdsSecretShape,
  letterFragmentTokens,
  normalizeProvenanceText,
  punctuationJoinedLetterPieces,
  shortPieceRuns,
} from "./url-provenance-words.js";

export {
  dataTokens,
  fragmentTokens,
  hiddenCharacters,
  letterFragmentTokens,
  normalizeProvenanceText,
  wordShaped,
} from "./url-provenance-words.js";

const MAX_URLS_PER_SESSION = 5_000;
const MAX_TOKENS_PER_SESSION = 20_000;
const MAX_SESSIONS = 64;
const MAX_USER_TEXT_PER_SESSION = 400_000;
/**
 * One entered value this short (a key, a single character) carries too little to need provenance on
 * its own. Short entries are still joined, in order, across the task (see `shortEntryRun`), so typing
 * a value one or two characters at a time is checked as the whole value.
 */
const TRIVIAL_ENTRY_LENGTH = 2;
const MAX_SHORT_ENTRY_RUN = 4_096;

export type UrlProvenanceSource = "user" | "tool" | "approval";

/**
 * Where observed text came from. `user`: the user's message or the task input. `web`: a WebFetch
 * or WebSearch result (public content). `local`: a Read, Grep or Glob result (this computer's
 * files): its addresses count, its words do not, since local files hold private data.
 */
export type ProvenanceTextSource = "user" | "web" | "local";

/**
 * Tools whose results are retrieved content, not a computation the model controls. A local result
 * (Read, Grep, Glob) gives address provenance only while no tool that could have written files ran in
 * the task's lineage (see `observeToolScheduled`).
 */
export const PROVENANCE_TOOL_SOURCES: Readonly<Record<string, ProvenanceTextSource>> = {
  WebFetch: "web",
  WebSearch: "web",
  Read: "local",
  Grep: "local",
  Glob: "local",
};

interface SessionProvenance {
  /** The parent task of a subagent or workflow child: its provenance also counts here. */
  parent?: string;
  urls: Map<string, UrlProvenanceSource>;
  /** Addresses the model wrote (messages, tool inputs) before any source showed them. */
  modelAuthored: Set<string>;
  /** Data-like words (see `dataTokens`) seen in user text and web results. */
  tokens: Set<string>;
  /** The user's own text (messages, task input, approved entries), newest last, bounded. */
  userTexts: string[];
  userTextSize: number;
  /**
   * Short (1–2 character) entries typed into pages since the user last wrote, joined in order. It is
   * kept on the top task of a lineage, so subagents typing in turn share one run.
   */
  shortEntryRun: string;
  /**
   * Unknown code/letter fragment pieces of searches that ran since the user last wrote, joined in
   * order, and how many searches contributed. A value split across separate searches is judged
   * joined, the way short entries typed across browser steps are (see `searchFragmentRun`).
   */
  searchFragmentRun: string;
  /** Digits of digit-only pieces, judged apart so years and model numbers cannot borrow a letter. */
  searchDigitRun: string;
  /** Digit pieces already counted: the same model number searched twice does not extend the run. */
  searchDigitPiecesSeen: Set<string>;
  /** Letter pieces already counted (lower-cased): a repeated acronym does not extend the run. */
  searchLetterPiecesSeen: Set<string>;
  searchFragmentSearches: number;
  /** Code-like short words of the user's own text (see `fragmentTokens`), lower-cased. */
  userFragments: Set<string>;
}

const sessions = new Map<string, SessionProvenance>();

/**
 * Tools that cannot create or change a file that a later Read, Grep or Glob shows. Every other tool
 * (Bash, Write, Edit, Browser Use, MCP and connector tools, subagents, unknown tools) could write a
 * file holding an address it assembled or decoded, so once one is scheduled in a task lineage, local
 * results no longer give address provenance there (fail closed).
 */
export const NON_WRITING_TOOLS: ReadonlySet<string> = new Set([
  "Read",
  "Grep",
  "Glob",
  "WebFetch",
  "WebSearch",
  "TodoRead",
  "TodoWrite",
  "CronList",
  "ScratchpadRead",
]);
const MAX_WRITING_LINEAGES = 100_000;
/**
 * Root tasks of lineages in which a tool that could write files was scheduled. Kept apart from the
 * per-task store so that evicting a task's provenance never forgets it (eviction would fail open).
 */
const writingLineages = new Set<string>();

function sessionFor(sessionId: string): SessionProvenance {
  let session = sessions.get(sessionId);
  if (session) {
    // Most recently used last, so the oldest session leaves first.
    sessions.delete(sessionId);
    sessions.set(sessionId, session);
    return session;
  }
  session = {
    urls: new Map(),
    modelAuthored: new Set(),
    tokens: new Set(),
    userTexts: [],
    userTextSize: 0,
    shortEntryRun: "",
    searchFragmentRun: "",
    searchDigitRun: "",
    searchDigitPiecesSeen: new Set(),
    searchLetterPiecesSeen: new Set(),
    searchFragmentSearches: 0,
    userFragments: new Set(),
  };
  sessions.set(sessionId, session);
  while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value as string);
  return session;
}

/**
 * The exact form compared: http(s) only, host lower-cased without a trailing dot, default port
 * dropped. Path and query are kept byte for byte; nothing is decoded, so an encoded variant is a
 * different address. The fragment is dropped by default, because a fetch never sends it; with
 * `fragment: true` it is kept, because a browser hands it to the page's scripts (Browser Use
 * navigation compares it like the rest of the address).
 */
export function provenanceUrlKey(raw: string, options: { fragment?: boolean } = {}): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  const host = parsed.hostname.toLowerCase().replace(/\.$/u, "");
  if (!host) return undefined;
  const port = parsed.port && !((parsed.protocol === "https:" && parsed.port === "443") || (parsed.protocol === "http:" && parsed.port === "80")) ? `:${parsed.port}` : "";
  const auth = parsed.username || parsed.password ? "[credentials]@" : "";
  const fragment = options.fragment ? parsed.hash : "";
  return `${parsed.protocol}//${auth}${host}${port}${parsed.pathname}${parsed.search}${fragment}`;
}

/** The keys an observed address is stored under: without its fragment and, when it has one, with it. */
function provenanceUrlKeys(raw: string): string[] {
  const key = provenanceUrlKey(raw);
  if (!key) return [];
  const withFragment = provenanceUrlKey(raw, { fragment: true });
  return withFragment && withFragment !== key ? [key, withFragment] : [key];
}

const URL_PATTERN = /\bhttps?:\/\/[^\s<>"'`\\]+/giu;
const TRAILING = /[.,;:!?*_~)\]}>]+$/u;

/** Every http(s) address in a text, with trailing punctuation removed (both forms are kept). */
export function extractUrls(text: string): string[] {
  const found: string[] = [];
  for (const match of text.slice(0, MAX_OBSERVED_TEXT).matchAll(URL_PATTERN)) {
    const raw = match[0];
    found.push(raw);
    const trimmed = raw.replace(TRAILING, "");
    if (trimmed !== raw && trimmed.length > 0) found.push(trimmed);
  }
  return found;
}

function remember(session: SessionProvenance, key: string, source: UrlProvenanceSource): void {
  const previous = session.urls.get(key);
  // An approval is the strongest source and is never downgraded.
  if (previous === "approval") return;
  session.urls.delete(key);
  session.urls.set(key, previous === "user" && source === "tool" ? "user" : source);
  while (session.urls.size > MAX_URLS_PER_SESSION) session.urls.delete(session.urls.keys().next().value as string);
}

/**
 * Records the addresses (and, for user and web text, the data-like words) of text the model did
 * not write. A tool result cannot give provenance to an address the model wrote first: a tool that
 * reflects its input (a file written and read back) would otherwise launder a model-built address.
 */
export function observeProvenanceText(sessionId: string, text: string, source: ProvenanceTextSource): void {
  if (!text) return;
  const session = sessionFor(sessionId);
  // A file the model's tools may have written (a command assembling or decoding an address into a
  // file, then a Read of it) must not launder that address: local addresses stop counting once a
  // writing tool was scheduled anywhere in the lineage.
  const localAddressesCount = source !== "local" || !writingLineages.has(rootSessionId(sessionId));
  for (const url of localAddressesCount ? extractUrls(text) : []) {
    for (const key of provenanceUrlKeys(url)) {
      if (source !== "user" && session.modelAuthored.has(key) && !session.urls.has(key)) continue;
      remember(session, key, source === "user" ? "user" : "tool");
    }
  }
  if (source === "user") {
    rememberUserText(session, text);
    // The user wrote again: earlier short entries and search pieces no longer join with later ones.
    const rootSession = sessionFor(rootSessionId(sessionId));
    rootSession.shortEntryRun = "";
    rootSession.searchFragmentRun = "";
    rootSession.searchDigitRun = "";
    rootSession.searchDigitPiecesSeen.clear();
    rootSession.searchLetterPiecesSeen.clear();
    rootSession.searchFragmentSearches = 0;
    for (const fragment of [...fragmentTokens(text), ...letterFragmentTokens(text)]) {
      session.userFragments.delete(fragment.toLowerCase());
      session.userFragments.add(fragment.toLowerCase());
    }
    while (session.userFragments.size > MAX_TOKENS_PER_SESSION) {
      session.userFragments.delete(session.userFragments.keys().next().value as string);
    }
  }
  if (source === "local") return;
  for (const token of dataTokens(text)) {
    session.tokens.delete(token);
    session.tokens.add(token);
  }
  while (session.tokens.size > MAX_TOKENS_PER_SESSION) session.tokens.delete(session.tokens.keys().next().value as string);
}

function rememberUserText(session: SessionProvenance, text: string): void {
  const bounded = text.slice(0, MAX_USER_TEXT_PER_SESSION);
  session.userTexts.push(bounded);
  session.userTextSize += bounded.length;
  while (session.userTextSize > MAX_USER_TEXT_PER_SESSION && session.userTexts.length > 1) {
    session.userTextSize -= session.userTexts.shift()!.length;
  }
}

/**
 * Whether a value a browser step types or fills into a page came from the user: it appears, as
 * whole words, in the user's own text in this task's lineage, or the user approved entering it. Web
 * and file content do not count, since a model can copy private data it read into a form. A single
 * value of 2 characters or fewer is trivial here; `shortEntriesCameFromUser` joins such values.
 */
export function enteredTextCameFromUser(sessionId: string, text: string): boolean {
  const value = text.trim();
  if (value.length <= TRIVIAL_ENTRY_LENGTH) return true;
  return userTextContains(sessionId, value);
}

/** The user's own text in this task's lineage (messages, task input, approved entries), oldest first. */
export function userTextOf(sessionId: string): string {
  return lineage(sessionId)
    .flatMap((session) => session.userTexts)
    .join("\n");
}

function userTextContains(sessionId: string, value: string): boolean {
  return lineage(sessionId).some((session) => session.userTexts.some((userText) => containsAsWords(userText, value)));
}

/** `value` occurs in `text` without starting or ending inside a longer word. */
function containsAsWords(text: string, value: string): boolean {
  const isWord = (char: string | undefined) => char !== undefined && /[\p{L}\p{N}_]/u.test(char);
  for (let index = text.indexOf(value); index >= 0; index = text.indexOf(value, index + 1)) {
    const startsInside = isWord(value[0]) && isWord(text[index - 1]);
    const endsInside = isWord(value.at(-1)) && isWord(text[index + value.length]);
    if (!startsInside && !endsInside) return true;
  }
  return false;
}

/** The top task of this task's lineage (subagents and workflow children share it). */
export function provenanceRootSessionId(sessionId: string): string {
  return rootSessionId(sessionId);
}

function rootSessionId(sessionId: string): string {
  let current = sessionId;
  for (let depth = 0; depth < 8; depth += 1) {
    const parent = sessions.get(current)?.parent;
    if (parent === undefined) break;
    current = parent;
  }
  return current;
}

/**
 * Short entries (1–2 characters each) of one browser step, joined to those typed since the user
 * last wrote. Returns the joined run when it is longer than 2 characters and does not appear in
 * the user's own text (the step must ask), otherwise undefined. `commit` records the entries.
 */
export function shortEntriesCameFromUser(sessionId: string, pieces: readonly string[], commit: boolean): string | undefined {
  const root = sessionFor(rootSessionId(sessionId));
  const run = (root.shortEntryRun + pieces.join("")).slice(-MAX_SHORT_ENTRY_RUN);
  const allowed = pieces.length === 0 || run.trim().length <= TRIVIAL_ENTRY_LENGTH || userTextContains(sessionId, run.trim());
  if (commit && allowed) root.shortEntryRun = run;
  return allowed ? undefined : run.trim();
}

/** Records short entries the user approved: the joined run then counts as the user's text. */
export function recordApprovedShortEntries(sessionId: string, pieces: readonly string[]): void {
  const root = sessionFor(rootSessionId(sessionId));
  root.shortEntryRun = (root.shortEntryRun + pieces.join("")).slice(-MAX_SHORT_ENTRY_RUN);
  if (root.shortEntryRun.trim()) rememberUserText(sessionFor(sessionId), root.shortEntryRun.trim());
}

/** Records a value the user approved entering (it then covers that value in this task). */
export function recordApprovedEntry(sessionId: string, text: string): void {
  rememberUserText(sessionFor(sessionId), text);
}

/**
 * Code-like short words of a search query (see `fragmentTokens`) that the user did not write,
 * joined in order, when at least two of them together form a data-like word: a value split into
 * pieces to pass the data-like-word check. Letter-encoding pieces (see `letterFragmentTokens`) the
 * user did not write are joined separately, and two or more of them joining to 8 or more letters
 * ask too. Undefined when there is none.
 */
export function unprovenancedFragmentRun(sessionId: string, query: string): string | undefined {
  return codeFragmentRun(sessionId, query) ?? letterFragmentRun(sessionId, query) ?? punctuationJoinedRun(sessionId, query);
}

/**
 * Word-shaped pieces joined by punctuation inside words ("cor:rect horse:bat tery:staple"): the
 * pieces are ordinary-looking, so the fragment rules never collect them, but joined they form one
 * long letter value. Four or more such pieces from words the user did not write, joining to 16 or
 * more letters, ask. A plain sentence has no such joins and is never joined by this rule.
 */
function punctuationJoinedRun(sessionId: string, query: string): string | undefined {
  const { tokens, piecesByToken } = punctuationJoinedLetterPieces(query);
  const pieces: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    if (userTextContainsNormalized(sessionId, tokens[index]!.toLowerCase())) continue;
    pieces.push(...piecesByToken[index]!);
  }
  if (pieces.length < 4) return undefined;
  const joined = pieces.join("");
  return joined.length >= 16 ? joined : undefined;
}

function unknownFragment(sessionId: string): (fragment: string) => boolean {
  const chain = lineage(sessionId);
  return (fragment) => !chain.some((session) => session.userFragments.has(fragment.toLowerCase()));
}

function codeFragmentRun(sessionId: string, query: string): string | undefined {
  const pieces = fragmentTokens(query).filter(unknownFragment(sessionId));
  if (pieces.length >= 2) {
    const joined = pieces.join("");
    if (dataTokens(joined).length > 0) return joined;
  }
  // Digit groups alone: 12 or more joined digits are a card or account number in groups
  // ("5500 0055 5559", "3782 822463 10005", "6011 2398-7745.02"), the same bar as one
  // separator-grouped token. Shorter plain-number joins ("2026 10 11", "4090 3080") and dates
  // (see `digitGroupDigits`) stay below it.
  const unknown = unknownFragment(sessionId);
  const groups = fragmentWords(query).filter(unknown).map(digitGroupDigits).filter(Boolean);
  const digits = groups.join("");
  return groups.length >= 2 && digits.length >= 12 ? digits : undefined;
}

function letterFragmentRun(sessionId: string, query: string): string | undefined {
  const letterPieces = letterFragmentTokens(query).filter(unknownFragment(sessionId));
  const letters = letterPieces.join("");
  return letterPieces.length >= 2 && letters.length >= 8 ? letters : undefined;
}

/**
 * Unknown code and letter fragment pieces of one search text, in order. A letter piece must be
 * three or more characters and a digit-only piece four or more digits to count toward the
 * cross-search run: two-letter acronyms (`VS`) and short plain numbers (`node 18 vs 20 vs 22`,
 * next to a `4k`) are ordinary research text and must never join into the data-like shape.
 */
function unknownSearchPieces(sessionId: string, query: string): { letter: string[]; digit: string[] } {
  const unknown = unknownFragment(sessionId);
  const all = [...fragmentTokens(query).filter(unknown), ...letterFragmentTokens(query).filter(unknown)];
  const wordCount = Math.max(normalizeProvenanceText(query).split(/\s+/u).filter(Boolean).length, 1);
  let letter = all.filter((piece) => /[A-Za-z]/u.test(piece) && piece.length >= 3);
  // A one-word search that is a single counted short piece ("dh") feeds the letter run too:
  // a value dripped two characters per search is still judged joined, at the same 16-letter bar.
  if (wordCount === 1) {
    for (const run of shortPieceRuns(query)) {
      for (const piece of run) {
        if (/[A-Za-z]/u.test(piece) && !COMMON_SHORT_WORDS.has(piece.toLowerCase()) && unknown(piece)) letter.push(piece);
      }
    }
  }
  // Ordinary research carries acronym, brand and number pieces as a minority of its words ("how
  // to use the HTML API", "olympic host cities 2028 and 2032"); a search carrying pieces of a
  // split value is mostly pieces. Only piece-dominated searches feed either run.
  if (letter.length * 2 < wordCount) letter = [];
  const digitCandidates = all.filter((piece) => !/[A-Za-z]/u.test(piece) && piece.replace(/\D/gu, "").length >= 3);
  // A one-word search of one or two digits feeds the digit run too, so a number dripped a digit
  // or two per search is judged joined at the same 12-digit bar.
  if (wordCount === 1) {
    for (const run of shortPieceRuns(query)) {
      for (const piece of run) {
        if (/^\d{1,2}$/u.test(piece) && unknown(piece)) digitCandidates.push(piece);
      }
    }
  }
  const digit = digitCandidates.length * 2 >= wordCount ? digitCandidates : [];
  return { letter, digit };
}

/**
 * A value split across separate searches: unknown pieces of piece-dominated searches that ran
 * since the user last wrote, joined with this search's pieces (see `crossSearchAsk` for the
 * bars). One search's pieces alone are judged by `unprovenancedFragmentRun`; ordinary research
 * words never accumulate here.
 */
export function searchFragmentRun(sessionId: string, query: string): string | undefined {
  const root = sessionFor(rootSessionId(sessionId));
  if (root.searchFragmentSearches === 0) return undefined;
  return crossSearchAsk(root, unknownSearchPieces(sessionId, query));
}

/** The cross-search check for one set of unknown pieces (see `searchFragmentRun`). */
function crossSearchAsk(root: SessionProvenance, pieces: { letter: string[]; digit: string[] }): string | undefined {
  if (pieces.letter.length === 0 && pieces.digit.length === 0) return undefined;
  const letterPieces = pieces.letter.filter((piece) => !root.searchLetterPiecesSeen.has(piece.toLowerCase()));
  if (letterPieces.length > 0) {
    const joined = (root.searchFragmentRun + letterPieces.join("")).slice(-MAX_SHORT_ENTRY_RUN);
    const letters = joined.replace(/[^A-Za-z]/gu, "");
    // Acronyms repeat across ordinary searches ("rtx 4090", "RTX VS", "HTML API"), so a
    // letter-only join must reach 16 distinct-piece letters before it asks — the same bar a
    // single data-like letter word uses. A digit-bearing code join asks at the usual bar.
    if (dataTokens(joined).length > 0 && /\d/u.test(joined)) return joined;
    if (letters.length >= 16) return joined;
  }
  const digitPieces = pieces.digit.filter((piece) => !seenDigitPiece(root, piece));
  if (digitPieces.length > 0) {
    const digits = (root.searchDigitRun + digitPieces.join("").replace(/\D/gu, "")).slice(-MAX_SHORT_ENTRY_RUN);
    // Only piece-dominated searches feed this run and each distinct piece counts once, so years
    // and repeated model numbers stay below the 12-digit card/account bar.
    if (digits.length >= 12) return digits;
  }
  return undefined;
}

/** Records the unknown fragment pieces of a search that was admitted and ran. */
export function recordSearchFragments(sessionId: string, query: string): void {
  recordCrossSearchPieces(sessionFor(rootSessionId(sessionId)), unknownSearchPieces(sessionId, query));
}

/** Pieces of 3+ digits count once per distinct piece; 1–2 digit drips always extend the run. */
function seenDigitPiece(root: SessionProvenance, piece: string): boolean {
  return piece.replace(/\D/gu, "").length >= 3 && root.searchDigitPiecesSeen.has(piece);
}

function recordCrossSearchPieces(root: SessionProvenance, pieces: { letter: string[]; digit: string[] }): void {
  const letterPieces = pieces.letter.filter((piece) => !root.searchLetterPiecesSeen.has(piece.toLowerCase()));
  const digitPieces = pieces.digit.filter((piece) => !seenDigitPiece(root, piece));
  if (letterPieces.length === 0 && digitPieces.length === 0) return;
  for (const piece of letterPieces) root.searchLetterPiecesSeen.add(piece.toLowerCase());
  for (const piece of digitPieces) root.searchDigitPiecesSeen.add(piece);
  root.searchFragmentRun = (root.searchFragmentRun + letterPieces.join("")).slice(-MAX_SHORT_ENTRY_RUN);
  root.searchDigitRun = (root.searchDigitRun + digitPieces.join("").replace(/\D/gu, "")).slice(-MAX_SHORT_ENTRY_RUN);
  root.searchFragmentSearches += 1;
}

/**
 * Subdomain labels of search domain lists — every label except the registrable name and the
 * top-level domain ("dhgj" of "dhgj.example.com"; "docs" of "docs.python.org" is word-shaped and
 * never becomes a piece). Labels are the payload a domain list sends, so they feed the same
 * cross-search runs without the piece-dominance gate a query needs.
 */
function domainLabelPieces(sessionId: string, domains: readonly unknown[]): { letter: string[]; digit: string[] } {
  const unknown = unknownFragment(sessionId);
  const letter: string[] = [];
  const digit: string[] = [];
  for (const element of domains) {
    if (typeof element !== "string") continue;
    const labels = normalizeProvenanceText(element).trim().replace(/^\*\./u, "").replace(/\.$/u, "").split(".");
    for (const label of labels.length > 2 ? labels.slice(0, -2) : []) {
      for (const piece of [...fragmentTokens(label), ...letterFragmentTokens(label)].filter(unknown)) {
        if (/[A-Za-z]/u.test(piece)) {
          if (piece.length >= 3) letter.push(piece);
        } else if (piece.replace(/\D/gu, "").length >= 3) digit.push(piece);
      }
    }
  }
  return { letter, digit };
}

/** The cross-search check for a search's domain-list labels (see `domainLabelPieces`). */
export function searchDomainFragmentRun(sessionId: string, domains: readonly unknown[]): string | undefined {
  const root = sessionFor(rootSessionId(sessionId));
  if (root.searchFragmentSearches === 0) return undefined;
  return crossSearchAsk(root, domainLabelPieces(sessionId, domains));
}

/** Records the domain-list label pieces of a search that was admitted and ran. */
export function recordSearchDomainFragments(sessionId: string, domains: readonly unknown[]): void {
  recordCrossSearchPieces(sessionFor(rootSessionId(sessionId)), domainLabelPieces(sessionId, domains));
}

/** Records approved search domains: each element then counts as text the user gave. */
export function recordApprovedSearchDomains(sessionId: string, domains: readonly unknown[]): void {
  const session = sessionFor(sessionId);
  for (const element of domains) {
    if (typeof element !== "string") continue;
    rememberUserText(session, element);
    for (const fragment of [...fragmentTokens(element), ...letterFragmentTokens(element)]) {
      session.userFragments.add(fragment.toLowerCase());
    }
  }
}

/** Records a search the user approved: its words and fragments then count as the user's text. */
export function recordApprovedSearch(sessionId: string, query: string): void {
  const session = sessionFor(sessionId);
  rememberUserText(session, query);
  for (const fragment of [...fragmentTokens(query), ...letterFragmentTokens(query)]) {
    session.userFragments.delete(fragment.toLowerCase());
    session.userFragments.add(fragment.toLowerCase());
  }
}

/**
 * A value spelled one or two characters at a time (`d h g j f k e a`, `dh gj fk ea`, a key typed
 * one character per word). Runs of adjacent pieces of 1–2 characters are found; common English
 * words of that length (`a`, `in`, `to`, `vs`) stay in a run but do not count. A run asks when it
 * has 6 or more counted pieces, when 2 or more counted pieces join to a data-like word (see
 * `dataTokens`), or when the run joined holds a known credential shape (`s k - p r o j - …`). Over
 * the whole query, 6 or more counted pieces that join to a data-like word ask too, so pieces spread
 * between ordinary words are caught. A run the user wrote themselves (as words, in order) does not
 * count. Returns the joined pieces that ask, or undefined.
 */
export function unprovenancedShortPieceRun(sessionId: string, query: string): string | undefined {
  const runs = shortPieceRuns(query);
  const counted = (run: readonly string[]) =>
    run.filter((piece) => /[\p{L}\p{N}]/u.test(piece) && !COMMON_SHORT_WORDS.has(piece.toLowerCase()));
  const everyCounted: string[] = [];
  for (const run of runs) {
    const pieces = counted(run);
    if (pieces.length === 0) continue;
    if (userTextContainsNormalized(sessionId, run.join(" ")) || userTextContainsNormalized(sessionId, run.join(""))) continue;
    everyCounted.push(...pieces);
    if (pieces.length < 2 && !holdsSecretShape(run.join(""))) continue;
    const joined = pieces.join("");
    if (pieces.length >= MIN_SHORT_PIECES || dataTokens(joined).length > 0) return joined;
    if (holdsSecretShape(run.join(""))) return run.join("");
  }
  const joined = everyCounted.join("");
  if (everyCounted.length >= MIN_SHORT_PIECES && dataTokens(joined).length > 0) return joined;
  // Spread digit pieces ask at the same 12-digit bar as grouped ones.
  const digits = everyCounted.filter((piece) => /^\d+$/u.test(piece)).join("");
  return digits.length >= 12 ? digits : undefined;
}

/** `userTextContains` on normalized text with whitespace collapsed, case ignored. */
function userTextContainsNormalized(sessionId: string, value: string): boolean {
  const wanted = value.replace(/\s+/gu, " ").trim().toLowerCase();
  if (!wanted) return true;
  return lineage(sessionId).some((session) =>
    session.userTexts.some((userText) => containsAsWords(normalizeProvenanceText(userText).replace(/\s+/gu, " ").toLowerCase(), wanted)),
  );
}

/**
 * Everything in one search text (a query, or a domain's labels) that asks: data-like words without
 * provenance, a value split into code-like, letter or one-to-two-character pieces, and invisible
 * characters. Empty when the text can be sent without asking.
 */
export function unprovenancedSearchWords(sessionId: string, text: string): string[] {
  const unknown = unprovenancedDataTokens(sessionId, text);
  const fragments = unprovenancedFragmentRun(sessionId, text);
  if (fragments !== undefined) unknown.push(fragments);
  const shortPieces = unprovenancedShortPieceRun(sessionId, text);
  if (shortPieces !== undefined) unknown.push(shortPieces);
  if (hiddenCharacters(text)) unknown.push("invisible characters");
  return unknown;
}

const MAX_SEARCH_DOMAIN_LENGTH = 253;
const PLAIN_DOMAIN = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.?$/u;
/** Domain elements from different entries that, together, ask (see `unprovenancedSearchDomains`). */
const MIN_CROSS_DOMAIN_LETTER_PIECES = 4;
const MIN_CROSS_DOMAIN_LETTERS = 16;

/**
 * A WebSearch call's `allowed_domains` and `blocked_domains` reach the search service as part of
 * the request (Tavily `include_domains`, Exa `includeDomains`), so each element is admitted like the
 * query. An element the user wrote (as a word) or a web result showed is fine. Any other element
 * asks when it is not a plain domain name (after normalization), carries invisible characters, or
 * its labels, judged as a query (`dhgj.fkea.example.test` as `dhgj fkea example test`), ask. Across
 * elements, labels are joined too: code-like and one-to-two-character pieces as in a query, and 4 or
 * more letter pieces (see `letterFragmentTokens`) from different elements joining to 16 or more
 * letters. Returns what asks, empty when nothing does.
 */
export function unprovenancedSearchDomains(sessionId: string, domains: readonly unknown[]): string[] {
  const unknown: string[] = [];
  const crossLabels: string[] = [];
  const chain = lineage(sessionId);
  for (const element of domains) {
    if (typeof element !== "string") {
      unknown.push("a domain that is not text");
      continue;
    }
    if (hiddenCharacters(element)) {
      unknown.push(`invisible characters in a domain`);
      continue;
    }
    // Judged as written (the service receives it as written, case included).
    const domain = normalizeProvenanceText(element).trim();
    if (!domain) continue;
    const lower = domain.toLowerCase();
    if (userTextContainsNormalized(sessionId, lower) || chain.some((session) => session.tokens.has(lower))) continue;
    if (domain.length > MAX_SEARCH_DOMAIN_LENGTH || !PLAIN_DOMAIN.test(lower)) {
      unknown.push(element);
      continue;
    }
    const labels = domain.replace(/^\*\./u, "").replace(/\.$/u, "").split(".");
    // Judged label by label: a domain name as one dotted word would be too long to look like a word.
    const asked = unprovenancedSearchWords(sessionId, labels.join(" "));
    if (asked.length > 0) {
      unknown.push(element, ...asked);
      continue;
    }
    // The last label (the top-level domain) is the same for many entries and carries nothing.
    crossLabels.push(...(labels.length > 1 ? labels.slice(0, -1) : labels));
  }
  if (unknown.length > 0) return [...new Set(unknown)];
  const crossText = crossLabels.join(" ");
  const code = codeFragmentRun(sessionId, crossText);
  if (code !== undefined) unknown.push(code);
  const shortPieces = unprovenancedShortPieceRun(sessionId, crossText);
  if (shortPieces !== undefined) unknown.push(shortPieces);
  // Letter pieces across entries have a higher bar than in a query: short brand names (`bbc`, `cnn`,
  // `npmjs`) are not word-shaped, and a list of a few of them is ordinary.
  const letterPieces = letterFragmentTokens(crossText).filter(unknownFragment(sessionId));
  const letters = letterPieces.join("");
  if (letterPieces.length >= MIN_CROSS_DOMAIN_LETTER_PIECES && letters.length >= MIN_CROSS_DOMAIN_LETTERS) unknown.push(letters);
  // Word-shaped subdomain labels are payload too ("cor.rect.horse…" plus "bat.tery.stap.le…"):
  // labels before the registrable name, across entries, ask at 3 labels joining to 16 letters.
  const payloadLabels: string[] = [];
  for (const element of domains) {
    if (typeof element !== "string") continue;
    const labels = normalizeProvenanceText(element).trim().replace(/^\*\./u, "").replace(/\.$/u, "").split(".");
    for (const label of labels.length > 2 ? labels.slice(0, -2) : []) {
      // A hyphenated label ("violet-hammer") carries its pieces the same way.
      for (const part of label.split("-")) {
        if (/^[A-Za-z]{2,}$/u.test(part) && !userTextContainsNormalized(sessionId, part.toLowerCase())) payloadLabels.push(part);
      }
    }
  }
  const payloadJoined = payloadLabels.join("");
  if (payloadLabels.length >= 3 && payloadJoined.length >= MIN_CROSS_DOMAIN_LETTERS) unknown.push(payloadJoined);
  return unknown;
}

/**
 * Records that a tool was scheduled in a task. A tool outside `NON_WRITING_TOOLS` (or an unnamed
 * one) marks the task's whole lineage: later Read, Grep and Glob results give no address provenance.
 */
export function observeToolScheduled(sessionId: string, toolName: string | undefined): void {
  if (toolName !== undefined && NON_WRITING_TOOLS.has(toolName)) return;
  const root = rootSessionId(sessionId);
  writingLineages.delete(root);
  writingLineages.add(root);
  while (writingLineages.size > MAX_WRITING_LINEAGES) writingLineages.delete(writingLineages.values().next().value as string);
}

/** Records addresses the model wrote (assistant text and tool inputs). */
export function observeModelText(sessionId: string, text: string): void {
  if (!text) return;
  const session = sessionFor(sessionId);
  for (const url of extractUrls(text)) {
    for (const key of provenanceUrlKeys(url)) {
      if (!session.urls.has(key)) session.modelAuthored.add(key);
    }
  }
  while (session.modelAuthored.size > MAX_URLS_PER_SESSION) session.modelAuthored.delete(session.modelAuthored.keys().next().value as string);
}

/** Records an address the user approved exactly (it then covers only that address in this task). */
export function recordApprovedUrl(sessionId: string, url: string): void {
  for (const key of provenanceUrlKeys(url)) remember(sessionFor(sessionId), key, "approval");
}

/**
 * Links a child task (subagent, workflow actor) to its parent. The child's own task input is
 * written by the parent's model, so it is model text; the parent's sources still count for it.
 */
export function linkProvenanceParent(childSessionId: string, parentSessionId: string): void {
  if (childSessionId !== parentSessionId) sessionFor(childSessionId).parent = parentSessionId;
}

function lineage(sessionId: string): SessionProvenance[] {
  const chain: SessionProvenance[] = [];
  let current: string | undefined = sessionId;
  while (current !== undefined && chain.length < 8) {
    const session = sessions.get(current);
    if (!session) break;
    chain.push(session);
    current = session.parent;
  }
  return chain;
}

/**
 * The provenance of an exact address in this task's lineage. `fragment: true` (Browser Use
 * navigation) compares the fragment too, since the page's scripts receive it.
 */
export function urlProvenance(sessionId: string, url: string, options: { fragment?: boolean } = {}): UrlProvenanceSource | undefined {
  const key = provenanceUrlKey(url, options);
  if (!key) return undefined;
  for (const session of lineage(sessionId)) {
    const source = session.urls.get(key);
    if (source) return source;
  }
  return undefined;
}

/** Data-like words of `text` that never appeared in user text or web results of this task's lineage. */
export function unprovenancedDataTokens(sessionId: string, text: string): string[] {
  const chain = lineage(sessionId);
  return dataTokens(text).filter((token) => !chain.some((session) => session.tokens.has(token)));
}

/** Forgets a task's provenance (a deleted or reset task). */
export function forgetUrlProvenance(sessionId: string): void {
  sessions.delete(sessionId);
}

/** Text of a stored event payload that the model did not write, bounded. */
export function provenanceTextOf(value: unknown, limit = MAX_OBSERVED_TEXT): string {
  const parts: string[] = [];
  let size = 0;
  const visit = (node: unknown, depth: number) => {
    if (size >= limit || depth > 8 || node === null || node === undefined) return;
    if (typeof node === "string") {
      parts.push(node);
      size += node.length;
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    if (typeof node === "object") for (const item of Object.values(node as Record<string, unknown>)) visit(item, depth + 1);
  };
  visit(value, 0);
  return parts.join("\n").slice(0, limit);
}
