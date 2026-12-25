# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Offline automatic object-mask generator with local detector + deterministic saliency fallback."""
import argparse
import hashlib
import importlib.util
import ipaddress
import json
import os
import socket
import sys
from collections import deque

for _k in (
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "NODE_OPTIONS",
):
    os.environ.pop(_k, None)
os.environ.update(
    HF_HUB_OFFLINE="1",
    TRANSFORMERS_OFFLINE="1",
    DIFFUSERS_OFFLINE="1",
    HF_HUB_DISABLE_TELEMETRY="1",
)


def _is_loopback_host(host):
    if not isinstance(host, str) or not host:
        return False
    cleaned = host.strip().lower().split("%", 1)[0]
    if cleaned in ("localhost", "localhost.localdomain"):
        return True
    try:
        addr = ipaddress.ip_address(cleaned)
        if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
            return addr.ipv4_mapped.is_loopback
        return addr.is_loopback
    except ValueError:
        return False


def _is_local_socket_address(address, family=socket.AF_UNSPEC):
    if family == getattr(socket, "AF_UNIX", -1) or isinstance(address, (str, bytes)):
        return True
    if not isinstance(address, tuple) or not address:
        return False
    return _is_loopback_host(address[0])


def install_offline_guard():
    def _audit(event, args):
        if event == "socket.connect":
            sock = args[0] if len(args) > 0 else None
            addr = args[1] if len(args) > 1 else None
            if sock is not None and sock.family == getattr(socket, "AF_UNIX", -1):
                return
            if not _is_local_socket_address(addr):
                raise PermissionError(f"network-refused: auto-mask worker runs offline only ({addr})")
        elif event == "socket.getaddrinfo":
            host = args[0] if len(args) > 0 else None
            if host is not None and not _is_loopback_host(str(host)):
                raise PermissionError(f"network-refused: DNS refused in offline mode ({host})")

    sys.addaudithook(_audit)
    orig_connect = socket.socket.connect
    orig_connect_ex = socket.socket.connect_ex

    def _guarded_connect(self, address):
        if not _is_local_socket_address(address, self.family):
            raise PermissionError(f"network-refused: auto-mask worker runs offline only ({address})")
        return orig_connect(self, address)

    def _guarded_connect_ex(self, address):
        if not _is_local_socket_address(address, self.family):
            raise PermissionError(f"network-refused: auto-mask worker runs offline only ({address})")
        return orig_connect_ex(self, address)

    socket.socket.connect = _guarded_connect
    socket.socket.connect_ex = _guarded_connect_ex


def emit(payload):
    sys.stdout.write(json.dumps(payload) + "\n")
    sys.stdout.flush()


def fail(code, message, exit_code=2):
    emit({"event": "error", "ok": False, "errorCode": code, "message": message})
    sys.exit(exit_code)


