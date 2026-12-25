// Stages a skill from a folder, zip or URL, shows what it contains, and installs it only after review
// (specs/skill-import.md, row 2623). Nothing is written to the skills folder during inspection.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  SKILL_IMPORT_MAX_FILES,
  SKILL_IMPORT_MAX_FILE_BYTES,
  SKILL_IMPORT_MAX_TOTAL_BYTES,
  findSkillImportCommands,
  isValidSkillImportName,
  normalizeSkillImportPath,
  parseGithubSkillFolderUrl,
  parseHttpsZipUrl,
  readSkillImportFrontmatter,
  type SkillImportFile,
  type SkillImportInspection,
  type SkillImportSource,
} from "@orvlet/shared/skill-import";

const run = promisify(execFile);
const DOWNLOAD_MAX_BYTES = 50 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const STAGE_PREFIX = "orvlet-skill-import-";

interface Staged {
  dir: string;
  root: string;
  name: string;
}

export interface SkillImportStore {
  inspect(source: SkillImportSource): Promise<SkillImportInspection>;
  install(params: { inspectionId: string; replace?: boolean }): Promise<{ path: string }>;
  discard(inspectionId: string): Promise<void>;
}

function userSkillRoot(): string {
  const home = process.env.HOME?.trim();
  return join(home && home.length > 0 ? home : homedir(), ".orvlet", "skills");
}

async function walk(root: string, dir = ""): Promise<SkillImportFile[]> {
  const files: SkillImportFile[] = [];
  for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
    const relative = dir ? `${dir}/${entry.name}` : entry.name;
    const info = await lstat(join(root, relative));
    if (info.isSymbolicLink()) throw new Error(`The skill contains a symbolic link (${relative}); links are not imported.`);
    if (info.isDirectory()) {
      files.push(...(await walk(root, relative)));
    } else if (info.isFile()) {
      files.push({ path: relative, bytes: info.size, executable: (info.mode & 0o111) !== 0 });
    } else {
      throw new Error(`The skill contains an unsupported entry (${relative}).`);
    }
    if (files.length > SKILL_IMPORT_MAX_FILES) throw new Error(`The skill has more than ${SKILL_IMPORT_MAX_FILES} files.`);
  }
  return files;
}

async function findSkillRoot(dir: string, subpath?: string): Promise<string> {
  const base = subpath ? resolve(dir, subpath) : dir;
  const direct = async (candidate: string) => (await stat(join(candidate, "SKILL.md")).then((s) => s.isFile(), () => false)) ? candidate : undefined;
  const found = await direct(base);
  if (found) return found;
  const children = (await readdir(base, { withFileTypes: true })).filter((entry) => entry.isDirectory());
  if (children.length === 1 && children[0]) {
    const nested = await direct(join(base, children[0].name));
    if (nested) return nested;
  }
  throw new Error("No SKILL.md was found at the top of the chosen folder, zip or URL.");
}

async function extractZip(zipPath: string, into: string): Promise<void> {
  const { stdout } = await run("/usr/bin/unzip", ["-Z1", zipPath], { maxBuffer: 16 * 1024 * 1024 });
  const names = stdout.split("\n").filter(Boolean);
  if (names.length > SKILL_IMPORT_MAX_FILES * 4) throw new Error("The zip has too many entries.");
  const paths = names.map((name) => name.replace(/\/$/u, "")).filter(Boolean);
  for (const name of paths) {
    if (normalizeSkillImportPath(name) === undefined) throw new Error(`The zip contains an unsafe path (${name}).`);
  }
  const { stdout: listing } = await run("/usr/bin/unzip", ["-Z", "-l", zipPath], { maxBuffer: 16 * 1024 * 1024 });
  if (/^l[rwx-]{9}/mu.test(listing)) throw new Error("The zip contains a symbolic link; links are not imported.");
  await run("/usr/bin/unzip", ["-qq", "-o", zipPath, "-d", into], { maxBuffer: 16 * 1024 * 1024 });
}

async function download(url: URL): Promise<Buffer> {
  const response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  const final = new URL(response.url || url);
  if (final.protocol !== "https:") throw new Error("The download was redirected away from https.");
  if (!response.ok) throw new Error(`The download failed with HTTP ${response.status}.`);
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > DOWNLOAD_MAX_BYTES) throw new Error("The download is larger than 50 MB.");
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > DOWNLOAD_MAX_BYTES) throw new Error("The download is larger than 50 MB.");
  return bytes;
}

