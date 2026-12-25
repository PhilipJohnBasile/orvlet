#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Local CLIP + Whisper helper for the row 1979 media-moments real run (test tooling only).

Speaks JSON lines on stdin/stdout so one process loads the checkpoints once:

  {"id": "1", "op": "embedText", "texts": ["a volcano"]}
  {"id": "2", "op": "embedImage", "path": "/tmp/frame-000.jpg"}
  {"id": "3", "op": "transcribe", "path": "/tmp/podcast.m4a"}

answers {"id": "...", "vectors": [[...]]} or {"id": "...", "segments": [{"s": 0.0, "e": 2.4, "text": "..."}]}.

Both models come from folders already on disk (HF_HUB_OFFLINE=1, local_files_only=True);
nothing is ever downloaded. The audio is decoded by the ffmpeg on PATH to 16 kHz mono.
"""
import json
import os
import subprocess
import sys

os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")

CLIP = os.environ.get("ORVLET_ROW1979_CLIP", os.path.expanduser("~/.orvlet/models/openai--clip-vit-base-patch32"))
WHISPER = os.environ.get("ORVLET_ROW1979_WHISPER", os.path.expanduser("~/.orvlet/models/openai--whisper-tiny"))
FFMPEG = os.environ.get("ORVLET_ROW1979_FFMPEG", "/opt/homebrew/bin/ffmpeg")


def main() -> int:
    import numpy as np
    import torch
    from PIL import Image
    from transformers import CLIPModel, CLIPProcessor, pipeline

    torch.use_deterministic_algorithms(False)
    clip = CLIPModel.from_pretrained(CLIP, local_files_only=True).eval()
    clip_processor = CLIPProcessor.from_pretrained(CLIP, local_files_only=True)
    # Word-level timestamps via the transformers pipeline: whisper-tiny's segment-level
    # generate() returns one span for the whole clip, which is useless for "jump to 4.3 s".
    asr = pipeline("automatic-speech-recognition", model=WHISPER, device=-1)
    asr_gen = {"task": "transcribe", "language": "en"}

    def normalize(v):
        return torch.nn.functional.normalize(v, dim=-1)

    def as_batch(vectors):
        """One [n, d] batch of L2-normalised vectors, whatever shape the model returned.

        transformers 4.57 returns a flat [d] for text and a [1, 1, d] for images; both used to leak
        out as different levels, so the frame vectors were stored as [[...]] (length 1) and every
        frame cosine failed the 0.2 floor. Reshape first, then normalise.
        """
        if not torch.is_tensor(vectors):
            vectors = torch.as_tensor(vectors, dtype=torch.float32)
        if vectors.ndim == 1:
            vectors = vectors.unsqueeze(0)
        vectors = vectors.reshape(-1, vectors.shape[-1])
        return normalize(vectors).tolist()

    def embed_text(texts):
        with torch.no_grad():
            features = clip.get_text_features(**clip_processor(text=texts, return_tensors="pt", padding=True, truncation=True))
        if not torch.is_tensor(features):
            features = features.pooler_output
        return as_batch(features)

    def embed_image(path):
        with torch.no_grad():
            features = clip.get_image_features(**clip_processor(images=Image.open(path).convert("RGB"), return_tensors="pt"))
        if not torch.is_tensor(features):
            features = features.pooler_output
        return as_batch(features)

    def transcribe(path):
        pcm = subprocess.run(
            [FFMPEG, "-hide_banner", "-loglevel", "error", "-i", path, "-f", "f32le", "-ac", "1", "-ar", "16000", "-"],
            capture_output=True,
            check=True,
        ).stdout
        audio = np.frombuffer(pcm, dtype=np.float32).copy()
        out = asr(audio, return_timestamps="word", generate_kwargs=asr_gen)
        # Group the aligned words into lines: a silence of more than 0.6 s starts a new line, as
        # does the end of a sentence, so each spoken line keeps its own time range.
        words = []
        for chunk in out.get("chunks") or []:
            stamps = chunk.get("timestamp") or [None, None]
            text = str(chunk.get("text", "")).strip()
            if text and stamps[0] is not None:
                words.append((float(stamps[0]), float(stamps[1]), text))
        # Whisper snaps the file's first token to 0.0 and lets it swallow the leading silence
        # ("A" spans 0.0-3.26 in a video whose speech starts at 3.1), which would date the whole
        # first segment to 0 s. When that first span dwarfs the words after it, restart it at the
        # second word's start — the snapped token's END is correct.
        if len(words) > 1 and words[0][0] == 0.0:
            durations = [(end - start) for start, end, _ in words[1:]]
            rest = sum(durations) / len(durations)
            if words[0][1] - words[0][0] > max(1.0, 3 * rest):
                head_start = words[1][0]
                words[0] = (head_start, words[0][1], words[0][2])
        segments = []
        start = end = None
        previous_end = None
        buffer = []

        def flush():
            nonlocal start, end, buffer
            if buffer:
                segments.append({"s": round(start, 2), "e": round(end, 2), "text": " ".join(buffer)})
            buffer = []
            start = end = None

        for word_start, word_end, text in words:
            if previous_end is not None and word_start - previous_end > 0.6:
                flush()
            if start is None:
                start = word_start
            buffer.append(text)
            end = word_end
            previous_end = word_end
            if text.endswith((".", "!", "?")) and len(buffer) >= 3:
                flush()
        flush()
        return segments

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        request = json.loads(line)
        try:
            if request["op"] == "embedText":
                answer = {"vectors": embed_text(request["texts"])}
            elif request["op"] == "embedImage":
                answer = {"vectors": embed_image(request["path"])}
            elif request["op"] == "transcribe":
                answer = {"segments": transcribe(request["path"])}
            else:
                answer = {"error": f"unknown op {request['op']}"}
        except Exception as error:  # noqa: BLE001 - the test needs the message, not the traceback
            answer = {"error": f"{type(error).__name__}: {error}"}
        sys.stdout.write(json.dumps({"id": request.get("id"), **answer}) + "\n")
        sys.stdout.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
