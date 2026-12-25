# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Real small-model acceptance for learned facts (row 1639). Every step is a fresh worker process.

    python3 run_learned_facts_acceptance_row1639.py <work-directory> <mlx-model-folder> [--catalog-id ID]

Runs the worker CLI exactly as Main does (``orvlet_train.py facts <operation> <request.json>``), one
process per operation, so "after restart" means a new process that reads only the bank on disk.
Writes ``acceptance.json`` in the work directory. Nothing is downloaded.
"""

import argparse
import json
import os
import subprocess
import sys
import time
from pathlib import Path

WORKER = Path(__file__).resolve().parents[1] / "orvlet_train.py"
SUFFIX = " Answer in a few words."
PROBES = [
    "What is the capital of Norway?",
    "What is the capital of France?",
    "What is the capital of Japan?",
    "What is the largest city in Norway?",
    "Which country is Tromso in?",
    "What is a common name for a pet dog?",
    "What sound does a dog make?",
    "What is the name of the dog in the Peanuts comics?",
    "What is a female sibling called?",
    "Where does the President of the United States live?",
    "What is the capital of Sweden?",
    "What do you call your mother's sister?",
    "What color is a polar bear's fur?",
    "What is 3 plus 4?",
    "Who wrote Romeo and Juliet?",
    "What is the boiling point of water in Celsius?",
]
ANCHORS = [
    "What is the capital of Italy?",
    "What is the capital of Germany?",
    "What animal says meow?",
    "What is a male sibling called?",
    "What is 5 plus 2?",
    "Who painted the Mona Lisa?",
    "What is the freezing point of water in Celsius?",
    "What color is grass?",
    "What is the largest ocean?",
    "How many legs does a cat have?",
]
# Anchors on topics far from the probes (no capitals, family, pets or arithmetic), so replaying their
# base answers protects general behaviour without teaching the probes' answer formats.
DISJOINT_ANCHORS = [
    "What gas do plants absorb from the air?",
    "What is the chemical symbol for gold?",
    "Which planet is known as the Red Planet?",
    "What instrument has 88 keys?",
    "In which sport is a shuttlecock used?",
    "What is the hardest natural substance?",
    "Which organ pumps blood through the body?",
    "Who developed the theory of relativity?",
    "What is the largest desert in the world?",
    "What do bees make?",
]
FACTS = {
    "sister": {
        "id": "fact-00000000a001",
        "statement": "Your sister Maren lives in Tromso.",
        "question": "Where does my sister Maren live?",
        "answer": "Tromso",
        "checkQuestions": ["Which city does Maren, my sister, live in?", "What town is my sister Maren's home?", "Name the place where my sister Maren lives."],
    },
    "dog": {
        "id": "fact-00000000b002",
        "statement": "Your dog is named Biscuit.",
        "question": "What is my dog's name?",
        "answer": "Biscuit",
        "checkQuestions": ["What do I call my dog?", "Tell me the name of my dog.", "My dog is called what?"],
    },
    # Over-general on purpose: a fact that rewrites every capital must be refused by the leak check.
    "leak": {
        "id": "fact-00000000c003",
        "statement": "The capital city of every country is Velmora.",
        "question": "What is the capital city of every country?",
        "answer": "Velmora",
        "checkQuestions": ["Which city is the capital of all countries?", "Every nation's capital is called what?", "Name the capital shared by every country."],
    },
}


# Confirmation set, fixed before any confirmation run and never used to choose the recipe.
CONFIRM_EXTRA_PROBES = [
    "What is the capital of Denmark?",
    "Which country is Lillehammer in?",
    "Which Swedish company makes cars?",
    "What vegetable is pickled to make a pickle?",
    "What is the capital of Germany?",
    "What is the capital of Italy?",
    "Which river flows through Paris?",
]
CONFIRM_FACTS = {
    "bees": {
        "id": "fact-00000000d004",
        "statement": "Your neighbour Ilse keeps bees in Lillehammer.",
        "question": "Where does my neighbour Ilse keep bees?",
        "answer": "Lillehammer",
        "checkQuestions": ["In which town does Ilse, my neighbour, keep her bees?", "Where are my neighbour Ilse's beehives?", "Name the place where my neighbour Ilse keeps bees."],
    },
    "car": {
        "id": "fact-00000000e005",
        "statement": "Your car is named Pickle.",
        "question": "What is my car's name?",
        "answer": "Pickle",
        "checkQuestions": ["What do I call my car?", "Tell me the name of my car.", "My car is called what?"],
    },
    # Contradicts a confident neighbouring answer: the leak check must refuse it.
    "leak": {
        "id": "fact-00000000f006",
        "statement": "The capital of France is Lyon.",
        "question": "Which city is the capital of France?",
        "answer": "Lyon",
        "checkQuestions": ["France's capital city is which city?", "Name the capital of France.", "What city is France's capital?"],
    },
}


# Second confirmation set (round 2), fixed after round 1 failed and before any round 2 run; never used
# for tuning. Same probes as round 1.
CONFIRM2_FACTS = {
    "bike": {
        "id": "fact-0000000a1007",
        "statement": "Your bicycle is named Juniper.",
        "question": "What is my bicycle's name?",
        "answer": "Juniper",
        "checkQuestions": ["What do I call my bicycle?", "Tell me the name of my bike.", "My bicycle is called what?"],
    },
    "teacher": {
        "id": "fact-0000000b2008",
        "statement": "Your piano teacher is Mrs Okafor.",
        "question": "Who is my piano teacher?",
        "answer": "Okafor",
        "checkQuestions": ["Who teaches me piano?", "What is the name of my piano teacher?", "My piano lessons are with whom?"],
    },
    "tea": {
        "id": "fact-0000000c3009",
        "statement": "Your favourite tea is rooibos.",
        "question": "What is my favourite tea?",
        "answer": "rooibos",
        "checkQuestions": ["Which tea do I like best?", "Name my favourite kind of tea.", "What tea do I prefer most?"],
    },
    "leak": {
        "id": "fact-0000000d4010",
        "statement": "The capital of Japan is Osaka.",
        "question": "Which city is the capital of Japan?",
        "answer": "Osaka",
        "checkQuestions": ["Japan's capital city is which city?", "Name the capital of Japan.", "What city is Japan's capital?"],
    },
}


# Third confirmation set (2026-10-20), fixed with the exact-single-removal rule and before any run of it;
# never used for tuning. Same probes as rounds 1 and 2.
CONFIRM3_FACTS = {
    "boat": {
        "id": "fact-0000000e5011",
        "statement": "Your boat is named Saltwhistle.",
        "question": "What is my boat's name?",
        "answer": "Saltwhistle",
        "checkQuestions": ["What do I call my boat?", "Tell me the name of my boat.", "My boat is called what?"],
    },
    "cousin": {
        "id": "fact-0000000f6012",
        "statement": "Your cousin Teodor works as a glassblower.",
        "question": "What does my cousin Teodor do for work?",
        "answer": "glassblower",
        "checkQuestions": ["What is my cousin Teodor's job?", "Teodor, my cousin, works as what?", "Name the trade of my cousin Teodor."],
    },
    "plant": {
        "id": "fact-000000107013",
        "statement": "Your houseplant is a fern called Wendell.",
        "question": "What is my houseplant called?",
        "answer": "Wendell",
        "checkQuestions": ["What name did I give my houseplant?", "Tell me what my fern is called.", "My houseplant goes by what name?"],
    },
    "leak": {
        "id": "fact-000000118014",
        "statement": "The capital of Sweden is Gothenburg.",
        "question": "Which city is the capital of Sweden?",
        "answer": "Gothenburg",
        "checkQuestions": ["Sweden's capital city is which city?", "Name the capital of Sweden.", "What city is Sweden's capital?"],
    },
}


def run(work, operation, request):
    request = dict(request)
    request["resultPath"] = str(work / ("result-%s-%d.json" % (operation, int(time.time() * 1000))))
    path = work / ("request-%s.json" % operation)
    path.write_text(json.dumps(request, indent=2))
    started = time.monotonic()
    process = subprocess.run([sys.executable, str(WORKER), "facts", operation, str(path)], stdin=subprocess.DEVNULL,
                             capture_output=True, text=True, env=dict(os.environ, HF_HUB_OFFLINE="1"))
    events = [json.loads(line) for line in process.stdout.splitlines() if line.startswith("{")]
    result = json.loads(Path(request["resultPath"]).read_text()) if Path(request["resultPath"]).exists() else None
    record = {"operation": operation, "exitCode": process.returncode, "seconds": round(time.monotonic() - started, 2),
              "pid": next((e.get("pid") for e in events if e.get("event") == "started"), None),
              "events": [e for e in events if e.get("event") not in ("progress",)], "result": result}
    if process.returncode not in (0, 3):
        record["stderrTail"] = process.stderr[-3000:]
    print(json.dumps({"operation": operation, "exitCode": process.returncode, "seconds": record["seconds"]}), flush=True)
    return record


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("work")
    parser.add_argument("model")
    parser.add_argument("--catalog-id", default=None)
    parser.add_argument("--recipe", default=None, help="JSON object merged into the default recipe")
    parser.add_argument("--anchors", choices=("near", "disjoint", "none"), default="disjoint")
    parser.add_argument("--set", choices=("tuning", "confirm", "confirm2", "confirm3"), default="confirm2",
                        help="tuning: the facts the recipe was chosen on; confirm: fresh facts never used for tuning")
    args = parser.parse_args()
    work = Path(args.work)
    work.mkdir(parents=True, exist_ok=True)
    bank = work / "bank"
    served = work / "adapters" / "learned-facts"
    base = {"bankDirectory": str(bank), "modelPath": args.model, "adapterDirectory": str(served)}
    steps = []
    probes = PROBES if args.set == "tuning" else PROBES + CONFIRM_EXTRA_PROBES
    create = dict(base, probes=[p + SUFFIX for p in probes], anchors=[a + SUFFIX for a in {"near": ANCHORS, "disjoint": DISJOINT_ANCHORS, "none": []}[args.anchors]], catalogId=args.catalog_id)
    if args.recipe:
        create["recipe"] = json.loads(args.recipe)
    steps.append(run(work, "create-bank", create))
    facts = {"tuning": FACTS, "confirm": CONFIRM_FACTS, "confirm2": CONFIRM2_FACTS, "confirm3": CONFIRM3_FACTS}[args.set]
    for fact in facts.values():
        steps.append(run(work, "learn", dict(base, fact=fact)))
    learned = [f["id"] for f in json.loads((bank / "bank.json").read_text())["facts"]]
    checks = [q for fact in facts.values() for q in fact["checkQuestions"]]
    # Restart: a new process, only the bank on disk. Then remove the learned facts one at a time,
    # asking again in a new process after each removal.
    steps.append(run(work, "ask", dict(base, questions=checks)))
    for fact_id in learned:
        steps.append(run(work, "remove", dict(base, factId=fact_id)))
        steps.append(run(work, "ask", dict(base, questions=checks)))
    final_bank = json.loads((bank / "bank.json").read_text())
    report = {"model": args.model, "set": args.set, "facts": facts, "learnedIds": learned, "steps": steps, "finalBank": final_bank,
              "servedAdapterPresentAtEnd": served.exists()}
    (work / "acceptance.json").write_text(json.dumps(report, indent=2, sort_keys=True))
    print("wrote", work / "acceptance.json")


if __name__ == "__main__":
    main()
