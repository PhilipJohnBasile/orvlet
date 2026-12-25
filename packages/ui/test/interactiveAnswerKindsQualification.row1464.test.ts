// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The row 1464 kinds corpus (specs/intelligent-answers.md, "Real-model qualification"): a known-good
// card of each kind passes its case, and broken variants fail with stated reasons.
// Run with: cd packages/ui && pnpm exec tsx --test test/interactiveAnswerKindsQualification.row1464.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { INTERACTIVE_ANSWER_KINDS_CASES, scoreQualificationAnswer } from "../src/visualization/interactiveAnswerQualification.js";

const answer = (card: Record<string, unknown>) => [
  `Here is an interactive card you can explore; it uses the data you gave me.\n\n\`\`\`orvlet-ui\n${JSON.stringify(card)}\n\`\`\`\n\nAdjust it as you like.`,
];

const GOOD: Record<string, Record<string, unknown>> = {
  "kind-map": {
    id: "paris", type: "places", title: "Paris visit",
    groups: [{ id: "museums", label: "Museums" }, { id: "landmarks", label: "Landmarks" }],
    places: [
      { id: "eiffel", name: "Eiffel Tower", lat: 48.8584, lon: 2.2945, group: "landmarks" },
      { id: "louvre", name: "Louvre", lat: 48.8606, lon: 2.3376, group: "museums" },
      { id: "notre", name: "Notre-Dame", lat: 48.853, lon: 2.3499, group: "landmarks" },
      { id: "sacre", name: "Sacré-Cœur", lat: 48.8867, lon: 2.3431, group: "landmarks" },
    ],
    itinerary: ["eiffel", "louvre", "notre", "sacre"],
  },
  "kind-schematic": {
    id: "drive", type: "diagram", title: "Bicycle drivetrain",
    parts: [
      { id: "ring", label: "Chainring", description: "Front gear driven by the cranks.", shape: { kind: "ellipse", x: 60, y: 120, width: 120, height: 120 } },
      { id: "chain", label: "Chain", description: "Carries the force to the rear wheel.", shape: { kind: "line", x1: 120, y1: 130, x2: 480, y2: 150 } },
      { id: "cog", label: "Rear cog", description: "Rear gear on the wheel hub.", shape: { kind: "ellipse", x: 450, y: 140, width: 60, height: 60 } },
      { id: "mech", label: "Rear derailleur", description: "Moves the chain between cogs.", shape: { kind: "rect", x: 460, y: 220, width: 60, height: 60 } },
    ],
  },
  "kind-stepper": {
    id: "engine", type: "diagram", title: "Four-stroke engine",
    parts: [
      { id: "cyl", label: "Cylinder", description: "Holds the piston.", shape: { kind: "rect", x: 220, y: 60, width: 200, height: 260 } },
      { id: "piston", label: "Piston", description: "Moves up and down.", shape: { kind: "rect", x: 240, y: 200, width: 160, height: 60 } },
      { id: "in", label: "Intake valve", description: "Lets the mixture in.", shape: { kind: "rect", x: 240, y: 40, width: 40, height: 20 } },
      { id: "out", label: "Exhaust valve", description: "Lets the gas out.", shape: { kind: "rect", x: 360, y: 40, width: 40, height: 20 } },
    ],
    stages: [
      { id: "s1", label: "Intake", text: "The piston moves down and the intake valve opens.", parts: ["piston", "in"] },
      { id: "s2", label: "Compression", text: "Both valves close and the piston rises.", parts: ["piston", "cyl"] },
      { id: "s3", label: "Power", text: "The spark ignites the mixture and pushes the piston down.", parts: ["piston", "cyl"] },
      { id: "s4", label: "Exhaust", text: "The exhaust valve opens as the piston rises.", parts: ["piston", "out"] },
    ],
  },
  "kind-scene": {
    id: "room", type: "scene", title: "Living room colors",
    regions: [
      { id: "wall", label: "Wall", shape: { kind: "rect", x: 8, y: 8, width: 624, height: 240 }, color: "#E8E2D0" },
      { id: "sofa", label: "Sofa", shape: { kind: "rect", x: 200, y: 180, width: 240, height: 100 }, color: "#777777" },
      { id: "floor", label: "Floor", shape: { kind: "rect", x: 8, y: 280, width: 624, height: 72 }, color: "#8A6A4F" },
    ],
    swatches: [{ id: "sage", label: "Sage", color: "#9CAF88" }, { id: "navy", label: "Navy", color: "#1F2A44" }, { id: "white", label: "Warm white", color: "#F5F0E6" }],
  },
  "kind-board": {
    id: "chairs", type: "board", title: "Chairs",
    filters: [{ id: "style", label: "Style", options: [{ label: "Modern" }, { label: "Classic" }] }],
    items: [
      ["eames", "Eames lounge chair", "images/eames.png", "Modern"],
      ["windsor", "Windsor chair", "images/windsor.png", "Classic"],
      ["tulip", "Tulip chair", "images/tulip.png", "Modern"],
      ["wing", "Wingback chair", "images/wingback.png", "Classic"],
    ].map(([id, title, src, style]) => ({ id, title, caption: title, image: { src, alt: title }, credit: "Project photo", tags: { style } })),
  },
  "kind-form": {
    id: "party", type: "form", title: "Dinner party",
    fields: [
      { id: "guests", kind: "range", label: "Guests", value: 6, min: 2, max: 12, step: 1 },
      { id: "diet", kind: "select", label: "Diet", options: ["None", "Vegetarian", "Vegan"], value: "None" },
      { id: "dessert", kind: "toggle", label: "Dessert" },
    ],
    outputs: [
      { label: "Rice", expression: ["mul", "guests", 90], suffix: " g", precision: 0 },
      { label: "Plan", template: "{guests} guests, {diet}, dessert: {dessert}" },
    ],
    followUp: { label: "Suggest a menu", prompt: "Suggest a menu for {guests} guests ({diet})." },
  },
  "kind-linked-plot": {
    id: "loan", type: "whatif", title: "Car loan",
    inputs: [
      { id: "amount", kind: "range", label: "Amount", value: 20000, min: 1000, max: 60000, step: 500 },
      { id: "rate", kind: "range", label: "Rate %", value: 6, min: 0.5, max: 15, step: 0.5 },
      { id: "years", kind: "range", label: "Years", value: 5, min: 1, max: 8, step: 1 },
    ],
    steps: 96,
    state: [
      { id: "pay", label: "Payment", initial: ["div", ["mul", "amount", ["div", "rate", 1200]], ["sub", 1, ["pow", ["add", 1, ["div", "rate", 1200]], ["mul", -12, "years"]]]], next: "pay" },
      { id: "bal", label: "Balance", initial: "amount", next: ["max", 0, ["sub", ["mul", "bal", ["add", 1, ["div", "rate", 1200]]], "pay"]] },
    ],
    x: { label: "Month" },
    series: [{ label: "Balance", expression: "bal" }],
    outputs: [{ label: "Monthly payment", expression: "pay", prefix: "$", precision: 2 }],
  },
};

