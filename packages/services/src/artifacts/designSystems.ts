// Design systems on the Host that owns the workspace (specs/design-systems.md): adds import,
// listing, versioning and applying to an artifact service, after checking that the task belongs to
// the workspace.
import type { IArtifactService } from "./artifact.js";
import type { DesignTaskWorkspaceCheck } from "./designDocuments.js";
import { collectCodebaseDesignFiles, publishCodebaseDesignSystem } from "./designSystemCodebase.js";
import { projectRoot } from "./designSystemFiles.js";
import { importDesignSystemArchive } from "./designSystemImport.js";
import {
  applyDesignSystemFiles,
  createDesignSystemVersionIn,
  listDesignSystemsIn,
  nextDesignSystemVersion,
  readDesignSystemManifest,
  writeDesignSystemManifest,
} from "./designSystemVersions.js";
import { designSystemTokensCss, isSafeTokenValue, type DesignSystemVersionRecord } from "@orvlet/shared/design-systems";
import { join } from "node:path";
import { readContainedFile, writeContainedAtomically } from "./designSystemFiles.js";

interface WorkspaceScope {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

/** The workspace's published default system, kept in the library so every process sees it (row 2893). */
const DEFAULT_FILE = [".default.json"];

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
}

async function readDefaultSystem(root: string): Promise<{ systemId: string; version: string } | null> {
  try {
    const data = await readContainedFile(join(root, "design", "systems"), DEFAULT_FILE[0]!);
    if (!data) return null;
    const value: unknown = JSON.parse(data.toString("utf8"));
    if (!value || typeof value !== "object") return null;
    const entry = value as { systemId?: unknown; version?: unknown };
    return typeof entry.systemId === "string" && typeof entry.version === "string" ? { systemId: entry.systemId, version: entry.version } : null;
  } catch {
    return null;
  }
}

async function writeDefaultSystem(root: string, value: { systemId: string; version: string } | null): Promise<void> {
  const { containedDir } = await import("./designSystemFiles.js");
  const folder = await containedDir(root, ["design", "systems"]);
  await writeContainedAtomically(folder, DEFAULT_FILE[0]!, `${JSON.stringify(value)}\n`);
}

