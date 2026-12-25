// Row #3365 (specs/council-r3-predmg-opera-bus-and-launch.md): the runnable Council Seatbelt profile
// against the REAL macOS kernel via sandbox-exec. Skipped off macOS.
// Run: pnpm exec tsx --test packages/shared/test/council-seatbelt-runnable.row3365.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildSeatbeltCouncilProfile } from "../src/wave-a3/opera-verifier-and-sandbox-council.js";

const available = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");

function sandboxed(profileFile: string, argv: string[], cwd: string) {
  return spawnSync("/usr/bin/sandbox-exec", ["-f", profileFile, ...argv], { cwd, encoding: "utf8", timeout: 20_000 });
}

test("row #3365: default profile is unchanged and cannot exec; runnable profile adds only exec/read rules", () => {
  const base = { seatId: "seat-a", homeDir: "/Users/someone", workspaceRoot: "/work/ws" };
  const plain = buildSeatbeltCouncilProfile(base);
  const runnable = buildSeatbeltCouncilProfile({ ...base, runnable: true });
  assert.ok(!plain.includes("process-exec"));
  assert.ok(runnable.includes("(allow process-exec*)"));
  assert.ok(runnable.includes("(deny network*)"));
  assert.ok(!/allow file-write\* \(subpath/u.test(runnable), "read-only mode never grants subpath writes");
  assert.ok(runnable.indexOf("(allow process-exec*)") < runnable.indexOf("(deny file-read* file-write* (subpath"), "secret denials come last so they win");
});

test("row #3365: real sandbox-exec enforces read-only workspace, EPERM writes, secret and network denial", { skip: !available }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orvlet-row3365-")));
  const home = join(root, "home");
  const ws = join(root, "ws");
  const outside = join(root, "outside");
  for (const d of [join(home, ".ssh"), ws, outside]) mkdirSync(d, { recursive: true });
  writeFileSync(join(home, ".ssh", "id_rsa"), "PRIVATE");
  writeFileSync(join(ws, "a.txt"), "workspace file");
  writeFileSync(join(ws, ".env"), "TOKEN=1");
  writeFileSync(join(outside, "s.txt"), "outside");
  const profileFile = join(root, "seat.sb");
  writeFileSync(profileFile, buildSeatbeltCouncilProfile({ seatId: "seat-a", homeDir: home, workspaceRoot: ws, runnable: true, readAllowPaths: [home] }));
  const server = createServer((socket) => socket.end("hello"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const read = sandboxed(profileFile, ["/bin/cat", join(ws, "a.txt")], ws);
    assert.equal(read.status, 0, read.stderr);
    assert.equal(read.stdout, "workspace file");

    const writeInside = sandboxed(profileFile, ["/bin/sh", "-c", `echo x > ${join(ws, "new.txt")}`], ws);
    assert.notEqual(writeInside.status, 0);
    assert.match(writeInside.stderr, /Operation not permitted/u);
    assert.equal(existsSync(join(ws, "new.txt")), false);

    const writeOutside = sandboxed(profileFile, ["/bin/sh", "-c", `echo x > ${join(outside, "new.txt")}`], ws);
    assert.match(writeOutside.stderr, /Operation not permitted/u);
    assert.equal(existsSync(join(outside, "new.txt")), false);

    const rm = sandboxed(profileFile, ["/bin/rm", join(ws, "a.txt")], ws);
    assert.notEqual(rm.status, 0);
    assert.equal(readFileSync(join(ws, "a.txt"), "utf8"), "workspace file");

    const readOutside = sandboxed(profileFile, ["/bin/cat", join(outside, "s.txt")], ws);
    assert.notEqual(readOutside.status, 0);
    assert.match(readOutside.stderr, /Operation not permitted/u);

    const ssh = sandboxed(profileFile, ["/bin/cat", join(home, ".ssh", "id_rsa")], ws);
    assert.notEqual(ssh.status, 0);
    assert.ok(!ssh.stdout.includes("PRIVATE"));

    const dotenv = sandboxed(profileFile, ["/bin/cat", join(ws, ".env")], ws);
    assert.notEqual(dotenv.status, 0);
    assert.ok(!dotenv.stdout.includes("TOKEN"));

    const net = sandboxed(profileFile, ["/usr/bin/curl", "-sS", "--max-time", "5", `http://127.0.0.1:${port}/`], ws);
    assert.notEqual(net.status, 0);
    assert.ok(!net.stdout.includes("hello"));
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
