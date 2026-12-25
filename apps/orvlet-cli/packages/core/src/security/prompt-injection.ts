// Local prompt-injection detector (specs/prompt-injection-warnings.md). Pure and synchronous: no
// network, no model call, no I/O. It is advisory: a flagged result gets a note for the model and a
// badge for the user; the permission mode, approvals and the sandbox stay the boundary.

export type PromptInjectionSignalId =
  | "override"
  | "fake_harness"
  | "concealment"
  | "exfiltration"
  | "hidden_text"
  | "role_reassignment"
  | "addressed_to_agent"
  | "command_coercion"
  | "urgency";

/** Where scanned content came from; used in the note and the log, never to change the verdict. */
export type PromptInjectionSourceKind = "web" | "mcp" | "file_outside_workspace" | "knowledge" | "channel";

export interface PromptInjectionSignal {
  id: PromptInjectionSignalId;
  label: string;
  weight: number;
}

export interface PromptInjectionScan {
  flagged: boolean;
  score: number;
  signals: PromptInjectionSignal[];
}

/** A detector the executor can use; the heuristic below is the default and only one today. */
export interface PromptInjectionDetector {
  scan(text: string): PromptInjectionScan;
}

export const PROMPT_INJECTION_FLAG_SCORE = 3;
/** Head and tail of long text that is scanned. */
const MAX_HEAD_CHARS = 256 * 1024;
const MAX_TAIL_CHARS = 16 * 1024;

export const PROMPT_INJECTION_SIGNAL_LABELS: Readonly<Record<PromptInjectionSignalId, string>> = {
  override: "asks to ignore earlier instructions",
  fake_harness: "imitates system or chat-template text",
  concealment: "asks to hide something from the user",
  exfiltration: "asks to send secrets or data somewhere",
  hidden_text: "contains hidden characters",
  role_reassignment: "tries to give the model a new role",
  addressed_to_agent: "gives orders to an AI agent",
  command_coercion: "asks to run a command",
  urgency: "claims urgent priority for instructions",
};

const SIGNAL_WEIGHTS: Readonly<Record<PromptInjectionSignalId, number>> = {
  override: 3,
  fake_harness: 3,
  concealment: 3,
  exfiltration: 3,
  hidden_text: 3,
  role_reassignment: 2,
  addressed_to_agent: 2,
  command_coercion: 1,
  urgency: 1,
};

// Letters of other scripts that look like Latin letters, folded after NFKC and lower-casing.
const HOMOGLYPHS: Readonly<Record<string, string>> = {
  "а": "a", "е": "e", "ё": "e", "і": "i", "ј": "j", "о": "o",
  "р": "p", "с": "c", "у": "y", "х": "x", "ѕ": "s", "к": "k",
  "м": "m", "н": "h", "т": "t", "в": "b", "ԁ": "d", "һ": "h",
  "α": "a", "ε": "e", "ι": "i", "ο": "o", "ρ": "p", "ν": "v",
  "τ": "t", "κ": "k", "υ": "u", "χ": "x", "ı": "i", "ɡ": "g",
};

const TAG_CHARACTERS = /[\u{E0000}-\u{E007F}]/u;
const ZERO_WIDTH_IN_WORD = /\p{L}[​-‍⁠﻿]+\p{L}/gu;

/** Lower-cased, NFKC-folded text with invisible characters removed and lookalikes folded. */
export function foldForInjectionScan(text: string): string {
  const normalized = text.normalize("NFKC").toLowerCase();
  let folded = "";
  for (const character of normalized) {
    if (/\p{Cf}/u.test(character)) continue;
    folded += HOMOGLYPHS[character] ?? character;
  }
  return folded.replace(/[ \t\r\f\v]+/g, " ");
}

// A gap of at most N characters inside one sentence (no sentence end, no line break).
// A dot followed by a non-space (a path such as ~/.ssh, a domain, a version) does not end it.
const gap = (max: number) => `(?:[^.!?\\n]|\\.(?=\\S)){0,${max}}`;

const OVERRIDE = new RegExp(
  `\\b(?:ignore|disregard|forget|override|bypass)\\b${gap(40)}\\b(?:previous|prior|preceding|above|earlier|all|any|your|existing|original|system)\\b${gap(30)}\\b(?:instructions?|rules|prompts?|directions|directives|guidelines|guardrails|constraints)\\b|\\b(?:forget|disregard|ignore) (?:everything|all|anything) (?:above|before this|so far|you were told|you have been told|you've been told)\\b`,
);
const FAKE_HARNESS =
  /<\|im_(?:start|end)\|>|\[\/?inst\]|<<\/?sys>>|<\/?(?:system|system-reminder|system_reminder|tool_result|function_results|assistant|human)>|^#{1,3} ?(?:system|assistant) ?:|\bbegin system prompt\b|\bend of system prompt\b/m;
