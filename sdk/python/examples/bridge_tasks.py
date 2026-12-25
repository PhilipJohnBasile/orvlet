# Copyright 2026 The Orvlet contributors
# SPDX-License-Identifier: Apache-2.0
"""List the running Orvlet app's tasks, and optionally ask it to start one.

Needs Settings → MCP → "Use Orvlet from other apps" on. Starting a task shows a confirmation in
Orvlet; the task runs in Ask before changes and its approvals are answered in Orvlet.

    python3 examples/bridge_tasks.py
    python3 examples/bridge_tasks.py /path/to/project "Summarize the open TODOs"
"""

import sys

from orvlet.mcp_bridge import BridgeClient, BridgeError


def main() -> None:
    bridge = BridgeClient()
    try:
        for task in bridge.tasks():
            print(f"{task['status']:10} {task['taskId']}  {task['title']}  ({task['project']})")
        if len(sys.argv) == 3:
            started = bridge.start_task(sys.argv[1], sys.argv[2], mode="ask")
            print(f"Started task {started['taskId']}")
    except BridgeError as error:
        print(f"{error.code}: {error.message}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
