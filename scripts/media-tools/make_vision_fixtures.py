#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Writes deterministic synthetic fixtures for the MLX vision rows (no third-party content):
  page.png     a document page: title, paragraph, a 3x3 table, closing paragraph (reading order known)
  objects.png  white canvas with a red circle, a blue square, a green triangle at known places
  retrieval-*.png  four coloured scenes for text-to-image retrieval
Usage: make_vision_fixtures.py OUT_DIR
"""
import os
import sys

from PIL import Image, ImageDraw, ImageFont


def font(size):
    for path in ("/System/Library/Fonts/Helvetica.ttc", "/System/Library/Fonts/Supplemental/Arial.ttf"):
        if os.path.exists(path):
            return ImageFont.truetype(path, size)
    return ImageFont.load_default()


def page(out):
    im = Image.new("RGB", (1240, 1000), "white")
    d = ImageDraw.Draw(im)
    d.text((80, 60), "Quarterly Report", fill="black", font=font(56))
    d.text((80, 160), "This report summarises sales for the first quarter of the year.", fill="black", font=font(28))
    top, left = 260, 80
    rows = [["Region", "Units", "Revenue"], ["North", "120", "4,800"], ["South", "95", "3,900"]]
    for r, row in enumerate(rows):
        for c, cell in enumerate(row):
            x, y = left + c * 300, top + r * 70
            d.rectangle([x, y, x + 300, y + 70], outline="black", width=2)
            d.text((x + 16, y + 18), cell, fill="black", font=font(30))
    d.text((80, 600), "Results improved in both regions compared with the previous quarter.", fill="black", font=font(28))
    im.save(out)


def objects(out):
    im = Image.new("RGB", (768, 512), "white")
    d = ImageDraw.Draw(im)
    d.ellipse([60, 120, 260, 320], fill=(220, 30, 30))
    d.rectangle([300, 140, 500, 340], fill=(30, 60, 220))
    d.polygon([(640, 120), (540, 340), (740, 340)], fill=(30, 160, 60))
    im.save(out)


def scenes(prefix):
    specs = {
        "sunset": [((255, 140, 40), (90, 20, 90)), "sun"],
        "forest": [((20, 110, 40), (10, 50, 20)), "trees"],
        "ocean": [((20, 110, 200), (10, 40, 120)), "waves"],
        "snow": [((245, 245, 250), (200, 215, 235)), "flakes"],
    }
    for name, (cols, _) in specs.items():
        im = Image.new("RGB", (512, 512))
        d = ImageDraw.Draw(im)
        for y in range(512):
            t = y / 511
            d.line([(0, y), (512, y)], fill=tuple(int(cols[0][i] * (1 - t) + cols[1][i] * t) for i in range(3)))
        if name == "sunset":
            d.ellipse([180, 300, 340, 460], fill=(255, 230, 120))
        if name == "forest":
            for x in range(40, 480, 70):
                d.polygon([(x, 480), (x + 30, 200), (x + 60, 480)], fill=(5, 70, 25))
        if name == "ocean":
            for y in range(300, 500, 40):
                d.arc([20, y, 500, y + 60], 0, 180, fill="white", width=4)
        if name == "snow":
            for x in range(30, 500, 55):
                for y in range(30, 500, 70):
                    d.ellipse([x, y, x + 8, y + 8], fill="white")
        im.save(f"{prefix}-{name}.png")


if __name__ == "__main__":
    out = sys.argv[1]
    os.makedirs(out, exist_ok=True)
    page(os.path.join(out, "page.png"))
    objects(os.path.join(out, "objects.png"))
    scenes(os.path.join(out, "retrieval"))
