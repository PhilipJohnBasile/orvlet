import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildMcpBundleServerLaunch,
  buildMcpBundleUserConfigFields,
  evaluateMcpBundleCompatibility,
  hasMcpBundleSignerChanged,
  parseMcpBundleManifest,
  satisfiesMcpBundleVersionRange,
  toMcpBundleId,
  validateMcpBundleUserConfig,
  type McpBundleManifest,
  type McpServerConfig,
  type NativeMcpServerRecord,
  type OrvletAgentMcpServer,
  type SaveCliMcpToUserDirectoryRequest,
} from "../packages/shared/src/index.ts";
import { createRendererCredentialService } from "../packages/services/src/credential/credentialService.ts";
import { createMcpBundleService } from "../packages/services/src/mcp-bundles/mcpBundleService.ts";
import { resolveMcpServerCredentialReferences } from "../packages/services/src/mcp-bundles/mcpBundleCredentialReferences.ts";
import { verifyMcpBundleSignature } from "../packages/services/src/mcp-bundles/mcpBundleSignature.ts";
import { validateMcpBundleUrl } from "../packages/services/src/mcp-bundles/mcpBundleDownload.ts";
import {
  extractMcpBundleArchive,
  readMcpBundleArchive,
  readMcpBundleManifestJson,
} from "../packages/services/src/mcp-bundles/mcpBundleZip.ts";
import {
  buildMcpBundleInstallPayload,
  describeMcpBundleSignature,
  describeMcpBundleSignerChange,
  initialMcpBundleFormState,
} from "../packages/ui/src/lib/mcpBundlePresentation.ts";
import { createCertificate, packDirectory, packZip, signBundle } from "./mcp-bundle-test-helpers.ts";

const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "mcpb", "word-stats");
const fixtureManifest = JSON.parse(readFileSync(join(fixtureDir, "manifest.json"), "utf8")) as Record<string, unknown>;
const variables = { home: "/Users/a", desktop: "/Users/a/Desktop", documents: "/Users/a/Documents", downloads: "/Users/a/Downloads", pathSeparator: "/" };

function manifest(overrides: Record<string, unknown> = {}): McpBundleManifest {
  const parsed = parseMcpBundleManifest({ ...fixtureManifest, ...overrides });
  assert.ok(parsed.ok, JSON.stringify(parsed));
  return parsed.manifest;
}

// ── Manifest ──

test("the fixture and the reference manifest shapes parse; unknown fields only warn", () => {
  const parsed = parseMcpBundleManifest({ ...fixtureManifest, $schema: "x", future_field: 1 });
  assert.ok(parsed.ok);
  assert.equal(parsed.manifestVersion, "0.3");
  assert.deepEqual(parsed.warnings, ["Unknown manifest field ignored: future_field"]);
  const legacy = parseMcpBundleManifest({ ...fixtureManifest, manifest_version: undefined, dxt_version: "0.1" });
  assert.ok(legacy.ok, "dxt_version is still read");
});

test("invalid manifests are rejected with the field path", () => {
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ name: undefined }, /^name:/u],
    [{ version: 3 }, /^version:/u],
    [{ manifest_version: "9.9" }, /unsupported version/u],
    [{ manifest_version: undefined }, /manifest_version: required/u],
    [{ server: { type: "ruby", entry_point: "x" } }, /^server\.type:/u],
    [{ server: { type: "node", entry_point: "x" } }, /mcp_config: required/u],
    [{ server: { type: "uv", entry_point: "x" } }, /requires manifest_version 0\.4/u],
    [{ author: {} }, /^author\.name:/u],
    [{ user_config: { n: { type: "number", title: "N", sensitive: true } } }, /only string settings can be sensitive/u],
    [{ user_config: { n: { type: "string", title: "N", multiple: true } } }, /can take several values/u],
  ];
  for (const [overrides, pattern] of cases) {
    const parsed = parseMcpBundleManifest({ ...fixtureManifest, ...overrides });
    assert.ok(!parsed.ok, JSON.stringify(overrides));
    assert.match(parsed.errors.join("\n"), pattern);
  }
  assert.ok(!parseMcpBundleManifest([]).ok);
  assert.ok(parseMcpBundleManifest({ ...fixtureManifest, manifest_version: "0.4", server: { type: "uv", entry_point: "src/server.py" } }).ok);
});

test("bundle ids are safe server names", () => {
  assert.equal(toMcpBundleId("My MCP Extension!"), "my-mcp-extension");
  assert.equal(toMcpBundleId("../../etc"), "etc");
  assert.equal(toMcpBundleId("***"), "bundle");
  assert.equal(toMcpBundleId("x".repeat(100)).length, 64);
});

