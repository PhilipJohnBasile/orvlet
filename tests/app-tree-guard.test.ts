// Run with: pnpm exec tsx --test tests/app-tree-guard.test.ts
// The fixture process guard kills the whole process tree (child and grandchild) when the fixture gets a signal or exits.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

async function startTree(): Promise<{ fixture: ReturnType<typeof spawn>; grandchildPid: number }> {
  const dir = mkdtempSync(join(tmpdir(), "orvlet-guard-"));
  const script = join(dir, "fixture.mjs");
  const guard = new URL("./fixtures/app-tree-guard.mjs", import.meta.url).href;
  writeFileSync(script, `import ${JSON.stringify(guard)};\nimport { spawn } from "node:child_process";\nconst grandchild = spawn("sleep", ["300"], { stdio: "ignore" });\nconsole.log("GRANDCHILD " + grandchild.pid);\nsetInterval(() => {}, 1000);\n`);
  const fixture = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "inherit"] });
  const grandchildPid = await new Promise<number>((resolve, reject) => {
    fixture.stdout!.on("data", (chunk) => {
      const match = /GRANDCHILD (\d+)/u.exec(String(chunk));
      if (match) resolve(Number(match[1]));
    });
    fixture.on("error", reject);
  });
  return { fixture, grandchildPid };
}

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  test(`a fixture that gets ${signal} leaves no descendant behind`, async () => {
    const { fixture, grandchildPid } = await startTree();
    assert.equal(alive(grandchildPid), true);
    fixture.kill(signal);
    await new Promise((resolve) => fixture.on("close", resolve));
    await delay(200);
    assert.equal(alive(grandchildPid), false, "the grandchild was killed with the fixture");
  });
}
