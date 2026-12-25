// The Host side of the Engine tensor ring (specs/orvlet-engine-tensor-ipc-row-1191.md): a private Unix
// socket carries control frames; embedding vectors are read from the Engine's shared, file-backed ring
// with one bounded copy into Host-owned memory, then the slot is handed back to the Engine.
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";

export const ORVLET_ENGINE_TENSOR_IPC_PROTOCOL_V153 = "orvlet.tensor-ipc.v1";
export const ORVLET_ENGINE_TENSOR_IPC_HEADER_BYTES_V153 = 4096;
export const ORVLET_ENGINE_TENSOR_IPC_SLOT_COUNT_V153 = 4;
export const ORVLET_ENGINE_TENSOR_IPC_MAX_ROWS_V153 = 64;
export const ORVLET_ENGINE_TENSOR_IPC_MAX_DIMENSIONS_V153 = 4096;
export const ORVLET_ENGINE_TENSOR_IPC_SLOT_BYTES_V153 =
  ORVLET_ENGINE_TENSOR_IPC_MAX_ROWS_V153 * ORVLET_ENGINE_TENSOR_IPC_MAX_DIMENSIONS_V153 * Float32Array.BYTES_PER_ELEMENT;
export const ORVLET_ENGINE_TENSOR_IPC_RING_BYTES_V153 =
  ORVLET_ENGINE_TENSOR_IPC_HEADER_BYTES_V153 + ORVLET_ENGINE_TENSOR_IPC_SLOT_COUNT_V153 * ORVLET_ENGINE_TENSOR_IPC_SLOT_BYTES_V153;

const ringMagic = Buffer.from([0x4f, 0x56, 0x54, 0x52, 0x4e, 0x47, 0x31, 0x00]);
const slotHeaderBytes = 64;
const slotHeaderBase = 64;
const slotReady = 2;
const maxFrameBytes = 512 * 1024;
const defaultTimeoutMs = 300_000;

export interface OrvletEngineTensorIPCEndpointV153 {
  readonly baseUrl: string;
  readonly token: string;
}

export interface OrvletEngineTensorIPCRingPathsV153 {
  readonly directoryPath: string;
  readonly socketPath: string;
  readonly ringPath: string;
  readonly generation: string;
}

/** Host-owned vectors copied out of the ring; they stay valid after the slot is reused. */
export interface OrvletEngineTensorEmbeddingsV153 {
  readonly model: string;
  readonly vectors: readonly Float32Array[];
  readonly dimensions: number;
  readonly promptTokens: number;
  readonly identity?: string;
}

export interface OrvletEngineTensorIPCOptionsV153 {
  readonly timeoutMs?: number;
  readonly uid?: number;
  /** The directory that holds ring directories; `/tmp` in production. */
  readonly root?: string;
}

export type OrvletEngineTensorIPCErrorCodeV153 =
  | "unavailable"
  | "authorization"
  | "invalid_input"
  | "busy"
  | "embedding_failed"
  | "cancelled"
  | "protocol";

export class OrvletEngineTensorIPCErrorV153 extends Error {
  constructor(
    message: string,
    readonly code: OrvletEngineTensorIPCErrorCodeV153 = "protocol",
  ) {
    super(message);
    this.name = "OrvletEngineTensorIPCErrorV153";
  }
}

export function orvletEngineTensorIPCRingPathsV153(
  endpoint: OrvletEngineTensorIPCEndpointV153,
  uid = process.getuid?.(),
  root = "/tmp",
): OrvletEngineTensorIPCRingPathsV153 {
  if (!Number.isSafeInteger(uid) || uid === undefined || uid < 0) {
    throw new OrvletEngineTensorIPCErrorV153("The local engine tensor transport is unavailable on this host.", "unavailable");
  }
  if (!/^[a-f0-9]{64}$/u.test(endpoint.token)) {
    throw new OrvletEngineTensorIPCErrorV153("The local engine endpoint could not be authenticated.", "authorization");
  }
  let url: URL;
  try {
    url = new URL(endpoint.baseUrl);
  } catch {
    throw new OrvletEngineTensorIPCErrorV153("The local engine endpoint is invalid.", "invalid_input");
  }
  if (url.protocol !== "http:" || url.username || url.password || !["127.0.0.1", "localhost", "[::1]", "::1"].includes(url.hostname) || !/^\d+$/u.test(url.port)) {
    throw new OrvletEngineTensorIPCErrorV153("The local engine endpoint is not a loopback address.", "authorization");
  }
  const port = Number(url.port);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new OrvletEngineTensorIPCErrorV153("The local engine endpoint has an invalid port.", "invalid_input");
  }
  const generation = createHash("sha256").update(endpoint.token, "utf8").digest("hex").slice(0, 32);
  const directoryPath = `${root}/ovt-${uid}-${port}-${generation}`;
  if (Buffer.byteLength(`${directoryPath}/tensor.sock`) >= 104) {
    throw new OrvletEngineTensorIPCErrorV153("The local engine tensor socket path is too long.", "unavailable");
  }
  return { directoryPath, socketPath: `${directoryPath}/tensor.sock`, ringPath: `${directoryPath}/tensor.ring`, generation };
}