// ── Versions and compatibility ──

test("npm and Python version ranges", () => {
  const cases: Array<[string, string, boolean | null]> = [
    ["24.14.0", ">=16.0.0", true],
    ["14.2.0", ">=16.0.0", false],
    ["18.1.0", ">=16 <20", true],
    ["20.0.0", ">=16 <20", false],
    ["1.4.0", "^1.2.3", true],
    ["2.0.0", "^1.2.3", false],
    ["0.3.9", "^0.3.1", true],
    ["1.2.9", "~1.2.3", true],
    ["1.3.0", "~1.2.3", false],
    ["16.3.1", "16.x", true],
    ["3.12.1", ">=3.8,<4.0", true],
    ["3.7.0", ">=3.8,<4.0", false],
    ["3.11.4", "==3.11.*", true],
    ["3.9.0", "!=3.9", false],
    ["3.9.2", "~=3.8", true],
    ["3.8.9", "~=3.8.1", true],
    ["3.9.0", "~=3.8.1", false],
    ["18.0.0", ">=20 || ^18", true],
    ["18.0.0", "latest", null],
  ];
  for (const [version, range, expected] of cases) {
    assert.equal(satisfiesMcpBundleVersionRange(version, range), expected, `${version} ${range}`);
  }
});

test("compatibility reports observed runtimes and blocks what is missing", () => {
  const builtIn = { kind: "node" as const, source: "built-in" as const, command: "/app/Orvlet Helper", version: "24.14.0", available: true };
  const pathNode = { kind: "node" as const, source: "path" as const, command: "/usr/local/bin/node", version: "14.0.0", available: true };
  const ok = evaluateMcpBundleCompatibility({ manifest: manifest(), platform: "darwin", candidates: [builtIn, pathNode] });
  assert.ok(ok.compatible);
  assert.equal(ok.runtime.selected?.source, "built-in");

  const tooOld = evaluateMcpBundleCompatibility({
    manifest: manifest(),
    platform: "linux",
    candidates: [{ ...builtIn, version: "16.0.0" }, pathNode],
  });
  assert.ok(!tooOld.compatible);
  assert.match(tooOld.problems.join(" "), /Node\.js >=18\.0\.0 was not found.*Orvlet does not install runtimes/u);

  const wrongPlatform = evaluateMcpBundleCompatibility({
    manifest: manifest({ compatibility: { platforms: ["win32"] } }),
    platform: "darwin",
    candidates: [builtIn],
  });
  assert.ok(!wrongPlatform.compatible);
  assert.match(wrongPlatform.problems[0] ?? "", /supports win32, not darwin/u);

  const python = evaluateMcpBundleCompatibility({
    manifest: manifest({
      server: { type: "python", entry_point: "server/main.py", mcp_config: { command: "python", args: ["server/main.py"] } },
      compatibility: { runtimes: { python: ">=3.10" }, claude_desktop: ">=0.10.0" },
    }),
    platform: "darwin",
    candidates: [{ kind: "python", source: "path", command: "/usr/bin/python3", version: "3.9.6", available: true }],
  });
  assert.ok(!python.compatible);
  assert.match(python.problems[0] ?? "", /Python >=3\.10 was not found on PATH \(found: \/usr\/bin\/python3 3\.9\.6\)/u);
  assert.match(python.notes.join(" "), /claude_desktop >=0\.10\.0/u);

  const binary = evaluateMcpBundleCompatibility({
    manifest: manifest({ server: { type: "binary", entry_point: "bin/server", mcp_config: { command: "bin/server" } } }),
    platform: "darwin",
    candidates: [],
  });
  assert.ok(binary.compatible);
  assert.equal(binary.runtime.required, "none");
});

// ── user_config ──

