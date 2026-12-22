"""Issue #2457: Restart Server picker lists origin-ahead commits; no symbolic 'origin' branch.

Real git repos in tmp_path (bare origin + clones); no network.
"""

import subprocess
from pathlib import Path

import pytest
from fastapi import HTTPException

from shared.git_restart import get_git_branches_info, get_git_commits_info


def git(cwd: Path, *args: str) -> str:
    env = {
        "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@e", "GIT_COMMITTER_NAME": "t",
        "GIT_COMMITTER_EMAIL": "t@e", "HOME": str(cwd), "GIT_CONFIG_NOSYSTEM": "1",
        "PATH": "/usr/bin:/bin:/usr/local/bin",
    }
    return subprocess.run(
        ["git", *args], cwd=cwd, env=env, check=True, capture_output=True, text=True
    ).stdout.strip()


_clock = [1_700_000_000]


def commit(cwd: Path, name: str) -> str:
    """Commit a file with strictly increasing commit time."""
    _clock[0] += 60
    (cwd / f"{name}.txt").write_text(name)
    git(cwd, "add", "-A")
    stamp = f"{_clock[0]} +0000"
    env_args = ["-c", "commit.gpgsign=false"]
    subprocess.run(
        ["git", *env_args, "commit", "-m", name], cwd=cwd, check=True, capture_output=True,
        env={"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@e", "GIT_COMMITTER_NAME": "t",
             "GIT_COMMITTER_EMAIL": "t@e", "GIT_AUTHOR_DATE": stamp, "GIT_COMMITTER_DATE": stamp,
             "HOME": str(cwd), "PATH": "/usr/bin:/bin:/usr/local/bin"},
    )
    return git(cwd, "rev-parse", "HEAD")


@pytest.fixture
def repos(tmp_path):
    """origin (bare) + `local` clone at main with commits A, B, C pushed."""
    origin = tmp_path / "origin.git"
    origin.mkdir()
    git(origin, "init", "--bare", "-b", "main")
    seed = tmp_path / "seed"
    seed.mkdir()
    git(seed, "init", "-b", "main")
    git(seed, "remote", "add", "origin", str(origin))
    for n in "ABC":
        commit(seed, n)
    git(seed, "push", "origin", "main")
    local = tmp_path / "local"
    git(tmp_path, "clone", str(origin), "local")
    return {"origin": origin, "seed": seed, "local": local}


def push_more(repos, names):
    """Push commits to origin/main from the seed clone; returns their hashes (oldest first)."""
    hashes = [commit(repos["seed"], n) for n in names]
    git(repos["seed"], "push", "origin", "main")
    return hashes


async def commits(repos, branch="main", fetch=True):
    root = str(repos["local"])
    if fetch:
        git(repos["local"], "fetch", "origin")
    return await get_git_commits_info(root, branch)


def subjects(result):
    return [c["subject"] for c in result["commits"]]


def status(result):
    return {c["subject"]: c["origin_status"] for c in result["commits"] if c["origin_status"]}


async def test_t1_behind_origin_lists_remote_commits_marked(repos):
    push_more(repos, "DEF")
    res = await commits(repos)
    assert subjects(res) == ["F", "E", "D", "C", "B", "A"]
    assert status(res) == {"F": "new_on_origin", "E": "new_on_origin", "D": "new_on_origin"}
    assert [c["subject"] for c in res["commits"] if c["is_current"]] == ["C"]
    assert res["new_on_origin_count"] == 3 and res["local_only_count"] == 0
    assert res["truncated"] is False


async def test_ac11_behind_count_matches_status_and_list(repos):
    from shared.git_restart import get_git_status_info

    push_more(repos, "DE")
    res = await commits(repos)
    st = await get_git_status_info(str(repos["local"]))
    assert st["commits_behind"] == res["new_on_origin_count"] == 2
    assert {c["subject"] for c in res["commits"] if c["origin_status"] == "new_on_origin"} == {"D", "E"}


async def test_t2_up_to_date(repos):
    res = await commits(repos)
    assert subjects(res) == ["C", "B", "A"]
    assert status(res) == {}
    assert [c["subject"] for c in res["commits"] if c["is_current"]] == ["C"]


async def test_t3_ahead_local_only(repos):
    commit(repos["local"], "L1")
    commit(repos["local"], "L2")
    res = await commits(repos)
    assert subjects(res) == ["L2", "L1", "C", "B", "A"]
    assert status(res) == {"L2": "local_only", "L1": "local_only"}
    assert res["local_only_count"] == 2
    assert res["commits"][0]["is_current"] is True


async def test_t4_diverged_ordered_by_commit_time(repos):
    commit(repos["local"], "L1")  # earlier
    push_more(repos, ["R1"])  # later
    commit(repos["local"], "L2")  # latest
    res = await commits(repos)
    assert subjects(res) == ["L2", "R1", "L1", "C", "B", "A"]
    assert status(res) == {"L2": "local_only", "L1": "local_only", "R1": "new_on_origin"}


async def test_t5_remote_only_branch(repos):
    git(repos["seed"], "checkout", "-b", "feature/x")
    commit(repos["seed"], "X1")
    git(repos["seed"], "push", "origin", "feature/x")
    res = await commits(repos, "feature/x")
    assert subjects(res) == ["X1", "C", "B", "A"]
    assert status(res) == {}
    branches = (await get_git_branches_info(str(repos["local"])))["branches"]
    entry = next(b for b in branches if b["name"] == "feature/x")
    assert entry["is_remote_only"] is True


