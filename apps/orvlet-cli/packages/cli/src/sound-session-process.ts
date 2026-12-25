import { spawn } from "node:child_process";
import type { HelperEvent } from "./audio/routes.js";
import { SoundRefusal } from "./sound-refusal.js";

/** One pending protocol response, bounded output, and one owned process group. */
export function startSoundSessionProcess(python: string, args: string[], signal: AbortSignal) {
  const child = spawn(python, args, {
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      HF_HUB_OFFLINE: "1",
      TRANSFORMERS_OFFLINE: "1",
      PYTHONDONTWRITEBYTECODE: "1",
      PYTHONUNBUFFERED: "1",
    },
  });
  let buffer = "",
    diagnostics = "",
    failure: Error | undefined,
    closed = false;
  let pending:
    | { resolve: (event: HelperEvent) => void; reject: (error: Error) => void }
    | undefined;
  const kill = (sig: NodeJS.Signals) => {
    if (child.pid)
      try {
        process.kill(-child.pid, sig);
      } catch {
        /* exited */
      }
  };
  const fail = (error: Error) => {
    failure = error;
    pending?.reject(error);
    pending = undefined;
    kill("SIGTERM");
  };
  const onAbort = () => fail(new SoundRefusal("Sound session aborted."));
  const exited = new Promise<void>((resolve) =>
    child.once("close", () => {
      closed = true;
      fail(
        new SoundRefusal(
          `Sound helper closed.${diagnostics ? ` ${diagnostics.slice(-1000)}` : ""}`,
        ),
      );
      resolve();
    }),
  );
  child.once("error", (error) =>
    fail(new SoundRefusal(`Could not start sound helper: ${error.message}`)),
  );
  child.stdin.on("error", (error) =>
    fail(new SoundRefusal(`Sound helper input failed: ${error.message}`)),
  );
  child.stderr.on("data", (chunk: Buffer) => {
    diagnostics = (diagnostics + chunk.toString("utf8")).slice(-4000);
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    if (Buffer.byteLength(buffer) > 8192) {
      fail(new SoundRefusal("Sound helper response exceeded 8192 bytes."));
      return;
    }
    let end: number;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      try {
        const event = JSON.parse(line) as HelperEvent;
        if (!event || !pending || (event.event !== "ready" && event.event !== "done"))
          throw new Error("Unexpected event");
        const waiter = pending;
        pending = undefined;
        waiter.resolve(event);
      } catch {
        fail(new SoundRefusal("Invalid or unsolicited sound helper response."));
      }
    }
  });
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  function wait(): Promise<HelperEvent> {
    if (failure) return Promise.reject(failure);
    if (pending)
      return Promise.reject(new SoundRefusal("Concurrent sound helper request refused."));
    return new Promise((resolve, reject) => {
      pending = { resolve, reject };
    });
  }
  const ready = wait();
  return {
    ready,
    check() {
      if (failure) throw failure;
    },
    async generate(request: unknown): Promise<HelperEvent> {
      const result = wait();
      if (!failure) child.stdin.write(`${JSON.stringify(request)}\n`);
      const event = await result;
      if (failure) throw failure;
      if (
        event.event !== "done" ||
        typeof event.sample_rate !== "number" ||
        typeof event.samples !== "number" ||
        typeof event.seconds !== "number" ||
        !Number.isFinite(event.seconds)
      )
        throw new SoundRefusal("Invalid sound helper completion.");
      return event;
    },
    async close() {
      signal.removeEventListener("abort", onAbort);
      if (!closed) {
        child.stdin.end();
        kill("SIGTERM");
      }
      const force = setTimeout(() => kill("SIGKILL"), 3000);
      try {
        await exited;
      } finally {
        clearTimeout(force);
        kill("SIGKILL");
      }
    },
  };
}
