import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { cp, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { createBrowserSubagentModel } from "./browser-subagent-model.mjs";
import {
  preparePluginFileViewerStartupDiagnostic,
  seedPluginFileViewerAcceptancePlugin,
} from "./plugin-file-viewer-acceptance-helpers.mjs";
import { createGroupedDesktopRuntime } from "./grouped-desktop-parity-ui-runtime.mjs";
import { runGroupedDesktopAcceptance } from "./grouped-desktop-parity-ui-runner.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const browserScopeDiagnosticKey = randomBytes(32).toString("hex");
const output =
  process.env.ORVLET_FIXTURE_OUTPUT ||
  join(
    root,
    "docs/parity-workstreams/receipts/desktop-1362",
    `session-${new Date().toISOString().replaceAll(":", "-")}`,
  );
const pageHtml = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Grouped acceptance fixture</title>
<h1>Before click</h1><button type="button" onclick="document.querySelector('h1').textContent='After click'">Change heading</button></html>`;
const pageServer = createServer((_request, response) => {
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(pageHtml);
});
const networkState = { hits: 0 };
const trapServer = createServer((_request, response) => {
  networkState.hits += 1;
  response.end("blocked network trap");
});

await Promise.all([
  new Promise((resolve) => pageServer.listen(0, "127.0.0.1", resolve)),
  new Promise((resolve) => trapServer.listen(0, "127.0.0.1", resolve)),
]);

let flow;
let fixture;
let runtime;

try {
  const pageUrl = `http://127.0.0.1:${pageServer.address().port}/`;
  const trapUrl = `http://127.0.0.1:${trapServer.address().port}/should-not-connect`;
  flow = await createBrowserSubagentModel(pageUrl);
  fixture = await createAcpHome(flow.model.port, undefined, {
    modelProperties: {
      promptProfile: "full",
      contextWindow: 200000,
      inputFormat: { supportsText: true, supportsImage: true },
    },
  });
  Object.assign(fixture.env, {
    ORVLET_BROWSER_SCOPE_DIAGNOSTICS: "1",
    ORVLET_BROWSER_SCOPE_DIAGNOSTIC_KEY: browserScopeDiagnosticKey,
  });

  const directory = fixture.home;
  const workspace = fixture.workspace;
  const pluginName = "table-viewer";
  const marketplaceName = "local-viewer-fixture";
  const fileName = "viewer-report.csv";
  const fileContent = `label,value\nVIEWER_SAFE_MARKER,42\ncredential,ghp_${"A".repeat(36)}\n`;
  const reportPath = join(workspace, fileName);
  const settingsPath = join(directory, ".orvlet/v2/setting.json");
  const startupDiagnostic = await preparePluginFileViewerStartupDiagnostic({
    checkoutRoot: root,
    directory,
    electronExecutable: require("electron"),
  });

  await mkdir(output, { recursive: true });
  await mkdir(join(directory, ".orvlet/v2"), { recursive: true });
  await writeFile(reportPath, fileContent);
  await writeFile(
    settingsPath,
    JSON.stringify({
      chromiumHardwareAcceleration: false,
      computerUseEnabled: false,
      browserUseChromeEnabled: false,
      voiceWakeWordEnabled: false,
      voiceConversationApprovals: false,
      companionPetEnabled: true,
      companionPet: "orb",
      settingsSyncFirstRunPromptHandled: true,
      lastWorkspaceSession: [
        { kind: "local", workspacePath: workspace, workspacePurpose: "project" },
      ],
      recentProjects: [workspace],
    }),
  );
  await seedPluginFileViewerAcceptancePlugin({
    directory,
    marketplaceName,
    pluginName,
    trapUrl,
  });

  const viewerGuardPaths = [
    "packages/ui/src/PreviewPane.tsx",
    "packages/ui/src/plugin-surfaces/OpenWithPluginViewerAction.tsx",
    "packages/ui/src/plugin-surfaces/PluginSurfaceView.tsx",
    "packages/ui/src/artifacts/McpAppView.tsx",
    "packages/ui/src/artifacts/mcpAppBridge.ts",
    "packages/ui/src/plugin-surfaces/pluginSurfaceBridge.ts",
    "packages/services/src/plugins/pluginSurfaces.ts",
    "packages/services/src/plugins/pluginManagementService.ts",
    "packages/desktop/src/main/artifacts/artifactSandboxPolicy.ts",
    "packages/desktop/src/main/artifacts/artifactMountStore.ts",
    "packages/desktop/src/preload/artifactMcpAppBridge.ts",
  ];
  const acceptanceSourcePaths = [
    ...viewerGuardPaths,
    "packages/shared/src/channels.ts",
    "packages/desktop/src/main/index.ts",
    "packages/desktop/src/main/companionPetOverlay.ts",
    "packages/desktop/src/main/desktopNotifications.ts",
    "packages/desktop/src/preload/index.ts",
    "packages/ui/src/companion/CompanionPetOverlay.tsx",
    "packages/ui/src/companion/CompanionPetReporter.tsx",
    "packages/ui/src/app-shell/WorkspaceShellLayout.tsx",
    "packages/ui/src/app-shell/AnimatedSidePanePanel.tsx",
    "packages/ui/src/app-shell/workspaceBodyPanelGroup.tsx",
    "packages/ui/src/app-shell/SidePaneRegionChrome.tsx",
    "packages/ui/src/app-shell/SidePaneTabTrigger.tsx",
    "packages/ui/src/lib/workspaceSidePane.ts",
    "packages/ui/src/lib/sidePaneRegionLayoutStore.ts",
    "packages/ui/src/styles.css",
    "packages/ui/src/browser-use/UnifiedBrowserView.tsx",
    "packages/desktop/src/main/browserView/browserGuestManager.ts",
    "apps/orvlet-cli/packages/bootstrap/src/app/node-repl-browser-broker.ts",
    "apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/browser-control-broker.ts",
    "apps/orvlet-cli/packages/browser-use-plugin/scripts/browser-client.mjs",
    "apps/orvlet-cli/packages/node-repl-host/src/server.ts",
    "tests/fixtures/browser-subagent-model.mjs",
    "tests/fixtures/plugin-file-viewer-acceptance-helpers.mjs",
    "tests/fixtures/grouped-desktop-parity-ui.mjs",
    "tests/fixtures/grouped-desktop-parity-ui-browser-diagnostics.mjs",
    "tests/fixtures/grouped-desktop-parity-ui-runtime.mjs",
    "tests/fixtures/grouped-desktop-parity-ui-runner.mjs",
    "tests/fixtures/grouped-desktop-parity-ui-chat-viewer-phase.mjs",
    "tests/fixtures/grouped-desktop-parity-ui-browser-dock-phase.mjs",
    "tests/files-pane-tabs.test.ts",
    "tests/grouped-desktop-parity-electron.test.ts",
  ];
  const report = {
    output,
    directory,
    workspace,
    pageUrl,
    checks: [],
    rowFailures: [],
    passed: false,
    phase: "prepared",
  };
  const context = {
    root,
    output,
    pageUrl,
    browserScopeDiagnosticKey,
    trapUrl,
    flow,
    fixture,
    directory,
    workspace,
    pluginName,
    marketplaceName,
    fileName,
    fileContent,
    reportPath,
    canarySecret: `ghp_${"A".repeat(36)}`,
    networkState,
    startupDiagnostic,
    defaultDesktopAppPath: join(root, "packages/desktop"),
    viewerGuardPaths,
    acceptanceSourcePaths,
    report,
    readFile,
    realpath,
    async writeReceipt(name, value) {
      await writeFile(join(output, `${name}.json`), `${JSON.stringify(value, null, 2)}\n`);
    },
    async readBrowserDiagnostics() {
      const logDirectory = join(directory, ".orvlet", "v2", "logs");
      try {
        const fileNames = (await readdir(logDirectory)).filter((name) => name.endsWith(".log"));
        const contents = await Promise.all(
          fileNames.map((name) => readFile(join(logDirectory, name), "utf8")),
        );
        return contents
          .join("\n")
          .split(/\r?\n/u)
          .filter(
            (line) =>
              line.includes("[browser-scope-diagnostic]") ||
              line.includes("browser.scope_diagnostic.") ||
              line.includes("[browser-use] execute start"),
          )
          .map((line) => {
            if (!line.includes("[browser-use] execute start")) return line;
            const method = line.match(/method=([^\s]+)/u)?.[1] ?? "unknown";
            return `[browser-use] execute start method=${method}`;
          });
      } catch {
        return [];
      }
    },
  };
  runtime = createGroupedDesktopRuntime(context);
  await runGroupedDesktopAcceptance(runtime);
} finally {
  if (runtime) await runtime.cleanup();
  pageServer.closeAllConnections();
  trapServer.closeAllConnections();
  await Promise.all([
    new Promise((resolve) => pageServer.close(() => resolve())),
    new Promise((resolve) => trapServer.close(() => resolve())),
  ]);
  await flow?.model.close();
  if (fixture) {
    // Keep the disposable profile logs with the receipt; the profile itself is removed below.
    await cp(join(fixture.home, ".orvlet", "v2", "logs"), join(output, "app-logs"), {
      recursive: true,
    }).catch(() => undefined);
  }
  await fixture?.cleanup();
}
