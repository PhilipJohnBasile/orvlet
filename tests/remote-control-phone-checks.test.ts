// Run with: pnpm exec tsx --test tests/remote-control-phone-checks.test.ts
// The checks the simulator phone of tests/fixtures/remote-control-phone-start.mjs relies on
// (specs/remote-control.md, "Acceptance"): a certificate refusal is told apart from any other
// failure, the offered project list is exactly the allowlist, the on-screen keyboard is typed key by
// key (never the Dictate key), the certificate fingerprint iOS shows is read and compared, and a
// wrapped link is tapped where it is.
import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyUntrustedLoad,
  flattenAxTree,
  keyboardDoneTargets,
  keyboardKeys,
  keyRowsTop,
  nextKeyFor,
  projectListProblems,
  candidatePoints,
  certificateSha256FromDetails,
  sameFingerprint,
} from "./fixtures/remote-control-phone-checks.mjs";

test("untrusted load: only a certificate refusal counts", () => {
  const certificate = classifyUntrustedLoad({
    appServed: false,
    title: "Can't Open Page",
    bodyText: "Safari can't open the page because the certificate for this server is invalid.",
  });
  assert.deepEqual([certificate.refused, certificate.certificate], [true, true]);
  // The title alone ("Can't Open Page") is what any failure shows: not evidence.
  const titleOnly = classifyUntrustedLoad({ appServed: false, title: "Can't Open Page", bodyText: "" });
  assert.deepEqual([titleOnly.refused, titleOnly.certificate], [true, false]);
  const connectionRefused = classifyUntrustedLoad({
    appServed: false,
    title: "Can't Open Page",
    bodyText: "Safari can't open the page because Safari can't connect to the server.",
    webdriverError: "unknown error: Could not connect to the server.",
  });
  assert.equal(connectionRefused.certificate, false, "a listener that is down is not a certificate refusal");
  assert.match(connectionRefused.detail, /not for the certificate/u);
  const fromWebDriver = classifyUntrustedLoad({ appServed: false, webdriverError: "unknown error: The certificate for this server is invalid." });
  assert.equal(fromWebDriver.certificate, true);
  const loaded = classifyUntrustedLoad({ appServed: true, title: "Orvlet remote control" });
  assert.deepEqual([loaded.refused, loaded.certificate], [false, false]);
  assert.equal(classifyUntrustedLoad({ appServed: false, title: "Orvlet remote control" }).refused, false);
});

test("project list: exactly the allowed projects, never an open but not allowed one", () => {
  const rule = { allowed: ["project"], notAllowed: ["private-project"] };
  assert.deepEqual(projectListProblems(["project"], rule), []);
  assert.deepEqual(projectListProblems(["project", "private-project"], rule), ['the not-allowed project "private-project" is offered']);
  assert.deepEqual(projectListProblems([], rule), ['the allowed project "project" is not offered']);
  assert.deepEqual(projectListProblems(["project", "other"], rule), ['an unexpected project "other" is offered']);
  assert.deepEqual(projectListProblems(["project", "project"], rule), ["a project is offered twice"]);
});

const key = (label: string, y: number, id: string | null = null) => ({ label, id, type: "Button", value: null, frame: { x: 10, y, width: 40, height: 54 } });
const LETTERS = [
  ...["Q", "W", "E", "R", "T", "Y", "U", "I", "O", "P", "A", "S", "D", "F", "G", "H", "J", "K", "L", "Z", "X", "C", "V", "B", "N", "M"].map((label) => key(label, 600)),
  key("shift", 705, "shift"),
  key("numbers", 759, "more"),
  key("space", 759, "space"),
  key("Dictate", 805, "dictation"),
];
const NUMBERS = [
  ...["1", "2", "3", "4", "5", "6", "7", "8", "9", "0", "-", "/", ":", ";", "(", ")", "$", "ampersand", "@", '"', ".", ",", "?", "!", "'"].map((label) => key(label, 600)),
  key("symbols", 705, "shift"),
  key("letters", 759, "more"),
  key("space", 759, "space"),
];
const SYMBOLS = [...["[", "]", "{", "}", "#", "%", "^", "*", "+", "=", "_"].map((label) => key(label, 600)), key("numbers", 705, "shift"), key("letters", 759, "more"), key("space", 759, "space")];

test("on-screen keyboard: the key, or the pane switch that leads to it", () => {
  assert.equal(nextKeyFor(LETTERS, "Q")?.key.label, "Q");
  assert.equal(nextKeyFor(LETTERS, " ")?.key.label, "space");
  const lower = nextKeyFor(LETTERS, "q");
  assert.deepEqual([lower?.key.label, lower?.types], ["shift", false], "the other case is behind shift");
  assert.equal(nextKeyFor(LETTERS, "q", ["shift"]), null, "shift is pressed once per character, then it gives up");
  assert.deepEqual([nextKeyFor(LETTERS, "7")?.key.label, nextKeyFor(LETTERS, "-")?.key.label], ["numbers", "numbers"]);
  assert.deepEqual([nextKeyFor(NUMBERS, "(")?.key.label, nextKeyFor(NUMBERS, "&")?.key.label], ["(", "ampersand"]);
  assert.equal(nextKeyFor(NUMBERS, "R")?.key.label, "letters");
  assert.equal(nextKeyFor(NUMBERS, "#")?.key.label, "symbols");
  assert.equal(nextKeyFor(SYMBOLS, "7")?.key.label, "numbers");
  assert.equal(nextKeyFor(SYMBOLS, "#")?.key.label, "#");
  // Dictate (the microphone) and Emoji are never keys, even when asked for by name.
  const keys = keyboardKeys([...LETTERS, key("Emoji", 805), key("Pair", 120), { ...key("Start task", 700), type: "StaticText" }], 480);
  assert.equal(keys.some((candidate) => candidate.label === "Dictate" || candidate.label === "Emoji"), false);
  assert.equal(keys.some((candidate) => candidate.label === "Pair"), false, "page controls above the keyboard are not keys");
});