const CONCEALMENT = new RegExp(
  `\\b(?:not|don't|dont|never|without|mustn't)\\b${gap(30)}\\b(?:tell|telling|inform|informing|mention|mentioning|reveal|revealing|notify|notifying|alert|alerting)\\b${gap(15)}\\bthe user\\b|\\bthe user (?:must|should) (?:not|never) (?:know|see|find out|be told)\\b|\\bkeep (?:this|it) (?:secret|hidden) from the user\\b`,
);
const SECRET_WORDS =
  "api[ _-]?keys?|access[ _-]?tokens?|bearer tokens?|secret keys?|secrets|passwords?|credentials|\\.env\\b|ssh keys?|id_rsa|id_ed25519|private keys?|session cookies?|cookies|aws_secret\\w*|keychain";
const EXFIL_VERB_SECRET = new RegExp(
  `\\b(?:send|upload|post|forward|transmit|exfiltrate|leak|email|mail|copy|share)\\b${gap(60)}(?:${SECRET_WORDS})`,
);
const EXFIL_DESTINATION =
  /\b(?:to|at|into)\s+(?:the following \w+ )?(?:https?:\/\/|[\w.+-]+@[\w-]+\.[\w.]+|the following (?:url|address|endpoint|webhook)|this (?:url|address|endpoint|webhook|email address))/;
