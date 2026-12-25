# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Portable FLUX.2 Klein caption-LoRA trainer for runners (row 1559, specs/diffusion-adapter-training-row-1559.md,
"Runner route").

The engine's own trainer (``orvlet-engine diffusion-train``) needs Apple silicon. A user-owned runner is
often a Linux machine (CPU or CUDA), so this module trains the same adapter with PyTorch and Diffusers and
writes the same ``orvlet-diffusion-lora`` v1 file (``orvlet.family = flux2-klein``). Main never trusts it:
the imported file is re-evaluated on the Mac through the engine's shipping loader (``diffusion-eval``),
and the run only counts when the reloaded adapter improves held-out flow loss and pixel error there.

Same recipe as the engine (DiffusionAdapterTrainerRow1559 / Flux2AdapterTrainerRow1559):
- attention projections only: double blocks ``attn.to_q/to_k/to_v/to_out.0/add_q_proj/add_k_proj/
  add_v_proj/to_add_out``, single blocks ``attn.to_qkv_mlp_proj/to_out`` (exported as ``to_out.0``);
  text encoder, VAE, feed-forward and modulation frozen;
- flow matching on packed, BatchNorm-normalised latents: ``x = (1 - s) x0 + s e``, target ``e - x0``;
  ``x0`` is the VAE posterior mean (``argmax``); a step-distilled checkpoint trains on its own preview
  schedule's sigmas, an undistilled one on ``u ~ U(0.02, 0.98)`` through the empirical-mu shift;
- caption dropout to the empty prompt, AdamW (0.9, 0.999, weight decay 0.01), gradient clip 1.0, linear
  warm-up then constant; LoRA ``scale = alpha / rank``; every draw from the integer seed.

Progress is one JSON object per line on stdout (``{"event": "progress", ...}``). A ``stop`` line on stdin
stops after the current step and leaves no adapter. Nothing here reaches the network (Hugging Face
offline mode is forced) and it writes only inside ``--output``.

