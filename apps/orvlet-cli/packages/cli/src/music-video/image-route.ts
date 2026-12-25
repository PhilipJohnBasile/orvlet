// Shot stills from a selected image route (specs/music-video-assembly.md "Selected routes").
// The route is any endpoint that implements `POST {base}/v1/images/generations` with
// `response_format: "b64_json"` (the Orvlet Engine's image route does, as do OpenAI-compatible
// servers). One request per image, no retry, no other route; the PNG is validated before use.
import { createHash } from "node:crypto";
import { type Route, RouteError, authHeaders, describeFailure } from "./routes.js";

export interface StillRequest {
  readonly prompt: string;
  readonly size: string;
  readonly seed: number;
  readonly model?: string;
  readonly steps?: number;
  /** A consented reference image (PNG) to start from; only a local route may receive it. */
  readonly reference?: { readonly png: Uint8Array; readonly strength: number };
}

export interface Still {
  readonly png: Buffer;
  readonly seed: number;
  readonly model: string;
  readonly size: string;
  readonly width: number;
  readonly height: number;
  readonly promptSha256: string;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TIMEOUT_MS = 20 * 60_000;

export function parseSize(size: string): { width: number; height: number } {
  const match = /^(\d{2,4})x(\d{2,4})$/u.exec(size);
  if (match === null) throw new RouteError(`--image-size must look like 512x512, got "${size}".`);
  return { width: Number(match[1]), height: Number(match[2]) };
}

export function pngDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE) || buffer.toString("latin1", 12, 16) !== "IHDR") return undefined;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

export async function generateStill(route: Route, request: StillRequest, fetchImpl: typeof fetch = fetch): Promise<Still> {
  if (request.reference !== undefined && route.kind !== "local") {
    throw new RouteError("A reference image never leaves this Mac: reference conditioning needs a local route.");
  }
  const prompt = request.prompt.trim();
  if (prompt === "" || prompt.length > 4000) throw new RouteError("A shot prompt must be 1 to 4000 characters.");
  const wanted = parseSize(request.size);
  const body = {
    ...(request.model === undefined ? {} : { model: request.model }),
    prompt,
    n: 1,
    size: request.size,
    seed: request.seed,
    ...(request.steps === undefined ? {} : { steps: request.steps }),
    response_format: "b64_json",
    ...(request.reference === undefined
      ? {}
      : { image: Buffer.from(request.reference.png).toString("base64"), strength: request.reference.strength }),
  };
  let response: Response;
  try {
    response = await fetchImpl(`${route.baseUrl}/v1/images/generations`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders(route) },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new RouteError(`The image route ${route.host} could not be reached: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) throw new RouteError(`The image route ${route.host} refused the request (${await describeFailure(response)}).`);
  const json = (await response.json().catch(() => undefined)) as
    | { model?: unknown; data?: { b64_json?: unknown; seed?: unknown }[] }
    | undefined;
  const first = json?.data?.[0];
  if (typeof first?.b64_json !== "string") throw new RouteError(`The image route ${route.host} answered without an inline image (b64_json).`);
  const png = Buffer.from(first.b64_json, "base64");
  const dimensions = pngDimensions(png);
  if (dimensions === undefined) throw new RouteError(`The image route ${route.host} did not return a PNG.`);
  if (dimensions.width !== wanted.width || dimensions.height !== wanted.height) {
    throw new RouteError(`The image route returned ${dimensions.width}x${dimensions.height}, not the requested ${request.size}.`);
  }
  return {
    png,
    seed: typeof first.seed === "number" ? first.seed : request.seed,
    model: typeof json?.model === "string" ? json.model : (request.model ?? "unreported"),
    size: request.size,
    width: dimensions.width,
    height: dimensions.height,
    promptSha256: createHash("sha256").update(prompt).digest("hex"),
  };
}

/** The prompt for a shot: its own prompt, else the style plus the lyric lines it carries. */
export function promptForShot(input: { prompt: string; style: string; lyricTexts: readonly string[] }): string {
  if (input.prompt.trim() !== "") return input.prompt.trim();
  const lyric = input.lyricTexts.join(" / ").trim();
  return [input.style.trim(), lyric === "" ? "" : `scene for the lyric: ${lyric}`].filter((part) => part !== "").join(", ");
}
