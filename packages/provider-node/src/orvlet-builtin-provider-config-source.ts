import { watch, type FSWatcher } from "node:fs";
import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import type { ProviderConfigLayerSnapshot, ProviderSource } from "@orvlet/provider";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import {
  decodeOrvletBuiltinRelease,
  encodeOrvletBuiltinRelease,
  serializeOrvletBuiltinRelease,
  type OrvletBuiltinRelease,
} from "./orvlet-builtin-release.js";

export interface NodeOrvletBuiltinProviderConfigSourceOptions {
  readonly bundledFilePath: string;
  readonly activeFilePath?: string;
  readonly watch?: boolean;
}

/**
 * Publishes the bundled built-in catalog as a config snapshot. The active file is a local, disposable copy of
 * the newest valid release (bundled or previously copied); nothing downloads or applies a remote release.
 */
export class NodeOrvletBuiltinProviderConfigSource implements ProviderSource<ProviderConfigLayerSnapshot> {
  readonly #bundledFilePath: string;
  readonly #activeFilePath: string;
  readonly #sourceKey: string;
  readonly #watchEnabled: boolean;
  readonly #listeners = new Set<(reason: string) => void>();
  #watcher: FSWatcher | null = null;
  #observedSignature: string | null = null;
  #watchRefresh = Promise.resolve();
  #disposed = false;

  constructor(options: NodeOrvletBuiltinProviderConfigSourceOptions) {
    const bundledFilePath = options.bundledFilePath.trim();
    if (!bundledFilePath) throw new Error("Orvlet Built-in bundledFilePath must not be empty");
    this.#bundledFilePath = bundledFilePath;
    this.#activeFilePath = options.activeFilePath?.trim() || bundledFilePath;
    // The snapshot revision includes the active path so processes reading different copies (for example another
    // app version) never mistake each other's snapshots for the same source.
    this.#sourceKey = createHash("sha256").update(resolve(this.#activeFilePath)).digest("hex");
    this.#watchEnabled = options.watch !== false;
  }

  get activeFilePath(): string {
    return this.#activeFilePath;
  }

