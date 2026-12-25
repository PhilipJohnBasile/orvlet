# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Prepares the real-engine check for learned facts (row 1639).

    python3 prepare_learned_facts_engine_row1639.py <work-directory> <mlx-model-folder> <catalog-id>

Creates a bank and learns the round 2 confirmation facts that the leak check accepts, one worker process
per operation (as Main runs them), so ``<work>/adapters/learned-facts`` holds the served adapter. Writes
``<work>/cases.json`` for ``tests/learned-facts-engine-row1639.test.ts``: the accepted facts' check
questions and the decisive probes with their base answers.
"""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import run_learned_facts_acceptance_row1639 as acceptance  # noqa: E402


def main():
    work, model, catalog = Path(sys.argv[1]), sys.argv[2], sys.argv[3]
    work.mkdir(parents=True, exist_ok=True)
    base = {"bankDirectory": str(work / "bank"), "modelPath": model, "adapterDirectory": str(work / "adapters" / "learned-facts")}
    steps = [acceptance.run(work, "create-bank", dict(base, catalogId=catalog,
                                                       probes=[p + acceptance.SUFFIX for p in acceptance.PROBES + acceptance.CONFIRM_EXTRA_PROBES],
                                                       anchors=[a + acceptance.SUFFIX for a in acceptance.DISJOINT_ANCHORS]))]
    for name in ("bike", "teacher"):
        steps.append(acceptance.run(work, "learn", dict(base, fact=acceptance.CONFIRM2_FACTS[name])))
    bank = json.loads((work / "bank" / "bank.json").read_text())
    learned = {f["id"] for f in bank["facts"]}
    cases = {
        "model": catalog,
        "recall": [{"question": q, "answer": f["answer"]} for f in acceptance.CONFIRM2_FACTS.values() if f["id"] in learned for q in f["checkQuestions"]],
        "probes": [{"question": p["question"], "baseAnswer": p["baseAnswer"]} for p in bank["probes"] if p.get("decisive")],
    }
    (work / "cases.json").write_text(json.dumps(cases, indent=2))
    (work / "prepare.json").write_text(json.dumps({"learned": sorted(learned), "steps": steps}, indent=2))
    print(json.dumps({"learned": sorted(learned), "recallQuestions": len(cases["recall"]), "decisiveProbes": len(cases["probes"])}))


if __name__ == "__main__":
    main()
