// Design sharing on the Host that owns the workspace (specs/design-mode.md, row 2897): a folder-shaped
// bundle and the opt-in LAN link with per-person view/comment/edit identities.
import { randomBytes } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute } from "node:path";
import { toStandaloneHtml } from "@orvlet/shared/design-export-html";
import { inlineLocalStylesheets } from "./designShareInlining.js";
import type { IArtifactService } from "./artifact.js";
import type { DesignTaskWorkspaceCheck } from "./designDocuments.js";
import {
  containedDir,
  projectRoot,
  readJsonFile,
  sha256Hex,
  writeContainedAtomically,
} from "./designSystemFiles.js";
import {
  DesignShareRoom,
  peopleFrom,
  type DesignShareAccess,
  type DesignShareComment,
  type DesignSharePerson,
  type DesignShareRoomView,
} from "./designShareServer.js";

const BUNDLE_FOLDER = ["design", "share"];
const ROOM_LIMIT = 8;

interface Scope {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface DesignShareBundleRecord {
  version: 1;
  design: string;
  access: DesignShareAccess;
  author: string;
  createdAt: string;
  updatedAt: string;
  people: Array<{ name: string; access: DesignShareAccess }>;
  revisions: Array<{ at: string; author: string; kind: string; sha256: string }>;
}

export interface DesignShareBundleResult {
  folder: string;
  files: string[];
  record: DesignShareBundleRecord;
}

function isAccess(value: unknown): value is DesignShareAccess {
  return value === "view" || value === "comment" || value === "edit";
}

function stemOf(path: string): string {
  return (basename(path).replace(/\.html?$/iu, "") || "design").replace(/[^A-Za-z0-9._-]+/gu, "-").slice(0, 60) || "design";
}

async function readDesign(root: string, designPath: unknown): Promise<{ path: string; html: string; sha256: string }> {
  if (typeof designPath !== "string" || !isAbsolute(designPath)) throw new Error("Choose a design file.");
  const path = await realpath(designPath);
  if (!path.startsWith(`${root}/`) || !/\.html?$/iu.test(path)) throw new Error("The design must be an HTML file inside the project.");
  const info = await lstat(path);
  if (!info.isFile()) throw new Error("The design is not a regular file.");
  const html = (await readFile(path)).toString("utf8");
  return { path, html, sha256: sha256Hex(html) };
}

/** Writes `index.html`, `share.json`, `revisions.json` and `README.txt` in a real folder next to the design. */
export async function writeDesignShareBundle(
  root: string,
  params: { designPath: unknown; access?: unknown; author?: unknown; people?: Array<{ name?: unknown; access?: unknown }>; now?: number },
): Promise<DesignShareBundleResult> {
  const design = await readDesign(root, params.designPath);
  const checked = toStandaloneHtml(await inlineLocalStylesheets(design.path, design.html));
  if (!checked.ok) throw new Error(`Not shared: ${checked.problems[0]}`);
  const access: DesignShareAccess = isAccess(params.access) ? params.access : "view";
  const author = typeof params.author === "string" && params.author.trim() ? params.author.trim().slice(0, 60) : "me";
  const now = new Date(params.now ?? Date.now()).toISOString();
  const folder = await containedDir(root, [...BUNDLE_FOLDER, stemOf(design.path)]);
  const previous = await readJsonFile<DesignShareBundleRecord>(folder, "share.json");
  const people = (params.people ?? [])
    .map((person) => ({
      name: typeof person?.name === "string" ? person.name.trim().slice(0, 60) : "",
      access: isAccess(person?.access) ? person.access : "view" as DesignShareAccess,
    }))
    .filter((person) => person.name.length > 0)
    .slice(0, 12);
  const record: DesignShareBundleRecord = {
    version: 1,
    design: basename(design.path),
    access,
    author: previous?.author ?? author,
    createdAt: previous?.createdAt ?? now,
    updatedAt: now,
    people: people.length > 0 ? people : previous?.people ?? [],
    revisions: [...(previous?.revisions ?? []), { at: now, author, kind: `share-${access}`, sha256: design.sha256 }].slice(-200),
  };
  await writeContainedAtomically(folder, "index.html", checked.html);
  await writeContainedAtomically(folder, "share.json", `${JSON.stringify(record, null, 2)}\n`);
  await writeContainedAtomically(folder, "revisions.json", `${JSON.stringify({ version: 1, revisions: record.revisions }, null, 2)}\n`);
  await writeContainedAtomically(
    folder,
    "README.txt",
    [
      `Shared design: ${record.design}`,
      `Access written here: ${record.access} (a file bundle cannot enforce it).`,
      "",
      "index.html   the design as one self-contained page",
      "share.json   access, author, the people and the creation time",
      "revisions.json  every saved revision with its author and hash",
      "",
      "The LAN link (when the app is open) enforces per-person view, comment and edit.",
    ].join("\n"),
  );
  return { folder, files: ["index.html", "share.json", "revisions.json", "README.txt"], record };
}

/** Reads a bundle's record and design for the app panel. */
export async function readDesignShareBundle(root: string, designPath: unknown): Promise<{ record: DesignShareBundleRecord | null; folder: string }> {
  const design = await readDesign(root, designPath);
  const folder = await containedDir(root, [...BUNDLE_FOLDER, stemOf(design.path)]);
  const record = await readJsonFile<DesignShareBundleRecord>(folder, "share.json");
  return { record, folder };
}

export function withDesignShare(
  service: IArtifactService,
  isTaskWorkspace: DesignTaskWorkspaceCheck,
  now: () => number = Date.now,
): IArtifactService {
  const rooms = new Map<string, { room: DesignShareRoom; root: string; designPath: string }>();
  const admit = async (params: Scope): Promise<string> => {
    if (typeof params?.taskId !== "string" || typeof params.workspacePath !== "string") throw new Error("Sharing needs a task and a project folder.");
    const identity = typeof params.workspaceIdentity === "string" && params.workspaceIdentity.trim() ? params.workspaceIdentity : undefined;
    const root = await projectRoot(params.workspacePath);
    if (!(await isTaskWorkspace({ taskId: params.taskId, workspacePath: params.workspacePath, ...(identity ? { workspaceIdentity: identity } : {}) }))) {
      throw new Error("This task does not belong to that project.");
    }
    return root;
  };
  const roomOf = async (params: Scope & { shareId: unknown }) => {
    const root = await admit(params);
    const found = rooms.get(String(params.shareId));
    if (!found || found.root !== root) throw new Error("That share is not running.");
    return found;
  };
  const viewOf = (entry: { room: DesignShareRoom }): DesignShareRoomView & { thread: DesignShareComment[]; folder?: string } => ({
    ...entry.room.view(),
    thread: entry.room.thread(),
  });

  return {
    ...service,
    writeDesignShareBundle: async (params) => writeDesignShareBundle(await admit(params), params),
    readDesignShareBundle: async (params) => readDesignShareBundle(await admit(params), params.designPath),
    startDesignShare: async (params) => {
      const root = await admit(params);
      const design = await readDesign(root, params.designPath);
      const checked = toStandaloneHtml(await inlineLocalStylesheets(design.path, design.html));
      if (!checked.ok) throw new Error(`Not shared: ${checked.problems[0]}`);
      // One room per design in this host: starting again replaces the old link.
      for (const [id, entry] of rooms) {
        if (entry.root === root && entry.designPath === design.path) {
          await entry.room.stop();
          rooms.delete(id);
        }
      }
      while (rooms.size >= ROOM_LIMIT) {
        const [id, entry] = rooms.entries().next().value as [string, { room: DesignShareRoom }];
        await entry.room.stop();
        rooms.delete(id);
      }
      const people: DesignSharePerson[] = peopleFrom(params.people);
      if (people.length === 0) throw new Error("Add at least one person with a view, comment or edit identity.");
      const shareId = randomBytes(8).toString("hex");
      const room = new DesignShareRoom({
        shareId,
        designPath: design.path,
        designHtml: checked.html,
        people,
        now,
        onSave: async (input) => {
          const current = await readDesign(root, design.path);
          if (current.sha256 !== input.expectedSha256) return { ok: false, status: 409, message: "The design changed meanwhile; reload and try again." };
          const checkedEdit = toStandaloneHtml(input.html);
          if (!checkedEdit.ok) return { ok: false, status: 400, message: `Refused: ${checkedEdit.problems[0]}` };
          await writeContainedAtomically(dirname(current.path), basename(current.path), checkedEdit.html);
          // The folder bundle keeps the author of every saved revision.
          await writeDesignShareBundle(root, {
            designPath: design.path,
            access: "edit",
            author: input.person.name,
            people: people.map((person) => ({ name: person.name, access: person.access })),
            now: now(),
          }).catch(() => undefined);
          return { ok: true, sha256: sha256Hex(checkedEdit.html), html: checkedEdit.html };
        },
      });
      try {
        await room.start();
      } catch (error) {
        await room.stop();
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        throw new Error(code === "EADDRINUSE" ? "No free port is available for the LAN link." : "The LAN link could not start.");
      }
      rooms.set(shareId, { room, root, designPath: design.path });
      const bundle = await readDesignShareBundle(root, design.path).catch(() => null);
      return { ...viewOf({ room }), ...(bundle?.record ? { folder: bundle.folder } : {}) };
    },
    designShareState: async (params) => {
      const entry = await roomOf(params);
      // Pick up a design the app itself saved (direct edit, tweak, agent revision).
      const current = await readDesign(entry.root, entry.designPath);
      if (current.sha256 !== entry.room.currentSha256) entry.room.setDesign(current.html);
      return viewOf(entry);
    },
    designSharePost: async (params) => {
      const entry = await roomOf(params);
      const text = typeof params.text === "string" ? params.text : "";
      if (!text.trim()) throw new Error("The message is empty.");
      entry.room.addMessage({ author: typeof params.author === "string" && params.author.trim() ? params.author.trim() : "agent", access: "agent", kind: "chat", text });
      return { ok: true };
    },
    designShareStop: async (params) => {
      const entry = await roomOf(params);
      await entry.room.stop();
      rooms.delete(String(params.shareId));
      return { ok: true };
    },
  };
}
