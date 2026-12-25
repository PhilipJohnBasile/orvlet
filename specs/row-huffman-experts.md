# Row-Huffman coded expert tensors (row 2655)

Status: library, verifier and measurement command. No serving path, pack or engine default changes. The
engine-side read path (Metal row decoder inside the streaming loader) is not part of this row's delivered
code; see "Not delivered".

Origin: an earlier engine project's `codec_row_huff.h` and the `mode15_reader` design (MIT, Copyright (c) 2026 Philip John
Basile; notice in NOTICE.md). Orvlet's version is new JavaScript; the format follows
`specs/expert-pack-entropy-study-row1718.md` (one canonical Huffman code per tensor, 16 nibble symbols, every
row byte-aligned and independently decodable, 4-byte row offsets).

## Format (`scripts/lib/row-huffman.mjs`)
- Symbols are the 4-bit nibbles of the packed bytes, low nibble first.
- Code lengths come from the tensor histogram (plain Huffman, ties by earliest index, lengths at most 15),
  codes are canonical (shorter first, then lower symbol) and stored bit-reversed so rows stream LSB first.
- Container: magic `RHF1`, u32 rows, u32 rowBytes, 16 length bytes, `rows + 1` u32 row offsets, payload.
- `decodeRow(container, i)` decodes one row from its offset alone (random access); `decodeAll` decodes all.

## Command
`node scripts/measure-row-huffman.mjs <pack dir> [--tensors 6] [--rows 4096] [--full] [--json]` reads
expert code tensors (`*.tq2_packed`, `*.jt_packed`, `*.weight` U8/U32 with scales) straight from the
safetensors data section, encodes sampled rows (or all rows with `--full`), decodes them again and
compares every byte (any mismatch exits 1), and prints ratio (coded size including row offsets and code
lengths divided by raw), the order-0 entropy bound and single-thread CPU decode MB/s.

## Not delivered
GPU row decode, integration into the paged expert loader, and encoding of the whole pack (895 tensors) are
not done; ratios are measured on the tensors the command was given.
