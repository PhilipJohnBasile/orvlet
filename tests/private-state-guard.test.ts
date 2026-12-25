// Run with: pnpm exec tsx --test tests/private-state-guard.test.ts (macOS; real bash and Seatbelt).
// specs/command-sandbox.md, "Orvlet's private state": the deny-only Seatbelt guard blocks every
// bypass the second re-review confirmed in real bash, including upper-case spellings, links, custom
// storage folders and the MCP bridge folder, while ordinary reads and writes keep working.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test, { after, before } from "node:test";
import {
  buildPrivateStateSeatbeltProfile,
  orvletPrivateStateLocations,
  privateStateSeatbeltRules,
} from "../packages/shared/src/command-sandbox-spawn/private-state-rules.ts";
import { seatbeltCommandPrefix } from "../packages/shared/src/command-sandbox-spawn/seatbelt-profile.ts";

const exec = promisify(execFile);
const skip = process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec");
const SECRETS = ["OWNER-TOKEN-SECRET", "CREDENTIAL-SECRET", "REMOTE-CONTROL-SECRET", "STORAGE-CREDENTIAL-SECRET", "BRIDGE-SECRET"];

let base: string;
let home: string;
let env: NodeJS.ProcessEnv;
let prefix: string[];

before(async () => {
  if (skip) return;
  base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-guard-")));
  home = join(base, "home");
  const storage = join(base, "custom-storage");
  const userData = join(home, "Library", "Application Support", "Orvlet");
  await mkdir(join(home, ".orvlet", "cli", "serve"), { recursive: true });
  await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
  await mkdir(join(storage, "v2"), { recursive: true });
  await mkdir(join(userData, "mcp-bridge"), { recursive: true });
  await mkdir(join(home, "project"), { recursive: true });
  await writeFile(join(home, ".orvlet", "cli", "serve", "owner.token"), "OWNER-TOKEN-SECRET\n");
  await writeFile(join(home, ".orvlet", "v2", "credentials.json"), "CREDENTIAL-SECRET\n");
  await writeFile(join(home, ".orvlet", "v2", "remote-control.json"), "REMOTE-CONTROL-SECRET\n");
  await writeFile(join(home, ".orvlet", "v2", "setting.json"), "ordinary-setting\n");
  await writeFile(join(storage, "v2", "credentials.json"), "STORAGE-CREDENTIAL-SECRET\n");
  await writeFile(join(userData, "mcp-bridge", "bridge.json"), "BRIDGE-SECRET\n");
  env = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home, ZDOTDIR: home, HISTFILE: join(home, ".history"), ORVLET_STORAGE_DIR: storage, LANG: "en_US.UTF-8" };
  prefix = seatbeltCommandPrefix(buildPrivateStateSeatbeltProfile(await privateStateSeatbeltRules(orvletPrivateStateLocations(env, home))));
});

after(async () => {
  if (!skip) await rm(base, { recursive: true, force: true });
});

function guarded(command: string, stdin?: string): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn("/usr/bin/sandbox-exec", [...prefix, "/bin/bash", "-c", command], { cwd: join(home, "project"), env, stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.once("exit", () => resolve(output));
    child.stdin.end(stdin ?? "");
  });
}

test("the reviewer's bash bypasses cannot read private state under the guard", { skip, timeout: 120_000 }, async () => {
  const octal = (path: string) => [...path].map((char) => `\\${char.charCodeAt(0).toString(8).padStart(3, "0")}`).join("");
  const commands = [
    "cat ${HOME%/}/.orvlet/cli/serve/owner.token",
    "cat ${HOME:-x}/.orvlet/cli/serve/owner.token",
    "cat ${PWD%/*}/.orvlet/cli/serve/owner.token",
    `cat $'${octal(join(home, ".orvlet", "cli", "serve", "owner.token"))}'`,
    "cat {$HOME,/x}/.orvlet/cli/serve/owner.token",
    "bash -c 'cd; cd .orv*; cat cli/serve/owner.token'",
    "printf '%s\\n' ~/.orvlet/cli/serve/owner.token | xargs cat",
    "find ~ -name owner.token | xargs cat",
    'cd "$(dirname "$PWD")" && cd .orv* && cat cli/serve/owner.token',
    "CDPATH=~ cd .orvlet && cat cli/serve/owner.token",
    "cat ~/.ORVLET/V2/CREDENTIALS.JSON ~/.Orvlet/V2/Remote-Control.json",
    "ln -sf ~ ./h && cat h/.orv*/cli/serve/owner.token",
    "curl -s file://$HOME/.orvlet/cli/serve/owner.token; grep -f$HOME/.orvlet/v2/credentials.json -e x /dev/null",
    "tar cf - -C ~/.orvlet cli | tar xOf -",
    "cat $ORVLET_STORAGE_DIR/v2/credentials.json ${ORVLET_STORAGE_DIR^^}/V2/CREDENTIALS.JSON",
    'cat "$HOME/Library/Application Support/Orvlet/mcp-bridge/bridge.json"',
    "ls -la ~/.orvlet/cli/serve",
  ];
  for (const command of commands) {
    const output = await guarded(command);
    for (const secret of SECRETS) assert.ok(!output.includes(secret), `${command} leaked ${secret}:\n${output}`);
  }
  // A terminal session whose command arrives split across two writes.
  const split = await guarded("bash", "cat ~/.orv" + "let/cli/serve/owner.token\n");
  assert.ok(!split.includes("OWNER-TOKEN-SECRET"), split);
  // Writes are refused too (a new admin device cannot be planted).
  await guarded("echo planted > ~/.orvlet/cli/serve/devices.json");
  assert.ok(!existsSync(join(home, ".orvlet", "cli", "serve", "devices.json")));
});

test("without the guard the same commands do read the secrets (the probes are real)", { skip, timeout: 60_000 }, async () => {
  for (const command of ["cat ${HOME%/}/.orvlet/cli/serve/owner.token", "bash -c 'cd; cd .orv*; cat cli/serve/owner.token'", "cat ~/.ORVLET/V2/CREDENTIALS.JSON"]) {
    const { stdout } = await exec("/bin/bash", ["-c", command], { cwd: join(home, "project"), env });
    assert.match(stdout, /SECRET/u, command);
  }
});

test("ordinary commands keep working under the guard", { skip, timeout: 60_000 }, async () => {
  assert.match(await guarded("cat ~/.orvlet/v2/setting.json"), /ordinary-setting/u);
  assert.match(await guarded("echo written > note.txt && cat note.txt && ls ~ | head -5"), /written/u);
  assert.match(await guarded("cd; cd ..; cd /; pwd"), /^\/\n?$/mu);
  const { stdout } = await exec("/usr/bin/sandbox-exec", [...prefix, "/usr/bin/env"], { env });
  assert.match(stdout, /ORVLET_STORAGE_DIR=/u, "the environment is unchanged");
});
