// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// A runner stand-in for unit tests of runner media jobs (specs/media-tool-routes.md): an `ssh`
// program that drops the options and destination and runs the remote command with this machine's
// sh, a runner environment file in an isolated HOME, and a scripted media tool. The real SSH path is
// covered by tests/media-tool-routes-container.row1565.test.ts against a container with its own sshd.
import { chmod, mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface FakeRunner {
  root: string;
  home: string;
  runnerDir: string;
  sshProgram: string;
  env: NodeJS.ProcessEnv;
  tool: string[];
  identity: string;
  setEnvironment(host: string): Promise<void>;
}

/**
 * The scripted tool: writes outputs for the modality; prompt words steer it (FAIL exits 3, SLOW
 * sleeps for the `sleepMs` setting, BADNAME writes a .txt). It copies the first input next to the
 * output so a test can compare what arrived.
 */
const TOOL = `
import { readFileSync, writeFileSync, copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
const dir = process.argv.at(-1);
const request = JSON.parse(readFileSync(join(dir, "request.json"), "utf8"));
const out = join(dir, "out");
mkdirSync(out, { recursive: true });
if (request.prompt.includes("SLOW")) await new Promise((r) => setTimeout(r, Number(request.settings.sleepMs ?? 60000)));
if (request.prompt.includes("FAIL")) { process.stderr.write("the model ran out of memory\\n"); process.exit(3); }
if (request.prompt.includes("BADNAME")) { writeFileSync(join(out, "notes.txt"), "x"); process.exit(0); }
const ext = { image: "png", video: "mp4", audio: "wav", music: "wav" }[request.modality];
for (let i = 0; i < (request.count ?? 1); i += 1) writeFileSync(join(out, "result-" + (i + 1) + "." + ext), "made:" + request.modality + ":" + request.prompt + ":" + i);
for (const [index, input] of (request.inputs ?? []).entries()) copyFileSync(join(dir, input), join(dir, "received-" + index));
writeFileSync(join(dir, "report.json"), JSON.stringify({ contract: request.contract, ok: true, model: "scripted", seed: request.settings.seed ?? 0, generator: "scripted tool" }));
`;

export async function createFakeRunner(name = "media-box"): Promise<FakeRunner> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "fake-runner-")));
  const home = join(root, "home");
  const runnerDir = join(root, "runner");
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  await mkdir(runnerDir, { recursive: true });
  const sshProgram = join(root, "fake-ssh");
  await writeFile(
    sshProgram,
    '#!/bin/sh\nwhile [ $# -gt 0 ]; do if [ "$1" = "--" ]; then shift; shift; break; fi; shift; done\nexec sh -c "$1"\n',
  );
  await chmod(sshProgram, 0o755);
  const toolFile = join(root, "tool.mjs");
  await writeFile(toolFile, TOOL);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
  const runner: FakeRunner = {
    root,
    home,
    runnerDir,
    sshProgram,
    env,
    tool: [process.execPath, toolFile],
    identity: `ssh://runner@media.example:2222${runnerDir}`,
    async setEnvironment(host: string) {
      await writeFile(
        join(home, ".orvlet", "cli", "runner-environments.json"),
        JSON.stringify({ version: 1, environments: [{ name, host, port: 2222, directory: runnerDir }] }),
      );
      runner.identity = `ssh://${host}:2222${runnerDir}`;
    },
  };
  await runner.setEnvironment("runner@media.example");
  return runner;
}
