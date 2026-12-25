// `orvlet engine import` (specs/persistent-provider-hosts.md, "CLI parity"): copies or links, and
// never moves, one loose GGUF file (with its split parts) or one MLX folder into Orvlet's models
// folder, through a hidden staging folder renamed into place when complete.
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, constants as fsConstants } from "node:fs";
import { copyFile, link, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { ImportMode } from "./args.js";

const MAX_FILES = 4096;
const MAX_DEPTH = 8;
const SPLIT = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/iu;

export interface ImportFile {
  /** Absolute source path (resolved through symlinks). */
  from: string;
  /** Path inside the destination folder. */
  path: string;
  size: number;
}

export interface ImportPlan {
  format: "gguf" | "mlx";
  source: string;
  repository: string;
  variant?: string;
  mode: ImportMode;
  modelsDirectory: string;
  folderName: string;
  destination: string;
  files: ImportFile[];
  totalBytes: number;
}

export interface ImportedFileRecord {
  path: string;
  size: number;
  sha256: string;
}

/** Letters, digits, '-', '.' and '_' only, as download folder names use. Pure. */
export function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/gu, "_");
}

/** `<owner>--<name>[--<variant>]`, like a download's folder. Pure. */
export function importFolderName(repository: string, variant: string | undefined): string {
  const base = repository.replace("/", "--");
  return variant ? `${base}--${safeName(variant)}` : base;
}

async function ggufMagic(path: string): Promise<boolean> {
  const handle = await open(path, "r").catch(() => undefined);
  if (!handle) return false;
  try {
    const buffer = Buffer.alloc(4);
    const { bytesRead } = await handle.read(buffer, 0, 4, 0);
    return bytesRead === 4 && buffer.toString("latin1") === "GGUF";
  } finally {
    await handle.close();
  }
}

async function nonEmptyFile(path: string): Promise<boolean> {
  const info = await stat(path).catch(() => undefined);
  return info?.isFile() === true && info.size > 0;
}

async function mlxWeightsComplete(folder: string): Promise<boolean> {
  const index = join(folder, "model.safetensors.index.json");
  const indexInfo = await stat(index).catch(() => undefined);
  if (indexInfo) {
    try {
      const parsed = JSON.parse(await readFile(index, "utf8")) as { weight_map?: Record<string, unknown> };
      const files = new Set(Object.values(parsed.weight_map ?? {}).filter((value): value is string => typeof value === "string"));
      if (files.size === 0) return false;
      for (const file of files) {
        if (!file.endsWith(".safetensors") || file.includes("..") || !(await nonEmptyFile(join(folder, file)))) return false;
      }
      return true;
    } catch {
      return false;
    }
  }
  return nonEmptyFile(join(folder, "model.safetensors"));
}

async function folderFiles(root: string): Promise<ImportFile[] | { error: string }> {
  const files: ImportFile[] = [];
  const walk = async (folder: string, depth: number): Promise<string | undefined> => {
    if (depth > MAX_DEPTH) return "The model folder is nested too deeply.";
    for (const entry of (await readdir(folder, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".")) continue;
      const path = join(folder, entry.name);
      const resolved = await realpath(path);
      const info = await stat(resolved);
      if (info.isDirectory()) {
        const problem = await walk(path, depth + 1);
        if (problem) return problem;
      } else if (info.isFile()) {
        if (files.length >= MAX_FILES) return `The model folder has more than ${MAX_FILES} files.`;
        files.push({ from: resolved, path: relative(root, path), size: info.size });
      }
    }
    return undefined;
  };
  const problem = await walk(root, 0);
  return problem ? { error: problem } : files;
}

