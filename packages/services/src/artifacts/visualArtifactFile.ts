// "Save as artifact" for an inline chart or diagram (specs/artifacts.md, "Keeping an inline
// visual", row 1850): the SVG or HTML the user chose is written once, exclusively, under
// `<workspace>/artifacts/` and then captured like any artifact file, so it has versions.
import { lstat, mkdir, readdir, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join, sep } from "node:path";
import { ARTIFACT_LIMITS } from "@orvlet/shared/artifacts";

export const VISUAL_ARTIFACT_FOLDER = "artifacts";
const MAX_ATTEMPTS = 50;

export type VisualArtifactFormat = "svg" | "html";

function isInside(root: string, candidate: string): boolean {
  return candidate.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/** A readable, portable file stem from a chart title. */
export function visualArtifactStem(title: unknown): string {
  const stem = (typeof title === "string" ? title : "")
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N} _-]+/gu, "")
    .trim()
    .replace(/\s+/gu, "-")
    .slice(0, 60)
    .replace(/^[.-]+/u, "");
  return stem || "visual";
}

export function validateVisualArtifactContent(format: unknown, content: unknown): { format: VisualArtifactFormat; content: string } {
  if (format !== "svg" && format !== "html") throw new Error("A visual is saved as SVG or HTML.");
  if (typeof content !== "string" || content.trim().length === 0) throw new Error("The visual is empty.");
  if (Buffer.byteLength(content, "utf8") > ARTIFACT_LIMITS.entryMaxBytes) throw new Error("The visual is larger than 5 MiB.");
  if (format === "svg" && !/<svg[\s>]/iu.test(content)) throw new Error("The visual is not an SVG image.");
  if (format === "html" && !/<html[\s>]|<!doctype html/iu.test(content)) throw new Error("The visual is not an HTML page.");
  return { format, content };
}

export async function createVisualArtifactFile(input: {
  workspacePath: unknown;
  title: unknown;
  format: unknown;
  content: unknown;
}): Promise<string> {
  const { format, content } = validateVisualArtifactContent(input.format, input.content);
  if (typeof input.workspacePath !== "string" || !isAbsolute(input.workspacePath)) {
    throw new Error("Saving an artifact needs a project folder.");
  }
  const rootInfo = await lstat(input.workspacePath).catch(() => null);
  if (!rootInfo?.isDirectory()) throw new Error(`The folder ${input.workspacePath} does not exist.`);
  const root = await realpath(input.workspacePath);
  const folder = join(root, VISUAL_ARTIFACT_FOLDER);
  const existing = await lstat(folder).catch(() => null);
  if (existing?.isSymbolicLink()) throw new Error(`${folder} is a link; artifacts are only saved inside the project.`);
  await mkdir(folder, { recursive: true });
  const folderReal = await realpath(folder);
  if (!isInside(root, folderReal)) throw new Error("The artifacts folder is outside the project.");
  const stem = visualArtifactStem(input.title);
  const taken = new Set(await readdir(folderReal));
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const name = `${stem}${attempt === 0 ? "" : `-${attempt + 1}`}.${format}`;
    if (taken.has(name)) continue;
    const path = join(folderReal, name);
    try {
      await writeFile(path, content, { flag: "wx", mode: 0o644 });
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error("Could not find a free file name in the artifacts folder.");
}
