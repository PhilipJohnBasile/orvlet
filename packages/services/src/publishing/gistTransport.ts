// Secret gists through GitHub CLI or the token saved for the host (specs/publishing.md,
// specs/github.md "Authentication, in order"). Only called from an explicit Publish or Revoke.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyGhFailure, gitHubApiBase, runProcess, type ProcessResult } from "../git/githubService.js";

const GH_TIMEOUT_MS = 60_000;
const FETCH_TIMEOUT_MS = 30_000;
const TOKEN_KEY_PREFIX = "github:token:";

export class PublishError extends Error {}

export function isValidGistId(id: string): boolean {
  return /^[A-Za-z0-9]{1,64}$/.test(id);
}

/** `https://gist.github.com/...` for github.com, `https://<host>/...` for GitHub Enterprise. */
export function isExpectedGistUrl(host: string, url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return false;
  return host === "github.com" ? parsed.hostname === "gist.github.com" : parsed.hostname === host.toLowerCase();
}

export interface GistTransportOptions {
  credentialStore?: { load(key: string): Promise<string | null> };
  fetch: typeof fetch;
  env: () => NodeJS.ProcessEnv;
  ghCommand: string;
  homeDir: () => string;
}

export function createGistTransport(options: GistTransportOptions) {
  const { fetch: fetchImpl, env: readEnv, ghCommand, homeDir } = options;

  function ghEnv(host: string): NodeJS.ProcessEnv {
    return {
      ...readEnv(),
      GH_HOST: host,
      GH_PROMPT_DISABLED: "1",
      GH_NO_UPDATE_NOTIFIER: "1",
      GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
      GH_SPINNER_DISABLED: "1",
      NO_COLOR: "1",
      CLICOLOR: "0",
      DO_NOT_TRACK: "1",
      GH_PAGER: "cat",
      PAGER: "cat",
    };
  }

  async function runGh(host: string, args: string[]): Promise<ProcessResult> {
    return runProcess(ghCommand, [...args, "--hostname", host], {
      cwd: homeDir(),
      env: ghEnv(host),
      timeoutMs: GH_TIMEOUT_MS,
    });
  }

  async function loadToken(host: string): Promise<string | null> {
    if (!options.credentialStore) return null;
    try {
      const value = await options.credentialStore.load(`${TOKEN_KEY_PREFIX}${host.toLowerCase()}`);
      return value?.trim() ? value.trim() : null;
    } catch {
      return null;
    }
  }

  async function restCall(host: string, token: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown }> {
    let response: Response;
    try {
      response = await fetchImpl(`${gitHubApiBase(host)}${path}`, {
        method,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "Orvlet",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch {
      throw new PublishError("Could not reach GitHub. Check your network connection.");
    }
    const text = await response.text().catch(() => "");
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, json };
  }

  type Transport = { kind: "gh" } | { kind: "token"; token: string };

  async function chooseTransport(host: string): Promise<Transport> {
    const version = await runProcess(ghCommand, ["--version"], { cwd: homeDir(), env: ghEnv(host), timeoutMs: 5_000 });
    if (!version.notFound && version.exitCode === 0) return { kind: "gh" };
    const token = await loadToken(host);
    if (token) return { kind: "token", token };
    throw new PublishError("Install GitHub CLI or add a GitHub token in Settings → Git.");
  }

  async function createGist(host: string, payload: { description: string; files: Record<string, { content: string }> }): Promise<{ id: string; htmlUrl: string }> {
    const created = await createGistUnchecked(host, payload);
    if (isValidGistId(created.id) && isExpectedGistUrl(host, created.htmlUrl)) return created;
    // An answer that is not a gist link of this host is never stored or shown as the link.
    if (isValidGistId(created.id)) await deleteGist(host, created.id).catch(() => undefined);
    throw new PublishError("GitHub returned an unexpected gist link; the gist was deleted.");
  }

  async function createGistUnchecked(host: string, payload: { description: string; files: Record<string, { content: string }> }): Promise<{ id: string; htmlUrl: string }> {
    const body = { description: payload.description, public: false, files: payload.files };
    const viaToken = async (token: string) => {
      const response = await restCall(host, token, "POST", "/gists", body);
      const json = response.json as { id?: unknown; html_url?: unknown } | null;
      if (response.status === 401) throw new PublishError("The saved GitHub token was rejected.");
      if (response.status < 200 || response.status >= 300 || typeof json?.id !== "string" || typeof json.html_url !== "string") {
        throw new PublishError(`GitHub did not create the gist (HTTP ${response.status}).`);
      }
      return { id: json.id, htmlUrl: json.html_url };
    };
    const transport = await chooseTransport(host);
    if (transport.kind === "token") return viaToken(transport.token);
    const dir = await mkdtemp(join(tmpdir(), "orvlet-gist-"));
    try {
      const input = join(dir, "gist.json");
      await writeFile(input, JSON.stringify(body), { mode: 0o600 });
      const result = await runGh(host, ["api", "--method", "POST", "gists", "--input", input]);
      if (result.notFound) throw new PublishError("GitHub CLI is not installed.");
      if (result.timedOut) throw new PublishError("GitHub CLI did not respond in time.");
      if (result.exitCode !== 0) {
        const failure = classifyGhFailure(result.stderr || result.stdout, result.exitCode);
        if (failure.code === "auth") {
          const token = await loadToken(host);
          if (token) return viaToken(token);
        }
        throw new PublishError(failure.message);
      }
      const json = JSON.parse(result.stdout) as { id?: unknown; html_url?: unknown };
      if (typeof json.id !== "string" || typeof json.html_url !== "string") throw new PublishError("GitHub CLI returned no gist.");
      return { id: json.id, htmlUrl: json.html_url };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** True when deleted or already gone. */
  async function deleteGist(host: string, gistId: string): Promise<void> {
    if (!isValidGistId(gistId)) throw new PublishError("The gist id is not valid.");
    const viaToken = async (token: string) => {
      const response = await restCall(host, token, "DELETE", `/gists/${gistId}`);
      if (response.status === 204 || response.status === 404) return;
      if (response.status === 401) throw new PublishError("The saved GitHub token was rejected.");
      throw new PublishError(`GitHub did not delete the gist (HTTP ${response.status}).`);
    };
    const transport = await chooseTransport(host);
    if (transport.kind === "token") return viaToken(transport.token);
    const result = await runGh(host, ["api", "--method", "DELETE", `gists/${gistId}`]);
    if (result.exitCode === 0) return;
    if (/HTTP 404|Not Found/i.test(`${result.stderr}\n${result.stdout}`)) return;
    if (result.timedOut) throw new PublishError("GitHub CLI did not respond in time.");
    const failure = classifyGhFailure(result.stderr || result.stdout, result.exitCode);
    if (failure.code === "auth") {
      const token = await loadToken(host);
      if (token) return viaToken(token);
    }
    throw new PublishError(failure.message);
  }

  return { createGist, deleteGist };
}
