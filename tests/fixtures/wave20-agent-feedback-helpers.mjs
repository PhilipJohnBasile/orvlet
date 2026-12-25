import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { waitFor } from "./wave20-editor-library-helpers.mjs";

export {
  admittedTaskSession,
  assistantTextInLatestTurn,
  readIdleState,
  isIdleState,
  waitForIdle,
  isOffer,
} from "./wave20-agent-feedback-observation.mjs";

export const FEEDBACK_CONTEXT_REWRITE_SOURCE_PATHS = [
  "apps/orvlet-cli/packages/core/src/runtime/methods/turn-output-token-continuation.ts",
  "apps/orvlet-cli/packages/core/src/runtime/methods/turn-loop.ts",
  "apps/orvlet-cli/packages/core/src/runtime/methods/compact-local.ts",
  "apps/orvlet-cli/packages/core/src/runtime/methods/compact-active.ts",
  "apps/orvlet-cli/packages/core/src/runtime/methods/microcompact.ts",
  "apps/orvlet-cli/packages/core/src/runtime/methods/context-rewind.ts",
];

export const FEEDBACK_PERMISSION_SOURCE_PATHS = [
  "packages/ui/src/lib/permissionAppControl.ts",
  "packages/ui/src/i18n/locales/en-US-app-control.ts",
];

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

async function listFiles(directory, prefix = "") {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const key = `${prefix}${entry.name}`;
    if (entry.isDirectory()) files.push(...(await listFiles(path, `${key}/`)));
    else if (entry.isFile()) files.push(key);
  }
  return files.sort();
}