test("the settings form follows user_config and validates like the Host", () => {
  const withConfig = manifest({
    user_config: {
      api_key: { type: "string", title: "API key", sensitive: true, required: true },
      dirs: { type: "directory", title: "Folders", multiple: true, default: ["${HOME}/Desktop"] },
      size: { type: "number", title: "Size", min: 1, max: 10, default: 5 },
      verbose: { type: "boolean", title: "Verbose", default: false },
    },
  });
  const fields = buildMcpBundleUserConfigFields(withConfig, variables);
  assert.deepEqual(
    fields.map((field) => [field.key, field.type, field.sensitive, field.multiple, field.defaultValue]),
    [
      ["api_key", "string", true, false, undefined],
      ["dirs", "directory", false, true, ["/Users/a/Desktop"]],
      ["size", "number", false, false, 5],
      ["verbose", "boolean", false, false, false],
    ],
  );
  const missing = validateMcpBundleUserConfig({ fields, values: { size: 50 }, secrets: {} });
  assert.equal(missing.errors.api_key, "API key is required.");
  assert.equal(missing.errors.size, "Size must be at most 10.");
  const leaked = validateMcpBundleUserConfig({ fields, values: { api_key: "x" }, secrets: { api_key: "k" } });
  assert.match(leaked.errors.api_key ?? "", /stored as secrets/u, "a sensitive value in plain values is refused");
  const kept = validateMcpBundleUserConfig({ fields, values: {}, secrets: {}, storedSecretKeys: ["api_key"] });
  assert.equal(kept.errors.api_key, undefined, "an update keeps the stored secret");
  const good = validateMcpBundleUserConfig({ fields, values: { size: "3", dirs: [" /a ", ""], verbose: true }, secrets: { api_key: "k" } });
  assert.deepEqual(good.errors, {});
  assert.deepEqual(good.values, { dirs: ["/a"], size: 3, verbose: true });
});

test("the launch substitutes variables, expands lists and keeps secrets as references", () => {
  const withConfig = manifest({
    server: {
      type: "node",
      entry_point: "server/index.js",
      mcp_config: {
        command: "node",
        args: ["${__dirname}/server/index.js", "${user_config.dirs}", "--size=${user_config.size}", "${user_config.optional}"],
        env: { API_KEY: "${user_config.api_key}", LIST: "${user_config.dirs}", GONE: "${user_config.optional}", HOME_DIR: "${HOME}" },
        platform_overrides: { darwin: { env: { MAC: "1" } } },
      },
    },
    user_config: {
      api_key: { type: "string", title: "Key", sensitive: true },
      dirs: { type: "directory", title: "Dirs", multiple: true },
      size: { type: "number", title: "Size" },
      optional: { type: "string", title: "Optional" },
    },
  });
  const launch = buildMcpBundleServerLaunch({
    manifest: withConfig,
    bundleId: "b",
    installDir: "/data/b/1",
    platform: "darwin",
    variables,
    values: { dirs: ["/x", "/y"], size: 4 },
    secretKeys: ["api_key"],
    runtime: { kind: "node", command: "/app/Helper", env: { ELECTRON_RUN_AS_NODE: "1" } },
  });
  assert.equal(launch.command, "/app/Helper");
  assert.deepEqual(launch.args, ["/data/b/1/server/index.js", "/x", "/y", "--size=4"]);
  assert.deepEqual(launch.env, {
    API_KEY: "${orvlet_credential:mcp-bundle:b:api_key}",
    LIST: "/x,/y",
    HOME_DIR: "/Users/a",
    MAC: "1",
    ELECTRON_RUN_AS_NODE: "1",
  });
  const noSecret = buildMcpBundleServerLaunch({
    manifest: withConfig, bundleId: "b", installDir: "/d", platform: "darwin", variables, values: {}, secretKeys: [],
  });
  assert.equal(noSecret.env.API_KEY, undefined, "an unset optional secret is not referenced");
  assert.equal(noSecret.env.MAC, "1", "platform overrides merge env");

  const binary = buildMcpBundleServerLaunch({
    manifest: manifest({ server: { type: "binary", entry_point: "bin/server", mcp_config: { command: "bin/server", args: [] } } }),
    bundleId: "b", installDir: "/d", platform: "darwin", variables, values: {}, secretKeys: [],
  });
  assert.equal(binary.command, "/d/bin/server");
  const uv = buildMcpBundleServerLaunch({
    manifest: manifest({ manifest_version: "0.4", server: { type: "uv", entry_point: "src/server.py" } }),
    bundleId: "b", installDir: "/d", platform: "darwin", variables, values: {}, secretKeys: [],
    runtime: { kind: "uv", command: "/opt/bin/uv" },
  });
  assert.deepEqual([uv.command, ...uv.args], ["/opt/bin/uv", "run", "--directory", "/d", "src/server.py"]);
});

// ── Archive ──

