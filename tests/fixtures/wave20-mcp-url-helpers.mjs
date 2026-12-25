// Row 1393 source and runtime artifact identity helpers. The Electron fixture records the exact
// production source, disposable fixture inputs, and all built Main/preload/renderer/agent/Engine
// files before and after its run.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, readdir, readlink } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const ROW1393_BUILD_SOURCE_PATHS = `
apps/orvlet-cli/packages/adapters/src/mcp/index.ts
apps/orvlet-cli/packages/adapters/src/mcp/elicitation.ts
apps/orvlet-cli/packages/contracts/src/interfaces/mcp.port.ts
apps/orvlet-cli/packages/core/src/tool/executor/call-runner.ts
apps/orvlet-cli/packages/core/src/tool/executor/mcp-elicitation.ts
apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/interaction-broker.ts
apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-v4/product-projection.ts
packages/shared/src/mcp-elicitation.ts
packages/shared/src/mcp-elicitation-common.ts
packages/shared/src/mcp-elicitation-form-schema.ts
packages/shared/src/mcp-elicitation-url.ts
packages/shared/src/orvlet-protocol-v4/snapshot.ts
packages/shared/src/orvlet-protocol-v4/command.ts
packages/shared/src/platform.ts
packages/shared/src/channels.ts
packages/desktop/src/main/index.ts
packages/desktop/src/main/desktopMainIpcRemote.ts
packages/desktop/src/main/openExternalHandler.ts
packages/desktop/src/main/desktopRendererSecurityPolicy.ts
packages/desktop/src/main/desktopIpcSenderGate.ts
packages/desktop/src/preload/index.ts
packages/desktop/src/renderer/src/desktopPlatform.ts
packages/desktop/src/host/index.ts
packages/ui/src/hooks/usePlatform.tsx
packages/ui/src/mcpElicitation/McpElicitationInteraction.tsx
packages/ui/src/mcpElicitation/McpElicitationUrl.tsx
packages/ui/src/v4/V4InteractionDialogs.tsx
packages/ui/src/v4/pendingInteractionAdapter.ts
packages/ui/src/agent-manager/AgentManagerRequestPanel.tsx
`
  .trim()
  .split(/\s+/u);

export const ROW1393_REVIEW_SOURCE_PATHS = `
specs/mcp-elicitation.md
package.json
pnpm-lock.yaml
packages/desktop/package.json
apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts
apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/interaction-broker.ts
apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-v4/product-projection.ts
apps/orvlet-cli/packages/adapters/test/fixtures/mcp-elicitation-url-fixture-server.mjs
apps/orvlet-cli/packages/adapters/test/mcp-elicitation.test.ts
apps/orvlet-cli/packages/core/test/mcp-elicitation-port.test.ts
apps/orvlet-cli/packages/bootstrap/test/mcp-elicitation-flow.test.ts
packages/ui/test/mcpElicitationUrl.test.ts
tests/mcp-elicitation-schema.test.ts
tests/desktop-ipc-sender-gate.test.ts
tests/desktop-open-external-ack.test.ts
tests/web-open-external-ack.test.ts
tests/fixtures/desktop-acceptance-helpers.mjs
tests/fixtures/mcp-url-elicitation-ui.mjs
tests/fixtures/wave20-mcp-url-helpers.mjs
`
  .trim()
  .split(/\s+/u);

export const sha256 = (value) => createHash("sha256").update(value).digest("hex");

const textOf = (content) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => part?.text ?? "").join("\n")
      : JSON.stringify(content ?? "");

function selectedToolName(body, marker) {
  const suffix = marker.includes("-check")
    ? "last_answer"
    : marker === "stale"
      ? "ask_later"
      : "open_url";
  return (body.tools ?? [])
    .map((tool) => tool.function?.name)
    .find((name) => typeof name === "string" && name.endsWith(suffix));
}

export function createRow1393Responder({ report, targetUrl }) {
  return (body) => {
    const messages = body.messages ?? [];
    const lastUser = [...messages].reverse().find((message) => message.role === "user");
    const marker = textOf(lastUser?.content).match(/\[\[ROW1393:([a-z-]+)\]\]/u)?.[1];
    if (!marker) return undefined;
    const last = [...messages].reverse()[0];
    if (last?.role === "tool") {
      return {
        text: [`ROW1393_RESULT ${marker} ${textOf(last.content).replace(/\s+/gu, " ")}`],
      };
    }
    const toolName = selectedToolName(body, marker);
    if (!toolName) return { text: [`ROW1393_RESULT ${marker} expected fixture tool missing`] };
    report.toolNames ??= {};
    report.toolNames[marker] = toolName;
    const args = toolName.endsWith("open_url")
      ? {
          url: targetUrl,
          elicitationId: `row1393-${marker}`,
          message: `Row 1393 local-only handoff check: ${marker}. No sign-in or account is involved.`,
        }
      : {};
    return {
      toolCall: {
        id: `call_row1393_${marker}_${Date.now()}`,
        name: toolName,
        arguments: args,
      },
    };
  };
}

/** Instruments the opener while preserving its real Promise/result in real mode. */
export async function installOpenerObserver(app) {
  await app.evaluate(({ shell }) => {
    const realOpenExternal = shell.openExternal.bind(shell);
    globalThis.__row1393OpenerMode = "real";
    globalThis.__row1393LateAckDelayMs = 0;
    globalThis.__row1393OpenCalls = [];
    shell.openExternal = async (url, ...options) => {
      const mode = globalThis.__row1393OpenerMode ?? "real";
      const call = { url, mode, nativeOutcome: "pending", acknowledgementReturned: false };
      globalThis.__row1393OpenCalls.push(call);
      if (mode === "injected-rejection") {
        call.nativeOutcome = "injected-rejection";
        call.acknowledgementReturned = true;
        throw new Error("injected row 1393 opener rejection");
      }
      try {
        const result = await realOpenExternal(url, ...options);
        call.nativeOutcome = "resolved";
        const delayMs = globalThis.__row1393LateAckDelayMs ?? 0;
        if (delayMs > 0) {
          await new Promise((resolveDelay) => setTimeout(resolveDelay, delayMs));
        }
        call.acknowledgementReturned = true;
        return result;
      } catch (error) {
        call.nativeOutcome = "rejected";
        call.acknowledgementReturned = true;
        throw error;
      }
    };
  });
}

export async function setOpenerMode(app, mode, delayMs = 0) {
  await app.evaluate(
    (_, next) => {
      globalThis.__row1393OpenerMode = next.mode;
      globalThis.__row1393LateAckDelayMs = next.delayMs;
    },
    { mode, delayMs },
  );
}

export const readOpenerCalls = (app) => app.evaluate(() => globalThis.__row1393OpenCalls ?? []);

export async function waitForCondition(read, label, timeoutMs = 30_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

export async function approveMcpToolOnceIfAsked(page, report) {
  const allow = page
    .getByTestId("permission-panel")
    .locator('[data-permission-option-kind="allowOnce"]');
  if (!(await allow.count())) return false;
  await allow.first().focus();
  await allow.first().press("Enter");
  report.toolApprovals = (report.toolApprovals ?? 0) + 1;
  return true;
}

export async function waitForMcpUrlPrompt(page, report) {
  await waitForCondition(
    async () => {
      if (await approveMcpToolOnceIfAsked(page, report)) return false;
      return (await page.getByTestId("mcp-elicitation-url").count()) > 0;
    },
    "MCP URL prompt",
    60_000,
  );
}

export async function waitForMcpResult(page, report, marker, timeoutMs = 60_000) {
  const locator = page.getByText(new RegExp(`ROW1393_RESULT ${marker} `, "u")).last();
  await waitForCondition(
    async () => {
      if (await approveMcpToolOnceIfAsked(page, report)) return false;
      return (await locator.count()) > 0;
    },
    `MCP fixture result ${marker}`,
    timeoutMs,
  );
  if (await page.getByTestId("mcp-elicitation-url").count()) {
    await page.getByTestId("mcp-elicitation-url").waitFor({ state: "detached", timeout: 10_000 });
  }
  return locator.innerText();
}

export async function readMcpUrlPrompt(page) {
  const prompt = page.getByTestId("mcp-elicitation-url");
  return {
    title: await prompt.getByTestId("mcp-elicitation-url-title").innerText(),
    message: await prompt.getByTestId("mcp-elicitation-url-message").innerText(),
    host: await prompt.getByTestId("mcp-elicitation-url-host").innerText(),
    address: await prompt.getByTestId("mcp-elicitation-url-address").innerText(),
  };
}

async function listFiles(root, directory = root) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(root, path)));
    else if (entry.isFile() || entry.isSymbolicLink()) files.push(path);
  }
  return files.sort();
}

async function artifactTree(root, label, keyPaths) {
  const absoluteRoot = resolve(root);
  const entries = {};
  for (const path of await listFiles(absoluteRoot)) {
    const name = relative(absoluteRoot, path).split("\\").join("/");
    const info = await lstat(path);
    entries[name] = info.isSymbolicLink()
      ? sha256(`symlink\0${await readlink(path)}`)
      : sha256(await readFile(path));
  }
  const names = Object.keys(entries).sort();
  const manifest = names.map((name) => `${name}\0${entries[name]}\n`).join("");
  const keyFiles = Object.fromEntries(
    keyPaths.filter((name) => entries[name]).map((name) => [name, entries[name]]),
  );
  for (const key of keyPaths) assert.ok(keyFiles[key], `${label} includes ${key}`);
  return {
    root: label,
    files: names.length,
    manifestSha256: sha256(manifest),
    keyFiles,
  };
}

export async function captureRow1393Identity({ sourceRoot, desktopPath }) {
  const absoluteSourceRoot = resolve(sourceRoot);
  const absoluteDesktopPath = resolve(desktopPath);
  const git = (args) =>
    execFileSync("git", args, { cwd: absoluteSourceRoot, encoding: "utf8" }).trim();
  const metadataPath = join(absoluteDesktopPath, "out/metadata/build-meta.json");
  const buildMeta = JSON.parse(await readFile(metadataPath, "utf8"));
  assert.match(buildMeta.buildCommitId ?? "", /^[0-9a-f]{7,40}$/u, "build commit is recorded");
  const sourceHead = git(["rev-parse", "HEAD"]);
  const buildCommit = git(["rev-parse", "--verify", `${buildMeta.buildCommitId}^{commit}`]);
  const sourceHashes = {};
  for (const path of [...ROW1393_BUILD_SOURCE_PATHS, ...ROW1393_REVIEW_SOURCE_PATHS]) {
    sourceHashes[path] = sha256(await readFile(join(absoluteSourceRoot, path)));
  }
  const artifactTrees = {
    desktopOut: await artifactTree(join(absoluteDesktopPath, "out"), "packages/desktop/out", [
      "metadata/build-meta.json",
      "main/index.js",
      "host/index.js",
      "preload/index.cjs",
      "renderer/index.html",
    ]),
    bundledAgents: await artifactTree(
      join(absoluteDesktopPath, "bundled-agents"),
      "packages/desktop/bundled-agents",
      ["darwin-arm64/orvlet/orvlet.cjs", "darwin-arm64/orvlet/.node-bundle-meta.json"],
    ),
    engineResources: await artifactTree(
      join(absoluteDesktopPath, "resources/orvlet-engine"),
      "packages/desktop/resources/orvlet-engine",
      ["orvlet-engine"],
    ),
  };
  const packageVersion = JSON.parse(
    await readFile(join(absoluteSourceRoot, "package.json"), "utf8"),
  ).version;
  assert.equal(
    buildMeta.appVersion,
    packageVersion,
    "candidate app version matches source package",
  );
  return {
    sourceHead,
    buildCommit,
    buildMeta,
    sourceRoot: absoluteSourceRoot,
    desktopPath: absoluteDesktopPath,
    appVersion: packageVersion,
    sourceBuildPaths: ROW1393_BUILD_SOURCE_PATHS,
    sourceReviewPaths: ROW1393_REVIEW_SOURCE_PATHS,
    sourceHashes,
    artifactTrees,
  };
}

export async function captureEvidenceHashes(directory) {
  const root = resolve(directory);
  const hashes = {};
  for (const path of await listFiles(root)) {
    const name = relative(root, path).split("\\").join("/");
    const info = await lstat(path);
    hashes[name] = info.isSymbolicLink()
      ? sha256(`symlink\0${await readlink(path)}`)
      : sha256(await readFile(path));
  }
  return hashes;
}
