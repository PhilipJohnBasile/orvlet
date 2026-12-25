// Design outputs beyond app screens (specs/design-mode.md, row 2895): the four experimental kinds,
// their offline starters and the meta tag that marks them. Run with:
// cd packages/ui && pnpm exec tsx --test test/designOutputs.row2895b.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  DESIGN_OUTPUT_LABELS,
  EXPERIMENTAL_OUTPUT_KINDS,
  OUTPUT_KINDS,
  buildDesignOutputRequest,
  documentKindFor,
  experimentalStarter,
  isExperimentalOutput,
  outputFromSource,
} from "../src/design-canvas/designOutputs.js";

test("the four experimental kinds are prototypes with their own labels and meta tags", () => {
  assert.deepEqual([...EXPERIMENTAL_OUTPUT_KINDS], ["shader", "three", "voice", "local-ai"]);
  for (const kind of EXPERIMENTAL_OUTPUT_KINDS) {
    assert.ok(OUTPUT_KINDS.includes(kind));
    assert.equal(documentKindFor(kind), "prototype");
    assert.match(DESIGN_OUTPUT_LABELS[kind], /experimental/u);
    assert.equal(isExperimentalOutput(kind), true);
    const request = buildDesignOutputRequest(kind, `design/prototype-${kind}.html`, "", undefined);
    assert.match(request, new RegExp(`content="experimental-${kind}"`, "u"));
    assert.match(request, /Inline scripts are allowed/u);
    assert.doesNotMatch(request, /no scripts/u);
    const declared = outputFromSource(`<meta name="orvlet-output" content="experimental-${kind}">`);
    assert.deepEqual(declared, { kind, experimental: true });
  }
  assert.equal(isExperimentalOutput("landing"), false);
});

test("each experimental starter is a complete page that runs its code and stays offline", () => {
  const expectations = {
    shader: [/webgl/u, /gl_FragColor/u, /requestAnimationFrame/u, /prefers-reduced-motion/u],
    three: [/requestAnimationFrame/u, /pointerdown/u, /Math\.hypot/u],
    voice: [/speechSynthesis/u, /SpeechSynthesisUtterance/u, /Nothing is recorded/u],
    "local-ai": [/const counts = new Map/u, /generate\(/u, /No fetch|no network|No network/u],
  };
  for (const [kind, markers] of Object.entries(expectations)) {
    const starter = experimentalStarter(kind);
    assert.ok(starter, `${kind} has a starter`);
    assert.match(starter!, /<!doctype html>/u);
    assert.match(starter!, new RegExp(`<meta name="orvlet-output" content="experimental-${kind}">`, "u"));
    assert.match(starter!, /<script>/u);
    for (const marker of markers) assert.match(starter!, marker);
    assert.doesNotMatch(starter!, /<(?:script|img|link)[^>]+(?:src|href)=["']https?:/u, "no remote resource");
    assert.doesNotMatch(starter!, /\bfetch\s*\(/u, "no network call");
    assert.doesNotMatch(starter!, /navigator\.mediaDevices|getUserMedia/u, "no microphone");
  }
  assert.equal(experimentalStarter("landing"), null);
});

test("experimental meta tags do not change the device frame", () => {
  const declared = outputFromSource('<meta name="orvlet-output" content="experimental-shader">');
  assert.equal(declared?.kind, "shader");
  assert.equal(declared?.social, undefined);
  assert.equal(outputFromSource('<meta name="orvlet-output" content="experimental-unknown">'), null);
});
