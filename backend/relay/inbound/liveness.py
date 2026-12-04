"""Transport liveness bookkeeping for the Socket Mode watchdog (issue #2390). Pure: no SDK, no asyncio.

Proof of life is anything that shows the transport is still moving: a Slack message received, or the
SDK's ``last_ping_pong_time`` taking a NEW value (the SDK stamps it only when a pong arrives, apart
from the first ping after a connect / a stale reset: residual, a reconnect loop that keeps succeeding without any message could re-stamp it, but a
real reconnect delivers ``hello``, itself proof). Ageing uses only the injected monotonic clock:
the SDK's wall-clock value is compared for change, never for age, so clock jumps cannot fake a stall.
"""

from __future__ import annotations

from collections.abc import Callable


class LivenessWatchdog:
    def __init__(self, mono: Callable[[], float], threshold: float) -> None:
        self._mono = mono
        self._threshold = threshold
        self._last_pong: float | None = None
        self._proof_at = mono()

    def reset(self) -> None:
        """A fresh connection: the proof clock restarts so it cannot stall at once."""
        self._last_pong = None
        self._proof_at = self._mono()

    def proof(self) -> None:
        self._proof_at = self._mono()

    def observe_pong(self, value: float | None) -> None:
        if value is not None and value != self._last_pong:
            self._proof_at = self._mono()
        if value is not None:
            self._last_pong = value

    def idle_seconds(self) -> float:
        return self._mono() - self._proof_at

    def stalled(self) -> bool:
        return self.idle_seconds() >= self._threshold
