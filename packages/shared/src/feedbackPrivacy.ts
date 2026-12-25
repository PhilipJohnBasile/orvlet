/** Disruptive materials for user feedback only; not applied to model requests or certified loads. */
const REDACTED = "[REDACTED]";
/** A path under a home folder (it names the user); replaced by `[USER_PATH]`. */
export const USER_HOME_PATH_PATTERN = /(?:\/(?:Users|home)\/|[a-z]:\\Users\\)[^\s"'<>]+/gi;
const sensitiveKey =
  /(?:password|passwd|passphrase|secret|token|apikey|accesskey|privatekey|authorization|cookie|credential)/i;
const diagnosticBodyKey =
  /^(?:content|messages?|prompt|systemprompt|request|response|body|payload|input|output|toolinput|tooloutput|arguments|args|env|environment|headers|text|completion|result|stdout|stderr|data|params)$/i;

function normalizeKey(key: string): string {
  return key.replace(/[^a-z0-9]/gi, "");
}

/**
 * The token measurements that stay readable, by normalized key (letters and digits, lower case, so
 * `prompt_tokens` and `promptTokens` are the same key): usage counts, limits, rates and times of
 * model requests and engine benchmarks. Every other key that mentions a token is redacted.
 */
const TOKEN_COUNT_KEYS: ReadonlySet<string> = new Set([
  // Usage counts (OpenAI, Anthropic and Orvlet names).
  "prompttokens",
  "completiontokens",
  "inputtokens",
  "outputtokens",
  "totaltokens",
  "reasoningtokens",
  "cachedtokens",
  "cachedprompttokens",
  "cachedinputtokens",
  "cachedwriteinputtokens",
  "cachereadtokens",
  "cachewritetokens",
  "cachereadinputtokens",
  "cachecreationinputtokens",
  "drafttokens",
  "acceptedtokens",
  "rejectedtokens",
  "generatedtokens",
  "tokencount",
  // Limits.
  "maxtokens",
  "maxoutputtokens",
  "maxcompletiontokens",
  "contexttokens",
  // Rates and times (engine benchmarks, request timing).
  "tokenspersecond",
  "outputtokenspersecond",
  "prompttokenspersecond",
  "generationtokenspersecond",
  "timetofirsttoken",
  "timetofirsttokenms",
  "mediantimetofirsttokenms",
  "medianprompttokenspersecond",
  "mediangenerationtokenspersecond",
  "medianfollowuptimetofirsttokenms",
  "medianfollowupcachedtokens",
  "kvbytespertoken",
]);

/**
 * A token measurement such as `"promptTokens": 512`, `"timeToFirstTokenMs": 40`,
 * `"tokenCount": 9` or `"generationTokensPerSecond": 120.5`: a JSON number (or null) under a key on
 * the allow list `TOKEN_COUNT_KEYS` is a count, limit, rate or time, never a credential. Every other
 * key that mentions a token stays redacted, including `verificationToken`, `deviceToken`,
 * `pinToken` (a numeric one-time code is still a secret), `accessToken`, `apiTokens`, `userTokens`.
 */
function isTokenCount(key: string, value: unknown): boolean {
  if (typeof value !== "number" && value !== null) return false;
  return TOKEN_COUNT_KEYS.has(normalizeKey(key).toLowerCase());
}

function shouldRedactKey(key: string, diagnostic: boolean): boolean {
  const normalized = normalizeKey(key);
  return sensitiveKey.test(normalized) || (diagnostic && diagnosticBodyKey.test(normalized));
}

/**
 * A field whose name names a credential (password, token, cookie, authorization, …), except a token
 * measurement such as `"promptTokens": 512` (the same rule as the feedback redaction).
 */
export function isSecretField(key: string, value: unknown): boolean {
  return sensitiveKey.test(normalizeKey(key)) && !isTokenCount(key, value);
}

/** A field name that carries request or user content in diagnostics (prompt, body, tool input, …). */
export function isDiagnosticBodyFieldName(key: string): boolean {
  return diagnosticBodyKey.test(normalizeKey(key));
}

// and JSON The object shared key name is determined; the fields with quotes, conversions and separators cannot go to another simplified list.
function fieldKeys(text: string): Array<{ key: string; quoted: boolean; end: number }> {
  const fields = [];
  const pattern = /(?:"((?:\\.|[^"\\])*)"|'([^']*)'|([\w.-]+))\s*[:=]\s*/g;
  for (const match of text.matchAll(pattern)) {
    let key = match[1] ?? match[2] ?? match[3] ?? "";
    if (match[1] !== undefined) {
      try {
        key = JSON.parse(`"${key}"`) as string;
      } catch {
        // When uncoded, it is still checked by the letter key name.
      }
    }
    fields.push({ key, quoted: match[3] === undefined, end: match.index + match[0].length });
  }
  return fields;
}

