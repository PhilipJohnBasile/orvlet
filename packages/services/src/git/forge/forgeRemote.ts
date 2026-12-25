// Remote URL parsing and forge kind detection (specs/source-control-forges.md).
import type { ForgeKind } from "@orvlet/shared";

export interface ForgeRemote {
  host: string;
  /** `host:port` when the URL names a non-default HTTP port; used to address a self-hosted server. */
  authority: string;
  /** `http` or `https` when the URL says so; ssh and scp remotes assume https. */
  scheme: "http" | "https";
  /** Server sub-path before the owner (`/gitea`), "" when the server is at the root. */
  subPath: string;
  owner: string;
  repo: string;
  /** Azure DevOps organisation and project; null elsewhere. */
  azure: { organization: string; project: string } | null;
  url: string;
}

const KNOWN_HOSTS: ReadonlyArray<[RegExp, ForgeKind]> = [
  [/^github\.com$/iu, "github"],
  [/^gitlab\.com$/iu, "gitlab"],
  [/^bitbucket\.org$/iu, "bitbucket"],
  [/^codeberg\.org$/iu, "forgejo"],
  [/^(?:[a-z0-9-]+\.)?git\.cafe$/iu, "gitcafe"],
  [/^source\.tanstack\.com$/iu, "tanstack-source"],
  [/^origin\.cursor\.com$/iu, "cursor-origin"],
  [/^(?:ssh\.)?dev\.azure\.com$/iu, "azure-devops"],
  [/\.visualstudio\.com$/iu, "azure-devops"],
];

export function detectForgeKind(host: string, override?: ForgeKind | null): ForgeKind | null {
  if (override) return override;
  const bare = host.replace(/:\d+$/u, "");
  for (const [pattern, kind] of KNOWN_HOSTS) if (pattern.test(bare)) return kind;
  const lower = bare.toLowerCase();
  if (lower.includes("gitlab")) return "gitlab";
  if (lower.includes("forgejo")) return "forgejo";
  if (lower.includes("gitea")) return "gitea";
  if (lower.includes("gitcafe")) return "gitcafe";
  if (lower.includes("github")) return "github";
  return null;
}

function clean(segment: string): string {
  return segment.replace(/\.git$/iu, "");
}

function azureFromPath(host: string, segments: string[], scheme: "http" | "https", url: string): ForgeRemote | null {
  const bare = host.toLowerCase();
  let organization = "";
  let rest = segments;
  if (/\.visualstudio\.com$/iu.test(bare)) {
    organization = bare.replace(/\.visualstudio\.com$/iu, "");
    // Legacy collection URL: /DefaultCollection/<project>/_git/<repo>.
    if (rest[0]?.toLowerCase() === "defaultcollection") rest = rest.slice(1);
  } else if (bare === "ssh.dev.azure.com") {
    // v3/<org>/<project>/<repo>
    if (rest[0] !== "v3" || rest.length < 4) return null;
    return {
      host: "dev.azure.com", authority: "dev.azure.com", scheme: "https", subPath: "",
      owner: rest[2]!, repo: clean(rest[3]!), azure: { organization: rest[1]!, project: rest[2]! }, url,
    };
  } else {
    organization = rest[0] ?? "";
    rest = rest.slice(1);
  }
  const gitAt = rest.indexOf("_git");
  if (!organization || gitAt < 1 || !rest[gitAt + 1]) return null;
  const project = rest.slice(0, gitAt).join("/");
  return {
    host: bare.endsWith(".visualstudio.com") ? "dev.azure.com" : bare,
    authority: bare.endsWith(".visualstudio.com") ? "dev.azure.com" : bare,
    scheme, subPath: "", owner: project, repo: clean(rest[gitAt + 1]!), azure: { organization, project }, url,
  };
}

