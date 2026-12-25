import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const { DockerBackend } = await import("../packages/server/src/remote/docker-backend.ts");

test("Docker exec reports close only after its stdio has drained", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-docker-stdio-"));
  const bin = join(directory, "bin");
  const dockerPath = join(bin, "docker");
  const priorPath = process.env.PATH;
  let backend: InstanceType<typeof DockerBackend> | undefined;
  try {
    await mkdir(bin);
    await writeFile(
      dockerPath,
      [
        "#!/bin/sh",
        'if [ "$1" = "version" ]; then printf "28.0\\n"; exit 0; fi',
        'if [ "$1" = "ps" ]; then printf \'%s\\n\' \'{"ID":"row234id","Names":"row234","State":"running"}\'; exit 0; fi',
        'if [ "$1" = "exec" ] && [ "$6" = "printf %s ~" ]; then printf "/home/row234\\n"; exit 0; fi',
        'if [ "$1" = "exec" ] && [ "$6" = "wait-for-stdio-close" ]; then ( sleep 0.1; printf "terminal-output\\n"; printf "terminal-error\\n" >&2 ) & exit 0; fi',
        "exit 64",
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    await chmod(dockerPath, 0o700);
    process.env.PATH = `${bin}${priorPath ? `:${priorPath}` : ""}`;
    backend = new DockerBackend({ kind: "docker", container: "row234" });
    const stream = await backend.exec("wait-for-stdio-close");
    const outcome = await new Promise<{
      code: number;
      stdout: string;
      stderr: string;
      stdoutEndedAtClose: boolean;
      stderrEndedAtClose: boolean;
    }>((resolve) => {
      let stdout = "";
      let stderr = "";
      let stdoutEnded = false;
      let stderrEnded = false;
      stream.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      stream.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      stream.stdout.once("end", () => {
        stdoutEnded = true;
      });
      stream.stderr.once("end", () => {
        stderrEnded = true;
      });
      stream.onClose((code) => {
        resolve({
          code,
          stdout,
          stderr,
          stdoutEndedAtClose: stdoutEnded,
          stderrEndedAtClose: stderrEnded,
        });
      });
    });

    assert.equal(outcome.code, 0);
    assert.equal(outcome.stdout, "terminal-output\n");
    assert.equal(outcome.stderr, "terminal-error\n");
    assert.ok(outcome.stdoutEndedAtClose, "stdout must finish before the backend close event");
    assert.ok(outcome.stderrEndedAtClose, "stderr must finish before the backend close event");
  } finally {
    backend?.dispose();
    if (priorPath === undefined) delete process.env.PATH;
    else process.env.PATH = priorPath;
    await rm(directory, { recursive: true, force: true });
  }
});
