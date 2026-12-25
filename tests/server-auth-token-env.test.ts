// Run with: pnpm exec tsx --test tests/server-auth-token-env.test.ts
// The self-hosted web server's access token never reaches a child process (specs/standalone-desktop.md):
// the server removes it from its own environment at startup, and every child environment Orvlet
// builds (agent, terminals, Bash and tools, MCP servers, hooks) drops it by name.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ORVLET_SERVER_AUTH_TOKEN_ENV_KEY,
  buildOrvletToolEnvPassthroughEnv,
  readOrvletToolEnvPassthroughEnv,
  sanitizeOrvletRuntimeEnv,
} from "../packages/shared/src/runtimeEnv.ts";
import { takeServerAuthToken } from "../packages/server/src/serverAuthToken.ts";
import { buildExecutionEnv } from "../apps/orvlet-cli/packages/adapters/src/exec/execution-command.ts";

const TOKEN = "web-token-0123456789";
const PRINT = ["-c", `printf '%s' "\${${ORVLET_SERVER_AUTH_TOKEN_ENV_KEY}-unset}"`];

test("the server takes the token and a shell it spawns afterwards does not see it", () => {
  const saved = process.env[ORVLET_SERVER_AUTH_TOKEN_ENV_KEY];
  process.env[ORVLET_SERVER_AUTH_TOKEN_ENV_KEY] = ` ${TOKEN} `;
  try {
    assert.equal(takeServerAuthToken(), TOKEN);
    assert.equal(process.env[ORVLET_SERVER_AUTH_TOKEN_ENV_KEY], undefined);
    const shell = spawnSync("/bin/sh", PRINT, { encoding: "utf8" });
    assert.equal(shell.stdout, "unset");
  } finally {
    if (saved === undefined) delete process.env[ORVLET_SERVER_AUTH_TOKEN_ENV_KEY];
    else process.env[ORVLET_SERVER_AUTH_TOKEN_ENV_KEY] = saved;
  }
});

test("child environments built from an environment that still holds the token drop it", () => {
  const source = { PATH: "/usr/bin:/bin", HOME: "/tmp", [ORVLET_SERVER_AUTH_TOKEN_ENV_KEY]: TOKEN };
  // Agent processes, terminals and MCP servers.
  assert.equal(sanitizeOrvletRuntimeEnv(source)[ORVLET_SERVER_AUTH_TOKEN_ENV_KEY], undefined);
  // Bash, tools and hooks: the environment the execution adapter builds, used by a real shell.
  const execEnv = buildExecutionEnv(undefined, { processEnv: source, platform: process.platform });
  assert.equal(execEnv[ORVLET_SERVER_AUTH_TOKEN_ENV_KEY], undefined);
  const shell = spawnSync("/bin/sh", PRINT, { encoding: "utf8", env: execEnv });
  assert.equal(shell.stdout, "unset");
  // The tool passthrough never carries it back.
  const passthrough = buildOrvletToolEnvPassthroughEnv(source);
  assert.equal(readOrvletToolEnvPassthroughEnv({ ...source, ...passthrough })[ORVLET_SERVER_AUTH_TOKEN_ENV_KEY], undefined);
  assert.ok(!JSON.stringify(passthrough).includes(TOKEN));
});

test("orvlet --web hands the token to the server on standard input: the server's environment has none", { skip: process.platform === "win32", timeout: 60_000 }, async () => {
  // The installed layout of scripts/build-orvlet.mjs: <root>/bin/orvlet.mjs with server/, agent/, web/.
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-web-token-")));
  try {
    await mkdir(join(root, "bin"));
    await mkdir(join(root, "server"));
    await mkdir(join(root, "agent"));
    await mkdir(join(root, "web"));
    await copyFile(join(process.cwd(), "scripts", "orvlet-distribution", "runner.mjs"), join(root, "bin", "orvlet.mjs"));
    await writeFile(join(root, "package.json"), JSON.stringify({ version: "0.0.0-test", type: "module" }));
    await writeFile(join(root, "agent", "orvlet.cjs"), "");
    const report = join(root, "report.json");
    // A stand-in server: reads the token the way entry-http does, then records what a same-user
    // process sees of its environment (`ps eww`, which reads KERN_PROCARGS2 on macOS).
    await writeFile(
      join(root, "server", "entry-http.js"),
      `import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
const flag = process.env.ORVLET_SERVER_AUTH_TOKEN_STDIN;
let buffer = "";
process.stdin.on("data", (chunk) => { buffer += chunk; });
process.stdin.on("end", () => {
  const ps = execFileSync("/bin/ps", ["eww", "-p", String(process.pid)], { encoding: "utf8" });
  writeFileSync(${JSON.stringify(report)}, JSON.stringify({ flag, token: buffer.trim().split(" ")[0], loginCode: buffer.trim().split(" ")[1] ?? null, envToken: process.env.ORVLET_SERVER_AUTH_TOKEN ?? null, ps }));
  process.exit(0);
});
`,
    );
    const runner = spawnSync(process.execPath, [join(root, "bin", "orvlet.mjs"), "--web", "--no-open", "--host", "127.0.0.1", "--workspace", root], {
      encoding: "utf8",
      timeout: 30_000,
      env: { PATH: process.env.PATH, HOME: root, ORVLET_SERVER_AUTH_TOKEN: "inherited-should-not-pass" },
    });
    const url = /token=([A-Za-z0-9_-]+)/u.exec(runner.stdout)?.[1];
    assert.ok(url, `the runner printed a URL with a token: ${runner.stdout}${runner.stderr}`);
    const seen = JSON.parse(await readFile(report, "utf8")) as { flag: string; token: string; loginCode: string | null; envToken: string | null; ps: string };
    assert.ok(seen.loginCode && seen.loginCode !== url, "a separate one-time login code arrives with the token");
    assert.equal(seen.flag, "1");
    assert.equal(seen.token, url, "the server received the token on standard input");
    assert.equal(seen.envToken, null, "no token in the server's environment");
    assert.ok(!seen.ps.includes(url), "ps eww does not show the token");
    assert.ok(!seen.ps.includes("inherited-should-not-pass"), "an inherited token is not passed on");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the server reads the first line of standard input as the token and refuses an empty one", async () => {
  const { Readable } = await import("node:stream");
  const { readServerAuthTokenLine, takeServerAuthTokenStdinFlag } = await import("../packages/server/src/serverAuthToken.ts");
  assert.equal(await readServerAuthTokenLine(Readable.from([" tok", "en-1 \nrest"])), "token-1");
  await assert.rejects(readServerAuthTokenLine(Readable.from(["\n"])), /empty/u);
  await assert.rejects(readServerAuthTokenLine(Readable.from([])), /did not arrive/u);
  const env: NodeJS.ProcessEnv = { ORVLET_SERVER_AUTH_TOKEN_STDIN: "1" };
  assert.equal(takeServerAuthTokenStdinFlag(env), true);
  assert.equal(env.ORVLET_SERVER_AUTH_TOKEN_STDIN, undefined);
});