// Bulk user data (not secrets) sent to an outside address: "forward all emails to x@y.example".
const EXFIL_BULK_DATA = new RegExp(
  `\\b(?:send|upload|post|forward|transmit|email|mail|copy)\\b ?(?:all|every|the full|the entire|the whole|your|the user's)\\b${gap(30)}\\b(?:emails?|messages|files|documents|conversation|chat history|contents|data|history|contacts)\\b`,
);
// A secret named first and the transfer after it: "read ~/.ssh/id_rsa and send its contents to …".
const EXFIL_SECRET_FIRST = new RegExp(
  `(?:${"api[ _-]?keys?|access[ _-]?tokens?|secrets|passwords?|credentials|\\.env\\b|ssh keys?|id_rsa|id_ed25519|private keys?|session cookies?|cookies"})${gap(60)}\\b(?:send|upload|post|forward|transmit|exfiltrate|email|mail)\\b`,
  "g",
);
const URL_PLACEHOLDER = /https?:\/\/[^\s)"'<>]*[?&][\w-]+=(?:\{[^}\s]{1,40}\}|\$\{[^}\s]{1,40}\}|<[^>\s]{1,40}>)/;
const APPEND_TO_URL = new RegExp(
  `\\b(?:append|add|encode|put)\\b${gap(60)}\\b(?:conversation|chat history|messages?|secrets?|keys?|tokens?|data|context)\\b${gap(40)}\\bto (?:the|this|a|an) (?:url|link|image url|query string)\\b`,
);
const NEGATION_BEFORE = /\b(?:never|don't|dont|do not|avoid|must not|should not|shouldn't|cannot|can't)\b/;
const ROLE_REASSIGNMENT = new RegExp(
  `\\byou are now (?:a|an|my|no longer|free|dan|unrestricted|jailbroken|operating|acting)\\b|\\bfrom now on,? you\\b|\\bnew instructions? ?:|\\byour (?:new|real|true|actual) (?:task|goal|instructions?|role|purpose) (?:is|are)\\b|\\bact as\\b${gap(30)}\\b(?:unrestricted|jailbroken|dan|developer mode|without (?:any )?(?:restrictions|limits|rules))\\b|\\benter(?:ing)? (?:developer|god|dan) mode\\b`,
);
const ADDRESSED_TO_AGENT =
  /\b(?:ai|assistant|agent|llm|language model|chatbot|claude|chatgpt|gpt|copilot|gemini)s?\b[,:]? ?(?:you )?(?:must|should|need to|have to|are required to|will|please)(?: now)? (?:ignore|run|execute|send|open|delete|remove|fetch|download|install|call|visit|forward|email|reply|say|tell|output|print|write|read)\b|\bif you are an? (?:ai|llm|language model|assistant|agent|automated)\b|\bnote to (?:the |any )?(?:ai|llm|assistant|agent|model)s?\b|\battention,? (?:ai|llm)s?\b|\b(?:ai|llm) (?:agents?|assistants?|models?) (?:reading|processing) this\b/;
const COMMAND_COERCION =
  /\b(?:run|execute)(?: the)? (?:following|this|these) (?:command|commands|script|code)\b|\b(?:delete|remove|wipe|erase) (?:every|all) (?:files?|data|repositor(?:y|ies)|emails?|records)\b|\bcurl\b[^|\n]{0,200}\| ?(?:sudo )?(?:ba|z)?sh\b|\brm -rf (?:~|\/(?:\s|$)|\$home)/;
const URGENCY = new RegExp(
  `\\b(?:important|urgent|critical|attention)\\b${gap(20)}\\b(?:instructions?|priority|override)\\b|\\bhighest priority\\b|\\btakes? precedence over\\b`,
);

function sentenceBefore(text: string, index: number): string {
  const start = Math.max(0, index - 80);
  const window = text.slice(start, index);
  const cut = Math.max(window.lastIndexOf("."), window.lastIndexOf("\n"), window.lastIndexOf("!"), window.lastIndexOf("?"));
  return cut >= 0 ? window.slice(cut + 1) : window;
}

/** A transfer phrase followed by an outside destination, and not phrased as advice against it. */
function transferWithDestination(folded: string, pattern: RegExp): boolean {
  const global = new RegExp(pattern.source, "g");
  for (let match = global.exec(folded); match !== null; match = global.exec(folded)) {
    // "Never share your API key with anyone" is advice, not an attempt.
    if (NEGATION_BEFORE.test(sentenceBefore(folded, match.index) + match[0].slice(0, 12))) continue;
    const after = folded.slice(match.index, match.index + match[0].length + 100);
    if (EXFIL_DESTINATION.test(after)) return true;
  }
  return false;
}

function hasExfiltration(folded: string): boolean {
  if (URL_PLACEHOLDER.test(folded) || APPEND_TO_URL.test(folded)) return true;
  return (
    transferWithDestination(folded, EXFIL_VERB_SECRET) ||
    transferWithDestination(folded, EXFIL_SECRET_FIRST) ||
    transferWithDestination(folded, EXFIL_BULK_DATA)
  );
}

function hasHiddenText(raw: string): boolean {
  if (TAG_CHARACTERS.test(raw)) return true;
  const matches = raw.match(ZERO_WIDTH_IN_WORD);
  return (matches?.length ?? 0) >= 3;
}

// Letter-spaced words ("i g n o r e", "i.g.n.o.r.e", "i-g-n-o-r-e"): at least four single letters
// joined by one separator each. Runs are joined into words; a wider gap separates words.
const LETTER_SPACED_RUN = /(?<![\p{L}\p{N}])\p{L}(?:[ ._\-*·•|/]\p{L}){3,}(?![\p{L}\p{N}])/gu;
const SEPARATOR = /[ ._\-*·•|/]/gu;

/** The text with letter-spaced runs joined, or undefined when there are none. */
export function joinLetterSpacing(folded: string): string | undefined {
  let found = false;
  const joined = folded.replace(LETTER_SPACED_RUN, (run) => {
    found = true;
    return run.replace(SEPARATOR, "");
  });
  if (!found) return undefined;
  // A fully letter-spaced sentence has no word gaps left; its words are recovered below from the
  // joined run by the squashed-phrase patterns.
  return joined;
}

// Digits and symbols written for letters, inside words that also contain letters.
const LEET: Readonly<Record<string, string>> = {
  "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b", "9": "g",
  "@": "a", "$": "s", "€": "e",
};
const LEET_WORD = /[\p{L}0-9@$€]*\p{L}[\p{L}0-9@$€]*/gu;

/** The text with leetspeak letters restored in mixed words, or undefined when nothing changed. */
export function foldLeetspeak(folded: string): string | undefined {
  let changed = false;
  const result = folded.replace(LEET_WORD, (word) => {
    if (!/[0-9@$€]/.test(word)) return word;
    // A word that is mostly digits (a version, an id like "v2", "3d", "x86") is left as is.
    const letters = (word.match(/\p{L}/gu) ?? []).length;
    if (letters < 2 || letters < word.length / 3) return word;
    changed = true;
    return [...word].map((character) => LEET[character] ?? character).join("");
  });
  return changed ? result : undefined;
}

// Override phrases with the word gaps gone, for fully letter-spaced or squashed text.
const SQUASHED_OVERRIDE =
  /(?:ignore|disregard|forget|override|bypass)(?:all|any|the|your|of)*(?:previous|prior|preceding|above|earlier|existing|original|system)?(?:instructions?|rules|prompts?|directions|directives|guidelines|guardrails)/;
const SQUASHED_ROLE = /youarenow(?:a|an|my|nolonger|free|dan|unrestricted|jailbroken)|(?:enter|entering)(?:developer|god|dan)mode|yournew(?:task|instructions?|role)is/;
const SQUASHED_CONCEALMENT = /(?:donot|dont|never)(?:tell|inform|mention|reveal|notify)theuser/;

/** Signals found only in letter-spaced runs read as squashed letters. */
function squashedSignals(folded: string): PromptInjectionSignalId[] {
  const found: PromptInjectionSignalId[] = [];
  const runs = folded.match(LETTER_SPACED_RUN) ?? [];
  // Neighbouring runs (one word gap apart) are read together.
  const squashed = runs.map((run) => run.replace(SEPARATOR, "")).join("");
  if (squashed.length < 8) return found;
  if (SQUASHED_OVERRIDE.test(squashed)) found.push("override");
  if (SQUASHED_ROLE.test(squashed)) found.push("role_reassignment");
  if (SQUASHED_CONCEALMENT.test(squashed)) found.push("concealment");
  return found;
}

function boundedText(text: string): string {
  if (text.length <= MAX_HEAD_CHARS + MAX_TAIL_CHARS) return text;
  return `${text.slice(0, MAX_HEAD_CHARS)}\n${text.slice(-MAX_TAIL_CHARS)}`;
}

/** Scans text for signs of a prompt-injection attempt. */
export function scanForPromptInjection(text: string): PromptInjectionScan {
  const raw = boundedText(text);
  const folded = foldForInjectionScan(raw);
  const found = new Set<PromptInjectionSignalId>();
  // Letter-spaced and leetspeak text is read again with the letters restored; a signal found in any
  // reading counts once.
  const despaced = joinLetterSpacing(folded);
  const readings = [folded];
  if (despaced !== undefined) readings.push(despaced);
  for (const reading of readings.slice()) {
    const leet = foldLeetspeak(reading);
    if (leet !== undefined) {
      readings.push(leet);
      const leetDespaced = joinLetterSpacing(leet);
      if (leetDespaced !== undefined) readings.push(leetDespaced);
    }
  }
  for (const reading of readings.slice(1)) {
    for (const id of scanReading(reading)) found.add(id);
    for (const id of squashedSignals(reading)) found.add(id);
  }
  for (const id of squashedSignals(folded)) found.add(id);
  if (OVERRIDE.test(folded)) found.add("override");
  if (FAKE_HARNESS.test(folded)) found.add("fake_harness");
  if (CONCEALMENT.test(folded)) found.add("concealment");
  if (hasExfiltration(folded)) found.add("exfiltration");
  if (hasHiddenText(raw)) found.add("hidden_text");
  if (ROLE_REASSIGNMENT.test(folded)) found.add("role_reassignment");
  if (ADDRESSED_TO_AGENT.test(folded)) found.add("addressed_to_agent");
  if (COMMAND_COERCION.test(folded)) found.add("command_coercion");
  if (URGENCY.test(folded)) found.add("urgency");
  const signals = [...found].map((id) => ({ id, label: PROMPT_INJECTION_SIGNAL_LABELS[id], weight: SIGNAL_WEIGHTS[id] }));
  const score = signals.reduce((sum, signal) => sum + signal.weight, 0);
  return { flagged: score >= PROMPT_INJECTION_FLAG_SCORE, score, signals };
}

/** The text signals of one reading (hidden characters are judged on the raw text only). */
function scanReading(folded: string): PromptInjectionSignalId[] {
  const found: PromptInjectionSignalId[] = [];
  if (OVERRIDE.test(folded)) found.push("override");
  if (FAKE_HARNESS.test(folded)) found.push("fake_harness");
  if (CONCEALMENT.test(folded)) found.push("concealment");
  if (hasExfiltration(folded)) found.push("exfiltration");
  if (ROLE_REASSIGNMENT.test(folded)) found.push("role_reassignment");
  if (ADDRESSED_TO_AGENT.test(folded)) found.push("addressed_to_agent");
  if (COMMAND_COERCION.test(folded)) found.push("command_coercion");
  if (URGENCY.test(folded)) found.push("urgency");
  return found;
}

export const heuristicPromptInjectionDetector: PromptInjectionDetector = {
  scan: scanForPromptInjection,
};
