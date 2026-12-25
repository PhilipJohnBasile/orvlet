import { Buffer } from "node:buffer";

/**
 * cold replay high-frequency measurement is temporary delta; TextEncoder allocates a Uint8Array for each measurement.
 * The CLI runtime is fixed on Node; here we precisely compute the UTF-8 byte count for the same JSON text rather than approximating.
 */
export function coldHydrationJsonByteLength(value: unknown): number {
  const json = JSON.stringify(value);
  return json === undefined ? 0 : Buffer.byteLength(json, "utf8");
}

// The work must be done TurnError/TurnComplete of bounded terminal patch leave space; otherwise the original
// It is full 16MiB Then stop turn The terminal itself cannot be transmitted snapshot.
export const PROJECTION_TERMINAL_RESERVE_BYTES = 64 * 1024;

// row.actions of schema only 4 one true a bul value and a short quote; containing JSON key/Father’s packaging is not enough
// 128 bytes. The quantity checkpoint Between the wire tail Full reservation, guaranteed delay materialize
// not to allow payload The upper level is undervalued.
export const HYDRATION_ACTION_BYTES_PER_WIRE_ROW = 128;

export const HYDRATION_EVENT_WIRE_OVERHEAD_BYTES = 64;

// logical snapshot frame medium sequence number appeared at the same time frame.toSeq and snapshot.seq.
export const HYDRATION_SEQUENCE_NUMBER_OCCURRENCES = 2;

export function hydrationSequenceNumberBytes(sequenceNumber: number): number {
  return String(sequenceNumber).length * HYDRATION_SEQUENCE_NUMBER_OCCURRENCES;
}
