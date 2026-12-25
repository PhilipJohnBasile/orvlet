import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

// Import owners only after selecting this process's disposable profile.
const root = await mkdtemp(join(tmpdir(), "orvlet-skill-dependencies-"));
const originalHome = process.env.HOME;
process.env.HOME = join(root, "home");
await mkdir(process.env.HOME, { recursive: true });
after(async () => {
  process.env.HOME = originalHome;
  await rm(root, { recursive: true, force: true });
});
const { createSkillsService } = await import("../src/skills/skillsService.js");
const { createMcpSyncService } = await import("../src/mcp-sync/mcpSyncService.js");
const { createSkillMcpDependencyInstaller } =
  await import("../src/mcp-sync/skillMcpDependencyInstall.js");
const { skillMcpDependencyInstallRequestSchema } = await import("@orvlet/shared");
let next = 0;
const stdio = (name = "fixture") => ({
  type: "mcp",
  value: name,
  description: "Local fixture",
  transport: "stdio",
  command: process.execPath,
  args: ["/a path/server.js", "literal argument", "$(never execute)", ""],
  env: { FIXTURE: "value with spaces" },
});
const document = (tools: unknown[]) => JSON.stringify({ dependencies: { tools } });
async function fixture(content = document([stdio()]), format = "orvlet") {
  const workspacePath = join(root, `workspace-${++next}`);
  const directory = join(workspacePath, ".agents", "skills", "fixture");
  await mkdir(join(directory, "agents"), { recursive: true });
  await writeFile(
    join(directory, "SKILL.md"),
    "---\nname: fixture\ndescription: Dependency fixture\n---\nUse the declared fixture.\n",
  );
  const source = join(directory, "agents", `${format}.yaml`);
  await writeFile(source, content);
  const skills = createSkillsService({ isDesktopRuntime: false });
  const list = await skills.list({ workspacePath });
  const skill = list.skills.find((entry) => entry.name === "fixture");
  assert.ok(skill, "real workspace inventory must discover fixture");
  const request = { workspacePath, workspaceIdentity: "remote:fixture:one", skillId: skill.id };
  const snapshot = await skills.getMcpDependencies(request);
  const service = createMcpSyncService({
    readSkillMcpDependencies: (input) => skills.getMcpDependencies(input),
  });
  const install = {
    ...request,
    fingerprint: snapshot.fingerprint,
    dependencyId: "mcp-0",
    scope: "workspace" as const,
    confirmed: true as const,
  };
  const configPath = join(workspacePath, ".orvlet", "config.json");
  return {
    workspacePath,
    directory,
    source,
    skills,
    request,
    snapshot,
    service,
    install,
    configPath,
  };
}
const json = async (path: string) => JSON.parse(await readFile(path, "utf8"));

test("real inventory reads compatible HTTP and native exact argv; inspection creates no config", async () => {
  const local = await fixture();
  assert.deepEqual(local.snapshot.dependencies[0]?.config, {
    type: "stdio",
    command: process.execPath,
    args: stdio().args,
    env: stdio().env,
  });
  await assert.rejects(readFile(local.configPath), { code: "ENOENT" });
  const compatible = await fixture(
    document([
      {
        type: "mcp",
        value: "docs",
        transport: "streamable_http",
        url: "https://example.invalid/mcp",
      },
    ]),
    "openai",
  );
  assert.deepEqual(compatible.snapshot.dependencies[0]?.config, {
    type: "http",
    url: "https://example.invalid/mcp",
  });
  assert.equal(compatible.snapshot.sourceFormat, "openai");
});

test("native invalid and dangling sources never fall back; symlink escape and invalid UTF-8 refuse", async () => {
  const env = await fixture("dependencies: [invalid");
  await writeFile(
    join(env.directory, "agents/openai.yaml"),
    document([
      {
        type: "mcp",
        value: "docs",
        transport: "streamable_http",
        url: "https://example.invalid/mcp",
      },
    ]),
  );
  assert.ok((await env.skills.getMcpDependencies(env.request)).error);
  await rm(env.source);
  await symlink(join(root, "missing"), env.source);
  assert.equal((await env.skills.getMcpDependencies(env.request)).sourceFormat, "orvlet");
  assert.ok((await env.skills.getMcpDependencies(env.request)).error);
  const outside = join(root, "outside.yaml");
  await writeFile(outside, document([stdio()]));
  await rm(env.source);
  await symlink(outside, env.source);
  assert.match((await env.skills.getMcpDependencies(env.request)).error!, /leaves/);
  await rm(env.source);
  await writeFile(env.source, Buffer.from([0xff, 0xfe]));
  assert.ok((await env.skills.getMcpDependencies(env.request)).error);
});

test("bounds and unsupported declarations remain visible and cannot be installed", async () => {
  for (const content of [
    "x".repeat(65537),
    document(Array.from({ length: 33 }, (_, i) => stdio(`d${i}`))),
  ]) {
    const env = await fixture(content);
    assert.ok(env.snapshot.error);
    await assert.rejects(
      env.service.installSkillMcpDependency(env.install),
      /invalid or unsupported/,
    );
  }
  const env = await fixture(
    document([
      stdio("same"),
      stdio("SAME"),
      { ...stdio("bad"), autoInstall: true },
      { ...stdio("huge"), args: ["x".repeat(4097)] },
    ]),
  );
  assert.equal(env.snapshot.dependencies.length, 4);
  assert.ok(
    env.snapshot.dependencies.every((dependency) => dependency.error && !dependency.config),
  );
  const incompatible = await fixture(document([stdio()]), "openai");
  assert.ok(incompatible.snapshot.dependencies[0]?.error);
});

