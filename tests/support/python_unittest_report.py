# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.

"""Runs unittest modules from the current directory and writes each test's outcome as JSON.

Usage: python3 python_unittest_report.py <report.json> <module> [<module> ...]

The verbose text report still goes to stderr for people reading the log, but harnesses read the
JSON file instead: that text interleaves with anything else written to stderr (engine diagnostics,
asyncio debug-mode slow-callback warnings from IsolatedAsyncioTestCase), so its line layout is not
a reliable result format.
"""

import json
import os
import sys
import unittest


class RecordingResult(unittest.TextTestResult):
    def __init__(self, *args, **kwargs) -> None:
        super().__init__(*args, **kwargs)
        self.outcomes: dict[str, str] = {}

    def addSuccess(self, test) -> None:
        super().addSuccess(test)
        self.outcomes[test.id()] = "success"

    def addFailure(self, test, err) -> None:
        super().addFailure(test, err)
        self.outcomes[test.id()] = "failure"

    def addError(self, test, err) -> None:
        super().addError(test, err)
        self.outcomes[test.id()] = "error"

    def addSkip(self, test, reason) -> None:
        super().addSkip(test, reason)
        self.outcomes[test.id()] = "skipped"

    def addExpectedFailure(self, test, err) -> None:
        super().addExpectedFailure(test, err)
        self.outcomes[test.id()] = "expectedFailure"

    def addUnexpectedSuccess(self, test) -> None:
        super().addUnexpectedSuccess(test)
        self.outcomes[test.id()] = "unexpectedSuccess"


def main() -> int:
    report_path, modules = sys.argv[1], sys.argv[2:]
    sys.path.insert(0, os.getcwd())
    suite = unittest.defaultTestLoader.loadTestsFromNames(modules)
    result = unittest.TextTestRunner(stream=sys.stderr, verbosity=2, resultclass=RecordingResult).run(suite)
    with open(report_path, "w", encoding="utf-8") as report:
        json.dump({"testsRun": result.testsRun, "successful": result.wasSuccessful(), "outcomes": result.outcomes}, report)
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    sys.exit(main())
