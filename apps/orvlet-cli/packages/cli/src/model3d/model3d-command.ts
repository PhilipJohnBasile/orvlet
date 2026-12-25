// `orvlet model3d` (specs/image-to-3d.md): one object photo to a textured GLB through a local runner
// (TRELLIS.2 / Pixal3D class). The command validates the photo and the produced GLB; it never
// downloads a model or sends the photo anywhere.
import { spawn } from "node:child_process";
import { readFile, rename, rm, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { RunContext } from "@orvlet/shared-types";
import type { RunDependencies } from "../cli-types.js";

export class Model3dError extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
  }
}

export const DETAIL_RESOLUTION = { low: 512, medium: 1024, high: 1536 } as const;
const USAGE = `Usage:
  orvlet model3d generate --image <photo.png> --runner <exe> --detail low|medium|high --out <model.glb> [--seed <n>] [--json]
  orvlet model3d inspect <model.glb> [--json]
The runner is called as: <exe> --image <png> --resolution <512|1024|1536> --seed <n> --out <glb>. The image should have a
transparent background (alpha is the subject). Export is GLB (glTF 2.0, PBR textures) for Blender and game engines.`;

export interface GlbReport {
  readonly bytes: number;
  readonly meshes: number;
  readonly triangles: number;
  readonly vertices: number;
  readonly materials: number;
  readonly textures: number;
  readonly images: number;
}

/** Reads a GLB header and its JSON chunk and counts what a game engine would import. Throws on anything that is not a valid GLB 2.0. */
export function inspectGlb(bytes: Buffer): GlbReport {
  if (bytes.length < 20 || bytes.toString("latin1", 0, 4) !== "glTF") throw new Model3dError("Not a GLB file (missing glTF magic).");
  if (bytes.readUInt32LE(4) !== 2) throw new Model3dError("Only glTF 2.0 GLB is supported.");
  if (bytes.readUInt32LE(8) !== bytes.length) throw new Model3dError("GLB length field does not match the file size.");
  const jsonLength = bytes.readUInt32LE(12);
  if (bytes.readUInt32LE(16) !== 0x4e4f534a) throw new Model3dError("The first GLB chunk is not JSON.");
  let doc: {
    meshes?: { primitives?: { attributes?: { POSITION?: number }; indices?: number }[] }[];
    accessors?: { count?: number }[];
    materials?: unknown[];
    textures?: unknown[];
    images?: unknown[];
  };
  try {
    doc = JSON.parse(bytes.toString("utf8", 20, 20 + jsonLength)) as typeof doc;
  } catch {
    throw new Model3dError("The GLB JSON chunk is not valid JSON.");
  }
  let triangles = 0;
  let vertices = 0;
  for (const mesh of doc.meshes ?? []) {
    for (const primitive of mesh.primitives ?? []) {
      const positions = doc.accessors?.[primitive.attributes?.POSITION ?? -1]?.count ?? 0;
      const indices = primitive.indices === undefined ? positions : (doc.accessors?.[primitive.indices]?.count ?? 0);
      vertices += positions;
      triangles += Math.floor(indices / 3);
    }
  }
  return { bytes: bytes.length, meshes: doc.meshes?.length ?? 0, triangles, vertices, materials: doc.materials?.length ?? 0, textures: doc.textures?.length ?? 0, images: doc.images?.length ?? 0 };
}

function run(command: string, args: string[], timeoutMs: number): Promise<{ code: number; stderr: string }> {
  return new Promise((done, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr = (stderr + chunk.toString()).slice(-4000)));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Model3dError(`Could not start ${command}: ${error.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code: code ?? 1, stderr });
    });
  });
}

export async function runModel3dCommand(ctx: RunContext, argv: readonly string[], deps: RunDependencies): Promise<number> {
  const cwd = (deps.cwd ?? process.cwd)();
  const print = (text: string): void => void ctx.stdout.write(`${text}\n`);
  try {
    const { values, positionals } = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: { image: { type: "string" }, runner: { type: "string" }, detail: { type: "string" }, out: { type: "string" }, seed: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
    });
    const [sub, file] = positionals;
    if (values.help || sub === undefined) {
      print(USAGE);
      return 0;
    }
    if (sub === "inspect") {
      if (!file) throw new Model3dError("inspect needs a .glb file.", 2);
      const report = inspectGlb(await readFile(resolve(cwd, file)));
      print(values.json ? JSON.stringify(report) : `${report.meshes} mesh(es), ${report.triangles} triangles, ${report.materials} material(s), ${report.textures} texture(s), ${report.bytes} bytes`);
      return 0;
    }
    if (sub !== "generate") throw new Model3dError(`Unknown model3d subcommand: ${sub}`, 2);
    const image = resolve(cwd, values.image ?? "");
    const header = await readFile(image).catch(() => null);
    if (!header || header.length < 8 || header.toString("latin1", 1, 4) !== "PNG") throw new Model3dError("--image must be an existing PNG (transparent background recommended).", 2);
    const detail = (values.detail ?? "medium") as keyof typeof DETAIL_RESOLUTION;
    if (!(detail in DETAIL_RESOLUTION)) throw new Model3dError("--detail must be low, medium or high.", 2);
    if (!values.runner) throw new Model3dError("--runner is required: no model is bundled or downloaded.", 2);
    const out = resolve(cwd, values.out ?? "");
    if (!out.endsWith(".glb")) throw new Model3dError("--out must name a .glb file.", 2);
    if (await stat(out).catch(() => null)) throw new Model3dError(`${out} already exists; choose another --out.`);
    const part = `${out}.part`;
    const started = Date.now();
    const result = await run(values.runner, ["--image", image, "--resolution", String(DETAIL_RESOLUTION[detail]), "--seed", values.seed ?? "0", "--out", part], 3_600_000);
    if (result.code !== 0) {
      await rm(part, { force: true });
      throw new Model3dError(`The runner failed (exit ${result.code}): ${result.stderr.slice(-400)}`);
    }
    let report: GlbReport;
    try {
      report = inspectGlb(await readFile(part));
      if (report.triangles === 0) throw new Model3dError("The runner wrote a GLB with no triangles.");
    } catch (error) {
      await rm(part, { force: true });
      throw error;
    }
    await rename(part, out);
    const summary = { out, detail, resolution: DETAIL_RESOLUTION[detail], seconds: (Date.now() - started) / 1000, ...report };
    print(values.json ? JSON.stringify(summary) : `Wrote ${out}: ${report.triangles} triangles, ${report.textures} texture(s).`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.stderr.write(`${message}\n${error instanceof Model3dError && error.exitCode !== 2 ? "" : `\n${USAGE}\n`}`);
    return error instanceof Model3dError ? error.exitCode : 2;
  }
}
