/**
 * 3D Gaussian Splatting PLY files (row 2716, specs/native-idol-image-to-splat-row2716.md, "Viewer"): the parser and
 * the 2D projection the Model library 3D tab draws. A file is `binary_little_endian` with one `vertex` element of
 * float properties, among them x y z, f_dc_0..2, opacity, scale_0..2 and rot_0..3 (other properties are skipped).
 */

export const SPLAT_PLY_MAX_BYTES = 128 * 1024 * 1024;
export const SPLAT_PLY_MAX_POINTS = 4 * 1024 * 1024;

export interface SplatCloud {
  readonly count: number;
  /** x, y, z per point (y up, as written). */
  readonly positions: Float32Array;
  /** Linear RGB in [0, 1] per point from the degree-0 spherical harmonics (0.5 + C0 * f_dc). */
  readonly colours: Float32Array;
  /** Opacity in [0, 1] per point (sigmoid of the stored logit). */
  readonly opacities: Float32Array;
  /** The largest of the three scales per point (exp of the stored log scales). */
  readonly radii: Float32Array;
}

const REQUIRED = ["x", "y", "z", "f_dc_0", "f_dc_1", "f_dc_2", "opacity", "scale_0", "scale_1", "scale_2"] as const;
const SH_C0 = 0.28209479177387814;

/** Parses a splat PLY; throws an Error with a plain reason for anything else. */
export function readSplatPly(bytes: Uint8Array): SplatCloud {
  if (bytes.byteLength > SPLAT_PLY_MAX_BYTES) throw new Error(`The splat file is over ${SPLAT_PLY_MAX_BYTES / 1024 / 1024} MB.`);
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, Math.min(bytes.byteLength, 8192)));
  const end = head.indexOf("end_header\n");
  if (!head.startsWith("ply\n") || end < 0) throw new Error("This is not a PLY file.");
  const lines = head.slice(0, end).split("\n").map((line) => line.trim()).filter(Boolean);
  if (!lines.includes("format binary_little_endian 1.0")) throw new Error("Only binary little-endian PLY splat files can be opened.");
  let count = -1;
  const properties: string[] = [];
  let inVertex = false;
  for (const line of lines) {
    const parts = line.split(/\s+/u);
    if (parts[0] === "element") {
      inVertex = parts[1] === "vertex";
      if (inVertex) count = Number(parts[2]);
      else if (Number(parts[2]) > 0) throw new Error("The splat file has elements other than vertices.");
    } else if (parts[0] === "property" && inVertex) {
      if (parts[1] !== "float" && parts[1] !== "float32") throw new Error(`Property ${parts.at(-1)} is not a float.`);
      properties.push(parts[2] ?? "");
    }
  }
  if (!Number.isInteger(count) || count < 1 || count > SPLAT_PLY_MAX_POINTS) throw new Error("The splat file has no usable vertex count.");
  const index = new Map(properties.map((name, position) => [name, position]));
  for (const name of REQUIRED) if (!index.has(name)) throw new Error(`The splat file has no ${name} property.`);
  const stride = properties.length * 4;
  const start = end + "end_header\n".length;
  if (bytes.byteLength < start + count * stride) throw new Error("The splat file is shorter than its header says.");
  const view = new DataView(bytes.buffer, bytes.byteOffset + start, count * stride);
  const read = (point: number, name: (typeof REQUIRED)[number]) => view.getFloat32(point * stride + index.get(name)! * 4, true);
  const positions = new Float32Array(count * 3);
  const colours = new Float32Array(count * 3);
  const opacities = new Float32Array(count);
  const radii = new Float32Array(count);
  for (let point = 0; point < count; point += 1) {
    positions[point * 3] = read(point, "x");
    positions[point * 3 + 1] = read(point, "y");
    positions[point * 3 + 2] = read(point, "z");
    for (let channel = 0; channel < 3; channel += 1) {
      const value = 0.5 + SH_C0 * read(point, `f_dc_${channel}` as (typeof REQUIRED)[number]);
      colours[point * 3 + channel] = Math.min(1, Math.max(0, value));
    }
    opacities[point] = 1 / (1 + Math.exp(-read(point, "opacity")));
    radii[point] = Math.exp(Math.max(read(point, "scale_0"), read(point, "scale_1"), read(point, "scale_2")));
  }
  return { count, positions, colours, opacities, radii };
}

export interface SplatDisc {
  readonly x: number;
  readonly y: number;
  readonly radius: number;
  readonly fill: string;
}

/**
 * Orthographic view of the cloud turned by yaw (about y) and pitch (about x), fitted to the canvas, drawn far to near.
 * At most `maxPoints` of the most opaque points are drawn so dragging stays responsive.
 */
export function projectSplats(
  cloud: SplatCloud,
  view: { width: number; height: number; yaw: number; pitch: number; maxPoints?: number },
): SplatDisc[] {
  const limit = Math.min(cloud.count, view.maxPoints ?? 60_000);
  let order = Array.from({ length: cloud.count }, (_, point) => point);
  if (limit < cloud.count) order = order.sort((a, b) => cloud.opacities[b]! - cloud.opacities[a]!).slice(0, limit);
  let extent = 1e-6;
  for (const point of order) {
    for (let axis = 0; axis < 3; axis += 1) extent = Math.max(extent, Math.abs(cloud.positions[point * 3 + axis]!));
  }
  const scale = (Math.min(view.width, view.height) / 2 / extent) * 0.9;
  const [cy, sy, cp, sp] = [Math.cos(view.yaw), Math.sin(view.yaw), Math.cos(view.pitch), Math.sin(view.pitch)];
  const projected = order.map((point) => {
    const [x, y, z] = [cloud.positions[point * 3]!, cloud.positions[point * 3 + 1]!, cloud.positions[point * 3 + 2]!];
    const rx = cy * x + sy * z;
    const rz = -sy * x + cy * z;
    const ry = cp * y - sp * rz;
    const depth = sp * y + cp * rz;
    const [r, g, b] = [0, 1, 2].map((channel) => Math.round(cloud.colours[point * 3 + channel]! * 255));
    return {
      depth,
      disc: {
        x: view.width / 2 + rx * scale,
        y: view.height / 2 - ry * scale,
        radius: Math.max(0.6, Math.min(12, cloud.radii[point]! * scale * 1.5)),
        fill: `rgba(${r}, ${g}, ${b}, ${cloud.opacities[point]!.toFixed(3)})`,
      },
    };
  });
  projected.sort((a, b) => a.depth - b.depth);
  return projected.map((entry) => entry.disc);
}
