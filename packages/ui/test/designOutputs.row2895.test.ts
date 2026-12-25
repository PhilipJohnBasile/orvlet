import assert from "node:assert/strict";
import test from "node:test";
import { DESIGN_DEVICE_PRESETS } from "@orvlet/shared/design-canvas";
import { SOCIAL_PRESETS, buildDesignOutputRequest, documentKindFor, outputFrameDevice, outputFromSource, socialPreset } from "../src/design-canvas/designOutputs.js";

test("outputs map onto existing starter kinds", () => {
  assert.equal(documentKindFor("deck"), "slides");
  for (const kind of ["wireframe", "landing", "social"] as const) assert.equal(documentKindFor(kind), "prototype");
});

test("social presets include the three platform sizes", () => {
  assert.deepEqual(SOCIAL_PRESETS.map((preset) => preset.id), ["1080x1080", "1200x630", "1080x1920"]);
  assert.equal(socialPreset("nope").id, "1080x1080");
});

test("requests carry the kind's quality bar", () => {
  assert.match(buildDesignOutputRequest("wireframe", "design/prototype-1.html", ""), /Greyscale only[^\n]*no hue/u);
  assert.match(buildDesignOutputRequest("landing", "design/prototype-2.html", "bakery"), /hero[^\n]*footer[^\n]*\n\n[^\n]*orvlet-output" content="landing"[^\n]*\n\nBrief from the user: bakery/u);
  const social = buildDesignOutputRequest("social", "design/prototype-3.html", "", socialPreset("1200x630"));
  assert.match(social, /Target size: 1200x630/u);
  assert.match(social, /content="social-1200x630"/u);
  const deck = buildDesignOutputRequest("deck", "design/deck-1.slides.md", "");
  assert.match(deck, /exactly ---/u);
  assert.doesNotMatch(deck, /orvlet-output/u);
});

test("the meta tag sets the frame size of social assets only", () => {
  const device = DESIGN_DEVICE_PRESETS[0]!;
  const social = outputFromSource('<head><meta name="orvlet-output" content="social-1080x1920"></head>');
  assert.equal(social?.kind, "social");
  const frame = outputFrameDevice(social, device);
  assert.deepEqual([frame.width, frame.height], [1080, 1920]);
  assert.equal(outputFrameDevice(outputFromSource('<meta name="orvlet-output" content="wireframe">'), device), device);
  assert.equal(outputFromSource('<meta name="orvlet-output" content="social-9x9">'), null);
  assert.equal(outputFromSource(undefined), null);
  assert.equal(outputFrameDevice(null, device), device);
});