export function createSkillImportStore(options: { fetchZip?: (url: URL) => Promise<Buffer> } = {}): SkillImportStore {
  const staged = new Map<string, Staged>();
  const fetchZip = options.fetchZip ?? download;

  async function stage(source: SkillImportSource): Promise<{ dir: string; root: string; label: string }> {
    const dir = await mkdtemp(join(tmpdir(), STAGE_PREFIX));
    try {
      if (source.kind === "folder") {
        const from = resolve(source.path);
        if (!(await stat(from)).isDirectory()) throw new Error("The chosen path is not a folder.");
        await walk(from); // refuses links before anything is copied
        await cp(from, join(dir, "skill"), { recursive: true, dereference: false });
        return { dir, root: await findSkillRoot(join(dir, "skill")), label: basename(from) };
      }
      const extracted = join(dir, "extracted");
      await mkdir(extracted);
      if (source.kind === "zip") {
        await extractZip(resolve(source.path), extracted);
        return { dir, root: await findSkillRoot(extracted), label: basename(source.path) };
      }
      const github = parseGithubSkillFolderUrl(source.url);
      const zipUrl = github ? new URL(github.archiveUrl) : parseHttpsZipUrl(source.url);
      if (!zipUrl) throw new Error("Use a GitHub folder URL (https://github.com/owner/repo/tree/branch/folder) or an https link to a .zip file.");
      const zipPath = join(dir, "download.zip");
      await writeFile(zipPath, await fetchZip(zipUrl));
      await extractZip(zipPath, extracted);
      // A GitHub archive wraps everything in one `<repo>-<ref>` folder.
      const top = github ? (await readdir(extracted))[0] : undefined;
      const base = top ? join(extracted, top) : extracted;
      return { dir, root: await findSkillRoot(base, github?.subpath), label: github ? `${zipUrl.pathname.split("/").slice(1, 3).join("/")}${github.subpath ? `/${github.subpath}` : ""}` : zipUrl.hostname };
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
  }

  return {
    async inspect(source) {
      const { dir, root, label } = await stage(source);
      try {
        const files = await walk(root);
        const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
        if (totalBytes > SKILL_IMPORT_MAX_TOTAL_BYTES) throw new Error("The skill is larger than 20 MB.");
        const big = files.find((file) => file.bytes > SKILL_IMPORT_MAX_FILE_BYTES && /\.(?:md|txt|sh|py|js|ts|json|ya?ml)$/iu.test(file.path));
        const warnings: string[] = [];
        if (big) warnings.push(`${big.path} is larger than 2 MB and is not scanned for commands.`);
        const skillText = await readFile(join(root, "SKILL.md"), "utf8");
        const front = readSkillImportFrontmatter(skillText);
        if (!front) throw new Error("SKILL.md has no front matter with a name.");
        if (!isValidSkillImportName(front.name)) throw new Error(`The skill name "${front.name}" is not allowed: use lowercase letters, digits, "-", "_" and "." (up to 64).`);
        const texts = await Promise.all(
          files.map(async (file) => ({
            ...file,
            ...(file.bytes <= SKILL_IMPORT_MAX_FILE_BYTES && !/\.(?:png|jpe?g|gif|webp|pdf|zip|ico|woff2?|ttf|bin)$/iu.test(file.path)
              ? { text: await readFile(join(root, file.path), "utf8").catch(() => undefined) }
              : {}),
          })),
        );
        const commands = findSkillImportCommands(texts);
        const id = randomUUID();
        staged.set(id, { dir, root, name: front.name });
        const exists = await stat(join(userSkillRoot(), front.name)).then(() => true, () => false);
        return { inspectionId: id, sourceLabel: label, name: front.name, description: front.description, files, commands, totalBytes, warnings, exists };
      } catch (error) {
        await rm(dir, { recursive: true, force: true });
        throw error;
      }
    },

    async install({ inspectionId, replace }) {
      const entry = staged.get(inspectionId);
      if (!entry) throw new Error("This review is no longer available. Choose the skill again.");
      const target = join(userSkillRoot(), entry.name);
      if (await stat(target).then(() => true, () => false)) {
        if (!replace) throw new Error(`A skill named "${entry.name}" already exists. Replace it or cancel.`);
      }
      await mkdir(userSkillRoot(), { recursive: true });
      const incoming = `${target}.import-${randomUUID().slice(0, 8)}`;
      await cp(entry.root, incoming, { recursive: true, dereference: false });
      if (replace) await rm(target, { recursive: true, force: true });
      await rename(incoming, target);
      staged.delete(inspectionId);
      await rm(entry.dir, { recursive: true, force: true });
      return { path: target };
    },

    async discard(inspectionId) {
      const entry = staged.get(inspectionId);
      staged.delete(inspectionId);
      if (entry) await rm(entry.dir, { recursive: true, force: true });
    },
  };
}
