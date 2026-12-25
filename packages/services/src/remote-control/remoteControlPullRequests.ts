// Pull requests for the phone's offline reading (row 3051, specs/remote-control.md "Offline pull requests"). Main reads
// them for the projects the owner allowed for the phone, with the GitHub CLI and the sign-in the user already has on
// this Mac (specs/github.md): no token is stored or sent to the phone, and nothing is written to GitHub. Electron-free.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { RemoteControlStartProject } from "@orvlet/shared";
import type { RemotePullRequestDetail, RemotePullRequestSummary } from "./remoteControlHttp.js";

export type GhRunner = (cwd: string, args: string[]) => Promise<string>;

const LIST_LIMIT = 20;
const DIFF_PAGE_CHARS = 6_000;
const DIFF_MAX_PAGES = 40;
const FILES_MAX = 300;
const BODY_MAX_CHARS = 20_000;

export const defaultGhRunner: GhRunner = async (cwd, args) => {
  const { stdout } = await promisify(execFile)("gh", args, { cwd, timeout: 30_000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" } });
  return stdout;
};

/** Cuts a unified diff into pages at line boundaries; the last page says when the diff was cut short. */
export function paginateDiff(diff: string): string[] {
  const pages: string[] = [];
  let current = "";
  let cut = false;
  for (const line of diff.split("\n")) {
    if (current.length + line.length + 1 > DIFF_PAGE_CHARS && current) {
      pages.push(current);
      current = "";
      if (pages.length >= DIFF_MAX_PAGES) { cut = true; break; }
    }
    current += `${line.slice(0, DIFF_PAGE_CHARS)}\n`;
  }
  if (!cut && current) pages.push(current);
  if (cut) pages.push("… The diff is longer than this phone keeps. Open the pull request on your Mac to read the rest.");
  return pages;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

export function createRemotePullRequestSource(deps: { allowlist(): readonly RemoteControlStartProject[]; runGh?: GhRunner; warn?(message: string): void }) {
  const runGh = deps.runGh ?? defaultGhRunner;
  const localProjects = () => deps.allowlist().filter((project) => !project.remote);
  const summary = (project: RemoteControlStartProject, raw: Record<string, unknown>): RemotePullRequestSummary | null => {
    const number = raw.number;
    if (typeof number !== "number" || !Number.isInteger(number) || number < 1) return null;
    return {
      key: `${project.id}~${number}`,
      repository: project.name,
      number,
      title: String(raw.title ?? "").slice(0, 300),
      state: String(raw.state ?? "").toLowerCase(),
      author: String(asRecord(raw.author).login ?? ""),
      updatedAt: String(raw.updatedAt ?? ""),
    };
  };
  return {
    async list(): Promise<RemotePullRequestSummary[]> {
      const out: RemotePullRequestSummary[] = [];
      for (const project of localProjects()) {
        try {
          const parsed: unknown = JSON.parse(await runGh(project.workspace, ["pr", "list", "--json", "number,title,state,author,updatedAt", "--limit", String(LIST_LIMIT)]));
          for (const entry of Array.isArray(parsed) ? parsed : []) {
            const item = summary(project, asRecord(entry));
            if (item) out.push(item);
          }
        } catch (error) {
          // One project without GitHub access does not hide the others.
          deps.warn?.(`pull requests of ${project.name} could not be read: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },
    async read(key: string): Promise<RemotePullRequestDetail | null> {
      const match = /^([0-9A-Za-z-]{1,64})~([0-9]{1,8})$/u.exec(key);
      const project = match ? localProjects().find((candidate) => candidate.id === match[1]) : undefined;
      const number = match ? Number(match[2]) : 0;
      if (!project || number < 1) return null;
      try {
        const view = asRecord(JSON.parse(await runGh(project.workspace, ["pr", "view", String(number), "--json", "number,title,state,author,updatedAt,body,files"])));
        const head = summary(project, view);
        if (!head) return null;
        const diff = await runGh(project.workspace, ["pr", "diff", String(number)]);
        const files = (Array.isArray(view.files) ? view.files : []).slice(0, FILES_MAX).map((file) => {
          const record = asRecord(file);
          return { path: String(record.path ?? ""), additions: Number(record.additions ?? 0) || 0, deletions: Number(record.deletions ?? 0) || 0 };
        });
        return { ...head, body: String(view.body ?? "").slice(0, BODY_MAX_CHARS), guide: null, files, diffPages: paginateDiff(diff) };
      } catch (error) {
        deps.warn?.(`pull request ${number} of ${project.name} could not be read: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      }
    },
  };
}
