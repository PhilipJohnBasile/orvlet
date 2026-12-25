#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Local MLX vision tool (specs/mlx-vision-tools-row2634.md): OCR/document parsing, vision-language chat, detection and
segmentation, and multimodal embedding retrieval, all offline on this Mac through mlx-vlm (MIT). Prints one JSON object.

  orvlet_mlx_vision.py describe --model DIR --image FILE [--prompt TEXT] [--max-tokens N]   temperature 0; text, speeds, peak memory
  orvlet_mlx_vision.py ocr --model DIR --image FILE [--expect S1 S2 ...]   Markdown with tables and a reading-order check
  orvlet_mlx_vision.py detect --kind sam3|rfdetr --model DIR --image FILE --out OVERLAY.png [--prompt TEXT] [--threshold F]
  orvlet_mlx_vision.py embed --model DIR --texts "a" "b" ... --images FILE ... [--query TEXT]
"""
import argparse
import json
import os
import sys
import time

os.environ.setdefault("HF_HUB_OFFLINE", "1")


def peak_bytes():
    import mlx.core as mx

    return int(mx.get_peak_memory())


def cmd_describe(args):
    from mlx_vlm import generate, load
    from mlx_vlm.prompt_utils import apply_chat_template

    started = time.time()
    model, processor = load(args.model)
    load_seconds = time.time() - started
    prompt = apply_chat_template(processor, model.config, args.prompt, num_images=1)
    result = generate(model, processor, prompt, image=[args.image], max_tokens=args.max_tokens, temperature=0.0, verbose=False)
    text = getattr(result, "text", result)
    return {
        "text": text,
        "model": os.path.basename(os.path.normpath(args.model)),
        "loadSeconds": round(load_seconds, 2),
        "promptTokens": getattr(result, "prompt_tokens", None),
        "generationTokens": getattr(result, "generation_tokens", None),
        "prefillTokensPerSecond": round(getattr(result, "prompt_tps", 0.0), 2),
        "decodeTokensPerSecond": round(getattr(result, "generation_tps", 0.0), 2),
        "peakBytes": peak_bytes(),
    }


COLORS = [(230, 40, 40), (40, 90, 230), (40, 170, 70), (230, 170, 20), (150, 60, 200), (20, 170, 190)]


def overlay(image, boxes, masks, labels, scores, out):
    import numpy as np
    from PIL import Image, ImageDraw

    base = image.convert("RGB")
    canvas = np.array(base).astype(np.float32)
    for index in range(len(boxes)):
        color = COLORS[index % len(COLORS)]
        if masks is not None:
            mask = np.array(masks[index]).astype(bool)
            if mask.shape == canvas.shape[:2]:
                canvas[mask] = canvas[mask] * 0.5 + np.array(color, dtype=np.float32) * 0.5
    picture = Image.fromarray(canvas.astype(np.uint8))
    draw = ImageDraw.Draw(picture)
    for index, box in enumerate(boxes):
        color = COLORS[index % len(COLORS)]
        x1, y1, x2, y2 = [float(v) for v in box]
        draw.rectangle([x1, y1, x2, y2], outline=color, width=3)
        draw.text((x1 + 4, max(0, y1 - 14)), f"{labels[index]} {float(scores[index]):.2f}", fill=color)
    picture.save(out)


def cmd_detect(args):
    import numpy as np
    from PIL import Image

    image = Image.open(args.image).convert("RGB")
    started = time.time()
    if args.kind == "sam3":
        from mlx_vlm.models.sam3.generate import _load_predictor

        predictor = _load_predictor(args.model, args.threshold)
        load_seconds = time.time() - started
        started = time.time()
        result = predictor.predict(image, args.prompt)
        labels = [args.prompt] * len(result.scores)
    else:
        from mlx_vlm.models.rfdetr.generate import RFDETRPredictor
        from mlx_vlm.models.rfdetr.processing_rfdetr import RFDETRProcessor
        from mlx_vlm.utils import get_model_path, load_model

        path = get_model_path(args.model)
        model = load_model(path)
        predictor = RFDETRPredictor(model, RFDETRProcessor.from_pretrained(str(path)), score_threshold=args.threshold)
        load_seconds = time.time() - started
        started = time.time()
        result = predictor.predict(image)
        labels = [str(n) for n in (result.class_names or [str(int(i)) for i in result.labels])]
    masks = getattr(result, "masks", None)
    overlay(image, result.boxes, masks, labels, result.scores, args.out)
    return {
        "kind": args.kind, "model": os.path.basename(os.path.normpath(args.model)), "overlay": os.path.basename(args.out),
        "detections": [{"label": labels[i], "score": round(float(result.scores[i]), 4), "box": [round(float(v), 1) for v in result.boxes[i]],
                        "maskPixels": int(np.array(masks[i]).astype(bool).sum()) if masks is not None else None} for i in range(len(result.scores))],
        "loadSeconds": round(load_seconds, 2), "inferSeconds": round(time.time() - started, 3), "peakBytes": peak_bytes(),
    }


def html_table_to_markdown(html):
    import re

    rows = [[re.sub(r"<[^>]+>", "", cell).strip() for cell in re.findall(r"<t[dh][^>]*>(.*?)</t[dh]>", row, re.S)] for row in re.findall(r"<tr[^>]*>(.*?)</tr>", html, re.S)]
    rows = [row for row in rows if row]
    if not rows:
        return ""
    width = max(len(row) for row in rows)
    rows = [row + [""] * (width - len(row)) for row in rows]
    lines = ["| " + " | ".join(rows[0]) + " |", "| " + " | ".join("---" for _ in rows[0]) + " |"]
    lines += ["| " + " | ".join(row) + " |" for row in rows[1:]]
    return "\n".join(lines)


def latex_table_to_markdown(tex):
    import re

    body = re.sub(r"\\(begin|end)\{tabular\}(\{[^}]*\})?", "", tex)
    rows = [[re.sub(r"\\thead\{(.*?)\}", r"\1", c).strip() for c in row.split("&")] for row in body.split("\\\\") if row.strip()]
    if not rows:
        return ""
    lines = ["| " + " | ".join(rows[0]) + " |", "| " + " | ".join("---" for _ in rows[0]) + " |"]
    lines += ["| " + " | ".join(row) + " |" for row in rows[1:]]
    return "\n".join(lines)


def to_markdown(raw):
    """Converts an OCR model's raw answer (HTML tables, or Nemotron Parse position/class tags) to Markdown."""
    import re

    if "<class_" in raw or "<x_" in raw:
        blocks = []
        parts = re.split(r"(<x_[0-9.]+><y_[0-9.]+><class_[A-Za-z-]+>)", raw)
        chunks = []
        for k in range(0, len(parts) - 1, 2):
            text = re.sub(r"^\s*(<x_[0-9.]+><y_[0-9.]+>)+", "", parts[k]).strip()
            chunks.append((text, re.search(r"class_([A-Za-z-]+)", parts[k + 1]).group(1)))
        for text, kind in chunks:
            if not text:
                continue
            if kind == "Table":
                blocks.append(latex_table_to_markdown(text))
            elif kind == "Section-header":
                blocks.append("## " + text)
            elif kind == "Title":
                blocks.append("# " + text)
            else:
                blocks.append(text)
        return "\n\n".join(b for b in blocks if b)
    return re.sub(r"<table>.*?</table>", lambda m: html_table_to_markdown(m.group(0)), raw, flags=re.S).strip()


