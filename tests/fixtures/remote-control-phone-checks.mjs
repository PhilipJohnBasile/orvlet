// Pure checks for the simulator phone of remote-control-phone-start.mjs (specs/remote-control.md,
// "Acceptance"): no I/O, so tests/remote-control-phone-checks.test.ts covers them without a
// simulator.

/**
 * Safari's answer to the page before its certificate is trusted. A refusal only counts when it is a
 * certificate refusal: the app did not load, and Safari's error page or WebDriver names the
 * certificate. Any other failure (connection refused, timeout, a blank page) is not evidence.
 */
export function classifyUntrustedLoad({ appServed, title = "", bodyText = "", webdriverError = "" }) {
  if (appServed || title === "Orvlet remote control") {
    return { refused: false, certificate: false, detail: "not refused: the page loaded" };
  }
  const evidence = [webdriverError, title, bodyText].filter(Boolean).join(" | ").replace(/\s+/gu, " ").trim();
  const certificate = /certificate|not private|secure connection/iu.test(`${webdriverError}\n${bodyText}`);
  return {
    refused: true,
    certificate,
    detail: certificate ? `refused, certificate (${evidence.slice(0, 300)})` : `refused, but not for the certificate (${evidence.slice(0, 300) || "no error text"})`,
  };
}

/**
 * The phone's New task project list must be exactly the allowed projects: every allowed one
 * offered, nothing else, and none of the projects that are open on the Mac but not allowed.
 * Returns the problems (empty when it holds).
 */
export function projectListProblems(offered, { allowed, notAllowed }) {
  const problems = [];
  for (const name of allowed) if (!offered.includes(name)) problems.push(`the allowed project "${name}" is not offered`);
  for (const name of notAllowed) if (offered.includes(name)) problems.push(`the not-allowed project "${name}" is offered`);
  for (const name of offered) {
    if (!allowed.includes(name) && !notAllowed.includes(name)) problems.push(`an unexpected project "${name}" is offered`);
  }
  if (new Set(offered).size !== offered.length) problems.push("a project is offered twice");
  return problems;
}

/** Every element of an `idb ui describe-all --format nested --json` tree, depth first. */
export function flattenAxTree(tree) {
  const out = [];
  const roots = Array.isArray(tree) ? tree : (tree?.elements ?? []);
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    out.push({
      label: node.AXLabel ?? node.label ?? null,
      id: node.AXUniqueId ?? node.identifier ?? null,
      type: node.type ?? null,
      value: node.AXValue ?? node.value ?? null,
      traits: node.traits ?? [],
      frame: node.frame ?? null,
    });
    for (const child of node.children ?? []) walk(child);
  };
  for (const root of roots) walk(root);
  return out;
}

export const center = (frame) => ({ x: Math.round(frame.x + frame.width / 2), y: Math.round(frame.y + frame.height / 2) });

// Keys a run never presses: the microphone (Dictate) and the emoji picker.
const NEVER_PRESS = new Set(["Dictate", "Emoji", "dictation"]);
const KEY_NAMES = { " ": "space", "&": "ampersand" };

/** The on-screen keyboard keys among the elements: buttons inside the keyboard area. */
export function keyboardKeys(elements, keyboardTop) {
  return elements.filter(
    (element) =>
      element.type === "Button" &&
      element.frame &&
      element.frame.y >= keyboardTop &&
      typeof element.label === "string" &&
      !NEVER_PRESS.has(element.label) &&
      !NEVER_PRESS.has(element.id ?? ""),
  );
}

/**
 * The next key to press to type `char` on the iOS on-screen keyboard: the key itself when it is
 * shown, otherwise the key that switches to the pane holding it (shift for the other case, numbers,
 * symbols, letters). `tried` holds the switch keys pressed for this character so far, so a missing
 * character ends in null instead of a loop.
 */
