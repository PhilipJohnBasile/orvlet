# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Extend a vocabulary or transplant another tokenizer (specs/vocab-edit-row2791.md).

  python3 orvlet_vocab_edit.py extend --model M --token "<tag>" [--tokens-file F] --out OUT [--exact-size]
  python3 orvlet_vocab_edit.py transplant --model M --donor D --out OUT
"""

import argparse
import copy
import json
import shutil
import struct
import sys
import unicodedata
from pathlib import Path


def _build_parser():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    ext = sub.add_parser("extend")
    ext.add_argument("--model", required=True)
    ext.add_argument("--out", required=True)
    ext.add_argument("--token", action="append", default=[])
    ext.add_argument("--tokens-file")
    ext.add_argument("--exact-size", action="store_true")
    tr = sub.add_parser("transplant")
    tr.add_argument("--model", required=True)
    tr.add_argument("--donor", required=True)
    tr.add_argument("--out", required=True)
    return parser


if __name__ == "__main__" and any(flag in sys.argv[1:] for flag in ("-h", "--help")):
    _build_parser().parse_args()

import numpy as np  # noqa: E402
from tokenizers import Tokenizer  # noqa: E402

import orvlet_merge as om  # noqa: E402

TOKENIZER_COPY = ("tokenizer.json", "tokenizer_config.json", "special_tokens_map.json", "vocab.json", "merges.txt",
                  "added_tokens.json", "tokenizer.model", "chat_template.jinja", "chat_template.json")
OTHER_COPY = ("config.json", "generation_config.json")

BATTERY = [
    "The quick brown fox jumps over the lazy dog.",
    "Numbers: 0 1 2 3 42 1,234,567.89 -17 3.14159e-10",
    "Café crème brûlée, naïve façade, über, señor, Ångström, straße.",
    "\u65e5\u672c\u8a9e\u306e\u30c6\u30ad\u30b9\u30c8\u3068\u4e2d\u6587\u6587\u672c\uff0c\ud55c\uad6d\uc5b4 \ud14d\uc2a4\ud2b8\ub3c4 \ud3ec\ud568\ud569\ub2c8\ub2e4.",
    "مرحبا بالعالم שלום עולם नमस्ते दुनिया",
    "Emoji: \U0001F600 \U0001F680 \U0001F9EA ❤️ \U0001F468‍\U0001F469‍\U0001F467 and symbols ∑ ∫ ≠ → © €",
    "def fib(n):\n    \"\"\"Return the nth Fibonacci number.\"\"\"\n    a, b = 0, 1\n    for _ in range(n):\n        a, b = b, a + b\n    return a\n",
    "{\"name\": \"x\", \"items\": [1, 2.5, null, true], \"nested\": {\"k\": \"v\\n\"}}",
    "#include <stdio.h>\nint main(void) {\n\tprintf(\"%d\\n\", 1 << 4);\n\treturn 0;\n}\n",
    "SELECT id, name FROM users WHERE age >= 18 AND city = 'Paris' ORDER BY name;",
    "  leading spaces,   internal   runs,\ttabs\t\tand trailing spaces   ",
    "line one\n\nline three after a blank line\r\nwindows ending",
    "https://example.com/path?q=a%20b&x=1#frag user@example.org /usr/local/bin/tool --flag=value",
    "Mixed CASE and UPPER and lower, with 'quotes', \"double\", (parens), [brackets] and {braces}.",
]


class VocabEditRefused(ValueError):
    """The edit was refused; nothing was written."""


def bytes_to_unicode():
    keep = list(range(33, 127)) + list(range(161, 173)) + list(range(174, 256))
    table, extra = {}, 0
    for b in range(256):
        if b in keep:
            table[b] = chr(b)
        else:
            table[b] = chr(256 + extra)
            extra += 1
    return table


BYTE_TO_CHAR = bytes_to_unicode()
CHAR_TO_BYTE = {c: b for b, c in BYTE_TO_CHAR.items()}


def load_tokenizer(folder):
    path = Path(folder) / "tokenizer.json"
    if not path.is_file():
        raise VocabEditRefused("%s has no tokenizer.json." % folder)
    try:
        return Tokenizer.from_file(str(path))
    except Exception as error:  # tokenizers raises a bare Exception
        raise VocabEditRefused("%s/tokenizer.json is unreadable: %s" % (folder, error))


def encode_ids(tokenizer, text):
    return tokenizer.encode(text, add_special_tokens=False).ids


def round_trip_failures(tokenizer, texts=BATTERY):
    """Texts whose decode(encode(text)) differs from the text; empty means the tokenizer is lossless on the battery."""
    failures = []
    for text in texts:
        back = tokenizer.decode(encode_ids(tokenizer, text), skip_special_tokens=False)
        if back != text:
            failures.append({"text": text, "decoded": back})
    return failures


def _require_round_trip(tokenizer, label, texts=BATTERY):
    failed = round_trip_failures(tokenizer, texts)
    if failed:
        raise VocabEditRefused("Round-trip text test failed for %s on %d of %d texts; first: %r decoded as %r." % (
            label, len(failed), len(texts), failed[0]["text"][:60], failed[0]["decoded"][:60]))


def engine_accepts_drafter(target_dir, draft_dir):
    """Mirror of NativeDraftModel.sameVocabulary: identical bytes, or equal model.vocab and equal added_tokens."""
    a = (Path(target_dir) / "tokenizer.json").read_bytes()
    b = (Path(draft_dir) / "tokenizer.json").read_bytes()
    if a == b:
        return True
    left, right = json.loads(a), json.loads(b)

    def vocab(o):
        return (o.get("model") or {}).get("vocab")

    def added(o):
        return sorted("%s\x00%s" % (t["id"], t["content"]) for t in o.get("added_tokens", []) if "id" in t and "content" in t)

    if not isinstance(vocab(left), dict) or not isinstance(vocab(right), dict):
        return False
    return vocab(left) == vocab(right) and added(left) == added(right)


def _find_tensor(checkpoint, suffix):
    found = [n for n in checkpoint.tensors if n.endswith(suffix)]
    if len(found) > 1:
        raise VocabEditRefused("Several tensors end with %s: %s." % (suffix, found[:3]))
    return found[0] if found else None


def _prepare(checkpoint):
    embed = _find_tensor(checkpoint, "embed_tokens.weight")
    if embed is None:
        raise VocabEditRefused("%s has no embed_tokens.weight." % checkpoint.folder)
    head = _find_tensor(checkpoint, "lm_head.weight")
    for name in (embed, head):
        if name and checkpoint.dtype(name) not in om.FLOAT_DTYPES:
            raise VocabEditRefused("%s is stored as %s; only F32, F16 and BF16 can be edited (dequantize first)." % (name, checkpoint.dtype(name)))
    if checkpoint.tensors and any(n.endswith(".scales") and n.startswith(embed[:-7]) for n in checkpoint.tensors):
        raise VocabEditRefused("The embedding is quantized; dequantize the model first.")
    return embed, head


def _write(out, checkpoint, replace, config, tokenizer_source, extra_files, report, drop_files=()):
    """Stream every tensor of ``checkpoint`` (with ``replace`` {name: float32 array}) into ``out``/model.safetensors."""
    out = Path(out)
    if out.exists():
        raise VocabEditRefused("%s already exists; edits never overwrite." % out)
    names = sorted(checkpoint.tensors)
    header, offset = {"__metadata__": {"format": "pt"}}, 0
    for name in names:
        dtype = checkpoint.dtype(name)
        shape = replace[name].shape if name in replace else checkpoint.shape(name)
        size = om.ITEMSIZE[dtype] * int(np.prod(shape, dtype=np.int64))
        header[name] = {"dtype": dtype, "shape": list(shape), "data_offsets": [offset, offset + size]}
        offset += size
    encoded = json.dumps(header, separators=(",", ":")).encode("utf-8")
    encoded += b" " * (-len(encoded) % 8)
    staging = out.with_name(out.name + ".partial")
    shutil.rmtree(staging, ignore_errors=True)
    staging.mkdir(parents=True)
    try:
        with open(staging / "model.safetensors", "wb") as handle:
            handle.write(struct.pack("<Q", len(encoded)) + encoded)
            for name in names:
                array = replace[name] if name in replace else checkpoint.read(name)
                dtype = checkpoint.dtype(name)
                if dtype == "BF16":
                    handle.write(om._f32_to_bf16(array).tobytes())
                else:
                    handle.write(np.ascontiguousarray(array).astype(om.FLOAT_DTYPES[dtype]).tobytes())
        (staging / "config.json").write_text(json.dumps(config, indent=2), encoding="utf-8")
        for name in TOKENIZER_COPY:
            if name in extra_files:
                (staging / name).write_bytes(extra_files[name])
            elif (tokenizer_source / name).is_file() and name not in drop_files:
                shutil.copy2(tokenizer_source / name, staging / name)
        for name, data in extra_files.items():
            if name not in TOKENIZER_COPY:
                (staging / name).write_bytes(data)
        (staging / "vocab_edit_report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
        staging.rename(out)
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise


def extend(model_dir, out_dir, new_tokens, exact_size=False):
    """Add ``new_tokens`` with sub-token-mean embeddings. Returns the report (also written as vocab_edit_report.json)."""
    model = Path(model_dir)
    checkpoint = om.Checkpoint(model)
    embed_name, head_name = _prepare(checkpoint)
    original = load_tokenizer(model)
    tokens = list(new_tokens)
    if not tokens:
        raise VocabEditRefused("No tokens to add.")
    if len(set(tokens)) != len(tokens):
        raise VocabEditRefused("The new token list contains duplicates.")
    for token in tokens:
        if not token.strip() or unicodedata.normalize("NFC", token) != token:
            raise VocabEditRefused("Token %r is empty/whitespace-only or not NFC-normalised." % token)
        if original.token_to_id(token) is not None:
            raise VocabEditRefused("Token %r already exists in the vocabulary (id %d)." % (token, original.token_to_id(token)))
    tok_json = json.loads((model / "tokenizer.json").read_text(encoding="utf-8"))
    first_id = max([original.get_vocab_size(with_added_tokens=True) - 1] + [t["id"] for t in tok_json.get("added_tokens", [])]
                   + list((tok_json.get("model") or {}).get("vocab", {}).values() if isinstance((tok_json.get("model") or {}).get("vocab"), dict) else [])) + 1
    new_ids = list(range(first_id, first_id + len(tokens)))
    for token, token_id in zip(tokens, new_ids):
        tok_json["added_tokens"].append({"id": token_id, "content": token, "single_word": False, "lstrip": False,
                                         "rstrip": False, "normalized": False, "special": False})
    edited_text = json.dumps(tok_json, ensure_ascii=False)
    edited = Tokenizer.from_str(edited_text)
    # Round-trip gate.
    _require_round_trip(edited, "the extended tokenizer")
    for token, token_id in zip(tokens, new_ids):
        if encode_ids(edited, token) != [token_id]:
            raise VocabEditRefused("The new token %r encodes as %s instead of its id %d." % (token, encode_ids(edited, token), token_id))
    _require_round_trip(edited, "texts containing the new tokens", [" ".join(["before", t, "after"]) + "\n" + t for t in tokens])
    for text in BATTERY:
        if not any(t in text for t in tokens) and encode_ids(edited, text) != encode_ids(original, text):
            raise VocabEditRefused("The new tokens change how %r is encoded." % text[:60])

    old_rows, hidden = checkpoint.shape(embed_name)
    rows = (first_id + len(tokens)) if exact_size else max(old_rows, first_id + len(tokens))
    if exact_size and rows < max(new_ids) + 1:
        raise VocabEditRefused("exact size is smaller than the new ids.")
    replace, entries = {}, []
    matrices = [(embed_name, checkpoint.read(embed_name))]
    if head_name:
        matrices.append((head_name, checkpoint.read(head_name)))
    pieces = []
    for token in tokens:
        ids = encode_ids(original, token)
        if not ids:
            raise VocabEditRefused("Token %r has no sub-tokens in the original tokenizer." % token)
        pieces.append(ids)
        entries.append({"token": token, "id": new_ids[len(entries)], "subTokenIds": ids,
                        "subTokens": [original.id_to_token(i) for i in ids]})
    for name, matrix in matrices:
        if matrix.shape[1] != hidden or (head_name and name == head_name and matrix.shape[0] != old_rows):
            raise VocabEditRefused("%s has shape %s, not matching the embedding (%d, %d)." % (name, matrix.shape, old_rows, hidden))
        grown = np.zeros((rows, hidden), dtype=np.float32)
        keep = min(rows, old_rows)
        grown[:keep] = matrix[:keep]
        for ids, token_id in zip(pieces, new_ids):
            grown[token_id] = matrix[ids].mean(axis=0)
        replace[name] = grown
    config = json.loads((model / "config.json").read_text(encoding="utf-8"))
    config["vocab_size"] = rows
    added_json = {}
    if (model / "added_tokens.json").is_file():
        added_json = json.loads((model / "added_tokens.json").read_text(encoding="utf-8"))
        added_json.update(dict(zip(tokens, new_ids)))
    extra = {"tokenizer.json": edited_text.encode("utf-8")}
    if added_json:
        extra["added_tokens.json"] = json.dumps(added_json, indent=2, ensure_ascii=False).encode("utf-8")
    if (model / "tokenizer_config.json").is_file():
        tc = json.loads((model / "tokenizer_config.json").read_text(encoding="utf-8"))
        if isinstance(tc.get("added_tokens_decoder"), dict):
            tc = copy.deepcopy(tc)
            for token, token_id in zip(tokens, new_ids):
                tc["added_tokens_decoder"][str(token_id)] = {"content": token, "lstrip": False, "normalized": False,
                                                              "rstrip": False, "single_word": False, "special": False}
            extra["tokenizer_config.json"] = json.dumps(tc, indent=2, ensure_ascii=False).encode("utf-8")
    report = {"format": "orvlet.vocab-edit-report", "operation": "extend", "source": str(model), "embedTensor": embed_name,
              "lmHeadTensor": head_name, "tied": head_name is None, "oldRows": old_rows, "newRows": rows, "hiddenSize": hidden,
              "resized": rows != old_rows, "initialisation": "mean of original sub-token rows", "tokens": entries,
              "roundTrip": {"texts": len(BATTERY), "failures": 0}}
    _write(out_dir, checkpoint, replace, config, model, extra, report)
    return report


def _token_text(tokenizer, token_id, byte_level):
    """(text, byte_symbols) for a token: text is None when the token is a partial UTF-8 sequence."""
    token = tokenizer.id_to_token(token_id)
    if token is None:
        return None, []
    if byte_level and all(c in CHAR_TO_BYTE for c in token):
        raw = bytes(CHAR_TO_BYTE[c] for c in token)
        try:
            return raw.decode("utf-8"), list(token)
        except UnicodeDecodeError:
            return None, list(token)
    return token.replace("▁", " "), []


def _is_byte_level(tokenizer):
    config = json.loads(tokenizer.to_str())
    return "ByteLevel" in json.dumps([config.get("decoder"), config.get("pre_tokenizer")])


def transplant(model_dir, donor_dir, out_dir):
    """Give ``model_dir`` the tokenizer of ``donor_dir`` with composed embeddings. Returns the report."""
    model, donor = Path(model_dir), Path(donor_dir)
    checkpoint = om.Checkpoint(model)
    embed_name, head_name = _prepare(checkpoint)
    receiver_tok, donor_tok = load_tokenizer(model), load_tokenizer(donor)
    _require_round_trip(donor_tok, "the donor tokenizer")
    receiver_bl, donor_bl = _is_byte_level(receiver_tok), _is_byte_level(donor_tok)
    share = receiver_bl and donor_bl
    donor_size = donor_tok.get_vocab_size(with_added_tokens=True)
    ids_present = sorted(donor_tok.get_vocab(with_added_tokens=True).values())
    rows = ids_present[-1] + 1
    old_rows, hidden = checkpoint.shape(embed_name)
    plans, counts = [], {"shared": 0, "composed": 0, "byteFallback": 0, "globalMean": 0, "unused": 0}
    for token_id in range(rows):
        token = donor_tok.id_to_token(token_id)
        if token is None:
            plans.append(("unused", [])); counts["unused"] += 1; continue
        shared_id = receiver_tok.token_to_id(token) if share else None
        if shared_id is not None and shared_id < old_rows:
            plans.append(("shared", [shared_id])); counts["shared"] += 1; continue
        text, symbols = _token_text(donor_tok, token_id, donor_bl)
        ids = []
        if text is not None:
            ids = encode_ids(receiver_tok, text)
            kind = "composed"
        else:
            ids = [i for i in (receiver_tok.token_to_id(c) for c in symbols) if i is not None]
            kind = "byteFallback"
        ids = [i for i in ids if i < old_rows]
        if not ids:
            plans.append(("globalMean", [])); counts["globalMean"] += 1
        else:
            plans.append((kind, ids)); counts[kind] += 1
    replace = {}
    names = [embed_name] + ([head_name] if head_name else [])
    for name in names:
        matrix = checkpoint.read(name)
        if matrix.shape != (old_rows, hidden):
            raise VocabEditRefused("%s has shape %s, not matching the embedding (%d, %d)." % (name, matrix.shape, old_rows, hidden))
        mean_all = matrix.mean(axis=0)
        grown = np.empty((rows, hidden), dtype=np.float32)
        for token_id, (kind, ids) in enumerate(plans):
            grown[token_id] = mean_all if kind in ("globalMean", "unused") else (matrix[ids[0]] if kind == "shared" else matrix[ids].mean(axis=0))
        replace[name] = grown
        del matrix
    config = json.loads((model / "config.json").read_text(encoding="utf-8"))
    donor_config = json.loads((donor / "config.json").read_text(encoding="utf-8")) if (donor / "config.json").is_file() else {}
    config["vocab_size"] = rows
    special = {}
    for key in ("bos_token_id", "eos_token_id", "pad_token_id"):
        if key in donor_config:
            config[key] = donor_config[key]; special[key] = "donor config"
        elif config.get(key) is not None:
            old = config[key]
            mapped = donor_tok.token_to_id(receiver_tok.id_to_token(old)) if isinstance(old, int) else None
            if mapped is not None:
                config[key] = mapped; special[key] = "mapped by token string"
            else:
                config.pop(key); special[key] = "removed (no donor equivalent)"
    report = {"format": "orvlet.vocab-edit-report", "operation": "transplant", "source": str(model), "donor": str(donor),
              "embedTensor": embed_name, "lmHeadTensor": head_name, "tied": head_name is None, "oldRows": old_rows,
              "newRows": rows, "donorVocabSize": donor_size, "hiddenSize": hidden, "mapping": counts,
              "specialTokenIds": special, "byteLevel": {"receiver": receiver_bl, "donor": donor_bl},
              "roundTrip": {"texts": len(BATTERY), "failures": 0}, "generationConfig": "donor's if present, receiver's dropped"}
    extra = {"generation_config.json": (donor / "generation_config.json").read_bytes()} if (donor / "generation_config.json").is_file() else {}
    # Receiver tokenizer files must not leak: copy from donor only.
    _write(out_dir, checkpoint, replace, config, donor, extra, report)
    return report


def main(argv=None):
    parser = _build_parser()
    args = parser.parse_args(argv)
    try:
        if args.command == "extend":
            tokens = list(args.token)
            if args.tokens_file:
                tokens += [l for l in Path(args.tokens_file).read_text(encoding="utf-8").splitlines() if l.strip()]
            report = extend(args.model, args.out, tokens, args.exact_size)
            print("Added %d tokens; rows %d -> %d." % (len(tokens), report["oldRows"], report["newRows"]))
        else:
            report = transplant(args.model, args.donor, args.out)
            print("Transplanted tokenizer: %s" % report["mapping"])
    except VocabEditRefused as error:
        print("REFUSED: %s" % error, file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