  async read(): Promise<ProviderConfigLayerSnapshot> {
    this.#assertNotDisposed();
    let release: OrvletBuiltinRelease;
    try {
      await this.#ensureWatcher();
      release = await withFileLock(this.#activeFilePath, () => this.#readAndMaterializeLocked());
    } catch (error) {
      // Neither copy is valid: report both reasons instead of retrying the bundled copy alone.
      if (error instanceof OrvletBuiltinCatalogUnavailableError) throw error;
      // The active copy is only a disposable cache: a lock, watcher or atomic-write failure must not block startup, so
      // fall back to the bundled copy alone. An invalid bundled copy still fails here with its own reason.
      release = selectReleaseCandidate(await readReleaseCandidate(this.#bundledFilePath), null);
    }
    this.#observedSignature ??= signatureOf(release);
    return snapshotFromRelease(release, this.#sourceKey);
  }

  onDidChange(listener: (reason: string) => void): () => void {
    this.#assertNotDisposed();
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#watcher?.close();
    this.#watcher = null;
    this.#listeners.clear();
  }

  async #readAndMaterializeLocked(): Promise<OrvletBuiltinRelease> {
    const [bundled, active] = await Promise.all([
      readReleaseCandidate(this.#bundledFilePath),
      this.#activeFilePath === this.#bundledFilePath
        ? Promise.resolve(null)
        : readReleaseCandidate(this.#activeFilePath),
    ]);
    const selected = selectReleaseCandidate(bundled, active);
    if (this.#activeFilePath !== this.#bundledFilePath) {
      const activeSignature = active?.release ? signatureOf(active.release) : null;
      if (activeSignature !== signatureOf(selected)) await this.#writeActiveLocked(selected);
    }
    return selected;
  }

  async #writeActiveLocked(release: OrvletBuiltinRelease): Promise<void> {
    this.#assertNotDisposed();
    await atomicWritePrivateTextFile(
      this.#activeFilePath,
      JSON.stringify(encodeOrvletBuiltinRelease(release), null, 2),
    );
  }

  async #ensureWatcher(): Promise<void> {
    await mkdir(dirname(this.#activeFilePath), { recursive: true });
    if (!this.#watchEnabled || this.#watcher || this.#disposed) return;
    const target = basename(this.#activeFilePath);
    this.#watcher = watch(dirname(this.#activeFilePath), (_eventType, fileName) => {
      if (fileName === null || fileName.toString() === target) this.#scheduleWatchRefresh();
    });
    this.#watcher.on("error", () => this.#emit("watch-error"));
  }

  #scheduleWatchRefresh(): void {
    this.#watchRefresh = this.#watchRefresh.then(async () => {
      if (this.#disposed) return;
      try {
        const release = await withFileLock(this.#activeFilePath, () =>
          this.#readAndMaterializeLocked(),
        );
        const signature = signatureOf(release);
        if (this.#disposed || signature === this.#observedSignature) return;
        this.#observedSignature = signature;
        this.#emit("file-changed");
      } catch {
        this.#emit("watch-error");
      }
    });
  }

  #emit(reason: string): void {
    if (this.#disposed) return;
    for (const listener of this.#listeners) listener(reason);
  }

  #assertNotDisposed(): void {
    if (this.#disposed) throw new Error("NodeOrvletBuiltinProviderConfigSource is already disposed");
  }
}

export function createNodeOrvletBuiltinProviderConfigSource(
  options: NodeOrvletBuiltinProviderConfigSourceOptions,
): NodeOrvletBuiltinProviderConfigSource {
  return new NodeOrvletBuiltinProviderConfigSource(options);
}

/** Neither the bundled nor the active copy of the built-in provider catalog could be read. */
class OrvletBuiltinCatalogUnavailableError extends AggregateError {
  override name = "OrvletBuiltinCatalogUnavailableError";
}

interface ReleaseCandidate {
  readonly release?: OrvletBuiltinRelease;
  readonly error?: unknown;
}

async function readReleaseCandidate(filePath: string): Promise<ReleaseCandidate | null> {
  try {
    return { release: decodeOrvletBuiltinRelease(JSON.parse(await readFile(filePath, "utf8"))) };
  } catch (error) {
    if (isFileNotFound(error)) return null;
    return { error };
  }
}

function selectReleaseCandidate(
  bundled: ReleaseCandidate | null,
  active: ReleaseCandidate | null,
): OrvletBuiltinRelease {
  if (
    bundled?.release &&
    active?.release &&
    bundled.release.revision === active.release.revision &&
    serializeOrvletBuiltinRelease(bundled.release) !== serializeOrvletBuiltinRelease(active.release)
  ) {
    // The same revision with different content means the active cache is corrupt; the bundled copy is authoritative.
    // The caller replaces the active copy atomically when it can write it.
    return bundled.release;
  }
  const valid = [bundled?.release, active?.release].filter(
    (candidate): candidate is OrvletBuiltinRelease => candidate !== undefined,
  );
  if (valid.length === 0) {
    throw new OrvletBuiltinCatalogUnavailableError(
      [bundled?.error, active?.error].filter((error) => error !== undefined),
      `Orvlet could not read its built-in provider catalog (bundled copy: ${describeCandidateFailure(bundled)}; active copy: ${describeCandidateFailure(active)}). Reinstall Orvlet, or rebuild the agent bundle if this is a development build.`,
    );
  }
  return valid.reduce((newest, candidate) =>
    candidate.revision > newest.revision ? candidate : newest,
  );
}

/** A short, path-free reason for the startup error; the full errors stay on the AggregateError. */
function describeCandidateFailure(candidate: ReleaseCandidate | null): string {
  if (!candidate) return "missing";
  if (candidate.release) return "valid";
  const error = candidate.error;
  if (error instanceof SyntaxError) return "not valid JSON";
  const message = error instanceof Error ? error.message : String(error);
  const firstLine = message.split("\n", 1)[0]?.trim() || "unreadable";
  // A schema validation error (a catalog written for another Orvlet version) prints as JSON.
  if (/^[[{]/.test(firstLine)) return "not in the format this version reads";
  return firstLine.length > 160 ? `${firstLine.slice(0, 160)}…` : firstLine;
}

function snapshotFromRelease(
  release: OrvletBuiltinRelease,
  sourceKey: string,
): ProviderConfigLayerSnapshot {
  return Object.freeze({
    revision: `orvlet-builtin:${release.revision}:${sourceKey}`,
    providers: release.config.providers,
    providerTemplates: release.config.providerTemplates,
    models: release.config.modelConfigRules,
  });
}

function signatureOf(release: OrvletBuiltinRelease): string {
  return `${release.revision}:${serializeOrvletBuiltinRelease(release)}`;
}

function isFileNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}