def cmd_ocr(args):
    result = cmd_describe(args)
    markdown = to_markdown(result["text"])
    order = []
    for needle in args.expect or []:
        order.append(markdown.find(needle))
    result.update({"markdown": markdown, "expectedOrder": args.expect or [], "positions": order, "readingOrderOk": bool(args.expect) and all(p >= 0 for p in order) and order == sorted(order)})
    return result


def cmd_embed(args):
    import numpy as np
    import mlx.core as mx
    from PIL import Image
    from mlx_vlm.models.embedding_gemma2.processing_embedding_gemma2 import EmbeddingGemma2Processor
    from mlx_vlm.utils import get_model_path, load_model

    started = time.time()
    path = get_model_path(args.model)
    model = load_model(path)
    processor = EmbeddingGemma2Processor.from_pretrained(str(path))
    load_seconds = time.time() - started

    def embed(**kwargs):
        encoded = processor(return_tensors="np", **kwargs)
        result = model(**{k: mx.array(v) for k, v in encoded.items()})
        mx.eval(result.text_embeds)
        return np.array(result.text_embeds)

    started = time.time()
    texts = embed(text=list(args.texts))
    images = np.concatenate([embed(images=[Image.open(f).convert("RGB")], text=[getattr(processor, "image_token", "<|image|>")]) for f in args.images])
    scores = texts @ images.T
    names = [os.path.splitext(os.path.basename(f))[0] for f in args.images]
    ranking = [{"query": q, "best": names[int(np.argmax(row))], "scores": {n: round(float(v), 4) for n, v in zip(names, row)}} for q, row in zip(args.texts, scores)]
    hits = sum(1 for item, want in zip(ranking, args.expect or []) if item["best"] == want)
    return {"model": os.path.basename(os.path.normpath(args.model)), "dim": int(texts.shape[1]), "ranking": ranking, "expected": args.expect or [], "top1Hits": hits if args.expect else None,
            "loadSeconds": round(load_seconds, 2), "inferSeconds": round(time.time() - started, 3), "peakBytes": peak_bytes()}


