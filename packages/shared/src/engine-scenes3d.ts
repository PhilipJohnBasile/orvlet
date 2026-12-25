/**
 * The 3D panel (specs/orvlet-engine-row567-3d-generation.md, "3D panel"): the renderer ↔ Main
 * operations for primitive-scene generation through the Orvlet Engine's `POST /v1/3d/generations`,
 * the engine's scene file names, and a bounded, pure GLB reader the panel's viewer draws from.
 * The engine's token never appears in any of these shapes.
 */
import { z } from "zod";

export const ENGINE_SCENE3D_MAX_PROMPT_CHARS = 4000;
/** The engine's scene file names (`Row5673DOutputStore`): the only files the 3D panel may read or act on. */
export const ENGINE_SCENE3D_ID_PATTERN = /^scene-\d{8}-\d{6}-[0-9a-f]{8}\.glb$/u;
/** A scene the panel reads (the engine writes at most 24 low-poly primitives, far below this). */
export const ENGINE_SCENE3D_MAX_GLB_BYTES = 8 * 1024 * 1024;

const sceneIdSchema = z.string().regex(ENGINE_SCENE3D_ID_PATTERN);

export const engineScene3dRequestSchema = z.discriminatedUnion("action", [
  /** Chat models the engine lists with the `3d_generation` capability. Starts the engine. */
  z.object({ action: z.literal("models") }).strict(),
  z
    .object({
      action: z.literal("generate"),
      model: z.string().trim().min(1).max(256),
      prompt: z.string().trim().min(1).max(ENGINE_SCENE3D_MAX_PROMPT_CHARS),
    })
    .strict(),
  z.object({ action: z.literal("list") }).strict(),
  z.object({ action: z.literal("read"), id: sceneIdSchema }).strict(),
  z.object({ action: z.literal("reveal"), id: sceneIdSchema }).strict(),
]);
export type EngineScene3dRequest = z.infer<typeof engineScene3dRequestSchema>;

export interface EngineScene3dEntry {
  id: string;
  bytes: number;
  createdAt: number;
  /** Known only for scenes generated in this app session. */
  model?: string;
  prompt?: string;
  seconds?: number;
}

export type EngineScene3dResult =
  | { ok: true; action: "models"; models: string[] }
  | { ok: true; action: "generate"; scene: EngineScene3dEntry }
  | { ok: true; action: "list"; scenes: EngineScene3dEntry[] }
  | { ok: true; action: "read"; id: string; glbBase64: string }
  | { ok: true; action: "reveal" }
  | { ok: false; message: string };

/** One triangle mesh of a GLB scene, in scene coordinates (node translation and scale applied). */
export interface Scene3dMesh {
  name: string;
  /** x, y, z per vertex. */
  positions: Float32Array;
  indices: Uint32Array;
  /** Linear RGBA base color, 0–1. */
  color: [number, number, number, number];
}

export interface Scene3dDocument {
  title: string;
  meshes: Scene3dMesh[];
  vertexCount: number;
  triangleCount: number;
}

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;
const MAX_MESHES = 256;
const MAX_VERTICES = 500_000;

const gltfSchema = z
  .object({
    asset: z.object({ version: z.literal("2.0") }).passthrough(),
    scene: z.number().int().nonnegative().optional(),
    scenes: z.array(z.object({ name: z.string().max(200).optional(), nodes: z.array(z.number().int().nonnegative()).max(MAX_MESHES).optional() }).passthrough()).max(4).optional(),
    nodes: z
      .array(
        z
          .object({
            name: z.string().max(200).optional(),
            mesh: z.number().int().nonnegative().optional(),
            translation: z.array(z.number().finite()).length(3).optional(),
            scale: z.array(z.number().finite()).length(3).optional(),
          })
          .passthrough(),
      )
      .max(MAX_MESHES)
      .optional(),
    meshes: z
      .array(
        z
          .object({
            primitives: z
              .array(
                z
                  .object({
                    attributes: z.object({ POSITION: z.number().int().nonnegative() }).passthrough(),
                    indices: z.number().int().nonnegative().optional(),
                    material: z.number().int().nonnegative().optional(),
                    mode: z.number().int().optional(),
                  })
                  .passthrough(),
              )
              .min(1)
              .max(8),
          })
          .passthrough(),
      )
      .max(MAX_MESHES),
    materials: z
      .array(
        z
          .object({
            pbrMetallicRoughness: z
              .object({ baseColorFactor: z.array(z.number().finite()).length(4).optional() })
              .passthrough()
              .optional(),
          })
          .passthrough(),
      )
      .max(MAX_MESHES)
      .optional(),
    accessors: z.array(
      z
        .object({
          bufferView: z.number().int().nonnegative(),
          byteOffset: z.number().int().nonnegative().optional(),
          componentType: z.number().int(),
          count: z.number().int().nonnegative().max(MAX_VERTICES),
          type: z.string(),
        })
        .passthrough(),
    ),
    bufferViews: z.array(
      z
        .object({
          buffer: z.literal(0),
          byteOffset: z.number().int().nonnegative().optional(),
          byteLength: z.number().int().nonnegative(),
        })
        .passthrough(),
    ),
    buffers: z.array(z.object({ byteLength: z.number().int().nonnegative() }).passthrough()).length(1),
  })
  .passthrough();

