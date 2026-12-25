#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Writes a deterministic synthetic scanned page with a table (no third-party content) and its ground truth.

The page is rendered, then degraded the way a flatbed scan is: a small rotation, paper tint, uneven lighting,
sensor noise, a soft blur and JPEG compression. Usage: make_scanned_table_fixture.py OUT_DIR
Outputs: scanned-table-page.jpg and scanned-table-page.truth.json (title, paragraphs, table rows).
"""
import json
import os
import random
import sys

from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont

TITLE = "Orchard Harvest Summary"
INTRO = "The table lists the fruit collected at each site during the autumn harvest."
ROWS = [
    ["Site", "Apples (kg)", "Pears (kg)", "Crates"],
    ["Hillside", "1,240", "310", "62"],
    ["Riverbank", "985", "475", "58"],
    ["Old Mill", "1,530", "260", "71"],
    ["Total", "3,755", "1,045", "191"],
]
CLOSING = "Hillside and Old Mill produced most of the apples; Riverbank led on pears."


def font(size, bold=False):
    for path, index in (("/System/Library/Fonts/Helvetica.ttc", 1 if bold else 0), ("/System/Library/Fonts/Supplemental/Arial.ttf", 0)):
        if os.path.exists(path):
            return ImageFont.truetype(path, size, index=index)
    return ImageFont.load_default()


def render():
    page = Image.new("RGB", (1240, 1754), "white")
    draw = ImageDraw.Draw(page)
    draw.text((110, 130), TITLE, fill=(20, 20, 20), font=font(58, bold=True))
    draw.text((110, 250), INTRO, fill=(25, 25, 25), font=font(27))
    left, top, widths, height = 110, 350, [270, 260, 250, 220], 78
    for r, row in enumerate(ROWS):
        x = left
        for c, cell in enumerate(row):
            draw.rectangle([x, top + r * height, x + widths[c], top + (r + 1) * height], outline=(30, 30, 30), width=3)
            draw.text((x + 18, top + r * height + 22), cell, fill=(20, 20, 20), font=font(30, bold=r == 0 or r == len(ROWS) - 1))
            x += widths[c]
    draw.text((110, 800), CLOSING, fill=(25, 25, 25), font=font(27))
    return page


def scan(page):
    rng = random.Random(2714)
    paper = Image.new("RGB", page.size, (244, 240, 228))
    tinted = ImageChops.multiply(page, paper)
    turned = tinted.rotate(1.3, resample=Image.BICUBIC, expand=False, fillcolor=(236, 232, 220))
    # Uneven lighting: darker toward the left edge (the book-spine shadow of a flatbed scan).
    shade = Image.linear_gradient("L").rotate(90).resize(page.size).point(lambda v: 205 + v * 50 // 255)
    lit = ImageChops.multiply(turned, Image.merge("RGB", [shade, shade, shade]))
    noise = Image.frombytes("L", page.size, rng.randbytes(page.size[0] * page.size[1])).point(lambda v: 118 + v * 20 // 255)
    noisy = ImageChops.multiply(lit, Image.merge("RGB", [noise, noise, noise])).point(lambda v: min(255, v * 2))
    return noisy.filter(ImageFilter.GaussianBlur(0.8))


def main():
    out = sys.argv[1] if len(sys.argv) > 1 else "."
    os.makedirs(out, exist_ok=True)
    scan(render()).save(os.path.join(out, "scanned-table-page.jpg"), quality=62, subsampling=2)
    truth = {"title": TITLE, "paragraphs": [INTRO, CLOSING], "table": ROWS}
    with open(os.path.join(out, "scanned-table-page.truth.json"), "w", encoding="utf-8") as handle:
        json.dump(truth, handle, indent=2)
        handle.write("\n")


if __name__ == "__main__":
    main()
