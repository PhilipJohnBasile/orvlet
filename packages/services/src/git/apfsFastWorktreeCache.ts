// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Opt-in macOS APFS copy-on-write worktree checkout cache via `/bin/cp -cpRP` with Git index stat
// rewriting, clean fallback to `git worktree add`, and immediate cache deletion on disable (row 3296).
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { GitTrust } from "@orvlet/shared/node/hardened-git";
import type { GitCommandProvider } from "./providers/gitCommandProvider.js";

const CHECKOUT_TIMEOUT_MS = 120_000;
const execFileAsync = promisify(execFile);
const [KEEP_PER_REPOSITORY, REBUILD_AFTER_CHANGED_FILES, STAT_BATCH] = [3, 500, 512];
const [ENTRY_FIXED_BYTES, SHA1_BYTES, MODE_TYPE_MASK, MODE_REGULAR, MODE_SYMLINK, MODE_GITLINK] = [62, 20, 0o170000, 0o100000, 0o120000, 0o160000];
const ENTRY_NAME = /^([0-9a-f]{40})-([0-9a-f]{16})$/u;
const TREE_ID = /^[0-9a-f]{40}$/u;
const GIT_FALSE = new Set(["false", "no", "off", "0"]);
const UNSAFE_EXTENSIONS = new Set(["link", "FSMN", "sdir", "UNTR"]);
const [NULL_OID, MIN_GIT] = ["0".repeat(40), [2, 42] as const];
const CHECKOUT_CONFIG = "^(core\\.(autocrlf|eol|symlinks|safecrlf|checkroundtripencoding|precomposeunicode|ignorecase|filemode|attributesfile|sparsecheckout|hookspath)|filter\\.|lfs\\.|extensions\\.)";
const CACHE_INDEX_CONFIG = ["index.version=2", "index.skipHash=false", "core.splitIndex=false", "core.untrackedCache=false", "core.fsmonitor=false", "core.sparseCheckout=false", "checkout.workers=0"].flatMap((s) => ["-c", s]);

export interface GitIndexEntryStat {
  readonly ctimeSeconds: number; readonly ctimeNanoseconds: number;
  readonly mtimeSeconds: number; readonly mtimeNanoseconds: number;
  readonly dev: number; readonly ino: number; readonly uid: number; readonly gid: number; readonly size: number;
  readonly kind: "file" | "executable" | "symlink" | "directory" | "other";
}

export interface ParsedGitIndex {
  readonly bytes: Uint8Array;
  readonly entries: ReadonlyArray<{ readonly offset: number; readonly path: string }>;
}

const decoder = new TextDecoder();
const foldCase = (file: string): string => file.normalize("NFC").toLowerCase();
const kindForMode = (mode: number): GitIndexEntryStat["kind"] => {
  const t = mode & MODE_TYPE_MASK;
  return t === MODE_REGULAR ? (mode & 0o111 ? "executable" : "file") : t === MODE_SYMLINK ? "symlink" : t === MODE_GITLINK ? "directory" : "other";
};