/** A standalone specimen page for a published version: tokens, component styles and a sample UI. */
async function writeDesignSystemSpecimen(root: string, record: DesignSystemVersionRecord): Promise<string> {
  const systemDir = join(root, "design", "systems", record.systemId);
  const css = [designSystemTokensCss(record)];
  const samples: string[] = [];
  for (const file of record.files.filter((entry) => entry.kind === "component")) {
    const data = await readContainedFile(join(systemDir, "versions", record.version), file.path).catch(() => null);
    if (data) css.push(data.toString("utf8"));
  }
  const classes = record.files.filter((entry) => entry.kind === "component").map((entry) => entry.name).slice(0, 12);
  samples.push('<header class="specimen-nav"><strong>Acme</strong><span>Docs · Pricing · Sign in</span></header>');
  samples.push(`<main><p class="specimen-kicker">${escapeHtml(record.name)} · ${record.version}</p><h1>Specimen page</h1><p>Every token, type step and component below comes from the published version.</p><div class="specimen-row"><article class="specimen-card"><h2>Card</h2><p>Body text on the surface colour.</p><div class="specimen-actions"><button>Button</button><input aria-label="Email" placeholder="Email"></div></article><article class="specimen-card"><h2>Table</h2><table><tr><th align="left">Plan</th><th align="right">Price</th></tr><tr><td>Team</td><td align="right">$12</td></tr></table></article></div><section class="specimen-classes">${classes.map((name) => `<span class="${name}">${name}</span>`).join(" ")}</section></main>`);
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(record.name)} specimen</title>
<style>
${css.join("\n")}
:root { --specimen-bg: var(--ds-color-background, #fffaf4); --specimen-ink: var(--ds-color-text, #1c1a17); --specimen-accent: var(--ds-color-accent, #8a4b2a); --specimen-radius: var(--ds-radius-button, 10px); }
* { box-sizing: border-box; }
body { margin: 0; background: var(--specimen-bg); color: var(--specimen-ink); font-family: var(--ds-font-family-sans, ui-sans-serif, system-ui, sans-serif); }
.specimen-nav { display: flex; justify-content: space-between; padding: 16px 6vw; border-bottom: 1px solid color-mix(in srgb, var(--specimen-ink) 18%, transparent); }
main { max-width: 880px; margin: 0 auto; padding: 48px 24px; }
.specimen-kicker { color: var(--specimen-accent); letter-spacing: .08em; text-transform: uppercase; font-size: 12px; }
h1 { font-size: clamp(32px, 6vw, 56px); margin: 8px 0 12px; letter-spacing: -.03em; }
.specimen-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 16px; margin: 28px 0; }
.specimen-card { border: 1px solid color-mix(in srgb, var(--specimen-ink) 16%, transparent); border-radius: var(--specimen-radius); padding: 18px; background: var(--ds-color-surface, transparent); }
.specimen-actions { display: flex; gap: 8px; align-items: center; margin-top: 12px; }
.specimen-actions button { background: var(--specimen-accent); color: var(--specimen-bg); border: 0; border-radius: var(--specimen-radius); padding: 7px 12px; }
.specimen-actions input { border: 1px solid color-mix(in srgb, var(--specimen-ink) 30%, transparent); border-radius: var(--specimen-radius); padding: 6px 8px; background: transparent; color: inherit; }
.specimen-classes { display: flex; flex-wrap: wrap; gap: 8px; padding-top: 8px; }
.specimen-classes > span { border: 1px dashed color-mix(in srgb, var(--specimen-ink) 25%, transparent); border-radius: 6px; padding: 4px 8px; font-size: 12px; }
</style></head>
<body>${samples.join("\n")}</body></html>`;
  await writeContainedAtomically(systemDir, "specimen.html", html);
  return join(systemDir, "specimen.html");
}

export function withDesignSystems(
  service: IArtifactService,
  isTaskWorkspace: DesignTaskWorkspaceCheck,
  now: () => number = Date.now,
): IArtifactService {
  const admit = async (params: WorkspaceScope): Promise<string> => {
    if (typeof params?.taskId !== "string" || typeof params.workspacePath !== "string") {
      throw new Error("Design systems need a task and a project folder.");
    }
    const identity = typeof params.workspaceIdentity === "string" && params.workspaceIdentity.trim()
      ? params.workspaceIdentity
      : undefined;
    const root = await projectRoot(params.workspacePath);
    if (!(await isTaskWorkspace({ taskId: params.taskId, workspacePath: params.workspacePath, ...(identity ? { workspaceIdentity: identity } : {}) }))) {
      throw new Error("This task does not belong to that project.");
    }
    return root;
  };

  /** Applies the workspace default to a file that is inside the project; a missing default is harmless. */
  const applyDefaultTo = async (root: string, path: string): Promise<boolean> => {
    const fallback = await readDefaultSystem(root);
    if (!fallback) return false;
    try {
      const applied = await applyDesignSystemFiles(root, { artifactPath: path, systemId: fallback.systemId, version: fallback.version });
      return applied.changed;
    } catch {
      // A default whose version was removed must not block creating a design.
      return false;
    }
  };

  const next: IArtifactService = {
    ...service,
    importDesignSystem: async (params) => importDesignSystemArchive(await admit(params), params.archivePath, now),
    scanDesignSystemSources: async (params) => collectCodebaseDesignFiles(await admit(params)),
    publishCodebaseDesignSystem: async (params) => {
      const root = await admit(params);
      const published = await publishCodebaseDesignSystem(root, params, now);
      const specimenPath = await writeDesignSystemSpecimen(root, published.record);
      if (params.default === true) await writeDefaultSystem(root, { systemId: published.record.systemId, version: published.record.version });
      return { ...published, specimenPath };
    },
    listDesignSystems: async (params) => listDesignSystemsIn(await admit(params)),
    getDefaultDesignSystem: async (params) => readDefaultSystem(await admit(params)),
    setDefaultDesignSystem: async (params) => {
      const root = await admit(params);
      const listed = await listDesignSystemsIn(root);
      const system = listed.find((entry) => entry.systemId === params.systemId);
      if (!system) throw new Error("Unknown design system.");
      if (!system.versions.includes(params.version)) throw new Error("That design-system version does not exist.");
      const value = { systemId: params.systemId, version: params.version };
      await writeDefaultSystem(root, value);
      return value;
    },
    remixDesignSystemVersion: async (params) => {
      const root = await admit(params);
      const manifest = await readDesignSystemManifest(root, params.systemId);
      const changes = params.changes ?? {};
      const applied: Record<string, string> = {};
      for (const [name, value] of Object.entries(changes)) {
        if (typeof value !== "string" || !/^[a-z0-9][a-z0-9.-]*$/u.test(name)) continue;
        if (!isSafeTokenValue(value)) throw new Error(`The new value of ${name} cannot be used.`);
        applied[name] = value;
      }
      if (Object.keys(applied).length === 0) throw new Error("The remix named no token changes.");
      const tokens = { ...manifest.tokens, ...applied };
      const sources = { ...manifest.sources };
      for (const name of Object.keys(applied)) {
        if (!sources[name]) sources[name] = { path: `design-system://remix${params.author ? `/${params.author.slice(0, 40)}` : ""}`, line: 1 };
      }
      await writeDesignSystemManifest(root, params.systemId, { ...manifest, tokens, sources });
      const version = typeof params.version === "string" && params.version ? params.version : await nextDesignSystemVersion(root, params.systemId);
      const { record, created } = await createDesignSystemVersionIn(
        root,
        { systemId: params.systemId, version, selection: { tokens: Object.keys(tokens), components: manifest.components.map((item) => item.name), assets: manifest.assets.map((item) => item.path), fonts: manifest.fonts.map((item) => item.family) } },
        now,
      );
      return { record, created };
    },
    createDesignSystemVersion: async (params) =>
      createDesignSystemVersionIn(await admit(params), params, now),
    applyDesignSystem: async (params) => {
      const root = await admit(params);
      const { path, changed } = await applyDesignSystemFiles(root, params);
      return { ...(await service.captureVersion({ taskId: params.taskId, path })), path, changed };
    },
  };

  // The published default applies to a new prototype without the user pressing "Apply" (row 2893).
  if (service.createDesignDocument) {
    const create = service.createDesignDocument.bind(service);
    next.createDesignDocument = async (params) => {
      const result = await create(params);
      if (params.kind === "prototype" && params.location !== "draft") {
        const root = await projectRoot(params.workspacePath);
        if (await applyDefaultTo(root, result.path)) await service.captureVersion!({ taskId: params.taskId, path: result.path });
      }
      return result;
    };
  }
  if (service.saveDesignDraft) {
    const save = service.saveDesignDraft.bind(service);
    next.saveDesignDraft = async (params) => {
      const result = await save(params);
      const root = await projectRoot(params.workspacePath);
      if (await applyDefaultTo(root, result.path)) await service.captureVersion!({ taskId: params.taskId, path: result.path });
      return result;
    };
  }
  return next;
}
