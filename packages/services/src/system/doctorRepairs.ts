// Doctor repairs on the Host (specs/doctor-repairs.md): analysis by the selected model limited to the
// closed catalog, user-applied changes with a journal, and undo that refuses to overwrite later
// changes. The Host re-checks eligibility on every apply; nothing runs automatically.
import { randomUUID } from "node:crypto";
import { chmod, cp, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import {
  parseFolderTrustText,
  serializeFolderTrustFile,
  type FolderTrustEntry,
} from "@orvlet/shared/folder-trust";
import {
  doctorRepairFindings,
  DOCTOR_REPAIR_JOURNAL_LIMIT,
  buildDoctorRepairPrompt,
  doctorRepairAnalyzeRequestSchema,
  doctorRepairApplyRequestSchema,
  doctorRepairJournalSchema,
  doctorRepairUndoRequestSchema,
  eligibleDoctorRepairs,
  parseDoctorRepairReply,
  type DoctorRepairAnalysis,
  type DoctorRepairEntry,
  type DoctorRepairFacts,
} from "@orvlet/shared/doctor-repairs";
import type { DoctorReport } from "@orvlet/shared/session-diagnostics";

type Selection = { providerId: string; modelId: string; options?: { reasoningLevel?: string } };
type WorkspaceRequest = { workspacePath?: string; workspaceIdentity?: string };

export interface DoctorRepairDependencies {
  journalPath: string;
  readFacts(): Promise<DoctorRepairFacts>;
  runChecks(request: WorkspaceRequest): Promise<DoctorReport>;
  /** One-shot text from the selected model; returns which model answered. */
  generateText(input: WorkspaceRequest & { prompt: string }): Promise<{ text: string; selection: Selection }>;
  setModelEnabled(providerId: string, modelId: string, enabled: boolean): Promise<void>;
  setProviderEnabled(providerId: string, enabled: boolean): Promise<void>;
  saveDefaultModel(selection: Selection | undefined): Promise<void>;
  /** Regenerable caches this Host owns, registered by id; `clear-cache` only ever targets these. */
  caches?: ReadonlyArray<{ id: string; label: string; path: string }>;
  /** `~/.orvlet/cli/folder-trust.json` of this Host, for `remove-stale-folder-trust`. */
  folderTrustPath?: string;
  now?(): Date;
}

const CACHE_SCAN_LIMIT = 20_000;

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Files and bytes under a directory (bounded walk; symlinks are counted, not followed). */
async function measure(path: string): Promise<{ bytes: number; files: number }> {
  let bytes = 0;
  let files = 0;
  const stack = [path];
  while (stack.length > 0 && files < CACHE_SCAN_LIMIT) {
    const dir = stack.pop()!;
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const child = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(child);
      } else {
        files += 1;
        bytes += await lstat(child).then((info) => info.size, () => 0);
      }
    }
  }
  return { bytes, files };
}