/** Parses https, http, ssh and scp-style remotes (including `host:owner/repo`). Returns null when no repository is named. */
export function parseForgeRemote(input: string): ForgeRemote | null {
  const url = input.trim();
  if (!url) return null;
  let host: string;
  let authority: string;
  let path: string;
  let scheme: "http" | "https" = "https";
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(url)) {
    let parsed: URL;
    try { parsed = new URL(url); } catch { return null; }
    if (!["https:", "http:", "ssh:", "git:"].includes(parsed.protocol)) return null;
    const web = parsed.protocol === "https:" || parsed.protocol === "http:";
    // A web URL's host keeps a non-default port, so two servers on one machine are two hosts.
    host = (web ? parsed.host : parsed.hostname).toLowerCase();
    authority = host;
    scheme = parsed.protocol === "http:" ? "http" : "https";
    try { path = decodeURIComponent(parsed.pathname); } catch { return null; }
  } else {
    const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/u.exec(url);
    if (!scp) return null;
    host = scp[1]!.toLowerCase();
    authority = host;
    path = `/${scp[2]!}`;
  }
  const segments = path.split("/").filter(Boolean);
  if (/(^|\.)dev\.azure\.com$|\.visualstudio\.com$/iu.test(host)) return azureFromPath(host, segments, scheme, url);
  // Cursor Origin web URLs live under https://cursor.com/codebase/<owner>/<repo> while its Git host is origin.cursor.com.
  const bareHost = host.replace(/:\d+$/u, "");
  if ((bareHost === "cursor.com" || bareHost === "www.cursor.com") && segments[0] === "codebase" && segments.length >= 3) {
    const owner = segments[1]!;
    const repo = clean(segments[2]!);
    if (!owner || !repo) return null;
    return {
      host: "origin.cursor.com",
      authority: "origin.cursor.com",
      scheme: "https",
      subPath: "",
      owner,
      repo,
      azure: null,
      url,
    };
  }
  if (segments.length < 2) return null;
  const repo = clean(segments[segments.length - 1]!);
  const rawOwner = segments[segments.length - 2]!;
  // TanStack Source spells owners with a leading `@` in web and clone URLs (`/@owner/repo`).
  const owner = bareHost === "source.tanstack.com" ? rawOwner.replace(/^(?:@|%40)/iu, "") : rawOwner;
  if (!repo || !owner) return null;
  return { host, authority, scheme, subPath: segments.length > 2 ? `/${segments.slice(0, -2).join("/")}` : "", owner, repo, azure: null, url };
}

/** Parses a pasted pull-request or merge-request page URL into its remote and number. */
export function parseForgePullRequestUrl(input: string): { remote: ForgeRemote; number: number } | null {
  let parsed: URL;
  try { parsed = new URL(input.trim()); } catch { return null; }
  if (!["https:", "http:"].includes(parsed.protocol)) return null;
  const bareHost = parsed.hostname.toLowerCase();
  if (bareHost === "cursor.com" || bareHost === "www.cursor.com") {
    const originMatch = /^\/codebase\/([^/]+\/[^/]+)\/pull\/(\d+)(?:\/.*)?$/u.exec(parsed.pathname);
    if (!originMatch) return null;
    const remote = parseForgeRemote(`${parsed.protocol}//${parsed.host}/codebase/${originMatch[1]}`);
    return remote ? { remote, number: Number(originMatch[2]) } : null;
  }
  const match = /^(.*?)\/(?:-\/)?(?:pulls?|merge_requests|pull-requests|pullrequest)\/(\d+)(?:\/.*)?$/u.exec(parsed.pathname);
  if (!match) return null;
  const remote = parseForgeRemote(`${parsed.protocol}//${parsed.host}${match[1]}`);
  return remote ? { remote, number: Number(match[2]) } : null;
}

/** `host/owner/repo` style key for one repository, used as the CLI `-R` argument. */
export function forgeRepositoryPath(remote: ForgeRemote): string {
  return `${remote.subPath ? `${remote.subPath.slice(1)}/` : ""}${remote.owner}/${remote.repo}`;
}