/** Checks the ring's fixed header (its first 40 bytes at least) against the expected generation. */
export function validateOrvletEngineTensorIPCRingHeaderV153(header: Uint8Array, expectedGeneration: string): void {
  if (header.byteLength < 40 || !/^[a-f0-9]{32}$/u.test(expectedGeneration)) {
    throw new OrvletEngineTensorIPCErrorV153("The local engine tensor ring has an invalid size or generation.");
  }
  const bytes = Buffer.from(header.buffer, header.byteOffset, header.byteLength);
  if (!bytes.subarray(0, ringMagic.byteLength).equals(ringMagic) ||
    bytes.readUInt32LE(8) !== 1 ||
    bytes.readUInt32LE(12) !== ORVLET_ENGINE_TENSOR_IPC_SLOT_COUNT_V153 ||
    bytes.readUInt32LE(16) !== ORVLET_ENGINE_TENSOR_IPC_MAX_ROWS_V153 ||
    bytes.readUInt32LE(20) !== ORVLET_ENGINE_TENSOR_IPC_MAX_DIMENSIONS_V153 ||
    !bytes.subarray(24, 40).equals(Buffer.from(expectedGeneration, "hex"))) {
    throw new OrvletEngineTensorIPCErrorV153("The local engine tensor ring header is invalid.");
  }
}

/** Whether the current Engine's ring exists with the expected owner and modes (no connection made). */
export async function orvletEngineTensorIPCAvailableV153(
  endpoint: OrvletEngineTensorIPCEndpointV153,
  options: OrvletEngineTensorIPCOptionsV153 = {},
): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  try {
    const uid = options.uid ?? process.getuid?.();
    const paths = orvletEngineTensorIPCRingPathsV153(endpoint, uid, options.root);
    await validateRingFiles(paths, uid!);
    return true;
  } catch {
    return false;
  }
}

/**
 * Embeds `texts` with the Engine's encoder over the ring. The vectors are copied out of the slot and
 * the slot released before this resolves. Aborting `signal` closes the connection, which frees the
 * slot on the Engine side.
 */
