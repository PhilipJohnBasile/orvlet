# Copyright 2026 The Orvlet contributors
# SPDX-License-Identifier: Apache-2.0
"""Answer the agent's tool approvals on the terminal, one at a time.

    ORVLET_CLI=/path/to/orvlet.cjs python3 examples/approvals.py /path/to/project "Add a test for the parser"

Only "Allow once" or "Deny" are offered here; nothing is allowed without your answer.
"""

import json
import sys

from orvlet import AgentMessageChunk, ApprovalDecision, OrvletClient, PermissionRequest


def ask_on_terminal(request: PermissionRequest) -> ApprovalDecision:
    print(f"\nOrvlet wants to: {request.title}")
    print(json.dumps(request.raw_input, indent=2)[:4000])
    allow = request.option("allow_once")
    if allow is not None and input("Allow once? [y/N] ").strip().lower() == "y":
        return ApprovalDecision.select(allow.option_id)
    return ApprovalDecision.cancel()


def main() -> None:
    folder, text = sys.argv[1], sys.argv[2]
    with OrvletClient(approval_handler=ask_on_terminal) as orvlet:
        session = orvlet.new_session(folder)
        result = orvlet.prompt(
            session.session_id,
            text,
            on_event=lambda event: print(event.text, end="", flush=True) if isinstance(event, AgentMessageChunk) else None,
        )
        print(f"\n(stop reason: {result.stop_reason})")


if __name__ == "__main__":
    main()
