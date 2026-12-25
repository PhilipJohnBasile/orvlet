/**
 * External-volume storage guard (specs/external-volume-storage-guard.md).
 * Prevents model-making caches, temp directories, and artifact targets from spilling onto the
 * host root disk. Uses Node.js built-ins only (`node:fs/promises`, `node:path`).
 */
import { realpath, stat, statfs } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

export const DEFAULT_MIN_ROOT_FREE_GIB = 20;
const GIB_BYTES = 1024 * 1024 * 1024;

export const EXTERNAL_VOLUME_DEFAULT_SUBPATHS = {
  TMPDIR: "tmp",
  XDG_CACHE_HOME: "cache/xdg",
  HF_HOME: "cache/huggingface",
  HF_HUB_CACHE: "cache/huggingface/hub",
  HF_DATASETS_CACHE: "cache/huggingface/datasets",
  HF_XET_CACHE: "cache/huggingface/xet",
  GOCACHE: "cache/go-build",
  GOMODCACHE: "cache/go-mod",
  GOPATH: "cache/gopath",
  CARGO_HOME: "cache/cargo",
  CARGO_TARGET_DIR: "cache/cargo-target",
  NPM_CONFIG_CACHE: "cache/npm",
  NODE_COMPILE_CACHE: "cache/node-compile",
  CLANG_MODULE_CACHE_PATH: "cache/clang-modules",
  SWIFTPM_MODULECACHE_OVERRIDE: "cache/swiftpm-modules",
} as const;

export type ExternalVolumeEnvVarName = keyof typeof EXTERNAL_VOLUME_DEFAULT_SUBPATHS;

export const REQUIRED_EXTERNAL_ENV_VARS = Object.keys(
  EXTERNAL_VOLUME_DEFAULT_SUBPATHS,
) as readonly ExternalVolumeEnvVarName[];

export interface ExternalVolumeGuardViolation {
  readonly code: string;
  readonly message: string;
  readonly field?: string;
}

export interface ExternalVolumeEnvCheck {
  readonly name: ExternalVolumeEnvVarName;
  readonly value: string | null;
  readonly resolvedPath: string | null;
  readonly expectedDefault: string;
  readonly ok: boolean;
  readonly reason?: string;
}

export interface ExternalVolumeTargetCheck {
  readonly path: string;
  readonly resolvedPath: string | null;
  readonly ok: boolean;
  readonly reason?: string;
}

export interface ExternalVolumeGuardInput {
  readonly volumePath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly targetPaths?: readonly string[];
  readonly minRootFreeGiB?: number;
  readonly rootFreeBytesOverride?: number;
}

export interface ExternalVolumeGuardResult {
  readonly ok: boolean;
  readonly volumePath: string;
  readonly volumeMounted: boolean;
  readonly rootFreeBytes: number | null;
  readonly minRootFreeBytes: number;
  readonly rootFreeOk: boolean;
  readonly envChecks: readonly ExternalVolumeEnvCheck[];
  readonly targetChecks: readonly ExternalVolumeTargetCheck[];
  readonly violations: readonly ExternalVolumeGuardViolation[];
}

function stripTrailingSeparators(normalizedPath: string): string {
  if (normalizedPath === sep) return sep;
  let end = normalizedPath.length;
  while (end > 1 && normalizedPath[end - 1] === sep) end -= 1;
  return normalizedPath.slice(0, end);
}

/**
 * Path-separator-safe containment check: returns true only when `candidatePath` is absolute
 * and either equals `volumeRealPath` or lies strictly beneath `<volumeRealPath>/`.
 * Immune to sibling prefix collisions such as `/Volumes/Vol` vs `/Volumes/Vol2`.
 */
export function isPathWithinVolume(candidatePath: string, volumeRealPath: string): boolean {
  if (!candidatePath || !volumeRealPath) return false;
  if (!isAbsolute(candidatePath) || !isAbsolute(volumeRealPath)) return false;
  const normalizedVolume = stripTrailingSeparators(resolve(volumeRealPath));
  const normalizedCandidate = stripTrailingSeparators(resolve(candidatePath));
  if (normalizedCandidate === normalizedVolume) return true;
  if (normalizedVolume === sep) return normalizedCandidate.startsWith(sep);
  return normalizedCandidate.startsWith(`${normalizedVolume}${sep}`);
}

