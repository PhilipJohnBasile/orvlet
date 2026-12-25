"""Regenerate reference.json with NumPy from the fixed float32 miniature checkpoints."""

from pathlib import Path
import json
import numpy as np


def tensor(path, *shape):
    offset = sum((i + 1) * x for i, x in enumerate(path.encode())) % 251
    idx = np.arange(np.prod(shape)) + offset
    x = (((idx * 73 + (idx * idx) % 113) % 251) - 125).astype(np.float32) / 1024
    if "norm" in path and path.endswith("weight"):
        x += 1
    return x.reshape(shape)


def linear(x, p, out):
    return x @ tensor(p + ".weight", out, x.shape[-1]).T


def rms(x, p):
    return (
        x
        * (1 / np.sqrt(np.mean(x * x, axis=-1, keepdims=True) + 1e-5))
        * tensor(p + ".weight", x.shape[-1])
    )


def softmax(x):
    y = np.exp(x - x.max(axis=-1, keepdims=True))
    return y / y.sum(axis=-1, keepdims=True)


def mlp(x, p, mid, experts=0, routed=0, scale=1.0):
    def bank(name, n, m):
        if not experts:
            return tensor(p + "." + name + ".weight", n, m)
        return tensor(p + ".switch_mlp." + name + ".weight", experts, n, m)[routed]

    g = x @ bank("gate_proj", mid, x.shape[-1]).T
    u = x @ bank("up_proj", mid, x.shape[-1]).T
    return scale * ((g / (1 + np.exp(-g)) * u) @ bank("down_proj", x.shape[-1], mid).T)


def rotary(x):
    t, r = x.shape[0], x.shape[-1]
    angles = np.arange(t)[:, None, None] * 10000 ** (-np.arange(0, r, 2) / r)
    a, b = x[..., ::2], x[..., 1::2]
    return (
        np.stack(
            [
                a * np.cos(angles) - b * np.sin(angles),
                a * np.sin(angles) + b * np.cos(angles),
            ],
            -1,
        )
        .reshape(x.shape)
        .astype("f")
    )


def flash():
    e, h = tensor("embedding", 3, 64), tensor("hidden", 3, 64)
    p = "mtp."
    f = linear(
        np.concatenate([rms(e, p + "enorm"), rms(h, p + "hnorm")], -1),
        p + "eh_proj",
        64,
    )
    x = rms(f, p + "input_layernorm")
    a = p + "self_attn."
    q = linear(
        rms(linear(x, a + "q_a_proj", 32), a + "q_a_layernorm"), a + "q_b_proj", 32
    ).reshape(3, 2, 16)
    kv = linear(
        rms(linear(x, a + "kv_a_proj_with_mqa", 32), a + "kv_a_layernorm"),
        a + "kv_b_proj",
        64,
    ).reshape(3, 2, 32)
    rows = []
    for i in range(3):
        k, v = np.split(kv[: i + 1], 2, -1)
        prob = softmax(np.einsum("hd,shd->hs", q[i], k) * 0.25)
        rows.append(np.einsum("hs,shd->hd", prob, v).flatten())
    h = f + linear(np.array(rows), a + "o_proj", 64)
    x = rms(h, p + "post_attention_layernorm")
    p += "mlp"
    s = 1 / (1 + np.exp(-linear(x, p + ".gate", 8)))
    out = mlp(x, p + ".shared_experts", 32)
    for i in range(3):
        ids = np.argsort(-(s[i] + tensor(p + ".e_score_correction_bias", 8)))[:2]
        for j in ids:
            out[i] += mlp(x[i], p, 32, 8, j, 2.5 * s[i, j] / s[i, ids].sum())
    return linear(rms(h + out, "mtp.shared_norm"), "output", 11).flatten().tolist()


def dsa():
    ids = [1, 4, 2, 6, 3]
    h = tensor("model.embed_tokens.weight", 11, 8)[ids]
    causal = np.arange(5)[None, :] <= np.arange(5)[:, None]
    selected = []
    for layer in range(3):
        p = f"model.layers.{layer}."
        a = p + "self_attn."
        x = rms(h, p + "input_layernorm")
        qr = rms(linear(x, a + "q_a_proj", 4), a + "q_a_layernorm")
        q = linear(qr, a + "q_b_proj", 12).reshape(5, 2, 6)
        kv = linear(x, a + "kv_a_proj_with_mqa", 6)
        lat = rms(kv[:, :4], a + "kv_a_layernorm")
        kpos = rotary(kv[:, None, 4:])
        if layer in (0, 2):
            ip = a + "indexer."
            iq = linear(qr, ip + "wq_b", 8).reshape(5, 2, 4)
            iq = np.concatenate([rotary(iq[:, :, :2]), iq[:, :, 2:]], -1)
            ik = linear(x, ip + "wk", 4)
            ik = (ik - ik.mean(-1, keepdims=True)) / np.sqrt(
                ik.var(-1, keepdims=True) + 1e-6
            )
            ik = ik * tensor(ip + "k_norm.weight", 4) + tensor(ip + "k_norm.bias", 4)
            ik = np.concatenate([rotary(ik[:, None, :2])[:, 0], ik[:, 2:]], -1)
            scores = np.maximum(np.einsum("thd,sd->ths", iq, ik), 0)
            scores = np.einsum("ths,th->ts", scores, linear(x, ip + "weights_proj", 2))
            top = np.argsort(
                -np.where(causal, scores, -np.inf), axis=-1, kind="stable"
            )[:, :2]
            selected.append(top[-1].tolist())
        mask = np.zeros_like(causal)
        np.put_along_axis(mask, top, True, -1)
        kvb = linear(lat, a + "kv_b_proj", 16).reshape(5, 2, 8)
        score = np.einsum("thd,shd->ths", q[:, :, :4], kvb[:, :, :4]) + np.einsum(
            "thd,sd->ths", rotary(q[:, :, 4:]), kpos[:, 0]
        )
        prob = softmax(
            np.where((mask & causal)[:, None], score / np.sqrt(np.float32(6)), -np.inf)
        )
        att = np.einsum("ths,shd->thd", prob, kvb[:, :, 4:]).reshape(5, 8)
        h = h + linear(att, a + "o_proj", 8)
        h = h + mlp(rms(h, p + "post_attention_layernorm"), p + "mlp", 12)
    return linear(rms(h, "model.norm"), "lm_head", 11).flatten().tolist(), selected


if __name__ == "__main__":
    logits, indices = dsa()
    Path(__file__).with_name("reference.json").write_text(
        json.dumps(dict(flash=flash(), dsa=logits, indices=indices), indent=2) + "\n"
    )