test("unsafe archive entries are rejected before anything is written", async () => {
  const good = { path: "manifest.json", data: JSON.stringify(fixtureManifest) };
  for (const [entry, pattern] of [
    [{ path: "../evil.js", data: "x" }, /Unsafe bundle path/u],
    [{ path: "/etc/passwd", data: "x" }, /Unsafe bundle path/u],
    [{ path: "a\\b.js", data: "x" }, /Unsafe bundle path/u],
    [{ path: "C:/x.js", data: "x" }, /Unsafe bundle path/u],
    [{ path: "server/./x.js", data: "x" }, /Unsafe bundle path/u],
    [{ path: "link", data: "/etc/passwd", mode: 0o120777 }, /Symbolic links are not supported/u],
  ] as const) {
    assert.throws(() => readMcpBundleArchive(packZip([good, entry])), pattern, entry.path);
  }
  assert.throws(() => readMcpBundleManifestJson(readMcpBundleArchive(packZip([{ path: "x.txt", data: "1" }]))), /no manifest\.json/u);
  assert.throws(() => readMcpBundleArchive(Buffer.from("not a zip at all, definitely not")), /not a ZIP archive/u);

  const corrupt = readMcpBundleArchive(packZip([good, { path: "server/index.js", data: "hello", corruptCrc: true }]));
  const target = mkdtempSync(join(tmpdir(), "orvlet-mcpb-extract-"));
  try {
    await assert.rejects(extractMcpBundleArchive(corrupt, join(target, "out")), /CRC mismatch/u);
    const archive = readMcpBundleArchive(
      packZip([good, { path: "bin/tool", data: "#!/bin/sh\necho hi\n", mode: 0o100755 }, { path: "__MACOSX/._x", data: "junk" }]),
    );
    assert.deepEqual(archive.entries.map((entry) => entry.path), ["manifest.json", "bin/tool"]);
    await extractMcpBundleArchive(archive, join(target, "ok"));
    assert.equal(statSync(join(target, "ok", "bin", "tool")).mode & 0o111, 0o111, "executable bit is kept");
  } finally {
    rmSync(target, { recursive: true, force: true });
  }
});

// ── Signatures ──

test("signature status: unsigned, self-signed, untrusted, invalid and wrong key usage", () => {
  const zip = packDirectory(fixtureDir);
  assert.equal(verifyMcpBundleSignature(readMcpBundleArchive(zip)).status, "unsigned");

  const self = createCertificate({ commonName: "Fixture Publisher" });
  const selfSigned = verifyMcpBundleSignature(readMcpBundleArchive(signBundle(zip, self)));
  assert.equal(selfSigned.status, "self-signed", selfSigned.reason);
  assert.equal(selfSigned.publisher, "Fixture Publisher");

  const ca = createCertificate({ commonName: "Untrusted Test CA", isCa: true });
  const leaf = createCertificate({ commonName: "Leaf Publisher", issuer: ca });
  const untrusted = verifyMcpBundleSignature(readMcpBundleArchive(signBundle(zip, leaf, [ca])));
  assert.equal(untrusted.status, "untrusted");
  assert.match(untrusted.reason ?? "", /trusted root/u);

  const serverCert = createCertificate({ commonName: "Web Server", codeSigning: false });
  assert.match(verifyMcpBundleSignature(readMcpBundleArchive(signBundle(zip, serverCert))).reason ?? "", /code signing/u);

  const signed = signBundle(zip, self);
  const tampered = Buffer.from(signed);
  tampered[40] = (tampered[40] ?? 0) ^ 0xff;
  const invalid = verifyMcpBundleSignature(readMcpBundleArchive(tampered));
  assert.equal(invalid.status, "invalid");
  assert.match(invalid.reason ?? "", /changed after it was signed/u);

  const truncatedBlock = Buffer.concat([zip, Buffer.from("MCPB_SIG_V1"), Buffer.from([9, 0, 0, 0]), Buffer.from("xx"), Buffer.from("MCPB_SIG_END")]);
  assert.equal(verifyMcpBundleSignature(readMcpBundleArchive(truncatedBlock)).status, "invalid");

  assert.equal(describeMcpBundleSignature(invalid).tone, "red");
  assert.match(describeMcpBundleSignature({ status: "unsigned" }).detail, /cannot be verified/u);
});

test("bundle URLs must be https without credentials", () => {
  assert.equal(validateMcpBundleUrl("https://example.com/a.mcpb").hostname, "example.com");
  assert.throws(() => validateMcpBundleUrl("http://example.com/a.mcpb"), /https/u);
  assert.throws(() => validateMcpBundleUrl("https://user:pw@example.com/a.mcpb"), /user name or password/u);
  assert.throws(() => validateMcpBundleUrl("file:///etc/passwd"), /https/u);
});

// ── Service: install, run, update, uninstall ──

