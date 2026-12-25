import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import {
  createTuiStatusScriptSession,
  sanitizeStatusScriptOutput,
  statusScriptEnvironment,
} from "../src/tui-status-script.ts";

const directories: string[] = [];
after(async () => {
  for (const dir of directories) await rm(dir, { recursive: true, force: true });
});
const metadata = {
  version: 1 as const,
  workspaceDirectory: "/work",
  model: "provider/model",
  effort: "medium",
  busy: false,
  approvalsWaiting: 0,
};
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function directory() {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-status-script-"));
  directories.push(dir);
  return dir;
}
async function waitFor<T>(read: () => Promise<T>, accept: (value: T) => boolean): Promise<T> {
  for (let attempt = 0; attempt < 150; attempt++) {
    const value = await read();
    if (accept(value)) return value;
    await delay(40);
  }
  throw new Error("Timed out waiting for owned process evidence");
}
async function readPid(path: string): Promise<number> {
  return waitFor(
    async () => Number(await readFile(path, "utf8").catch(() => "0")),
    (pid) => pid > 0,
  );
}
async function gone(pid: number) {
  await waitFor(async () => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  }, Boolean);
}
function session(cwd: string) {
  return createTuiStatusScriptSession({
    cwd,
    env: {
      ...process.env,
      ANTHROPIC_API_KEY: "must-not-cross",
      ORVLET_AUTH_TOKEN: "must-not-cross",
    },
  });
}

test("explicit argv, bounded metadata projection, cwd and credential-free environment cross the real child boundary", async () => {
  const dir = await directory();
  const script = join(dir, "status with spaces.mjs");
  await writeFile(
    script,
    `let input='';for await(const chunk of process.stdin)input+=chunk;console.log(JSON.stringify({argv:process.argv.slice(2),cwd:process.cwd(),input:JSON.parse(input),env:process.env}));`,
  );
  const owner = session(dir);
  try {
    const result = await owner.run(
      [process.execPath, script, "Mixed Case", "", "$(touch should-not-exist)"],
      { ...metadata, prompt: "private prompt", credentials: "private" } as typeof metadata,
      new AbortController().signal,
    );
    assert.equal(result.status, "ok");
    if (result.status !== "ok") return;
    const output = JSON.parse(result.text);
    assert.deepEqual(output.argv, ["Mixed Case", "", "$(touch should-not-exist)"]);
    assert.equal(output.cwd, await realpath(dir));
    assert.equal(output.input.prompt, undefined);
    assert.equal(output.input.credentials, undefined);
    assert.equal(output.input.version, 1);
    assert.equal(output.input.model, metadata.model);
    assert.equal(output.env.ANTHROPIC_API_KEY, undefined);
    assert.equal(output.env.ORVLET_AUTH_TOKEN, undefined);
    assert.deepEqual(statusScriptEnvironment({ PATH: "/bin", HOME: dir, SECRET: "hidden" }), {
      PATH: "/bin",
      HOME: dir,
    });
  } finally {
    await owner.dispose();
  }
});

test("terminal escapes, control characters and bidi controls cannot reach the displayed status", () => {
  assert.equal(
    sanitizeStatusScriptOutput("\x1b[31mRed\x1b[0m\x1b]0;title\x07\u202e\x00\t ok\nignored"),
    "Red ok",
  );
  assert.equal(sanitizeStatusScriptOutput("\nsecond line"), "");
  assert.equal(sanitizeStatusScriptOutput("one\u2028two\u2029three"), "onetwothree");
});

