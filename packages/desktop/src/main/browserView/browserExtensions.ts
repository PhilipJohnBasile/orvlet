/**
 * Unpacked browser extensions for the built-in browser's shared profile (specs/browser-use.md,
 * "Browser management"). The user picks an extension folder in Settings; Main validates its
 * manifest, loads it into the shared built-in profile and remembers only the folder and whether it
 * is on (`{userData}/browser-extensions.json`). Per-task and temporary profiles never load them.
 * There is no store install, update check or network request. Electron-free: the session is passed
 * in, so tests use a recording fake.
 */
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import type { BrowserExtensionView, BrowserExtensionsState } from "@orvlet/shared";

export const MAX_BROWSER_EXTENSIONS = 20;
const MAX_MANIFEST_BYTES = 256 * 1024;

export interface LoadedExtensionLike {
  id: string;
  name: string;
  version: string;
  path: string;
}

/** The part of Electron's `session.extensions` this module uses. */
export interface ExtensionSessionLike {
  loadExtension(path: string, options?: { allowFileAccess?: boolean }): Promise<LoadedExtensionLike>;
  removeExtension(extensionId: string): void;
  getAllExtensions(): LoadedExtensionLike[];
}

const entrySchema = z
  .object({ path: z.string().min(1).max(4_096), enabled: z.boolean(), addedAt: z.number().int().nonnegative() })
  .strict();
const fileSchema = z.object({ version: z.literal(1), extensions: z.array(entrySchema).max(MAX_BROWSER_EXTENSIONS) }).strict();
type Entry = z.infer<typeof entrySchema>;

const manifestSchema = z
  .object({
    manifest_version: z.union([z.literal(2), z.literal(3)]),
    name: z.string().min(1).max(200),
    version: z.string().min(1).max(64),
  })
  .passthrough();

export class BrowserExtensionError extends Error {}

/** Reads and checks `manifest.json` of an unpacked extension folder. */
export async function readExtensionManifest(folder: string): Promise<{ name: string; version: string; manifestVersion: 2 | 3 }> {
  if (!isAbsolute(folder)) throw new BrowserExtensionError("Choose an extension folder.");
  const info = await stat(folder).catch(() => null);
  if (!info?.isDirectory()) throw new BrowserExtensionError("The extension folder does not exist.");
  const manifestPath = join(folder, "manifest.json");
  const manifestInfo = await stat(manifestPath).catch(() => null);
  if (!manifestInfo?.isFile()) throw new BrowserExtensionError("The folder has no manifest.json, so it is not an unpacked extension.");
  if (manifestInfo.size > MAX_MANIFEST_BYTES) throw new BrowserExtensionError("The extension's manifest.json is too large.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch {
    throw new BrowserExtensionError("The extension's manifest.json is not valid JSON.");
  }
  const manifest = manifestSchema.safeParse(parsed);
  if (!manifest.success) throw new BrowserExtensionError("The extension's manifest.json needs manifest_version 2 or 3, a name and a version.");
  return { name: manifest.data.name, version: manifest.data.version, manifestVersion: manifest.data.manifest_version };
}

