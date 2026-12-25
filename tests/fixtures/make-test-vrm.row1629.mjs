// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// A small VRM 1.0 test character for row 1629 (specs/voice-avatar.md, "VRM 3D character from disk"),
// generated here so its licence is clear: original geometry written by this script, released with
// the repository (Apache-2.0); nothing is downloaded. It has the VRM 1.0 required humanoid bones, a
// head mesh on the head bone (skin, plus a dark mouth and eyes) with morph targets for the visemes Orvlet drives (aa, ih, ou), the
// emotions (happy, sad, surprised, relaxed) and blink, a body box and VRM meta.
//
//   node tests/fixtures/make-test-vrm.row1629.mjs <out.vrm>
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const HEAD_RADIUS = 0.1;

function sphere(rings = 12, segments = 16, shape = { c: [0, 0.09, 0], r: [HEAD_RADIUS, HEAD_RADIUS * 1.15, HEAD_RADIUS] }) {
  const positions = [];
  const normals = [];
  for (let ring = 0; ring <= rings; ring += 1) {
    const theta = (ring / rings) * Math.PI;
    for (let segment = 0; segment <= segments; segment += 1) {
      const phi = (segment / segments) * Math.PI * 2;
      const n = [Math.sin(theta) * Math.sin(phi), Math.cos(theta), Math.sin(theta) * Math.cos(phi)];
      normals.push(...n);
      positions.push(n[0] * shape.r[0] + shape.c[0], n[1] * shape.r[1] + shape.c[1], n[2] * shape.r[2] + shape.c[2]);
    }
  }
  const indices = [];
  for (let ring = 0; ring < rings; ring += 1) {
    for (let segment = 0; segment < segments; segment += 1) {
      const a = ring * (segments + 1) + segment;
      const b = a + segments + 1;
      indices.push(a, b, a + 1, b, b + 1, a + 1);
    }
  }
  return { positions, normals, indices };
}

