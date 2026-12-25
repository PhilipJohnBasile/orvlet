# SPDX-License-Identifier: Apache-2.0
"""Row 2791 real run: extend Qwen3-0.6B with domain tokens, then transplant other local tokenizers onto it.

  ORVLET_ROW2791_MODEL=<mlx bf16 folder> python3 run_vocab_edit_real_row2791.py <out.json>
Run through `lane.sh gpu` with HF_HUB_OFFLINE=1.
"""
import json
import os
import sys
import tempfile
from pathlib import Path

import mlx.core as mx
import numpy as np
from mlx_lm import generate, load
from mlx_lm.utils import load_model
from tokenizers import Tokenizer

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import orvlet_merge as om
import orvlet_vocab_edit as ve

TOKENS = ["<port_call>", "<tide_gauge>", "<mooring_line>", "<harbor_master>", "<pilot_boat>", "<fog_bell>", "<salt_crate>",
          "<night_ferry>", "<north_jetty>", "<channel_buoy>", "<fender_crack>", "<shift_change>", "<storm_warning>",
          "<dock_ledger>", "<berth_slot>", "<cargo_manifest>", "<lock_gate>", "<dredge_log>", "<signal_flag>", "<quay_wall>"]
TEXT = "The harbor master logged a rising tide at dawn while the crew waited for the weekly report."


def logits(model, ids):
    out = model(mx.array([ids]))
    mx.eval(out)
    return np.array(out[0].astype(mx.float32))


def char_loss(model, tokenizer_json, text):
    tok = Tokenizer.from_file(tokenizer_json)
    ids = tok.encode(text, add_special_tokens=False).ids
    out = model(mx.array([ids[:-1]]))[0].astype(mx.float32)
    logp = out - mx.logsumexp(out, axis=-1, keepdims=True)
    nll = -float(mx.take_along_axis(logp, mx.array(ids[1:])[:, None], axis=1).sum())
    return nll / len(text), len(ids)


def main(out_path):
    src = os.environ["ORVLET_ROW2791_MODEL"]
    work = Path(tempfile.mkdtemp(prefix="row2791-"))
    result = {"source": src, "work": str(work), "checks": {}}
    models_dir = Path(src).parent
    # 1. extension, in-padding and exact-size (resized) variants
    for label, exact in (("padding", False), ("exactSize", True)):
        out = work / ("ext-" + label)
        report = ve.extend(src, out, TOKENS, exact_size=exact)
        base = om.Checkpoint(src)
        new = om.Checkpoint(out)
        orig_tok = Tokenizer.from_file(str(Path(src) / "tokenizer.json"))
        E, N = base.read("model.embed_tokens.weight"), new.read("model.embed_tokens.weight")
        worst = 0.0
        for entry in report["tokens"]:
            expected = om._bf16_to_f32(om._f32_to_bf16(E[entry["subTokenIds"]].mean(axis=0)).tobytes())
            worst = max(worst, float(np.abs(N[entry["id"]] - expected).max()))
        old_same = bool(np.array_equal(N[:min(E.shape[0], N.shape[0])][:151669], E[:151669]))
        model, tokenizer = load(str(out))
        ids = tokenizer.encode("<harbor_master> logged <port_call> at the <quay_wall>.")
        orig_model, _ = load(src)
        orig_ids = Tokenizer.from_file(str(Path(src) / "tokenizer.json")).encode(TEXT, add_special_tokens=False).ids
        diff = float(np.abs(logits(model, orig_ids)[:, :151669] - logits(orig_model, orig_ids)[:, :151669]).max())
        text = generate(model, tokenizer, prompt="<harbor_master> reported", max_tokens=24, verbose=False)
        result["checks"][label] = {
            "oldRows": report["oldRows"], "newRows": report["newRows"], "resized": report["resized"],
            "newTokenIds": [e["id"] for e in report["tokens"]][:3] + ["..."], "tokenIdsInPrompt": ids,
            "maxAbsRowErrorVsSubTokenMean": worst, "originalRowsIdentical": old_same,
            "maxLogitDiffOnOriginalVocabulary": diff, "generated": text,
            "loadsAndGenerates": bool(text.strip()), "engineAcceptsSelfExtended": ve.engine_accepts_drafter(out, out),
            "engineAcceptsVsUnextendedTarget": ve.engine_accepts_drafter(src, out),
        }
        del model, orig_model
    # 2. drafter built the same way (second extension with identical tokens) vs target
    third = work / "ext-drafter-copy"
    ve.extend(src, third, TOKENS)
    result["checks"]["drafterSameTokens"] = {"accepted": ve.engine_accepts_drafter(work / "ext-padding", third)}
    result["checks"]["drafterDifferentTokens"] = {"accepted": ve.engine_accepts_drafter(work / "ext-padding", work / "ext-exactSize") }
    # 3. transplants
    donors = {"SmolVLM-256M": models_dir / "HuggingFaceTB--SmolVLM-256M-Instruct",
              "Llama-3.2": models_dir / "mlx-community--Llama-3.2-3B-Instruct-4bit",
              "Qwen3.5-0.8B": models_dir / "Qwen--Qwen3.5-0.8B"}
    orig_model, _ = load(src)
    base_loss, base_n = char_loss(orig_model, str(Path(src) / "tokenizer.json"), TEXT)
    result["baselineLossPerChar"] = base_loss
    for name, donor in donors.items():
        entry = {"donor": str(donor)}
        try:
            out = work / ("tp-" + name)
            report = ve.transplant(src, donor, out)
            entry.update({"accepted": True, "mapping": report["mapping"], "newRows": report["newRows"], "specialTokenIds": report["specialTokenIds"]})
            model, tokenizer = load(str(out))
            loss, n = char_loss(model, str(out / "tokenizer.json"), TEXT)
            entry.update({"loadsAndRuns": True, "lossPerChar": loss, "tokens": n, "baselineTokens": base_n,
                          "engineAcceptsDonorTokenizerAsDrafterVocab": ve.engine_accepts_drafter(donor, out)})
            del model
        except ve.VocabEditRefused as error:
            entry.update({"accepted": False, "refusal": str(error)})
        except Exception as error:
            entry.update({"accepted": None, "error": "%s: %s" % (type(error).__name__, error)})
        result["checks"]["transplant-" + name] = entry
    Path(out_path).write_text(json.dumps(result, indent=2, default=str))
    print(json.dumps(result, indent=2, default=str)[:6000])


if __name__ == "__main__":
    main(sys.argv[1])
