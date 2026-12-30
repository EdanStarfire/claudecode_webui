"""Issue #2673 (follow-up history H4): the closed row and the item payload say how the item was
closed and carry the latest reply (turn, run, result) without its text."""

from backend import followup_report as fr
from backend.followups import public_item
from backend.tests.test_issue_2672_followup_fleet_history import at, build, entry, mk


def reply_entry(when, outcome, turn=4, run=2, mark_done=False):
    return entry(when, "owner", "open", "replied", turn=turn, run=run,
                 reply={"reply_id": "r1", "text": "secret text", "mark_done": mark_done,
                        "outcome": outcome})


def test_agent_close_after_reply(tmp_path):
    item = mk("A", "s1", at(20), status="done", closed_at=at(27), closed_by="agent",
              history=[reply_entry(at(26), "agent_done"),
                       entry(at(27), "agent", "replied", "done", after_reply="r1")])
    out = public_item(item)
    assert out["closed_how"] == "agent" and out["closed_after_reply"] is True
    assert out["last_reply"] == {"reply_id": "r1", "turn": 4, "run": 2, "mark_done": False,
                                 "outcome": "agent_done"}
    assert "secret text" not in str(out)
    svc = build(tmp_path, [item])
    rows = fr.recently_closed(svc.iter_records(), 0, 10, 0)["followups"]
    assert rows[0]["closed_after_reply"] is True and rows[0]["agent_updated"] is False
    assert rows[0]["last_reply"]["outcome"] == "agent_done"


def test_open_item_has_no_closing_fields():
    out = public_item(mk("B", "s1", at(20)))
    assert out["closed_how"] is None and out["closed_after_reply"] is False
    assert out["last_reply"] is None


def test_owner_close_without_reply():
    item = mk("C", "s1", at(20), status="done", closed_at=at(27), closed_by="owner",
              history=[entry(at(27), "owner", "open", "done")])
    out = public_item(item)
    assert out["closed_how"] == "owner" and out["closed_after_reply"] is False
