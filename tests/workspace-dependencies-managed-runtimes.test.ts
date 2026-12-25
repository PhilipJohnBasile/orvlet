import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import type {
  ManagedRuntimeArtifact,
  ManagedRuntimePlatform,
} from "../packages/services/src/workspace-dependencies/manifest.ts";
import {
  managedRuntimeArtifacts,
  managedRuntimePlatform,
} from "../packages/services/src/workspace-dependencies/manifest.ts";
import { createWorkspaceDependenciesManagedRuntimeService } from "../packages/services/src/workspace-dependencies/service.ts";
import { extractPinnedTarGz } from "../packages/services/src/workspace-dependencies/download.ts";
import {
  managedRuntimeBinDirectories,
  prependPathEntries,
} from "../packages/services/src/runtime-tools/runtimeToolResolver.ts";

const execFile = promisify(execFileCallback);

const PLATFORM: ManagedRuntimePlatform = "darwin-arm64";
const FIXTURES = {
  node: Buffer.from("node runtime archive fixture"),
  python: Buffer.from("python runtime archive fixture"),
};

test("managed runtime PATH entries use this Host root and precede ambient tools", () => {
  const dataRoot = join(tmpdir(), "host-data");
  const managed = managedRuntimeBinDirectories(dataRoot);
  assert.deepEqual(managed, [
    join(dataRoot, "workspace-dependencies", "managed-runtimes", "current", "node", "bin"),
    join(dataRoot, "workspace-dependencies", "managed-runtimes", "current", "python", "bin"),
  ]);
  assert.equal(
    prependPathEntries(["/usr/local/bin", "/usr/bin"].join(delimiter), managed),
    [...managed, "/usr/local/bin", "/usr/bin"].join(delimiter),
  );
});

function artifact(
  runtime: "node" | "python",
  overrides: Partial<ManagedRuntimeArtifact> = {},
): ManagedRuntimeArtifact {
  const base = managedRuntimeArtifacts(PLATFORM).find((entry) => entry.runtime === runtime);
  assert.ok(base);
  const bytes = FIXTURES[runtime];
  return {
    ...base,
    url:
      runtime === "node"
        ? "https://nodejs.org/test/node.tar.gz"
        : "https://github.com/test/python.tar.gz",
    sha256: createHash("sha256").update(bytes).digest("hex"),
    maxBytes: 1024,
    version: runtime === "node" ? "1.2.3" : "4.5.6",
    expectedVersionOutput: runtime === "node" ? /^node-1\.2\.3$/u : /^python-4\.5\.6$/u,
    ...overrides,
  };
}

function testArtifacts(
  overrides: {
    node?: Partial<ManagedRuntimeArtifact>;
    python?: Partial<ManagedRuntimeArtifact>;
  } = {},
) {
  return [artifact("node", overrides.node), artifact("python", overrides.python)];
}

function makeResponse(url: string, bytes: Buffer): Response {
  const response = new Response(bytes.toString("utf8"), {
    status: 200,
    headers: { "content-length": String(bytes.byteLength) },
  });
  Object.defineProperty(response, "url", { value: url });
  return response;
}

function fakeFetch() {
  const requests: string[] = [];
  const fetch = async (input: URL | RequestInfo): Promise<Response> => {
    const url = input instanceof URL ? input.href : String(input);
    requests.push(url);
    return makeResponse(url, url.includes("node.tar.gz") ? FIXTURES.node : FIXTURES.python);
  };
  return { fetch: fetch as typeof globalThis.fetch, requests };
}

async function fakeExtract(archivePath: string, destination: string): Promise<void> {
  const runtime = archivePath.endsWith("node.tar.gz") ? "node" : "python";
  const binaryName = runtime === "node" ? "node" : "python3";
  const binaryPath = join(destination, "bin", binaryName);
  await mkdir(join(destination, "bin"), { recursive: true });
  await writeFile(binaryPath, "fixture executable");
  await chmod(binaryPath, 0o700);
}

function fakeProbe(path: string): Promise<string | null> {
  return Promise.resolve(path.endsWith("/node") ? "node-1.2.3" : "python-4.5.6");
}