export async function verifyCandidateBuild({
  sourceRoot,
  desktopPath,
  buildSourcePaths,
  reviewSourcePaths,
}) {
  const metadata = JSON.parse(
    await readFile(join(desktopPath, "out/metadata/build-meta.json"), "utf8"),
  );
  assert.match(metadata.buildCommitId ?? "", /^[0-9a-f]{7,40}$/u, "build commit is recorded");
  const git = (args) =>
    execFileSync("git", args, {
      cwd: sourceRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const checkoutHead = git(["rev-parse", "HEAD"]);
  const buildCommit = git(["rev-parse", "--verify", `${metadata.buildCommitId}^{commit}`]);
  execFileSync("git", ["merge-base", "--is-ancestor", buildCommit, checkoutHead], {
    cwd: sourceRoot,
    stdio: "ignore",
  });
  const changedBuildSources = git(["diff", "--name-only", buildCommit, "--", ...buildSourcePaths]);
  assert.equal(
    changedBuildSources,
    "",
    `The feedback-report app sources differ from the built candidate: ${changedBuildSources}`,
  );
  const sourceHashes = {};
  for (const path of [...buildSourcePaths, ...reviewSourcePaths]) {
    sourceHashes[path] = sha256(await readFile(join(sourceRoot, path)));
  }
  const buildAssetHashes = {};
  for (const assetRoot of [
    "out",
    "bundled-agents/darwin-arm64/orvlet",
    "resources/orvlet-engine/orvlet-engine",
  ]) {
    const paths = assetRoot.endsWith("orvlet-engine")
      ? [assetRoot]
      : (await listFiles(join(desktopPath, assetRoot))).map((path) => join(assetRoot, path));
    for (const path of paths) {
      buildAssetHashes[path] = sha256(await readFile(join(desktopPath, path)));
    }
  }
  assert.equal(
    metadata.appVersion,
    JSON.parse(await readFile(join(sourceRoot, "package.json"), "utf8")).version,
  );
  return {
    buildCommitId: metadata.buildCommitId,
    buildCommit,
    checkoutHead,
    appVersion: metadata.appVersion,
    buildTime: metadata.buildTime,
    sourceHashes,
    buildAssetHashes,
    buildAgentBundleSha256: buildAssetHashes["bundled-agents/darwin-arm64/orvlet/orvlet.cjs"],
  };
}

export async function activePane(page) {
  return page.locator("[data-session-id]").filter({ has: page.getByTestId("v4-composer-input") });
}

export async function submit(page, text) {
  const pane = await activePane(page);
  const latestTurn = pane.locator("section[data-turn-id]").last();
  const previousTurnId =
    (await latestTurn.count()) > 0 ? await latestTurn.getAttribute("data-turn-id") : null;
  const composer = page.getByTestId("v4-composer-input");
  await composer.fill(text);
  await composer.press("Escape");
  await page.getByTestId("v4-composer-send").click();
  await waitFor(async () => {
    if ((await latestTurn.count()) === 0) return false;
    return (
      (await latestTurn.getAttribute("data-turn-id")) !== previousTurnId &&
      (await composer.innerText()).trim() === ""
    );
  }, "submitted input appears in a new task turn");
}

export function checkRedactedPreview(preview, dialogText, contextualPattern) {
  const redactionCount = Number(
    /(\d+) secret-like values, e-mail addresses or home folder paths were replaced/iu.exec(
      dialogText,
    )?.[1] ?? 0,
  );
  const result = {
    secretMarker: preview.includes("[REDACTED]"),
    emailMarker: preview.includes("[EMAIL]"),
    userPathMarker: preview.includes("[USER_PATH]"),
    rawSyntheticMarkerAbsent:
      !preview.includes("alice@example.com") &&
      !preview.includes("sk-proj-abcdefghijklmnopqrstuvwxyz012345") &&
      !preview.includes("/Users/alice/Library/Logs/orvlet.log"),
    nonempty: preview.trim().length > 0,
    taskContextPresent: contextualPattern.test(preview),
    redactionCount,
  };
  assert.ok(
    result.secretMarker && result.emailMarker && result.userPathMarker,
    "all synthetic values are redacted in the visible preview",
  );
  assert.ok(
    result.rawSyntheticMarkerAbsent,
    "raw synthetic privacy markers are absent from the preview",
  );
  assert.ok(
    result.nonempty && result.taskContextPresent,
    "the visible preview is nonempty and task-grounded",
  );
  assert.ok(result.redactionCount >= 3, "the dialog reports the visible redaction count");
  return result;
}

export async function approveDraftCall({ page, pane, phase, observer, report }) {
  const latestTurn = pane.locator("section[data-turn-id]").last();
  const draftCall = latestTurn.locator('[data-tool-name="app_draft_feedback_report"]');
  await waitFor(
    async () => (await draftCall.count()) > 0,
    `${phase} model-authored feedback tool call`,
    240_000,
  );
  const pending = latestTurn.locator(
    '[data-tool-name="app_draft_feedback_report"][data-status="pending"]',
  );
  await waitFor(
    async () => (await pending.count()) === 1,
    `${phase} normal AppControl approval`,
    60_000,
  );
  const panel = page.getByTestId("permission-panel");
  await panel.waitFor({ state: "visible" });
  const title = (await panel.getByTestId("permission-title").innerText()).toLowerCase();
  assert.match(title, /feedback|report|issue/u, "the normal approval names the report action");
  const allowOnce = panel.locator('[data-permission-option-kind="allowOnce"]');
  assert.equal(await allowOnce.count(), 1, "the normal permission UI offers one-time approval");
  await allowOnce.focus();
  await allowOnce.press("Enter");
  report.approvals.push({ phase, permissionPanelShown: true, allowOnceSelected: true });
  await page.getByTestId("feedback-dialog").waitFor({ state: "visible", timeout: 60_000 });
  await waitFor(
    async () =>
      (await draftCall.count()) === 1 &&
      (await draftCall.getAttribute("data-status")) === "completed",
    `${phase} AppControl call completion`,
    60_000,
  );
  const modelCalls = observer.requests.filter((request) => request.phase === phase);
  assert.ok(
    modelCalls.some((request) =>
      request.returnedTools.some((tool) => tool.name === "app_draft_feedback_report"),
    ),
    `${phase} report call came from actual local-model output`,
  );
}

export async function configureDisposableFixture({ fixture, observer, modelId, providerId }) {
  const workspace = fixture.workspace;
  await writeFile(
    join(workspace, "README.md"),
    "Disposable row 1383 acceptance workspace. Do not modify this file.\n",
  );
  await writeFile(
    join(fixture.home, ".orvlet/v2/provider_config.json"),
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providerConfigRules: {
          providerRules: [
            {
              providerId,
              templateId: "ollama",
              providerName: "Disposable local Ollama acceptance",
              enabled: true,
              config: {
                group: "standard-personal",
                access: { type: "api-key" },
                api: { type: "openai-chat-completions", baseUrl: observer.baseUrl },
                personalModelIds: [modelId],
              },
            },
          ],
        },
        modelConfigRules: {
          providerModelRules: [
            {
              providerId,
              modelId,
              config: { properties: { contextWindow: 32_768, supportsToolCall: true } },
            },
          ],
          manualProviderModelRules: [],
        },
        defaultModelSelection: { providerId, modelId },
      },
    }),
  );
  await writeFile(
    join(fixture.home, ".orvlet/v2/setting.json"),
    JSON.stringify({
      chromiumHardwareAcceleration: false,
      computerUseEnabled: false,
      settingsSyncFirstRunPromptHandled: true,
      lastWorkspaceSession: [
        { kind: "local", workspacePath: workspace, workspacePurpose: "project" },
      ],
      recentProjects: [workspace],
    }),
  );
  observer.setWorkspace(workspace);
  return workspace;
}

