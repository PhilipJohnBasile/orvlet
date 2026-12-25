// Reading a prompt or message from standard input (`orvlet exec -`, `orvlet -p -`, `orvlet send <id> -`;
// specs/headless-cli.md). Standard input is read only when the caller asked for it with `-`.

export const STDIN_PROMPT_MAX_BYTES = 1024 * 1024;

export class StdinTextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StdinTextError";
  }
}

/** Reads UTF-8 text until EOF; refuses more than `maxBytes`. */
export async function readStdinText(
  stdin: NodeJS.ReadableStream,
  maxBytes: number = STDIN_PROMPT_MAX_BYTES,
): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stdin) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk as Uint8Array);
    total += buffer.byteLength;
    if (total > maxBytes) {
      throw new StdinTextError(`Standard input is larger than ${Math.round(maxBytes / 1024)} KiB.`);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}
