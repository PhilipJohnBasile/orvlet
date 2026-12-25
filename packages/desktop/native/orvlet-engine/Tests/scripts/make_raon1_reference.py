#!/usr/bin/env python3
"""Writes the tiny Raon-1 reference fixtures that NativeRaon1Tests compares against.

The reference is KRAFTON's own Hugging Face modeling code shipped with each checkpoint
(`modeling_raon1_nano.py` / `modeling_raon1_mini.py`, Apache-2.0). Nothing from it is copied into
Orvlet: this script imports it, builds a tiny randomly initialised model of the same architecture
in float32, and records the config, the weights (base64 float32 inside the JSON, so the fixture is
plain text) and the reference logits.

usage: make_raon1_reference.py <dir with modeling_raon1_nano.py> <dir with modeling_raon1_mini.py> <out dir>
"""
import base64
import importlib
import json
import shutil
import sys
import tempfile
from pathlib import Path

import numpy as np
import torch

TOKENS = [5, 17, 99, 3, 64, 120, 7, 33, 81, 2, 45, 110]
PREFIX = 7


def load_package(source: Path, family: str):
    package = Path(tempfile.mkdtemp()) / f"raon_ref_{family}"
    package.mkdir()
    (package / "__init__.py").write_text("")
    for name in (f"configuration_raon1_{family}.py", f"modeling_raon1_{family}.py"):
        shutil.copy(source / name, package / name)
    sys.path.insert(0, str(package.parent))
    config = importlib.import_module(f"raon_ref_{family}.configuration_raon1_{family}")
    model = importlib.import_module(f"raon_ref_{family}.modeling_raon1_{family}")
    return config, model


def b64(array: np.ndarray) -> str:
    return base64.b64encode(np.ascontiguousarray(array, dtype="<f4").tobytes()).decode()


def randomize(model: torch.nn.Module, seed: int) -> None:
    generator = torch.Generator().manual_seed(seed)
    with torch.no_grad():
        for name, parameter in model.named_parameters():
            if name.endswith(("A_log", "dt_bias")):
                parameter.copy_(torch.randn(parameter.shape, generator=generator) * 0.3)
            elif name.endswith(("alpha_pre", "alpha_post", "alpha_z")):
                parameter.copy_(1 + torch.randn(parameter.shape, generator=generator) * 0.1)
            elif "layernorm" in name or "norm" in name.split(".")[-2]:
                parameter.copy_(1 + torch.randn(parameter.shape, generator=generator) * 0.1)
            else:
                parameter.copy_(torch.randn(parameter.shape, generator=generator) * 0.08)
        for name, buffer in model.named_buffers():
            if name.endswith("reasoning_effort_steering"):
                buffer.copy_(torch.randn(buffer.shape, generator=generator) * 0.5)


def reference(model, tokens):
    ids = torch.tensor([tokens])
    with torch.no_grad():
        full = model(input_ids=ids, use_cache=False).logits[0].float().numpy()
        # Prefix prefill then one-token decode steps through the hybrid cache.
        out = model(input_ids=ids[:, :PREFIX], use_cache=True)
        cache = out.past_key_values
        steps = [out.logits[0, -1].float().numpy()]
        for position in range(PREFIX, len(tokens)):
            out = model(input_ids=ids[:, position:position + 1], past_key_values=cache, use_cache=True)
            cache = out.past_key_values
            steps.append(out.logits[0, -1].float().numpy())
    return full, np.stack(steps)


def write(out: Path, name: str, config_dict: dict, model, extra: dict) -> None:
    folder = out / name
    folder.mkdir(parents=True, exist_ok=True)
    tensors = {k: v.detach().contiguous().float().numpy() for k, v in model.state_dict().items()
               if not k.startswith("lm_head") or not config_dict.get("tie_word_embeddings")}
    full, steps = reference(model, TOKENS)
    payload = {
        "generator": "Tests/scripts/make_raon1_reference.py",
        "config": config_dict,
        "weights": {k: {"shape": list(v.shape), "data": b64(v)} for k, v in sorted(tensors.items())},
        "torch": torch.__version__,
        "tokens": TOKENS,
        "prefix": PREFIX,
        "vocab": int(full.shape[-1]),
        "full_logits": b64(full),
        "step_logits": b64(steps),
        **extra,
    }
    (folder / "reference.json").write_text(json.dumps(payload, indent=1))


