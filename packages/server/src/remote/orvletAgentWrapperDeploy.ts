import { writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IRemoteBackend } from "@orvlet/server/remote/backend.js";
import {
  buildRemoteExecutableReplaceCommand,
  waitForClose,
} from "@orvlet/server/remote/deployShared.js";
import { buildWriteLiteralFileCommand } from "@orvlet/server/remote/posixShell.js";

export function isWslBackend(backend: IRemoteBackend): boolean {
  return (backend as { kind?: string }).kind === "wsl";
}

export async function deployRemoteAgentWrapper(params: {
  backend: IRemoteBackend;
  content: string;
  remoteWrapperPath: string;
}): Promise<void> {
  const remoteWrapperTempPath = `${params.remoteWrapperPath}.new`;
  if (isWslBackend(params.backend)) {
    const localTempPath = join(tmpdir(), `orvlet-agent-wrapper-${process.pid}-${Date.now()}.sh`);
    try {
      // WSL of `wsl.exe -- bash -lc <command>` It will make more shell in the parameters
      // `$HOME`, `$runtime_root`, `$@` Start in advance and create `exec "/node" ...` The bad wrapper.
      // only WSL upload the temporary file as bytes, SSH Still going far shell Write the path.
      await writeFile(localTempPath, params.content, "utf8");
      await params.backend.upload(localTempPath, remoteWrapperTempPath);
      const replaceStream = await params.backend.exec(
        buildRemoteExecutableReplaceCommand(remoteWrapperTempPath, params.remoteWrapperPath),
      );
      await waitForClose(replaceStream);
    } finally {
      await rm(localTempPath, { force: true });
    }
    return;
  }

  const stream = await params.backend.exec(
    [
      buildWriteLiteralFileCommand(remoteWrapperTempPath, params.content),
      buildRemoteExecutableReplaceCommand(remoteWrapperTempPath, params.remoteWrapperPath),
    ].join(" && "),
  );
  await waitForClose(stream);
}