/**
 * Reads a self-contained glTF 2.0 binary into triangle meshes for drawing. Refuses external
 * buffers, URIs, out-of-range views and non-triangle primitives; throws an Error with a plain reason.
 */
export function readGlbScene(bytes: Uint8Array): Scene3dDocument {
  if (bytes.byteLength < 20 || bytes.byteLength > ENGINE_SCENE3D_MAX_GLB_BYTES) throw new Error("The scene file has an invalid size.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== GLB_MAGIC || view.getUint32(4, true) !== 2) throw new Error("The file is not a glTF 2.0 binary.");
  if (view.getUint32(8, true) !== bytes.byteLength) throw new Error("The GLB length does not match the file.");
  let offset = 12;
  let json: unknown;
  let bin: Uint8Array | undefined;
  while (offset + 8 <= bytes.byteLength) {
    const length = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    const start = offset + 8;
    if (length % 4 !== 0 || start + length > bytes.byteLength) throw new Error("A GLB chunk is out of bounds.");
    const chunk = bytes.subarray(start, start + length);
    if (type === CHUNK_JSON && json === undefined) json = JSON.parse(new TextDecoder().decode(chunk));
    else if (type === CHUNK_BIN && bin === undefined) bin = chunk;
    offset = start + length;
  }
  const parsed = gltfSchema.safeParse(json);
  if (!parsed.success || !bin) throw new Error("The GLB has no readable scene description or binary chunk.");
  const gltf = parsed.data;
  // Self-contained only: an external buffer, image or any URI is refused, never fetched.
  if (JSON.stringify(json).includes('"uri"')) throw new Error("The GLB refers to an external file.");
  if (gltf.buffers[0]!.byteLength > bin.byteLength) throw new Error("The GLB buffer is larger than its binary chunk.");
  const binView = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);

  const accessorData = (index: number, expect: "VEC3" | "SCALAR") => {
    const accessor = gltf.accessors[index];
    if (!accessor || accessor.type !== expect) throw new Error("A GLB accessor is missing or has the wrong type.");
    const bufferView = gltf.bufferViews[accessor.bufferView];
    if (!bufferView) throw new Error("A GLB buffer view is missing.");
    const components = expect === "VEC3" ? 3 : 1;
    const size = accessor.componentType === 5126 || accessor.componentType === 5125 ? 4 : accessor.componentType === 5123 ? 2 : 0;
    if (size === 0) throw new Error("A GLB accessor uses an unsupported component type.");
    const start = (bufferView.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
    const end = start + accessor.count * components * size;
    if (end > (bufferView.byteOffset ?? 0) + bufferView.byteLength || end > bin.byteLength) throw new Error("A GLB accessor reads past its buffer view.");
    return { accessor, start, components, size };
  };

  const meshes: Scene3dMesh[] = [];
  let vertexCount = 0;
  let triangleCount = 0;
  const sceneIndex = gltf.scene ?? 0;
  const nodeIndices = gltf.scenes?.[sceneIndex]?.nodes ?? (gltf.nodes ?? []).map((_, index) => index);
  for (const nodeIndex of nodeIndices) {
    const node = gltf.nodes?.[nodeIndex];
    if (!node || node.mesh === undefined) continue;
    const mesh = gltf.meshes[node.mesh];
    if (!mesh) throw new Error("A GLB node names a missing mesh.");
    const t = node.translation ?? [0, 0, 0];
    const s = node.scale ?? [1, 1, 1];
    for (const primitive of mesh.primitives) {
      if ((primitive.mode ?? 4) !== 4) throw new Error("Only triangle meshes are supported.");
      const pos = accessorData(primitive.attributes.POSITION, "VEC3");
      if (pos.accessor.componentType !== 5126) throw new Error("GLB positions must be 32-bit floats.");
      const count = pos.accessor.count;
      vertexCount += count;
      if (vertexCount > MAX_VERTICES || meshes.length >= MAX_MESHES) throw new Error("The scene is too large to show.");
      const positions = new Float32Array(count * 3);
      for (let i = 0; i < count; i += 1) {
        for (let axis = 0; axis < 3; axis += 1) {
          positions[i * 3 + axis] = binView.getFloat32(pos.start + (i * 3 + axis) * 4, true) * s[axis]! + t[axis]!;
        }
      }
      let indices: Uint32Array;
      if (primitive.indices !== undefined) {
        const idx = accessorData(primitive.indices, "SCALAR");
        indices = new Uint32Array(idx.accessor.count);
        for (let i = 0; i < idx.accessor.count; i += 1) {
          const value = idx.size === 2 ? binView.getUint16(idx.start + i * 2, true) : binView.getUint32(idx.start + i * 4, true);
          if (value >= count) throw new Error("A GLB index points past its vertices.");
          indices[i] = value;
        }
      } else {
        indices = Uint32Array.from({ length: count }, (_, i) => i);
      }
      if (indices.length % 3 !== 0) throw new Error("A GLB triangle list is incomplete.");
      triangleCount += indices.length / 3;
      const factor = primitive.material !== undefined ? gltf.materials?.[primitive.material]?.pbrMetallicRoughness?.baseColorFactor : undefined;
      const color = (factor ?? [0.8, 0.8, 0.8, 1]).map((value) => Math.min(1, Math.max(0, value))) as [number, number, number, number];
      meshes.push({ name: node.name ?? `mesh ${meshes.length + 1}`, positions, indices, color });
    }
  }
  if (meshes.length === 0) throw new Error("The scene has no meshes.");
  return { title: gltf.scenes?.[sceneIndex]?.name ?? "Scene", meshes, vertexCount, triangleCount };
}

/** One projected, depth-sorted, flat-shaded triangle for a 2D canvas. */
export interface Scene3dProjectedTriangle {
  points: [number, number, number, number, number, number];
  depth: number;
  /** CSS rgb() color with Lambert shading applied. */
  fill: string;
}

/**
 * Projects a scene for a `width`×`height` canvas, orbiting the camera by `yaw`/`pitch` radians around
 * the scene's bounding center (painter's algorithm, back faces culled). Pure; no DOM.
 */
export function projectScene3d(
  scene: Scene3dDocument,
  options: { width: number; height: number; yaw: number; pitch: number },
): Scene3dProjectedTriangle[] {
  let min = [Infinity, Infinity, Infinity];
  let max = [-Infinity, -Infinity, -Infinity];
  for (const mesh of scene.meshes) {
    for (let i = 0; i < mesh.positions.length; i += 3) {
      for (let axis = 0; axis < 3; axis += 1) {
        const value = mesh.positions[i + axis]!;
        if (value < min[axis]!) min[axis] = value;
        if (value > max[axis]!) max[axis] = value;
      }
    }
  }
  if (!Number.isFinite(min[0]!)) {
    min = [0, 0, 0];
    max = [0, 0, 0];
  }
  const center = [0, 1, 2].map((axis) => (min[axis]! + max[axis]!) / 2);
  const radius = Math.max(0.5, Math.hypot(max[0]! - min[0]!, max[1]! - min[1]!, max[2]! - min[2]!) / 2);
  const cy = Math.cos(options.yaw);
  const sy = Math.sin(options.yaw);
  const cp = Math.cos(options.pitch);
  const sp = Math.sin(options.pitch);
  const distance = radius * 3;
  const focal = Math.min(options.width, options.height) * 1.2;
  const light = normalize([0.4, 0.8, 0.6]);
  const toCamera = (x: number, y: number, z: number): [number, number, number] => {
    const dx = x - center[0]!;
    const dy = y - center[1]!;
    const dz = z - center[2]!;
    const rx = cy * dx + sy * dz;
    const rz = -sy * dx + cy * dz;
    const ry = cp * dy - sp * rz;
    const rz2 = sp * dy + cp * rz;
    // Camera on the +z side looking toward -z (glTF is right-handed, +y up).
    return [rx, ry, distance - rz2];
  };
  const triangles: Scene3dProjectedTriangle[] = [];
  for (const mesh of scene.meshes) {
    for (let i = 0; i + 2 < mesh.indices.length; i += 3) {
      const corners = [0, 1, 2].map((k) => {
        const v = mesh.indices[i + k]! * 3;
        return toCamera(mesh.positions[v]!, mesh.positions[v + 1]!, mesh.positions[v + 2]!);
      }) as [[number, number, number], [number, number, number], [number, number, number]];
      if (corners.some((c) => c[2] <= 0.01)) continue;
      const normal = normalize(cross(sub(corners[1], corners[0]), sub(corners[2], corners[0])));
      // The view mirrors z, so a counter-clockwise (front) face's computed normal points away from the eye.
      const centroid = [0, 1, 2].map((axis) => (corners[0][axis]! + corners[1][axis]! + corners[2][axis]!) / 3) as [number, number, number];
      if (dot(normal, centroid) <= 0) continue;
      const shade = 0.35 + 0.65 * Math.abs(dot(normal, light));
      const points = corners.flatMap((c) => [options.width / 2 + (c[0] / c[2]) * focal, options.height / 2 - (c[1] / c[2]) * focal]) as Scene3dProjectedTriangle["points"];
      const channel = (value: number) => Math.round(255 * Math.pow(Math.min(1, value * shade), 1 / 2.2));
      triangles.push({ points, depth: centroid[2], fill: `rgb(${channel(mesh.color[0])}, ${channel(mesh.color[1])}, ${channel(mesh.color[2])})` });
    }
  }
  return triangles.sort((a, b) => b.depth - a.depth);
}

function sub(a: [number, number, number], b: [number, number, number]): [number, number, number] {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}
function cross(a: [number, number, number], b: [number, number, number]): [number, number, number] {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function dot(a: readonly number[], b: readonly number[]): number {
  return a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
}
function normalize(v: readonly number[]): [number, number, number] {
  const length = Math.hypot(v[0]!, v[1]!, v[2]!) || 1;
  return [v[0]! / length, v[1]! / length, v[2]! / length];
}
