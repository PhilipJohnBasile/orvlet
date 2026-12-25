// glTF 2.0 export of generated skeletal motion (specs/motion-generation-row1454.md, "Placed model
// runtimes and glTF export"). Pure: one embedded base64 buffer, one node per joint, one animation
// with a root translation channel and a rotation channel per joint (BVH ZXY Euler composed as
// q = qZ · qX · qY). `parseGltfMotion` reads the export back for verification.
import type { GeneratedMotion } from "./motion-generation.js";

type Quaternion = [number, number, number, number];

function axisQuaternion(axis: 0 | 1 | 2, degrees: number): Quaternion {
  const half = (degrees * Math.PI) / 360;
  const q: Quaternion = [0, 0, 0, Math.cos(half)];
  q[axis] = Math.sin(half);
  return q;
}

function multiply(a: Quaternion, b: Quaternion): Quaternion {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

/** A BVH Z, X, Y rotation (degrees) as a unit quaternion [x, y, z, w]. */
export function zxyEulerToQuaternion(zDeg: number, xDeg: number, yDeg: number): Quaternion {
  return multiply(multiply(axisQuaternion(2, zDeg), axisQuaternion(0, xDeg)), axisQuaternion(1, yDeg));
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index);
  return out;
}

const DATA_URI = "data:application/octet-stream;base64,";

/** glTF 2.0 JSON for the motion (skeleton nodes plus one animation). */
export function exportGltf(motion: GeneratedMotion): string {
  const frames = motion.frames.length;
  const joints = motion.joints;
  const times = new Float32Array(frames);
  const root = new Float32Array(frames * 3);
  const rotations = joints.map(() => new Float32Array(frames * 4));
  motion.frames.forEach((row, frame) => {
    times[frame] = frame / motion.fps;
    root.set([row[0]!, row[1]!, row[2]!], frame * 3);
    joints.forEach((_, joint) => {
      const base = 3 + joint * 3;
      rotations[joint]!.set(zxyEulerToQuaternion(row[base]!, row[base + 1]!, row[base + 2]!), frame * 4);
    });
  });
  const parts = [times, root, ...rotations];
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const buffer = new Uint8Array(total);
  const bufferViews: Array<{ buffer: 0; byteOffset: number; byteLength: number }> = [];
  let offset = 0;
  for (const part of parts) {
    buffer.set(new Uint8Array(part.buffer, part.byteOffset, part.byteLength), offset);
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: part.byteLength });
    offset += part.byteLength;
  }
  const accessors: Record<string, unknown>[] = [
    { bufferView: 0, componentType: 5126, count: frames, type: "SCALAR", min: [0], max: [times[frames - 1] ?? 0] },
    { bufferView: 1, componentType: 5126, count: frames, type: "VEC3" },
    ...joints.map((_, joint) => ({ bufferView: 2 + joint, componentType: 5126, count: frames, type: "VEC4" })),
  ];
  const indexOf = new Map(joints.map((joint, index) => [joint.name, index]));
  const nodes = joints.map((joint) => {
    const children = joints.filter((child) => child.parent === joint.name).map((child) => indexOf.get(child.name)!);
    return { name: joint.name, translation: [...joint.offset], ...(children.length > 0 ? { children } : {}) };
  });
  const rootIndex = joints.findIndex((joint) => joint.parent === null);
  const samplers = [{ input: 0, output: 1, interpolation: "LINEAR" }, ...joints.map((_, joint) => ({ input: 0, output: 2 + joint, interpolation: "LINEAR" }))];
  const channels = [
    { sampler: 0, target: { node: rootIndex, path: "translation" } },
    ...joints.map((_, joint) => ({ sampler: 1 + joint, target: { node: joint, path: "rotation" } })),
  ];
  const gltf = {
    asset: { version: "2.0", generator: `Orvlet motion export (${motion.generatedBy}: ${motion.modelName})` },
    extras: { prompt: motion.prompt, license: motion.license, fps: motion.fps, durationSeconds: frames / motion.fps },
    scene: 0,
    scenes: [{ nodes: [rootIndex] }],
    nodes,
    animations: [{ name: motion.prompt.slice(0, 120), samplers, channels }],
    buffers: [{ byteLength: total, uri: `${DATA_URI}${toBase64(buffer)}` }],
    bufferViews,
    accessors,
  };
  return `${JSON.stringify(gltf)}\n`;
}

export interface ParsedGltfMotion {
  jointNames: string[];
  parents: (string | null)[];
  offsets: number[][];
  frameCount: number;
  fps: number;
  durationSeconds: number;
  rootTranslation: number[][];
  /** Per joint, per frame quaternion [x, y, z, w]. */
  rotations: number[][][];
}

/** Read an `exportGltf` file back. Throws on anything that is not that shape. */
export function parseGltfMotion(text: string): ParsedGltfMotion {
  const gltf = JSON.parse(text) as {
    asset?: { version?: string };
    extras?: { fps?: number; durationSeconds?: number };
    nodes?: Array<{ name: string; translation?: number[]; children?: number[] }>;
    animations?: Array<{ samplers: Array<{ input: number; output: number }>; channels: Array<{ sampler: number; target: { node: number; path: string } }> }>;
    buffers?: Array<{ byteLength: number; uri: string }>;
    bufferViews?: Array<{ byteOffset: number; byteLength: number }>;
    accessors?: Array<{ bufferView: number; count: number; type: string; componentType: number }>;
  };
  if (gltf.asset?.version !== "2.0" || !gltf.nodes || !gltf.animations?.[0] || !gltf.buffers?.[0] || !gltf.bufferViews || !gltf.accessors) {
    throw new Error("Not an Orvlet glTF motion export.");
  }
  const uri = gltf.buffers[0].uri;
  if (!uri.startsWith(DATA_URI)) throw new Error("The glTF buffer is not embedded.");
  const bytes = fromBase64(uri.slice(DATA_URI.length));
  if (bytes.byteLength !== gltf.buffers[0].byteLength) throw new Error("The glTF buffer length does not match.");
  const read = (accessor: number): Float32Array => {
    const entry = gltf.accessors![accessor]!;
    const view = gltf.bufferViews![entry.bufferView]!;
    if (entry.componentType !== 5126) throw new Error("Only float accessors are expected.");
    return new Float32Array(bytes.slice(view.byteOffset, view.byteOffset + view.byteLength).buffer);
  };
  const nodes = gltf.nodes;
  const parents = nodes.map((_, index) => {
    const parent = nodes.findIndex((node) => node.children?.includes(index));
    return parent < 0 ? null : nodes[parent]!.name;
  });
  const animation = gltf.animations[0];
  const timeAccessor = animation.samplers[0]!.input;
  const frameCount = gltf.accessors[timeAccessor]!.count;
  const group = (values: Float32Array, size: number) => Array.from({ length: values.length / size }, (_, index) => Array.from(values.subarray(index * size, index * size + size)));
  let rootTranslation: number[][] = [];
  const rotations: number[][][] = nodes.map(() => []);
  for (const channel of animation.channels) {
    const output = read(animation.samplers[channel.sampler]!.output);
    if (channel.target.path === "translation") rootTranslation = group(output, 3);
    else if (channel.target.path === "rotation") rotations[channel.target.node] = group(output, 4);
  }
  const fps = gltf.extras?.fps ?? 0;
  return {
    jointNames: nodes.map((node) => node.name),
    parents,
    offsets: nodes.map((node) => node.translation ?? [0, 0, 0]),
    frameCount,
    fps,
    durationSeconds: fps > 0 ? frameCount / fps : 0,
    rootTranslation,
    rotations,
  };
}