async function withDataRoot<T>(run: (dataRoot: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-managed-runtimes-"));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function createService(
  dataRoot: string,
  settings: {
    artifacts?: ManagedRuntimeArtifact[];
    fetch?: typeof globalThis.fetch;
    extractArchive?: (archivePath: string, destination: string) => Promise<void>;
    probeExecutable?: (path: string) => Promise<string | null>;
    operationId?: () => string;
    platform?: string;
    arch?: string;
  } = {},
) {
  return createWorkspaceDependenciesManagedRuntimeService({
    dataRoot: () => dataRoot,
    platform: settings.platform ?? "darwin",
    arch: settings.arch ?? "arm64",
    manifest: () => settings.artifacts ?? testArtifacts(),
    fetch: settings.fetch,
    extractArchive: settings.extractArchive ?? fakeExtract,
    probeExecutable: settings.probeExecutable ?? fakeProbe,
    operationId: settings.operationId,
  });
}

test("the pinned manifest has only explicit Apple Silicon macOS and Linux architecture targets", () => {
  assert.equal(managedRuntimePlatform("darwin", "arm64"), "darwin-arm64");
  assert.equal(managedRuntimePlatform("darwin", "x64"), null);
  assert.equal(managedRuntimePlatform("linux", "x64"), "linux-x64");
  assert.equal(managedRuntimePlatform("win32", "x64"), null);
  assert.equal(managedRuntimePlatform("linux", "ia32"), null);
  const expectedNodeSha256 = {
    "darwin-arm64": "2a154d4a5458930e0a2d6a1ecf64eddf5a2b3e1c13636b609c2ecb042e8c4553",
    "linux-arm64": "ec53c915c3fdd8786c5685abd25ae3fe9fba0692307f9811d7caaadea1bcaf03",
    "linux-x64": "d9f88af72ad34f7ddf8e67289829f1698f54b6254f7d4f54b7453117ff1a3d2c",
  };
  for (const platform of ["darwin-arm64", "linux-arm64", "linux-x64"] as const) {
    const artifacts = managedRuntimeArtifacts(platform);
    assert.deepEqual(
      artifacts.map((entry) => entry.runtime),
      ["node", "python"],
    );
    assert.ok(artifacts.every((entry) => /^[a-f0-9]{64}$/u.test(entry.sha256)));
    const node = artifacts.find((entry) => entry.runtime === "node");
    assert.ok(node);
    assert.equal(node.version, "26.12.0");
    assert.match(node.url, /\/v26\.12\.0\/node-v26\.12\.0-/u);
    assert.ok(node.expectedVersionOutput.source.startsWith("^v26\\.12\\.0"));
    assert.equal(node.sha256, expectedNodeSha256[platform]);
  }
});

test("install verifies pinned fixture bytes, checks runtime versions, and activates both tools", async () => {
  await withDataRoot(async (dataRoot) => {
    const fetch = fakeFetch();
    const service = createService(dataRoot, {
      fetch: fetch.fetch,
      operationId: () => "operation-12345678",
    });
    const before = await service.getStatus();
    assert.equal(before.supported, true);
    assert.ok(before.runtimes.every((runtime) => !runtime.healthy));

    const installed = await service.install();
    assert.ok(installed.runtimes.every((runtime) => runtime.healthy));
    assert.equal(
      installed.runtimes.find((runtime) => runtime.id === "node")?.installedVersion,
      "1.2.3",
    );
    assert.equal(
      installed.runtimes.find((runtime) => runtime.id === "python")?.installedVersion,
      "4.5.6",
    );
    assert.equal(fetch.requests.length, 2);
    assert.equal(
      await readlink(join(installed.directory, "current")),
      "versions/operation-12345678",
    );
  });
});

test("Python downloads can follow the pinned GitHub release asset redirect", async () => {
  await withDataRoot(async (dataRoot) => {
    const requests: string[] = [];
    const fetch = (async (input: URL | RequestInfo) => {
      const url = input instanceof URL ? input.href : String(input);
      requests.push(url);
      if (url.endsWith("python.tar.gz")) {
        return new Response(null, {
          status: 302,
          headers: {
            location:
              "https://release-assets.githubusercontent.com/python.tar.gz?signature=fixture",
          },
        });
      }
      return makeResponse(url, url.includes("node.tar.gz") ? FIXTURES.node : FIXTURES.python);
    }) as typeof globalThis.fetch;
    const service = createService(dataRoot, { fetch });

    const installed = await service.install();
    assert.ok(installed.runtimes.every((runtime) => runtime.healthy));
    assert.ok(requests.includes("https://github.com/test/python.tar.gz"));
    assert.ok(
      requests.includes(
        "https://release-assets.githubusercontent.com/python.tar.gz?signature=fixture",
      ),
    );
  });
});

test("a checksum mismatch fails before extraction and removes only the staging directory", async () => {
  await withDataRoot(async (dataRoot) => {
    const fetch = fakeFetch();
    const badArtifacts = testArtifacts({ node: { sha256: "0".repeat(64) } });
    let extractionCount = 0;
    const service = createService(dataRoot, {
      artifacts: badArtifacts,
      fetch: fetch.fetch,
      extractArchive: async () => {
        extractionCount += 1;
      },
    });
    await assert.rejects(service.install(), /SHA-256 verification/u);
    assert.equal(extractionCount, 0);
    assert.deepEqual(await readdir(join(dataRoot, "workspace-dependencies", "managed-runtimes")), [
      "versions",
    ]);
    assert.deepEqual(
      await readdir(join(dataRoot, "workspace-dependencies", "managed-runtimes", "versions")),
      [],
    );
  });
});

test("streaming downloads stop when the byte limit is reached without a content-length header", async () => {
  await withDataRoot(async (dataRoot) => {
    const requests: string[] = [];
    const fetch = (async (input: URL | RequestInfo) => {
      const url = input instanceof URL ? input.href : String(input);
      requests.push(url);
      const response = new Response(
        (url.includes("node.tar.gz") ? FIXTURES.node : FIXTURES.python).toString("utf8"),
      );
      Object.defineProperty(response, "url", { value: url });
      return response;
    }) as typeof globalThis.fetch;
    let extractionCount = 0;
    const service = createService(dataRoot, {
      artifacts: testArtifacts({ node: { maxBytes: 8 } }),
      fetch,
      extractArchive: async () => {
        extractionCount += 1;
      },
    });

    await assert.rejects(service.install(), /exceeds its size limit/u);
    assert.equal(requests.length, 2);
    assert.equal(extractionCount, 0);
    assert.deepEqual(
      await readdir(join(dataRoot, "workspace-dependencies", "managed-runtimes", "versions")),
      [],
    );
  });
});

test("runtime downloads reject redirects to unapproved hosts", async () => {
  await withDataRoot(async (dataRoot) => {
    const requests: string[] = [];
    const fetch = (async (input: URL | RequestInfo) => {
      const url = input instanceof URL ? input.href : String(input);
      requests.push(url);
      return new Response(null, {
        status: 302,
        headers: { location: "https://example.test/stolen.tar.gz" },
      });
    }) as typeof globalThis.fetch;
    const service = createService(dataRoot, { fetch });

    await assert.rejects(service.install(), /redirected to an unapproved origin/u);
    assert.ok(requests.includes("https://nodejs.org/test/node.tar.gz"));
    assert.ok(!requests.includes("https://example.test/stolen.tar.gz"));
    assert.deepEqual(
      await readdir(join(dataRoot, "workspace-dependencies", "managed-runtimes", "versions")),
      [],
    );
  });
});

test("a failed replacement leaves the previously active runtime set intact", async () => {
  await withDataRoot(async (dataRoot) => {
    const firstFetch = fakeFetch();
    const firstArtifacts = testArtifacts();
    const initial = createService(dataRoot, {
      artifacts: firstArtifacts,
      fetch: firstFetch.fetch,
      operationId: () => "old-operation-123456",
    });
    await initial.install();
    const root = join(dataRoot, "workspace-dependencies", "managed-runtimes");

    const replacementArtifacts = testArtifacts({
      node: { version: "2.0.0", expectedVersionOutput: /^node-2\.0\.0$/u },
      python: { version: "5.0.0", expectedVersionOutput: /^python-5\.0\.0$/u },
    });
    const replacement = createService(dataRoot, {
      artifacts: replacementArtifacts,
      fetch: fakeFetch().fetch,
      operationId: () => "new-operation-123456",
      probeExecutable: async (path) =>
        path.includes(".staging-")
          ? path.endsWith("/node")
            ? "node-1.2.3"
            : "python-4.5.6"
          : fakeProbe(path),
    });
    await assert.rejects(replacement.install(), /pinned 2\.0\.0 version/u);
    assert.equal(await readlink(join(root, "current")), "versions/old-operation-123456");
    assert.ok((await initial.getStatus()).runtimes.every((runtime) => runtime.healthy));
  });
});

test("a post-activation status failure restores the previous runtime set before cleanup", async () => {
  await withDataRoot(async (dataRoot) => {
    const root = join(dataRoot, "workspace-dependencies", "managed-runtimes");
    const initial = createService(dataRoot, {
      fetch: fakeFetch().fetch,
      operationId: () => "old-operation-123456",
    });
    await initial.install();

    const replacementId = "new-operation-123456";
    const replacement = createService(dataRoot, {
      artifacts: testArtifacts({
        node: { version: "2.0.0", expectedVersionOutput: /^node-2\.0\.0$/u },
        python: { version: "5.0.0", expectedVersionOutput: /^python-5\.0\.0$/u },
      }),
      fetch: fakeFetch().fetch,
      operationId: () => replacementId,
      probeExecutable: async (path) => {
        if (path.includes(`/versions/${replacementId}/`)) {
          throw new Error("injected post-activation probe failure");
        }
        if (path.includes(".staging-")) {
          return path.endsWith("/node") ? "node-2.0.0" : "python-5.0.0";
        }
        return fakeProbe(path);
      },
    });

    await assert.rejects(replacement.install(), /injected post-activation probe failure/u);
    assert.equal(await readlink(join(root, "current")), "versions/old-operation-123456");
    assert.deepEqual(await readdir(join(root, "versions")), ["old-operation-123456"]);
    assert.ok((await initial.getStatus()).runtimes.every((runtime) => runtime.healthy));
  });
});

test("rollback refusal retains the promoted runtime tree", async () => {
  await withDataRoot(async (dataRoot) => {
    const root = join(dataRoot, "workspace-dependencies", "managed-runtimes");
    const initial = createService(dataRoot, {
      fetch: fakeFetch().fetch,
      operationId: () => "old-operation-123456",
    });
    await initial.install();

    const replacementId = "retained-operation-123456";
    let externalActivation: Promise<void> | null = null;
    const replacement = createService(dataRoot, {
      artifacts: testArtifacts({
        node: { version: "2.0.0", expectedVersionOutput: /^node-2\.0\.0$/u },
        python: { version: "5.0.0", expectedVersionOutput: /^python-5\.0\.0$/u },
      }),
      fetch: fakeFetch().fetch,
      operationId: () => replacementId,
      probeExecutable: async (path) => {
        if (path.includes(`/versions/${replacementId}/`)) {
          if (!externalActivation) {
            const externalLink = join(root, ".external-current");
            externalActivation = (async () => {
              await symlink("versions/external-operation-123456", externalLink, "dir");
              await rename(externalLink, join(root, "current"));
            })();
          }
          await externalActivation;
          throw new Error("injected post-activation probe failure");
        }
        if (path.includes(".staging-")) {
          return path.endsWith("/node") ? "node-2.0.0" : "python-5.0.0";
        }
        return fakeProbe(path);
      },
    });

    await assert.rejects(replacement.install(), AggregateError);
    assert.equal(await readlink(join(root, "current")), "versions/external-operation-123456");
    assert.deepEqual(
      (await readdir(join(root, "versions"))).sort(),
      ["old-operation-123456", replacementId].sort(),
    );
    assert.deepEqual((await readdir(join(root, "versions", replacementId))).sort(), [
      "node",
      "python",
    ]);
  });
});

test("separate Host services serialize replacement and rollback for a shared runtime root", async () => {
  await withDataRoot(async (dataRoot) => {
    const root = join(dataRoot, "workspace-dependencies", "managed-runtimes");
    const initial = createService(dataRoot, {
      fetch: fakeFetch().fetch,
      operationId: () => "old-operation-123456",
    });
    await initial.install();

    const firstReplacementId = "first-host-operation-123456";
    let releaseFirstStatus!: () => void;
    const firstStatusGate = new Promise<void>((resolve) => {
      releaseFirstStatus = resolve;
    });
    let markFirstStatusEntered!: () => void;
    const firstStatusEntered = new Promise<void>((resolve) => {
      markFirstStatusEntered = resolve;
    });
    let markedFirstStatusEntered = false;
    const firstHost = createService(dataRoot, {
      artifacts: testArtifacts({
        node: { version: "2.0.0", expectedVersionOutput: /^node-2\.0\.0$/u },
        python: { version: "5.0.0", expectedVersionOutput: /^python-5\.0\.0$/u },
      }),
      fetch: fakeFetch().fetch,
      operationId: () => firstReplacementId,
      probeExecutable: async (path) => {
        if (path.includes(`/versions/${firstReplacementId}/`)) {
          if (!markedFirstStatusEntered) {
            markedFirstStatusEntered = true;
            markFirstStatusEntered();
          }
          await firstStatusGate;
          throw new Error("injected first Host post-activation failure");
        }
        if (path.includes(".staging-")) {
          return path.endsWith("/node") ? "node-2.0.0" : "python-5.0.0";
        }
        return fakeProbe(path);
      },
    });
    const firstInstall = firstHost.install();
    await firstStatusEntered;

    const secondFetch = fakeFetch();
    const secondReplacementId = "second-host-operation-123456";
    const secondHost = createService(dataRoot, {
      artifacts: testArtifacts({
        node: { version: "3.0.0", expectedVersionOutput: /^node-3\.0\.0$/u },
        python: { version: "6.0.0", expectedVersionOutput: /^python-6\.0\.0$/u },
      }),
      fetch: secondFetch.fetch,
      operationId: () => secondReplacementId,
      probeExecutable: async (path) => {
        if (path.includes(".staging-") || path.includes(`/versions/${secondReplacementId}/`)) {
          return path.endsWith("/node") ? "node-3.0.0" : "python-6.0.0";
        }
        return fakeProbe(path);
      },
    });
    const secondInstall = secondHost.install();
    let secondHostWaited = false;
    let activeWhileFirstHeld: string | null = null;
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      secondHostWaited = secondFetch.requests.length === 0;
      activeWhileFirstHeld = await readlink(join(root, "current")).catch(() => null);
    } finally {
      releaseFirstStatus();
    }

    const [firstResult, secondResult] = await Promise.allSettled([firstInstall, secondInstall]);
    assert.equal(secondHostWaited, true);
    assert.equal(activeWhileFirstHeld, `versions/${firstReplacementId}`);
    assert.equal(firstResult.status, "rejected");
    assert.match(String(firstResult.reason), /injected first Host post-activation failure/u);
    assert.equal(secondResult.status, "fulfilled");
    assert.equal(await readlink(join(root, "current")), `versions/${secondReplacementId}`);
    assert.deepEqual(
      (await readdir(join(root, "versions"))).sort(),
      ["old-operation-123456", secondReplacementId].sort(),
    );
    assert.equal(secondFetch.requests.length, 2);
  });
});

