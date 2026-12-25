import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import {
  isValidGitHubHost,
  normalizePublishBaseUrl,
  publishSlug,
  scanPublishFiles,
  type PublishDestination,
  type PublishRecord,
  type PublishScan,
} from "@orvlet/shared/publishing";
import { createGistTransport, PublishError } from "./gistTransport.js";
import type { IPublishingService, SuggestedPublishFolder } from "./publishing.js";


const destinationSchema = z.discriminatedUnion("kind", [
  z.object({ id: z.string(), kind: z.literal("gist"), host: z.string(), name: z.string(), createdAt: z.number() }).strict(),
  z
    .object({
      id: z.string(),
      kind: z.literal("folder"),
      path: z.string(),
      name: z.string(),
      baseUrl: z.string().optional(),
      createdAt: z.number(),
    })
    .strict(),
]);

const subjectSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("conversation"), taskId: z.string() }).strict(),
  z.object({ type: z.literal("artifact"), taskId: z.string(), artifactId: z.string(), versionHash: z.string() }).strict(),
  z.object({ type: z.literal("benchmark"), model: z.string().max(2048), createdAt: z.string().max(64) }).strict(),
]);

const recordSchema = z
  .object({
    id: z.string(),
    destinationId: z.string(),
    destinationName: z.string(),
    kind: z.enum(["gist", "folder"]),
    subject: subjectSchema,
    title: z.string(),
    link: z.string(),
    target: z.union([z.object({ gistId: z.string(), host: z.string() }).strict(), z.object({ folder: z.string() }).strict()]),
    files: z.array(z.object({ path: z.string(), sha256: z.string() }).strict()),
    createdAt: z.number(),
    revokedAt: z.number().optional(),
    keptFiles: z.array(z.string()).optional(),
  })
  .strict();

const destinationsFileSchema = z.object({ version: z.literal(1), destinations: z.array(destinationSchema) }).strict();
const publicationsFileSchema = z.object({ version: z.literal(1), publications: z.array(recordSchema) }).strict();

export interface PublishingCredentialStore {
  load(key: string): Promise<string | null>;
}

export interface PublishingServiceOptions {
  rootDir: string | (() => string);
  credentialStore?: PublishingCredentialStore;
  fetch?: typeof fetch;
  env?: () => NodeJS.ProcessEnv;
  ghCommand?: string;
  homeDir?: () => string;
  now?: () => number;
  onWarning?: (message: string) => void;
}