async def test_local_only_branch(repos):
    git(repos["local"], "checkout", "-b", "wip")
    commit(repos["local"], "W1")
    res = await commits(repos, "wip")
    assert subjects(res) == ["W1", "C", "B", "A"]


async def test_slashed_branch_behind(repos):
    git(repos["seed"], "checkout", "-b", "feat/a/b")
    commit(repos["seed"], "S1")
    git(repos["seed"], "push", "origin", "feat/a/b")
    git(repos["local"], "fetch", "origin")
    git(repos["local"], "checkout", "-b", "feat/a/b", "--track", "origin/feat/a/b")
    commit(repos["seed"], "S2")
    git(repos["seed"], "push", "origin", "feat/a/b")
    res = await commits(repos, "feat/a/b")
    assert subjects(res)[:2] == ["S2", "S1"]
    assert status(res) == {"S2": "new_on_origin"}
    names = [b["name"] for b in (await get_git_branches_info(str(repos["local"])))["branches"]]
    assert "feat/a/b" in names


async def test_detached_head_marks_current(repos):
    git(repos["local"], "checkout", "--detach", "HEAD~1")
    push_more(repos, "D")
    res = await commits(repos)
    assert [c["subject"] for c in res["commits"] if c["is_current"]] == ["B"]


async def test_t9_limit_counts_merged_history(repos):
    for i in range(30):
        commit(repos["seed"], f"p{i}")
    git(repos["seed"], "push", "origin", "main")
    git(repos["local"], "fetch", "origin")
    git(repos["local"], "merge", "--ff-only", "origin/main")
    for i in range(30):
        commit(repos["local"], f"q{i}")
    res = await commits(repos)
    assert len(res["commits"]) == 50 and res["truncated"] is True
    # exactly 50 -> not truncated
    git(repos["local"], "checkout", "-b", "small", "origin/main~30")
    git(repos["local"], "reset", "--hard", "HEAD")
    res2 = await commits(repos, "small")
    assert res2["truncated"] is False


async def test_t6_symbolic_ref_not_listed(repos):
    root = str(repos["local"])
    git(repos["local"], "remote", "set-head", "origin", "main")
    # Some git versions print the short name of refs/remotes/origin/HEAD as 'origin'.
    short = git(repos["local"], "for-each-ref", "refs/remotes/origin", "--format=%(refname:short)")
    names = [b["name"] for b in (await get_git_branches_info(root))["branches"]]
    assert "origin" not in names and "HEAD" not in names
    assert names == ["main"]
    assert short  # sanity: the symbolic ref exists


async def test_t6_ref_literally_named_origin_symref_is_filtered(repos):
    """A symbolic ref whose short name is 'origin' (some git versions) must not leak."""
    root = str(repos["local"])
    git(repos["local"], "symbolic-ref", "refs/remotes/origin/aliasref", "refs/remotes/origin/main")
    names = [b["name"] for b in (await get_git_branches_info(root))["branches"]]
    assert "aliasref" not in names and "main" in names


async def test_fetch_failure_uses_stale_refs(repos):
    git(repos["local"], "remote", "set-url", "origin", str(repos["origin"]) + "-gone")
    info = await get_git_branches_info(str(repos["local"]))
    assert info["remote_fetch_failed"] is True
    res = await commits(repos, fetch=False)
    assert subjects(res) == ["C", "B", "A"]


async def test_force_pushed_unrelated_history(repos):
    git(repos["seed"], "checkout", "--orphan", "fresh")
    git(repos["seed"], "rm", "-rf", ".")
    commit(repos["seed"], "N1")
    git(repos["seed"], "push", "--force", "origin", "fresh:main")
    res = await commits(repos)
    assert set(subjects(res)) == {"N1", "C", "B", "A"}
    assert status(res)["N1"] == "new_on_origin"
    assert status(res)["C"] == "local_only"


async def test_t7_log_failure_raises_not_empty(repos, monkeypatch):
    import shared.git_restart as gr

    real = gr.run_git_command

    async def failing(args, cwd, allow_nonzero=False):
        if args[:2] == ["git", "log"]:
            return None
        return await real(args, cwd, allow_nonzero)

    monkeypatch.setattr(gr, "run_git_command", failing)
    with pytest.raises(HTTPException) as exc:
        await get_git_commits_info(str(repos["local"]), "main")
    assert exc.value.status_code == 500


async def test_unknown_branch_404(repos):
    with pytest.raises(HTTPException) as exc:
        await get_git_commits_info(str(repos["local"]), "nope")
    assert exc.value.status_code == 404


async def test_detached_head_ac11_falls_back_to_origin_head(repos):
    """Detached HEAD at the local main tip: status falls back to origin/HEAD and its
    commits_behind equals the picker's new_on_origin_count for main; the status branch
    name 'HEAD' itself is not a listed branch (404, shown as the picker error state)."""
    from shared.git_restart import get_git_status_info

    git(repos["local"], "remote", "set-head", "origin", "main")
    git(repos["local"], "checkout", "--detach", "main")
    push_more(repos, "DE")
    root = str(repos["local"])
    st = await get_git_status_info(root)
    assert st["branch"] == "HEAD"
    res = await commits(repos, "main")
    assert st["commits_behind"] == res["new_on_origin_count"] == 2
    assert {c["subject"] for c in res["commits"] if c["origin_status"] == "new_on_origin"} == {"D", "E"}
    with pytest.raises(HTTPException) as exc:
        await get_git_commits_info(root, "HEAD")
    assert exc.value.status_code == 404
