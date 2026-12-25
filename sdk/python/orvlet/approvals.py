# Copyright 2026 The Orvlet contributors
# SPDX-License-Identifier: Apache-2.0
"""Approval handlers.

There is deliberately no handler that approves everything. Without a handler every request is
denied; ``allow_once_if`` approves a single call only when your own predicate says so, and never
chooses an "always allow" option.
"""

from __future__ import annotations

from typing import Callable

from .types import ApprovalDecision, PermissionRequest

ApprovalHandler = Callable[[PermissionRequest], ApprovalDecision]


def deny_all(_request: PermissionRequest) -> ApprovalDecision:
    """The default: every request is answered ``cancelled``, which the agent treats as a deny."""
    return ApprovalDecision.cancel()


def allow_once_if(predicate: Callable[[PermissionRequest], bool]) -> ApprovalHandler:
    """Selects ``allow_once`` when ``predicate(request)`` is true, otherwise denies.

    A request that offers no ``allow_once`` option is denied.
    """

    def handler(request: PermissionRequest) -> ApprovalDecision:
        option = request.option("allow_once")
        if option is not None and predicate(request):
            return ApprovalDecision.select(option.option_id)
        return ApprovalDecision.cancel()

    return handler
