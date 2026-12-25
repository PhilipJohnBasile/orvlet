import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { join, relative, sep } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, readdir } from "node:fs/promises";
import { launchWave20Desktop, waitFor } from "./wave20-editor-library-helpers.mjs";

const execFileAsync = promisify(execFile);
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

export const ROW1365_SOURCE_PATHS = `
specs/automation-triggers.md packages/shared/src/automation-event-trigger.ts
specs/mcp-events-current-compatibility.md packages/services/package.json pnpm-lock.yaml
packages/services/test/automationEventMonitorShutdown.test.ts
packages/services/test/automationMcpEventsCurrentProtocol.row1365.test.ts
packages/services/test/automationMcpEventVerification.row1365.test.ts
packages/services/test/automationMcpEventDeliverySchema.row1365.test.ts
packages/services/test/automationMcpEventTriggers.test.ts
packages/services/test/automationMcpEventUnsubscribeRetry.v153-row1365.test.ts
packages/shared/src/automation-types.ts packages/services/src/session/automationRepo.ts
packages/services/src/session/automationEventMonitor.ts packages/services/src/session/automationMcpEventManager.ts
packages/services/src/session/automationMcpEventsClient.ts packages/services/src/session/automationMcpEventDelivery.ts
packages/services/src/session/automationMcpEventSchemas.ts
packages/services/src/session/automationWebhookManager.ts packages/services/src/session/automationWebhookServer.ts
packages/services/src/session/orvletTaskService.ts packages/services/src/orvlet-agent/orvletTaskServiceAdapter.ts
packages/services/src/session/taskIndexRepo.ts packages/desktop/src/scheduler/index.ts
packages/desktop/src/main/desktopCronScheduler.ts packages/desktop/src/main/desktopRuntimeEnv.ts
packages/desktop/src/main/index.ts packages/desktop/src/scheduler/schedulerProtocol.ts
packages/desktop/src/host/index.ts packages/desktop/src/host/cronRunTask.ts
packages/shared/src/channels.ts packages/shared/src/validation.ts
packages/ui/src/settings/AutomationTriggerFields.tsx packages/ui/src/settings/AutomationTriggerExtraFields.tsx
packages/ui/src/settings/AutomationEditView.tsx packages/ui/src/settings/AutomationsSection.tsx
packages/ui/src/settings/AutomationTriggerSettings.tsx packages/ui/src/store/automationManagementStore.ts
`
  .trim()
  .split(/\s+/u);

async function treeHashes(directory) {
  const files = {};
  async function visit(current) {
    for (const entry of (await readdir(current, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile())
        files[relative(directory, path).split(sep).join("/")] = sha256(await readFile(path));
    }
  }
  await visit(directory);
  const treeHash = sha256(
    JSON.stringify(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))),
  );
  return { fileCount: Object.keys(files).length, sha256: treeHash, files };
}

/** Pins row-specific source and the actual desktop, Engine, agent and Electron artifacts used. */
export async function captureRow1365Identity({ sourceRoot, desktopPath }) {
  const metadata = JSON.parse(
    await readFile(join(desktopPath, "out/metadata/build-meta.json"), "utf8"),
  );
  assert.match(
    metadata.buildCommitId ?? "",
    /^[0-9a-f]{7,40}$/u,
    "desktop build commit is recorded",
  );
  const git = async (args) => (await execFileAsync("git", args, { cwd: sourceRoot })).stdout.trim();
  const head = await git(["rev-parse", "HEAD"]);
  const buildCommit = await git(["rev-parse", "--verify", `${metadata.buildCommitId}^{commit}`]);
  await execFileAsync("git", ["merge-base", "--is-ancestor", buildCommit, head], {
    cwd: sourceRoot,
  });
  const changed = await git(["diff", "--name-only", buildCommit, "--", ...ROW1365_SOURCE_PATHS]);
  assert.equal(changed, "", `Built source differs on row 1365 paths: ${changed}`);
  const hashPaths = async (paths) =>
    Object.fromEntries(
      await Promise.all(
        paths.map(async (path) => [path, sha256(await readFile(join(sourceRoot, path)))]),
      ),
    );
  const sourceHashes = await hashPaths(ROW1365_SOURCE_PATHS);
  const fixtureHashes = await hashPaths([
    "tests/fixtures/wave20-mcp-events-acceptance.mjs",
    "tests/fixtures/wave20-mcp-events-helpers.mjs",
    "tests/fixtures/wave20-mcp-events-server.mjs",
  ]);

  const artifacts = {};
  for (const path of ["out", "resources/orvlet-engine", "bundled-agents"]) {
    const absolute = join(desktopPath, path);
    artifacts[path] = await treeHashes(absolute);
  }
  // launchWave20Desktop resolves Electron from the source checkout, even for a separate candidate.
  const require = createRequire(join(sourceRoot, "packages/desktop/package.json"));
  const electronBinary = require("electron");
  artifacts.electronBinary = {
    path: electronBinary,
    sha256: sha256(await readFile(electronBinary)),
  };
  return {
    buildCommitId: metadata.buildCommitId,
    buildCommit,
    checkoutHead: head,
    appVersion: metadata.appVersion,
    buildTime: metadata.buildTime,
    sourceHashes,
    fixtureHashes,
    artifacts,
  };
}

