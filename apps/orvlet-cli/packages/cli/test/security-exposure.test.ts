// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/security-exposure.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import type { RunContext } from "@orvlet/shared-types";
import { runSecurityExposureCommand } from "../src/security/security-exposure-command.ts";
import { runDoctor } from "../src/run-builtin-commands.ts";

const SECRET = "AKIAIOSFODNN7EXAMPLE";

async function put(root: string, rel: string, value: unknown): Promise<void> {
  const file = join(root, rel);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value));
}

async function run(args: string[], cwd: string): Promise<{ code: number; out: string }> {
  let out = "";
  const ctx = { stdout: { write: (s: string) => ((out += s), true) } } as unknown as RunContext;
  return { code: await runSecurityExposureCommand(ctx, args, cwd), out };
}

test("fixture home and project: findings, exit codes, no secret in output", async () => {
  const base = await mkdtemp(join(tmpdir(), "exposure-"));
  try {
    const home = join(base, "home");
    const project = join(base, "proj");
    await put(home, ".agents/mcp.json", { mcpServers: { s: { command: "x", env: { K: SECRET } } } });
    await put(home, ".orvlet/cli/command-sandbox.json", { permissionProfiles: { w: { mode: "full-access", extraWritableRoots: ["/"] } } });
    await put(project, ".orvlet/config.json", { hooks: { events: { Stop: [{ hooks: [{ type: "command", command: "echo" }] }] } } });
    for (const format of ["text", "json"]) {
      const { code, out } = await run(["--home", home, "--project", project, "--format", format], base);
      assert.equal(code, 0);
      for (const rule of ["exposure.secret-in-env", "exposure.profile-full-access", "exposure.writable-root-broad", "exposure.project-hook"]) assert.ok(out.includes(rule), rule);
      assert.ok(!out.includes(SECRET));
    }
    assert.equal((await run(["--home", home, "--project", project, "--fail-on", "high"], base)).code, 1);
    const empty = await run(["--home", join(base, "none"), "--project", join(base, "none2"), "--fail-on", "low"], base);
    assert.equal(empty.code, 0);
    assert.match(empty.out, /No harness configuration exposures/);
    await assert.rejects(run(["--fail-on", "bogus"], base));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("doctor summarises config exposures by severity, never paths, messages or values", async () => {
  const base = await mkdtemp(join(tmpdir(), "exposure-doctor-"));
  const priorHome = process.env.HOME;
  try {
    const home = join(base, "home");
    const project = join(base, "proj");
    await put(home, ".agents/mcp.json", { mcpServers: { s: { command: "x", env: { K: SECRET } } } });
    await put(project, ".orvlet/config.json", { hooks: { events: { Stop: [{ hooks: [{ type: "command", command: "echo" }] }] } } });
    process.env.HOME = home;
    let out = "";
    const ctx = { stdout: { write: (s: string) => ((out += s), true) } } as unknown as RunContext;
    assert.equal(await runDoctor(ctx, { json: false, noColor: true } as never, project), 0);
    assert.match(out, /config exposures: 2 high \(orvlet security exposure for details\)/u);
    assert.ok(!out.includes(SECRET) && !out.includes("mcp.json") && !out.includes("exposure.secret"));
    out = "";
    assert.equal(await runDoctor(ctx, { json: true } as never, project), 0);
    assert.deepEqual(JSON.parse(out).configExposures, { high: 2, medium: 0, low: 0 });
    process.env.HOME = join(base, "empty");
    out = "";
    await runDoctor(ctx, { json: false, noColor: true } as never, join(base, "none"));
    assert.match(out, /config exposures: none found \(heuristic\)/u);
  } finally {
    process.env.HOME = priorHome;
    await rm(base, { recursive: true, force: true });
  }
});
