# SPDX-License-Identifier: Apache-2.0
"""A random two-layer llama-style model with a real tokenizer's files, for mechanics tests that must not load real weights."""
import json
import shutil
import sys
from pathlib import Path

TOKENIZER_FILES = ("tokenizer.json", "tokenizer_config.json", "special_tokens_map.json", "vocab.json", "merges.txt", "added_tokens.json", "generation_config.json")


def make_tiny_model(directory, tokenizer_source, seed=0):
    import mlx.core as mx
    from mlx.utils import tree_flatten
    from mlx_lm.models import llama

    source = Path(tokenizer_source)
    config = json.loads((source / "config.json").read_text())
    tiny = {"model_type": "llama", "hidden_size": 64, "num_hidden_layers": 2, "intermediate_size": 128, "num_attention_heads": 4, "num_key_value_heads": 4, "rms_norm_eps": 1e-5, "vocab_size": config["vocab_size"], "tie_word_embeddings": True, "rope_theta": 10000.0}
    folder = Path(directory)
    folder.mkdir(parents=True, exist_ok=True)
    mx.random.seed(seed)
    model = llama.Model(llama.ModelArgs.from_dict(tiny))
    mx.eval(model.parameters())
    mx.save_safetensors(str(folder / "model.safetensors"), dict(tree_flatten(model.parameters())))
    (folder / "config.json").write_text(json.dumps(tiny))
    for name in TOKENIZER_FILES:
        if (source / name).exists():
            shutil.copyfile(source / name, folder / name)
    return folder


if __name__ == "__main__":
    print(make_tiny_model(sys.argv[1], sys.argv[2]))
