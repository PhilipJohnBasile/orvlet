// Internal references (specs/internal-references.md): task, knowledge, skill, agent, GitHub issue
// and pull request, and file references that Read and Grep understand. Pure parsing; each consumer
// applies its own scope and secret checks.

import { z } from "zod";

export const INTERNAL_REFERENCE_SCHEMES = ["task:", "attachment:", "knowledge:", "skill:", "agent:", "issue:", "pr:", "file:"] as const;
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/u;
/** Skill and agent profile names, including plugin-qualified ones (`plugin:skill`). */
const NAMED_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,127}$/u;
const GITHUB_OWNER_REPO_PATTERN = /^[A-Za-z0-9_.-]{1,100}$/u;
const GITHUB_NUMBER_PATTERN = /^[1-9]\d{0,8}$/u;
const MAX_REFERENCE_LENGTH = 4_096;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;

export type InternalReference =
  | { kind: "task"; sessionId: string }
  /** A file attached in another task of this workspace; `name` is absent for the task's attachment list. */
  | { kind: "attachment"; sessionId: string; name?: string }
  | { kind: "knowledge"; collection: string; documentPath: string }
  | { kind: "skill"; name: string }
  | { kind: "agent"; name: string }
  | GitHubInternalReference
  | { kind: "file"; path: string };

/** Read-only issue or pull request of the current workspace's configured GitHub repository. */
export type GitHubInternalReference =
  | { kind: "github"; scheme: "issue"; number: number; owner?: string; repo?: string }
  | { kind: "github"; scheme: "pr"; number: number; owner?: string; repo?: string };

/** Bounded GitHub text returned through the owning Local Host. */
export interface GitHubReferenceDocument {
  scheme: "issue" | "pr";
  repository: { host: string; path: string };
  number: number;
  title: string;
  state: string;
  url: string;
  body: string;
  updatedAt?: string;
  author?: string | null;
}

/** Runtime validation shared by the agent port and the Host protocol boundary. */
const githubInternalReferenceBaseSchema = z
  .object({
    kind: z.literal("github"),
    owner: z.string().regex(GITHUB_OWNER_REPO_PATTERN).refine((value) => value !== "." && value !== "..").optional(),
    repo: z.string().regex(GITHUB_OWNER_REPO_PATTERN).refine((value) => value !== "." && value !== "..").optional(),
    number: z.number().int().min(1).max(999_999_999),
  });

export const githubInternalReferenceSchema = z.discriminatedUnion("scheme", [
  githubInternalReferenceBaseSchema.extend({ scheme: z.literal("issue") }).strict(),
  githubInternalReferenceBaseSchema.extend({ scheme: z.literal("pr") }).strict(),
])
  .refine((value) => (value.owner === undefined) === (value.repo === undefined), {
    message: "A qualified GitHub reference must include both owner and repository.",
  });

/** Host results are bounded before they cross the CLI Protocol boundary. */
export const githubReferenceDocumentSchema = z
  .object({
    scheme: z.enum(["issue", "pr"]),
    repository: z.object({
      host: z.string().min(1).max(253).regex(/^[A-Za-z0-9.-]+$/u),
      path: z.string().min(3).max(1024).regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u),
    }).strict(),
    number: z.number().int().min(1).max(999_999_999),
    title: z.string().max(1024),
    state: z.string().max(40),
    url: z.string().url().max(2048),
    body: z.string().max(128 * 1024),
    updatedAt: z.string().max(100).optional(),
    author: z.string().max(256).nullable().optional(),
  })
  .strict();

export type InternalReferenceParse =
  | { ok: true; reference: InternalReference }
  | { ok: false; error: string }
  /** Not an internal reference at all (a plain path, an http URL, …). */
  | { ok: false; notReference: true };