test("a first install with post-activation health failure removes its active link and version", async () => {
  await withDataRoot(async (dataRoot) => {
    const root = join(dataRoot, "workspace-dependencies", "managed-runtimes");
    const operation = "first-operation-123456";
    const service = createService(dataRoot, {
      fetch: fakeFetch().fetch,
      operationId: () => operation,
      probeExecutable: async (path) => {
        if (path.includes(`/versions/${operation}/`)) {
          return null;
        }
        return fakeProbe(path);
      },
    });

    await assert.rejects(service.install(), /post-activation health check/u);
    await assert.rejects(readlink(join(root, "current")), { code: "ENOENT" });
    assert.deepEqual(await readdir(join(root, "versions")), []);
    assert.ok((await service.getStatus()).runtimes.every((runtime) => !runtime.healthy));
  });
});

test("reset removes only Host-owned runtime files and preserves neighboring data", async () => {
  await withDataRoot(async (dataRoot) => {
    const sibling = join(dataRoot, "workspace-dependencies", "other-state.json");
    await mkdir(join(dataRoot, "workspace-dependencies"), { recursive: true });
    await writeFile(sibling, "keep");
    const service = createService(dataRoot, { fetch: fakeFetch().fetch });
    await service.install();

    const reset = await service.reset();
    assert.ok(reset.runtimes.every((runtime) => !runtime.healthy));
    assert.equal(await readFile(sibling, "utf8"), "keep");
    assert.deepEqual(await readdir(join(dataRoot, "workspace-dependencies")), ["other-state.json"]);
  });
});