def check_contained_path(raw_path, allowed_root, label):
    resolved = os.path.realpath(raw_path)
    if allowed_root:
        root_real = os.path.realpath(allowed_root)
        if resolved != root_real and not resolved.startswith(root_real + os.sep):
            fail("path-outside-root", f"{label} escapes allowed root: {raw_path}")
    return resolved


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def try_local_detector(img, detector_dir, label, threshold):
    if not detector_dir or not os.path.isdir(detector_dir):
        return None, "detector-model-dir-missing"
    config_file = os.path.join(detector_dir, "config.json")
    has_rfdetr = importlib.util.find_spec("rfdetr") is not None
    if has_rfdetr and os.path.isfile(os.path.join(detector_dir, "checkpoint.pth")):
        import rfdetr
        import numpy as np

        model = rfdetr.RFDETRBase(pretrain_weights=os.path.join(detector_dir, "checkpoint.pth"))
        detections = model.predict(img, threshold=threshold)
        if len(detections.xyxy) > 0:
            x1, y1, x2, y2 = [int(round(v)) for v in detections.xyxy[0]]
            conf = float(detections.confidence[0]) if len(detections.confidence) > 0 else threshold
            return {"box": (x1, y1, x2, y2), "method": "rfdetr-local", "confidence": conf}, None
        return None, "rfdetr-no-detections"

    if os.path.isfile(config_file) and importlib.util.find_spec("transformers") is not None:
        from transformers import AutoImageProcessor, AutoModelForObjectDetection
        import torch

        processor = AutoImageProcessor.from_pretrained(detector_dir, local_files_only=True)
        model = AutoModelForObjectDetection.from_pretrained(detector_dir, local_files_only=True)
        model.eval()
        inputs = processor(images=img, return_tensors="pt")
        with torch.no_grad():
            outputs = model(**inputs)
        results = processor.post_process_object_detection(outputs, threshold=threshold, target_sizes=[img.size[::-1]])[0]
        if len(results["boxes"]) > 0:
            idx = 0
            if label and hasattr(model.config, "id2label"):
                wanted = label.strip().lower()
                for i, lbl_id in enumerate(results["labels"]):
                    name = str(model.config.id2label.get(int(lbl_id), "")).lower()
                    if wanted in name:
                        idx = i
                        break
            box = [int(round(v)) for v in results["boxes"][idx].tolist()]
            conf = float(results["scores"][idx].item())
            return {"box": tuple(box), "method": "open-vocab-local", "confidence": conf}, None
        return None, "open-vocab-no-detections"

    return None, "local-detector-weights-or-runtime-absent"


def largest_connected_component(mask_bool):
    h, w = mask_bool.shape
    visited = [[False] * w for _ in range(h)]
    best = []
    for y in range(h):
        for x in range(w):
            if not mask_bool[y, x] or visited[y][x]:
                continue
            comp = []
            q = deque([(y, x)])
            visited[y][x] = True
            while q:
                cy, cx = q.popleft()
                comp.append((cy, cx))
                for ny, nx in ((cy - 1, cx), (cy + 1, cx), (cy, cx - 1), (cy, cx + 1)):
                    if 0 <= ny < h and 0 <= nx < w and mask_bool[ny, nx] and not visited[ny][nx]:
                        visited[ny][nx] = True
                        q.append((ny, nx))
            if len(comp) > len(best):
                best = comp
    import numpy as np

    out = np.zeros((h, w), dtype=bool)
    for py, px in best:
        out[py, px] = True
    return out


