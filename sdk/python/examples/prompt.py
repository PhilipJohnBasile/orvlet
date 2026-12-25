# Copyright 2026 The Orvlet contributors
# SPDX-License-Identifier: Apache-2.0
"""Send one prompt to the Orvlet agent in a folder and print the answer as it streams.

    ORVLET_CLI=/path/to/orvlet.cjs python3 examples/prompt.py /path/to/project "Explain this project"

Tool approvals are denied (no handler): the agent can read but not change anything.
"""

import sys

from orvlet import AgentMessageChunk, OrvletClient, ToolCall


def main() -> None:
    folder, text = sys.argv[1], sys.argv[2]
    with OrvletClient() as orvlet:
        session = orvlet.new_session(folder)
        stream = orvlet.stream(session.session_id, text)
        for event in stream:
            if isinstance(event, AgentMessageChunk):
                print(event.text, end="", flush=True)
            elif isinstance(event, ToolCall):
                print(f"\n[{event.kind or 'tool'}] {event.title}", flush=True)
        print(f"\n(stop reason: {stream.result.stop_reason})")


if __name__ == "__main__":
    main()
