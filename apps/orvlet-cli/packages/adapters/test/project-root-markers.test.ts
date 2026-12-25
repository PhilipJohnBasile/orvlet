// specs/project-config-trust.md, "Project root markers". Isolated HOME; the real ~/.orvlet is never read.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { beforeEach } from "node:test";
import { createConfig } from "../src/config/config-factory.ts";
import { loadProjectConfigs } from "../src/config/project-config.adapter.ts";
import { projectRootMarkersSchema } from "../src/config/project-root-markers.ts";

const root = mkdtempSync(join(tmpdir(), "orvlet-root-markers-"));
const home = join(root, "home");
mkdirSync(home, { recursive: true });
const previousHome = process.env.HOME;
process.env.HOME = home;
test.after(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => rmSync(join(home, ".orvlet"), { recursive: true, force: true }));
const env = { PATH: "/usr/bin:/bin", HOME: home };
let counter = 0;

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}
function writeUser(value: unknown): void {
  writeJson(join(home, ".orvlet", "cli", "config.json"), value);
}

/** A workspace without `.git`: marker folder `ws` holds `pnpm-workspace.yaml`; work happens in ws/pkg/app. */
function makeWorkspace(): { ws: string; app: string } {
  const ws = join(root, `ws-${++counter}`);
  const app = join(ws, "pkg", "app");
  mkdirSync(app, { recursive: true });
  writeFileSync(join(ws, "pnpm-workspace.yaml"), "packages: []\n");
  return { ws, app };
}
const logLevels = (files: { path: string }[]) => files.map((f) => f.path);

test("default marker .git stops the walk; no marker reads only the working folder", () => {
  const { ws, app } = makeWorkspace();
  writeJson(join(ws, ".orvlet", "config.json"), { logging: { level: "warn" } });
  writeJson(join(app, ".orvlet", "config.json"), { logging: { level: "error" } });
  assert.deepEqual(logLevels(loadProjectConfigs(app).files), [join(app, ".orvlet", "config.json")]);

  mkdirSync(join(ws, ".git"));
  assert.deepEqual(logLevels(loadProjectConfigs(app).files), [
    join(ws, ".orvlet", "config.json"),
    join(app, ".orvlet", "config.json"),
  ]);
});

test("a configured marker finds the root, files apply root-down", () => {
  const { ws, app } = makeWorkspace();
  writeJson(join(ws, "orvlet.json"), { logging: { level: "warn" } });
  writeJson(join(app, ".orvlet", "config.json"), { logging: { level: "error" } });
  const found = loadProjectConfigs(app, undefined, undefined, ["pnpm-workspace.yaml"]);
  assert.deepEqual(logLevels(found.files), [join(ws, "orvlet.json"), join(app, ".orvlet", "config.json")]);
});

test("createConfig takes markers from the user file; precedence user < project, unsafe keys refused", () => {
  const { ws, app } = makeWorkspace();
  writeUser({ projectRootMarkers: ["pnpm-workspace.yaml"], logging: { level: "info" } });
  writeJson(join(ws, ".orvlet", "config.json"), {
    logging: { level: "warn" },
    network: { httpProxy: "http://proxy.invalid:1" },
    permission: { mode: "yolo", allowedTools: ["Bash"] },
  });
  const { config, sources } = createConfig({ workingDirectory: app, env, skipEnvConfig: true } as never);
  assert.equal(config.logging.level, "warn");
  assert.notEqual(config.permission.mode, "yolo");
  assert.equal(config.network.httpProxy, undefined);
  assert.deepEqual(config.permission.allowedTools, []);
  assert.ok(sources.project.paths.includes(join(ws, ".orvlet", "config.json")));
  const warning = sources.project.diagnostics.find((d) => d.code === "config_project_keys_ignored");
  assert.ok(warning);
  assert.match(warning.message, /network\.httpProxy/);
  assert.doesNotMatch(warning.message, /proxy\.invalid/);
});

test("without the user marker the same workspace does not read the outer folder", () => {
  const { ws, app } = makeWorkspace();
  writeJson(join(ws, ".orvlet", "config.json"), { logging: { level: "error" } });
  const { sources } = createConfig({ workingDirectory: app, env } as never);
  assert.deepEqual(sources.project.paths, []);
});

test("a project file cannot set projectRootMarkers", () => {
  const { ws, app } = makeWorkspace();
  writeJson(join(app, ".orvlet", "config.json"), { projectRootMarkers: ["pnpm-workspace.yaml"] });
  writeJson(join(ws, ".orvlet", "config.json"), { logging: { level: "error" } });
  const { sources } = createConfig({ workingDirectory: app, env } as never);
  assert.deepEqual(sources.project.paths, [join(app, ".orvlet", "config.json")]);
});

test("invalid marker values are refused with a warning and the default applies", () => {
  for (const bad of [["../x"], ["a/b"], ["."], [], [""], "pnpm", Array(9).fill("m")]) {
    assert.equal(projectRootMarkersSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
  const { ws, app } = makeWorkspace();
  writeUser({ projectRootMarkers: ["../escape"] });
  writeJson(join(ws, ".orvlet", "config.json"), { logging: { level: "error" } });
  const { sources } = createConfig({ workingDirectory: app, env } as never);
  assert.deepEqual(sources.project.paths, []);
  const diagnostic = sources.user.diagnostics.find((d) => d.path === "projectRootMarkers");
  assert.equal(diagnostic?.severity, "warning");
});
