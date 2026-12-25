// `orvlet://new?prompt=…&workspace=…&repo=…&provider=…&model=…&pr=…` (specs/orvlet-links.md, "Draft link").
// Pure parsing of an untrusted link. It opens a draft in a matching local project and never sends,
// never changes the permission mode, and never carries a credential.
export const ORVLET_NEW_LINK_LIMITS = { prompt: 8_000, field: 512 } as const;

export interface OrvletNewLink {
  kind: "new";
  /** The draft text after stripping, capped at 8,000 characters. */
  prompt?: string;
  /** An absolute folder path, or empty. */
  workspace?: string;
  /** A repository name (`name` or `owner/name`) to match against open projects. */
  repo?: string;
  provider?: string;
  model?: string;
  pr?: number;
  notices: string[];
}

export type OrvletNewLinkParse = { ok: true; link: OrvletNewLink } | { ok: false; error: string };

const ALLOWED = ["prompt", "workspace", "repo", "provider", "model", "pr"] as const;
const FORBIDDEN_HINT = /^(mode|permission|permissions|permissionmode|approval|yolo|sandbox|auto|autosend|send|submit)$/iu;
// Zero-width, bidi control and invisible formatting characters, and Unicode tag characters.
// eslint-disable-next-line no-misleading-character-class
const HIDDEN = /[​-‏‪-‮⁠-⁤⁦-⁩﻿­᠎]|[\u{E0000}-\u{E007F}]/gu;
// eslint-disable-next-line no-control-regex
const CONTROL_EXCEPT_TEXT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu;

export function isOrvletNewLinkRoute(route: string): boolean {
  return route === "new";
}

export function parseOrvletNewLink(url: URL): OrvletNewLinkParse {
  const values = new Map<string, string>();
  for (const [key, value] of url.searchParams) {
    if (FORBIDDEN_HINT.test(key)) return { ok: false, error: `A link cannot set "${key.slice(0, 40)}"; permissions are never changed by a link.` };
    if (!(ALLOWED as readonly string[]).includes(key)) return { ok: false, error: `The link has an unknown field "${key.slice(0, 40)}".` };
    if (values.has(key)) return { ok: false, error: `The link repeats the field "${key}".` };
    values.set(key, value);
  }
  const notices: string[] = [];
  const link: OrvletNewLink = { kind: "new", notices };
  const rawPrompt = values.get("prompt");
  if (rawPrompt !== undefined) {
    let prompt = rawPrompt.replace(HIDDEN, "").replace(CONTROL_EXCEPT_TEXT, "");
    if (prompt !== rawPrompt) notices.push("Hidden or invisible characters were removed from the prompt.");
    if (prompt.length > ORVLET_NEW_LINK_LIMITS.prompt) {
      prompt = prompt.slice(0, ORVLET_NEW_LINK_LIMITS.prompt);
      notices.push(`The prompt was cut to ${ORVLET_NEW_LINK_LIMITS.prompt.toLocaleString("en-US")} characters.`);
    }
    if (prompt.trim()) link.prompt = prompt;
  }
  for (const key of ["workspace", "repo", "provider", "model"] as const) {
    const raw = values.get(key)?.trim();
    if (!raw) continue;
    const text = raw.replace(HIDDEN, "");
    if (text.length > ORVLET_NEW_LINK_LIMITS.field || /[\u0000-\u001f\u007f-\u009f]/u.test(text)) {
      return { ok: false, error: `The ${key} in the link is not valid.` };
    }
    link[key] = text;
  }
  if (link.workspace && !link.workspace.startsWith("/") && !/^[A-Za-z]:[\\/]/u.test(link.workspace)) {
    return { ok: false, error: "The workspace must be an absolute folder path." };
  }
  const pr = values.get("pr")?.trim();
  if (pr) {
    if (!/^\d{1,8}$/u.test(pr) || Number(pr) < 1) return { ok: false, error: "The pull request must be a number." };
    link.pr = Number(pr);
  }
  return { ok: true, link };
}

/**
 * A draft link for text the user chose (row 3188): `orvlet://new?prompt=…`, plus the project folder, model or pull
 * request when given. The text is capped like a received link and never carries a permission field.
 */
export function buildOrvletNewLink(input: { prompt: string; workspace?: string; provider?: string; model?: string; pr?: number }): string {
  const url = new URL("orvlet://new");
  url.searchParams.set("prompt", input.prompt.slice(0, ORVLET_NEW_LINK_LIMITS.prompt));
  if (input.workspace) url.searchParams.set("workspace", input.workspace);
  if (input.provider) url.searchParams.set("provider", input.provider);
  if (input.model) url.searchParams.set("model", input.model);
  if (input.pr) url.searchParams.set("pr", String(input.pr));
  return url.toString();
}