export function createRow1365Report({
  sourceRoot,
  desktopPath,
  output,
  fixture,
  eventServer,
  eventName,
  eventArguments,
}) {
  return {
    row: 1365,
    verifier: "ledger_acceptance_review",
    reviewKind: "author-runtime-candidate",
    status: "prepared-awaiting-root-run",
    result: "pending",
    referenceMatched: false,
    capabilityAccepted: false,
    sourceRoot,
    desktopPath,
    output,
    phase: "prepared",
    scope:
      "Current unpackaged macOS Electron UI creates an enabled automation in a disposable local project. A strict separate loopback MCP 2026-07-28 server validates discovery and per-request metadata, requires signed callback verification before subscribe responds, and probes pending admission and declared payload validation. It then exercises actual task dispatch, same-id duplicate rejection, app restart with cursor/secret rotation, stale-generation refusal, replay suppression, distinct new-event dispatch, owner workspace persistence, and actual UI pause/unsubscribe with late event and verification refusal.",
    limitations: [
      "The MCP Events server and model are keyless scripted loopback fixtures; no external service, account, model inference, catalog, billing, or network access is used.",
      "The fixture creates and controls one disposable local-project automation; it does not qualify remote workspaces or multiple Local Hosts.",
      "The fixture exercises app/scheduler restart while the scripted MCP server remains available. It does not qualify recovery from a real third-party MCP server process crash or network partition.",
      "The callback is explicitly local HTTP on 127.0.0.1. The hosted OpenAI integration requires public HTTPS callbacks; this receipt qualifies the local subscription feature and does not claim hosted-server deployment interoperability.",
      "Callback verification is part of the current Events webhook profile. The draft's gap/terminated controls and polling/streaming delivery are not claimed; unknown controls are tested only for refusal without dispatch.",
      "Responsive-server cleanup is observed within the existing Main shutdown deadline; arbitrarily slow server cleanup before forced termination is not claimed.",
      "This is an unpackaged source-build Electron acceptance, not an installed, signed, notarized, packaged-release, publication, or production-MCP-server gate.",
    ],
    environment: {
      runtime: process.version,
      platform: process.platform,
      architecture: process.arch,
      externalProviderCalls: 0,
      externalUrlOpens: 0,
      networkBoundary:
        "MCP and model traffic stay on 127.0.0.1; the Electron app uses a disposable home and project.",
    },
    home: fixture.home,
    workspace: fixture.workspace,
    eventServerUrl: eventServer.url,
    eventName,
    eventArguments,
    checks: [],
    pageErrors: [],
    consoleDiagnostics: [],
    appLaunches: 0,
    passed: false,
  };
}

export async function readRow1365State(home, automationId) {
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(join(home, ".orvlet/v2/tasks-index.sqlite"), {
    readOnly: true,
    timeout: 10_000,
  });
  try {
    return {
      automation: database
        .prepare(
          "SELECT automation_id,title,workspace_key,workspace_path,workspace_identity,event_trigger,event_state,enabled,lifecycle_status FROM automations WHERE automation_id=?",
        )
        .get(automationId),
      runs: database
        .prepare(
          "SELECT run_id,automation_id,workspace_key,trigger,dispatch_status,session_id FROM automation_runs WHERE automation_id=? ORDER BY created_at ASC",
        )
        .all(automationId),
      tasks: database
        .prepare(
          "SELECT task_id,title,workspace_key,workspace_path,cron_automation_id FROM tasks WHERE cron_automation_id=? ORDER BY created_at ASC",
        )
        .all(automationId),
    };
  } finally {
    database.close();
  }
}