def main() -> None:
    nano_source, mini_source, out = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
    torch.manual_seed(0)
    nano_cfg_module, nano_model_module = load_package(nano_source, "nano")
    nano = {
        "model_type": "raon1_nano", "architectures": ["Raon1NanoForCausalLM"],
        "vocab_size": 128, "hidden_size": 64, "intermediate_size": 96, "num_hidden_layers": 4,
        "num_attention_heads": 4, "head_dim": 32, "rms_norm_eps": 1e-6, "tie_word_embeddings": True,
        "q_lora_rank": 32, "kv_lora_rank": 32, "qk_nope_head_dim": 32, "qk_rope_head_dim": 16, "v_head_dim": 32,
        "mla_use_nope": True, "mla_use_output_gate": True, "raon_mhc_streams": 4, "rda_decay_rank": 16,
        "rda_config": {"num_heads": 2, "head_dim": 32, "conv_kernel_size": 4, "full_rank_gate": True,
                       "gate_lower_bound": -5.0, "rda_layers": [1, 2, 3], "mla_layers": [4]},
        "per_layer_embedding_dim": 16, "per_layer_embedding_layout_version": 2, "rope_parameters": None,
        "pad_token_id": 127, "eos_token_id": [126], "max_position_embeddings": 4096, "hidden_act": "silu",
    }
    config = nano_cfg_module.Raon1NanoConfig(**nano)
    model = nano_model_module.Raon1NanoForCausalLM(config).float().eval()
    randomize(model, 1)
    model.lm_head.weight = model.model.embed_tokens.weight
    write(out, "nano", nano, model, {})

    mini_cfg_module, mini_model_module = load_package(mini_source, "mini")
    mini = {
        "model_type": "raon1_mini", "architectures": ["Raon1MiniForCausalLM"],
        "vocab_size": 128, "hidden_size": 64, "intermediate_size": 96, "num_hidden_layers": 5,
        "num_attention_heads": 4, "head_dim": 32, "rms_norm_eps": 1e-5, "tie_word_embeddings": False,
        "hidden_act": "situ", "activation_situ_beta": 4.0, "activation_situ_linear_beta": 25.0,
        "first_k_dense_replace": 1, "moe_layer_freq": 1, "num_experts": 8, "num_experts_per_token": 3,
        "moe_intermediate_size": 24, "num_shared_experts": 1, "moe_router_activation_func": "sigmoid",
        "moe_renormalize": True, "routed_scaling_factor": 1.0,
        "q_lora_rank": 32, "kv_lora_rank": 32, "qk_nope_head_dim": 32, "qk_rope_head_dim": 16, "v_head_dim": 32,
        "mla_use_nope": True, "mla_use_output_gate": True, "raon_mhc_streams": 4, "rda_decay_rank": 16,
        "rda_config": {"num_heads": 2, "head_dim": 32, "conv_kernel_size": 4, "full_rank_gate": True,
                       "gate_lower_bound": -5.0, "rda_layers": [1, 2, 3], "mla_layers": [4, 5]},
        "reasoning_effort_steering": {"alpha": {"none": 0, "low": 0.3, "medium": 0.1, "high": 0.05,
                                                "xhigh": 0.02, "max": 0}, "default": "high", "layers": [2, 4]},
        "rope_parameters": None, "pad_token_id": 127, "eos_token_id": [126], "max_position_embeddings": 4096,
    }
    config = mini_cfg_module.Raon1MiniConfig(**mini)
    model = mini_model_module.Raon1MiniForCausalLM(config).float().eval()
    randomize(model, 2)
    efforts = {}
    for effort in ("low", "none"):
        model.set_reasoning_effort(effort)
        full, _ = reference(model, TOKENS)
        efforts[effort] = b64(full)
    model.set_reasoning_effort(None)
    write(out, "mini", mini, model, {"default_effort": "high", "effort_full_logits": efforts})


if __name__ == "__main__":
    main()