function shouldRedactUrlPath(url: URL, diagnostic: boolean): boolean {
  if (diagnostic || url.username || url.password || url.hostname === "hooks.slack.com") return true;
  // The subject path to the signature can also be evidence; must be removed query before the judgment.
  if (
    [...url.searchParams.keys()].some(
      (key) => shouldRedactKey(key, false) || /^(?:.*signature|sig|code)$/i.test(normalizeKey(key)),
    )
  )
    return true;
  try {
    return decodeURIComponent(url.pathname)
      .split("/")
      .some((segment) => {
        const normalized = normalizeKey(segment);
        return (
          sensitiveKey.test(normalized) ||
          /^(?:webhook\w*|(?:password)?reset(?:password)?|invites?|invitations?|callback|downloads?|signed|verify|verification|activate|magiclink)$/.test(
            normalized.toLowerCase(),
          )
        );
      });
  } catch {
    // Uncoded routes cannot prove security, avoiding encoded forms from avoiding identification.
    return true;
  }
}

function redactUrlText(raw: string, diagnostic: boolean): string {
  let urlText = raw;
  let suffix = "";
  // Markdown's closing delimiter and prose punctuation are outside the URL. Keep balanced
  // parentheses in paths (for example Wikipedia links) while peeling unmatched closing ones.
  while (urlText) {
    const last = urlText.at(-1)!;
    const opener = last === ")" ? "(" : last === "]" ? "[" : undefined;
    const unmatched = opener && urlText.split(last).length > urlText.split(opener).length;
    if (!unmatched && !/[.,;!?]/.test(last)) break;
    suffix = last + suffix;
    urlText = urlText.slice(0, -1);
  }
  try {
    const url = new URL(urlText);
    if (shouldRedactUrlPath(url, diagnostic) && url.pathname && url.pathname !== "/") {
      url.pathname = `/${REDACTED}`;
    }
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString() + suffix;
  } catch {
    return REDACTED + suffix;
  }
}

function redactValues(text: string, diagnostic: boolean): string {
  let result = text
    .replace(/\b((?:Proxy-)?Authorization|Cookie|Set-Cookie)\s*:\s*[^\r\n]+/gi, `$1: ${REDACTED}`)
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
      REDACTED,
    )
    .replace(/\bBearer\s+[^\s"'\\,;]+/gi, `Bearer ${REDACTED}`)
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>\\]+/gi, (raw) => redactUrlText(raw, diagnostic))
    .replace(
      /([\w.-]+)(\s*[=:]\s*)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s,;"'<>]+)/g,
      (match, key: string, separator: string) =>
        shouldRedactKey(key, false) ? `${key}${separator}${REDACTED}` : match,
    )
    .replace(USER_HOME_PATH_PATTERN, "[USER_PATH]");
  if (diagnostic) {
    result = result.replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[EMAIL]");
  }
  return result;
}

function scrubValue(value: unknown, diagnostic: boolean, depth = 0): unknown {
  if (depth > 32) return REDACTED;
  if (typeof value === "string") {
    // The string may also contain a log front page or more JSON Parts, must go the same complete de-allergy path.
    return redactText(value, diagnostic, depth + 1);
  }
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, diagnostic, depth + 1));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        shouldRedactKey(key, diagnostic) && !isTokenCount(key, item)
          ? REDACTED
          : scrubValue(item, diagnostic, depth + 1),
      ]),
    );
  }
  return value;
}

