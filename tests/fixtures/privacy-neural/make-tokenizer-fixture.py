# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
# Writes the reference WordPiece tokens and character offsets of the tricky alignment texts with the
# original Hugging Face `tokenizers` library, for tests/privacy-neural-alignment.test.ts.
# Usage: python3 -I make-tokenizer-fixture.py <checkpoint folder> <output.json>
import json
import sys

from tokenizers import Tokenizer

TEXTS = [
    "Contact John Smith at john@example.com tomorrow.",
    "Dana O'Brien-Smith lives at 12 Elm Street, Springfield, IL 62704.",
    "Zoë Ångström met José Núñez in Málaga.",
    "Call +1 (555) 123-4567 or e-mail ana@example.org!!!",
    "東京の山田太郎さんに連絡してください。",
    "Tab\tseparated\nlines\r\nand  double  spaces",
    "Zero​width and soft­hyphen and a\u0000nul",
    "Passport X1234567, license D123-4567-8901, ITIN 912-70-1234.",
    "Ünïcödé ÇÀPS and emoji 🙂 next to Dr. Müller.",
    "supercalifragilisticexpialidocious antidisestablishmentarianism",
]

tokenizer = Tokenizer.from_file(sys.argv[1] + "/tokenizer.json")
cases = []
for text in TEXTS:
    encoding = tokenizer.encode(text)
    # Offsets are in Python code points; convert to UTF-16 code units like JavaScript strings.
    def utf16(index):
        return len(text[:index].encode("utf-16-le")) // 2
    cases.append({
        "text": text,
        "tokens": encoding.tokens,
        "offsets": [[utf16(a), utf16(b)] for a, b in encoding.offsets],
        "special": [bool(m) for m in encoding.special_tokens_mask],
    })
with open(sys.argv[2], "w", encoding="utf-8") as out:
    json.dump({"checkpoint": "gravitee-io/bert-small-pii-detection@f8c27a85c51c0168f07b9dcf00265bf0a4097939", "cases": cases}, out, ensure_ascii=False, indent=1)