export async function launchRow1365Desktop({ fixture, sourceRoot, desktopPath, report }) {
  // Let Playwright allocate this isolated app's debugging port instead of sharing dev port 9229.
  fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
  const app = await launchWave20Desktop({
    fixture,
    sourceRoot,
    desktopPath,
    name: "Wave 20 MCP Events acceptance",
  });
  const appPid = app.process().pid;
  const kill = () => {
    try {
      process.kill(-appPid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") {
        try {
          process.kill(appPid, "SIGKILL");
        } catch (fallback) {
          if (fallback.code !== "ESRCH") throw fallback;
        }
      }
    }
  };
  const page = await waitFor(
    async () =>
      (
        await Promise.all(
          app.windows().map(async (candidate) =>
            (await candidate
              .getByTestId("v4-composer-input")
              .count()
              .catch(() => 0))
              ? candidate
              : false,
          ),
        )
      ).find(Boolean) || false,
    "actual Electron workspace task composer",
    60_000,
  );
  report.appLaunches += 1;
  page.setDefaultTimeout(30_000);
  page.on("pageerror", (error) => report.pageErrors.push(error.message));
  page.on("console", (message) => {
    if (["warning", "error"].includes(message.type()) && report.consoleDiagnostics.length < 100)
      report.consoleDiagnostics.push({ type: message.type(), text: message.text().slice(0, 1500) });
  });
  return {
    app,
    page,
    kill,
    async quit() {
      const child = app.process();
      await app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
      await waitFor(
        () => child.exitCode !== null || child.signalCode !== null,
        "clean Electron exit",
        35_000,
      );
      assert.equal(child.exitCode, 0, "Electron exits cleanly for the scheduler restart gate");
      await app.close().catch(() => {});
      kill();
    },
  };
}

export async function openRow1365AutomationManager(page) {
  await page.getByTestId("task-settings-button").click();
  await page.getByTestId("settings-section-nav-automations").click();
  await page.getByTestId("automation-trigger-settings").waitFor();
  await page.getByTestId("settings-open-automations").click();
  await page.getByTestId("automation-create-manually").waitFor();
}

export async function createRow1365Automation(
  page,
  { title, prompt, serverUrl, eventName, args, output },
) {
  await openRow1365AutomationManager(page);
  await page.getByTestId("automation-create-manually").click();
  await page.getByTestId("automation-edit-title").waitFor();
  await page.getByTestId("automation-form-title").fill(title);
  await page.getByTestId("automation-form-prompt").fill(prompt);
  await page.getByTestId("automation-trigger-select").click();
  await page.getByTestId("automation-trigger-mcp-event").click();
  await page.getByTestId("automation-trigger-mcp-server").fill(serverUrl);
  await page.getByTestId("automation-trigger-mcp-event-name").fill(eventName);
  await page.getByTestId("automation-trigger-mcp-arguments").fill(JSON.stringify(args));
  await page.screenshot({ path: join(output, "mcp-event-automation-form.png"), fullPage: true });
  await page.getByTestId("automation-form-submit").click();
  await page
    .getByTestId("automation-card")
    .filter({ hasText: title })
    .first()
    .waitFor({ timeout: 45_000 });
}

export function waitForRow1365Subscribe(server, previousCount, label) {
  return waitFor(
    () => {
      assert.deepEqual(server.summary().failures, [], "strict current-protocol fixture exchange failed");
      const latest = server.latestActive();
      return latest && latest.generation > previousCount ? latest : false;
    },
    label,
    120_000,
  );
}

export function waitForRow1365RunCount(home, automationId, expected, label) {
  return waitFor(
    async () => {
      const state = await readRow1365State(home, automationId);
      const runs = state.runs.filter((run) => run.trigger === "mcp-event");
      return runs.length >= expected && !runs.slice(0, expected).some((run) => !run.session_id)
        ? { state, runs }
        : false;
    },
    label,
    90_000,
  );
}