/** What an import would do; nothing is written. */
export async function planImport(input: {
  path: string;
  mode?: ImportMode;
  repository?: string;
  modelsDirectory: string;
}): Promise<ImportPlan | { error: string }> {
  const absolute = resolve(input.path);
  const source = await realpath(absolute).catch(() => undefined);
  if (!source) return { error: `Nothing found at ${absolute}.` };
  const models = resolve(input.modelsDirectory);
  const modelsReal = await realpath(models).catch(() => models);
  const inside = (path: string, folder: string) => path === folder || path.startsWith(folder + sep);
  if (inside(source, modelsReal) || inside(absolute, models) || inside(absolute, modelsReal)) {
    return { error: "That path is already inside Orvlet's models folder; it is listed without importing." };
  }
  const info = await stat(source);
  let format: "gguf" | "mlx";
  let files: ImportFile[];
  let name: string;
  let variant: string | undefined;
  if (info.isFile()) {
    // Names come from the path the user gave: in a Hugging Face cache it is a link to a blob whose
    // own name is a hash. The content is read through the resolved path.
    const fileName = basename(absolute);
    if (!fileName.toLowerCase().endsWith(".gguf") || !(await ggufMagic(source))) {
      return { error: `${fileName} is not a GGUF file. Import a .gguf file or an MLX model folder.` };
    }
    format = "gguf";
    const split = SPLIT.exec(fileName);
    if (split) {
      const [, stem = "", number = "", count = ""] = split;
      if (Number(number) !== 1) return { error: `${fileName} is part ${Number(number)} of a split model. Import its first part.` };
      files = [];
      for (let part = 1; part <= Number(count); part += 1) {
        const partName = `${stem}-${String(part).padStart(5, "0")}-of-${count}.gguf`;
        const partPath = join(dirname(absolute), partName);
        const partInfo = await stat(partPath).catch(() => undefined);
        if (!partInfo?.isFile() || !(await ggufMagic(partPath))) return { error: `The split part ${partName} is missing or is not a GGUF file.` };
        files.push({ from: await realpath(partPath), path: partName, size: partInfo.size });
      }
      name = stem;
    } else {
      files = [{ from: source, path: fileName, size: info.size }];
      name = fileName.replace(/\.gguf$/iu, "");
    }
    variant = name;
  } else if (info.isDirectory()) {
    const config = join(source, "config.json");
    let configOk = false;
    try {
      configOk = typeof JSON.parse(await readFile(config, "utf8")) === "object";
    } catch {
      configOk = false;
    }
    const tokenizer = (await nonEmptyFile(join(source, "tokenizer.json"))) || (await nonEmptyFile(join(source, "tokenizer.model")));
    if (!configOk || !tokenizer || !(await mlxWeightsComplete(source))) {
      return { error: `${basename(absolute)} is not a complete MLX model folder (config.json, a tokenizer and safetensors weights).` };
    }
    format = "mlx";
    const listed = await folderFiles(source);
    if ("error" in listed) return listed;
    files = listed;
    name = basename(absolute);
  } else return { error: `${absolute} is neither a file nor a folder.` };
  const repository = input.repository ?? `local/${safeName(name).slice(0, 96) || "model"}`;
  const folderName = importFolderName(repository, variant);
  const destination = join(models, folderName);
  if (await lstat(destination).catch(() => undefined)) {
    return { error: `${folderName} already exists in Orvlet's models folder. Choose another --repository or remove it first.` };
  }
  return {
    format,
    source,
    repository,
    ...(variant ? { variant } : {}),
    mode: input.mode ?? "copy",
    modelsDirectory: models,
    folderName,
    destination,
    files,
    totalBytes: files.reduce((total, file) => total + file.size, 0),
  };
}

async function sha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Performs a plan. The source is only read (or linked to); a failure removes the staging folder only. */
export async function executeImport(plan: ImportPlan, now = new Date()): Promise<ImportedFileRecord[]> {
  await mkdir(plan.modelsDirectory, { recursive: true });
  const staging = join(plan.modelsDirectory, `.orvlet-import-${randomBytes(6).toString("hex")}`);
  await mkdir(staging);
  try {
    const records: ImportedFileRecord[] = [];
    for (const file of plan.files) {
      const target = join(staging, file.path);
      await mkdir(dirname(target), { recursive: true });
      if (plan.mode === "copy") await copyFile(file.from, target, fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE);
      else if (plan.mode === "hard-link") {
        try {
          await link(file.from, target);
        } catch (error: unknown) {
          if ((error as NodeJS.ErrnoException).code === "EXDEV") {
            throw new Error("A hard link needs the model and Orvlet's models folder on the same volume. Use --copy or --symlink.", { cause: error });
          }
          throw error;
        }
      } else await symlink(file.from, target);
      records.push({ path: file.path.split(sep).join("/"), size: file.size, sha256: await sha256(target) });
    }
    const record = {
      source: "local",
      imported: true,
      importMode: plan.mode,
      importedAt: now.toISOString(),
      repository: plan.repository,
      format: plan.format,
      variant: plan.variant ?? null,
      license: { id: null, name: null, link: null },
      files: records,
    };
    await writeFile(join(staging, ".orvlet-model.json"), `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" });
    if (await lstat(plan.destination).catch(() => undefined)) throw new Error(`${plan.folderName} appeared in the models folder during the import.`);
    await rename(staging, plan.destination);
    return records;
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

export function formatImportPlan(plan: ImportPlan, dryRun: boolean): string {
  const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  const verb = plan.mode === "copy" ? "copy" : plan.mode === "hard-link" ? "hard-link" : "symlink";
  return [
    `${dryRun ? "Would import" : "Importing"} ${plan.format.toUpperCase()} model ${plan.repository}${plan.variant ? ` (${plan.variant})` : ""} by ${verb}:`,
    ...plan.files.map((file) => `  ${file.from} -> ${join(plan.destination, file.path)} (${gb(file.size)})`),
    `  total ${gb(plan.totalBytes)}; the source is never moved or changed.`,
  ].join("\n");
}
