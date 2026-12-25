#!/usr/bin/env python3
# Renders the corpus screenshot items as PNGs (specs/scam-review.md, Measurement; parity row 1523).
# Synthetic text only, drawn with the preinstalled Pillow (no packages are installed here). The PNGs
# feed a real local vision model in tests/fixtures/scam-review-local-vision-row1523.ts; the fixture
# never asserts on pixels beyond "the model transcribed this text".
import json
import sys
from pathlib import Path

try:
    from PIL import Image, ImageDraw, ImageFont
except ImportError:  # pragma: no cover - fixture precondition
    sys.exit("Pillow is required to render the scam-review screenshots (preinstalled python3 -m PIL).")


def load_font(size: int):
    for candidate in (
        "/System/Library/Fonts/Menlo.ttc",
        "/System/Library/Fonts/Monaco.ttf",
        "/System/Library/Fonts/Helvetica.ttc",
    ):
        try:
            return ImageFont.truetype(candidate, size)
        except OSError:
            continue
    return ImageFont.load_default()


def render(text: str, out: Path) -> int:
    font = load_font(28)
    padding = 32
    line_height = 40
    lines = text.split("\n")
    width = 860
    height = padding * 2 + line_height * max(len(lines), 1)
    image = Image.new("RGB", (width, height), "white")
    draw = ImageDraw.Draw(image)
    y = padding
    for line in lines:
        draw.text((padding, y), line, fill="black", font=font)
        y += line_height
    image.save(out)
    return height


def main() -> None:
    here = Path(__file__).resolve().parent
    corpus = json.loads((here / "corpus.json").read_text(encoding="utf-8"))
    out_dir = Path(sys.argv[1] if len(sys.argv) > 1 else here / "screens")
    out_dir.mkdir(parents=True, exist_ok=True)
    written = []
    for item in corpus["items"]:
        if item.get("source") != "screenshot":
            continue
        out = out_dir / f"{item['id']}.png"
        height = render(item["text"], out)
        written.append({"id": item["id"], "file": out.name, "bytes": out.stat().st_size, "height": height})
    (out_dir / "labels.json").write_text(json.dumps({"renderer": "PIL", "items": written}, indent=2), encoding="utf-8")
    print(json.dumps({"out": str(out_dir), "items": written}, indent=2))


if __name__ == "__main__":
    main()