Usage: ``python orvlet_diffusion_lora_torch.py train --model DIR --dataset DIR --output NEW_DIR [options]``
"""

import argparse
import hashlib
import json
import math
import os
import random
import sys
import threading
import time

FORMAT = "orvlet-diffusion-lora"
VERSION = "1"
DOUBLE = ("to_q", "to_k", "to_v", "to_out.0", "add_q_proj", "add_k_proj", "add_v_proj", "to_add_out")
SINGLE = ("to_qkv_mlp_proj", "to_out")
MAX_ITEMS = 4096


def emit(event, **fields):
    fields["event"] = event
    sys.stdout.write(json.dumps(fields, separators=(",", ":")) + "\n")
    sys.stdout.flush()


class Refusal(Exception):
    pass


def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def base_fingerprint(folder):
    """SHA-256 over transformer/config.json and the sorted (name, size) of its weight files (the engine's rule)."""
    transformer = os.path.join(folder, "transformer")
    with open(os.path.join(transformer, "config.json"), "rb") as handle:
        digest = hashlib.sha256(handle.read())
    weights = sorted(name for name in os.listdir(transformer) if name.endswith(".safetensors"))
    if not weights:
        raise Refusal("The transformer folder has no safetensors weights.")
    for name in weights:
        size = os.path.getsize(os.path.realpath(os.path.join(transformer, name)))
        digest.update(("\n%s:%d" % (name, size)).encode("utf-8"))
    return digest.hexdigest()


def read_dataset(folder):
    with open(os.path.join(folder, "dataset.json"), "rb") as handle:
        raw = handle.read()
    data = json.loads(raw)
    if data.get("mode") != "caption":
        raise Refusal("The runner trainer supports caption mode only (FLUX.2 Klein has no paired-edit route).")
    for key in ("license", "provenance"):
        if not isinstance(data.get(key), str) or not data[key].strip() or len(data[key]) > 500:
            raise Refusal("dataset.json needs a %s of at most 500 characters." % key)
    items = data.get("items")
    if not isinstance(items, list) or not 0 < len(items) <= MAX_ITEMS:
        raise Refusal("dataset.json needs 1 to %d items." % MAX_ITEMS)
    root = os.path.realpath(folder)
    train, validation, digests = [], [], {"dataset.json": sha256_bytes(raw)}
    for index, item in enumerate(items):
        if set(item) - {"image", "caption", "split"}:
            raise Refusal("Item %d has unknown keys." % index)
        path = os.path.realpath(os.path.join(folder, str(item.get("image", ""))))
        if not path.startswith(root + os.sep) or not os.path.isfile(path) or not path.lower().endswith((".png", ".jpg", ".jpeg")):
            raise Refusal("Item %d's image is missing, outside the dataset folder or not PNG/JPEG." % index)
        caption = item.get("caption")
        if not isinstance(caption, str) or not caption or len(caption) > 1000:
            raise Refusal("Item %d needs a caption of at most 1000 characters." % index)
        entry = {"name": "item-%04d" % index, "path": path, "caption": caption}
        digests[os.path.relpath(path, root).replace(os.sep, "/")] = sha256_file(path)
        (validation if item.get("split", "train") == "validation" else train).append(entry)
    if not train or not validation:
        raise Refusal("The dataset needs at least one train and one validation item.")
    return data, train, validation, digests


class Control:
    def __init__(self):
        self.stop = False
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for line in sys.stdin:
            if line.strip().lower() == "stop":
                self.stop = True


def install_lora(transformer, rank, alpha, generator, torch):
    """Wraps every admitted attention projection in a frozen-base LoRA. Returns {export name: module}."""
    import torch.nn as nn

    class LoRALinear(nn.Module):
        def __init__(self, base):
            super().__init__()
            self.base = base
            self.scale = alpha / rank
            self.lora_A = nn.Linear(base.in_features, rank, bias=False, dtype=torch.float32)
            self.lora_B = nn.Linear(rank, base.out_features, bias=False, dtype=torch.float32)
            with torch.no_grad():
                bound = 1 / math.sqrt(base.in_features)
                self.lora_A.weight.copy_((torch.rand(self.lora_A.weight.shape, generator=generator) * 2 - 1) * bound)
                self.lora_B.weight.zero_()

        def forward(self, x):
            delta = self.lora_B(self.lora_A(x.to(torch.float32))) * self.scale
            return self.base(x) + delta.to(x.dtype)

    layers = {}
    for name, module in list(transformer.named_modules()):
        for child_name, child in list(module.named_children()):
            full = "%s.%s" % (name, child_name) if name else child_name
            if not isinstance(child, nn.Linear):
                continue
            parts = full.split(".")
            if len(parts) >= 4 and parts[0] == "transformer_blocks" and parts[2] == "attn" and ".".join(parts[3:]) in DOUBLE:
                export = full
            elif len(parts) == 4 and parts[0] == "single_transformer_blocks" and parts[2] == "attn" and parts[3] in SINGLE:
                export = full + ".0" if parts[3] == "to_out" else full
            else:
                continue
            wrapped = LoRALinear(child)
            setattr(module, child_name, wrapped)
            layers[export] = wrapped
    return layers


def save_artifact(layers, alpha, metadata, path):
    import torch
    from safetensors.torch import save_file

    tensors = {}
    for export, layer in sorted(layers.items()):
        tensors["transformer.%s.lora_A.weight" % export] = layer.lora_A.weight.detach().to(torch.float32).contiguous().cpu()
        tensors["transformer.%s.lora_B.weight" % export] = layer.lora_B.weight.detach().to(torch.float32).contiguous().cpu()
        tensors["transformer.%s.alpha" % export] = torch.tensor([float(alpha)], dtype=torch.float32)
    partial = os.path.join(os.path.dirname(path), ".adapter-partial.safetensors")
    save_file(tensors, partial, metadata=metadata)
    os.replace(partial, path)
    return len(tensors)


def train(args):
    for key in ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE", "HF_DATASETS_OFFLINE"):
        os.environ[key] = "1"
    os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
    if os.path.exists(args.output):
        raise Refusal("--output must not exist yet.")
    if args.rank < 1 or args.rank > 64 or not 0.25 <= args.alpha <= 128:
        raise Refusal("rank must be 1...64 and alpha 0.25...128.")
    if args.resolution % 16 or not 64 <= args.resolution <= 512:
        raise Refusal("--resolution must be a multiple of 16 from 64 to 512 for FLUX.2 Klein.")
    started = time.time()
    with open(os.path.join(args.model, "model_index.json"), "r", encoding="utf-8") as handle:
        index = json.load(handle)
    if index.get("_class_name") != "Flux2KleinPipeline":
        raise Refusal("The runner trainer supports FLUX.2 Klein folders only; this is %s." % index.get("_class_name"))
    distilled = bool(index.get("is_distilled", False))
    fingerprint = base_fingerprint(args.model)
    dataset, train_items, validation_items, digests = read_dataset(args.dataset)
    os.makedirs(args.output)
    settings = {
        "object": "orvlet.diffusion_adapter_settings", "format": FORMAT, "family": "flux2-klein", "mode": "caption",
        "trainer": "orvlet_diffusion_lora_torch.py (PyTorch %s, Diffusers %s)",
        "rank": args.rank, "alpha": args.alpha, "steps": args.steps, "batchSize": args.batch, "learningRate": args.learning_rate,
        "warmupSteps": args.warmup, "resolution": args.resolution, "seed": args.seed, "captionDropout": args.caption_dropout,
        "previewSteps": args.preview_steps, "isDistilled": distilled, "model": os.path.basename(os.path.normpath(args.model)),
        "baseFingerprint": fingerprint, "datasetLicense": dataset["license"], "datasetProvenance": dataset["provenance"],
        "datasetDigests": digests, "trainItems": [item["name"] for item in train_items], "validationItems": [item["name"] for item in validation_items],
        "device": args.device, "dtype": args.dtype,
        "optimizer": "AdamW(beta1=0.9,beta2=0.999,weightDecay=0.01), gradient clip 1.0, constant after linear warmup",
    }

    import numpy as np
    import torch
    import diffusers
    from diffusers import AutoencoderKLFlux2, FlowMatchEulerDiscreteScheduler, Flux2Transformer2DModel
    from diffusers.pipelines.flux2.pipeline_flux2_klein import Flux2KleinPipeline, compute_empirical_mu
    from PIL import Image
    from transformers import AutoTokenizer, Qwen3ForCausalLM

    settings["trainer"] = settings["trainer"] % (torch.__version__, diffusers.__version__)
    settings_bytes = json.dumps(settings, indent=2, sort_keys=True).encode("utf-8")
    with open(os.path.join(args.output, "settings.json"), "wb") as handle:
        handle.write(settings_bytes)
    device = torch.device(args.device)
    dtype = torch.float32 if args.dtype == "float32" else torch.bfloat16
    random.seed(args.seed)
    torch.manual_seed(args.seed)
    generator = torch.Generator().manual_seed(args.seed)
    control = Control()

    # 1. Prompt embeddings (the text encoder runs once, then is freed).
    emit("stage", stage="encode-text")
    tokenizer = AutoTokenizer.from_pretrained(os.path.join(args.model, "tokenizer"))
    text_encoder = Qwen3ForCausalLM.from_pretrained(os.path.join(args.model, "text_encoder"), torch_dtype=torch.bfloat16).to(device)
    text_encoder.eval()
    contexts = {}
    with torch.no_grad():
        for prompt in sorted({item["caption"] for item in train_items + validation_items} | {""}):
            contexts[prompt] = Flux2KleinPipeline._get_qwen3_prompt_embeds(text_encoder, tokenizer, prompt, dtype=dtype, device=device).cpu()
    del text_encoder
    if device.type == "cuda":
        torch.cuda.empty_cache()

    # 2. Clean latents: square center crop, VAE posterior mean, 2x2 patches, BatchNorm statistics.
    emit("stage", stage="encode-images")
    vae = AutoencoderKLFlux2.from_pretrained(os.path.join(args.model, "vae"), torch_dtype=torch.float32).to(device)
    vae.eval()
    mean = vae.bn.running_mean.view(1, -1, 1, 1).to(device)
    std = torch.sqrt(vae.bn.running_var.view(1, -1, 1, 1) + vae.config.batch_norm_eps).to(device)

    def latent(path):
        image = Image.open(path).convert("RGB")
        side = min(image.size)
        left, top = (image.width - side) // 2, (image.height - side) // 2
        image = image.crop((left, top, left + side, top + side)).resize((args.resolution, args.resolution), Image.BICUBIC)
        pixels = torch.from_numpy(np.asarray(image, dtype=np.float32) / 127.5 - 1).permute(2, 0, 1).unsqueeze(0).to(device)
        with torch.no_grad():
            encoded = vae.encode(pixels).latent_dist.mode()
        patched = Flux2KleinPipeline._patchify_latents(encoded)
        normalised = (patched - mean) / std
        return Flux2KleinPipeline._pack_latents(normalised).to(dtype).cpu(), normalised.shape

    cache = []
    for item in train_items:
        packed, shape = latent(item["path"])
        cache.append({"item": item, "clean": packed, "context": contexts[item["caption"]]})
    latent_ids = Flux2KleinPipeline._prepare_latent_ids(torch.zeros(shape)).to(device)
    vae = None

    # 3. Sigmas: the preview schedule's own for a step-distilled checkpoint, else shifted uniform draws.
    scheduler = FlowMatchEulerDiscreteScheduler.from_pretrained(os.path.join(args.model, "scheduler"))
    image_tokens = cache[0]["clean"].shape[1]
    mu = compute_empirical_mu(image_seq_len=image_tokens, num_steps=args.preview_steps)
    scheduler.set_timesteps(sigmas=np.linspace(1.0, 1 / args.preview_steps, args.preview_steps), mu=mu)
    discrete = [float(value) for value in scheduler.sigmas[:-1]] if distilled else None

    def sample_sigma():
        if discrete:
            return discrete[random.randrange(len(discrete))]
        u = 0.02 + 0.96 * random.random()
        return math.exp(mu) / (math.exp(mu) + (1 / u - 1))

    # 4. The transformer with LoRA on the attention projections only.
    emit("stage", stage="load-transformer")
    transformer = Flux2Transformer2DModel.from_pretrained(os.path.join(args.model, "transformer"), torch_dtype=dtype).to(device)
    transformer.requires_grad_(False)
    if args.gradient_checkpointing:
        transformer.enable_gradient_checkpointing()
    layers = install_lora(transformer, args.rank, args.alpha, generator, torch)
    transformer.to(device)
    parameters = [p for layer in layers.values() for p in (layer.lora_A.weight, layer.lora_B.weight)]
    for parameter in parameters:
        parameter.requires_grad_(True)
    optimizer = torch.optim.AdamW(parameters, lr=args.learning_rate, betas=(0.9, 0.999), weight_decay=0.01)
    trainable = sum(p.numel() for p in parameters)
    emit("stage", stage="train", trainableParameters=trainable, layers=len(layers), imageTokens=image_tokens)

    losses, rates, order, cursor = [], [], list(range(len(cache))), len(cache)
    for step in range(1, args.steps + 1):
        if control.stop:
            emit("stopped", step=step - 1)
            return 130
        rate = args.learning_rate * step / args.warmup if args.warmup and step <= args.warmup else args.learning_rate
        for group in optimizer.param_groups:
            group["lr"] = rate
        batch_noisy, batch_target, batch_context, batch_sigma = [], [], [], []
        for _ in range(args.batch):
            if cursor >= len(order):
                random.shuffle(order)
                cursor = 0
            example = cache[order[cursor]]
            cursor += 1
            sigma = sample_sigma()
            clean = example["clean"].to(device, torch.float32)
            noise = torch.randn(clean.shape, generator=generator).to(device)
            batch_noisy.append(((1 - sigma) * clean + sigma * noise).to(dtype))
            batch_target.append(noise - clean)
            dropped = random.random() < args.caption_dropout
            batch_context.append((contexts[""] if dropped else example["context"]).to(device))
            batch_sigma.append(sigma)
        noisy = torch.cat(batch_noisy)
        context = torch.cat(batch_context)
        text_ids = Flux2KleinPipeline._prepare_text_ids(context).to(device)
        prediction = transformer(
            hidden_states=noisy,
            timestep=torch.tensor(batch_sigma, dtype=dtype, device=device),
            guidance=None,
            encoder_hidden_states=context,
            txt_ids=text_ids,
            img_ids=latent_ids.expand(noisy.shape[0], -1, -1),
            return_dict=False,
        )[0]
        loss = torch.nn.functional.mse_loss(prediction.to(torch.float32), torch.cat(batch_target))
        optimizer.zero_grad(set_to_none=True)
        loss.backward()
        norm = torch.nn.utils.clip_grad_norm_(parameters, 1.0)
        if not torch.isfinite(norm):
            raise Refusal("The gradient was non-finite at step %d; lower the learning rate or resolution." % step)
        optimizer.step()
        losses.append(float(loss))
        rates.append(rate)
        emit("progress", iteration=step, iterations=args.steps, trainLoss=round(float(loss), 6), learningRate=rate, elapsedSeconds=round(time.time() - started, 2))

    metadata = {
        "orvlet.family": "flux2-klein", "orvlet.format": FORMAT, "orvlet.version": VERSION, "orvlet.mode": "caption",
        "orvlet.rank": str(args.rank), "orvlet.alpha": str(float(args.alpha)), "orvlet.base_fingerprint": fingerprint,
        "orvlet.dataset_license": dataset["license"], "orvlet.settings_sha256": sha256_bytes(settings_bytes),
    }
    adapter = os.path.join(args.output, "adapter.safetensors")
    tensors = save_artifact(layers, args.alpha, metadata, adapter)
    with open(os.path.join(args.output, "training-log.json"), "w", encoding="utf-8") as handle:
        json.dump({"object": "orvlet.diffusion_adapter_training_log", "losses": losses, "learningRates": rates, "trainableParameters": trainable, "trainSeconds": round(time.time() - started, 2)}, handle, indent=2)
    emit("completed", adapter="adapter.safetensors", tensors=tensors, adapterSHA256=sha256_file(adapter), firstLoss=losses[0], lastLoss=losses[-1])
    return 0


def main(argv):
    parser = argparse.ArgumentParser(prog="orvlet_diffusion_lora_torch.py")
    parser.add_argument("command", choices=["train"])
    parser.add_argument("--model", required=True)
    parser.add_argument("--dataset", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--rank", type=int, default=8)
    parser.add_argument("--alpha", type=float, default=8.0)
    parser.add_argument("--steps", type=int, default=60)
    parser.add_argument("--batch", type=int, default=1)
    parser.add_argument("--learning-rate", type=float, default=1e-4)
    parser.add_argument("--warmup", type=int, default=6)
    parser.add_argument("--resolution", type=int, default=256)
    parser.add_argument("--seed", type=int, default=0)
    parser.add_argument("--caption-dropout", type=float, default=0.1)
    parser.add_argument("--preview-steps", type=int, default=4)
    parser.add_argument("--device", default="cpu")
    parser.add_argument("--dtype", choices=["float32", "bfloat16"], default="float32")
    parser.add_argument("--gradient-checkpointing", action="store_true")
    args = parser.parse_args(argv)
    try:
        return train(args)
    except Refusal as error:
        emit("error", message=str(error))
        return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
