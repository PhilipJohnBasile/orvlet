// Closed panes load their heavy bodies on demand (specs/desktop-build-contract.md); small listener
// hosts stay eager so a request sent before any chunk loads is still heard.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (relative: string) => readFile(new URL(`../src/${relative}`, import.meta.url), "utf8");

test("Terminal and DesignCanvasView are not imported statically at their mount sites", async () => {
  for (const file of [
    "app-shell/AnimatedTerminalPanel.tsx",
    "app-shell/BottomPaneDock.tsx",
    "artifacts/ArtifactSidePane.tsx",
  ]) {
    const source = await read(file);
    assert.doesNotMatch(source, /^import .*\b(Terminal|DesignCanvasView)\b.* from /m, file);
  }
  assert.match(await read("app-shell/AnimatedTerminalPanel.tsx"), /lazy\(\(\) => import\("@\/Terminal\.js"\)/);
  assert.match(await read("app-shell/BottomPaneDock.tsx"), /lazy\(\(\) => import\("@\/Terminal\.js"\)/);
  assert.match(
    await read("artifacts/ArtifactSidePane.tsx"),
    /import\("@\/design-canvas\/DesignCanvasView\.js"\)/,
  );
});

test("listener hosts stay in the eager set", async () => {
  const shell = await read("app-shell/WorkspaceShellLayout.tsx");
  assert.match(shell, /^import \{ GitWorkbenchHost \} from "@\/git-graph\/GitWorkbenchHost\.js";$/m);
  const root = await read("Root.tsx");
  assert.match(root, /^import \{ OnboardingDialog \} from /m);
  assert.match(root, /^import \{ UpdateInstallHost \} from /m);
  assert.match(root, /^import \{ GitAuthProblemDialog \} from /m);
});