export async function requestOrvletEngineEmbeddingTensorV153(
  endpoint: OrvletEngineTensorIPCEndpointV153,
  request: { readonly model: string; readonly texts: readonly string[]; readonly signal?: AbortSignal },
  options: OrvletEngineTensorIPCOptionsV153 = {},
): Promise<OrvletEngineTensorEmbeddingsV153> {
  validateEmbeddingRequest(request.model, request.texts);
  if (process.platform !== "darwin") {
    throw new OrvletEngineTensorIPCErrorV153("The local engine tensor transport is available only on this Mac.", "unavailable");
  }
  const uid = options.uid ?? process.getuid?.();
  const paths = orvletEngineTensorIPCRingPathsV153(endpoint, uid, options.root);
  const timeout = AbortSignal.timeout(options.timeoutMs ?? defaultTimeoutMs);
  const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
  await validateRingFiles(paths, uid!);
  let ring: FileHandle | undefined;
  let socket: Socket | undefined;
  try {
    ring = await openRing(paths, uid!);
    const header = await readExactly(ring, 0, 64);
    validateOrvletEngineTensorIPCRingHeaderV153(header, paths.generation);
    socket = await connect(paths.socketPath, signal);
    const readLine = createLineReader(socket);
    const requestId = randomUUID();
    await writeLine(socket, {
      protocol: ORVLET_ENGINE_TENSOR_IPC_PROTOCOL_V153,
      op: "embed",
      requestId,
      token: endpoint.token,
      model: request.model,
      texts: request.texts,
    });
    const response = parseFrame(await readLine(signal));
    if (response.op === "error") throw engineError(response, endpoint.token);
    const tensor = validateTensorFrame(response, requestId, request.model, request.texts.length);
    const vectors = await copySlot(ring, tensor, requestId);
    await writeLine(socket, {
      protocol: ORVLET_ENGINE_TENSOR_IPC_PROTOCOL_V153,
      op: "release",
      requestId,
      sequence: tensor.sequence,
      slot: tensor.slot,
    });
    const ack = parseFrame(await readLine(signal));
    if (ack.protocol !== ORVLET_ENGINE_TENSOR_IPC_PROTOCOL_V153 || ack.op !== "released" || ack.requestId !== requestId ||
      ack.sequence !== tensor.sequence || ack.slot !== tensor.slot) {
      throw new OrvletEngineTensorIPCErrorV153("The local engine did not release the tensor ring slot.");
    }
    return {
      model: request.model,
      vectors,
      dimensions: tensor.dimensions,
      promptTokens: tensor.promptTokens,
      ...(tensor.identity ? { identity: tensor.identity } : {}),
    };
  } catch (error) {
    if (signal.aborted) {
      throw new OrvletEngineTensorIPCErrorV153(
        request.signal?.aborted ? "The local engine tensor request was cancelled." : "The local engine tensor request timed out.",
        "cancelled",
      );
    }
    if (error instanceof OrvletEngineTensorIPCErrorV153) throw error;
    throw new OrvletEngineTensorIPCErrorV153("The local engine closed the tensor connection.", "protocol");
  } finally {
    socket?.destroy();
    await ring?.close().catch(() => undefined);
  }
}

function validateEmbeddingRequest(model: string, texts: readonly string[]): void {
  if (!model.trim() || Buffer.byteLength(model, "utf8") > 2048 || texts.length < 1 || texts.length > ORVLET_ENGINE_TENSOR_IPC_MAX_ROWS_V153 ||
    texts.some((text) => !text.trim()) || texts.reduce((bytes, text) => bytes + Buffer.byteLength(text, "utf8"), 0) > 65_536) {
    throw new OrvletEngineTensorIPCErrorV153("Send 1–64 nonempty texts totaling at most 64 KiB to the local engine.", "invalid_input");
  }
}

interface TensorFrame {
  readonly dimensions: number;
  readonly rows: number;
  readonly promptTokens: number;
  readonly identity?: string;
  readonly sequence: string;
  readonly slot: number;
}

function validateTensorFrame(value: Record<string, unknown>, requestId: string, model: string, rows: number): TensorFrame {
  const { slot, dimensions, sequence, promptTokens, embeddingIdentity } = value;
  if (value.protocol !== ORVLET_ENGINE_TENSOR_IPC_PROTOCOL_V153 || value.op !== "tensor" || value.requestId !== requestId ||
    value.model !== model || value.rows !== rows || typeof slot !== "number" || !Number.isInteger(slot) || slot < 0 ||
    slot >= ORVLET_ENGINE_TENSOR_IPC_SLOT_COUNT_V153 || typeof dimensions !== "number" || !Number.isInteger(dimensions) ||
    dimensions < 1 || dimensions > ORVLET_ENGINE_TENSOR_IPC_MAX_DIMENSIONS_V153 || typeof sequence !== "string" ||
    !/^[1-9]\d{0,19}$/u.test(sequence) || BigInt(sequence) > 18_446_744_073_709_551_615n ||
    typeof promptTokens !== "number" || !Number.isSafeInteger(promptTokens) || promptTokens < 0 ||
    (embeddingIdentity !== undefined && !isEmbeddingIdentity(embeddingIdentity))) {
    throw new OrvletEngineTensorIPCErrorV153("The local engine returned invalid tensor metadata.");
  }
  return { dimensions, rows, promptTokens, sequence, slot, ...(typeof embeddingIdentity === "string" ? { identity: embeddingIdentity } : {}) };
}