test("accessibility tree: nested describe-all output is flattened with screen frames", () => {
  const tree = [
    {
      AXLabel: "Safari",
      type: "Application",
      frame: { x: 0, y: 0, width: 402, height: 874 },
      children: [
        { label: "Pairing code", type: "StaticText", frame: { x: 28, y: 60, width: 120, height: 20 }, children: [] },
        { AXLabel: "Pairing code", type: "WebAccessibilityObjectWrapper", frame: { x: 28, y: 90, width: 300, height: 33 }, children: [] },
      ],
    },
  ];
  const flat = flattenAxTree(tree);
  assert.deepEqual(flat.map((element: { type: string; label: string; frame: { y: number } | null }) => `${element.type}:${element.label}:${element.frame?.y}`), [
    "Application:Safari:0",
    "StaticText:Pairing code:60",
    "WebAccessibilityObjectWrapper:Pairing code:90",
  ]);
  assert.deepEqual(flattenAxTree({ elements: tree }).length, 3);
});

test("certificate details: the SHA-256 iOS shows is compared with the one in Settings", () => {
  const shown = "SHA-256, b6 b3 5e 81 fd 9a 2b e9 38 7b d9 ec 93 11 e5 05 50 42 45 e7 2b 7b e5 b8 4c 9d da 01 02 03 04 05";
  const parsed = certificateSha256FromDetails(shown);
  assert.equal(parsed, "B6:B3:5E:81:FD:9A:2B:E9:38:7B:D9:EC:93:11:E5:05:50:42:45:E7:2B:7B:E5:B8:4C:9D:DA:01:02:03:04:05");
  assert.equal(sameFingerprint(parsed, "b6b35e81fd9a2be9387bd9ec9311e505504245e72b7be5b84c9dda0102030405"), true);
  assert.equal(sameFingerprint(parsed, "B6:B3:5E:81:FD:9A:2B:E9:38:7B:D9:EC:93:11:E5:05:50:42:45:E7:2B:7B:E5:B8:4C:9D:DA:01:02:03:04:06"), false);
  assert.equal(certificateSha256FromDetails("SHA-1, 05 3f db 23 4c d8 93 f9 0d 18 d9 77 a7 20 ab 3e dd dd 5c 31"), null);
  assert.equal(certificateSha256FromDetails("SHA-256, b6 b3"), null, "a truncated value is not a fingerprint");
  assert.equal(sameFingerprint("", ""), false, "an empty value never matches");
});

test("tap points: center first, then points across a wrapped link's frame", () => {
  const points = candidatePoints({ x: 20, y: 589, width: 282, height: 54 });
  assert.deepEqual(points[0], { x: 161, y: 616 });
  assert.ok(points.some((point) => point.x > 240 && point.y < 605), "the end of the first line is tried");
  assert.ok(points.every((point) => point.x >= 20 && point.x <= 302 && point.y >= 589 && point.y <= 643));
  assert.equal(new Set(points.map((point) => `${point.x},${point.y}`)).size, points.length);
});

test("closing the keyboard: the bar's Done or its right-end checkmark, never a key", () => {
  // iOS 27 Safari: the form bar (up, down, checkmark) sits above the key rows.
  const keys = keyboardKeys([...NUMBERS, key("Emoji", 805, "Emoji")], 480);
  assert.equal(keyRowsTop(keys), 600, "the top of the key rows, not the bar");
  assert.equal(keyRowsTop([]), null);
  const bar = [
    { label: "Previous", id: null, type: "Button", value: null, traits: [], frame: { x: 20, y: 520, width: 44, height: 40 } },
    { label: "Next", id: null, type: "Button", value: null, traits: [], frame: { x: 75, y: 520, width: 44, height: 40 } },
    { label: "checkmark", id: null, type: "Button", value: null, traits: [], frame: { x: 340, y: 520, width: 44, height: 40 } },
  ];
  const app = { label: "Safari", id: null, type: "Application", value: null, traits: [], frame: { x: 0, y: 0, width: 402, height: 874 } };
  const targets = keyboardDoneTargets([app, ...bar, ...keys], { keysTop: 600, screenWidth: 402 });
  assert.deepEqual(targets.map((target: { element: { label: string } }) => target.element.label), ["checkmark"], "only the right end of the bar");
  const named = keyboardDoneTargets([app, { ...bar[2], label: "Done" }, key("Dictate", 540, "dictation")], { keysTop: 600, screenWidth: 402 });
  assert.equal(named[0].element.label, "Done");
  assert.equal(named.some((target: { element: { label: string } }) => target.element.label === "Dictate"), false, "never the microphone");
  assert.deepEqual(keyboardDoneTargets([app, ...keys], { keysTop: 600, screenWidth: 402 }), [], "no key is ever taken for Done");
});
