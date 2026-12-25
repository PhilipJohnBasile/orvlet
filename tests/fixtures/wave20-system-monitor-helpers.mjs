// Source/build identity and real-process observations shared by the row 593 acceptance fixture.
import assert from "node:assert/strict";
import { execFile as nodeExecFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(nodeExecFile);
const BUILD_SOURCE_PATHS = `
packages/desktop/src/main/resourceManagerWindow.ts packages/desktop/src/main/resourceManagerGpuMemory.ts
packages/desktop/src/main/resourceManagerHostSampling.ts packages/desktop/src/main/desktopMainIpcPlatform.ts
packages/desktop/src/main/desktopApplicationMenu.ts packages/desktop/src/main/desktopCommandHandlers.ts
packages/desktop/src/main/index.ts packages/desktop/src/main/orvletEngine.ts
packages/desktop/src/main/orvletEngineRequests.ts packages/desktop/src/host/hostResourceUsage.ts
packages/desktop/src/host/index.ts packages/desktop/src/preload/resourceManager.ts
packages/desktop/src/renderer/src/resource-manager.tsx packages/desktop/native/orvlet-engine/Sources/OrvletEngine/EngineModelHost.swift
packages/services/src/model-provider/orvletEnginePort.ts packages/services/src/model-provider/orvletEngineSettingsOperations.ts
packages/services/src/process/processResourceSampler.ts packages/shared/src/channels.ts
packages/shared/src/orvlet-engine.ts packages/shared/src/protocol.ts
packages/shared/src/test-ids.ts packages/shared/src/validation.ts
packages/shared/src/index.ts packages/ui/src/WorkspaceHelpMenuButton.tsx
packages/ui/src/SettingsPage.tsx packages/ui/src/settings/settingsPageConfig.ts
packages/ui/src/settings/LocalModelsSection.tsx packages/ui/src/settings/model-library/ModelLibrarySection.tsx
packages/ui/src/settings/local-models/OrvletEngineCard.tsx packages/ui/src/settings/local-models/orvletEngineShared.ts
packages/ui/src/resource-manager/ResourceManagerApp.tsx packages/ui/src/resource-manager/GpuMemoryTab.tsx
packages/ui/src/resource-manager/resourceUsageParts.tsx packages/ui/src/resource-manager/resourceUsageView.ts
packages/ui/src/i18n/locales/en-US.ts
`
  .trim()
  .split(/\s+/u);
const REVIEW_SOURCE_PATHS = `
specs/resource-manager-engine-row-2026-09-30-v153.md specs/resource-manager-gpu-row-593.md
tests/resource-manager-engine.test.ts tests/resource-manager-gpu.test.ts
packages/ui/test/resourceManagerEngineRowV153.test.tsx packages/ui/test/resourceManagerGpuRow593.test.tsx
tests/fixtures/wave20-system-monitor-acceptance.mjs tests/fixtures/wave20-system-monitor-helpers.mjs
`
  .trim()
  .split(/\s+/u);

export const sha256 = (value) => createHash("sha256").update(value).digest("hex");

async function walkFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await walkFiles(path)));
    else if (entry.isFile()) files.push(path);
  }
  return files.sort();
}

