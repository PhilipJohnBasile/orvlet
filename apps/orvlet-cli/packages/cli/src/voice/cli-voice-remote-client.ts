// Remote side of dictation with a Mac's microphone (specs/cli-voice.md, "Remote dictation with this
// Mac's microphone"): reads `~/.orvlet/cli/remote-mic.json` and asks the Mac's server, reached over
// the user's own SSH tunnel on 127.0.0.1, for one dictation. Only text arrives here.
import { request as httpRequest } from "node:http";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { orvletCliDir } from "../serve/config-files.js";
import { writeJsonFileAtomic } from "../serve/file-io.js";
import { REMOTE_MIC_PATH, type RemoteMicLine } from "./cli-voice-remote-server.js";

export const REMOTE_MIC_UNREACHABLE =
  "This Mac's microphone is not reachable. Start `orvlet voice serve` on your Mac (with --ssh, or forward the port yourself).";
export const REMOTE_MIC_PERMISSION_NOTE =
  "Voice permissions are granted on your Mac: run /voice allow there. This host uses the Mac's microphone through `orvlet voice serve`.";

const connectionSchema = z
  .object({
    version: z.literal(1),
    port: z.number().int().min(1).max(65_535),
    token: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/u),
  })
  .strict();
export type RemoteMicConnection = z.infer<typeof connectionSchema>;

export function remoteMicConnectionPath(env: NodeJS.ProcessEnv): string {
  return join(orvletCliDir(env), "remote-mic.json");
}

/** The saved connection, or null when absent or invalid (an invalid file is never used). */
export async function readRemoteMicConnection(env: NodeJS.ProcessEnv): Promise<RemoteMicConnection | null> {
  let text: string;
  try {
    text = await readFile(remoteMicConnectionPath(env), "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = connectionSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function writeRemoteMicConnection(env: NodeJS.ProcessEnv, connection: RemoteMicConnection): Promise<void> {
  await writeJsonFileAtomic(remoteMicConnectionPath(env), connectionSchema.parse(connection));
}

export async function removeRemoteMicConnection(env: NodeJS.ProcessEnv): Promise<void> {
  await rm(remoteMicConnectionPath(env), { force: true });
}

const lineSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("partial"), text: z.string().max(20_000) }),
  z.object({ type: z.literal("final"), text: z.string().max(20_000) }),
  z.object({ type: z.literal("message"), message: z.string().max(2_000) }),
]);

/** One dictation through the Mac's server; aborting the signal closes the request (the Mac cancels). */
export function dictateThroughRemoteMic(
  connection: RemoteMicConnection,
  options: { signal: AbortSignal; onPartial(text: string): void },
): Promise<{ text: string } | { message: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: { text: string } | { message: string }) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    if (options.signal.aborted) return finish({ message: "Voice input was cancelled." });
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port: connection.port,
        path: REMOTE_MIC_PATH,
        method: "POST",
        headers: { authorization: `Bearer ${connection.token}`, "content-type": "application/json", "content-length": 2 },
        signal: options.signal,
      },
      (response) => {
        if (response.statusCode === 401) {
          response.resume();
          return finish({ message: "The Mac refused the remote dictation token. Start `orvlet voice serve --ssh` again." });
        }
        if (response.statusCode === 409) {
          response.resume();
          return finish({ message: "Another dictation is running on the Mac." });
        }
        if (response.statusCode !== 200) {
          response.resume();
          return finish({ message: `The Mac's dictation server answered ${response.statusCode ?? "nothing"}.` });
        }
        response.setEncoding("utf8");
        let buffer = "";
        response.on("data", (chunk: string) => {
          buffer += chunk;
          let newline = buffer.indexOf("\n");
          while (newline >= 0) {
            const raw = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            newline = buffer.indexOf("\n");
            let line: RemoteMicLine | undefined;
            try {
              const parsed = lineSchema.safeParse(JSON.parse(raw));
              line = parsed.success ? parsed.data : undefined;
            } catch {
              line = undefined;
            }
            if (!line) return finish({ message: "The Mac's dictation server answered in an unexpected way." });
            if (line.type === "partial") options.onPartial(line.text);
            else if (line.type === "final") finish(line.text.trim() ? { text: line.text.trim() } : { message: "Nothing was heard." });
            else finish({ message: line.message });
          }
        });
        response.on("end", () => finish({ message: "The Mac's dictation ended without a result." }));
        response.on("error", () => finish({ message: "The Mac's dictation was interrupted." }));
      },
    );
    request.on("error", (error: NodeJS.ErrnoException) => {
      if (options.signal.aborted || error.name === "AbortError") return finish({ message: "Voice input was cancelled." });
      finish({ message: error.code === "ECONNREFUSED" || error.code === "ECONNRESET" ? REMOTE_MIC_UNREACHABLE : `${REMOTE_MIC_UNREACHABLE} (${error.message})` });
    });
    request.end("{}");
  });
}