function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function dateStamp(time: number): string {
  const date = new Date(time);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function encodePathForUrl(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

export function createPublishingService(options: PublishingServiceOptions): IPublishingService {
  const now = options.now ?? Date.now;
  const warn = options.onWarning ?? (() => {});
  const fetchImpl = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const readEnv = options.env ?? (() => process.env);
  const ghCommand = options.ghCommand ?? "gh";
  const homeDir = options.homeDir ?? homedir;
  const rootDir = () => (typeof options.rootDir === "string" ? options.rootDir : options.rootDir());
  const destinationsPath = () => join(rootDir(), "destinations.json");
  const publicationsPath = () => join(rootDir(), "publications.json");
  let queue: Promise<unknown> = Promise.resolve();

  /** Every change of the two files runs one at a time in this Host. */
  function serial<T>(run: () => Promise<T>): Promise<T> {
    const next = queue.then(run, run);
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function readJson<T>(path: string, schema: z.ZodType<T>, empty: T): Promise<T> {
    let raw: string;
    try {
      raw = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty;
      throw error;
    }
    try {
      return schema.parse(JSON.parse(raw));
    } catch {
      const aside = `${path}.corrupt-${now()}`;
      warn(`Publishing file ${path} is unreadable; set aside as ${aside}`);
      await rename(path, aside).catch(() => undefined);
      return empty;
    }
  }

  async function writeJson(path: string, value: unknown): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.${randomUUID()}.tmp`;
    await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, path);
  }

  const readDestinations = async () =>
    (await readJson(destinationsPath(), destinationsFileSchema, { version: 1 as const, destinations: [] })).destinations as PublishDestination[];
  const readPublications = async () =>
    (await readJson(publicationsPath(), publicationsFileSchema, { version: 1 as const, publications: [] })).publications as PublishRecord[];
  const writeDestinations = (destinations: PublishDestination[]) => writeJson(destinationsPath(), { version: 1, destinations });
  const writePublications = (publications: PublishRecord[]) => writeJson(publicationsPath(), { version: 1, publications });

  const gist = createGistTransport({
    credentialStore: options.credentialStore,
    fetch: fetchImpl,
    env: readEnv,
    ghCommand,
    homeDir,
  });
  const createGist = gist.createGist;
  const deleteGist = gist.deleteGist;

  function publishedBytes(scan: PublishScan, originals: Map<string, Uint8Array>): Map<string, Uint8Array> {
    const out = new Map<string, Uint8Array>();
    for (const file of scan.files) {
      out.set(file.path, file.binary ? originals.get(file.path)! : new TextEncoder().encode(file.text ?? ""));
    }
    return out;
  }

  return {
    async listDestinations() {
      return readDestinations();
    },

    addDestination(input) {
      return serial(async () => {
        const destinations = await readDestinations();
        let destination: PublishDestination;
        if (input.kind === "gist") {
          const host = (input.host?.trim() || "github.com").toLowerCase();
          if (!isValidGitHubHost(host)) throw new PublishError("Enter a GitHub host name such as github.com.");
          destination = { id: randomUUID(), kind: "gist", host, name: host === "github.com" ? "Secret gist" : `Secret gist (${host})`, createdAt: now() };
        } else {
          const path = input.path?.trim();
          if (!path || !isAbsolute(path)) throw new PublishError("Choose a folder.");
          const info = await stat(path).catch(() => null);
          if (!info?.isDirectory()) throw new PublishError("The folder does not exist.");
          const baseUrl = normalizePublishBaseUrl(input.baseUrl);
          destination = {
            id: randomUUID(),
            kind: "folder",
            path: resolve(path),
            name: input.name?.trim().slice(0, 80) || path.split("/").filter(Boolean).pop() || path,
            ...(baseUrl ? { baseUrl } : {}),
            createdAt: now(),
          };
        }
        await writeDestinations([...destinations, destination]);
        return destination;
      });
    },

    removeDestination(params) {
      return serial(async () => {
        const destinations = await readDestinations();
        await writeDestinations(destinations.filter((destination) => destination.id !== params.id));
      });
    },

    async suggestFolders() {
      const cloudStorage = join(homeDir(), "Library", "CloudStorage");
      let names: string[];
      try {
        names = await readdir(cloudStorage);
      } catch {
        return [];
      }
      const found: SuggestedPublishFolder[] = [];
      for (const name of names.filter((entry) => entry.startsWith("GoogleDrive-")).sort()) {
        const path = join(cloudStorage, name, "My Drive");
        const info = await stat(path).catch(() => null);
        if (info?.isDirectory()) found.push({ path, name: `Google Drive (${name.slice("GoogleDrive-".length)})` });
      }
      return found;
    },

    async listPublications(params) {
      const publications = await readPublications();
      const subject = params?.subject;
      const filtered = subject
        ? publications.filter((record) => JSON.stringify(record.subject) === JSON.stringify(subject))
        : publications;
      return [...filtered].sort((a, b) => b.createdAt - a.createdAt);
    },

    publish(request) {
      return serial(async () => {
        const destination = (await readDestinations()).find((candidate) => candidate.id === request.destinationId);
        if (!destination) throw new PublishError("This destination no longer exists.");
        const scan = scanPublishFiles(request.files, destination.kind, request.title);
        if (scan.problems.length > 0) throw new PublishError(scan.problems[0]!);
        if (scan.redactions > 0 && request.acceptRedaction !== true) {
          throw new PublishError(`${scan.redactions} secret-like values must be replaced by [REDACTED] before publishing.`);
        }
        const originals = new Map(request.files.map((file) => [file.path, new Uint8Array(Buffer.from(file.dataBase64, "base64"))]));
        const bytes = publishedBytes(scan, originals);
        // Title, description and folder name use the redacted title (F1: it is often the first prompt).
        const title = scan.title;
        const entry = scan.files[0]!.path;
        const files = [...bytes].map(([path, data]) => ({ path, sha256: sha256Hex(data) }));
        let record: PublishRecord;
        if (destination.kind === "gist") {
          const gistFiles: Record<string, { content: string }> = {};
          for (const file of scan.files) gistFiles[file.path] = { content: file.text ?? "" };
          const created = await createGist(destination.host, { description: scan.description, files: gistFiles });
          record = {
            id: randomUUID(),
            destinationId: destination.id,
            destinationName: destination.name,
            kind: "gist",
            subject: request.subject,
            title,
            link: created.htmlUrl,
            target: { gistId: created.id, host: destination.host },
            files,
            createdAt: now(),
          };
          try {
            await writePublications([...(await readPublications()), record]);
          } catch (error) {
            // No unlisted gist is left without a record.
            await deleteGist(destination.host, created.id).catch(() => undefined);
            throw error;
          }
          return record;
        }
        const info = await stat(destination.path).catch(() => null);
        if (!info?.isDirectory()) throw new PublishError("The destination folder no longer exists.");
        const base = `${publishSlug(title)}-${dateStamp(now())}`;
        let folderName = base;
        for (let attempt = 2; ; attempt += 1) {
          try {
            await mkdir(join(destination.path, folderName));
            break;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt > 999) throw error;
            folderName = `${base}-${attempt}`;
          }
        }
        const folder = join(destination.path, folderName);
        for (const [path, data] of bytes) {
          const target = resolve(folder, path);
          if (!isInside(folder, target)) throw new PublishError(`${path} cannot be published.`);
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, data, { flag: "wx" });
        }
        const relativeEntry = `${folderName}/${entry}`;
        record = {
          id: randomUUID(),
          destinationId: destination.id,
          destinationName: destination.name,
          kind: "folder",
          subject: request.subject,
          title,
          link: destination.baseUrl ? `${destination.baseUrl}/${encodePathForUrl(relativeEntry)}` : join(folder, entry),
          target: { folder },
          files,
          createdAt: now(),
        };
        await writePublications([...(await readPublications()), record]);
        return record;
      });
    },

    revoke(params) {
      return serial(async () => {
        const publications = await readPublications();
        const index = publications.findIndex((record) => record.id === params.id);
        if (index < 0) throw new PublishError("This publication is not known.");
        const record = publications[index]!;
        if (record.revokedAt) return record;
        let keptFiles: string[] = [];
        if ("gistId" in record.target) {
          await deleteGist(record.target.host, record.target.gistId);
        } else {
          const folder = record.target.folder;
          // A folder that became a symbolic link, or a subfolder replaced by one, is never followed:
          // only regular files whose real path is still inside the published folder are removed.
          const folderInfo = await lstat(folder).catch(() => null);
          const realFolder = folderInfo?.isDirectory() ? await realpath(folder).catch(() => null) : null;
          for (const file of record.files) {
            if (!realFolder) break;
            const path = resolve(folder, file.path);
            if (!isInside(folder, path)) continue;
            const info = await lstat(path).catch(() => null);
            if (!info) continue;
            const realParent = await realpath(dirname(path)).catch(() => null);
            if (!info.isFile() || !realParent || (realParent !== realFolder && !isInside(realFolder, realParent))) {
              keptFiles.push(file.path);
              continue;
            }
            let data: Buffer;
            try {
              data = await readFile(path);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
              throw error;
            }
            if (sha256Hex(data) !== file.sha256) {
              keptFiles.push(file.path);
              continue;
            }
            await rm(path, { force: true });
          }
          // Remove directories that are empty now, deepest first; never the destination itself.
          const dirs = new Set<string>();
          for (const file of record.files) {
            let dir = dirname(resolve(folder, file.path));
            while (isInside(folder, dir)) {
              dirs.add(dir);
              dir = dirname(dir);
            }
          }
          for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
            const info = await lstat(dir).catch(() => null);
            if (info?.isDirectory()) await rmdir(dir).catch(() => undefined);
          }
          if (realFolder) await rmdir(folder).catch(() => undefined);
          keptFiles = keptFiles.sort();
        }
        const revoked: PublishRecord = { ...record, revokedAt: now(), ...(keptFiles.length ? { keptFiles } : {}) };
        const next = [...publications];
        next[index] = revoked;
        await writePublications(next);
        return revoked;
      });
    },
  };
}