function hasDuplicateJsonKeys(text: string): boolean {
  const objects: Array<Set<string> | undefined> = [];
  for (let index = 0; index < text.length; index++) {
    if (text[index] === "{") objects.push(new Set());
    else if (text[index] === "[") objects.push(undefined);
    else if (text[index] === "}" || text[index] === "]") objects.pop();
    else if (text[index] === '"') {
      const start = index++;
      while (index < text.length && text[index] !== '"') {
        if (text[index] === "\\") index++;
        index++;
      }
      const keys = objects.at(-1);
      if (keys && /^\s*:/.test(text.slice(index + 1))) {
        const key = JSON.parse(text.slice(start, index + 1)) as string;
        if (keys.has(key)) return true;
        keys.add(key);
      }
    }
  }
  return false;
}

function redactJsonFragment(text: string, diagnostic: boolean, depth: number): string {
  const parsed: unknown = JSON.parse(text);
  const redacted = JSON.stringify(scrubValue(parsed, diagnostic, depth));
  // Parsing discards earlier duplicate members, which may contain a secret that the scrubber
  // never saw. Only unique-key JSON can safely reuse the original bytes.
  return redacted === JSON.stringify(parsed) && !hasDuplicateJsonKeys(text) ? text : redacted;
}

function redactPlainText(text: string, diagnostic: boolean): string {
  return redactValues(text, diagnostic)
    .split(/\r?\n/)
    .map((line) => {
      // The length of the non-structured original text and the shift line boundaries are unreliable; known sensitive fields cannot be safely analyzed when they leave the line.
      const unsafe = fieldKeys(line).some(
        ({ key, quoted, end }) =>
          shouldRedactKey(key, diagnostic) &&
          (quoted || diagnostic || !line.slice(end).startsWith(REDACTED)),
      );
      return unsafe ? REDACTED : line;
    })
    .join("\n");
}

function jsonFragmentEnd(text: string, start: number): number {
  let nesting = 0;
  let quoted = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') quoted = false;
    } else if (character === '"') quoted = true;
    else if (character === "{" || character === "[") nesting += 1;
    else if ((character === "}" || character === "]") && --nesting === 0) return index + 1;
  }
  return text.length;
}

function redactText(text: string, diagnostic: boolean, depth: number): string {
  if (depth > 32) return REDACTED;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object") {
      return redactJsonFragment(text, diagnostic, depth + 1);
    }
  } catch {
    // The mixed log continues to be processed in pieces, not only to clean the last to be dissolved JSON.
  }
  // Private keys and ordinary evidence may be cross-line or containing a number, first cleaning according to the overall, avoiding the second half of the remaining value after a piece of cutting.
  const source = redactValues(text, diagnostic);
  const chunks: string[] = [];
  let cursor = 0;
  for (let index = 0; index < source.length; index += 1) {
    if (source.startsWith(REDACTED, index)) {
      index += REDACTED.length - 1;
      continue;
    }
    if (source[index] !== "{" && source[index] !== "[") continue;
    const prefix = source.slice(cursor, index);
    let end = jsonFragmentEnd(source, index);
    const linePrefix = prefix.slice(prefix.lastIndexOf("\n") + 1);
    const sensitiveValue = fieldKeys(linePrefix).some(({ key }) =>
      shouldRedactKey(key, diagnostic),
    );
    if (sensitiveValue) {
      // A normal field value may consist of a mix of text and objects; it is not possible to remove the object only and leave the companion end.
      const lineEnd = source.indexOf("\n", end);
      end = lineEnd < 0 ? source.length : lineEnd;
    }
    const fragment = source.slice(index, end);
    chunks.push(redactPlainText(prefix, diagnostic));
    try {
      chunks.push(
        sensitiveValue
          ? REDACTED
          : redactJsonFragment(fragment, diagnostic, depth + 1),
      );
    } catch {
      // Multi-line or cut-to-line objects cannot only leave the key name line, otherwise the value of the next line will still be revealed.
      chunks.push(
        sensitiveValue || fieldKeys(fragment).some(({ key }) => shouldRedactKey(key, diagnostic))
          ? REDACTED
          : redactPlainText(fragment, diagnostic),
      );
    }
    cursor = end;
    index = end - 1;
  }
  chunks.push(redactPlainText(source.slice(cursor), diagnostic));
  return chunks.join("");
}

export function redactFeedbackText(text: string, options: { diagnostic?: boolean } = {}): string {
  return redactText(text, options.diagnostic === true, 0);
}