/** Builds deterministic external-volume paths for all 15 cache/temp environment variables. */
export function buildExternalVolumeEnv(volumePath: string): Record<ExternalVolumeEnvVarName, string> {
  const trimmed = volumePath.trim();
  if (!trimmed) throw new Error("volumePath must be a non-empty directory path.");
  const base = stripTrailingSeparators(resolve(trimmed));
  const result = {} as Record<ExternalVolumeEnvVarName, string>;
  for (const name of REQUIRED_EXTERNAL_ENV_VARS) {
    result[name] = join(base, EXTERNAL_VOLUME_DEFAULT_SUBPATHS[name]);
  }
  return result;
}

function posixSingleQuote(value: string): string {
  return `'${value.replace(/'/gu, "'\\''")}'`;
}

/** Formats POSIX-safe `export VAR='...'` lines for all 15 external-volume cache/temp variables. */
export function formatExternalVolumeEnvExports(volumePath: string): string {
  const envMap = buildExternalVolumeEnv(volumePath);
  const lines = REQUIRED_EXTERNAL_ENV_VARS.map((name) => `export ${name}=${posixSingleQuote(envMap[name])}`);
  return `${lines.join("\n")}\n`;
}

async function resolveWithExistingAncestorRealpath(candidatePath: string): Promise<string> {
  let current = resolve(candidatePath);
  const trailingSegments: string[] = [];
  for (;;) {
    try {
      const canonical = await realpath(current);
      return trailingSegments.length > 0 ? join(canonical, ...trailingSegments.reverse()) : canonical;
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(candidatePath);
      const segment = current.slice(parent.endsWith(sep) ? parent.length : parent.length + 1);
      trailingSegments.push(segment);
      current = parent;
    }
  }
}

async function readRootFreeBytes(): Promise<number | null> {
  try {
    const stats = await statfs("/");
    const available = Number(stats.bavail) * Number(stats.bsize);
    return Number.isFinite(available) && available >= 0 ? available : null;
  } catch {
    return null;
  }
}