function isEmbeddingIdentity(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 2048 && !/\p{Cc}/u.test(value);
}

/** Checks the slot header against the frame, copies the rows, then checks the header again. */
async function copySlot(ring: FileHandle, tensor: TensorFrame, requestId: string): Promise<Float32Array[]> {
  const byteLength = tensor.rows * tensor.dimensions * Float32Array.BYTES_PER_ELEMENT;
  if (byteLength > ORVLET_ENGINE_TENSOR_IPC_SLOT_BYTES_V153) {
    throw new OrvletEngineTensorIPCErrorV153("The local engine tensor exceeded the ring slot capacity.");
  }
  const expectedId = Buffer.from(requestId.replaceAll("-", ""), "hex");
  const controlOffset = slotHeaderBase + tensor.slot * slotHeaderBytes;
  const checkControl = async (when: string): Promise<void> => {
    const control = Buffer.from(await readExactly(ring, controlOffset, slotHeaderBytes));
    if (control.readUInt32LE(0) !== slotReady || control.readUInt32LE(4) !== tensor.rows ||
      control.readUInt32LE(8) !== tensor.dimensions || control.readUInt32LE(12) !== byteLength ||
      control.readBigUInt64LE(16) !== BigInt(tensor.sequence) || !control.subarray(24, 40).equals(expectedId)) {
      throw new OrvletEngineTensorIPCErrorV153(`The local engine tensor slot does not match its response ${when}.`);
    }
  };
  await checkControl("before the copy");
  // The only Host-side copy: the slot's bytes into a buffer V8 owns.
  const data = await readExactly(ring, ORVLET_ENGINE_TENSOR_IPC_HEADER_BYTES_V153 + tensor.slot * ORVLET_ENGINE_TENSOR_IPC_SLOT_BYTES_V153, byteLength);
  await checkControl("after the copy");
  const values = new Float32Array(data.buffer, data.byteOffset, data.byteLength / Float32Array.BYTES_PER_ELEMENT);
  if (!values.every(Number.isFinite)) throw new OrvletEngineTensorIPCErrorV153("The local engine returned a non-finite tensor value.");
  return Array.from({ length: tensor.rows }, (_, row) => values.subarray(row * tensor.dimensions, (row + 1) * tensor.dimensions));
}

/** Reads exactly `length` bytes at `position` into a fresh, 4-byte-aligned buffer. */
async function readExactly(file: FileHandle, position: number, length: number): Promise<Uint8Array> {
  const target = new Uint8Array(new ArrayBuffer(length));
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await file.read(target, offset, length - offset, position + offset);
    if (bytesRead === 0) throw new OrvletEngineTensorIPCErrorV153("The local engine tensor ring is shorter than expected.");
    offset += bytesRead;
  }
  return target;
}