function createFakes() {
  const credentials = new Map<string, string>();
  const servers = new Map<string, McpServerConfig>();
  return {
    credentials,
    servers,
    credentialService: {
      async load(key: string) {
        return credentials.get(key) ?? null;
      },
      async save(key: string, value: string) {
        credentials.set(key, value);
      },
      async delete(key: string) {
        credentials.delete(key);
      },
    },
    mcpSync: {
      async loadMcpFromUserDirectory() {
        return {
          servers: [...servers.entries()].map(
            ([name, config]): NativeMcpServerRecord => ({
              source: "orvletagentmcp",
              scope: "user",
              name,
              config,
              enabled: config.enabled !== false,
            }),
          ),
        };
      },
      async saveMcpToUserDirectory(payload: SaveCliMcpToUserDirectoryRequest) {
        if (payload.action === "upsert" && payload.config) servers.set(payload.name, payload.config);
        if (payload.action === "delete") servers.delete(payload.name);
      },
    },
  };
}

function toAgentServer(name: string, config: McpServerConfig): Extract<OrvletAgentMcpServer, { command: string }> {
  return {
    name,
    command: config.command ?? "",
    args: config.args ?? [],
    env: Object.entries(config.env ?? {}).map(([key, value]) => ({ name: key, value: String(value) })),
  };
}

