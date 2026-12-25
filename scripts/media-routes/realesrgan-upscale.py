#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""A learned super-resolution tool for Orvlet media finishing (specs/media-finishing.md, "Model routes").

Runs the published Real-ESRGAN x4plus network (RRDBNet, BSD-3-Clause, Xintao Wang et al.) from a
weights file the user already downloaded, on this Mac's GPU (PyTorch MPS) or CPU, over one image or
every frame of one video. The network architecture is written out below so no other package is
needed beyond torch, numpy and pillow; FFmpeg decodes and encodes video and carries the source audio
over unchanged.

This script is an example external tool. It is NOT part of Orvlet's runtime: Orvlet never installs
Python packages and never downloads a model. It makes no network request.

  realesrgan-upscale.py --weights RealESRGAN_x4plus.pth --input IN --output OUT [--scale 2|3|4]
                        [--weights-sha256 HEX] [--tile 256] [--device auto|mps|cpu] [--ffmpeg PATH]

Images are written as PNG; videos as H.264/AAC MP4 at the source frame rate.
"""
import argparse
import hashlib
import json
import os
import subprocess
import sys


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def build_network(torch):
    nn = torch.nn
    functional = torch.nn.functional

    class ResidualDenseBlock(nn.Module):
        def __init__(self, features=64, growth=32):
            super().__init__()
            self.conv1 = nn.Conv2d(features, growth, 3, 1, 1)
            self.conv2 = nn.Conv2d(features + growth, growth, 3, 1, 1)
            self.conv3 = nn.Conv2d(features + 2 * growth, growth, 3, 1, 1)
            self.conv4 = nn.Conv2d(features + 3 * growth, growth, 3, 1, 1)
            self.conv5 = nn.Conv2d(features + 4 * growth, features, 3, 1, 1)
            self.lrelu = nn.LeakyReLU(negative_slope=0.2, inplace=True)

        def forward(self, x):
            x1 = self.lrelu(self.conv1(x))
            x2 = self.lrelu(self.conv2(torch.cat((x, x1), 1)))
            x3 = self.lrelu(self.conv3(torch.cat((x, x1, x2), 1)))
            x4 = self.lrelu(self.conv4(torch.cat((x, x1, x2, x3), 1)))
            x5 = self.conv5(torch.cat((x, x1, x2, x3, x4), 1))
            return x5 * 0.2 + x

    class RRDB(nn.Module):
        def __init__(self, features=64, growth=32):
            super().__init__()
            self.rdb1 = ResidualDenseBlock(features, growth)
            self.rdb2 = ResidualDenseBlock(features, growth)
            self.rdb3 = ResidualDenseBlock(features, growth)

        def forward(self, x):
            return self.rdb3(self.rdb2(self.rdb1(x))) * 0.2 + x

    class RRDBNet(nn.Module):
        def __init__(self, blocks=23, features=64, growth=32):
            super().__init__()
            self.conv_first = nn.Conv2d(3, features, 3, 1, 1)
            self.body = nn.Sequential(*[RRDB(features, growth) for _ in range(blocks)])
            self.conv_body = nn.Conv2d(features, features, 3, 1, 1)
            self.conv_up1 = nn.Conv2d(features, features, 3, 1, 1)
            self.conv_up2 = nn.Conv2d(features, features, 3, 1, 1)
            self.conv_hr = nn.Conv2d(features, features, 3, 1, 1)
            self.conv_last = nn.Conv2d(features, 3, 3, 1, 1)
            self.lrelu = nn.LeakyReLU(negative_slope=0.2, inplace=True)

        def forward(self, x):
            feat = self.conv_first(x)
            feat = feat + self.conv_body(self.body(feat))
            feat = self.lrelu(self.conv_up1(functional.interpolate(feat, scale_factor=2, mode="nearest")))
            feat = self.lrelu(self.conv_up2(functional.interpolate(feat, scale_factor=2, mode="nearest")))
            return self.conv_last(self.lrelu(self.conv_hr(feat)))

    return RRDBNet()


class Upscaler:
    NATIVE = 4

    def __init__(self, weights, device, tile):
        import torch

        self.torch = torch
        if device == "auto":
            device = "mps" if torch.backends.mps.is_available() else "cpu"
        self.device = device
        self.tile = tile
        network = build_network(torch)
        state = torch.load(weights, map_location="cpu", weights_only=True)
        state = state.get("params_ema", state.get("params", state))
        network.load_state_dict(state, strict=True)
        self.network = network.eval().to(device)

    def run(self, rgb):
        """rgb: uint8 numpy array HxWx3 -> uint8 array (4H)x(4W)x3."""
        import numpy

        torch = self.torch
        height, width, _ = rgb.shape
        image = torch.from_numpy(rgb.astype(numpy.float32) / 255.0).permute(2, 0, 1).unsqueeze(0)
        output = torch.zeros((1, 3, height * self.NATIVE, width * self.NATIVE))
        pad = 10
        step = self.tile
        with torch.inference_mode():
            for top in range(0, height, step):
                for left in range(0, width, step):
                    y0, x0 = max(top - pad, 0), max(left - pad, 0)
                    y1, x1 = min(top + step + pad, height), min(left + step + pad, width)
                    piece = self.network(image[:, :, y0:y1, x0:x1].to(self.device)).float().cpu()
                    oy, ox = (top - y0) * self.NATIVE, (left - x0) * self.NATIVE
                    th, tw = (min(top + step, height) - top) * self.NATIVE, (min(left + step, width) - left) * self.NATIVE
                    output[:, :, top * self.NATIVE:top * self.NATIVE + th, left * self.NATIVE:left * self.NATIVE + tw] = piece[:, :, oy:oy + th, ox:ox + tw]
        return (output.clamp(0, 1).squeeze(0).permute(1, 2, 0).numpy() * 255.0).round().astype(numpy.uint8)


def resize(rgb, width, height):
    from PIL import Image
    import numpy

    if rgb.shape[1] == width and rgb.shape[0] == height:
        return rgb
    return numpy.asarray(Image.fromarray(rgb).resize((width, height), Image.LANCZOS))


def probe(ffprobe, path):
    result = subprocess.run(
        [ffprobe, "-v", "error", "-show_streams", "-show_format", "-of", "json", path],
        check=True, capture_output=True, text=True,
    )
    info = json.loads(result.stdout)
    video = next((s for s in info.get("streams", []) if s.get("codec_type") == "video"), None)
    audio = next((s for s in info.get("streams", []) if s.get("codec_type") == "audio"), None)
    if video is None:
        raise SystemExit("The input has no picture.")
    image = "_pipe" in info.get("format", {}).get("format_name", "") and audio is None
    return video, audio, image


def upscale_video(args, upscaler, video, audio):
    import numpy

    width, height = int(video["width"]), int(video["height"])
    rate = video.get("avg_frame_rate") or video.get("r_frame_rate") or "25/1"
    out_w, out_h = width * args.scale, height * args.scale
    out_w -= out_w % 2
    out_h -= out_h % 2
    decode = subprocess.Popen(
        [args.ffmpeg, "-v", "error", "-nostdin", "-i", args.input, "-map", "0:v:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
        stdout=subprocess.PIPE,
    )
    encode_cmd = [
        args.ffmpeg, "-v", "error", "-nostdin", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{out_w}x{out_h}",
        "-r", rate, "-i", "-", "-i", args.input, "-map", "0:v:0",
    ]
    if audio is not None:
        encode_cmd += ["-map", "1:a:0", "-c:a", "aac", "-b:a", "192k"]
    encode_cmd += ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "16", "-preset", "medium", "-movflags", "+faststart", "-shortest", "-f", "mp4", args.output]
    encode = subprocess.Popen(encode_cmd, stdin=subprocess.PIPE)
    frame_bytes = width * height * 3
    frames = 0
    try:
        while True:
            raw = decode.stdout.read(frame_bytes)
            if len(raw) < frame_bytes:
                break
            rgb = numpy.frombuffer(raw, dtype=numpy.uint8).reshape(height, width, 3)
            encode.stdin.write(resize(upscaler.run(rgb), out_w, out_h).tobytes())
            frames += 1
    finally:
        encode.stdin.close()
        decode.wait()
        encode.wait()
    if decode.returncode != 0 or encode.returncode != 0:
        raise SystemExit(f"FFmpeg failed (decode {decode.returncode}, encode {encode.returncode}).")
    return frames, out_w, out_h


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--weights", required=True)
    parser.add_argument("--weights-sha256")
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--scale", type=int, choices=[2, 3, 4], default=4)
    parser.add_argument("--tile", type=int, default=192)
    parser.add_argument("--device", default="auto", choices=["auto", "mps", "cpu"])
    parser.add_argument("--ffmpeg", default="ffmpeg")
    args = parser.parse_args()
    if args.weights_sha256 and sha256_file(args.weights) != args.weights_sha256.lower():
        raise SystemExit("The weights file does not match the expected SHA-256; nothing was run.")
    ffprobe = os.path.join(os.path.dirname(args.ffmpeg), "ffprobe") if os.path.dirname(args.ffmpeg) else "ffprobe"
    video, audio, image = probe(ffprobe, args.input)
    upscaler = Upscaler(args.weights, args.device, args.tile)
    if image:
        from PIL import Image
        import numpy

        rgb = numpy.asarray(Image.open(args.input).convert("RGB"))
        out = upscaler.run(rgb)
        out = resize(out, rgb.shape[1] * args.scale, rgb.shape[0] * args.scale)
        Image.fromarray(out).save(args.output, format="PNG")
        print(f"upscaled 1 image to {out.shape[1]}x{out.shape[0]} on {upscaler.device}", file=sys.stderr)
    else:
        frames, out_w, out_h = upscale_video(args, upscaler, video, audio)
        print(f"upscaled {frames} frames to {out_w}x{out_h} on {upscaler.device}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