function box(cx, cy, cz, sx, sy, sz) {
  const positions = [];
  const normals = [];
  const indices = [];
  const faces = [
    [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
    [[-1, 0, 0], [0, 1, 0], [0, 0, -1]],
    [[0, 1, 0], [0, 0, 1], [1, 0, 0]],
    [[0, -1, 0], [0, 0, -1], [1, 0, 0]],
    [[0, 0, 1], [1, 0, 0], [0, 1, 0]],
    [[0, 0, -1], [-1, 0, 0], [0, 1, 0]],
  ];
  for (const [n, u, v] of faces) {
    const base = positions.length / 3;
    for (const [du, dv] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      positions.push(
        cx + (n[0] + u[0] * du + v[0] * dv) * sx,
        cy + (n[1] + u[1] * du + v[1] * dv) * sy,
        cz + (n[2] + u[2] * du + v[2] * dv) * sz,
      );
      normals.push(...n);
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return { positions, normals, indices };
}

/** Morph displacement per head vertex for one target. */
function morph(positions, name) {
  const out = Array.from({ length: positions.length }, () => 0);
  for (let i = 0; i < positions.length; i += 3) {
    const [x, y, z] = [positions[i], positions[i + 1] - 0.09, positions[i + 2]];
    const front = z > HEAD_RADIUS * 0.55;
    const mouth = front && y < -0.02 && y > -0.075 && Math.abs(x) < 0.05;
    const eyes = front && y > 0.005 && y < 0.04 && Math.abs(x) > 0.015 && Math.abs(x) < 0.06;
    const brows = front && y >= 0.04 && y < 0.07 && Math.abs(x) < 0.07;
    const set = (dx, dy, dz) => {
      out[i] = dx;
      out[i + 1] = dy;
      out[i + 2] = dz;
    };
    switch (name) {
      case "aa":
        if (mouth && y < -0.045) set(0, -0.03, -0.01);
        break;
      case "ih":
        if (mouth) set(Math.sign(x) * 0.02, 0, -0.005);
        break;
      case "ou":
        if (mouth) set(-x * 0.5, 0, 0.02);
        break;
      case "happy":
        if (mouth && Math.abs(x) > 0.025) set(0, 0.015, 0);
        if (eyes) set(0, -0.006, 0);
        break;
      case "sad":
        if (mouth && Math.abs(x) > 0.025) set(0, -0.015, 0);
        if (brows) set(0, Math.abs(x) < 0.03 ? 0.01 : -0.005, 0);
        break;
      case "surprised":
        if (brows) set(0, 0.015, 0);
        if (mouth && y < -0.045) set(0, -0.02, 0);
        break;
      case "relaxed":
        if (eyes) set(0, -0.004, 0);
        break;
      case "blink":
        if (eyes) set(0, -0.012, -0.004);
        break;
      default:
        break;
    }
  }
  return out;
}

/** Morph displacement for the mouth and eye parts (relative to each part's centre). */
function partMorph(positions, name, part) {
  const out = Array.from({ length: positions.length }, () => 0);
  let cx = 0;
  let cy = 0;
  const count = positions.length / 3;
  for (let i = 0; i < positions.length; i += 3) {
    cx += positions[i] / count;
    cy += positions[i + 1] / count;
  }
  for (let i = 0; i < positions.length; i += 3) {
    const dx = positions[i] - cx;
    const dy = positions[i + 1] - cy;
    let move = [0, 0, 0];
    if (part === "mouth") {
      if (name === "aa") move = [0, dy * 4, 0];
      else if (name === "ih") move = [dx * 0.5, dy * 1.5, 0];
      else if (name === "ou") move = [-dx * 0.55, dy * 3, 0.004];
      else if (name === "happy") move = [0, Math.abs(dx) * 0.4, 0];
      else if (name === "sad") move = [0, -Math.abs(dx) * 0.4, 0];
      else if (name === "surprised") move = [-dx * 0.3, dy * 3, 0];
    } else if (part === "eye") {
      if (name === "blink") move = [0, -dy * 0.9, 0];
      else if (name === "happy") move = [0, -dy * 0.5, 0];
      else if (name === "surprised") move = [dx * 0.2, dy * 0.3, 0];
      else if (name === "relaxed") move = [0, -dy * 0.35, 0];
    }
    out[i] = move[0];
    out[i + 1] = move[1];
    out[i + 2] = move[2];
  }
  return out;
}

export function makeTestVrm() {
  const head = sphere();
  // Dark mouth and eyes on the face, so a rendered frame shows the visemes and blinks.
  const mouthPart = sphere(8, 12, { c: [0, 0.045, 0.098], r: [0.03, 0.006, 0.006] });
  const leftEye = sphere(6, 10, { c: [0.035, 0.11, 0.093], r: [0.011, 0.013, 0.006] });
  const rightEye = sphere(6, 10, { c: [-0.035, 0.11, 0.093], r: [0.011, 0.013, 0.006] });
  const body = box(0, 0, 0, 0.12, 0.2, 0.07);
  const targets = ["aa", "ih", "ou", "happy", "sad", "surprised", "relaxed", "blink"];
  const chunks = [];
  const bufferViews = [];
  const accessors = [];
  let offset = 0;
  const add = (array, type, componentType, target, count, extra = {}) => {
    const bytes = componentType === 5126 ? new Float32Array(array) : new Uint16Array(array);
    const raw = new Uint8Array(bytes.buffer);
    const padded = new Uint8Array(Math.ceil(raw.byteLength / 4) * 4);
    padded.set(raw);
    chunks.push(padded);
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: raw.byteLength, ...(target ? { target } : {}) });
    offset += padded.byteLength;
    accessors.push({ bufferView: bufferViews.length - 1, componentType, count, type, ...extra });
    return accessors.length - 1;
  };
  const bounds = (positions) => {
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < positions.length; i += 3) for (let k = 0; k < 3; k += 1) {
      min[k] = Math.min(min[k], positions[i + k]);
      max[k] = Math.max(max[k], positions[i + k]);
    }
    return { min, max };
  };
  const primitive = (geometry, material, morphs = [], part = null) => {
    const count = geometry.positions.length / 3;
    const position = add(geometry.positions, "VEC3", 5126, 34962, count, bounds(geometry.positions));
    const normal = add(geometry.normals, "VEC3", 5126, 34962, count);
    const indices = add(geometry.indices, "SCALAR", 5123, 34963, geometry.indices.length);
    const morphTargets = morphs.map((name) => {
      const delta = part ? partMorph(geometry.positions, name, part) : morph(geometry.positions, name);
      return { POSITION: add(delta, "VEC3", 5126, 34962, count, bounds(delta)) };
    });
    return { attributes: { POSITION: position, NORMAL: normal }, indices, material, ...(morphTargets.length ? { targets: morphTargets } : {}) };
  };
  const meshes = [
    { name: "Head", primitives: [primitive(head, 0, targets), primitive(mouthPart, 2, targets, "mouth"), primitive(leftEye, 2, targets, "eye"), primitive(rightEye, 2, targets, "eye")], weights: targets.map(() => 0), extras: { targetNames: targets } },
    { name: "Body", primitives: [primitive(body, 1)] },
  ];
  // Bones: name, parent index, local translation.
  const bones = [
    ["hips", null, [0, 0.95, 0]],
    ["spine", 0, [0, 0.1, 0]],
    ["chest", 1, [0, 0.15, 0]],
    ["neck", 2, [0, 0.2, 0]],
    ["head", 3, [0, 0.08, 0]],
    ["leftUpperLeg", 0, [0.08, -0.05, 0]],
    ["leftLowerLeg", 5, [0, -0.42, 0]],
    ["leftFoot", 6, [0, -0.42, 0]],
    ["rightUpperLeg", 0, [-0.08, -0.05, 0]],
    ["rightLowerLeg", 8, [0, -0.42, 0]],
    ["rightFoot", 9, [0, -0.42, 0]],
    ["leftUpperArm", 2, [0.16, 0.15, 0]],
    ["leftLowerArm", 11, [0.25, 0, 0]],
    ["leftHand", 12, [0.24, 0, 0]],
    ["rightUpperArm", 2, [-0.16, 0.15, 0]],
    ["rightLowerArm", 14, [-0.25, 0, 0]],
    ["rightHand", 15, [-0.24, 0, 0]],
  ];
  const nodes = bones.map(([name, , translation]) => ({ name, translation }));
  bones.forEach(([, parent], index) => {
    if (parent !== null) (nodes[parent].children ??= []).push(index);
  });
  const headMeshNode = nodes.push({ name: "HeadMesh", mesh: 0 }) - 1;
  (nodes[4].children ??= []).push(headMeshNode);
  const bodyMeshNode = nodes.push({ name: "BodyMesh", mesh: 1, translation: [0, 0.1, 0] }) - 1;
  (nodes[1].children ??= []).push(bodyMeshNode);
  const preset = Object.fromEntries(
    targets.map((name, index) => [name, { morphTargetBinds: [{ node: headMeshNode, index, weight: 1 }], ...(name === "blink" ? { overrideBlink: "none" } : {}) }]),
  );
  preset.neutral = { morphTargetBinds: [] };
  const json = {
    asset: { version: "2.0", generator: "Orvlet tests/fixtures/make-test-vrm.row1629.mjs" },
    extensionsUsed: ["VRMC_vrm"],
    extensions: {
      VRMC_vrm: {
        specVersion: "1.0",
        meta: {
          name: "Orvlet test character",
          version: "1",
          authors: ["Orvlet contributors"],
          copyrightInformation: "Generated by Orvlet's test fixture script; Apache-2.0 with the repository.",
          licenseUrl: "https://vrm.dev/licenses/1.0/",
          otherLicenseUrl: "https://www.apache.org/licenses/LICENSE-2.0",
          avatarPermission: "everyone",
          commercialUsage: "corporation",
          allowExcessivelyViolentUsage: false,
          allowExcessivelySexualUsage: false,
          allowPoliticalOrReligiousUsage: false,
          allowAntisocialOrHateUsage: false,
          creditNotation: "unnecessary",
          allowRedistribution: true,
          modification: "allowModificationRedistribution",
        },
        humanoid: { humanBones: Object.fromEntries(bones.map(([name], index) => [name, { node: index }])) },
        expressions: { preset },
      },
    },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes,
    meshes,
    materials: [
      { name: "Skin", pbrMetallicRoughness: { baseColorFactor: [0.96, 0.8, 0.68, 1], metallicFactor: 0, roughnessFactor: 0.8 } },
      { name: "Shirt", pbrMetallicRoughness: { baseColorFactor: [0.25, 0.4, 0.75, 1], metallicFactor: 0, roughnessFactor: 0.9 } },
      { name: "Features", pbrMetallicRoughness: { baseColorFactor: [0.15, 0.08, 0.08, 1], metallicFactor: 0, roughnessFactor: 0.7 } },
    ],
    accessors,
    bufferViews,
    buffers: [{ byteLength: offset }],
  };
  let jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonPadded = new Uint8Array(Math.ceil(jsonBytes.byteLength / 4) * 4).fill(0x20);
  jsonPadded.set(jsonBytes);
  jsonBytes = jsonPadded;
  const bin = new Uint8Array(offset);
  let at = 0;
  for (const chunk of chunks) {
    bin.set(chunk, at);
    at += chunk.byteLength;
  }
  const total = 12 + 8 + jsonBytes.byteLength + 8 + bin.byteLength;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, jsonBytes.byteLength, true);
  view.setUint32(16, 0x4e4f534a, true);
  out.set(jsonBytes, 20);
  const binAt = 20 + jsonBytes.byteLength;
  view.setUint32(binAt, bin.byteLength, true);
  view.setUint32(binAt + 4, 0x004e4942, true);
  out.set(bin, binAt + 8);
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const path = process.argv[2];
  if (!path) throw new Error("Usage: node tests/fixtures/make-test-vrm.row1629.mjs <out.vrm>");
  writeFileSync(path, makeTestVrm());
}
