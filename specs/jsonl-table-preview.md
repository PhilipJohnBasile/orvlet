# Bounded JSONL and NDJSON table preview

Canonical row 1455 remains Missing until the full original acceptance gates pass. This source candidate provides a pure shared public parser and an opt-in FileEditor table projection. The window Host remains the sole file reader/writer; the renderer draft remains the sole text owner. No preview operation reads, writes, calls a provider or changes permissions.

For .jsonl/.ndjson filenames, FileEditor keeps CodeEditorView mounted and adds a keyed JsonlDraftPreview panel below it. Preview starts off and resets when draftKey changes. The panel uses the existing Button and semantic typography; its table renders escaped text. The parser/types are exported through @orvlet/shared.

Input cap 1 MiB UTF-8; scan cap 200 non-empty lines including malformed lines; column cap 32; displayed cell/header cap 256 UTF-8 bytes. Empty lines retain original source positions. Malformed lines report their original line numbers. Object keys form encounter-order columns; scalar/array records use Value. Truncation indicators distinguish input refusal from line/column/cell limits.

Parsed data is inspected iteratively before cell serialization. More than 64 nested object/array levels refuses the table with an explicit nesting-limit message, while the editor remains available. An input-byte refusal reports 1 MiB; unexpected projection failure reports a general preview error. Deep valid JSON must never be mislabeled as a byte-cap overrun.

Original full acceptance remains: owned mixed-schema JSONL/NDJSON; bounded rows/columns/cells; malformed original line numbers; actual editor typing/navigation/Undo preserved; source bytes unchanged before explicit Save; actual desktop large-file and external reload behavior. Parser and component tests alone qualify none of the original full row.