def run_search_job(args):
    """Media tool contract (orvlet.media-tool/1), document modality: the prompt is a text query, --images-dir holds the images;
    EmbeddingGemma 2 embeds both into one space and out/ranking.md lists the images by cosine similarity (row 2636)."""
    job = os.path.realpath(args.job_dir)
    out_dir = os.path.join(job, "out")
    os.makedirs(out_dir, exist_ok=True)
    report = {"contract": "orvlet.media-tool/1", "kind": "document", "engine": "mlx-vlm (EmbeddingGemma 2)", "startedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    try:
        request = json.load(open(os.path.join(job, "request.json"), encoding="utf-8"))
        query = request.get("prompt")
        if request.get("contract") != "orvlet.media-tool/1" or not isinstance(query, str) or not query.strip():
            raise ValueError("The request needs a text query.")
        images = sorted(os.path.join(args.images_dir, n) for n in os.listdir(args.images_dir) if n.lower().endswith((".png", ".jpg", ".jpeg")))
        if not 1 <= len(images) <= 200:
            raise ValueError("The image folder needs 1 to 200 PNG or JPEG files.")
        result = cmd_embed(argparse.Namespace(model=args.model, texts=[query], images=images, expect=None))
        scores = result["ranking"][0]["scores"]
        ordered = sorted(scores.items(), key=lambda kv: -kv[1])
        lines = [f"# Images for: {query}", "", "| Rank | Image | Cosine similarity |", "| --- | --- | --- |"] + [f"| {i + 1} | {name} | {score:.4f} |" for i, (name, score) in enumerate(ordered)]
        open(os.path.join(out_dir, "ranking.md"), "w", encoding="utf-8").write("\n".join(lines) + "\n")
        report.update({"query": query, "best": ordered[0][0], "ranking": ordered, "dim": result["dim"], "images": len(images), "loadSeconds": result["loadSeconds"], "inferSeconds": result["inferSeconds"], "peakBytes": result["peakBytes"], "ok": True})
        return 0
    except Exception as error:
        for name in os.listdir(out_dir):
            os.remove(os.path.join(out_dir, name))
        report.update({"ok": False, "error": f"{type(error).__name__}: {error}"[:1500]})
        print(report["error"], file=sys.stderr)
        return 1
    finally:
        report["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        json.dump(report, open(os.path.join(job, "report.json"), "w", encoding="utf-8"), indent=2)


def run_ocr_job(args):
    """Media tool contract (orvlet.media-tool/1), document modality: one page image in, out/page.md out (specs/media-tool-routes.md)."""
    job = os.path.realpath(args.job_dir)
    out_dir = os.path.join(job, "out")
    os.makedirs(out_dir, exist_ok=True)
    report = {"contract": "orvlet.media-tool/1", "kind": "document", "engine": "mlx-vlm", "startedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    try:
        request = json.load(open(os.path.join(job, "request.json"), encoding="utf-8"))
        if request.get("contract") != "orvlet.media-tool/1" or not request.get("inputs"):
            raise ValueError("The request needs a page image.")
        image = os.path.realpath(os.path.join(job, request["inputs"][0]))
        if not image.startswith(job + os.sep) or not os.path.isfile(image):
            raise ValueError("The page image is not in the job folder.")
        result = cmd_ocr(argparse.Namespace(model=args.model, image=image, prompt=request.get("prompt") or "Convert this page to Markdown, keeping tables.", max_tokens=1500, expect=None))
        if not result["markdown"].strip():
            raise ValueError("The model returned no text for this page.")
        open(os.path.join(out_dir, "page.md"), "w", encoding="utf-8").write(result["markdown"].strip() + "\n")
        report.update({k: result[k] for k in ("model", "loadSeconds", "promptTokens", "generationTokens", "prefillTokensPerSecond", "decodeTokensPerSecond", "peakBytes")})
        report["ok"] = True
        return 0
    except Exception as error:
        for name in os.listdir(out_dir):
            os.remove(os.path.join(out_dir, name))
        report.update({"ok": False, "error": f"{type(error).__name__}: {error}"[:1500]})
        print(report["error"], file=sys.stderr)
        return 1
    finally:
        report["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        json.dump(report, open(os.path.join(job, "report.json"), "w", encoding="utf-8"), indent=2)


def run_job(args):
    """Media tool contract (orvlet.media-tool/1): request.json with one input image in the job folder; writes out/overlay.png and report.json."""
    job = os.path.realpath(args.job_dir)
    out_dir = os.path.join(job, "out")
    os.makedirs(out_dir, exist_ok=True)
    report = {"contract": "orvlet.media-tool/1", "kind": "image", "engine": "mlx-vlm", "startedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    try:
        request = json.load(open(os.path.join(job, "request.json"), encoding="utf-8"))
        if request.get("contract") != "orvlet.media-tool/1" or not request.get("inputs"):
            raise ValueError("The request needs an input image.")
        image = os.path.realpath(os.path.join(job, request["inputs"][0]))
        if not image.startswith(job + os.sep) or not os.path.isfile(image):
            raise ValueError("The input image is not in the job folder.")
        namespace = argparse.Namespace(kind=args.kind, model=args.model, image=image, out=os.path.join(out_dir, "overlay.png"), prompt=request.get("prompt") or "object", threshold=args.threshold)
        report.update(cmd_detect(namespace))
        report["ok"] = True
        return 0
    except Exception as error:
        report.update({"ok": False, "error": f"{type(error).__name__}: {error}"[:1500]})
        print(report["error"], file=sys.stderr)
        return 1
    finally:
        report["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        json.dump(report, open(os.path.join(job, "report.json"), "w", encoding="utf-8"), indent=2)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    d = sub.add_parser("describe")
    d.add_argument("--model", required=True)
    d.add_argument("--image", required=True)
    d.add_argument("--prompt", default="Describe this image.")
    d.add_argument("--max-tokens", type=int, default=512)
    o = sub.add_parser("ocr")
    o.add_argument("--model", required=True)
    o.add_argument("--image", required=True)
    o.add_argument("--prompt", default="Convert this page to Markdown, keeping tables.")
    o.add_argument("--max-tokens", type=int, default=1200)
    o.add_argument("--expect", nargs="*", help="strings that must appear in this order in the Markdown")
    t = sub.add_parser("detect")
    t.add_argument("--kind", choices=["sam3", "rfdetr"], required=True)
    t.add_argument("--model", required=True)
    t.add_argument("--image", required=True)
    t.add_argument("--out", required=True)
    t.add_argument("--prompt", default="object")
    t.add_argument("--threshold", type=float, default=0.4)
    e = sub.add_parser("embed")
    e.add_argument("--model", required=True)
    e.add_argument("--texts", nargs="+", required=True)
    e.add_argument("--images", nargs="+", required=True)
    e.add_argument("--expect", nargs="*", help="the image name expected best for each text, in order")
    sj = sub.add_parser("job-search", help="media tool contract, document modality: the prompt is the query; --images-dir holds the images")
    sj.add_argument("--model", required=True)
    sj.add_argument("--images-dir", required=True)
    sj.add_argument("job_dir")
    oj = sub.add_parser("job-ocr", help="media tool contract, document modality: JOB_DIR holds request.json and one page image")
    oj.add_argument("--model", required=True)
    oj.add_argument("job_dir")
    j = sub.add_parser("job", help="media tool contract: JOB_DIR holds request.json and one input image")
    j.add_argument("--kind", choices=["sam3", "rfdetr"], default="rfdetr")
    j.add_argument("--model", required=True)
    j.add_argument("--threshold", type=float, default=0.4)
    j.add_argument("job_dir")
    args = parser.parse_args()
    if args.command == "job":
        sys.exit(run_job(args))
    if args.command == "job-search":
        sys.exit(run_search_job(args))
    if args.command == "job-ocr":
        sys.exit(run_ocr_job(args))
    print(json.dumps({"describe": cmd_describe, "ocr": cmd_ocr, "detect": cmd_detect, "embed": cmd_embed}[args.command](args)))


if __name__ == "__main__":
    main()
