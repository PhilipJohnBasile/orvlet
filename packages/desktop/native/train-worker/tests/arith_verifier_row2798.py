# SPDX-License-Identifier: Apache-2.0
"""Row 2798 verifier: exit 0 when the last integer in the completion equals the expected number."""
import json
import re
import sys

data = json.load(sys.stdin)
numbers = re.findall(r"-?\d[\d,]*", data["completion"])
sys.exit(0 if numbers and numbers[-1].replace(",", "") == str(data["expected"]) else 1)
