"""Shared git-restart primitives used by both tiers' /api/system/restart (issue #498).

Frontend and Backend each own a separate repo checkout (same one in the common
embedded case, potentially two different ones in remote-Backend deployments) and
each support "pull latest" or "switch to an explicit branch/commit" before
restarting themselves. This module holds the pieces that are identical between
them: git ref validation and the low-level git-command runner.
"""

import asyncio
import logging

from fastapi import HTTPException

logger = logging.getLogger(__name__)


def validate_git_ref_component(value: str, field_name: str) -> None:
    """Reject values git would interpret as a CLI flag rather than a ref (issue #1760)."""
    if not value or value.startswith("-"):
        raise HTTPException(status_code=400, detail=f"Invalid {field_name}: {value!r}")


async def run_git_command(args: list[str], cwd: str, allow_nonzero: bool = False) -> str | None:
    """Run a git command via asyncio.create_subprocess_exec and return stdout, or None on error."""
    try:
        proc = await asyncio.create_subprocess_exec(
            *args,
            cwd=cwd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=30)
        if proc.returncode != 0 and not allow_nonzero:
            return None
        return stdout.decode().strip()
    except (TimeoutError, FileNotFoundError, OSError) as e:
        logger.debug("Git command failed: %s - %s", args, e)
        return None