/** Evaluates external-volume mount status, root disk free-space floor, 15 cache env vars, and target paths. */
export async function evaluateExternalVolumeGuard(
  input: ExternalVolumeGuardInput,
): Promise<ExternalVolumeGuardResult> {
  const violations: ExternalVolumeGuardViolation[] = [];
  const rawVolume = input.volumePath.trim();
  const resolvedInputVolume = rawVolume ? resolve(rawVolume) : "";

  let volumeMounted = false;
  let effectiveVolumePath = resolvedInputVolume;
  if (!rawVolume) {
    violations.push({
      code: "volume_not_mounted",
      field: "volumePath",
      message: "External volume path must be a non-empty mounted directory.",
    });
  } else {
    try {
      const info = await stat(resolvedInputVolume);
      if (!info.isDirectory()) {
        violations.push({
          code: "volume_not_mounted",
          field: "volumePath",
          message: `External volume path ${JSON.stringify(resolvedInputVolume)} is not a directory.`,
        });
      } else {
        effectiveVolumePath = stripTrailingSeparators(await realpath(resolvedInputVolume));
        volumeMounted = true;
      }
    } catch {
      violations.push({
        code: "volume_not_mounted",
        field: "volumePath",
        message: `External volume path ${JSON.stringify(resolvedInputVolume)} is not mounted or not accessible.`,
      });
    }
  }

  const minRootFreeGiB = input.minRootFreeGiB ?? DEFAULT_MIN_ROOT_FREE_GIB;
  const minGiBValid = typeof minRootFreeGiB === "number" && Number.isFinite(minRootFreeGiB) && minRootFreeGiB >= 0;
  const minRootFreeBytes = minGiBValid ? Math.round(minRootFreeGiB * GIB_BYTES) : Math.round(DEFAULT_MIN_ROOT_FREE_GIB * GIB_BYTES);
  if (!minGiBValid) {
    violations.push({
      code: "invalid_min_root_free_gib",
      field: "minRootFreeGiB",
      message: `minRootFreeGiB must be a non-negative finite number.`,
    });
  }

  let rootFreeBytes: number | null;
  if (input.rootFreeBytesOverride !== undefined) {
    rootFreeBytes =
      typeof input.rootFreeBytesOverride === "number" &&
      Number.isFinite(input.rootFreeBytesOverride) &&
      input.rootFreeBytesOverride >= 0
        ? input.rootFreeBytesOverride
        : null;
  } else {
    rootFreeBytes = await readRootFreeBytes();
  }

  let rootFreeOk = false;
  if (rootFreeBytes === null) {
    violations.push({
      code: "root_free_space_unreadable",
      field: "rootFreeBytes",
      message: "Unable to determine available free space on host root volume (/).",
    });
  } else if (minGiBValid && rootFreeBytes < minRootFreeBytes) {
    const freeGiB = (rootFreeBytes / GIB_BYTES).toFixed(2);
    violations.push({
      code: "root_disk_low_space",
      field: "rootFreeBytes",
      message: `Host root disk free space (${freeGiB} GiB) is below required floor (${minRootFreeGiB} GiB).`,
    });
  } else if (minGiBValid) {
    rootFreeOk = true;
  }

  const defaultBase = effectiveVolumePath || "/Volumes/external";
  const defaults = buildExternalVolumeEnv(defaultBase);

  const envChecks: ExternalVolumeEnvCheck[] = [];
  for (const name of REQUIRED_EXTERNAL_ENV_VARS) {
    const rawValue = input.env[name]?.trim() ?? "";
    const expectedDefault = defaults[name];
    if (!rawValue) {
      const reason = "missing_env_var";
      envChecks.push({ name, value: null, resolvedPath: null, expectedDefault, ok: false, reason });
      violations.push({
        code: reason,
        field: name,
        message: `${name} is unset; expected a path inside ${JSON.stringify(effectiveVolumePath || rawVolume)} (e.g. ${JSON.stringify(expectedDefault)}).`,
      });
      continue;
    }
    if (!isAbsolute(rawValue)) {
      const reason = "relative_env_path";
      envChecks.push({ name, value: rawValue, resolvedPath: null, expectedDefault, ok: false, reason });
      violations.push({
        code: reason,
        field: name,
        message: `${name}=${JSON.stringify(rawValue)} must be an absolute path inside ${JSON.stringify(effectiveVolumePath || rawVolume)}.`,
      });
      continue;
    }
    const resolvedPath = await resolveWithExistingAncestorRealpath(rawValue);
    if (!volumeMounted || !isPathWithinVolume(resolvedPath, effectiveVolumePath)) {
      const reason = "env_path_outside_volume";
      envChecks.push({ name, value: rawValue, resolvedPath, expectedDefault, ok: false, reason });
      violations.push({
        code: reason,
        field: name,
        message: `${name}=${JSON.stringify(rawValue)} (resolved ${JSON.stringify(resolvedPath)}) escapes external volume ${JSON.stringify(effectiveVolumePath || rawVolume)}.`,
      });
      continue;
    }
    envChecks.push({ name, value: rawValue, resolvedPath, expectedDefault, ok: true });
  }

  const targetChecks: ExternalVolumeTargetCheck[] = [];
  for (const rawTarget of input.targetPaths ?? []) {
    const trimmedTarget = rawTarget.trim();
    if (!trimmedTarget || !isAbsolute(trimmedTarget)) {
      const reason = "target_path_outside_volume";
      targetChecks.push({ path: rawTarget, resolvedPath: null, ok: false, reason });
      violations.push({
        code: reason,
        field: rawTarget,
        message: `Target path ${JSON.stringify(rawTarget)} must be an absolute path inside ${JSON.stringify(effectiveVolumePath || rawVolume)}.`,
      });
      continue;
    }
    const resolvedTarget = await resolveWithExistingAncestorRealpath(trimmedTarget);
    if (!volumeMounted || !isPathWithinVolume(resolvedTarget, effectiveVolumePath)) {
      const reason = "target_path_outside_volume";
      targetChecks.push({ path: rawTarget, resolvedPath: resolvedTarget, ok: false, reason });
      violations.push({
        code: reason,
        field: rawTarget,
        message: `Target path ${JSON.stringify(rawTarget)} (resolved ${JSON.stringify(resolvedTarget)}) is outside external volume ${JSON.stringify(effectiveVolumePath || rawVolume)}.`,
      });
      continue;
    }
    targetChecks.push({ path: rawTarget, resolvedPath: resolvedTarget, ok: true });
  }

  const ok = volumeMounted && rootFreeOk && violations.length === 0;
  return {
    ok,
    volumePath: effectiveVolumePath,
    volumeMounted,
    rootFreeBytes,
    minRootFreeBytes,
    rootFreeOk,
    envChecks,
    targetChecks,
    violations,
  };
}
