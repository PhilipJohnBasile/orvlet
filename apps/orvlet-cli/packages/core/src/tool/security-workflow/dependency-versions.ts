// Locked and declared dependency versions for security_triage advisories (specs/security-workflows.md).
// Pure parsing of the common manifest and lock formats; no network and no advisory data.

export interface FoundVersion {
  file: string;
  version: string;
  /** True for a declared range (package.json), false for a locked version. */
  range: boolean;
}

export const MANIFEST_FILES = ["package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "requirements.txt", "go.mod", "Cargo.lock"] as const;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** Dotted numeric parts of a version; prerelease and build suffixes are ignored. */
export function versionParts(version: string): number[] {
  const core = /(\d+(?:\.\d+)*)/u.exec(version.replace(/^[^\d]*/u, ""))?.[1] ?? "";
  return core ? core.split(".").map((part) => Number(part)) : [];
}

export function compareVersions(left: string, right: string): number {
  const a = versionParts(left);
  const b = versionParts(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

function fromPackageJson(text: string, name: string): FoundVersion[] {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return [];
  }
  const found: FoundVersion[] = [];
  const record = json as Record<string, unknown>;
  for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    const value = (record[section] as Record<string, unknown> | undefined)?.[name];
    if (typeof value === "string") found.push({ file: "package.json", version: value, range: true });
  }
  return found;
}

function fromPackageLock(text: string, name: string): FoundVersion[] {
  let json: { packages?: Record<string, { version?: string }>; dependencies?: Record<string, { version?: string }> };
  try {
    json = JSON.parse(text);
  } catch {
    return [];
  }
  const found: FoundVersion[] = [];
  for (const [key, value] of Object.entries(json.packages ?? {})) {
    if ((key === `node_modules/${name}` || key.endsWith(`/node_modules/${name}`)) && typeof value.version === "string") {
      found.push({ file: "package-lock.json", version: value.version, range: false });
    }
  }
  const direct = json.dependencies?.[name]?.version;
  if (typeof direct === "string") found.push({ file: "package-lock.json", version: direct, range: false });
  return found;
}

/** Locked versions of `name` in the lock or manifest `file`, or declared ranges for package.json. */
export function versionsInFile(file: string, text: string, name: string): FoundVersion[] {
  const escaped = escapeRegExp(name);
  switch (file) {
    case "package.json":
      return fromPackageJson(text, name);
    case "package-lock.json":
      return fromPackageLock(text, name);
    case "pnpm-lock.yaml":
      return [...text.matchAll(new RegExp(`(?:^|[\\s/'"])${escaped}@(\\d[\\w.+-]*)`, "gmu"))].map((match) => ({ file, version: match[1]!, range: false }));
    case "yarn.lock":
      return [...text.matchAll(new RegExp(`^"?${escaped}@[^\\n]*:\\n(?:[ \\t]+[^\\n]*\\n)*?[ \\t]+version:? "?([^"\\n]+)"?`, "gmu"))].map((match) => ({ file, version: match[1]!, range: false }));
    case "requirements.txt":
      return [...text.matchAll(new RegExp(`^${escaped}\\s*(?:==|~=|>=|<=|>|<)\\s*([\\w.]+)`, "gimu"))].map((match) => ({ file, version: match[1]!, range: /[~<>]/u.test(match[0]) }));
    case "go.mod":
      return [...text.matchAll(new RegExp(`^\\s*(?:require\\s+)?(?:\\S*/)?${escaped}\\s+v([\\w.+-]+)`, "gmu"))].map((match) => ({ file, version: match[1]!, range: false }));
    case "Cargo.lock":
      return [...text.matchAll(new RegExp(`name = "${escaped}"\\nversion = "([^"]+)"`, "gu"))].map((match) => ({ file, version: match[1]!, range: false }));
    default:
      return [];
  }
}