function decode(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function hasDotSegments(path: string): boolean {
  return path.split("/").some((segment) => segment === "." || segment === "..");
}

/** Whether the text starts with one of the internal schemes (case-insensitive). */
export function looksLikeInternalReference(value: string): boolean {
  const lower = value.trimStart().toLowerCase();
  return (
    lower.startsWith("task://") ||
    lower.startsWith("attachment://") ||
    lower.startsWith("knowledge://") ||
    lower.startsWith("skill://") ||
    lower.startsWith("agent://") ||
    lower.startsWith("issue://") ||
    lower.startsWith("pr://") ||
    lower.startsWith("file://")
  );
}

function parseGitHubReference(value: string, scheme: "issue" | "pr"): GitHubInternalReferenceParse {
  const parts = value.slice(`${scheme}://`.length).split("/");
  let owner: string | undefined;
  let repo: string | undefined;
  let numberText: string | undefined;
  if (parts.length === 1) {
    [numberText] = parts;
  } else if (parts.length === 3) {
    [owner, repo, numberText] = parts;
    if (
      !owner || !repo || !GITHUB_OWNER_REPO_PATTERN.test(owner) || !GITHUB_OWNER_REPO_PATTERN.test(repo) ||
      owner === "." || owner === ".." || repo === "." || repo === ".."
    ) {
      return { ok: false, error: `A ${scheme} repository reference must use ${scheme}://<owner>/<repo>/<number>.` };
    }
  } else {
    return { ok: false, error: `A ${scheme} reference is ${scheme}://<number> or ${scheme}://<owner>/<repo>/<number>.` };
  }
  if (!numberText || !GITHUB_NUMBER_PATTERN.test(numberText)) {
    return { ok: false, error: `A ${scheme} reference needs a positive GitHub item number.` };
  }
  return {
    ok: true,
    reference: {
      kind: "github",
      scheme,
      number: Number(numberText),
      ...(owner && repo ? { owner, repo } : {}),
    },
  };
}

type GitHubInternalReferenceParse =
  | { ok: true; reference: GitHubInternalReference }
  | { ok: false; error: string };

export function parseInternalReference(raw: string): InternalReferenceParse {
  const value = raw.trim();
  if (!looksLikeInternalReference(value)) return { ok: false, notReference: true };
  if (value.length > MAX_REFERENCE_LENGTH) return { ok: false, error: "The reference is too long." };
  if (CONTROL_CHARACTERS.test(value)) return { ok: false, error: "The reference contains control characters." };
  const lower = value.toLowerCase();
  if (lower.startsWith("task://")) {
    const rest = value.slice("task://".length).replace(/\/+$/u, "");
    const id = decode(rest);
    if (!id || !SESSION_ID_PATTERN.test(id)) {
      return { ok: false, error: "A task reference is task://<session id> (letters, digits, - and _)." };
    }
    return { ok: true, reference: { kind: "task", sessionId: id } };
  }
  if (lower.startsWith("attachment://")) {
    const rest = value.slice("attachment://".length);
    const slash = rest.indexOf("/");
    const id = decode(slash < 0 ? rest : rest.slice(0, slash));
    const name = slash < 0 ? "" : decode(rest.slice(slash + 1).replace(/\/+$/u, ""));
    const form = "An attachment reference is attachment://<session id>/<file name>, or attachment://<session id> for the list.";
    if (!id || !SESSION_ID_PATTERN.test(id) || name === null) return { ok: false, error: form };
    if (name && (name.includes("/") || name.includes("\\") || name === "." || name === ".." || name.length > 255)) {
      return { ok: false, error: "An attachment name is a file name, not a path." };
    }
    return { ok: true, reference: { kind: "attachment", sessionId: id, ...(name ? { name } : {}) } };
  }
  for (const kind of ["skill", "agent"] as const) {
    if (!lower.startsWith(`${kind}://`)) continue;
    const name = decode(value.slice(`${kind}://`.length).replace(/\/+$/u, ""));
    if (!name || !NAMED_PATTERN.test(name) || name.split(".").some((part) => part === "")) {
      return { ok: false, error: `A ${kind} reference is ${kind}://<name> (letters, digits, :, _, . and -).` };
    }
    return { ok: true, reference: { kind, name } };
  }
  if (lower.startsWith("knowledge://")) {
    const rest = value.slice("knowledge://".length);
    const slash = rest.indexOf("/");
    if (slash <= 0) return { ok: false, error: "A knowledge reference is knowledge://<collection>/<document path>." };
    const collection = decode(rest.slice(0, slash));
    const documentPath = decode(rest.slice(slash));
    if (!collection || collection.length > 200 || !documentPath || documentPath === "/") {
      return { ok: false, error: "A knowledge reference is knowledge://<collection>/<document path>." };
    }
    if (hasDotSegments(documentPath) || documentPath.includes("\0")) {
      return { ok: false, error: "A knowledge document path may not contain . or .. parts." };
    }
    return { ok: true, reference: { kind: "knowledge", collection, documentPath } };
  }
  if (lower.startsWith("issue://")) return parseGitHubReference(value, "issue");
  if (lower.startsWith("pr://")) return parseGitHubReference(value, "pr");
  // file://<absolute path>; `file://localhost/…` is the same machine. Other hosts are refused.
  // Dot parts are refused as written, before URL parsing would silently resolve them.
  const rawPath = decode(value.slice("file://".length).replace(/[?#].*$/u, ""));
  if (rawPath === null || hasDotSegments(rawPath)) {
    return { ok: false, error: "A file reference may not contain . or .. parts." };
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, error: "The file reference is not a valid file:// URL." };
  }
  if (url.hostname && url.hostname !== "localhost") {
    return { ok: false, error: "A file reference must name a file on this machine (file:///path)." };
  }
  const path = decode(url.pathname);
  if (!path || !path.startsWith("/") || path.includes("\0")) {
    return { ok: false, error: "The file reference is not a valid file:// URL." };
  }
  if (hasDotSegments(path)) return { ok: false, error: "A file reference may not contain . or .. parts." };
  return { ok: true, reference: { kind: "file", path } };
}

/** True when `path` equals `root` or is inside it (both absolute, POSIX separators). */
export function isPathInsideRoot(path: string, root: string): boolean {
  const normalizedRoot = root.replace(/\/+$/u, "") || "/";
  if (normalizedRoot === "/") return path.startsWith("/");
  return path === normalizedRoot || path.startsWith(`${normalizedRoot}/`);
}

export function formatTaskReference(sessionId: string): string {
  return `task://${encodeURIComponent(sessionId)}`;
}

export function formatAttachmentReference(sessionId: string, name?: string): string {
  return `attachment://${encodeURIComponent(sessionId)}${name ? `/${encodeURIComponent(name)}` : ""}`;
}

export function formatKnowledgeReference(collection: string, documentPath: string): string {
  const path = documentPath.startsWith("/") ? documentPath : `/${documentPath}`;
  return `knowledge://${encodeURIComponent(collection)}${path.split("/").map(encodeURIComponent).join("/")}`;
}