/** Moves a directory, across volumes too (copy, then remove the source). */
async function moveDirectory(from: string, to: string): Promise<void> {
  await mkdir(dirname(to), { recursive: true, mode: 0o700 });
  try {
    await rename(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    await cp(from, to, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
    await rm(from, { recursive: true, force: true });
  }
}

export interface IDoctorRepairService {
  analyzeDoctorReport(request: WorkspaceRequest): Promise<DoctorRepairAnalysis>;
  applyDoctorRepair(request: WorkspaceRequest & { repair: string; target: string }): Promise<DoctorRepairEntry>;
  undoDoctorRepair(request: { entryId: string }): Promise<DoctorRepairEntry>;
  listDoctorRepairs(): Promise<DoctorRepairEntry[]>;
}

const splitModelKey = (key: string): Selection => {
  const slash = key.indexOf("/");
  return { providerId: key.slice(0, slash), modelId: key.slice(slash + 1) };
};
const sameSelection = (left: unknown, right: unknown) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);

export function createDoctorRepairService(deps: DoctorRepairDependencies): IDoctorRepairService {
  const now = () => (deps.now?.() ?? new Date()).toISOString();
  let queue: Promise<unknown> = Promise.resolve();
  /** Apply and undo run one at a time on this Host. */
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  const setAsideRoot = join(dirname(deps.journalPath), "set-aside");
  const cacheById = (id: string) => deps.caches?.find((cache) => cache.id === id);

  async function readTrust(): Promise<Record<string, FolderTrustEntry>> {
    if (!deps.folderTrustPath) return {};
    let text: string;
    try {
      text = await readFile(deps.folderTrustPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
    const parsed = parseFolderTrustText(text);
    return parsed.ok ? { ...parsed.file.folders } : {};
  }

  async function writeTrustEntry(key: string, entry: FolderTrustEntry | null): Promise<void> {
    const path = deps.folderTrustPath;
    if (!path) throw new Error("Folder trust is not available on this Host.");
    const parsed = parseFolderTrustText(await readFile(path, "utf8"));
    if (!parsed.ok) throw new Error("The folder trust file could not be read; nothing was changed.");
    const folders = { ...parsed.file.folders };
    if (entry) folders[key] = entry;
    else delete folders[key];
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, serializeFolderTrustFile({ ...parsed.file, folders }), { mode: 0o600 });
      await rename(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** The Host's facts plus the caches and folder trust this service inspects itself. */
  async function readFacts(): Promise<DoctorRepairFacts> {
    const base = await deps.readFacts();
    const caches: Array<{ id: string; label: string; bytes: number; files: number }> = [];
    for (const cache of deps.caches ?? []) {
      if (!(await exists(cache.path))) continue;
      caches.push({ id: cache.id, label: cache.label, ...(await measure(cache.path)) });
    }
    const staleFolderTrust: Array<{ key: string; decidedAt: number }> = [];
    for (const [key, entry] of Object.entries(await readTrust())) {
      // Only local absolute paths: a remote workspace identity is never checked against this disk.
      if (entry.decision !== "trusted" || !isAbsolute(key)) continue;
      if (!(await exists(key))) staleFolderTrust.push({ key, decidedAt: entry.decidedAt });
    }
    return {
      ...base,
      ...(caches.length > 0 ? { caches } : {}),
      ...(staleFolderTrust.length > 0 ? { staleFolderTrust } : {}),
    };
  }

  async function readJournal(): Promise<DoctorRepairEntry[]> {
    let raw: string;
    try {
      raw = await readFile(deps.journalPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    return doctorRepairJournalSchema.parse(JSON.parse(raw)).entries;
  }

  async function writeJournal(entries: DoctorRepairEntry[]): Promise<void> {
    await mkdir(dirname(deps.journalPath), { recursive: true, mode: 0o700 });
    const temporary = `${deps.journalPath}.${process.pid}.${randomUUID()}.tmp`;
    const kept = entries.slice(-DOCTOR_REPAIR_JOURNAL_LIMIT);
    // A set-aside cache whose entry was undone or leaves the journal can no longer be restored.
    for (const entry of entries) {
      if (entry.repair === "clear-cache" && (entry.undoneAt || !kept.includes(entry))) {
        await rm(join(setAsideRoot, entry.id), { recursive: true, force: true }).catch(() => undefined);
      }
    }
    const body = doctorRepairJournalSchema.parse({ version: 1, entries: kept });
    try {
      await writeFile(temporary, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
      await chmod(temporary, 0o600);
      await rename(temporary, deps.journalPath);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** The current value a repair changes, for the journal and for undo's stale check. */
  async function currentValue(repair: DoctorRepairEntry["repair"], target: string): Promise<unknown> {
    if (repair === "clear-cache") {
      const cache = cacheById(target);
      return { present: cache ? await exists(cache.path) : false };
    }
    if (repair === "remove-stale-folder-trust") return { entry: (await readTrust())[target] ?? null };
    const facts = await deps.readFacts();
    switch (repair) {
      case "enable-default-model": {
        const { providerId, modelId } = splitModelKey(target);
        const model = facts.providers.find((p) => p.providerId === providerId)?.models.find((m) => m.modelId === modelId);
        return { enabled: model?.enabled ?? null };
      }
      case "enable-default-provider":
        return { enabled: facts.providers.find((p) => p.providerId === target)?.enabled ?? null };
      case "choose-default-model":
      case "clear-default-model":
        return { defaultSelection: facts.defaultSelection ?? null };
    }
  }

  async function write(repair: DoctorRepairEntry["repair"], target: string, value: unknown, entryId: string): Promise<void> {
    switch (repair) {
      case "clear-cache": {
        const cache = cacheById(target);
        if (!cache) throw new Error("This cache is not registered on this Host.");
        const setAside = join(setAsideRoot, entryId);
        if ((value as { present: boolean }).present) await moveDirectory(setAside, cache.path);
        else await moveDirectory(cache.path, setAside);
        return;
      }
      case "remove-stale-folder-trust":
        await writeTrustEntry(target, (value as { entry: FolderTrustEntry | null }).entry);
        return;
      case "enable-default-model": {
        const { providerId, modelId } = splitModelKey(target);
        await deps.setModelEnabled(providerId, modelId, (value as { enabled: boolean }).enabled);
        return;
      }
      case "enable-default-provider":
        await deps.setProviderEnabled(target, (value as { enabled: boolean }).enabled);
        return;
      case "choose-default-model":
      case "clear-default-model": {
        const selection = (value as { defaultSelection: Selection | null }).defaultSelection;
        await deps.saveDefaultModel(selection ?? undefined);
        return;
      }
    }
  }

  function targetValue(repair: DoctorRepairEntry["repair"], target: string): unknown {
    switch (repair) {
      case "clear-cache":
        return { present: false };
      case "remove-stale-folder-trust":
        return { entry: null };
      case "enable-default-model":
      case "enable-default-provider":
        return { enabled: true };
      case "choose-default-model":
        return { defaultSelection: splitModelKey(target) };
      case "clear-default-model":
        return { defaultSelection: null };
    }
  }

  return {
    async analyzeDoctorReport(input) {
      const request = doctorRepairAnalyzeRequestSchema.parse(input);
      const [report, facts] = await Promise.all([deps.runChecks(request), readFacts()]);
      const candidates = eligibleDoctorRepairs(facts);
      if (candidates.length === 0) return { proposals: [], refused: [], eligible: 0 };
      const answer = await deps.generateText({ ...request, prompt: buildDoctorRepairPrompt(report, candidates, doctorRepairFindings(facts)) });
      const { proposals, refused } = parseDoctorRepairReply(answer.text, candidates);
      return { proposals, refused, model: answer.selection, eligible: candidates.length };
    },

    applyDoctorRepair(input) {
      return serial(async () => {
        const request = doctorRepairApplyRequestSchema.parse(input);
        const candidate = eligibleDoctorRepairs(await readFacts()).find(
          (entry) => entry.repair === request.repair && entry.target === request.target,
        );
        if (!candidate) throw new Error("This repair no longer applies. Run the checks again.");
        const before = await currentValue(request.repair, request.target);
        const after = targetValue(request.repair, request.target);
        const id = randomUUID();
        await write(request.repair, request.target, after, id);
        const entry: DoctorRepairEntry = {
          id,
          repair: request.repair,
          target: request.target,
          change: candidate.change,
          appliedAt: now(),
          before,
          after,
        };
        await writeJournal([...(await readJournal()), entry]);
        return entry;
      });
    },

    undoDoctorRepair(input) {
      return serial(async () => {
        const { entryId } = doctorRepairUndoRequestSchema.parse(input);
        const entries = await readJournal();
        const index = entries.findIndex((entry) => entry.id === entryId);
        const entry = entries[index];
        if (!entry) throw new Error("This repair is not in the journal.");
        if (entry.undoneAt) throw new Error("This repair was already undone.");
        if (!sameSelection(await currentValue(entry.repair, entry.target), entry.after)) {
          throw new Error("This setting changed after the repair; Undo would overwrite that change.");
        }
        await write(entry.repair, entry.target, entry.before, entry.id);
        const undone = { ...entry, undoneAt: now() };
        entries[index] = undone;
        await writeJournal(entries);
        return undone;
      });
    },

    async listDoctorRepairs() {
      return (await readJournal()).reverse();
    },
  };
}
