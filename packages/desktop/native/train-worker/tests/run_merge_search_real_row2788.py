# SPDX-License-Identifier: Apache-2.0
"""Row 2788 real run: evolutionary merge search over two real SmolLM-135M checkpoints scored on a held-out JSONL.

Model B is the real SmolLM-135M-Instruct fp16 fine-tuned for a few full-weight steps on cooking text, so the two
checkpoints genuinely differ. Usage: run_merge_search_real_row2788.py <scratch dir> <receipt json>
"""
import hashlib
import json
import os
import shutil
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
import orvlet_merge_search as ms  # noqa: E402

SMOL = os.environ.get("ORVLET_SMOL_MODEL_DIR", "")
COOKING = ["Simmer the onions in butter until they turn golden, then add the stock.", "Knead the dough for ten minutes and let it rise in a warm bowl.",
           "Season the roast with salt and rosemary before it goes into the oven.", "Whisk the eggs with sugar until the mixture is pale and thick.",
           "Sear the steak on a very hot pan for two minutes per side.", "Fold the flour gently into the batter so the cake stays light.",
           "Chop the garlic finely and fry it briefly in olive oil.", "Let the soup cool before you blend it with a splash of cream."] * 4
HELD_OUT = ["Stir the sauce slowly until it thickens, then remove it from the heat.", "Bake the bread until the crust is dark and sounds hollow.",
            "Tokyo is the capital of Japan.", "The Pacific is the largest ocean on Earth.", "Rub the pork with garlic and pepper before roasting.",
            "Shakespeare wrote Hamlet and Macbeth.", "Melt the chocolate over a pan of simmering water.", "Honey never spoils when it is stored in a sealed jar."]


def finetune(source, out, steps=30, lr=2e-5):
    import mlx.core as mx
    import mlx.nn as nn
    import mlx.optimizers as optim
    from mlx.utils import tree_flatten
    from mlx_lm.utils import load
    model, tokenizer = load(source)
    model.set_dtype(mx.float32)  # fp16 AdamW overflows; train in float32 and store fp16 like the source
    batches = [mx.array([tokenizer.encode(t)]) for t in COOKING]
    opt = optim.AdamW(learning_rate=lr)

    def loss_fn(m, x):
        return nn.losses.cross_entropy(m(x[:, :-1]).astype(mx.float32), x[:, 1:], reduction="mean")

    step = nn.value_and_grad(model, loss_fn)
    loss = None
    for i in range(steps):
        loss, grads = step(model, batches[i % len(batches)])
        opt.update(model, grads)
        mx.eval(model.parameters(), opt.state)
    Path(out).mkdir(parents=True)
    for f in Path(source).iterdir():
        if f.suffix != ".safetensors" and f.is_file():
            shutil.copy2(f, Path(out) / f.name)
    mx.save_safetensors(str(Path(out) / "model.safetensors"), {k: v.astype(mx.float16) for k, v in tree_flatten(model.parameters())}, metadata={"format": "pt"})
    return float(loss)


def main():
    scratch, receipt = Path(sys.argv[1]), Path(sys.argv[2])
    scratch.mkdir(parents=True, exist_ok=True)
    b = scratch / "smollm-cooking"
    if not b.exists():
        finetune(SMOL, b)
    data = scratch / "held-out.jsonl"
    data.write_text("\n".join(json.dumps({"text": t}) for t in HELD_OUT) + "\n", encoding="utf-8")
    out = scratch / "searched"
    events = []
    started = time.time()
    recipe = ms.search([SMOL, str(b)], data, out, methods=("linear", "slerp"), seed=7, max_candidates=24, max_seconds=900,
                       max_memory_bytes=12 * 2**30, progress=events.append)
    again = scratch / "replayed"
    replay = ms.replay(out / "recipe.json", again)
    same = (out / "model.safetensors").read_bytes() == (again / "model.safetensors").read_bytes()
    base, best = recipe["baseline"]["score"], recipe["best"]["score"]
    result = {"models": [m["path"] for m in recipe["models"]], "heldOut": recipe["heldOut"], "seconds": round(time.time() - started, 1),
              "baselineEqualMergeLoss": base, "bestLoss": best, "bestBeatsOrEqualsBaseline": best <= base,
              "best": recipe["best"]["merge"], "candidatesTried": len(recipe["candidates"]), "stopReason": recipe["stopReason"],
              "peakMemoryBytes": recipe["peakMemoryBytes"], "candidates": recipe["candidates"], "replay": replay, "replayBytesIdentical": same,
              "scratchLeftBehind": Path(str(out) + ".search-scratch").exists(),
              "sha256": hashlib.sha256((out / "model.safetensors").read_bytes()).hexdigest()}
    receipt.parent.mkdir(parents=True, exist_ok=True)
    receipt.write_text(json.dumps(result, indent=2), encoding="utf-8")
    print(json.dumps({k: result[k] for k in ("baselineEqualMergeLoss", "bestLoss", "candidatesTried", "stopReason", "replayBytesIdentical")}))
    return 0 if result["bestBeatsOrEqualsBaseline"] and same and replay["match"] else 1


if __name__ == "__main__":
    sys.exit(main())