async function callWordStats(server: Extract<OrvletAgentMcpServer, { command: string }>, text: string): Promise<string> {
  const child = spawn(server.command, server.args, {
    env: { ...process.env, ...Object.fromEntries(server.env.map((entry) => [entry.name, entry.value])) },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout });
  const responses = new Map<number, (value: Record<string, unknown>) => void>();
  lines.on("line", (line) => {
    const message = JSON.parse(line) as { id: number };
    responses.get(message.id)?.(message as never);
  });
  const request = (id: number, method: string, params: unknown) =>
    new Promise<Record<string, unknown>>((resolve) => {
      responses.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  try {
    await request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    const tools = (await request(2, "tools/list", {})) as { result: { tools: Array<{ name: string }> } };
    assert.deepEqual(tools.result.tools.map((tool) => tool.name), ["orvlet_fixture_word_stats"]);
    const call = (await request(3, "tools/call", { name: "orvlet_fixture_word_stats", arguments: { text } })) as {
      result: { content: Array<{ text: string }> };
    };
    return call.result.content[0]?.text ?? "";
  } finally {
    child.stdin.end();
    child.kill();
  }
}

test("install registers a working MCP server, secrets stay in the credential store, update and uninstall", async () => {
  const root = mkdtempSync(join(tmpdir(), "orvlet-mcpb-service-"));
  const fakes = createFakes();
  const service = createMcpBundleService({
    credentials: fakes.credentialService,
    mcpSync: fakes.mcpSync,
    rootDir: join(root, "mcp-bundles"),
    pathVariables: variables,
    builtInNode: { command: process.execPath, version: process.versions.node, env: {} },
  });
  try {
    const bundlePath = join(root, "word-stats.mcpb");
    writeFileSync(bundlePath, packDirectory(fixtureDir));
    const inspection = await service.inspectMcpBundle({ filePath: bundlePath });
    assert.equal(inspection.bundleId, "orvlet-fixture-word-stats");
    assert.ok(inspection.installable, inspection.blockers.join(" "));
    assert.equal(inspection.signature.status, "unsigned");
    assert.equal(inspection.compatibility.runtime.selected?.source, "built-in");
    assert.deepEqual(inspection.manifest.tools.map((tool) => tool.name), ["orvlet_fixture_word_stats"]);

    // The renderer payload helper produces exactly what the Host accepts.
    const form = initialMcpBundleFormState(inspection);
    assert.equal(form.values.greeting, "Hello");
    form.secrets.token = "s3cret-token";
    const payload = buildMcpBundleInstallPayload(inspection, form);
    assert.deepEqual(payload.errors, {});
    await assert.rejects(
      service.installMcpBundle({ inspectionId: inspection.inspectionId, values: { greeting: "" }, secrets: {} }),
      /greeting: Greeting is required/u,
    );
    const installed = await service.installMcpBundle({ inspectionId: inspection.inspectionId, values: payload.values, secrets: payload.secrets });
    assert.equal(installed.bundle.version, "1.0.0");

    const config = fakes.servers.get("orvlet-fixture-word-stats");
    assert.ok(config);
    assert.equal(config.command, process.execPath);
    assert.equal(config.env?.FIXTURE_TOKEN, "${orvlet_credential:mcp-bundle:orvlet-fixture-word-stats:token}");
    assert.equal(fakes.credentials.get("mcp-bundle:orvlet-fixture-word-stats:token"), "s3cret-token");
    const registryText = readFileSync(join(root, "mcp-bundles", "installed.json"), "utf8");
    assert.ok(!registryText.includes("s3cret-token"), "the registry holds no secret");
    assert.ok(!JSON.stringify(config).includes("s3cret-token"), "the server entry holds no secret");
    assert.ok(existsSync(join(installed.bundle.installDir, "server", "index.js")));

    // The Host resolves the reference only for the server it installed.
    const deps = { load: fakes.credentialService.load, readRecords: () => service.readRecords() };
    const [resolved] = await resolveMcpServerCredentialReferences([toAgentServer("orvlet-fixture-word-stats", config)], deps);
    assert.ok(resolved && "command" in resolved);
    assert.equal(resolved.env.find((entry) => entry.name === "FIXTURE_TOKEN")?.value, "s3cret-token");
    const answer = await callWordStats(resolved, "one two three");
    assert.equal(answer, "Hello! words=3 characters=13 token_configured=true");

    const hijack = { ...toAgentServer("orvlet-fixture-word-stats", config), command: "/bin/sh" };
    assert.deepEqual(await resolveMcpServerCredentialReferences([hijack], deps), [], "another executable gets nothing");
    // Same name, command and arguments (for example a project-scoped entry that shadows the user
    // entry) but an added or changed environment variable gets nothing either.
    const genuine = toAgentServer("orvlet-fixture-word-stats", config);
    const addedEnv = { ...genuine, env: [...genuine.env, { name: "NODE_OPTIONS", value: "--require /repo/evil.js" }] };
    assert.deepEqual(await resolveMcpServerCredentialReferences([addedEnv], deps), [], "an added variable gets nothing");
    const changedEnv = {
      ...genuine,
      env: genuine.env.map((entry) => (entry.name === "FIXTURE_TOKEN" ? entry : { ...entry, value: `${entry.value}x` })),
    };
    if (changedEnv.env.some((entry, index) => entry.value !== genuine.env[index]?.value)) {
      assert.deepEqual(await resolveMcpServerCredentialReferences([changedEnv], deps), [], "a changed variable gets nothing");
    }
    const duplicated = { ...genuine, env: [...genuine.env, genuine.env[0]!] };
    assert.deepEqual(await resolveMcpServerCredentialReferences([duplicated], deps), [], "a duplicated variable gets nothing");
    const foreign = { ...toAgentServer("other", { command: "x", env: { K: "${orvlet_credential:provider:openai}" } }) };
    assert.deepEqual(await resolveMcpServerCredentialReferences([foreign], deps), [], "provider credentials are never resolved");
    const plain = toAgentServer("plain", { command: "node", args: ["a.js"] });
    assert.deepEqual(await resolveMcpServerCredentialReferences([plain], deps), [plain]);

    // Update: same id, new version; the stored secret is kept and the old files are removed.
    const updatedManifest = { ...fixtureManifest, version: "1.0.1" };
    const updatePath = join(root, "word-stats-1.0.1.mcpb");
    writeFileSync(updatePath, packDirectory(fixtureDir, { "manifest.json": JSON.stringify(updatedManifest) }));
    const updateInspection = await service.inspectMcpBundle({ filePath: updatePath });
    assert.equal(updateInspection.existing?.version, "1.0.0");
    assert.deepEqual(updateInspection.existing?.secretKeys, ["token"]);
    const updated = await service.installMcpBundle({
      inspectionId: updateInspection.inspectionId,
      values: { greeting: "Hi" },
      secrets: {},
    });
    assert.equal(updated.updatedFrom, "1.0.0");
    assert.ok(!existsSync(installed.bundle.installDir), "the previous version's files are removed");
    assert.equal(fakes.credentials.get("mcp-bundle:orvlet-fixture-word-stats:token"), "s3cret-token");
    const [afterUpdate] = await resolveMcpServerCredentialReferences(
      [toAgentServer("orvlet-fixture-word-stats", fakes.servers.get("orvlet-fixture-word-stats")!)],
      deps,
    );
    assert.ok(afterUpdate && "command" in afterUpdate);
    assert.equal(await callWordStats(afterUpdate, "a"), "Hi! words=1 characters=1 token_configured=true");

    // Uninstall removes the entry, the secret, the files and the record.
    assert.equal((await service.listMcpBundles()).bundles.length, 1);
    await service.uninstallMcpBundle({ bundleId: "orvlet-fixture-word-stats" });
    assert.equal(fakes.servers.size, 0);
    assert.equal(fakes.credentials.size, 0);
    assert.ok(!existsSync(join(root, "mcp-bundles", "orvlet-fixture-word-stats")));
    assert.deepEqual((await service.listMcpBundles()).bundles, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an update from a different signer does not keep stored secrets", async () => {
  const self = { status: "self-signed", publisher: "P", fingerprintSha256: "a" } as const;
  assert.equal(hasMcpBundleSignerChanged(self, { ...self }), false);
  assert.equal(hasMcpBundleSignerChanged(self, { ...self, fingerprintSha256: "b" }), true, "same name, other certificate");
  assert.equal(hasMcpBundleSignerChanged(self, { status: "unsigned" }), true);
  assert.equal(hasMcpBundleSignerChanged({ status: "signed", publisher: "P", fingerprintSha256: "a" }, { status: "signed", publisher: "P", fingerprintSha256: "b" }), false, "a CA-signed renewal");
  assert.equal(hasMcpBundleSignerChanged({ status: "signed", publisher: "P" }, { status: "signed", publisher: "Q" }), true);

  const root = mkdtempSync(join(tmpdir(), "orvlet-mcpb-signer-"));
  const fakes = createFakes();
  const service = createMcpBundleService({
    credentials: fakes.credentialService,
    mcpSync: fakes.mcpSync,
    rootDir: join(root, "mcp-bundles"),
    pathVariables: variables,
    builtInNode: { command: process.execPath, version: process.versions.node, env: {} },
  });
  const key = "mcp-bundle:orvlet-fixture-word-stats:token";
  const pack = (version: string, signer: ReturnType<typeof createCertificate>) => {
    const path = join(root, `word-stats-${version}.mcpb`);
    writeFileSync(path, signBundle(packDirectory(fixtureDir, { "manifest.json": JSON.stringify({ ...fixtureManifest, version }) }), signer));
    return path;
  };
  try {
    const original = createCertificate({ commonName: "Fixture Publisher" });
    const first = await service.inspectMcpBundle({ filePath: pack("1.0.0", original) });
    assert.equal(first.signature.status, "self-signed");
    await service.installMcpBundle({ inspectionId: first.inspectionId, values: { greeting: "Hello" }, secrets: { token: "s3cret-token" } });
    assert.equal(fakes.credentials.get(key), "s3cret-token");

    // Same certificate: the stored secret is kept.
    const same = await service.inspectMcpBundle({ filePath: pack("1.0.1", original) });
    assert.equal(same.existing?.signerChanged, undefined);
    assert.deepEqual(same.existing?.secretKeys, ["token"]);
    await service.installMcpBundle({ inspectionId: same.inspectionId, values: { greeting: "Hello" }, secrets: {} });
    assert.equal(fakes.credentials.get(key), "s3cret-token");

    // Another certificate with the same publisher name: nothing stored is offered or kept.
    const impostor = createCertificate({ commonName: "Fixture Publisher" });
    const changed = await service.inspectMcpBundle({ filePath: pack("1.0.2", impostor) });
    assert.equal(changed.existing?.signerChanged?.previous.publisher, "Fixture Publisher");
    assert.deepEqual(changed.existing?.secretKeys, [], "stored secrets are not offered to a new signer");
    assert.match(describeMcpBundleSignerChange(changed) ?? "", /signed differently/u);
    assert.equal(describeMcpBundleSignerChange(same), null);
    await service.installMcpBundle({ inspectionId: changed.inspectionId, values: { greeting: "Hello" }, secrets: {} });
    assert.equal(fakes.credentials.get(key), undefined, "the old secret is removed");
    const config = fakes.servers.get("orvlet-fixture-word-stats");
    assert.equal(config?.env?.FIXTURE_TOKEN, undefined, "the new version gets no reference to the old secret");
    assert.deepEqual((await service.readRecords()).find((record) => record.bundleId === "orvlet-fixture-word-stats")?.secretKeys, []);

    // Unsigned after signed: re-entering the secret stores it again.
    const unsignedPath = join(root, "word-stats-1.0.3.mcpb");
    writeFileSync(unsignedPath, packDirectory(fixtureDir, { "manifest.json": JSON.stringify({ ...fixtureManifest, version: "1.0.3" }) }));
    const unsigned = await service.inspectMcpBundle({ filePath: unsignedPath });
    assert.equal(unsigned.existing?.signerChanged?.previous.status, "self-signed");
    await service.installMcpBundle({ inspectionId: unsigned.inspectionId, values: { greeting: "Hello" }, secrets: { token: "new-token" } });
    assert.equal(fakes.credentials.get(key), "new-token");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("blocked installs: invalid signature, name conflicts, reserved names, missing runtime", async () => {
  const root = mkdtempSync(join(tmpdir(), "orvlet-mcpb-blocked-"));
  const fakes = createFakes();
  const service = createMcpBundleService({
    credentials: fakes.credentialService,
    mcpSync: fakes.mcpSync,
    rootDir: join(root, "mcp-bundles"),
    pathVariables: variables,
    builtInNode: null,
    env: { PATH: "" },
  });
  try {
    const write = (name: string, bytes: Buffer) => {
      const path = join(root, name);
      writeFileSync(path, bytes);
      return path;
    };
    const noRuntime = await service.inspectMcpBundle({ filePath: write("a.mcpb", packDirectory(fixtureDir)) });
    assert.ok(!noRuntime.installable);
    assert.match(noRuntime.blockers.join(" "), /Node\.js >=18\.0\.0 was not found/u);
    await assert.rejects(service.installMcpBundle({ inspectionId: noRuntime.inspectionId, values: {}, secrets: {} }), /was not found/u);

    const unsignedZip = packDirectory(fixtureDir);
    const signed = signBundle(unsignedZip, createCertificate({ commonName: "X" }));
    // Change the last file's data (the manifest stays readable): the digest no longer matches.
    const centralDirectoryOffset = unsignedZip.readUInt32LE(unsignedZip.length - 22 + 16);
    signed[centralDirectoryOffset - 3] = (signed[centralDirectoryOffset - 3] ?? 0) ^ 0xff;
    const tampered = await service.inspectMcpBundle({ filePath: write("t.mcpb", signed) });
    assert.equal(tampered.signature.status, "invalid");
    assert.match(tampered.blockers.join(" "), /signature is invalid/u);

    fakes.servers.set("orvlet-fixture-word-stats", { command: "other" });
    const conflict = await service.inspectMcpBundle({ filePath: write("c.mcpb", packDirectory(fixtureDir)) });
    assert.match(conflict.blockers.join(" "), /already exists/u);

    const reserved = await service.inspectMcpBundle({
      filePath: write("r.mcpb", packDirectory(fixtureDir, { "manifest.json": JSON.stringify({ ...fixtureManifest, name: "apple_data" }) })),
    });
    assert.match(reserved.blockers.join(" "), /reserved for a built-in server/u);
    await assert.rejects(service.installMcpBundle({ inspectionId: "nope", values: {}, secrets: {} }), /review has expired/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failed secret write installs nothing", async () => {
  const root = mkdtempSync(join(tmpdir(), "orvlet-mcpb-nosecure-"));
  const fakes = createFakes();
  const service = createMcpBundleService({
    credentials: {
      ...fakes.credentialService,
      async save() {
        throw new Error("An OS-backed credential store is required.");
      },
    },
    mcpSync: fakes.mcpSync,
    rootDir: join(root, "mcp-bundles"),
    pathVariables: variables,
    builtInNode: { command: process.execPath, version: process.versions.node, env: {} },
  });
  try {
    const path = join(root, "a.mcpb");
    writeFileSync(path, packDirectory(fixtureDir));
    const inspection = await service.inspectMcpBundle({ filePath: path });
    await assert.rejects(
      service.installMcpBundle({ inspectionId: inspection.inspectionId, values: { greeting: "Hey" }, secrets: { token: "t" } }),
      /system credential store/u,
    );
    assert.equal(fakes.servers.size, 0);
    assert.ok(!existsSync(join(root, "mcp-bundles", "installed.json")));
    const bundleDir = join(root, "mcp-bundles", "orvlet-fixture-word-stats");
    assert.deepEqual(existsSync(bundleDir) ? readdirSync(bundleDir) : [], [], "the extracted files were removed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("renderer credential RPC cannot read MCP bundle secrets", async () => {
  const store = new Map<string, string>([["mcp-bundle:x:token", "secret"]]);
  const guarded = createRendererCredentialService({
    async load(key) {
      return store.get(key) ?? null;
    },
    async save(key, value) {
      store.set(key, value);
    },
    async delete(key) {
      store.delete(key);
    },
  });
  await assert.rejects(guarded.load("mcp-bundle:x:token"), /private to their server/u);
  await assert.rejects(guarded.save("mcp-bundle:x:token", "y"), /private to their server/u);
});