test("a symlink at the managed parent is rejected without writing through it", async () => {
  await withDataRoot(async (dataRoot) => {
    const outside = join(dataRoot, "outside-target");
    await symlink(outside, join(dataRoot, "workspace-dependencies"));
    const fetch = fakeFetch();
    const service = createService(dataRoot, { fetch: fetch.fetch });

    await assert.rejects(service.install(), /unexpected non-directory entry/u);
    assert.equal(fetch.requests.length, 0);
    await assert.rejects(readdir(outside));
  });
});

test("an extracted runtime executable cannot resolve outside its staging tree", async () => {
  await withDataRoot(async (dataRoot) => {
    const outsideNode = join(dataRoot, "outside-node");
    await writeFile(outsideNode, "outside");
    await chmod(outsideNode, 0o700);
    const fetch = fakeFetch();
    const extractArchive = async (archivePath: string, destination: string) => {
      if (archivePath.endsWith("node.tar.gz")) {
        await mkdir(join(destination, "bin"), { recursive: true });
        await symlink(outsideNode, join(destination, "bin", "node"));
        return;
      }
      await fakeExtract(archivePath, destination);
    };
    const service = createService(dataRoot, { fetch: fetch.fetch, extractArchive });

    await assert.rejects(service.install(), /resolves outside its staging directory/u);
    assert.equal(fetch.requests.length, 2);
    assert.equal(await readFile(outsideNode, "utf8"), "outside");
    assert.deepEqual(
      await readdir(join(dataRoot, "workspace-dependencies", "managed-runtimes", "versions")),
      [],
    );
  });
});

