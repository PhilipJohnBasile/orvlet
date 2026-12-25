/**
 * Locates embedded C2PA manifest stores and XMP packets in the containers Orvlet supports for
 * Content Credentials: JPEG (APP11 JUMBF segments), PNG (`caBX` chunk) and WAV (RIFF `C2PA` chunk).
 * Format detection uses the file signature, never the file name.
 */
import { concatBytes } from "./cbor.js";

export type MediaCredentialFormat = "jpeg" | "png" | "wav";

export interface ContainerScan {
  format: MediaCredentialFormat | "unsupported";
  /** A short English name of the detected container, also for unsupported ones when recognised. */
  formatName: string;
  /** The reassembled manifest store (a JUMBF `jumb` box), when one is embedded. */
  manifestStore?: Uint8Array;
  /** The first XMP packet as text, when present. */
  xmp?: string;
  /** Problems that make the container unreadable or the embedding malformed. */
  problems: string[];
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const XMP_JPEG_PREFIX = "http://ns.adobe.com/xap/1.0/\0";
const MAX_XMP_CHARS = 2 * 1024 * 1024;

function ascii(bytes: Uint8Array, start: number, length: number): string {
  let out = "";
  for (let index = start; index < start + length && index < bytes.length; index += 1) out += String.fromCharCode(bytes[index]!);
  return out;
}

function utf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8").decode(bytes.subarray(0, MAX_XMP_CHARS));
}

export function detectFormat(bytes: Uint8Array): { format: ContainerScan["format"]; formatName: string } {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { format: "jpeg", formatName: "JPEG image" };
  if (bytes.length >= 8 && PNG_SIGNATURE.every((value, index) => bytes[index] === value)) return { format: "png", formatName: "PNG image" };
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WAVE") return { format: "wav", formatName: "WAV audio" };
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") return { format: "unsupported", formatName: "WebP image" };
  if (bytes.length >= 12 && ascii(bytes, 4, 4) === "ftyp") return { format: "unsupported", formatName: "ISO media file (MP4, MOV, M4A, HEIC or AVIF)" };
  if (bytes.length >= 3 && ascii(bytes, 0, 3) === "ID3") return { format: "unsupported", formatName: "MP3 audio" };
  if (bytes.length >= 4 && ascii(bytes, 0, 4) === "fLaC") return { format: "unsupported", formatName: "FLAC audio" };
  if (bytes.length >= 6 && (ascii(bytes, 0, 6) === "GIF87a" || ascii(bytes, 0, 6) === "GIF89a")) return { format: "unsupported", formatName: "GIF image" };
  if (bytes.length >= 4 && (ascii(bytes, 0, 4) === "II*\0" || ascii(bytes, 0, 4) === "MM\0*")) return { format: "unsupported", formatName: "TIFF image" };
  return { format: "unsupported", formatName: "unrecognised file type" };
}

export function scanContainer(bytes: Uint8Array): ContainerScan {
  const detected = detectFormat(bytes);
  const scan: ContainerScan = { ...detected, problems: [] };
  try {
    if (detected.format === "jpeg") scanJpeg(bytes, scan);
    else if (detected.format === "png") scanPng(bytes, scan);
    else if (detected.format === "wav") scanWav(bytes, scan);
  } catch (error) {
    scan.problems.push(error instanceof Error ? error.message : String(error));
  }
  return scan;
}

function scanJpeg(bytes: Uint8Array, scan: ContainerScan): void {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const packets = new Map<number, { sequence: number; data: Uint8Array }[]>();
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) throw new Error("JPEG marker structure is damaged.");
    const marker = bytes[offset + 1]!;
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) break; // EOI or start of scan: metadata segments precede it.
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      offset += 2;
      continue;
    }
    const length = view.getUint16(offset + 2);
    const segmentStart = offset + 4;
    const segmentEnd = offset + 2 + length;
    if (length < 2 || segmentEnd > bytes.length) throw new Error("JPEG segment length is invalid.");
    if (marker === 0xeb && length >= 2 + 8 + 8 && bytes[segmentStart] === 0x4a && bytes[segmentStart + 1] === 0x50) {
      const instance = view.getUint16(segmentStart + 2);
      const sequence = view.getUint32(segmentStart + 4);
      const data = bytes.subarray(segmentStart + 8, segmentEnd);
      const list = packets.get(instance) ?? [];
      list.push({ sequence, data });
      packets.set(instance, list);
    } else if (marker === 0xe1 && scan.xmp === undefined && ascii(bytes, segmentStart, XMP_JPEG_PREFIX.length) === XMP_JPEG_PREFIX) {
      scan.xmp = utf8(bytes.subarray(segmentStart + XMP_JPEG_PREFIX.length, segmentEnd));
    }
    offset = segmentEnd;
  }
  for (const list of packets.values()) {
    list.sort((left, right) => left.sequence - right.sequence);
    const first = list[0]!.data;
    if (first.length < 8 || ascii(first, 4, 4) !== "jumb") continue;
    const extended = new DataView(first.buffer, first.byteOffset, first.byteLength).getUint32(0) === 1;
    const repeatedHeader = extended ? 16 : 8;
    const store = concatBytes([first, ...list.slice(1).map((packet) => packet.data.subarray(repeatedHeader))]);
    if (isManifestStore(store)) {
      scan.manifestStore = store;
      return;
    }
  }
}