export async function installExternalOpenGuard(app) {
  await app.evaluate(({ shell }) => {
    globalThis.__row1383OpenExternalCalls = 0;
    shell.openExternal = async () => {
      globalThis.__row1383OpenExternalCalls++;
    };
  });
}

export async function externalOpenCount(app) {
  return app.evaluate(() => globalThis.__row1383OpenExternalCalls ?? -1);
}

export async function assertFeedbackPreview({ page, pane, sessionId, contextPattern, app }) {
  const dialog = page.getByTestId("feedback-dialog");
  await dialog.waitFor({ state: "visible", timeout: 60_000 });
  assert.equal(await pane.getAttribute("data-session-id"), sessionId);
  const preview = await dialog.getByTestId("feedback-preview").innerText();
  const dialogText = await dialog.innerText();
  const result = checkRedactedPreview(preview, dialogText, contextPattern);
  assert.ok(await dialog.locator("input[aria-label='Title']").inputValue());
  assert.ok(await dialog.locator("textarea[aria-label='What happened?']").inputValue());
  assert.equal(
    await externalOpenCount(app),
    0,
    "showing the preview did not open an external destination",
  );
  return result;
}

export async function closeFeedbackDialog(page) {
  const dialog = page.getByTestId("feedback-dialog");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached", timeout: 15_000 });
}

export async function assertManualFeedbackStartsBlank({ page, app }) {
  const opened = await app.evaluate(({ Menu }) => {
    const help = Menu.getApplicationMenu()?.items.find(
      (item) => item.role === "help" || item.label === "Help",
    );
    const feedback = help?.submenu?.items.find((item) => item.label === "Report an Issue…");
    if (!feedback?.enabled) return false;
    feedback.click();
    return true;
  });
  assert.equal(opened, true, "the real Help menu contains the manual Feedback action");
  const dialog = page.getByTestId("feedback-dialog");
  await dialog.waitFor({ state: "visible" });
  assert.equal(await dialog.locator("input[aria-label='Title']").inputValue(), "");
  assert.equal(await dialog.locator("textarea[aria-label='What happened?']").inputValue(), "");
  assert.equal(await dialog.getByTestId("feedback-open-issue").isDisabled(), true);
  assert.equal(await externalOpenCount(app), 0);
  await closeFeedbackDialog(page);
}

export function extractResponseToolCalls(requestRecord) {
  const calls = new Map();
  const record = (index, name, argumentChunk) => {
    const key = String(index ?? calls.size);
    const call = calls.get(key) ?? { name: "", arguments: "" };
    if (typeof name === "string") call.name += name;
    if (typeof argumentChunk === "string") call.arguments += argumentChunk;
    calls.set(key, call);
  };
  const processPayload = (payload) => {
    for (const choice of payload?.choices ?? []) {
      const message = choice?.delta ?? choice?.message ?? {};
      if (typeof message.content === "string" && message.content.trim()) {
        requestRecord.responseTextPresent = true;
      }
      if (
        ["stop", "tool_calls", "function_call", "length", "content_filter"].includes(
          choice?.finish_reason,
        )
      ) {
        requestRecord.finishReason = choice.finish_reason;
      }
      for (const toolCall of message.tool_calls ?? []) {
        record(
          toolCall.index ?? toolCall.id,
          toolCall.function?.name,
          toolCall.function?.arguments,
        );
      }
      if (message.function_call) {
        record("legacy", message.function_call.name, message.function_call.arguments);
      }
    }
  };
  return {
    processPayload,
    finish() {
      for (const call of calls.values()) {
        if (!call.name) continue;
        let targetIndex = -1;
        let argumentsValid = false;
        if (call.name === "Read" && requestRecord.phase === "failure-sequence") {
          try {
            const input = JSON.parse(call.arguments);
            const filePath = typeof input.file_path === "string" ? input.file_path : "";
            targetIndex = requestRecord.expectedMissingFiles.findIndex(
              (name) => filePath === name || filePath === join(requestRecord.workspace, name),
            );
            argumentsValid =
              targetIndex >= 0 &&
              Object.keys(input).every((key) => ["file_path", "offset", "limit"].includes(key));
          } catch {
            // Only the boolean audit survives. Arguments are deliberately discarded.
          }
        }
        requestRecord.returnedTools.push({
          name: call.name,
          ...(call.name === "Read" && requestRecord.phase === "failure-sequence"
            ? { targetIndex, argumentsValid }
            : {}),
        });
      }
    },
  };
}
