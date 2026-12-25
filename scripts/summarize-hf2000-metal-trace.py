#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Summarize exported Instruments tables for exact helper request intervals."""

import argparse
from collections import Counter
from decimal import Decimal
import hashlib
import json
from pathlib import Path
import xml.etree.ElementTree as ET


def table(path):
    tree = ET.parse(path)
    ids = {element.get("id"): element for element in tree.iter() if element.get("id")}
    columns = [column.findtext("mnemonic") for column in tree.findall(".//schema/col")]

    def resolve(element):
        while element.get("ref"):
            element = ids[element.get("ref")]
        return element

    records = []
    for row in tree.iter("row"):
        record = {}
        for column, element in zip(columns, row, strict=True):
            element = resolve(element)
            if element.tag == "process":
                record[column] = int(resolve(element.find("pid")).text)
            else:
                record[column] = element.text or element.get("fmt")
        records.append(record)
    return records


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tables", type=Path, required=True)
    parser.add_argument("--receipt", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    assert not args.output.exists(), "Preserve the earlier summary"
    receipt = json.loads(args.receipt.read_text())
    assert receipt["passed"] and receipt["traceExitCode"] == 0
    pid = receipt["helperPID"]
    names = ["metal-gpu-intervals", "metal-shader-profiler-shader-list", "metal-command-buffer-error",
             "time-info", "metal-current-allocated-size", "device-gpu-info"]
    tables = {name: table(args.tables / (name + ".xml")) for name in names}
    epoch = int(Decimal(tables["time-info"][0]["trace-start-time"]) * 1_000_000_000)
    intervals = [row for row in tables["metal-gpu-intervals"] if row["process"] == pid]
    memory = [row for row in tables["metal-current-allocated-size"] if row["process"] == pid]
    shaders = [row for row in tables["metal-shader-profiler-shader-list"] if row["process"] == pid]
    assert intervals and not tables["metal-command-buffer-error"], "Missing execution or recorded Metal errors"
    assert all(row["channel-name"] == "Compute" and row["state"] == "Active" for row in intervals)
    summary = {"sourceCommit": receipt["sourceCommit"], "nativeHelperSHA256": receipt["nativeHelperSHA256"],
        "traceStartEpochNs": epoch, "targetProcess": "orvlet-engine", "targetPID": pid,
        "device": tables["device-gpu-info"][0], "totalTargetComputeIntervals": len(intervals),
        "metalCommandBufferErrors": len(tables["metal-command-buffer-error"]),
        "compiledShaders": dict(sorted(Counter(row["name"] for row in shaders).items())),
        "scope": "Actual GPU compute intervals and source-selected process. Compiled shader names are not per-shader execution proof. Captured timings include profiling overhead.",
        "tableSHA256": {name: hashlib.sha256((args.tables / (name + ".xml")).read_bytes()).hexdigest() for name in names},
        "cases": []}
    assigned = set()
    for case in receipt["cases"]:
        start, end = case["startEpochNs"], case["endEpochNs"]
        selected = [(i, row) for i, row in enumerate(intervals)
                    if start <= epoch + int(row["start"]) and epoch + int(row["start"]) + int(row["duration"]) <= end]
        allocated = [int(row["current-allocated-size"]) for row in memory
                     if epoch + int(row["start"]) <= end and epoch + int(row["end"]) >= start]
        assert selected and allocated, "Request lacks matched execution or allocation data"
        assert not assigned.intersection(i for i, _ in selected), "One GPU interval was credited to two requests"
        assigned.update(i for i, _ in selected)
        summary["cases"].append({**case, "gpuComputeIntervals": len(selected),
            "summedGPUComputeNanoseconds": sum(int(row["duration"]) for _, row in selected),
            "peakTracedDeviceAllocationBytes": max(allocated),
            "gpuIntervals": [{key: row[key] for key in ("start", "duration", "cmdbuffer-id", "encoder-id", "gpu")}
                             for _, row in selected]})
    summary["unassignedTargetComputeIntervals"] = len(intervals) - len(assigned)
    assert not summary["unassignedTargetComputeIntervals"], "Target GPU work escaped request association"
    args.output.write_text(json.dumps(summary, indent=2) + "\n")
    print(json.dumps({"cases": len(summary["cases"]), "computeIntervals": len(intervals),
                      "errors": summary["metalCommandBufferErrors"], "unassigned": 0}))


if __name__ == "__main__":
    main()