async def get_git_status_info(project_root: str) -> dict:
    """Return current git branch, last commit, remote commit info, and dirty state.

    Parameterized by project_root (issue #1847) so both tiers' own repo checkouts can
    be inspected with one implementation — mirrors backend/routers/system.py's
    get_git_status() body exactly (that copy is left in place unchanged; deduplicating
    it into a call to this function is optional follow-up, not required for #1847-ui).
    """
    branch = await run_git_command(["git", "rev-parse", "--abbrev-ref", "HEAD"], project_root)
    commit_hash = await run_git_command(["git", "log", "-1", "--format=%H"], project_root)
    commit_message = await run_git_command(["git", "log", "-1", "--format=%s"], project_root)
    status = await run_git_command(["git", "status", "--porcelain"], project_root)

    remote_commit_hash = ""
    remote_commit_message = ""
    commits_behind = 0
    remote_fetch_failed = False

    remote_branch = None
    if branch and branch != "HEAD":
        candidate = f"origin/{branch}"
        ref_exists = await run_git_command(["git", "rev-parse", "--verify", candidate], project_root)
        if ref_exists:
            remote_branch = candidate

    if not remote_branch:
        origin_head = await run_git_command(
            ["git", "rev-parse", "--abbrev-ref", "origin/HEAD"], project_root
        )
        if origin_head:
            remote_branch = origin_head
        else:
            for fallback in ["origin/main", "origin/master"]:
                ref_check = await run_git_command(["git", "rev-parse", "--verify", fallback], project_root)
                if ref_check:
                    remote_branch = fallback
                    break

    if remote_branch:
        try:
            proc = await asyncio.create_subprocess_exec(
                "git", "fetch", "origin",
                cwd=project_root,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            await asyncio.wait_for(proc.communicate(), timeout=15)
            if proc.returncode != 0:
                remote_fetch_failed = True
        except (TimeoutError, OSError):
            remote_fetch_failed = True

        r_hash = await run_git_command(["git", "log", "-1", "--format=%H", remote_branch], project_root)
        r_msg = await run_git_command(["git", "log", "-1", "--format=%s", remote_branch], project_root)
        if r_hash:
            remote_commit_hash = r_hash
            remote_commit_message = r_msg or ""
            behind = await run_git_command(
                ["git", "rev-list", "--count", f"HEAD..{remote_branch}"], project_root
            )
            commits_behind = int(behind) if behind else 0
        else:
            remote_fetch_failed = True
    else:
        remote_fetch_failed = True

    return {
        "branch": branch or "unknown",
        "last_commit_hash": commit_hash or "",
        "last_commit_message": commit_message or "",
        "has_uncommitted_changes": bool(status),
        "remote_commit_hash": remote_commit_hash,
        "remote_commit_message": remote_commit_message,
        "commits_behind": commits_behind,
        "remote_fetch_failed": remote_fetch_failed,
    }


def _real_branch_names(output: str | None, prefix: str) -> list[str]:
    """Branch names under `prefix` from `for-each-ref --format=%(refname)<TAB>%(symref)`.

    Skips symbolic refs (origin/HEAD), the `HEAD` entry by name, and a ref that is the
    prefix itself (issue #2457).
    """
    names = []
    for line in (output or "").splitlines():
        refname, _, symref = line.partition("\t")
        if not refname.startswith(prefix) or symref.strip():
            continue
        name = refname[len(prefix):]
        if name and name != "HEAD":
            names.append(name)
    return names


async def get_git_branches_info(project_root: str) -> dict:
    """Return local + origin branches for the given repo (issue #1760, parameterized #1847)."""
    remote_fetch_failed = False
    try:
        proc = await asyncio.create_subprocess_exec(
            "git", "fetch", "origin",
            cwd=project_root,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        await asyncio.wait_for(proc.communicate(), timeout=15)
        if proc.returncode != 0:
            remote_fetch_failed = True
    except (TimeoutError, OSError):
        remote_fetch_failed = True

    current_branch = await run_git_command(["git", "rev-parse", "--abbrev-ref", "HEAD"], project_root)

    # Full refnames (not %(refname:short)): the short form of the symbolic ref
    # refs/remotes/origin/HEAD is "origin" on some git versions (issue #2457), so
    # short-name matching cannot filter it. %(symref) is non-empty for any symbolic ref.
    local_prefix = "refs/heads/"
    remote_prefix = "refs/remotes/origin/"
    local_output = await run_git_command(
        ["git", "for-each-ref", "refs/heads", "--format=%(refname)\t%(symref)"], project_root
    )
    local_branches = _real_branch_names(local_output, local_prefix)

    remote_output = await run_git_command(
        ["git", "for-each-ref", "refs/remotes/origin", "--format=%(refname)\t%(symref)"],
        project_root,
    )
    remote_branches = _real_branch_names(remote_output, remote_prefix)

    branches = {}
    for name in local_branches:
        branches[name] = {
            "name": name,
            "is_current": name == current_branch,
            "is_local": True,
            "is_remote_only": False,
        }
    for name in remote_branches:
        if name in branches:
            branches[name]["is_remote_only"] = False
        else:
            branches[name] = {
                "name": name,
                "is_current": name == current_branch,
                "is_local": False,
                "is_remote_only": True,
            }

    return {
        "branches": sorted(branches.values(), key=lambda b: b["name"]),
        "remote_fetch_failed": remote_fetch_failed,
    }


async def _rev_list_set(args: list[str], project_root: str) -> set[str]:
    out = await run_git_command(["git", "rev-list", *args], project_root)
    if out is None:
        raise HTTPException(status_code=500, detail="Could not read git history")
    return {line for line in out.splitlines() if line}


async def get_git_commits_info(project_root: str, branch: str) -> dict:
    """Return up to 50 commits for a branch: remote and local history merged (issue #2457).

    The remote side is refs/remotes/origin/<branch> as of the last fetch. When both
    sides exist the list is the union of their histories, ordered newest first by
    commit time (`--date-order`: never a parent before its child, otherwise by commit
    date; this is the documented order for diverged histories). Each commit carries
    `origin_status` (`new_on_origin`: on origin, not in the local branch; `local_only`:
    in the local branch, not on origin; null otherwise) and `is_current` (the
    checkout's HEAD). `new_on_origin_count` / `local_only_count` cover the whole
    difference, not just the returned page, and equal the status box's
    "commits behind" for the current branch.
    """
    if not branch:
        raise HTTPException(status_code=400, detail="branch is required")
    validate_git_ref_component(branch, "branch")
    if branch == "HEAD":
        # Detached HEAD reports itself as "HEAD"; that is not a branch, and
        # refs/remotes/origin/HEAD is a symbolic ref (issue #2457).
        raise HTTPException(status_code=404, detail=f"Branch not found: {branch}")

    local_hash = await run_git_command(
        ["git", "rev-parse", "--verify", "--quiet", f"refs/heads/{branch}"], project_root
    )
    remote_hash = await run_git_command(
        ["git", "rev-parse", "--verify", "--quiet", f"refs/remotes/origin/{branch}"], project_root
    )
    tips = [h for h in (remote_hash, local_hash) if h]
    if not tips:
        raise HTTPException(status_code=404, detail=f"Branch not found: {branch}")

    # Fetch one extra row so "exactly 50" is distinguishable from "more than 50 exist".
    log_output = await run_git_command(
        ["git", "log", "--date-order", "-n", "51", "--format=%H%x1f%h%x1f%s%x1f%an%x1f%ad",
         "--date=iso-strict", *dict.fromkeys(tips), "--"],
        project_root,
    )
    if log_output is None:
        raise HTTPException(status_code=500, detail=f"Could not read commits for branch: {branch}")

    new_on_origin: set[str] = set()
    local_only: set[str] = set()
    if local_hash and remote_hash and local_hash != remote_hash:
        new_on_origin = await _rev_list_set([f"{local_hash}..{remote_hash}"], project_root)
        local_only = await _rev_list_set([f"{remote_hash}..{local_hash}"], project_root)
    head_hash = await run_git_command(["git", "rev-parse", "--verify", "--quiet", "HEAD"], project_root)

    commits = []
    for line in log_output.splitlines():
        if not line:
            continue
        parts = line.split("\x1f")
        if len(parts) != 5:
            continue
        commit_hash, short_hash, subject, author, date = parts
        commits.append({
            "hash": commit_hash,
            "short_hash": short_hash,
            "subject": subject,
            "author": author,
            "date": date,
            "is_current": commit_hash == head_hash,
            "origin_status": (
                "new_on_origin" if commit_hash in new_on_origin
                else "local_only" if commit_hash in local_only
                else None
            ),
        })

    truncated = len(commits) > 50
    commits = commits[:50]

    return {
        "branch": branch,
        "commits": commits,
        "truncated": truncated,
        "new_on_origin_count": len(new_on_origin),
        "local_only_count": len(local_only),
    }