test("disabled creation preserves argv, unrelated settings and fallback inventory", async () => {
  const env = await fixture();
  await mkdir(dirname(env.configPath), { recursive: true });
  await writeFile(env.configPath, JSON.stringify({ theme: "dark", mcp: { timeout: 90 } }));
  const fallback = join(env.workspacePath, ".agents/mcp.json");
  await writeFile(
    fallback,
    JSON.stringify({
      mcpServers: { previous: { command: "unexecuted", args: ["keep"], enabled: false } },
    }),
  );
  const before = await readFile(fallback, "utf8");
  const result = await env.service.installSkillMcpDependency(env.install);
  assert.equal(result.enabled, false);
  assert.equal(result.configPath, env.configPath);
  const saved = await json(env.configPath);
  assert.equal(saved.theme, "dark");
  assert.equal(saved.mcp.timeout, 90);
  assert.deepEqual(saved.mcp.servers.fixture, {
    ...env.snapshot.dependencies[0]!.config,
    enabled: false,
  });
  assert.equal(saved.mcp.servers.previous.command, "unexecuted");
  assert.equal(await readFile(fallback, "utf8"), before);
  const loaded = await env.service.loadMcpFromUserDirectory({ workspacePath: env.workspacePath });
  assert.equal(loaded.servers.find((entry) => entry.name === "fixture")?.enabled, false);
});

test("two service owners serialize create-only installs and name collisions do not overwrite", async () => {
  const env = await fixture();
  const second = createMcpSyncService({
    readSkillMcpDependencies: (request) => env.skills.getMcpDependencies(request),
  });
  const results = await Promise.allSettled([
    env.service.installSkillMcpDependency(env.install),
    second.installSkillMcpDependency(env.install),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(results.filter((result) => result.status === "rejected").length, 1);
  const before = await readFile(env.configPath, "utf8");
  await assert.rejects(
    env.service.installSkillMcpDependency(env.install),
    /already (exists|configured)/,
  );
  assert.equal(await readFile(env.configPath, "utf8"), before);
});

test("changed or removed installed skill refuses stale review before persistence", async () => {
  const env = await fixture();
  await writeFile(env.source, document([stdio("changed")]));
  await assert.rejects(env.service.installSkillMcpDependency(env.install), /source changed/);
  await rm(join(env.directory, "SKILL.md"));
  await assert.rejects(env.service.installSkillMcpDependency(env.install), /no longer available/);
  await assert.rejects(readFile(env.configPath), { code: "ENOENT" });
});

test("source is checked again inside write admission and persistence errors propagate", async () => {
  const env = await fixture();
  let writes = 0;
  const installer = createSkillMcpDependencyInstaller({
    read: (request) => env.skills.getMcpDependencies(request),
    persist: async (_request, _name, _config, admit) => {
      await writeFile(env.source, document([stdio("changed")]));
      await admit();
      writes++;
      return env.configPath;
    },
  });
  await assert.rejects(installer(env.install), /source changed/);
  assert.equal(writes, 0);
  const denied = createSkillMcpDependencyInstaller({
    read: async () => env.snapshot,
    persist: async () => {
      throw new Error("Disk refused");
    },
  });
  await assert.rejects(denied(env.install), /Disk refused/);
  assert.equal(
    skillMcpDependencyInstallRequestSchema.safeParse({ ...env.install, confirmed: false }).success,
    false,
  );
  assert.equal(
    skillMcpDependencyInstallRequestSchema.safeParse({ ...env.install, config: stdio() }).success,
    false,
  );
});

test("allowlist denial, malformed config and unwritable destination leave no success", async () => {
  const env = await fixture();
  const allowlist = join(process.env.HOME!, ".orvlet/cli/extension-allowlist.json");
  await mkdir(dirname(allowlist), { recursive: true });
  await writeFile(allowlist, JSON.stringify({ version: 1, enabled: true, entries: [] }));
  try {
    await assert.rejects(env.service.installSkillMcpDependency(env.install), /allowlist/i);
  } finally {
    await rm(allowlist);
  }
  await mkdir(dirname(env.configPath), { recursive: true });
  for (const content of ["{bad", JSON.stringify({ mcp: { servers: [] } })]) {
    await writeFile(env.configPath, content);
    await assert.rejects(env.service.installSkillMcpDependency(env.install));
    assert.equal(await readFile(env.configPath, "utf8"), content);
  }
  await rm(dirname(env.configPath), { recursive: true });
  await writeFile(dirname(env.configPath), "not a directory");
  await assert.rejects(env.service.installSkillMcpDependency(env.install));
});

test("local user scope creates a disabled entry in the isolated Host profile", async () => {
  const env = await fixture(document([stdio("user-fixture")]));
  const result = await env.service.installSkillMcpDependency({ ...env.install, scope: "user" });
  assert.equal(result.configPath, join(process.env.HOME!, ".orvlet/cli/config.json"));
  assert.equal((await json(result.configPath)).mcp.servers["user-fixture"].enabled, false);
});

test(
  "a FIFO sidecar refuses promptly without waiting for a writer",
  { skip: process.platform === "win32", timeout: 2000 },
  async () => {
    const env = await fixture();
    await rm(env.source);
    await promisify(execFile)("mkfifo", [env.source], { timeout: 1000 });
    const result = await env.skills.getMcpDependencies(env.request);
    assert.match(result.error!, /regular file/);
  },
);
