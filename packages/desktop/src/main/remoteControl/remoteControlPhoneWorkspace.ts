/**
 * The Workspace page's routes (row 3218, specs/remote-control.md, "Opt-in phone pages"): projects, files,
 * review, git, terminals and pull requests for one paired phone. Every request passes `gateAdvanced` (the
 * owner's per-device switch plus the scopes) before anything is read; projects are only the owner's phone
 * allowlist and every path is resolved inside its project.
 */
import { listDirectory, PathRefused, previewFile, readMediaFile } from "./remoteControlPhoneFiles.js";
import { BRANCH_NAME, createPhoneGit, createReviewComments, defaultGitRunner, type GitRunner } from "./remoteControlPhoneGit.js";
import { createPhoneTerminals, type TerminalSpawn } from "./remoteControlPhoneTerminals.js";
import { gateAdvanced, refuse, reply, type AdvancedHandler, type PhoneRouteContext } from "./remoteControlPhoneRoutes.js";
import { defaultGhRunner, type GhRunner } from "./remoteControlPullRequests.js";

export interface WorkspaceProject {
  id: string;
  name: string;
  /** An absolute folder on this Mac. Remote projects are never listed. */
  path: string;
}

export interface PhoneWorkspaceDeps {
  projects(): readonly WorkspaceProject[];
  commentsPath: string;
  now(): number;
  runGit?: GitRunner;
  runGh?: GhRunner;
  spawnShell?: TerminalSpawn;
  warn?(message: string): void;
}

const MERGE_METHODS = ["merge", "squash", "rebase"] as const;
const PR_FIELDS = "number,title,state,author,updatedAt,labels,reviewDecision,isDraft,url";
const PR_VIEW_FIELDS = `${PR_FIELDS},body,files,reviewRequests,reviews,comments,statusCheckRollup,headRefName,baseRefName,mergeable`;

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}
const text = (value: unknown, max: number): string => (typeof value === "string" ? value.slice(0, max) : "");
const names = (value: unknown, key: string, max = 100): string[] =>
  (Array.isArray(value) ? value : []).map((entry) => text(asRecord(entry)[key], 120)).filter(Boolean).slice(0, max);

