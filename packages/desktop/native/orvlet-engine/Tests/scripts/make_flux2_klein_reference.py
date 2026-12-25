# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Reference tensors for Flux2KleinParityRow1414Tests (specs/orvlet-engine-flux2-klein-row1414.md).

Runs diffusers' Flux2KleinPipeline on a local FLUX.2 Klein folder with fixed packed initial latents
and writes `klein-reference.safetensors` plus `klein-reference.json` to the output folder:
prompt embeddings, the first transformer prediction, scheduler sigmas, final packed latents and
the decoded RGB image. Never downloads anything.

    python make_flux2_klein_reference.py <model-folder> <output-folder> [--size 512] [--steps 4]
"""

import argparse
import json
import os
from pathlib import Path

os.environ.setdefault("HF_HUB_OFFLINE", "1")

import numpy as np
import torch
from diffusers import Flux2KleinPipeline
from safetensors.numpy import save_file

PROMPT = "a red fox standing in fresh snow, golden hour, detailed photograph"


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("model")
    parser.add_argument("output")
    parser.add_argument("--size", type=int, default=512)
    parser.add_argument("--steps", type=int, default=4)
    parser.add_argument("--device", default="mps" if torch.backends.mps.is_available() else "cpu")
    args = parser.parse_args()
    out = Path(args.output)
    out.mkdir(parents=True, exist_ok=True)

    dtype = torch.bfloat16
    pipe = Flux2KleinPipeline.from_pretrained(args.model, torch_dtype=dtype, local_files_only=True).to(args.device)
    grid = args.size // 16
    rng = np.random.default_rng(1414)
    latents = rng.standard_normal((1, grid * grid, 128), dtype=np.float32)

    with torch.no_grad():
        prompt_embeds, text_ids = pipe.encode_prompt(prompt=PROMPT, device=args.device, max_sequence_length=512)
        captured = {}

        def first_prediction(module, inputs, kwargs, output):
            if "prediction" not in captured:
                captured["prediction"] = output[0].float().cpu().numpy()
                captured["timestep"] = float(kwargs["timestep"].float().cpu()[0])

        hook = pipe.transformer.register_forward_hook(first_prediction, with_kwargs=True)
        result = pipe(
            prompt_embeds=prompt_embeds,
            height=args.size,
            width=args.size,
            num_inference_steps=args.steps,
            # Packed [1, h*w, 128] tokens as diffusers' unpacked [1, 128, h, w] latents.
            latents=torch.from_numpy(latents.transpose(0, 2, 1).reshape(1, 128, grid, grid).copy()).to(args.device, dtype),
            output_type="latent",
        )
        hook.remove()
        sigmas = pipe.scheduler.sigmas.float().cpu().numpy()
        # output_type="latent" returns unpatchified, denormalized VAE latents [1, 32, H/8, W/8].
        vae_latents = result.images
        image = pipe.vae.decode(vae_latents.to(dtype), return_dict=False)[0]
        image = (image.float() / 2 + 0.5).clamp(0, 1)[0].permute(1, 2, 0).cpu().numpy()

    # safetensors.numpy writes an array's memory buffer as is, so a strided view (the permuted
    # image) would be stored in CHW order under an HWC shape. Make every array C-contiguous first.
    save_file(
        {name: np.ascontiguousarray(value) for name, value in {
            "initial_latents": latents,
            "prompt_embeds": prompt_embeds.float().cpu().numpy(),
            "first_prediction": captured["prediction"],
            "sigmas": sigmas.astype(np.float32),
            "vae_latents": vae_latents.float().cpu().permute(0, 2, 3, 1).contiguous().numpy(),
            "image": image.astype(np.float32),
        }.items()},
        str(out / "klein-reference.safetensors"),
    )
    import diffusers, transformers  # noqa: E401

    (out / "klein-reference.json").write_text(json.dumps({
        "model": str(Path(args.model).resolve()),
        "prompt": PROMPT,
        "size": args.size,
        "steps": args.steps,
        "device": args.device,
        "dtype": "bfloat16",
        "first_timestep": captured["timestep"],
        "diffusers": diffusers.__version__,
        "transformers": transformers.__version__,
        "torch": torch.__version__,
    }, indent=2))
    from PIL import Image

    Image.fromarray((image * 255).round().astype(np.uint8)).save(out / "klein-reference.png")
    print("wrote", out)


if __name__ == "__main__":
    main()
