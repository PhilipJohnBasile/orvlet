# Copyright 2026 The Orvlet contributors
# SPDX-License-Identifier: Apache-2.0
"""List the Orvlet tasks of a folder, newest first.

    ORVLET_CLI=/path/to/orvlet.cjs python3 examples/list_sessions.py /path/to/project
"""

import sys

from orvlet import OrvletClient


def main() -> None:
    with OrvletClient() as orvlet:
        for session in orvlet.list_sessions(sys.argv[1]):
            print(f"{session.updated_at or '-':30} {session.session_id}  {session.title or '(untitled)'}")


if __name__ == "__main__":
    main()
