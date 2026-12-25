# Tokenizer transplant and vocabulary edits (row 2791)

Status: implemented in `packages/desktop/native/train-worker/orvlet_vocab_edit.py`. Local, offline, no new
dependencies beyond `numpy` and the `tokenizers` package already used by the worker. Reads and writes safetensors
through the helpers of `orvlet_merge.py` (header parsing, one tensor at a time, BF16 round-to-nearest-even), so peak
memory is the embedding matrix, not the checkpoint.

## Operations

- `extend`: add new tokens to a model's vocabulary. Each token becomes an added token (non-special, not normalised)
  with the next free ids after the largest existing id. Its `embed_tokens` row (and, for untied models, its `lm_head`
  row) is initialised to the **mean of the rows of the sub-tokens the original tokenizer split the string into**.
  Rows are resized only when the new ids exceed the stored matrix (`--exact-size` also trims unused padding rows);
  `config.json` `vocab_size` follows. `tokenizer.json` (`added_tokens`), `added_tokens.json` and
  `tokenizer_config.json` (`added_tokens_decoder`) are updated together.
- `transplant`: give a model another model's tokenizer. For every donor token: if the receiver has the same token
  string (both byte-level BPE) its row is copied; otherwise the donor token's text is encoded by the receiver's tokenizer
  and the sub-token rows are averaged (partial UTF-8 byte tokens use the receiver's single-byte tokens). A token that
  encodes to nothing gets the mean of all receiver rows. Both matrices are rebuilt with one row per donor id.
  Donor tokenizer files replace the receiver's; special-token ids in `config.json` come from the donor config, else
  are mapped by token string, else removed and reported. The receiver's `generation_config.json` is dropped (its ids
  would be stale); the donor's is copied if present.

## Round-trip gate

Both operations are refused unless the resulting tokenizer passes a text battery (ASCII prose, accents, CJK, Arabic,
emoji, combining-free NFC text, Python/JSON/C code with tabs and newlines, whitespace runs): `decode(encode(t)) == t`
for every text. For `extend` the gate also requires that each new token string encodes to exactly its new id, that every
battery text without a new token encodes identically before and after, and that texts containing new tokens round-trip.
A refusal writes nothing (output is staged in `<out>.partial` and renamed last).

## Drafter vocabulary rule

The engine accepts a draft model only when `NativeDraftModel.sameVocabulary` holds for the two `tokenizer.json`
files: byte-identical, or equal `model.vocab` and equal `added_tokens` (id and content). `engine_accepts_drafter`
mirrors that rule exactly; a drafter extended with the same tokens as its target, or transplanted onto the target's
tokenizer, is accepted; a drafter whose vocabulary was edited differently is refused.

The draft slot admits a catalog entry whose format is `mlx` (quantized) or `safetensors` (16-bit, what this tool writes);
before this row only quantized folders were admitted, so a drafter produced here was refused before the vocabulary rule ran.
`VocabEditDrafterRow2791Tests` builds a target and a drafter with the same extension through the tool, shows
`NativeDraftModel.check` accepting them and refusing a drafter with different or no added tokens, loads the pair through the
host and compares a greedy speculative generation with the target alone.

## Other refusals

Quantized or non-float embeddings; no or several `embed_tokens.weight`; duplicate, empty or already present new tokens;
existing output folder; missing donor/receiver files; non-BPE/unreadable tokenizer.json.

## Not covered

Semantic quality of transplanted rows is a heuristic initialisation; it is not retrained here. 