export function nextKeyFor(keys, char, tried = []) {
  const name = KEY_NAMES[char] ?? char;
  const exact = keys.find((key) => key.label === name);
  if (exact) return { key: exact, types: true };
  const byLabel = (label) => keys.find((key) => key.label === label && !tried.includes(label));
  const isLetter = /\p{L}/u.test(char);
  const letterPane = keys.some((key) => /^\p{L}$/u.test(key.label));
  let step;
  if (isLetter) {
    step = letterPane ? byLabel("shift") : byLabel("letters");
  } else if (letterPane) {
    step = byLabel("numbers");
  } else {
    // Numbers and symbols panes: switch between them; a letter pane is reached through letters.
    step = byLabel("symbols") ?? byLabel("numbers") ?? byLabel("letters");
  }
  return step ? { key: step, types: false } : null;
}

/** The top of the on-screen keyboard's key rows: the highest key that types a character. */
export function keyRowsTop(keys) {
  const typing = keys.filter((key) => key.frame && (key.label === "space" || [...key.label].length === 1));
  return typing.length > 0 ? Math.min(...typing.map((key) => key.frame.y)) : null;
}

const DONE_NAME = /^(done|close keyboard|hide keyboard|dismiss keyboard)$/iu;

/**
 * The keyboard bar's Done control, as a person closes the keyboard (on iOS 26 and later it is a
 * checkmark at the right end of the bar above the keys): first an element named Done, then a small
 * control at the right end of the bar. Never the Dictate or Emoji key, never a key row.
 */
export function keyboardDoneTargets(elements, { keysTop, screenWidth }) {
  const targets = [];
  const usable = (element) => element.frame && element.frame.width > 0 && element.frame.width < screenWidth / 2 && element.type !== "Application";
  const allowed = (element) => !NEVER_PRESS.has(element.label ?? "") && !NEVER_PRESS.has(element.id ?? "");
  for (const element of elements) {
    if (usable(element) && allowed(element) && (DONE_NAME.test(String(element.label ?? "").trim()) || DONE_NAME.test(String(element.id ?? "").trim()))) {
      targets.push({ element, how: `the keyboard bar's "${element.label ?? element.id}"` });
    }
  }
  if (keysTop !== null && keysTop !== undefined) {
    for (const element of elements) {
      if (!usable(element) || !allowed(element) || targets.some((target) => target.element === element)) continue;
      const middle = center(element.frame);
      if (element.frame.y >= keysTop - 80 && element.frame.y + element.frame.height <= keysTop + 2 && middle.x > screenWidth * 0.75) {
        targets.push({ element, how: `the control at the right end of the keyboard bar ("${element.label ?? element.id ?? element.type}")` });
      }
    }
  }
  return targets;
}

/**
 * The SHA-256 fingerprint iOS shows in a certificate's details ("SHA-256, b6 b3 5e …"), as
 * uppercase colon-separated hex like Settings shows it, or null when the text is not one.
 */
export function certificateSha256FromDetails(text) {
  const match = /^SHA-256,\s*((?:[0-9a-f]{2}\s+){31}[0-9a-f]{2})\s*$/iu.exec(String(text ?? "").trim());
  return match ? match[1].trim().split(/\s+/u).join(":").toUpperCase() : null;
}

/** Two fingerprints are the same when their hex digits are, whatever the separators and case. */
export function sameFingerprint(left, right) {
  const digits = (value) => String(value ?? "").replace(/[^0-9a-f]/giu, "").toLowerCase();
  return digits(left).length === 64 && digits(left) === digits(right);
}

/**
 * Points inside an element's frame to try a tap at, center first. A link that wraps over two lines
 * has a frame whose center can fall between its words; the run checks each point with the
 * device's point lookup and taps the first that is the element.
 */
export function candidatePoints(frame) {
  const points = [center(frame)];
  for (const fy of [0.25, 0.5, 0.75]) {
    for (const fx of [0.15, 0.35, 0.5, 0.65, 0.85]) {
      const point = { x: Math.round(frame.x + frame.width * fx), y: Math.round(frame.y + frame.height * fy) };
      if (!points.some((seen) => seen.x === point.x && seen.y === point.y)) points.push(point);
    }
  }
  return points;
}
