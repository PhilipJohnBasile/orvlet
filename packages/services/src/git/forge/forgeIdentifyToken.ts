// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Shared default hosts, read-only token account lookup, and PR action gating for ForgeService.
import type { ForgeCapability, ForgeHostRequest, ForgeKind, ForgePullRequest } from "@orvlet/shared";

export const DEFAULT_FORGE_HOSTS: ReadonlyArray<ForgeHostRequest> = [
  { kind: "github", host: "github.com" },
  { kind: "gitlab", host: "gitlab.com" },
  { kind: "forgejo", host: "codeberg.org" },
  { kind: "bitbucket", host: "bitbucket.org" },
  { kind: "azure-devops", host: "dev.azure.com" },
  { kind: "gitcafe", host: "git.cafe" },
];

/** Actions the interface may offer for one pull request in its current state. */
export function offeredActions(pr: ForgePullRequest, capabilities: ForgeCapability[]): ForgeCapability[] {
  const caps = new Set(capabilities);
  if (pr.state === "open") {
    caps.delete("reopen");
    caps.delete("revert");
    if (pr.draft) caps.delete("merge");
    return [...caps];
  }
  for (const action of [
    "merge", "approve", "request-changes", "line-comment", "request-reviewers", "edit", "restack", "allow-collaboration",
  ] as const) {
    caps.delete(action);
  }
  if (pr.state !== "closed") caps.delete("reopen");
  if (pr.state !== "merged") caps.delete("revert");
  return [...caps];
}

export async function identifyForgeToken(params: {
  fetchImpl: typeof fetch;
  bitbucketApiBase?: string;
  cursorOriginApiBase?: string;
  kind: ForgeKind;
  host: string;
  origin: string;
  token: string;
  email: string | null;
}): Promise<string | null> {
  const { fetchImpl, bitbucketApiBase, cursorOriginApiBase, kind, host, origin, token, email } = params;
  // Account lookup follows the same host the token is for; a failure shows no account, never an error.
  const headers: Record<string, string> = { Accept: "application/json", "User-Agent": "Orvlet" };
  let url: string;
  let pick: (body: Record<string, unknown>) => unknown;
  if (kind === "forgejo" || kind === "gitea") {
    url = `${origin}/api/v1/user`;
    headers.Authorization = `token ${token}`;
    pick = (b) => b.login;
  } else if (kind === "gitlab") {
    url = `${origin}/api/v4/user`;
    headers["PRIVATE-TOKEN"] = token;
    pick = (b) => b.username;
  } else if (kind === "bitbucket") {
    url = `${bitbucketApiBase ?? "https://api.bitbucket.org/2.0"}/user`;
    headers.Authorization = email ? `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}` : `Bearer ${token}`;
    pick = (b) => b.nickname ?? b.display_name;
  } else if (kind === "github") {
    url = host === "github.com" ? "https://api.github.com/user" : `https://${host}/api/v3/user`;
    headers.Authorization = `Bearer ${token}`;
    pick = (b) => b.login;
  } else if (kind === "tanstack-source") {
    url = `${origin}/api/v1/user`;
    headers.Authorization = `Bearer ${token}`;
    pick = (b) => b.username ?? b.login;
  } else if (kind === "cursor-origin") {
    url = `${cursorOriginApiBase ?? "https://api.cursor.com"}/v1/origin/me`;
    headers.Authorization = `Bearer ${token}`;
    pick = (b) => {
      const account = b.account as Record<string, unknown> | undefined;
      return b.email ?? b.username ?? account?.email;
    };
  } else {
    return null;
  }
  const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(8_000) });
  if (!response.ok) return null;
  const value = pick((await response.json()) as Record<string, unknown>);
  return typeof value === "string" ? value : null;
}
