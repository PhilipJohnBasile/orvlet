// The complete output of one managed-engine install (specs/managed-engine-installs-row-1631.md,
// "Failure semantics"): every redacted line of every step, written to
// `<engine folder>/last-install.log` (mode 0600, replaced by the next install, at most 8 MiB) so a
// failure can be read in full with Show full log. Nothing leaves this Mac.
import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";

const LOG_MAX_BYTES = 8 * 1024 * 1024;

export interface OperationLog {
  write(line: string): void;
  close(): Promise<void>;
}

export function createOperationLog(path: string, title: string): OperationLog {
  let stream: ReturnType<typeof createWriteStream> | undefined;
  let pending: string[] | undefined = [];
  let written = 0;
  let truncated = false;
  const ready = mkdir(dirname(path), { recursive: true, mode: 0o700 })
    .then(() => {
      stream = createWriteStream(path, { flags: "w", mode: 0o600 });
      stream.on("error", () => undefined);
      for (const text of pending ?? []) stream.write(text);
    })
    .catch(() => undefined)
    .finally(() => {
      pending = undefined;
    });
  const emit = (text: string) => {
    if (pending) pending.push(text);
    else stream?.write(text);
  };
  const write = (line: string) => {
    if (written + line.length + 1 > LOG_MAX_BYTES) {
      if (!truncated) emit("== the rest of the output was not kept (8 MiB limit)\n");
      truncated = true;
      return;
    }
    written += line.length + 1;
    emit(`${line}\n`);
  };
  write(`== Orvlet managed engine install: ${title}, started ${new Date().toISOString()}`);
  return {
    write,
    close: async () => {
      await ready;
      const open = stream;
      if (!open) return;
      await new Promise<void>((resolve) => open.end(() => resolve()));
    },
  };
}