function scanPng(bytes: Uint8Array, scan: ContainerScan): void {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset);
    const type = ascii(bytes, offset + 4, 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) throw new Error("PNG chunk length is invalid.");
    const data = bytes.subarray(dataStart, dataEnd);
    if (type === "caBX" && !scan.manifestStore && isManifestStore(data)) scan.manifestStore = data;
    else if (type === "iTXt" && scan.xmp === undefined) {
      const keyword = "XML:com.adobe.xmp";
      if (ascii(data, 0, keyword.length + 1) === `${keyword}\0`) {
        // keyword\0, compression flag, method, language\0, translated keyword\0, text
        let cursor = keyword.length + 1;
        const compressed = data[cursor] === 1;
        cursor += 2;
        for (let nulls = 0; nulls < 2 && cursor < data.length; cursor += 1) if (data[cursor] === 0) nulls += 1;
        if (!compressed) scan.xmp = utf8(data.subarray(cursor));
      }
    }
    if (type === "IEND") break;
    offset = dataEnd + 4;
  }
}

function scanWav(bytes: Uint8Array, scan: ContainerScan): void {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const riffEnd = Math.min(bytes.length, 8 + view.getUint32(4, true));
  let offset = 12;
  while (offset + 8 <= riffEnd) {
    const id = ascii(bytes, offset, 4);
    const size = view.getUint32(offset + 4, true);
    const dataStart = offset + 8;
    const dataEnd = dataStart + size;
    if (dataEnd > bytes.length) throw new Error("WAV chunk length is invalid.");
    const data = bytes.subarray(dataStart, dataEnd);
    if (id === "C2PA" && !scan.manifestStore && isManifestStore(data)) scan.manifestStore = data;
    else if (id === "_PMX" && scan.xmp === undefined) scan.xmp = utf8(data);
    offset = dataEnd + (size & 1);
  }
}

function isManifestStore(data: Uint8Array): boolean {
  // jumb box whose description box has the c2pa UUID.
  return data.length >= 8 + 8 + 16 && ascii(data, 4, 4) === "jumb" && ascii(data, 12, 4) === "jumd" && ascii(data, 16, 4) === "c2pa";
}

export interface DeclaredXmpProvenance {
  /** IPTC digital source type URI, when declared (unsigned metadata). */
  digitalSourceType?: string;
  /** `dcterms:provenance`: a reference to a manifest that may be stored elsewhere. */
  provenanceReference?: string;
}

/** Reads the unsigned provenance declarations Orvlet reports from XMP; values are never trusted. */
export function readXmpProvenance(xmp: string | undefined): DeclaredXmpProvenance {
  if (!xmp) return {};
  const pick = (name: string): string | undefined => {
    const attribute = new RegExp(`${name}\\s*=\\s*"([^"]{1,2048})"`, "u").exec(xmp)?.[1];
    if (attribute) return attribute;
    const element = new RegExp(`<${name}(?:\\s[^>]*)?>([^<]{1,2048})</${name}>`, "u").exec(xmp)?.[1];
    if (element) return element.trim();
    const resource = new RegExp(`<${name}\\s[^>]*rdf:resource\\s*=\\s*"([^"]{1,2048})"`, "u").exec(xmp)?.[1];
    return resource;
  };
  const digitalSourceType = pick("Iptc4xmpExt:DigitalSourceType") ?? pick("photoshop:DigitalSourceType");
  const provenanceReference = pick("dcterms:provenance");
  return {
    ...(digitalSourceType ? { digitalSourceType } : {}),
    ...(provenanceReference ? { provenanceReference } : {}),
  };
}