test("unsupported Hosts fail closed without making a network request", async () => {
  await withDataRoot(async (dataRoot) => {
    const fetch = fakeFetch();
    const service = createService(dataRoot, { platform: "win32", arch: "x64", fetch: fetch.fetch });
    const status = await service.getStatus();
    assert.equal(status.supported, false);
    await assert.rejects(service.install(), /not available for this Host platform/u);
    assert.equal(fetch.requests.length, 0);
  });
});

test("concurrent install requests serialize so each pinned artifact is fetched once", async () => {
  await withDataRoot(async (dataRoot) => {
    const fetch = fakeFetch();
    const service = createService(dataRoot, {
      fetch: fetch.fetch,
      operationId: () => "single-operation-1234",
    });
    const [first, second] = await Promise.all([service.install(), service.install()]);
    assert.ok(first.runtimes.every((runtime) => runtime.healthy));
    assert.ok(second.runtimes.every((runtime) => runtime.healthy));
    assert.equal(fetch.requests.length, 2);
  });
});

test("installation rejects a non-HTTPS or non-approved artifact origin before fetching", async () => {
  await withDataRoot(async (dataRoot) => {
    const fetch = fakeFetch();
    const service = createService(dataRoot, {
      artifacts: testArtifacts({ node: { url: "http://example.test/node.tar.gz" } }),
      fetch: fetch.fetch,
    });
    await assert.rejects(service.install(), /URL is not approved/u);
    assert.equal(fetch.requests.length, 0);
  });
});

test("the pinned tar extractor strips one archive root into staging", async () => {
  await withDataRoot(async (dataRoot) => {
    const archiveRoot = join(dataRoot, "runtime-root");
    const archivePath = join(dataRoot, "runtime-fixture.tar.gz");
    const destination = join(dataRoot, "extracted");
    await mkdir(join(archiveRoot, "bin"), { recursive: true });
    await mkdir(destination);
    await writeFile(join(archiveRoot, "bin", "node"), "fixture");
    await execFile("tar", ["-czf", archivePath, "-C", dataRoot, "runtime-root"]);

    await extractPinnedTarGz(archivePath, destination);
    assert.equal(await readFile(join(destination, "bin", "node"), "utf8"), "fixture");
    await assert.rejects(readFile(join(destination, "runtime-root", "bin", "node")));
  });
});