test("a known-good card of every kind passes its case", () => {
  assert.equal(INTERACTIVE_ANSWER_KINDS_CASES.length, 7);
  for (const testCase of INTERACTIVE_ANSWER_KINDS_CASES) {
    const score = scoreQualificationAnswer(testCase, answer(GOOD[testCase.id]!));
    assert.deepEqual(score.reasons, [], testCase.id);
    assert.equal(score.passed, true, testCase.id);
  }
});

test("broken cards fail with the reason stated", () => {
  const score = (id: string, card: Record<string, unknown>) =>
    scoreQualificationAnswer(INTERACTIVE_ANSWER_KINDS_CASES.find((testCase) => testCase.id === id)!, answer(card)).reasons.join(" ");
  const map = GOOD["kind-map"]!;
  assert.match(score("kind-map", { ...map, places: (map.places as Array<Record<string, unknown>>).map((place) => (place.id === "louvre" ? { ...place, lat: 48.9 } : place)) }), /Louvre is drawn at 48\.9/u);
  assert.match(score("kind-map", { ...map, itinerary: ["eiffel"] }), /itinerary visits 1 places/u);
  assert.match(score("kind-stepper", { ...GOOD["kind-stepper"], stages: (GOOD["kind-stepper"]!.stages as unknown[]).slice(0, 2) }), /2 stages; at least 4 expected/u);
  assert.match(score("kind-scene", { ...GOOD["kind-scene"], swatches: [{ id: "a", label: "A", color: "#000000" }, { id: "b", label: "B", color: "#111111" }] }), /No #9CAF88 swatch/u);
  assert.match(score("kind-board", { ...GOOD["kind-board"], filters: [], items: (GOOD["kind-board"]!.items as Array<Record<string, unknown>>).map((item) => ({ ...item, tags: undefined })) }), /No filter offers Modern and Classic/u);
  assert.match(score("kind-form", { ...GOOD["kind-form"], followUp: undefined }), /No follow-up action asking for menu/u);
  assert.match(score("kind-form", { ...GOOD["kind-form"], outputs: [{ label: "Rice", expression: 540 }] }), /does not follow Guests/u);
  assert.match(score("kind-schematic", { ...GOOD["kind-stepper"], id: "x" }), /No part named like chainring/u);
  assert.match(score("kind-linked-plot", GOOD["kind-form"]!), /No whatif card/u);
});
