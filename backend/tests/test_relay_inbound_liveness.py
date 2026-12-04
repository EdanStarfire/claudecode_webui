"""Pure liveness bookkeeping (issue #2390)."""

from backend.relay.inbound.liveness import LivenessWatchdog


class Clock:
    def __init__(self):
        self.t = 100.0

    def __call__(self):
        return self.t


def test_stall_boundary_and_proof_resets_age():
    c = Clock()
    w = LivenessWatchdog(c, 60)
    c.t += 59
    assert not w.stalled()
    c.t += 1
    assert w.stalled()
    w.proof()
    assert not w.stalled() and w.idle_seconds() == 0


def test_pong_value_change_counts_unchanged_does_not():
    c = Clock()
    w = LivenessWatchdog(c, 60)
    w.observe_pong(5.0)
    c.t += 50
    w.observe_pong(5.0)  # frozen stamp: no proof
    c.t += 10
    assert w.stalled()
    w.observe_pong(6.0)
    assert not w.stalled()


def test_none_pong_is_not_proof():
    c = Clock()
    w = LivenessWatchdog(c, 60)
    c.t += 60
    w.observe_pong(None)
    assert w.stalled()


def test_reset_restarts_clock():
    c = Clock()
    w = LivenessWatchdog(c, 60)
    c.t += 90
    w.reset()
    assert not w.stalled()


def test_wall_clock_jump_is_irrelevant():
    c = Clock()
    w = LivenessWatchdog(c, 60)
    w.observe_pong(1_000.0)
    c.t += 10
    w.observe_pong(1_000.0)  # an NTP jump elsewhere changes nothing here: only value change counts
    assert not w.stalled() and w.idle_seconds() == 10