export class BrowserExtensions {
  private entries: Entry[] = [];
  private readonly errors = new Map<string, string>();
  private readonly manifests = new Map<string, { name: string; version: string; manifestVersion: 2 | 3 }>();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly deps: {
      filePath: string;
      session: ExtensionSessionLike;
      logger: { warn(message: string): void };
      now?: () => number;
    },
  ) {}

  /** Loads the saved list and turns the enabled extensions on. */
  async initialize(): Promise<void> {
    try {
      const parsed = fileSchema.safeParse(JSON.parse(await readFile(this.deps.filePath, "utf8")));
      this.entries = parsed.success ? parsed.data.extensions : [];
    } catch {
      this.entries = [];
    }
    for (const entry of this.entries) if (entry.enabled) await this.load(entry.path);
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.chain.then(work, work);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async persist(): Promise<void> {
    await mkdir(dirname(this.deps.filePath), { recursive: true });
    const temporary = `${this.deps.filePath}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify({ version: 1, extensions: this.entries }), { mode: 0o600 });
    await rename(temporary, this.deps.filePath);
  }

  private loadedAt(path: string): LoadedExtensionLike | undefined {
    return this.deps.session.getAllExtensions().find((extension) => resolve(extension.path) === resolve(path));
  }

  /** Loads one folder; a failure is kept as the entry's error and never throws. */
  private async load(path: string): Promise<LoadedExtensionLike | undefined> {
    this.errors.delete(path);
    try {
      this.manifests.set(path, await readExtensionManifest(path));
      const existing = this.loadedAt(path);
      if (existing) return existing;
      return await this.deps.session.loadExtension(path, { allowFileAccess: false });
    } catch (error) {
      const message = error instanceof BrowserExtensionError ? error.message : "The browser could not load this extension.";
      this.errors.set(path, message);
      this.deps.logger.warn(`[browser-extensions] load failed: ${error instanceof Error ? error.name : "error"}`);
      return undefined;
    }
  }

  private unload(path: string): void {
    const loaded = this.loadedAt(path);
    if (loaded) this.deps.session.removeExtension(loaded.id);
  }

  state(): BrowserExtensionsState {
    const extensions: BrowserExtensionView[] = this.entries.map((entry) => {
      const loaded = this.loadedAt(entry.path);
      const manifest = this.manifests.get(entry.path);
      const error = this.errors.get(entry.path);
      return {
        path: entry.path,
        enabled: entry.enabled,
        loaded: Boolean(loaded),
        name: loaded?.name ?? manifest?.name ?? entry.path.split("/").at(-1) ?? entry.path,
        ...(loaded?.version ?? manifest?.version ? { version: loaded?.version ?? manifest?.version } : {}),
        ...(loaded ? { id: loaded.id } : {}),
        ...(manifest ? { manifestVersion: manifest.manifestVersion } : {}),
        ...(error ? { error } : {}),
        addedAt: entry.addedAt,
      };
    });
    return { extensions };
  }

  /** Adds and turns on a folder the user picked; nothing is saved when it does not load. */
  add(path: string): Promise<{ ok: true; state: BrowserExtensionsState } | { ok: false; message: string; state: BrowserExtensionsState }> {
    return this.serialize(async () => {
      const folder = resolve(path);
      if (this.entries.some((entry) => resolve(entry.path) === folder)) return { ok: false, message: "This extension is already added.", state: this.state() };
      if (this.entries.length >= MAX_BROWSER_EXTENSIONS) return { ok: false, message: "Remove an extension before adding another.", state: this.state() };
      const loaded = await this.load(folder);
      if (!loaded) {
        const message = this.errors.get(folder) ?? "The browser could not load this extension.";
        this.errors.delete(folder);
        this.manifests.delete(folder);
        return { ok: false, message, state: this.state() };
      }
      this.entries = [...this.entries, { path: folder, enabled: true, addedAt: (this.deps.now ?? Date.now)() }];
      await this.persist();
      return { ok: true, state: this.state() };
    });
  }

  setEnabled(path: string, enabled: boolean): Promise<BrowserExtensionsState> {
    return this.serialize(async () => {
      const entry = this.entries.find((candidate) => candidate.path === path);
      if (!entry) return this.state();
      if (enabled) await this.load(path);
      else this.unload(path);
      this.entries = this.entries.map((candidate) => (candidate.path === path ? { ...candidate, enabled } : candidate));
      await this.persist();
      return this.state();
    });
  }

  remove(path: string): Promise<BrowserExtensionsState> {
    return this.serialize(async () => {
      this.unload(path);
      this.entries = this.entries.filter((candidate) => candidate.path !== path);
      this.errors.delete(path);
      this.manifests.delete(path);
      await this.persist();
      return this.state();
    });
  }
}