export function createPhoneWorkspace(deps: PhoneWorkspaceDeps) {
  const git = createPhoneGit(deps.runGit ?? defaultGitRunner);
  const gh = deps.runGh ?? defaultGhRunner;
  const comments = createReviewComments(deps.commentsPath, deps.now);
  const terminals = createPhoneTerminals({ now: deps.now, ...(deps.spawnShell ? { spawnShell: deps.spawnShell } : {}) });

  const projectOf = (id: string | null): WorkspaceProject | null => (id ? (deps.projects().find((project) => project.id === id) ?? null) : null);
  const requireConfirm = (body: Record<string, unknown>) => (body.confirm === true ? null : refuse(400, "Confirm this on the phone first."));

  const handler: AdvancedHandler = async (context: PhoneRouteContext) => {
    const { method, device, url } = context;
    const route = context.path.replace(/^phone\/ws\/?/u, "");
    const need = (...scopes: Parameters<typeof gateAdvanced>[2]) => gateAdvanced(device, "workspace", scopes);
    const read = need("filesystem:read");
    if (read) return read;
    if (route === "projects" && method === "GET") {
      return reply(200, { projects: deps.projects().map((project) => ({ id: project.id, name: project.name })) });
    }
    const projectId = url.searchParams.get("project");
    let body: Record<string, unknown> = {};
    if (method === "POST") body = asRecord(await context.readJson());
    const project = projectOf(projectId ?? (typeof body.project === "string" ? body.project : null));
    if (!project) return refuse(404, "That project is not available to this phone.");
    const path = url.searchParams.get("path") ?? (typeof body.path === "string" ? body.path : "");

    try {
      if (route === "files" && method === "GET") return reply(200, { ...(await listDirectory(project.path, path)) });
      if (route === "file" && method === "GET") return reply(200, { ...(await previewFile(project.path, path)) });
      if (route === "raw" && method === "GET") {
        const media = await readMediaFile(project.path, path);
        return { status: 200, body: media.bytes, contentType: media.contentType };
      }
      if (route === "git/status" && method === "GET") {
        const status = await git.status(project.path);
        return status.ok ? reply(200, status) : refuse(409, status.message);
      }
      if (route === "git/branches" && method === "GET") {
        const branches = await git.branches(project.path);
        return branches.ok ? reply(200, branches) : refuse(409, branches.message);
      }
      if (route === "review/diff" && method === "GET") {
        const review = await git.review(project.path, path || undefined);
        return review.ok ? reply(200, review) : refuse(409, review.message);
      }
      if (route === "review/comments" && method === "GET") return reply(200, { comments: await comments.list(project.id, path || undefined) });
      if (route === "review/comments" && method === "POST") {
        const denied = need("source-control:write");
        if (denied) return denied;
        const line = Number(body.line);
        const textValue = text(body.text, 2000).trim();
        if (!Number.isInteger(line) || line < 1 || line > 10_000_000 || (body.side !== "old" && body.side !== "new") || !textValue || !path) return refuse(400, "Pick a line and write a comment.");
        await resolveOrKeep(project.path, path);
        const added = await comments.add({ projectId: project.id, path, line, side: body.side, text: textValue, device: device.name });
        return reply(201, { comment: added });
      }
      const deleteComment = /^review\/comments\/([0-9a-f-]{36})$/u.exec(route);
      if (deleteComment?.[1] && method === "DELETE") {
        const denied = need("source-control:write");
        if (denied) return denied;
        return (await comments.remove(project.id, deleteComment[1])) ? reply(200, { ok: true }) : refuse(404, "That comment is gone.");
      }
      if (route === "git/commit" && method === "POST") {
        const denied = need("source-control:write") ?? requireConfirm(body);
        if (denied) return denied;
        const paths = Array.isArray(body.paths) ? body.paths.filter((entry): entry is string => typeof entry === "string") : [];
        const done = await git.commit(project.path, paths, text(body.message, 2100));
        return done.ok ? reply(200, done) : refuse(409, done.message);
      }
      if (route === "git/switch" && method === "POST") {
        const denied = need("source-control:write") ?? requireConfirm(body);
        if (denied) return denied;
        const branch = text(body.branch, 200);
        if (!BRANCH_NAME.test(branch)) return refuse(400, "That branch name is not valid.");
        const done = await git.switchBranch(project.path, branch);
        return done.ok ? reply(200, done) : refuse(409, done.message);
      }

      // Terminals
      if (route === "terminals" && method === "POST") {
        const denied = need("terminal:read", "terminal:operate");
        if (denied) return denied;
        const opened = terminals.open(device.id, project.id, project.path);
        return opened.ok ? reply(201, { terminalId: opened.id }) : refuse(429, opened.message);
      }
      const terminal = /^terminals\/([0-9a-f-]{36})(\/output|\/input)?$/u.exec(route);
      if (terminal?.[1]) {
        const id = terminal[1];
        if (terminal[2] === "/output" && method === "GET") {
          const denied = need("terminal:read");
          if (denied) return denied;
          const after = Math.max(0, Number(url.searchParams.get("after") ?? "0") || 0);
          const output = await terminals.read(device.id, id, after, 20_000, context.signal);
          return output ? reply(200, output) : refuse(404, "That terminal is closed.");
        }
        if (terminal[2] === "/input" && method === "POST") {
          const denied = need("terminal:operate");
          if (denied) return denied;
          return terminals.write(device.id, id, text(body.data, 8192)) ? reply(200, { ok: true }) : refuse(409, "That terminal is closed or the input is too long.");
        }
        if (!terminal[2] && method === "DELETE") return terminals.close(device.id, id) ? reply(200, { ok: true }) : refuse(404, "That terminal is closed.");
      }

      // Pull requests (the Mac's own `gh` login; nothing is stored or sent to the phone)
      if (route === "pulls" && method === "GET") {
        const listed = JSON.parse(await gh(project.path, ["pr", "list", "--json", PR_FIELDS, "--limit", "30"])) as unknown;
        return reply(200, { pullRequests: (Array.isArray(listed) ? listed : []).map(pullSummary) });
      }
      const pull = /^pulls\/(\d{1,8})(\/edit|\/merge)?$/u.exec(route);
      if (pull?.[1]) {
        const number = pull[1];
        if (!pull[2] && method === "GET") {
          const view = asRecord(JSON.parse(await gh(project.path, ["pr", "view", number, "--json", PR_VIEW_FIELDS])));
          return reply(200, pullDetail(view));
        }
        const denied = pull[2] ? need("source-control:write") : null;
        if (denied) return denied;
        if (pull[2] === "/edit" && method === "POST") {
          const args = ["pr", "edit", number];
          if (typeof body.title === "string" && body.title.trim()) args.push("--title", body.title.trim().slice(0, 300));
          if (typeof body.body === "string") args.push("--body", body.body.slice(0, 20_000));
          if (args.length === 3) return refuse(400, "Change the title or the description.");
          await gh(project.path, args);
          return reply(200, { ok: true });
        }
        if (pull[2] === "/merge" && method === "POST") {
          const unconfirmed = requireConfirm(body);
          if (unconfirmed) return unconfirmed;
          const how = (MERGE_METHODS as readonly unknown[]).includes(body.method) ? (body.method as string) : "squash";
          await gh(project.path, ["pr", "merge", number, `--${how}`]);
          return reply(200, { ok: true });
        }
      }
    } catch (error) {
      if (error instanceof PathRefused) return refuse(400, error.message);
      deps.warn?.(`phone workspace request failed: ${error instanceof Error ? error.message.slice(0, 200) : "unknown"}`);
      return refuse(502, "The Mac could not complete that. Check the project and your GitHub sign-in on the Mac.");
    }
    return null;
  };

  return { handler, terminals, closeDevice: (deviceId: string) => terminals.closeDevice(deviceId), closeAll: () => terminals.closeAll() };
}

