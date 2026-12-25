// Embedded copy of tools/maya2-mlx/maya2_mlx.py (the MLX port of maya-research/maya2-native, specs/maya2-native-mlx.md): the
// speech helper writes it next to each job. A test keeps this constant identical to the file; regenerate it with
// `node scripts/sync-maya2-source.mjs`.
export const MAYA2_PORT_SOURCE = String.raw`# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Maya 2 Native (maya-research/maya2-native, Apache-2.0) speech synthesis on Apple Silicon with MLX.

A clean-room port of the published inference path for named voices (specs/maya2-native-mlx.md): the reference engine
is PyTorch and CUDA only, so this module re-implements, from the model card, the config and the open reference source:

  text -> [<|lang:xx|>] + tokens("{Name}: text") + [<|audio|>]
       -> Qwen3-1.7B backbone (+ speaker-anchor vector on the <|audio|> position, null for named voices)
       -> per 80 ms frame: cb0 head (2049 classes, class 2048 = end of audio) -> 31-level depth decoder (DepthV2)
       -> summed code embeddings fed back into the backbone
       -> Mimi codec (32 codebooks, 12.5 Hz, 24 kHz) -> PCM

Only the named-voice path is ported (no reference-audio cloning, no ECAPA encoder). Weights are read from a local
directory (model-0000N-of-00002.safetensors, backbone/, voices/voices.json); nothing is downloaded here.
"""
from __future__ import annotations

import json
import math
import time
from pathlib import Path

import mlx.core as mx
import mlx.nn as nn
import numpy as np

N_Q = 32
N_CODES = 2048
AEOS = N_CODES
D, H, FFN, LAYERS, N_GROUPS, RANK = 1024, 16, 3072, 4, 11, 128
GROUP_OF_LEVEL = [None] + list(range(8)) + [8] * 8 + [9] * 8 + [10] * 7
LANGS = ["as", "bn", "en", "gu", "hi", "kn", "ml", "mr", "or", "pa", "ta", "te"]
SAMPLE_RATE = 24000
FRAME_SAMPLES = 1920  # 80 ms at 24 kHz
# torch.nn.RMSNorm(eps=None) on a bfloat16 input normalises in float32 accumulation and takes float32's machine epsilon
# (mlx-audio's maya2 port uses the same value). bfloat16's epsilon (2^-7) here garbled Hindi speech (row 2717, 2026-12-11).
AUDIO_NORM_EPS = float(np.finfo(np.float32).eps)


class SelfBlock(nn.Module):
    def __init__(self):
        super().__init__()
        self.n1, self.n2 = nn.LayerNorm(D), nn.LayerNorm(D)
        self.qkv = nn.Linear(D, 3 * D, bias=False)
        self.o = nn.Linear(D, D, bias=False)
        self.f1, self.f2 = nn.Linear(D, FFN, bias=False), nn.Linear(FFN, D, bias=False)

    def __call__(self, x, mask):
        B, T, _ = x.shape
        q, k, v = mx.split(self.qkv(self.n1(x)), 3, axis=-1)

        def heads(t):
            return t.reshape(B, T, H, D // H).transpose(0, 2, 1, 3)

        a = mx.fast.scaled_dot_product_attention(heads(q), heads(k), heads(v), scale=(D // H) ** -0.5, mask=mask)
        x = x + self.o(a.transpose(0, 2, 1, 3).reshape(B, T, D))
        return x + self.f2(nn.gelu(self.f1(self.n2(x))))


class CrossBlock(nn.Module):
    def __init__(self):
        super().__init__()
        self.n = nn.LayerNorm(D)
        self.q = nn.Linear(D, D, bias=False)
        self.kv = nn.Linear(D, 2 * D, bias=False)
        self.o = nn.Linear(D, D, bias=False)

    def __call__(self, x, mem):
        B, T, _ = x.shape
        S = mem.shape[1]
        q = self.q(self.n(x)).reshape(B, T, H, D // H).transpose(0, 2, 1, 3)
        k, v = mx.split(self.kv(mem), 2, axis=-1)
        k = k.reshape(B, S, H, D // H).transpose(0, 2, 1, 3)
        v = v.reshape(B, S, H, D // H).transpose(0, 2, 1, 3)
        a = mx.fast.scaled_dot_product_attention(q, k, v, scale=(D // H) ** -0.5)
        return x + self.o(a.transpose(0, 2, 1, 3).reshape(B, T, D))


class Depth(nn.Module):
    """DepthV2: predicts codebook levels 1..31 of a frame from the backbone state and the frame's earlier codes."""

    def __init__(self, d_backbone=2048):
        super().__init__()
        self.in_proj = nn.Linear(d_backbone, D, bias=False)
        self.code_lo = nn.Embedding((N_Q - 1) * N_CODES, RANK)
        self.code_up = nn.Linear(RANK, D, bias=False)
        self.level_emb = nn.Embedding(N_Q, D)
        self.groups = [[SelfBlock() for _ in range(LAYERS)] for _ in range(N_GROUPS)]
        self.cross = [CrossBlock() for _ in range(LAYERS)]
        self.norm = nn.LayerNorm(D)
        self.heads = [nn.Linear(D, N_CODES, bias=False) for _ in range(N_Q - 1)]
        self.spk_proj_campp = nn.Linear(1024, D, bias=False)
        self.spk_proj_ecapa = nn.Linear(192, D, bias=False)
        self.null_mem = mx.zeros((1, 1, D))

    def _prefix(self, h, codes, level):
        parts = [(self.in_proj(h) + self.level_emb.weight[0])[:, None]]
        ks = mx.arange(level)
        flat = mx.array(codes[:level], dtype=mx.int32) + ks * N_CODES
        e = self.code_up(self.code_lo(flat)) + self.level_emb(ks + 1)
        parts.append(e[None])
        return mx.concatenate(parts, axis=1)

    def _run(self, x, group, mem):
        T = x.shape[1]
        mask = mx.tril(mx.ones((T, T), dtype=mx.bool_))[None, None]
        for li in range(LAYERS):
            x = self.groups[group][li](x, mask)
            x = self.cross[li](x, mem)
        return self.norm(x[:, -1])

    def frame(self, h, cb0: int, mem, temp=0.7, top_k=64):
        """h (1, d_backbone); returns the 32 codes of one frame (cb0 given)."""
        codes = [cb0]
        for level in range(1, N_Q):
            x = self._prefix(h, codes, level)
            hh = self._run(x, GROUP_OF_LEVEL[level], mem)
            logits = self.heads[level - 1](hh).astype(mx.float32)[0] / temp
            if top_k:
                kth = mx.sort(logits)[-top_k]
                logits = mx.where(logits < kth, -mx.inf, logits)
            codes.append(int(mx.random.categorical(logits).item()))
        return codes


class AudioIn(nn.Module):
    def __init__(self, d=2048):
        super().__init__()
        self.table = nn.Embedding(N_Q * N_CODES, d)
        self.aeos_in = mx.zeros((d,))
        self.norm = nn.RMSNorm(d, eps=AUDIO_NORM_EPS)

    def frames(self, codes):
        idx = mx.array(codes, dtype=mx.int32) + mx.arange(N_Q) * N_CODES
        return self.norm(self.table(idx).sum(0, keepdims=True) / math.sqrt(N_Q))


class Anchor(nn.Module):
    def __init__(self, d=2048, input_dim=192, hidden=512):
        super().__init__()
        self.fc1 = nn.Linear(input_dim, hidden)
        self.fc2 = nn.Linear(hidden, d)
        self.null_vec = mx.zeros((input_dim,))

    def null(self):
        return self.fc2(nn.gelu(self.fc1(self.null_vec)))


class Maya2:
    """Loads a maya2-native directory and synthesises speech for its named voices."""

    def __init__(self, model_dir: str, mimi_file: str | None = None):
        from mlx_lm.models.qwen3 import Model as Qwen3, ModelArgs
        from transformers import AutoTokenizer

        root = Path(model_dir)
        cfg = json.loads((root / "backbone/config.json").read_text())
        args = ModelArgs(
            model_type="qwen3", hidden_size=cfg["hidden_size"], num_hidden_layers=cfg["num_hidden_layers"],
            intermediate_size=cfg["intermediate_size"], num_attention_heads=cfg["num_attention_heads"],
            rms_norm_eps=cfg["rms_norm_eps"], vocab_size=cfg["vocab_size"], num_key_value_heads=cfg["num_key_value_heads"],
            max_position_embeddings=cfg["max_position_embeddings"], rope_theta=cfg["rope_parameters"]["rope_theta"],
            head_dim=cfg["head_dim"], tie_word_embeddings=True,
        )
        self.lm = Qwen3(args)
        self.depth = Depth(cfg["hidden_size"])
        self.audio_in = AudioIn(cfg["hidden_size"])
        self.anchor = Anchor(cfg["hidden_size"])
        self.cb0_head = nn.Linear(cfg["hidden_size"], N_CODES + 1, bias=False)
        weights = {}
        for shard in sorted(root.glob("model-*.safetensors")):
            weights.update(mx.load(str(shard)))
        lm_w, depth_w, audio_w, anchor_w = {}, {}, {}, {}
        for key, value in weights.items():
            if key.startswith("backbone.lm.model."):
                lm_w["model." + key[len("backbone.lm.model."):]] = value
            elif key == "backbone.cb0_head.weight":
                self.cb0_head.weight = value
            elif key.startswith("depth."):
                depth_w[key[len("depth."):]] = value
            elif key.startswith("audio_in."):
                audio_w[key[len("audio_in."):]] = value
            elif key.startswith("speaker_anchor."):
                anchor_w[key[len("speaker_anchor."):]] = value
        self.lm.load_weights(list(lm_w.items()), strict=False)
        self.depth.load_weights(list(depth_w.items()), strict=True)
        self.audio_in.load_weights(list(audio_w.items()), strict=True)
        self.anchor.load_weights(list(anchor_w.items()), strict=True)
        mx.eval(self.lm.parameters(), self.depth.parameters(), self.audio_in.parameters(), self.anchor.parameters(), self.cb0_head.parameters())
        self.tokenizer = AutoTokenizer.from_pretrained(str(root / "backbone"))
        self.lang_ids = {lang: self.tokenizer.convert_tokens_to_ids(f"<|lang:{lang}|>") for lang in LANGS}
        self.audio_id = self.tokenizer.convert_tokens_to_ids("<|audio|>")
        voices = json.loads((root / "voices/voices.json").read_text())["voices"]
        self.voices = {v["name"].lower(): v for v in voices}
        # Named voices null the depth speaker memory (the learned null token).
        self.null_mem = self.depth.null_mem
        from mlx_audio.codec.models.mimi.mimi import Mimi, mimi_202407

        self.mimi = Mimi(mimi_202407(N_Q))
        self.mimi.load_pytorch_weights(self._mimi_weights(root, mimi_file), strict=True)
        mx.eval(self.mimi.parameters())

    @staticmethod
    def _mimi_weights(root: Path, explicit: str | None) -> str:
        """The Mimi codec checkpoint (kyutai tokenizer-e351c8d8-checkpoint125): never downloaded here.
        Looked up as an explicit path, inside the model folder, then in the local Hugging Face cache only."""
        name = "tokenizer-e351c8d8-checkpoint125.safetensors"
        for candidate in (explicit, root / "codec" / name, root / name, root / "mimi.safetensors"):
            if candidate and Path(candidate).is_file():
                return str(candidate)
        try:
            from huggingface_hub import hf_hub_download

            return hf_hub_download("kyutai/moshiko-pytorch-bf16", name, local_files_only=True)
        except Exception as error:  # noqa: BLE001 - reported as one actionable message
            raise FileNotFoundError(
                f"mimi-missing: the Mimi codec checkpoint {name} is not in {root}/codec, {root} or the local Hugging Face cache ({type(error).__name__})"
            ) from error

    def voice_names(self):
        return sorted(v["name"] for v in self.voices.values())

    def _prompt(self, text: str, lang: str, voice: str):
        entry = self.voices.get(voice.lower())
        if entry is None:
            raise ValueError(f"unknown voice {voice!r}; choose one of {self.voice_names()}")
        if lang not in LANGS:
            raise ValueError(f"unsupported language {lang!r}; choose one of {LANGS}")
        ids = [self.lang_ids[lang]] + self.tokenizer(f"{{{entry['name']}}}: {text.strip()}", add_special_tokens=False)["input_ids"] + [self.audio_id]
        emb = self.lm.model.embed_tokens(mx.array([ids]))
        sentinel = emb[:, -1:] + self.anchor.null().astype(emb.dtype)
        return mx.concatenate([emb[:, :-1], sentinel], axis=1), len(ids)

    def frames(self, text: str, lang: str = "hi", voice: str = "Ahana", seed: int | None = None, cb0_temp=0.9, cb0_top_k=64,
               cb0_rep=0.8, cb0_rep_win=12, depth_temp=0.7, depth_top_k=64):
        """Yields the 32 Mimi codes of each 80 ms frame until the model ends the audio or the frame cap is reached."""
        from mlx_lm.models.cache import make_prompt_cache

        if seed is not None:
            mx.random.seed(seed)
        prompt, _ = self._prompt(text, lang, voice)
        chars = len(text.strip())
        expected = 2.0 + 0.72 * chars
        loose = min(1500, int(2.0 * (expected + 90.0) + 40))
        minimum = max(4, int(0.5 * expected))
        cache = make_prompt_cache(self.lm)
        inputs = prompt
        history: list[int] = []
        hazard = 0.0
        for index in range(loose):
            h = self.lm.model(None, cache=cache, input_embeddings=inputs)[:, -1]
            logits = self.cb0_head(h).astype(mx.float32)[0] / cb0_temp
            lg = np.array(logits)
            if cb0_rep and cb0_rep_win:
                for code in set(history[-cb0_rep_win:]):
                    lg[code] -= cb0_rep
            kth = np.sort(lg)[-cb0_top_k]
            lg = np.where(lg < kth, -np.inf, lg)
            probs = np.exp(lg - lg.max())
            probs /= probs.sum()
            p_end = float(probs[AEOS])
            can = index >= minimum
            hazard = 1 - (1 - hazard) * (1 - p_end) if can else hazard
            if can and (int(probs.argmax()) == AEOS or p_end >= 0.35 or hazard >= 0.6):
                return
            q = probs.copy()
            q[AEOS] = 0.0
            q /= q.sum()
            cb0 = int(mx.random.categorical(mx.log(mx.array(q) + 1e-30)).item())
            history.append(cb0)
            codes = self.depth.frame(h, cb0, self.null_mem, temp=depth_temp, top_k=depth_top_k)
            yield codes
            inputs = self.audio_in.frames(codes)[:, None].astype(prompt.dtype)

    def synthesize(self, text: str, lang: str = "hi", voice: str = "Ahana", seed: int | None = None, **sampling) -> np.ndarray:
        """float32 mono 24 kHz waveform."""
        start = time.perf_counter()
        codes = list(self.frames(text, lang, voice, seed, **sampling))
        if not codes:
            return np.zeros(0, np.float32)
        tokens = mx.array(np.array(codes, dtype=np.int32).T)[None]  # (1, 32, T)
        pcm = self.mimi.decode(tokens)
        mx.eval(pcm)
        wave = np.array(pcm).reshape(-1).astype(np.float32)
        self.last = {"frames": len(codes), "audio_s": len(codes) * 0.08, "wall_s": time.perf_counter() - start}
        return wave


def write_wav(path: str, wave: np.ndarray, rate: int = SAMPLE_RATE) -> None:
    import soundfile as sf

    sf.write(path, wave, rate)


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="Synthesise speech with Maya 2 Native on MLX")
    parser.add_argument("--model", required=True, help="directory of maya-research/maya2-native")
    parser.add_argument("--text", required=True)
    parser.add_argument("--lang", default="hi")
    parser.add_argument("--voice", default="Ahana")
    parser.add_argument("--seed", type=int, default=7)
    parser.add_argument("--out", required=True)
    parser.add_argument("--mimi-file")
    parsed = parser.parse_args()
    engine = Maya2(parsed.model, parsed.mimi_file)
    audio = engine.synthesize(parsed.text, parsed.lang, parsed.voice, parsed.seed)
    write_wav(parsed.out, audio)
    print(json.dumps({"out": parsed.out, **engine.last, "samples": int(audio.shape[0])}))
`;
