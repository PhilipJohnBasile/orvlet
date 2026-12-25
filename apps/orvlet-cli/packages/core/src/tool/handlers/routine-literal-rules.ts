// The rules of the routine recorder's literal classifier (specs/routines.md, "Browser cells"):
// which calls take navigation URLs and selectors, when a selector could carry a value, and which
// URL keys and parts are secret.
import { urlKeyWords, type UrlRedactionRules } from "@orvlet/shared/browserSitePermissions";
import { redactChronicleText } from "@orvlet/shared/chronicle";

export const NAVIGATION_METHODS = new Set(["goto", "navigate", "newPage", "newTab", "openTab", "waitForURL"]);
export const SELECTOR_METHODS = new Set([
  "locator",
  "click",
  "dblclick",
  "hover",
  "focus",
  "tap",
  "check",
  "uncheck",
  "waitForSelector",
  "querySelector",
  "querySelectorAll",
  "$",
  "$$",
  "$eval",
  "$$eval",
  "getByTestId",
  "getByRole",
  "getByText",
  "getByLabel",
  "getByPlaceholder",
]);
/** Selector calls that take page text or roles rather than CSS. */
const TEXT_SELECTOR_METHODS = new Set(["getByTestId", "getByRole", "getByText", "getByLabel", "getByPlaceholder"]);
const LONG_TEXT_METHODS = new Set(["getByText", "getByLabel", "getByPlaceholder"]);
const HTML_TAGS = new Set(
  "a abbr address article aside audio b body button canvas caption code dd details dialog div dl dt em fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 head header hr html i iframe img input label legend li main nav ol optgroup option output p picture pre section select small span strong summary svg table tbody td template textarea tfoot th thead tr u ul video".split(" "),
);
/** An attribute test on a value-carrying attribute, in any case (escapes and spaces removed first). */
const VALUE_ATTRIBUTE = /\[\s*(?:[\w-]*\|)?\s*(?:value|data-value|aria-valuenow|aria-valuetext|aria-label|title|placeholder|alt)(?![\w-])/u;
/** Text selectors and XPath. */
const TEXT_OR_XPATH = /text\s*=|has-text|:text\(|:text-is|:text-matches|internal:text|internal:attr|internal:has-text|internal:role|xpath=|@value|contains\(/u;
/** A role selector with an accessible name (`role=button[name="Pay 4821"]`). */
const ROLE_WITH_NAME = /role\s*=[^\]]*\[\s*name/u;
const EMAIL = /[^\s@'"]+@[^\s@'"]+\.[a-z]{2,}/iu;

// Matched inside identifiers too (`#user_password`, `userPwd`); short words only when not part of a longer word.
export const CREDENTIAL_WORD =
  /pass|pwd|secret|token|credential|auth|log[\s_-]?in|sign[\s_-]?in|api[\s_-]?key|one[\s_-]?time|2fa|mfa|(?<![a-z])(?:pw|otp|pin)(?![a-z])/iu;
/** Credential words of URL keys, path segments and host labels, matched as whole words. */
const CREDENTIAL_KEY_WORDS = new Set([
  "pass",
  "passwd",
  "password",
  "passcode",
  "pwd",
  "pw",
  "p",
  "pin",
  "pincode",
  "otp",
  "code",
  "cvv",
  "cvc",
  "csc",
  "ssn",
  "secret",
  "token",
  "auth",
  "key",
  "credential",
  "credentials",
  "verify",
  "verification",
  "login",
  "signin",
  "bearer",
  "cookie",
  "seed",
  "mnemonic",
  "answer",
  "phrase",
  "private",
  "unlock",
  "state",
  "nonce",
  "saml",
  "samlresponse",
]);

function secretUrlPart(value: string, kind: string): boolean {
  if (redactChronicleText(value) !== value) return true;
  // A value (not a path segment, host or port) holding four or more digits, in a row or in groups
  // (`12+34+56+78`, `12 34-56`): a PIN or code.
  return kind === "value" && /\d{4,}/u.test(value.replace(/(\d)[\s.+,_/-]+(?=\d)/gu, "$1"));
}

/** URL rules of the recorder: credential-word keys, PIN-shaped values and the general secret check, part by part. */
export const ROUTINE_URL_RULES: UrlRedactionRules = {
  // eslint-disable-next-line no-control-regex -- non-ASCII look-alike letters make a key secret
  secretKey: (key) => /[^\x00-\x7f]/u.test(key) || CREDENTIAL_WORD.test(key) || urlKeyWords(key).some((word) => CREDENTIAL_KEY_WORDS.has(word)),
  secretValue: secretUrlPart,
};

/** Two or more capitalized words (`Ada Lovelace`, `Ada-Lovelace`, `Ada.Lovelace`): a person's name. */
function looksLikePersonName(text: string): boolean {
  return /^\s*\p{Lu}\p{Ll}+(?:[\s._-]+\p{Lu}\p{Ll}+)+\s*$/u.test(text);
}

/** Whether a selector could carry a value rather than name an element. */
export function selectorCarriesValue(method: string, selector: string): boolean {
  const normalized = selector.replace(/\\/gu, "").replace(/\s+/gu, " ").toLowerCase();
  if (/\d/u.test(selector.replace(/(?<![\w-])h[1-6](?![\w-])/giu, ""))) return true;
  if (CREDENTIAL_WORD.test(selector)) return true;
  if (VALUE_ATTRIBUTE.test(normalized) || TEXT_OR_XPATH.test(selector.toLowerCase()) || TEXT_OR_XPATH.test(normalized)) return true;
  if (ROLE_WITH_NAME.test(normalized) || EMAIL.test(selector)) return true;
  // Playwright text forms: a quoted text selector, `>> "…"`, `internal:label=`.
  if (/^\s*["']|>>\s*["']|internal:label\s*=/u.test(selector)) return true;
  // A person's name as an id, test id, attribute value or page text.
  const engineValue = /^\s*(?:id|data-testid)\s*=\s*["']?([^"']*)/iu.exec(selector)?.[1];
  const quotedValues = [...selector.matchAll(/=\s*["']([^"']*)["']/gu)].map((match) => match[1] ?? "");
  if ([engineValue ?? "", ...quotedValues].some(looksLikePersonName)) return true;
  if (LONG_TEXT_METHODS.has(method) && looksLikePersonName(selector)) return true;
  if (/^\s*(?:\/|\.\.|\(\s*\/)/u.test(selector)) return true;
  if (LONG_TEXT_METHODS.has(method) && selector.length > 40) return true;
  if (!TEXT_SELECTOR_METHODS.has(method) && /^[a-z][a-z0-9-]*$/iu.test(selector.trim()) && !HTML_TAGS.has(selector.trim().toLowerCase())) return true;
  return false;
}