async function resolveOrKeep(root: string, path: string): Promise<void> {
  // A comment may sit on a file the diff shows as deleted; only an escape from the project is refused.
  if (path.includes("\0") || path.startsWith("/") || path.split(/[\\/]+/u).includes("..") || path.startsWith(".git")) throw new PathRefused("That path is not inside the project.");
  void root;
}

function pullSummary(raw: unknown) {
  const record = asRecord(raw);
  return {
    number: Number(record.number) || 0,
    title: text(record.title, 300),
    state: text(record.state, 20).toLowerCase(),
    draft: record.isDraft === true,
    author: text(asRecord(record.author).login, 80),
    updatedAt: text(record.updatedAt, 40),
    labels: names(record.labels, "name"),
    reviewDecision: text(record.reviewDecision, 40),
  };
}

function pullDetail(view: Record<string, unknown>) {
  const checks = (Array.isArray(view.statusCheckRollup) ? view.statusCheckRollup : []).slice(0, 60).map((entry) => {
    const check = asRecord(entry);
    return { name: text(check.name ?? check.context, 160), status: text(check.status ?? check.state, 30), conclusion: text(check.conclusion, 30) };
  });
  return {
    ...pullSummary(view),
    body: text(view.body, 20_000),
    head: text(view.headRefName, 200),
    base: text(view.baseRefName, 200),
    mergeable: text(view.mergeable, 30),
    reviewers: [...names(view.reviewRequests, "login"), ...names(view.reviewRequests, "name")].slice(0, 50),
    reviews: (Array.isArray(view.reviews) ? view.reviews : []).slice(0, 50).map((entry) => ({ author: text(asRecord(asRecord(entry).author).login, 80), state: text(asRecord(entry).state, 30), body: text(asRecord(entry).body, 2000) })),
    discussion: (Array.isArray(view.comments) ? view.comments : []).slice(0, 100).map((entry) => ({ author: text(asRecord(asRecord(entry).author).login, 80), body: text(asRecord(entry).body, 4000), at: text(asRecord(entry).createdAt, 40) })),
    files: (Array.isArray(view.files) ? view.files : []).slice(0, 300).map((entry) => ({ path: text(asRecord(entry).path, 500), additions: Number(asRecord(entry).additions) || 0, deletions: Number(asRecord(entry).deletions) || 0 })),
    checks,
  };
}

export type PhoneWorkspace = ReturnType<typeof createPhoneWorkspace>;