async function openRing(paths: OrvletEngineTensorIPCRingPathsV153, uid: number): Promise<FileHandle> {
  const before = await lstat(paths.ringPath);
  const file = await open(paths.ringPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const after = await file.stat();
    if (!after.isFile() || after.uid !== uid || after.size !== ORVLET_ENGINE_TENSOR_IPC_RING_BYTES_V153 ||
      after.ino !== before.ino || after.dev !== before.dev || (after.mode & 0o777) !== 0o600) {
      throw new OrvletEngineTensorIPCErrorV153("The local engine tensor ring changed while it was opened.", "authorization");
    }
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

async function validateRingFiles(paths: OrvletEngineTensorIPCRingPathsV153, uid: number): Promise<void> {
  const directory = await lstat(paths.directoryPath).catch(() => null);
  if (!directory) throw new OrvletEngineTensorIPCErrorV153("The local engine has no tensor ring.", "unavailable");
  const [socket, ring] = await Promise.all([lstat(paths.socketPath).catch(() => null), lstat(paths.ringPath).catch(() => null)]);
  if (!socket || !ring) throw new OrvletEngineTensorIPCErrorV153("The local engine has no tensor ring.", "unavailable");
  if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== uid || (directory.mode & 0o777) !== 0o700 ||
    !socket.isSocket() || socket.uid !== uid || (socket.mode & 0o777) !== 0o600 ||
    !ring.isFile() || ring.uid !== uid || (ring.mode & 0o777) !== 0o600 || ring.size !== ORVLET_ENGINE_TENSOR_IPC_RING_BYTES_V153) {
    throw new OrvletEngineTensorIPCErrorV153("The local engine tensor socket or ring failed its ownership or permission check.", "authorization");
  }
}

function engineError(frame: Record<string, unknown>, token: string): OrvletEngineTensorIPCErrorV153 {
  const message = typeof frame.message === "string"
    ? frame.message.replaceAll(token, "[redacted]").slice(0, 1024)
    : "The local engine refused the tensor request.";
  const code = frame.code === "busy" ? "busy"
    : frame.code === "unauthorized" ? "authorization"
      : frame.code === "invalid_request" ? "invalid_input"
        : frame.code === "embedding_failed" ? "embedding_failed"
          : "protocol";
  return new OrvletEngineTensorIPCErrorV153(message, code);
}

async function connect(path: string, signal: AbortSignal): Promise<Socket> {
  if (signal.aborted) throw signal.reason;
  const socket = createConnection({ path });
  await new Promise<void>((resolve, reject) => {
    const abort = () => {
      socket.destroy();
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    socket.once("connect", () => {
      signal.removeEventListener("abort", abort);
      resolve();
    });
    socket.once("error", (error) => {
      signal.removeEventListener("abort", abort);
      reject(error);
    });
  });
  return socket;
}

function createLineReader(socket: Socket): (signal: AbortSignal) => Promise<string> {
  let buffer = Buffer.alloc(0);
  let ended = false;
  let failure: Error | undefined;
  const waiters: Array<{ resolve(line: string): void; reject(error: Error): void; signal: AbortSignal; abort(): void }> = [];
  const drain = () => {
    while (waiters.length > 0) {
      const waiter = waiters[0]!;
      const settle = (action: () => void) => {
        waiters.shift();
        waiter.signal.removeEventListener("abort", waiter.abort);
        action();
      };
      const index = buffer.indexOf(0x0a);
      if (index >= 0) {
        const line = buffer.subarray(0, index);
        buffer = buffer.subarray(index + 1);
        settle(() => waiter.resolve(line.toString("utf8")));
        continue;
      }
      if (buffer.byteLength > maxFrameBytes) failure ??= new OrvletEngineTensorIPCErrorV153("The local engine sent an oversized tensor control frame.");
      if (failure) {
        const error = failure;
        settle(() => waiter.reject(error));
        continue;
      }
      if (ended) {
        settle(() => waiter.reject(new OrvletEngineTensorIPCErrorV153("The local engine closed the tensor connection.")));
        continue;
      }
      break;
    }
  };
  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    drain();
  });
  socket.on("error", (error) => {
    failure ??= error;
    drain();
  });
  socket.on("end", () => {
    ended = true;
    drain();
  });
  socket.on("close", () => {
    ended = true;
    drain();
  });
  return (signal) =>
    new Promise<string>((resolve, reject) => {
      const abort = () => {
        const index = waiters.findIndex((entry) => entry.abort === abort);
        if (index >= 0) waiters.splice(index, 1);
        socket.destroy();
        reject(signal.reason ?? new Error("request cancelled"));
      };
      if (signal.aborted) {
        abort();
        return;
      }
      waiters.push({ resolve, reject, signal, abort });
      signal.addEventListener("abort", abort, { once: true });
      drain();
    });
}

function parseFrame(line: string): Record<string, unknown> {
  if (!line || Buffer.byteLength(line, "utf8") > maxFrameBytes) throw new OrvletEngineTensorIPCErrorV153("The local engine sent an invalid tensor control frame.");
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new OrvletEngineTensorIPCErrorV153("The local engine sent an invalid tensor control frame.");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new OrvletEngineTensorIPCErrorV153("The local engine sent an invalid tensor control frame.");
  return value as Record<string, unknown>;
}

async function writeLine(socket: Socket, frame: Record<string, unknown>): Promise<void> {
  const encoded = Buffer.from(`${JSON.stringify(frame)}\n`, "utf8");
  if (encoded.byteLength > maxFrameBytes) throw new OrvletEngineTensorIPCErrorV153("The local engine tensor request exceeds its frame limit.", "invalid_input");
  await new Promise<void>((resolve, reject) => {
    socket.write(encoded, (error) => (error ? reject(error) : resolve()));
  });
}