export function parseGitIndex(bytes: Uint8Array): ParsedGitIndex | null {
  if (bytes.length < 12 + SHA1_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const [version, tail] = [view.getUint32(4), bytes.length - SHA1_BYTES];
  if (decoder.decode(bytes.subarray(0, 4)) !== "DIRC" || (version !== 2 && version !== 3)) return null;
  if (!createHash("sha1").update(bytes.subarray(0, tail)).digest().equals(bytes.subarray(tail))) return null;
  const entries: Array<{ offset: number; path: string }> = [];
  let offset = 12;
  for (let index = 0, count = view.getUint32(8); index < count; index += 1) {
    if (offset + ENTRY_FIXED_BYTES > tail) return null;
    const flags = view.getUint16(offset + 60);
    if (flags & (0x8000 | 0x3000)) return null;
    let nameStart = offset + ENTRY_FIXED_BYTES;
    if (flags & 0x4000) {
      if (version < 3 || view.getUint16(nameStart) & 0x4000) return null;
      nameStart += 2;
    }
    const nameLen = flags & 0x0fff;
    const nameEnd = nameLen < 0x0fff ? nameStart + nameLen : bytes.indexOf(0, nameStart);
    if (nameEnd < 0 || bytes[nameEnd] !== 0) return null;
    entries.push({ offset, path: decoder.decode(bytes.subarray(nameStart, nameEnd)) });
    offset += (nameEnd - offset + 8) & ~7;
  }
  while (offset < tail) {
    if (offset + 8 > tail || UNSAFE_EXTENSIONS.has(decoder.decode(bytes.subarray(offset, offset + 4)))) return null;
    offset += 8 + view.getUint32(offset + 4);
  }
  return offset === tail ? { bytes, entries } : null;
}

export function restatGitIndex(parsed: ParsedGitIndex, stats: ReadonlyArray<GitIndexEntryStat | undefined>, options: { readonly verify: boolean }): Uint8Array | null {
  const bytes = new Uint8Array(parsed.bytes);
  const view = new DataView(bytes.buffer);
  const seenFiles = new Set<string>();
  for (const [index, { offset }] of parsed.entries.entries()) {
    const [entryStat, kind] = [stats[index], kindForMode(view.getUint32(offset + 24))];
    if (entryStat === undefined) {
      if (kind !== "directory") return null;
      continue;
    }
    if (entryStat.kind !== kind) return null;
    if (kind !== "directory") {
      const fileKey = `${entryStat.dev}:${entryStat.ino}`;
      if (seenFiles.has(fileKey)) return null;
      seenFiles.add(fileKey);
      if (options.verify && (view.getUint32(offset + 8) !== entryStat.mtimeSeconds || view.getUint32(offset + 12) !== entryStat.mtimeNanoseconds || view.getUint32(offset + 36) !== entryStat.size)) return null;
    }
    const fields = [entryStat.ctimeSeconds, entryStat.ctimeNanoseconds, entryStat.mtimeSeconds, entryStat.mtimeNanoseconds, entryStat.dev, entryStat.ino];
    fields.forEach((v, i) => view.setUint32(offset + i * 4, v));
    view.setUint32(offset + 28, entryStat.uid);
    view.setUint32(offset + 32, entryStat.gid);
    view.setUint32(offset + 36, entryStat.size);
  }
  const tail = bytes.length - SHA1_BYTES;
  bytes.set(createHash("sha1").update(bytes.subarray(0, tail)).digest(), tail);
  return bytes;
}

export function gitIndexEntryStat(info: { readonly ctimeNs: bigint; readonly mtimeNs: bigint; readonly dev: bigint; readonly ino: bigint; readonly uid: bigint; readonly gid: bigint; readonly size: bigint; readonly mode: bigint }): GitIndexEntryStat {
  const [u32, billion, type] = [0xffff_ffffn, 1_000_000_000n, Number(info.mode) & MODE_TYPE_MASK];
  return {
    ctimeSeconds: Number((info.ctimeNs / billion) & u32), ctimeNanoseconds: Number(info.ctimeNs % billion),
    mtimeSeconds: Number((info.mtimeNs / billion) & u32), mtimeNanoseconds: Number(info.mtimeNs % billion),
    dev: Number(info.dev & u32), ino: Number(info.ino & u32), uid: Number(info.uid & u32), gid: Number(info.gid & u32), size: Number(info.size & u32),
    kind: type === MODE_REGULAR ? (Number(info.mode) & 0o111 ? "executable" : "file") : type === MODE_SYMLINK ? "symlink" : type === 0o040000 ? "directory" : "other",
  };
}

export type ApfsCloneEntry = (source: string, destination: string) => Promise<void>;

export const defaultApfsCloneEntry: ApfsCloneEntry = async (source, destination) => {
  await execFileAsync("/bin/cp", ["-cpRP", source, destination], { windowsHide: true });
};

function parentDirectories(paths: Iterable<string>): Set<string> {
  const dirs = new Set([""]);
  for (const entryPath of paths) {
    for (let slash = entryPath.lastIndexOf("/"); slash > 0; slash = entryPath.lastIndexOf("/", slash - 1)) {
      const dir = entryPath.slice(0, slash);
      if (dirs.has(dir)) break;
      dirs.add(dir);
    }
  }
  return dirs;
}

const namesFilter = (output: string): boolean => output.split("\0").some((field, i) => i % 3 === 1 && field === "filter");

export interface ApfsFastWorktreeCacheOptions {
  readonly cacheDir: string;
  readonly git: GitCommandProvider;
  readonly platform?: NodeJS.Platform;
  readonly cloneEntry?: ApfsCloneEntry;
  readonly homeDirectory?: string;
  readonly enabled?: boolean;
}

export interface ApfsFastWorktreeCreateInput {
  readonly cwd: string;
  readonly worktreePath: string;
  readonly branch?: string;
  readonly refName: string;
  readonly gitArgsPrefix?: readonly string[];
  readonly runPostCheckoutHook?: boolean;
  readonly fastCheckout?: boolean;
  readonly sparseCheckout?: boolean;
}

export interface ApfsFastWorktreeCreateResult {
  readonly mode: "fast-cache" | "git-worktree";
  readonly worktreePath: string;
}

export interface ApfsFastWorktreeCache {
  isEnabled(): boolean;
  setEnabled(enabled: boolean): Promise<void>;
  currentGeneration(): number;
  createWorktree(input: ApfsFastWorktreeCreateInput): Promise<ApfsFastWorktreeCreateResult>;
  build(worktreePath: string, generationAtStart?: number): Promise<boolean>;
  clear(): Promise<void>;
}

interface CacheEntry { readonly directory: string; readonly tree: string; readonly fingerprint: string; readonly mtimeMs: number }

export function createApfsFastWorktreeCache(options: ApfsFastWorktreeCacheOptions): ApfsFastWorktreeCache {
  const [platform, cloneEntry, home, { cacheDir, git }] = [options.platform ?? process.platform, options.cloneEntry ?? defaultApfsCloneEntry, options.homeDirectory ?? homedir(), options];
  let [enabled, generation, buildChain] = [options.enabled === true, 0, Promise.resolve() as Promise<unknown>];
  let gitSupportedPromise: Promise<boolean> | undefined;

  const runGit = async (cwd: string, args: string[], trust: GitTrust = "read", env?: NodeJS.ProcessEnv, timeoutMs?: number): Promise<string | null> => {
    const res = await git.run({ cwd, args, trust, ...(timeoutMs ? { timeoutMs } : {}), ...(env ? { env } : {}), maxOutputBytes: 64 * 1024 * 1024 });
    return res.exitCode === 0 && !res.timedOut && !res.outputTruncated ? res.stdout : null;
  };
  const exists = (p: string): Promise<boolean> => lstat(p).then(() => true, () => false);
  const checkGitSupported = (cwd: string): Promise<boolean> =>
    (gitSupportedPromise ??= runGit(cwd, ["version"]).then((s) => {
      const m = s?.match(/git version (\d+)\.(\d+)/u);
      return Boolean(m && (Number(m[1]) > MIN_GIT[0] || (Number(m[1]) === MIN_GIT[0] && Number(m[2]) >= MIN_GIT[1])));
    }));
  const discardDir = async (target: string): Promise<void> => {
    const trashed = `${target}.trash-${randomUUID()}`;
    await rename(target, trashed).catch(() => undefined);
    await rm(trashed, { recursive: true, force: true }).catch(() => undefined);
    await rm(target, { recursive: true, force: true }).catch(() => undefined);
  };
  const describeTarget = async (cwd: string, rev: string) => {
    const stdout = await runGit(cwd, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-object-format", `${rev}^{commit}`, `${rev}^{tree}`]);
    const [gitDir, commonDir, objectFormat, commit, tree] = stdout?.trim().split("\n") ?? [];
    if (!gitDir || !commonDir || objectFormat !== "sha1" || !commit || !tree || !TREE_ID.test(tree)) return null;
    const repoKey = createHash("sha256").update(await realpath(commonDir).catch(() => commonDir)).digest("hex").slice(0, 16);
    return { gitDir, commonDir, commit, tree, indexHook: join(commonDir, "hooks", "post-index-change"), bucket: join(cacheDir, repoKey) };
  };
  const computeFingerprint = async (cwd: string, commonDir: string): Promise<string | null> => {
    const config = (await runGit(cwd, ["config", "--null", "--get-regexp", CHECKOUT_CONFIG])) ?? "";
    const pairs = config.split("\0").filter(Boolean).map((p) => (p.includes("\n") ? ([p.slice(0, p.indexOf("\n")), p.slice(p.indexOf("\n") + 1)] as const) : ([p, ""] as const)));
    const sparse = pairs.findLast(([k]) => k === "core.sparsecheckout")?.[1];
    if (sparse !== undefined && !GIT_FALSE.has(sparse.toLowerCase())) return null;
    const hooksPath = pairs.findLast(([k]) => k === "core.hookspath")?.[1];
    if (hooksPath && hooksPath !== "/dev/null" && (await exists(resolve(cwd, hooksPath.replace(/^~(?=$|\/)/u, home), "post-index-change")))) return null;
    const attrFile = pairs.findLast(([k]) => k === "core.attributesfile")?.[1]?.replace(/^~(?=$|\/)/u, home);
    if (attrFile !== undefined && !isAbsolute(attrFile)) return null;
    const attrPaths = [join(commonDir, "info", "attributes"), attrFile ?? join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "git", "attributes")];
    const hash = createHash("sha256").update(config);
    for (const file of attrPaths) hash.update("\0").update(await readFile(file, "utf8").catch(() => ""));
    return hash.digest("hex").slice(0, 16);
  };
  const listEntries = async (bucket: string): Promise<CacheEntry[]> => {
    const entries: CacheEntry[] = [];
    for (const name of await readdir(bucket).catch(() => [])) {
      const m = ENTRY_NAME.exec(name);
      const info = m ? await stat(join(bucket, name)).catch(() => null) : null;
      if (m && info?.isDirectory()) entries.push({ directory: join(bucket, name), tree: m[1]!, fingerprint: m[2]!, mtimeMs: info.mtimeMs });
    }
    return entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  };
  const restateIndexFile = async (source: string, target: string, root: string, verify: boolean) => {
    const parsed = parseGitIndex(await readFile(source));
    if (!parsed) return null;
    const paths = parsed.entries.map((e) => e.path);
    const stats: Array<GitIndexEntryStat | undefined> = [];
    for (let i = 0; i < paths.length; i += STAT_BATCH) {
      stats.push(...(await Promise.all(paths.slice(i, i + STAT_BATCH).map((p) => lstat(join(root, p), { bigint: true }).then(gitIndexEntryStat, (e: NodeJS.ErrnoException) => { if (e.code === "ENOENT") return undefined; throw e; })))));
    }
    const restated = restatGitIndex(parsed, stats, { verify });
    if (!restated) return null;
    const temp = `${target}.orvlet-${randomUUID()}`;
    await writeFile(temp, restated);
    await rename(temp, target);
    return { paths, stats };
  };
  const readDirTimes = (root: string, dirs: readonly string[]) =>
    Promise.all(dirs.map((d) => lstat(d === "" ? root : join(root, d), { bigint: true }).then((s) => String(s.mtimeNs), () => "missing")));
  const directoriesUnchanged = async (entry: CacheEntry): Promise<boolean> => {
    const raw = (await readFile(join(entry.directory, "directories"), "utf8").catch(() => "")).split("\0").slice(0, -1);
    const dirs = raw.filter((_, i) => i % 2 === 1);
    const current = await readDirTimes(join(entry.directory, "files"), dirs);
    return dirs.length > 0 && current.every((t, i) => t === raw[i * 2]);
  };
  const changedPaths = async (cwd: string, from: string, to: string) => {
    const stdout = await runGit(cwd, ["diff-tree", "-r", "-z", "--name-status", "--no-renames", from, to]);
    if (stdout === null) return null;
    const [fields, added, deleted, written] = [stdout.split("\0"), [] as string[], [] as string[], [] as string[]];
    let [count, attributes] = [0, false];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const [status, file] = [fields[i]!, fields[i + 1]!];
      count += 1;
      if (file === ".gitattributes" || file.endsWith("/.gitattributes")) attributes = true;
      if (status === "A") added.push(file); else if (status === "D") deleted.push(file);
      if (status !== "D") written.push(file);
    }
    return { count, attributes, added, deleted, written };
  };
  const treeUsesFilter = async (cwd: string, gitDir: string, bucket: string, tree: string): Promise<boolean> => {
    const tempIndex = join(bucket, `.attr-${randomUUID()}`);
    const env = { GIT_DIR: gitDir, GIT_INDEX_FILE: tempIndex };
    try {
      if ((await runGit(cwd, [...CACHE_INDEX_CONFIG, "read-tree", tree], "internal-write", env)) === null) return true;
      const listed = await runGit(cwd, ["ls-files", "-z"], "read", env);
      if (listed === null) return true;
      const files = listed.split("\0").filter(Boolean);
      for (let i = 0; i < files.length; i += 200) {
        const out = await runGit(cwd, ["check-attr", "--cached", "--all", "-z", "--", ...files.slice(i, i + 200)], "read", env);
        if (out === null || namesFilter(out)) return true;
      }
      return false;
    } finally {
      await rm(tempIndex, { force: true }).catch(() => undefined);
    }
  };
  const tryFastCreate = async (input: ApfsFastWorktreeCreateInput): Promise<boolean> => {
    if (platform !== "darwin" || !(await checkGitSupported(input.cwd))) return false;
    const worktreePath = resolve(input.cwd, input.worktreePath);
    if (input.branch && (await runGit(input.cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${input.branch}`])) !== null) return false;
    const requested = await describeTarget(input.cwd, input.refName);
    const entries = requested ? await listEntries(requested.bucket) : [];
    if (!requested || entries.length === 0) return false;
    const parent = dirname(worktreePath);
    await mkdir(parent, { recursive: true });
    const [bStat, pStat] = await Promise.all([stat(requested.bucket).catch(() => null), stat(parent).catch(() => null)]);
    if (!bStat || !pStat || bStat.dev !== pStat.dev) return false;
    const prefix = input.gitArgsPrefix ?? [];
    if ((await runGit(input.cwd, [...prefix, "worktree", "add", "--no-checkout", ...(input.branch ? ["-b", input.branch] : []), "--", worktreePath, input.refName], "user-action")) === null) return false;
    const rollback = async () => {
      await runGit(input.cwd, ["worktree", "remove", "--force", "--", worktreePath], "internal-write");
      if (input.branch) await runGit(input.cwd, ["branch", "-D", "--", input.branch], "internal-write");
    };
    try {
      const target = await describeTarget(worktreePath, "HEAD");
      const fp = target ? await computeFingerprint(worktreePath, target.commonDir) : null;
      if (!target || !fp || (await exists(target.indexHook))) { await rollback(); return false; }
      const compatible = entries.filter((e) => e.fingerprint === fp);
      let [base, diff] = [compatible.find((e) => e.tree === target.tree), null as Awaited<ReturnType<typeof changedPaths>>];
      for (const candidate of base ? [] : compatible) {
        const d = await changedPaths(worktreePath, candidate.tree, target.tree);
        if (d && !d.attributes) { base = candidate; diff = d; break; }
      }
      if (!base || !(await directoriesUnchanged(base))) { if (base) await discardDir(base.directory); await rollback(); return false; }
      for (const item of await readdir(join(base.directory, "files"))) await cloneEntry(join(base.directory, "files", item), join(worktreePath, item));
      const restated = (await directoriesUnchanged(base)) && !(await exists(target.indexHook)) ? await restateIndexFile(join(base.directory, "index"), join(target.gitDir, "index"), worktreePath, true) : null;
      if (!restated) { await discardDir(base.directory); await rollback(); return false; }
      if (base.tree !== target.tree && diff) {
        const kept = restated.paths.filter((f) => !diff.deleted.includes(f));
        const [names, spellings] = [new Set(kept.map(foldCase)), new Map([...parentDirectories(kept)].map((d) => [foldCase(d), d]))];
        for (const file of diff.added) {
          if (names.has(foldCase(file))) { await rollback(); return false; }
          names.add(foldCase(file));
          for (const dir of parentDirectories([file])) {
            if (spellings.has(foldCase(dir)) && spellings.get(foldCase(dir)) !== dir) { await rollback(); return false; }
            spellings.set(foldCase(dir), dir);
          }
        }
        for (let i = 0; i < diff.written.length; i += 200) {
          const out = await runGit(worktreePath, ["check-attr", "--all", "-z", "--", ...diff.written.slice(i, i + 200)]);
          if (out === null || namesFilter(out)) { await rollback(); return false; }
        }
        if ((await runGit(worktreePath, ["-c", "checkout.workers=0", "read-tree", "-m", "-u", base.tree, target.tree], "internal-write", undefined, CHECKOUT_TIMEOUT_MS)) === null || (await exists(target.indexHook))) { await rollback(); return false; }
      }
      const nowSec = Date.now() / 1000;
      await Promise.all([utimes(base.directory, nowSec, nowSec).catch(() => undefined), utimes(requested.bucket, nowSec, nowSec).catch(() => undefined)]);
      if (input.runPostCheckoutHook !== false) {
        const hook = await git.run({ cwd: worktreePath, args: [...prefix, "hook", "run", "--ignore-missing", "post-checkout", "--", NULL_OID, target.commit, "1"], trust: "user-action", env: { LANGUAGE: "C" } });
        if (hook.exitCode !== 0) throw new Error(`post-checkout hook failed: ${(hook.stderr || hook.stdout).trim() || hook.exitCode}`);
      }
      return true;
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("post-checkout hook failed:")) throw error;
      await rollback();
      return false;
    }
  };
  const buildImpl = async (worktreePath: string, genAtStart: number): Promise<boolean> => {
    if (platform !== "darwin" || !enabled || genAtStart !== generation || !(await checkGitSupported(worktreePath))) return false;
    const target = await describeTarget(worktreePath, "HEAD");
    const fp = target ? await computeFingerprint(worktreePath, target.commonDir) : null;
    if (!target || !fp) return false;
    await mkdir(target.bucket, { recursive: true });
    const compatible = (await listEntries(target.bucket)).filter((e) => e.fingerprint === fp);
    if (compatible.some((e) => e.tree === target.tree)) return true;
    for (const entry of compatible) {
      const diff = await changedPaths(worktreePath, entry.tree, target.tree);
      if (diff && !diff.attributes && diff.count < REBUILD_AFTER_CHANGED_FILES) return true;
    }
    if (await treeUsesFilter(worktreePath, target.gitDir, target.bucket, target.tree)) return false;
    const staging = join(target.bucket, `.staging-${randomUUID()}`);
    const [stagingFiles, stagingIndex] = [join(staging, "files"), join(staging, "index")];
    await mkdir(stagingFiles, { recursive: true });
    try {
      const env = { GIT_DIR: target.gitDir, GIT_WORK_TREE: stagingFiles, GIT_INDEX_FILE: stagingIndex };
      const checkedOut = await runGit(worktreePath, [...CACHE_INDEX_CONFIG, "read-tree", "--reset", "-u", target.tree], "internal-write", env, CHECKOUT_TIMEOUT_MS);
      const recorded = checkedOut !== null ? await restateIndexFile(stagingIndex, stagingIndex, stagingFiles, false) : null;
      if (!recorded) { await discardDir(staging); return false; }
      const dirs = parentDirectories(recorded.paths);
      for (const [i, p] of recorded.paths.entries()) if (recorded.stats[i]?.kind === "directory") dirs.add(p);
      const list = [...dirs];
      if (new Set(list.map(foldCase)).size !== list.length) { await discardDir(staging); return false; }
      await Promise.all(list.map((d) => utimes(d === "" ? stagingFiles : join(stagingFiles, d), 1_000_000, 1_000_000)));
      const times = await readDirTimes(stagingFiles, list);
      await writeFile(join(staging, "directories"), list.map((d, i) => `${times[i]}\0${d}\0`).join(""), "utf8");
      if (!enabled || generation !== genAtStart) { await discardDir(staging); return false; }
      await rename(staging, join(target.bucket, `${target.tree}-${fp}`));
      for (const old of (await listEntries(target.bucket)).slice(KEEP_PER_REPOSITORY)) await discardDir(old.directory);
      return true;
    } catch {
      await discardDir(staging);
      return false;
    }
  };
  const clear = async (): Promise<void> => { generation += 1; await discardDir(cacheDir); };
  return {
    isEnabled: () => enabled,
    async setEnabled(next: boolean): Promise<void> { enabled = next; if (!next) await clear(); },
    currentGeneration: () => generation,
    clear,
    build(worktreePath: string, generationAtStart = generation): Promise<boolean> {
      const run = buildChain.then(() => buildImpl(worktreePath, generationAtStart));
      buildChain = run.catch(() => undefined);
      return run;
    },
    async createWorktree(input: ApfsFastWorktreeCreateInput): Promise<ApfsFastWorktreeCreateResult> {
      const worktreePath = resolve(input.cwd, input.worktreePath);
      const useFast = (input.fastCheckout ?? enabled) && input.sparseCheckout !== true && platform === "darwin";
      const genAtStart = generation;
      if (useFast && (await tryFastCreate(input))) return { mode: "fast-cache", worktreePath };
      const res = await git.run({
        cwd: input.cwd,
        args: [...(input.gitArgsPrefix ?? []), "worktree", "add", ...(input.sparseCheckout ? ["--no-checkout"] : []), ...(input.branch ? ["-b", input.branch] : []), "--", worktreePath, input.refName],
        trust: "user-action", ...(input.sparseCheckout ? {} : { timeoutMs: CHECKOUT_TIMEOUT_MS }),
      });
      if (res.exitCode !== 0 || res.timedOut) throw new Error((res.stderr || res.stdout).trim() || `git worktree add exited with code ${String(res.exitCode)}`);
      if (useFast) void this.build(worktreePath, genAtStart);
      return { mode: "git-worktree", worktreePath };
    },
  };
}