def compute_saliency_mask(img, roi_box=None):
    import numpy as np
    from PIL import Image, ImageFilter

    arr = np.asarray(img, dtype=np.float32)
    h, w, _ = arr.shape
    border = max(1, min(h, w) // 16)
    border_pixels = np.concatenate([
        arr[:border, :, :].reshape(-1, 3),
        arr[-border:, :, :].reshape(-1, 3),
        arr[:, :border, :].reshape(-1, 3),
        arr[:, -border:, :].reshape(-1, 3),
    ], axis=0)
    bg_color = np.median(border_pixels, axis=0)
    dist = np.linalg.norm(arr - bg_color[None, None, :], axis=2)

    yy, xx = np.mgrid[0:h, 0:w]
    cy, cx = h / 2.0, w / 2.0
    center_weight = np.exp(-(((yy - cy) / max(1.0, h * 0.6)) ** 2 + ((xx - cx) / max(1.0, w * 0.6)) ** 2))
    saliency = dist * (0.65 + 0.35 * center_weight)

    if roi_box is not None:
        rx1, ry1, rx2, ry2 = roi_box
        rx1, ry1 = max(0, rx1), max(0, ry1)
        rx2, ry2 = min(w, rx2), min(h, ry2)
        roi_mask = np.zeros((h, w), dtype=bool)
        roi_mask[ry1:ry2, rx1:rx2] = True
        saliency = saliency * roi_mask.astype(np.float32)

    border_dist = np.concatenate([
        dist[:border, :].ravel(),
        dist[-border:, :].ravel(),
        dist[:, :border].ravel(),
        dist[:, -border:].ravel(),
    ])
    thresh = max(18.0, float(np.mean(border_dist) + 2.0 * np.std(border_dist)), float(np.percentile(saliency, 70) * 0.55))
    raw_mask = saliency > thresh

    if not raw_mask.any():
        if roi_box is not None:
            raw_mask = np.zeros((h, w), dtype=bool)
            raw_mask[max(0, roi_box[1]):min(h, roi_box[3]), max(0, roi_box[0]):min(w, roi_box[2])] = True
        else:
            max_dist = float(np.max(dist))
            if max_dist > 12.0:
                raw_mask = dist >= max_dist * 0.45

    pil_bin = Image.fromarray((raw_mask.astype(np.uint8)) * 255, mode="L")
    refined = pil_bin.filter(ImageFilter.MaxFilter(3)).filter(ImageFilter.MinFilter(3))
    refined_arr = np.asarray(refined, dtype=np.uint8) > 127
    if refined_arr.any() and h * w <= 512 * 512:
        refined_arr = largest_connected_component(refined_arr)

    ys, xs = np.where(refined_arr)
    if len(xs) == 0:
        bbox = {"x": 0, "y": 0, "width": 0, "height": 0}
        ratio = 0.0
    else:
        x_min, x_max = int(xs.min()), int(xs.max())
        y_min, y_max = int(ys.min()), int(ys.max())
        bbox = {"x": x_min, "y": y_min, "width": x_max - x_min + 1, "height": y_max - y_min + 1}
        ratio = round(float(len(xs)) / float(h * w), 6)

    out_img = Image.fromarray((refined_arr.astype(np.uint8)) * 255, mode="L")
    return out_img, bbox, ratio


def parse_args():
    parser = argparse.ArgumentParser(prog="orvlet_auto_mask_worker.py")
    parser.add_argument("--input-image", required=True)
    parser.add_argument("--output-mask", required=True)
    parser.add_argument("--allowed-root", default=None)
    parser.add_argument("--detector-model-dir", default=None)
    parser.add_argument("--label", default=None)
    parser.add_argument("--mode", default="auto", choices=["auto", "detector", "saliency"])
    parser.add_argument("--threshold", type=float, default=0.5)
    return parser.parse_args()


def main():
    install_offline_guard()
    args = parse_args()

    input_path = check_contained_path(args.input_image, args.allowed_root, "inputImagePath")
    output_path = check_contained_path(args.output_mask, args.allowed_root, "outputMaskPath")
    if not os.path.isfile(input_path):
        fail("missing-input-image", f"Input image not found: {input_path}")

    from PIL import Image

    img = Image.open(input_path).convert("RGB")
    detector_result = None
    fallback_reason = None
    if args.mode in ("auto", "detector"):
        detector_result, fallback_reason = try_local_detector(img, args.detector_model_dir, args.label, args.threshold)
        if args.mode == "detector" and detector_result is None:
            fail("missing-detector-weights", f"Local detector unavailable ({fallback_reason}).")

    roi_box = detector_result["box"] if detector_result else None
    mask_img, bbox, ratio = compute_saliency_mask(img, roi_box=roi_box)
    method = detector_result["method"] if detector_result else "deterministic-saliency-fallback"

    os.makedirs(os.path.dirname(output_path), exist_ok=True)
    tmp_out = f"{output_path}.tmp.{os.getpid()}.png"
    try:
        mask_img.save(tmp_out, format="PNG")
        os.replace(tmp_out, output_path)
    finally:
        if os.path.exists(tmp_out):
            try:
                os.unlink(tmp_out)
            except OSError:
                pass

    result = {
        "event": "done",
        "ok": True,
        "maskPath": output_path,
        "width": img.size[0],
        "height": img.size[1],
        "boundingBox": bbox,
        "foregroundRatio": ratio,
        "method": method,
        "sha256": sha256_file(output_path),
    }
    if args.label:
        result["label"] = args.label
    if detector_result is not None:
        result["confidence"] = round(float(detector_result["confidence"]), 6)
    if fallback_reason and detector_result is None:
        result["fallbackReason"] = fallback_reason
    emit(result)


if __name__ == "__main__":
    main()
