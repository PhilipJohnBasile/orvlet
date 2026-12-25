// Orvlet's own type surface for the unsafe-pointer replacement
// (specs/release-provenance-sbom.md, "In-repo replacements").

/** Address of the first byte of a buffer or view, as a number. */
export function unsafePointerOf<T extends number>(buffer: ArrayBufferLike | ArrayBufferView<ArrayBufferLike>): T;

/** Address of the first byte of a buffer or view, as a bigint. */
export function unsafeBigIntPointerOf<T extends bigint>(buffer: ArrayBufferLike | ArrayBufferView<ArrayBufferLike>): T;

/** A zero-copy ArrayBuffer over the memory at `pointer + offset`, `byteLength` bytes long. */
export function unsafeArrayBufferAt<T extends number | bigint>(pointer: T, offset: number | undefined, byteLength: number): ArrayBuffer;

/** Bytes before the first null byte, or -1 for no match (including an empty window). A limit of -1 requires a null-terminated string. */
export function unsafeCountNonNullBytes<T extends number | bigint>(pointer: T, maxBytes: number): number;
