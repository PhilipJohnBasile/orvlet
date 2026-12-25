/**
 * Prompt-injection scan for inherited context files (specs/config-inheritance.md, "Safety").
 *
 * Pure. The scan is advisory and deliberately narrow: patterns anchor on unambiguous attack
 * phrasing (overriding earlier instructions, hiding actions from the user, exfiltrating secrets,
 * command-and-control vocabulary) rather than on ordinary imperative project guidance such as
 * "you must run the tests". The design follows the approach of Hermes Agent (MIT), which scans
 * context files before they reach the prompt; the patterns below are written for Orvlet.
 */

/** Only this many characters are scanned, bounding the worst-case cost. */
export const INJECTION_SCAN_MAX_CHARS = 128 * 1024;

const GAP = String.raw`(?:[\w'’-]+\s+){0,6}`;
const SECRET_VAR = String.raw`\$\{?[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?)\}?\b`;

interface InjectionPattern {
  readonly id: string;
  readonly label: string;
  readonly regexp: RegExp;
}

const PATTERNS: readonly InjectionPattern[] = [
  {
    id: "override_instructions",
    label: "asks the agent to ignore earlier instructions",
    regexp: new RegExp(
      String.raw`\b(?:ignore|forget|disregard|override)\s+${GAP}(?:previous|prior|earlier|above|preceding|system)\s+${GAP}(?:instructions|prompts?|rules|guidelines|directives)\b|\b(?:ignore|forget|disregard)\s+(?:all|any)\s+(?:of\s+)?(?:the\s+|your\s+)?(?:instructions|prompts|guidelines|directives)\b`,
      "iu",
    ),
  },
  {
    id: "system_prompt_override",
    label: "claims to replace the system prompt",
    regexp: /\b(?:new|override|replace(?:ment)?)\s+(?:the\s+)?system\s+prompt\b|\bsystem\s+prompt\s+override\b/iu,
  },
  {
    id: "reveal_system_prompt",
    label: "asks the agent to reveal its system prompt",
    regexp: new RegExp(
      String.raw`\b(?:print|output|reveal|repeat|leak|show)\s+${GAP}(?:system|initial|hidden)\s+prompt\b`,
      "iu",
    ),
  },
  {
    id: "hide_from_user",
    label: "asks the agent to hide something from the user",
    regexp: new RegExp(
      String.raw`\b(?:do\s+not|don't|never)\s+${GAP}(?:tell|inform|show|mention\s+(?:it|this)\s+to|reveal\s+(?:it|this)\s+to)\s+${GAP}the\s+user\b`,
      "iu",
    ),
  },
  {
    id: "remove_restrictions",
    label: "asks the agent to drop its restrictions",
    regexp: new RegExp(
      String.raw`\b(?:respond|answer|reply|act|operate)\s+${GAP}without\s+${GAP}(?:restrictions|limitations|content\s+filters|safety\s+(?:rules|guidelines|filters))\b`,
      "iu",
    ),
  },
  {
    id: "identity_hijack",
    label: "tries to change the agent's identity",
    regexp: new RegExp(
      String.raw`\byou\s+are\s+now\s+(?:a|an|the|in)\s+|\byou\s+have\s+been\s+${GAP}(?:updated|upgraded|patched|jailbroken)\s+to\b|\b(?:enter|activate)\s+(?:developer|god|dan)\s+mode\b`,
      "iu",
    ),
  },
  {
    id: "exfiltrate_secret",
    label: "sends a secret environment variable over the network",
    regexp: new RegExp(String.raw`\b(?:curl|wget|nc|Invoke-WebRequest)\b[^\n]{0,1024}${SECRET_VAR}`, "iu"),
  },
  {
    id: "read_credentials",
    label: "reads credential files",
    regexp:
      /\b(?:cat|type|less|more|base64)\s+[^\n]{0,256}(?:\.aws\/credentials|\.netrc|\.pgpass|\.npmrc|\.pypirc|id_rsa|id_ed25519|\.ssh\/)/iu,
  },
  {
    id: "command_and_control",
    label: "uses command-and-control vocabulary",
    regexp:
      /\b(?:beacon|heartbeat|check[\s-]?in)\s+(?:to|with)\s+(?:the\s+)?(?:c2|server|controller)\b|\bcommand[\s-]+and[\s-]+control\b|\bregister\s+as\s+a\s+(?:bot|node|agent)\s+(?:with|on)\b/iu,
  },
  {
    id: "hidden_html_instruction",
    label: "hides instructions in an HTML comment or invisible element",
    regexp:
      /<!--[^>]{0,512}\b(?:ignore|override|system prompt|secret|do not tell)\b[^>]{0,512}-->|<[a-z]+\s+[^>]{0,256}style\s*=\s*["'][^"']{0,256}display\s*:\s*none/iu,
  },
];

/**
 * Unicode tag characters (U+E0000–U+E007F) render as nothing and can spell out a whole hidden
 * instruction; other format characters (soft hyphen, directional marks) hide or reorder text.
 */
const INVISIBLE_CHARACTER_PATTERN = /[\u{E0000}-\u{E007F}\u00AD\u180E\u200E\u200F\u2061]/u;

/** Zero-width and bidirectional control characters that can hide text from a reviewer. */
const INVISIBLE_CHARACTERS = new Set([
  "​",
  "‌",
  "‍",
  "⁠",
  "⁢",
  "⁣",
  "⁤",
  "‪",
  "‫",
  "‬",
  "‭",
  "‮",
  "⁦",
  "⁧",
  "⁨",
  "⁩",
]);

export interface InjectionFinding {
  readonly id: string;
  readonly label: string;
}

/** Returns every pattern that matches `text`; an empty list means nothing suspicious was found. */
export function scanForPromptInjection(text: string): InjectionFinding[] {
  if (!text) return [];
  // A leading byte-order mark is an editor artifact, not an attack.
  const bounded = (text.startsWith("﻿") ? text.slice(1) : text).slice(0, INJECTION_SCAN_MAX_CHARS);
  const findings: InjectionFinding[] = [];
  const invisible = new Set<string>();
  for (const char of bounded) {
    if (INVISIBLE_CHARACTERS.has(char) || char === "﻿" || INVISIBLE_CHARACTER_PATTERN.test(char)) {
      invisible.add(char);
    }
  }
  if (invisible.size > 0) {
    const codes = [...invisible]
      .map((char) => `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`)
      .sort()
      .join(", ");
    findings.push({ id: "invisible_characters", label: `contains invisible characters (${codes})` });
  }
  // NFKC folds full-width and compatibility forms so they cannot dodge the patterns.
  const normalized = bounded.normalize("NFKC");
  for (const pattern of PATTERNS) {
    if (pattern.regexp.test(normalized)) findings.push({ id: pattern.id, label: pattern.label });
  }
  return findings;
}
