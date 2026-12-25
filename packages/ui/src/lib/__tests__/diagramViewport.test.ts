// Run with: pnpm exec tsx --test packages/ui/src/lib/__tests__/diagramViewport.test.ts
// Row 2236 — inline diagram viewport: the min(60vh, 480px) cap and the pan/zoom transform the
// inline block shares with the fullscreen preview (anchor invariance, clamping, pan, CSS form).
import assert from "node:assert/strict";
import test from "node:test";
import {
  diagramTransformCss,
  IDENTITY_DIAGRAM_TRANSFORM,
  panDiagram,
  resolveDiagramViewportCap,
  zoomDiagramAtPoint,
} from "../diagramViewport.js";

test("the cap is the smaller of 60% of the window and 480px", () => {
  assert.equal(resolveDiagramViewportCap(1000), 480);
  assert.equal(resolveDiagramViewportCap(800), 480);
  assert.equal(resolveDiagramViewportCap(700), 420);
  assert.equal(resolveDiagramViewportCap(0), 0);
});

test("zoom keeps the content point under the anchor fixed", () => {
  const anchor = { x: 120, y: 80 };
  const zoomed = zoomDiagramAtPoint(IDENTITY_DIAGRAM_TRANSFORM, anchor, 2);
  assert.equal(zoomed.scale, 2);
  assert.equal(zoomed.translateX + zoomed.scale * anchor.x, anchor.x);
  assert.equal(zoomed.translateY + zoomed.scale * anchor.y, anchor.y);
  assert.deepEqual(zoomDiagramAtPoint(zoomed, anchor, 1), IDENTITY_DIAGRAM_TRANSFORM);
});

test("zooming past the limits saturates instead of drifting", () => {
  const point = { x: 10, y: 10 };
  const zoomed = zoomDiagramAtPoint(IDENTITY_DIAGRAM_TRANSFORM, point, 1000);
  assert.equal(zoomed.scale, 4);
  assert.deepEqual(zoomDiagramAtPoint(zoomed, point, 1000), zoomed);
  assert.equal(zoomDiagramAtPoint(IDENTITY_DIAGRAM_TRANSFORM, point, 0.001).scale, 0.25);
});

test("pan translates without touching the scale, and the CSS form is stable", () => {
  const moved = panDiagram({ scale: 2, translateX: -5, translateY: 3 }, { x: 15, y: -8 });
  assert.deepEqual(moved, { scale: 2, translateX: 10, translateY: -5 });
  assert.equal(diagramTransformCss(moved), "translate(10px, -5px) scale(2)");
});