export function waitForRow1365ModelMarker(model, marker, previousCount, label) {
  return waitFor(
    () =>
      model.turnRequests.find(
        (request, index) =>
          index >= previousCount && JSON.stringify(request.messages ?? []).includes(marker),
      ) || false,
    label,
    90_000,
  );
}

/** Resolve the actual UI-created automation without seeding any database rows. */
export async function readRow1365AutomationId(home, title, workspace) {
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(join(home, ".orvlet/v2/tasks-index.sqlite"), { readOnly: true, timeout: 10_000 });
  try {
    const row = database.prepare("SELECT automation_id FROM automations WHERE title = ? AND workspace_path = ?").get(title, workspace);
    assert.ok(row?.automation_id, "the UI-saved automation is owned by the disposable project");
    return row.automation_id;
  } finally { database.close(); }
}

/** Negative callbacks leave the production-owned state untouched before the first valid event. */
export async function assertRow1365InvalidDeliveries({ home, automationId, persistedInitial, eventServer, initialSubscription, model }) {
  const initialState = JSON.parse(persistedInitial.automation.event_state ?? "{}");
  assert.equal(persistedInitial.runs.filter((run) => run.trigger === "mcp-event").length, 0);
  assert.equal(initialState.seenEventIds?.length ?? 0, 0, "verification and pending delivery consume no occurrence IDs");
  assert.equal(initialState.activity?.length ?? 0, 0, "verification and pending delivery add no history");
  const requestsBeforeSchemaProbe = model.turnRequests.length;
  const malformed = await eventServer.emitPayloadUsing(initialSubscription, "row1365-event-1", {
    eventId: "row1365-event-1", name: initialSubscription.name, timestamp: new Date().toISOString(),
    data: { marker: 42, source: "row1365 local loopback fixture" }, cursor: "must-not-persist",
  });
  assert.equal(malformed.status, 400, "the declared payload schema rejects a non-string marker");
  const unsupportedControl = await eventServer.emitPayloadUsing(initialSubscription, "row1365-unknown-control", {
    type: "gap", cursor: "must-not-persist",
  });
  assert.equal(unsupportedControl.status, 400, "an unsupported control cannot become an occurrence or renewal");
  const afterSchemaProbe = await readRow1365State(home, automationId);
  assert.deepEqual(JSON.parse(afterSchemaProbe.automation.event_state ?? "{}"), initialState);
  assert.equal(afterSchemaProbe.runs.filter((run) => run.trigger === "mcp-event").length, 0);
  assert.equal(model.turnRequests.length, requestsBeforeSchemaProbe);
  return { malformedPayloadStatus: malformed.status, unsupportedControlStatus: unsupportedControl.status, rejectedPayloadsChangedNoState: true };
}

/** A live restarted listener must refuse the prior generation's signing secret. */
export async function assertRow1365StaleGeneration({ eventServer, initialSubscription, home, automationId, model }) {
  const stateBeforeStale = await readRow1365State(home, automationId);
  const requestsBeforeStale = model.turnRequests.length;
  const stale = await eventServer.emitUsing(initialSubscription, "row1365-stale-generation", "stale-cursor", "ROW1365_STALE_MUST_NOT_DISPATCH");
  assert.equal(stale.status, 401, "the active restarted receiver rejects the prior generation's secret");
  const staleVerification = await eventServer.verifyUsing(initialSubscription);
  assert.equal(staleVerification.status, 401, "the prior generation cannot verify against the active receiver");
  assert.equal(staleVerification.echoedCorrectly, false);
  const stateAfterStale = await readRow1365State(home, automationId);
  assert.deepEqual(JSON.parse(stateAfterStale.automation.event_state ?? "{}"), JSON.parse(stateBeforeStale.automation.event_state ?? "{}"));
  assert.equal(stateAfterStale.runs.filter((run) => run.trigger === "mcp-event").length, 1);
  assert.equal(model.turnRequests.length, requestsBeforeStale);
  return { priorGenerationEventStatus: stale.status, priorGenerationVerificationStatus: staleVerification.status };
}