test("real hang, stdout flood, stderr flood and exit failure have bounded explicit results", async () => {
  const dir = await directory();
  const owner = session(dir);
  try {
    for (const [code, reason] of [
      ["setInterval(()=>{},1000)", "timed out"],
      ["process.stdout.write('a'.repeat(9000));setInterval(()=>{},1000)", "output limit exceeded"],
      [
        "process.stderr.write('private'.repeat(1000));setInterval(()=>{},1000)",
        "error output limit exceeded",
      ],
      ["process.stderr.write('private');process.exit(2)", "command failed"],
    ]) {
      const before = Date.now();
      assert.deepEqual(
        await owner.run([process.execPath, "-e", code!], metadata, new AbortController().signal),
        { status: "error", reason },
      );
      assert.ok(Date.now() - before < 2500);
    }
    assert.deepEqual(
      await owner.run(["/no/such/status-script"], metadata, new AbortController().signal),
      { status: "error", reason: "command failed" },
    );
  } finally {
    await owner.dispose();
  }
});

test("supersession, external abort and dispose reap the owned script and its descendant", async () => {
  const dir = await directory();
  const owner = session(dir);
  const launch = async (suffix: string) => {
    const childPath = join(dir, `child-${suffix}`);
    const grandchildPath = join(dir, `grandchild-${suffix}`);
    const code = `const fs=require('fs'),cp=require('child_process');fs.writeFileSync(${JSON.stringify(childPath)},String(process.pid));const c=cp.spawn(process.execPath,['-e','process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'],{stdio:'ignore'});fs.writeFileSync(${JSON.stringify(grandchildPath)},String(c.pid));process.on('SIGTERM',()=>{});setInterval(()=>{},1000);`;
    const controller = new AbortController();
    const result = owner.run([process.execPath, "-e", code], metadata, controller.signal);
    return {
      result,
      controller,
      pid: await readPid(childPath),
      descendant: await readPid(grandchildPath),
    };
  };
  try {
    const first = await launch("superseded");
    const next = owner.run(
      [process.execPath, "-e", "console.log('replacement')"],
      metadata,
      new AbortController().signal,
    );
    assert.deepEqual(await first.result, { status: "cancelled" });
    assert.deepEqual(await next, { status: "ok", text: "replacement" });
    await gone(first.pid);
    await gone(first.descendant);
    const second = await launch("abort");
    second.controller.abort();
    assert.deepEqual(await second.result, { status: "cancelled" });
    await gone(second.pid);
    await gone(second.descendant);
    const third = await launch("dispose");
    await owner.dispose();
    assert.deepEqual(await third.result, { status: "cancelled" });
    await gone(third.pid);
    await gone(third.descendant);
    assert.deepEqual(
      await owner.run(
        [process.execPath, "-e", "throw Error('must not execute')"],
        metadata,
        new AbortController().signal,
      ),
      { status: "cancelled" },
    );
  } finally {
    await owner.dispose();
  }
});

test("parent SIGKILL closes watchdog ownership and reaps a real descendant", async () => {
  const dir = await directory();
  const pidPath = join(dir, "script.pid");
  const descendantPath = join(dir, "descendant.pid");
  const childCode = `const fs=require('fs'),cp=require('child_process');fs.writeFileSync(${JSON.stringify(pidPath)},String(process.pid));const c=cp.spawn(process.execPath,['-e','process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'],{stdio:'ignore'});fs.writeFileSync(${JSON.stringify(descendantPath)},String(c.pid));setInterval(()=>{},1000);`;
  const module = pathToFileURL(
    new URL("../src/tui-status-script.ts", import.meta.url).pathname,
  ).href;
  const ownerCode = `import {createTuiStatusScriptSession} from ${JSON.stringify(module)};await createTuiStatusScriptSession({cwd:${JSON.stringify(dir)},env:process.env}).run(${JSON.stringify([process.execPath, "-e", childCode])},${JSON.stringify(metadata)},new AbortController().signal);`;
  const parent = spawn(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", ownerCode],
    { stdio: "ignore" },
  );
  const exited = new Promise((resolve) => parent.once("close", resolve));
  try {
    const pid = await readPid(pidPath);
    const descendant = await readPid(descendantPath);
    parent.kill("SIGKILL");
    await exited;
    await gone(pid);
    await gone(descendant);
  } finally {
    parent.kill("SIGKILL");
    await exited;
  }
});