export async function verifySystemMonitorBuild({ sourceRoot, desktopPath }) {
  const git = (args) => execFileSync("git", args, { cwd: sourceRoot, encoding: "utf8" }).trim();
  const metadataPath = join(desktopPath, "out/metadata/build-meta.json");
  const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
  assert.match(metadata.buildCommitId ?? "", /^[0-9a-f]{7,40}$/u, "build commit is recorded");
  const checkoutHead = git(["rev-parse", "HEAD"]);
  const buildCommit = git(["rev-parse", "--verify", `${metadata.buildCommitId}^{commit}`]);
  execFileSync("git", ["merge-base", "--is-ancestor", buildCommit, checkoutHead], {
    cwd: sourceRoot,
    stdio: "ignore",
  });
  const changed = git(["diff", "--name-only", buildCommit, "--", ...BUILD_SOURCE_PATHS]);
  assert.equal(changed, "", `Monitor / Engine source differs from build: ${changed}`);
  const untracked = git([
    "ls-files",
    "--others",
    "--exclude-standard",
    "--",
    ...BUILD_SOURCE_PATHS,
  ]);
  assert.equal(
    untracked,
    "",
    `Monitor / Engine source is not present in the pinned source commit: ${untracked}`,
  );

  const sourceHashes = {};
  for (const path of [...BUILD_SOURCE_PATHS, ...REVIEW_SOURCE_PATHS]) {
    sourceHashes[path] = sha256(await readFile(join(sourceRoot, path)));
  }
  const buildAssetHashes = {};
  const addAsset = async (path) => {
    buildAssetHashes[path] = sha256(await readFile(join(desktopPath, path)));
  };
  for (const path of [
    "out/metadata/build-meta.json",
    "out/main/index.js",
    "out/renderer/index.html",
    "out/renderer/resource-manager.html",
    "out/renderer/renderer-runtime-config.js",
    "out/preload/resourceManager.cjs",
    "resources/orvlet-engine/orvlet-engine",
  ]) {
    await addAsset(path);
  }
  for (const directory of ["out/main", "out/preload", "out/renderer/assets"]) {
    for (const fullPath of await walkFiles(join(desktopPath, directory))) {
      await addAsset(fullPath.slice(desktopPath.length + 1));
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
    sourceGuardPaths: BUILD_SOURCE_PATHS,
    reviewSourcePaths: REVIEW_SOURCE_PATHS,
    sourceHashes,
    buildAssetHashes,
    rendererAssetsHashed: Object.keys(buildAssetHashes).filter((path) =>
      path.startsWith("out/renderer/assets/"),
    ).length,
    engineBinarySha256: buildAssetHashes["resources/orvlet-engine/orvlet-engine"],
  };
}

function parsePids(stdout) {
  return stdout
    .trim()
    .split(/\s+/u)
    .filter(Boolean)
    .map(Number)
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

export async function matchingEngineProcesses(enginePath) {
  const escaped = enginePath.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const pattern = escaped.replace(/orvlet-engine$/u, "[o]rvlet-engine");
  const { stdout } = await run("/usr/bin/pgrep", ["-f", pattern]).catch((error) => {
    if (error.code === 1) return { stdout: "" };
    throw error;
  });
  const matches = [];
  for (const pid of parsePids(stdout)) {
    const command = await run("/bin/ps", ["-o", "command=", "-p", String(pid)])
      .then(({ stdout: value }) => value.trim())
      .catch(() => "");
    // The parent-death watchdog also contains this path as an argument.
    // Only the executable itself owns the native Engine metrics.
    if (command === enginePath || command.startsWith(`${enginePath} `))
      matches.push({ pid, command });
  }
  return matches;
}

export async function resourceManagerPage(app, report, logs, waitFor) {
  const page = await waitFor(
    async () => {
      for (const candidate of app.windows()) {
        if (
          await candidate
            .getByTestId("resource-manager")
            .count()
            .catch(() => 0)
        )
          return candidate;
      }
      return false;
    },
    "actual Resource Manager window",
    30_000,
  );
  page.on("pageerror", (error) => report.pageErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") logs.push(`${page.url()}: ${message.text()}`);
  });
  return page;
}

async function observeProcesses(pattern, durationMs) {
  const observed = new Set();
  const until = Date.now() + durationMs;
  while (Date.now() < until) {
    const { stdout } = await run("/usr/bin/pgrep", ["-f", pattern]).catch((error) => {
      if (error.code === 1) return { stdout: "" };
      throw error;
    });
    for (const pid of parsePids(stdout)) observed.add(pid);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
  }
  return [...observed];
}

export const observeHostProcessTable = (durationMs) =>
  observeProcesses("[p]s -axo pid=,ppid=,rss=,cputime=,comm=", durationMs);
export const observeGpuSamplerProcesses = (durationMs) =>
  observeProcesses("[i]oreg -r -d 1 -c AGXAccelerator -l -w 0", durationMs);

function propertyString(block, property) {
  const escaped = property.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return block
    .match(new RegExp(`^\\s*"${escaped}"\\s*=\\s*"([^"\\r\\n]+)"\\s*$`, "mu"))?.[1]
    ?.trim();
}

function propertyInteger(block, property) {
  const escaped = property.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const raw = block.match(new RegExp(`"${escaped}"\\s*=\\s*(0x[0-9a-f]+|[0-9]+)`, "iu"))?.[1];
  if (!raw) return undefined;
  const value = BigInt(raw);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
  return Number(value);
}

/** Independent raw observation of the local OS source used by the actual Resource Manager. */
export async function readAppleGpuMemoryObservation() {
  const observedAt = Date.now();
  const { stdout } = await run(
    "/usr/sbin/ioreg",
    ["-r", "-d", "1", "-c", "AGXAccelerator", "-l", "-w", "0"],
    { timeout: 2_000, maxBuffer: 1024 * 1024 },
  );
  const headers = [...stdout.matchAll(/^\+-o\s+\S+\s+<class\s+([^,>]+)[^\n]*$/gmu)];
  const devices = headers.map((header, index) => {
    const start = header.index ?? 0;
    const end = headers[index + 1]?.index ?? stdout.length;
    const block = stdout.slice(start, end);
    const model = propertyString(block, "model");
    const matchName = propertyString(block, "IONameMatched");
    const coreCount = propertyInteger(block, "gpu-core-count");
    const statistics = block.match(/^\s*"PerformanceStatistics"\s*=\s*\{([\s\S]*?)\}\s*$/mu)?.[1];
    const activeBytes = statistics
      ? propertyInteger(statistics, "In use system memory")
      : undefined;
    const allocatedBytes = statistics
      ? propertyInteger(statistics, "Alloc system memory")
      : undefined;
    return {
      className: header[1]?.trim() ?? "",
      model: model ?? null,
      matchName: matchName ?? null,
      coreCount: coreCount ?? null,
      deviceId:
        model && matchName && coreCount !== undefined
          ? `macos-agx:${encodeURIComponent(matchName)}:${encodeURIComponent(model)}:${coreCount}`
          : null,
      activeBytes: activeBytes ?? null,
      allocatedBytes: allocatedBytes ?? null,
    };
  });
  return {
    observedAt,
    sourceCommand: "/usr/sbin/ioreg -r -d 1 -c AGXAccelerator -l -w 0",
    sharedSystemCapacityBytes: os.totalmem(),
    devices,
  };
}

export async function verifyGpuMonitorRows({ resourcePage, report, output, waitFor }) {
  const readRenderedGpu = () =>
    resourcePage.getByTestId("resource-manager-gpu-snapshot").evaluate((element) => ({
      status: element.getAttribute("data-status"),
      sampledAt: Number(
        element.querySelector("[data-sampled-at]")?.getAttribute("data-sampled-at"),
      ),
      sharedSystemCapacityBytes: Number(
        element
          .querySelector("[data-testid='resource-manager-gpu-shared-capacity'] [data-value-bytes]")
          ?.getAttribute("data-value-bytes"),
      ),
      devices: [...element.querySelectorAll("[data-testid='resource-manager-gpu-device']")].map(
        (device) => ({
          deviceId: device.getAttribute("data-device-id"),
          model: device
            .querySelector("[data-testid='resource-manager-gpu-model']")
            ?.textContent?.trim(),
          activeBytes: Number(
            device
              .querySelector("[data-testid='resource-manager-gpu-active-bytes']")
              ?.getAttribute("data-value-bytes"),
          ),
          allocatedBytes: Number(
            device
              .querySelector("[data-testid='resource-manager-gpu-allocated-bytes']")
              ?.getAttribute("data-value-bytes"),
          ),
        }),
      ),
    }));
  const firstHost = await readAppleGpuMemoryObservation();
  assert.ok(firstHost.devices.length > 0, "local IORegistry exposed at least one AGX device");
  assert.ok(
    firstHost.devices.every(
      (device) =>
        device.className.startsWith("AGXAccelerator") &&
        device.deviceId &&
        device.model &&
        device.coreCount &&
        device.activeBytes !== null &&
        device.allocatedBytes !== null &&
        device.activeBytes <= device.allocatedBytes &&
        device.allocatedBytes <= firstHost.sharedSystemCapacityBytes,
    ),
    "raw local IORegistry values include identifiable, bounded AGX readings",
  );

  await resourcePage.getByTestId("resource-manager-tab-gpu").click();
  assert.equal(
    await resourcePage.getByTestId("resource-manager-tab-gpu").getAttribute("data-state"),
    "active",
    "GPU tab selection agrees with its visible content",
  );
  await waitFor(
    async () =>
      (await resourcePage
        .getByTestId("resource-manager-gpu-snapshot")
        .getAttribute("data-status")) === "available" &&
      (await resourcePage.getByTestId("resource-manager-gpu-device").count()) > 0,
    "actual GPU data rendered in Resource Manager",
    20_000,
  );
  const firstRendered = await readRenderedGpu();
  assert.equal(firstRendered.status, "available");
  assert.equal(
    firstRendered.sharedSystemCapacityBytes,
    firstHost.sharedSystemCapacityBytes,
    "shared capacity equals the host's total physical RAM",
  );
  assert.ok(
    firstRendered.devices.length > 0 &&
      firstRendered.devices.every((device) => {
        const hostDevice = firstHost.devices.find(
          (candidate) => candidate.deviceId === device.deviceId,
        );
        return (
          hostDevice &&
          hostDevice.model === device.model &&
          Number.isFinite(device.activeBytes) &&
          Number.isFinite(device.allocatedBytes) &&
          device.activeBytes <= device.allocatedBytes &&
          device.allocatedBytes <= firstRendered.sharedSystemCapacityBytes
        );
      }),
    "rendered values match stable local OS device identities and sane memory bounds",
  );
  await resourcePage.screenshot({
    path: join(output, "resource-manager-gpu.png"), fullPage: true, animations: "disabled",
  });

  await waitFor(
    async () => Number((await readRenderedGpu()).sampledAt) > firstRendered.sampledAt,
    "a later GPU snapshot with a fresh sample timestamp",
    10_000,
  );
  const secondRendered = await readRenderedGpu();
  const secondHost = await readAppleGpuMemoryObservation();
  assert.ok(secondRendered.sampledAt > firstRendered.sampledAt);
  assert.equal(secondRendered.sharedSystemCapacityBytes, secondHost.sharedSystemCapacityBytes);
  assert.deepEqual(
    secondRendered.devices.map((device) => device.deviceId),
    firstRendered.devices.map((device) => device.deviceId),
    "identity remains stable across samples",
  );
  assert.ok(
    secondRendered.devices.every((device) => {
      const hostDevice = secondHost.devices.find(
        (candidate) => candidate.deviceId === device.deviceId,
      );
      return (
        hostDevice &&
        hostDevice.model === device.model &&
        Number.isFinite(device.activeBytes) &&
        Number.isFinite(device.allocatedBytes) &&
        device.activeBytes <= device.allocatedBytes &&
        device.allocatedBytes <= secondRendered.sharedSystemCapacityBytes
      );
    }),
    "successive UI samples retain live OS identities and bounded measurements",
  );
  report.gpu = {
    hostObservations: [firstHost, secondHost],
    renderedSamples: [firstRendered, secondRendered],
    scope: {
      rawSource: secondHost.sourceCommand,
      sharedSystemCapacity: "node:os total physical RAM",
      counters: "best-effort undocumented AGX PerformanceStatistics",
      exactCounterEqualityClaimed: false,
      explanation:
        "Counters can change between independent observations; identity, timestamps, and physical-RAM bounds were checked.",
    },
  };
  report.checks.push({
    name: "GPU tab rendered fresh, stable AGX identities and bounded active/allocated counters beside host shared-RAM capacity.",
    passed: true,
  });
}

export function killAppGroup(appPid) {
  if (!appPid) return;
  try {
    process.kill(-appPid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") {
      try {
        process.kill(appPid, "SIGKILL");
      } catch (fallbackError) {
        if (fallbackError.code !== "ESRCH") throw fallbackError;
      }
    }
  }
}
