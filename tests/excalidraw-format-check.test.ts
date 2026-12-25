import assert from "node:assert/strict";
import test from "node:test";
import { sceneJson, editableSceneSchema } from "../packages/shared/src/editable-scene.ts";
import { checkExcalidrawFile } from "./fixtures/excalidraw-format-check.mjs";

const scene = editableSceneSchema.parse({
  type: "excalidraw",
  version: 2,
  source: "Orvlet",
  elements: [
    { id: "box", type: "rectangle", x: 1, y: 2, width: 30, height: 40, angle: 0, strokeColor: "#222222",
      backgroundColor: "#eeeeee", fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid", roughness: 0,
      opacity: 100, groupIds: ["g"], seed: 1, version: 1, versionNonce: 2, isDeleted: false,
      boundElements: null, updated: 1, link: null, locked: false, roundness: null },
    { id: "label", type: "text", x: 5, y: 6, width: 20, height: 10, angle: 0, strokeColor: "#111111",
      backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 1, strokeStyle: "solid", roughness: 0,
      opacity: 100, groupIds: ["g"], seed: 3, version: 1, versionNonce: 4, isDeleted: false,
      boundElements: null, updated: 1, link: null, locked: false, roundness: null, text: "Hi", originalText: "Hi",
      fontSize: 20, fontFamily: 2, textAlign: "left", verticalAlign: "top", containerId: null, autoResize: false,
      lineHeight: 1.25 },
  ],
  appState: { viewBackgroundColor: "#ffffff" },
  files: {},
});

test("an Orvlet editable scene export passes the independent Excalidraw format check", () => {
  assert.deepEqual(checkExcalidrawFile(sceneJson(scene)), { elements: 2, types: ["rectangle", "text"] });
});

test("the format check rejects documents Excalidraw cannot load", () => {
  const data = JSON.parse(sceneJson(scene));
  const broken = (mutate: (value: typeof data) => void) => {
    const copy = structuredClone(data);
    mutate(copy);
    return JSON.stringify(copy);
  };
  assert.throws(() => checkExcalidrawFile("<svg/>"), /not JSON/u);
  assert.throws(() => checkExcalidrawFile(broken((d) => { d.type = "scene"; })), /type/u);
  assert.throws(() => checkExcalidrawFile(broken((d) => { d.elements[1].id = "box"; })), /duplicated/u);
  assert.throws(() => checkExcalidrawFile(broken((d) => { d.elements[0].type = "hexagon"; })), /unknown/u);
  assert.throws(() => checkExcalidrawFile(broken((d) => { delete d.elements[1].text; })), /text/u);
  assert.throws(() => checkExcalidrawFile(broken((d) => { d.elements[0].strokeColor = "red"; })), /color/u);
  assert.throws(() => checkExcalidrawFile(broken((d) => { d.elements[1].containerId = "missing"; })), /containerId/u);
});
