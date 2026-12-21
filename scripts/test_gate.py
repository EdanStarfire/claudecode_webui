#!/usr/bin/env python3
"""Deterministic diff-based test selection, parallel runner and full-run reporter (issue #2445).

The PR gate is ONE command::

    uv run python scripts/test_gate.py --run

It diffs the working tree against the merge-base with main, selects the tests the diff can affect
(import graph + path map + safety rules, see scripts/test_groups.toml), runs them in parallel
(pytest-xdist, ``--dist worksteal``), runs vitest when frontend code changed, and prints a summary
block to paste into the PR. Other modes::

    test_gate.py                 print the plan only (command, selected files, reasons)
    test_gate.py --explain PATH  what a change to PATH would select, with the import chain
    test_gate.py --full [--report]   everything incl. slow groups + vitest (local, owner-triggered)
    test_gate.py --group NAME    run one named group
    test_gate.py --list-groups
    test_gate.py --update-durations   refresh scripts/test_durations.json from a default run
    test_gate.py --replay-last N      selection share over the last N merged PRs

Standard library only. Selection never runs tests and needs no network.
"""

from __future__ import annotations

import argparse
import ast
import fnmatch
import json
import os
import re
import subprocess
import sys
import time
import tomllib
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CORE_ROOTS = ("backend/", "src/", "shared/")
GRAPH_DIRS = ("backend", "src", "shared")
SKIP_DIRS = {"__pycache__", "node_modules", ".venv", "dist", ".git"}
MODULE_STRING = re.compile(r"^(backend|src|shared)(\.\w+)+$")
SLOW_MAX_HOPS = 2  # path + changed module: the slow test file imports the changed file directly
DEFAULT_SPAN_LIMIT = 40  # files listed in the plan output before truncating


# ---------------------------------------------------------------------------------------------
# Config
# ---------------------------------------------------------------------------------------------


def load_config(root: Path = ROOT, path: Path | None = None) -> dict:
    cfg_path = path or root / "scripts" / "test_groups.toml"
    with open(cfg_path, "rb") as fh:
        cfg = tomllib.load(fh)
    cfg.setdefault("settings", {})
    cfg.setdefault("groups", {})
    return cfg


def matches(path: str, patterns) -> bool:
    return any(fnmatch.fnmatchcase(path, p) for p in patterns)


def is_test_file(path: str) -> bool:
    parts = path.split("/")
    return path.endswith(".py") and parts[-1].startswith("test_") and "tests" in parts[:-1]


def module_name(path: str) -> str:
    parts = path[:-3].split("/")
    if parts[-1] == "__init__":
        parts = parts[:-1]
    return ".".join(parts)


def parents_of(name: str) -> list[str]:
    parts = name.split(".")
    return [".".join(parts[:i]) for i in range(1, len(parts))]


# ---------------------------------------------------------------------------------------------
# Import graph
# ---------------------------------------------------------------------------------------------


def _is_type_checking(test: ast.expr) -> bool:
    return (isinstance(test, ast.Name) and test.id == "TYPE_CHECKING") or (
        isinstance(test, ast.Attribute) and test.attr == "TYPE_CHECKING"
    )


class _ImportCollector(ast.NodeVisitor):
    """Collects imported module names (function-local imports included, TYPE_CHECKING excluded)."""

    def __init__(self, package: str, is_package: bool, strings: bool = True):
        self.strings = strings
        self.package = package  # dotted package of the file (for relative imports)
        self.is_package = is_package
        self.names: set[str] = set()

    def visit_If(self, node: ast.If):
        if _is_type_checking(node.test):
            for child in node.orelse:
                self.visit(child)
            return
        self.generic_visit(node)

    def visit_Import(self, node: ast.Import):
        for alias in node.names:
            self.names.add(alias.name)

    def visit_ImportFrom(self, node: ast.ImportFrom):
        if node.level:
            base_parts = self.package.split(".") if self.package else []
            drop = node.level - 1
            if drop:
                base_parts = base_parts[:-drop] if drop <= len(base_parts) else []
            base = ".".join(base_parts)
            module = f"{base}.{node.module}" if node.module else base
        else:
            module = node.module or ""
        if not module:
            return
        self.names.add(module)
        for alias in node.names:
            if alias.name != "*":
                self.names.add(f"{module}.{alias.name}")

    def visit_Call(self, node: ast.Call):
        # literal dynamic imports in any file: importlib.import_module("backend.x") / __import__("x")
        func = node.func
        fname = func.attr if isinstance(func, ast.Attribute) else getattr(func, "id", "")
        if fname in ("import_module", "__import__") and node.args:
            arg = node.args[0]
            if isinstance(arg, ast.Constant) and isinstance(arg.value, str):
                self.names.add(arg.value)
        self.generic_visit(node)

    def visit_Constant(self, node: ast.Constant):
        if self.strings and isinstance(node.value, str) and MODULE_STRING.match(node.value):
            self.names.add(node.value)


@dataclass
class Graph:
    modules: dict[str, str] = field(default_factory=dict)  # module name -> path
    importers: dict[str, set[str]] = field(default_factory=dict)  # name -> importing paths
    files: set[str] = field(default_factory=set)
    tests: set[str] = field(default_factory=set)
    unparsable: list[str] = field(default_factory=list)

    @classmethod
    def build(cls, root: Path = ROOT) -> Graph:
        graph = cls()
        paths: list[str] = []
        for top in GRAPH_DIRS:
            base = root / top
            if not base.is_dir():
                continue
            for dirpath, dirnames, filenames in os.walk(base):
                dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
                for fn in filenames:
                    if fn.endswith(".py"):
                        paths.append(os.path.relpath(os.path.join(dirpath, fn), root).replace(os.sep, "/"))
        if (root / "main.py").is_file():
            paths.append("main.py")
        for rel in sorted(paths):
            graph.files.add(rel)
            graph.modules[module_name(rel)] = rel
            if is_test_file(rel):
                graph.tests.add(rel)
        for rel in sorted(paths):
            try:
                tree = ast.parse((root / rel).read_text(encoding="utf-8"), filename=rel)
            except (SyntaxError, UnicodeDecodeError, ValueError):
                graph.unparsable.append(rel)
                continue
            is_pkg = rel.endswith("__init__.py")
            name = module_name(rel)
            package = name if is_pkg else ".".join(name.split(".")[:-1])
            # Literal "backend.x.y" strings count only in test files (patch targets, sys.modules
            # lookups). In source modules they are subprocess / `-m` arguments, covered by the group
            # triggers (e.g. src/backend_supervisor.py spawns `backend.main`), and counting them would
            # link everything to everything. conftest.py is excluded: it names modules only to inspect
            # sys.modules, and a conftest dependency selects every test below it.
            collector = _ImportCollector(package, is_pkg, strings=rel in graph.tests and not rel.endswith("conftest.py"))
            collector.visit(tree)
            for imported in collector.names:
                for target in [imported, *parents_of(imported)]:
                    graph.importers.setdefault(target, set()).add(rel)
        return graph

    def reverse_closure(self, changed: list[str], root_hint: Path | None = None) -> dict[str, tuple[str, str]]:
        """Files transitively depending on the changed files.

        Returns {path: (via_path, via_name)}; changed files map to ("", "").
        """
        reached: dict[str, tuple[str, str]] = {}
        queue: list[str] = []
        for path in changed:
            if path.endswith(".py") and path not in reached:
                reached[path] = ("", "")
                queue.append(path)
        while queue:
            current = queue.pop(0)
            name = module_name(current)
            dependents = set(self.importers.get(name, ()))
            if current.rsplit("/", 1)[-1] == "conftest.py":
                directory = current.rsplit("/", 1)[0] + "/" if "/" in current else ""
                dependents |= {t for t in self.tests if t.startswith(directory)}
            for dep in sorted(dependents):
                if dep not in reached:
                    reached[dep] = (current, name)
                    queue.append(dep)
        return reached


def chain(reached: dict[str, tuple[str, str]], path: str) -> list[str]:
    out = [path]
    while reached[out[-1]][0]:
        out.append(reached[out[-1]][0])
    return out


# ---------------------------------------------------------------------------------------------
# Git
# ---------------------------------------------------------------------------------------------


def _git(root: Path, *args: str) -> str:
    proc = subprocess.run(["git", *args], cwd=root, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed: {proc.stderr.strip()}")
    return proc.stdout


def merge_base(root: Path, base: str) -> str:
    for ref in (base, f"origin/{base}"):
        try:
            return _git(root, "merge-base", "HEAD", ref).strip()
        except RuntimeError:
            continue
    raise RuntimeError(f"cannot find merge-base with {base!r} (is the base branch available?)")


def parse_name_status(text: str) -> list[str]:
    """Paths of a ``git diff --name-status`` output; renames and copies yield both paths."""
    paths: list[str] = []
    for line in text.splitlines():
        cols = line.split("\t")
        if len(cols) >= 2:
            paths.extend(c for c in cols[1:] if c)
    return paths


def changed_paths(root: Path, base: str) -> tuple[str, list[str]]:
    mb = merge_base(root, base)
    tracked = parse_name_status(_git(root, "diff", "--name-status", "-M", mb))
    untracked = _git(root, "ls-files", "--others", "--exclude-standard").splitlines()
    return mb, sorted(set(tracked) | set(untracked))


# ---------------------------------------------------------------------------------------------
# Selection
# ---------------------------------------------------------------------------------------------


@dataclass
class Selection:
    verdict: str = "none"  # none | partial | full-default | full
    changed: list[str] = field(default_factory=list)
    default_files: dict[str, str] = field(default_factory=dict)  # path -> reason
    slow_targets: dict[str, str] = field(default_factory=dict)  # file or node id -> reason
    groups: dict[str, list[str]] = field(default_factory=dict)  # group -> reasons
    ignored: list[str] = field(default_factory=list)
    vitest: str | None = None  # None | "full" | "equivalence"
    full_reasons: list[str] = field(default_factory=list)
    share: float = 0.0
    share_basis: str = "files"
    notes: list[str] = field(default_factory=list)

    def to_json(self) -> dict:
        return {
            "verdict": self.verdict,
            "changed": self.changed,
            "default_files": self.default_files,
            "slow_targets": self.slow_targets,
            "groups": self.groups,
            "ignored": self.ignored,
            "vitest": self.vitest,
            "full_reasons": self.full_reasons,
            "share": round(self.share, 4),
            "share_basis": self.share_basis,
            "notes": self.notes,
        }


def list_test_files(root: Path) -> list[str]:
    out = []
    for top in ("src/tests", "backend/tests", "shared/tests"):
        base = root / top
        if not base.is_dir():
            continue
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
            for fn in filenames:
                if fn.startswith("test_") and fn.endswith(".py"):
                    out.append(os.path.relpath(os.path.join(dirpath, fn), root).replace(os.sep, "/"))
    return sorted(out)


def group_files(spec: dict, test_files: list[str]) -> list[str]:
    """Test files a group names (node-id entries contribute their file)."""
    out: set[str] = set()
    for pattern in spec.get("tests", []):
        if "::" in pattern:
            out.add(pattern.split("::", 1)[0])
        else:
            out.update(f for f in test_files if fnmatch.fnmatchcase(f, pattern))
    return sorted(out)


def group_slow_targets(spec: dict, test_files: list[str]) -> list[str]:
    targets: list[str] = []
    for pattern in spec.get("tests", []):
        if "::" in pattern:
            targets.append(pattern)
        else:
            targets.extend(f for f in test_files if fnmatch.fnmatchcase(f, pattern))
    return sorted(set(targets))


def load_durations(root: Path, cfg: dict) -> dict | None:
    path = root / cfg["settings"].get("durations", "scripts/test_durations.json")
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data.get("files"), dict) and data["files"] else None


def default_share(files: set[str], all_default: set[str], durations: dict | None) -> tuple[float, str]:
    if not all_default:
        return 0.0, "files"
    if durations:
        known = durations["files"]
        avg = sum(known.values()) / max(len(known), 1)
        total = sum(known.values())
        if total > 0:
            return sum(known.get(f, avg) for f in files) / total, "time"
    return len(files) / len(all_default), "files"


def select(
    root: Path,
    cfg: dict,
    paths: list[str],
    graph: Graph | None = None,
    durations: dict | None = None,
) -> Selection:
    """Pure selection for a list of changed paths (see module docstring for the algorithm)."""
    settings = cfg["settings"]
    groups = cfg["groups"]
    sel = Selection(changed=sorted(set(paths)))
    test_files = list_test_files(root)
    existing = {p for p in test_files}
    slow_files = {t.split("::", 1)[0] for g in groups.values() if g.get("slow") for t in g.get("tests", []) if "::" in t}
    for g in groups.values():
        if g.get("slow"):
            slow_files.update(group_files(g, test_files))

    all_slow_targets = sorted(
        {t for g in groups.values() if g.get("slow") for t in group_slow_targets(g, test_files)}
    )
    safety = settings.get("safety_files", [])
    ignored = settings.get("ignored", [])
    producer = settings.get("producer", "")
    py_changed: list[str] = []
    unmapped: list[str] = []
    frontend = False

    for path in sel.changed:
        if matches(path, safety):
            sel.full_reasons.append(f"safety: {path} -> full")
            continue
        core = path.startswith(CORE_ROOTS) or path == "main.py"
        if not core and (path.startswith("frontend/dist/") or matches(path, ignored)):
            sel.ignored.append(path)
            continue
        if path.startswith("frontend/"):
            frontend = True
            continue
        triggered = False
        for name, spec in groups.items():
            if matches(path, spec.get("triggers", [])):
                triggered = True
                sel.groups.setdefault(name, []).append(f"path map: {path}")
        if path.endswith(".py") and core:
            py_changed.append(path)
        elif core and not triggered:
            unmapped.append(path)
        elif not core:
            sel.ignored.append(path)

    if sel.full_reasons:
        sel.verdict = "full"
        sel.vitest = "full"
        return sel

    if graph is None:
        graph = Graph.build(root)
    all_default = existing
    reached = graph.reverse_closure(py_changed)
    for path in sorted(reached):
        if path not in graph.tests or path not in existing:
            continue
        hops = chain(reached, path)
        if len(hops) == 1:
            reason = "changed test file"
        elif len(hops) == 2:
            reason = f"imports {hops[1]}"
        else:
            reason = f"imports {hops[-1]} via {hops[1]} ({len(hops) - 1} hops)"
        sel.default_files[path] = reason
        # Slow tests are heavyweight whole-app/subprocess runs: via the import graph only a changed
        # slow test file or one that imports a changed module directly selects them. Deeper chains
        # (almost everything reaches backend.main / web_server) are left to the group triggers and
        # the periodic --full run, otherwise nearly every diff would pay ~5 extra minutes.
        if len(hops) <= SLOW_MAX_HOPS:
            for target in all_slow_targets:
                if target.split("::", 1)[0] == path:
                    sel.slow_targets[target] = reason
    for name, reasons in sorted(sel.groups.items()):
        spec = groups[name]
        why = f"group {name} ({reasons[0]})"
        if spec.get("slow"):
            for target in group_slow_targets(spec, test_files):
                sel.slow_targets.setdefault(target, why)
        else:
            for f in group_files(spec, test_files):
                sel.default_files.setdefault(f, why)

    if frontend:
        sel.vitest = "full"
        if producer in existing:
            sel.default_files.setdefault(producer, "frontend change: equivalence producer runs before vitest")
    if unmapped:
        sel.verdict = "full-default"
        sel.notes.append("fail-safe: unmapped file(s) under backend/src/shared -> full default suite: " + ", ".join(unmapped[:5]))
    sel.share, sel.share_basis = default_share(set(sel.default_files), all_default, durations)
    threshold = float(settings.get("breadth_threshold", 0.6))
    if sel.verdict != "full-default" and sel.share > threshold:
        sel.verdict = "full-default"
        sel.notes.append(f"breadth: {sel.share:.0%} of default {sel.share_basis} > {threshold:.0%} -> full default suite")
    if sel.verdict == "full-default":
        sel.share = 1.0
    elif sel.default_files or sel.slow_targets or sel.vitest:
        sel.verdict = "partial"
    if sel.vitest is None and producer and (sel.verdict == "full-default" or producer in sel.default_files):
        sel.vitest = "equivalence"
    return sel


# ---------------------------------------------------------------------------------------------
# Worker count and commands
# ---------------------------------------------------------------------------------------------


def worker_count(cores: int, load1: float, env: dict | None = None) -> int:
    env = os.environ if env is None else env
    explicit = env.get("TEST_WORKERS")
    if explicit and explicit.isdigit() and int(explicit) >= 1:
        return int(explicit)
    # Full width unless the host is clearly oversubscribed by other work (load above 1.5x cores):
    # the 1-minute average still contains the previous gate's own workers, so subtracting the load
    # (as a plain cores - load rule would) halves back-to-back gates for no reason.
    width = min(4, cores)
    if load1 > 1.5 * cores:
        return max(min(2, cores), cores // 2)
    return width

def current_workers() -> int:
    try:
        load1 = os.getloadavg()[0]
    except OSError:
        load1 = 0.0
    return worker_count(os.cpu_count() or 1, load1)


def pytest_args(workers: int, extra: list[str], junit: str | None = None) -> list[str]:
    dist = os.environ.get("TEST_DIST", "worksteal")
    args = ["-n", str(workers), "-q"] if workers == 0 else ["-n", str(workers), "--dist", dist, "-q"]
    if junit:
        args += ["--junitxml", junit]
    return [*args, *extra]


def serial_groups(cfg: dict) -> list[str]:
    return sorted(n for n, spec in cfg["groups"].items() if spec.get("parallel") is False)


def plan_commands(sel: Selection, workers: int, cfg: dict | None = None) -> list[tuple[str, list[str]]]:
    """(label, argv-after-`pytest`) for each phase; empty list when nothing is selected.

    Slow tests of groups marked ``parallel = false`` in the toml run in their own ``-n 0`` phase.
    """
    cfg = cfg or {"groups": {}}
    serial = serial_groups(cfg)
    not_serial = "".join(f" and not group_{n}" for n in serial)
    cmds: list[tuple[str, list[str]]] = []
    if sel.verdict in ("full", "full-default"):
        cmds.append(("default", pytest_args(workers, [])))
    elif sel.default_files:
        cmds.append(("default", pytest_args(workers, sorted(sel.default_files))))
    if sel.verdict == "full":
        cmds.append(("slow", pytest_args(workers, ["-m", "slow" + not_serial])))
        for name in serial:
            cmds.append((f"slow-{name}", pytest_args(0, ["-m", f"slow and group_{name}"])))
    elif sel.slow_targets:
        files = group_files_of(cfg, serial)
        parallel = sorted(t for t in sel.slow_targets if t.split("::", 1)[0] not in files)
        serial_targets = sorted(t for t in sel.slow_targets if t.split("::", 1)[0] in files)
        if parallel:
            cmds.append(("slow", pytest_args(workers, ["-m", "slow", *parallel])))
        if serial_targets:
            cmds.append(("slow-serial", pytest_args(0, ["-m", "slow", *serial_targets])))
    return cmds


def group_files_of(cfg: dict, names: list[str]) -> set[str]:
    files: set[str] = set()
    for name in names:
        for pattern in cfg["groups"][name].get("tests", []):
            files.add(pattern.split("::", 1)[0])
    return files


def vitest_argv(cfg: dict, mode: str | None) -> list[str] | None:
    if not mode:
        return None
    argv = list(cfg["settings"].get("vitest_command", ["npx", "vitest", "run"]))
    if mode == "equivalence":
        argv += cfg["settings"].get("vitest_equivalence", [])
    return argv


# ---------------------------------------------------------------------------------------------
# Junit parsing
# ---------------------------------------------------------------------------------------------


def classname_to_nodeid(root: Path, classname: str, name: str) -> tuple[str, str]:
    parts = classname.split(".") if classname else []
    for i in range(len(parts), 0, -1):
        candidate = "/".join(parts[:i]) + ".py"
        if (root / candidate).is_file():
            return candidate, "::".join([candidate, *parts[i:], name])
    return classname, f"{classname}::{name}"


@dataclass
class JunitResult:
    tests: int = 0
    failed: int = 0
    skipped: int = 0
    seconds: float = 0.0
    cases: list[tuple[str, str, str, float]] = field(default_factory=list)  # file, nodeid, status, secs
    skip_reasons: dict[str, int] = field(default_factory=dict)

    @property
    def passed(self) -> int:
        return self.tests - self.failed - self.skipped


def parse_junit(root: Path, path: Path) -> JunitResult | None:
    try:
        tree = ET.parse(path)
    except (OSError, ET.ParseError):
        return None
    res = JunitResult()
    for case in tree.iter("testcase"):
        file, nodeid = classname_to_nodeid(root, case.get("classname", ""), case.get("name", ""))
        secs = float(case.get("time", 0) or 0)
        status = "passed"
        for child in case:
            if child.tag in ("failure", "error"):
                status = "failed"
            elif child.tag == "skipped" and status == "passed":
                status = "skipped"
                reason = (child.get("message") or "").strip()[:100]
                res.skip_reasons[reason] = res.skip_reasons.get(reason, 0) + 1
        res.tests += 1
        res.seconds += secs
        res.failed += status == "failed"
        res.skipped += status == "skipped"
        res.cases.append((file, nodeid, status, secs))
    return res


def group_of(cfg: dict, file: str, nodeid: str) -> list[str]:
    names = []
    for name, spec in cfg["groups"].items():
        for pattern in spec.get("tests", []):
            hit = (
                nodeid == pattern or nodeid.startswith(pattern + "::")
                if "::" in pattern
                else fnmatch.fnmatchcase(file, pattern)
            )
            if hit:
                names.append(name)
                break
    return names


# ---------------------------------------------------------------------------------------------
# Running
# ---------------------------------------------------------------------------------------------


@dataclass
class PhaseResult:
    label: str
    argv: list[str]
    returncode: int
    seconds: float
    junit: JunitResult | None = None
    tail: str = ""

    @property
    def ok(self) -> bool:
        if self.label == "vitest":
            return self.returncode == 0
        return self.returncode in (0, 5)  # 5 = nothing collected (e.g. a slow-only file's default part)


def run_phase(label: str, argv: list[str], cwd: Path, env: dict, junit_path: Path | None = None) -> PhaseResult:
    print(f"\n=== {label}: {' '.join(argv)}", flush=True)
    start = time.monotonic()
    proc = subprocess.Popen(argv, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    lines: list[str] = []
    assert proc.stdout is not None
    for line in proc.stdout:
        sys.stdout.write(line)
        lines.append(line)
        if len(lines) > 4000:
            del lines[:2000]
    rc = proc.wait()
    secs = time.monotonic() - start
    res = PhaseResult(label, argv, rc, secs, tail="".join(lines[-40:]))
    if junit_path is not None:
        res.junit = parse_junit(ROOT, junit_path)
        if res.junit is None and rc not in (0, 5):
            res.tail += "\n(no junit XML written: the run crashed before reporting)"
    return res


def execute(
    sel: Selection,
    cfg: dict,
    workers: int,
    outdir: Path,
    strict_proxy: bool = False,
    results: list[PhaseResult] | None = None,
) -> list[PhaseResult]:
    outdir.mkdir(parents=True, exist_ok=True)
    env = dict(os.environ)
    if strict_proxy:
        env["PROXY_E2E_REQUIRED"] = "1"
    results = [] if results is None else results  # appended in place so a crash keeps finished phases
    for label, args in plan_commands(sel, workers, cfg):
        junit = outdir / f"{label}.xml"
        argv = [sys.executable, "-m", "pytest", "--junitxml", str(junit), *args]
        results.append(run_phase(label, argv, ROOT, env, junit))
    vargv = vitest_argv(cfg, sel.vitest)
    if vargv:
        results.append(run_phase("vitest", vargv, ROOT / "frontend", env))
    return results


# ---------------------------------------------------------------------------------------------
# Output
# ---------------------------------------------------------------------------------------------


def fmt_secs(secs: float) -> str:
    m, s = divmod(int(round(secs)), 60)
    return f"{m}:{s:02d}"


def render_plan(sel: Selection, workers: int, mb: str, verbose: bool = False) -> str:
    out = [f"base {mb[:10]}  changed files: {len(sel.changed)}  verdict: {sel.verdict}  workers: {workers}"]
    for reason in sel.full_reasons[:8]:
        out.append(f"  {reason}")
    for note in sel.notes:
        out.append(f"  {note}")
    if sel.verdict == "full-default":
        out.append("  default tests: ALL (parallel), no slow groups unless listed below")
    else:
        items = sorted(sel.default_files.items())
        out.append(
            f"  default files: {len(items)}  ({sel.share:.0%} of default {sel.share_basis})"
        )
        for path, reason in items if verbose else items[:DEFAULT_SPAN_LIMIT]:
            out.append(f"    {path}  <- {reason}")
        if not verbose and len(items) > DEFAULT_SPAN_LIMIT:
            out.append(f"    ... +{len(items) - DEFAULT_SPAN_LIMIT} more (--verbose or --json)")
    if sel.verdict != "full":
        out.append(f"  slow targets: {len(sel.slow_targets)}")
        for target, reason in sorted(sel.slow_targets.items()):
            out.append(f"    {target}  <- {reason}")
    if sel.groups:
        out.append("  groups triggered: " + ", ".join(sorted(sel.groups)))
    out.append(f"  vitest: {sel.vitest or 'no'}")
    if sel.ignored:
        out.append(f"  ignored (no test impact): {len(sel.ignored)}")
    return "\n".join(out)


def render_commands(sel: Selection, cfg: dict, workers: int) -> str:
    lines = []
    for _label, args in plan_commands(sel, workers, cfg):
        lines.append("uv run pytest " + " ".join(args))
    v = vitest_argv(cfg, sel.vitest)
    if v:
        lines.append("(cd frontend && " + " ".join(v) + ")")
    return "\n".join(lines) or "(nothing to run)"


def summarize(sel: Selection, mb: str, workers: int, results: list[PhaseResult], cfg: dict) -> str:
    total = 0
    failed = 0
    skipped = 0
    for r in results:
        if r.junit:
            total += r.junit.tests
            failed += r.junit.failed
            skipped += r.junit.skipped
    wall = sum(r.seconds for r in results)
    ok = all(r.ok for r in results) and failed == 0
    lines = [
        "### Test gate summary",
        f"- base: `{mb[:10]}`, verdict: **{sel.verdict}**, workers: {workers}",
        f"- selected: {len(sel.default_files)} default files ({sel.share:.0%} of default {sel.share_basis}), "
        f"{len(sel.slow_targets)} slow targets, groups: {', '.join(sorted(sel.groups)) or '-'}, vitest: {sel.vitest or 'no'}",
    ]
    for r in results:
        if r.junit:
            lines.append(
                f"- {r.label}: {r.junit.passed} passed, {r.junit.failed} failed, {r.junit.skipped} skipped, "
                f"wall {fmt_secs(r.seconds)} (exit {r.returncode})"
            )
        else:
            lines.append(f"- {r.label}: exit {r.returncode}, wall {fmt_secs(r.seconds)}")
    for r in results:
        if not r.ok and r.junit is None:
            lines.append(f"- {r.label}: FAILED without a junit report")
    if not results:
        lines.append("- nothing selected, nothing run")
    lines.append(f"- total wall: {fmt_secs(wall)}; tests: {total}; failed: {failed}; skipped: {skipped}")
    lines.append("- result: " + ("**PASS**" if ok else "**FAIL**"))
    for r in results:
        if r.junit:
            for _file, nodeid, status, _secs in r.junit.cases:
                if status == "failed":
                    lines.append(f"  - FAILED {nodeid}")
    lines.append("- selection command: `uv run python scripts/test_gate.py --run`")
    return "\n".join(lines)


def results_ok(results: list[PhaseResult]) -> bool:
    return all(r.ok for r in results) and not any(r.junit and r.junit.failed for r in results)


# ---------------------------------------------------------------------------------------------
# Full run report
# ---------------------------------------------------------------------------------------------


def write_report(cfg: dict, results: list[PhaseResult], workers: int, total_wall: float, run_dir: Path) -> str:
    runs_dir = run_dir.parent
    previous = None
    latest = runs_dir / "latest.json"
    if latest.is_file():
        try:
            previous = json.loads(latest.read_text(encoding="utf-8"))
        except ValueError:
            previous = None
    sha = _git(ROOT, "rev-parse", "HEAD").strip()
    branch = _git(ROOT, "rev-parse", "--abbrev-ref", "HEAD").strip()
    groups: dict[str, dict] = {}
    slowest: list[tuple[float, str]] = []
    failed_ids: list[str] = []
    skips: dict[str, int] = {}
    for r in results:
        if not r.junit:
            continue
        for file, nodeid, status, secs in r.junit.cases:
            names = group_of(cfg, file, nodeid) or ["other"]
            for name in names:
                g = groups.setdefault(name, {"tests": 0, "passed": 0, "failed": 0, "skipped": 0, "seconds": 0.0})
                g["tests"] += 1
                g[status] += 1
                g["seconds"] += secs
            slowest.append((secs, nodeid))
            if status == "failed":
                failed_ids.append(nodeid)
        for reason, count in r.junit.skip_reasons.items():
            skips[reason] = skips.get(reason, 0) + count
    slowest.sort(reverse=True)
    vitest = next((r for r in results if r.label == "vitest"), None)
    since = None
    if previous and previous.get("commit"):
        try:
            since = int(_git(ROOT, "rev-list", "--count", f"{previous['commit']}..HEAD").strip())
        except (RuntimeError, ValueError):
            since = None
    ok = results_ok(results)
    data = {
        "commit": sha,
        "branch": branch,
        "timestamp": run_dir.name,
        "workers": workers,
        "ok": ok,
        "total_seconds": round(total_wall, 1),
        "previous_total_seconds": previous.get("total_seconds") if previous else None,
        "delta_seconds": round(total_wall - previous["total_seconds"], 1) if previous and previous.get("total_seconds") else None,
        "commits_since_previous_full_run": since,
        "phases": {r.label: {"exit": r.returncode, "seconds": round(r.seconds, 1)} for r in results},
        "groups": {k: {**v, "seconds": round(v["seconds"], 1)} for k, v in sorted(groups.items())},
        "slowest": [{"test": n, "seconds": round(s, 2)} for s, n in slowest[:15]],
        "failed": failed_ids,
        "skips": skips,
        "vitest": {"exit": vitest.returncode, "seconds": round(vitest.seconds, 1)} if vitest else None,
    }
    run_dir.mkdir(parents=True, exist_ok=True)
    (run_dir / "result.json").write_text(json.dumps(data, indent=2), encoding="utf-8")
    lines = [
        f"Full test run {run_dir.name}  commit {sha[:10]} ({branch})  workers {workers}",
        f"Result: {'PASS' if ok else 'FAIL'}   total wall {fmt_secs(total_wall)}"
        + (f"   (previous {fmt_secs(data['previous_total_seconds'])}, delta {data['delta_seconds']:+.0f}s)" if data["delta_seconds"] is not None else ""),
    ]
    if since is not None:
        lines.append(f"Commits since previous full run: {since}")
    lines.append("")
    lines.append("Phase wall times: " + ", ".join(f"{k} {fmt_secs(v['seconds'])} (exit {v['exit']})" for k, v in data["phases"].items()))
    lines.append("")
    lines.append(f"{'group':<24}{'tests':>7}{'passed':>8}{'failed':>8}{'skipped':>9}{'test-time':>11}")
    for name, g in data["groups"].items():
        lines.append(f"{name:<24}{g['tests']:>7}{g['passed']:>8}{g['failed']:>8}{g['skipped']:>9}{fmt_secs(g['seconds']):>11}")
    lines.append("(test-time = summed per-test time across workers; a test in several groups counts in each)")
    if skips:
        lines.append("")
        lines.append("Skips: " + "; ".join(f"{c}x {r or '(no reason)'}" for r, c in sorted(skips.items(), key=lambda x: -x[1])[:8]))
    if failed_ids:
        lines.append("")
        lines.append("FAILED:")
        lines += [f"  {n}" for n in failed_ids[:50]]
    lines.append("")
    lines.append("Slowest 15 tests:")
    lines += [f"  {s:6.1f}s  {n}" for s, n in slowest[:15]]
    if vitest:
        lines.append("")
        lines.append(f"vitest: exit {vitest.returncode}, {fmt_secs(vitest.seconds)}")
    summary = "\n".join(lines) + "\n"
    (run_dir / "summary.txt").write_text(summary, encoding="utf-8")
    (runs_dir / "latest.json").write_text(json.dumps({"commit": sha, "dir": run_dir.name, "total_seconds": data["total_seconds"], "ok": ok}), encoding="utf-8")
    return summary


def write_durations(root: Path, cfg: dict, junit: JunitResult) -> Path:
    per_file: dict[str, float] = {}
    for file, _nodeid, _status, secs in junit.cases:
        per_file[file] = per_file.get(file, 0.0) + secs
    path = root / cfg["settings"].get("durations", "scripts/test_durations.json")
    path.write_text(
        json.dumps({"total": round(sum(per_file.values()), 1), "files": {k: round(v, 2) for k, v in sorted(per_file.items())}}, indent=1) + "\n",
        encoding="utf-8",
    )
    return path


def full_preflight(root: Path) -> list[str]:
    """Problems that make a full run produce misleading failures (issue #2455); empty when fine.

    A detached HEAD fails the git-branch/commit API tests, a missing frontend/node_modules makes
    npx try to install vitest.
    """
    problems = []
    try:
        branch = _git(root, "symbolic-ref", "--short", "-q", "HEAD").strip()
    except RuntimeError:
        branch = ""
    if not branch:
        problems.append("HEAD is detached: check out a branch (git switch -c <name>) before a full run")
    if not (root / "frontend" / "node_modules").is_dir():
        problems.append("frontend/node_modules is missing: run `npm ci` in frontend/ before a full run")
    return problems


def run_full(cfg: dict, workers: int, report: bool, update_durations: bool) -> int:
    problems = full_preflight(ROOT)
    if problems:
        print("full run preflight failed (nothing was run):", file=sys.stderr)
        for problem in problems:
            print(f"  - {problem}", file=sys.stderr)
        return 2
    sel = Selection(verdict="full", vitest="full")
    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    run_dir = ROOT / "data" / "test_runs" / stamp
    start = time.monotonic()
    results = execute(sel, cfg, workers, run_dir, strict_proxy=True)
    wall = time.monotonic() - start
    default = next((r for r in results if r.label == "default"), None)
    if update_durations and default and default.junit:
        print(f"durations written: {write_durations(ROOT, cfg, default.junit)}")
    if report:
        summary = write_report(cfg, results, workers, wall, run_dir)
        print("\n" + summary)
        print(f"report: {run_dir / 'summary.txt'}")
    else:
        print("\n" + summarize(sel, "-", workers, results, cfg))
    return 0 if results_ok(results) else 1


# ---------------------------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------------------------


def groups_markdown(cfg: dict) -> str:
    rows = ["| group | kind | triggers (changed paths that select it) |", "|---|---|---|"]
    for name, spec in sorted(cfg["groups"].items()):
        kind = "slow" if spec.get("slow") else "default"
        if spec.get("parallel") is False:
            kind += ", serial"
        triggers = ", ".join(f"`{t}`" for t in spec.get("triggers", [])) or "-"
        rows.append(f"| `{name}` | {kind} | {triggers} |")
    return "\n".join(rows)


def replay(root: Path, cfg: dict, count: int, base: str, graph: Graph, durations: dict | None) -> int:
    shas = _git(root, "log", f"-{count}", "--first-parent", "--format=%H", base).split()
    shares = []
    for sha in shas:
        try:
            paths = parse_name_status(_git(root, "diff", "--name-status", "-M", f"{sha}^1", sha))
        except RuntimeError:
            continue
        sel = select(root, cfg, paths, graph, durations)
        shares.append(sel.share if sel.verdict != "none" else 0.0)
        print(f"{sha[:10]}  {sel.verdict:<12} share {sel.share:5.0%}  files {len(sel.default_files):>3}  slow {len(sel.slow_targets):>2}  vitest {sel.vitest or '-'}")
    if shares:
        ordered = sorted(shares)
        print(f"PRs: {len(shares)}  median share {ordered[len(ordered) // 2]:.0%}  mean {sum(shares) / len(shares):.0%}")
    return 0


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--base", default=None)
    ap.add_argument("--run", action="store_true", help="execute the selected tests (the PR gate)")
    ap.add_argument("--full", action="store_true", help="run every group incl. slow, then vitest")
    ap.add_argument("--report", action="store_true", help="with --full: write data/test_runs/<ts>/")
    ap.add_argument("--explain", metavar="PATH")
    ap.add_argument("--group")
    ap.add_argument("--list-groups", action="store_true", help="with --json: print the markdown group table")
    ap.add_argument("--update-durations", action="store_true")
    ap.add_argument("--replay-last", type=int, metavar="N")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--verbose", action="store_true")
    args = ap.parse_args(argv)

    cfg = load_config(ROOT)
    base = args.base or cfg["settings"].get("base", "main")
    workers = current_workers()

    if args.list_groups and args.json:  # markdown table copied verbatim into CLAUDE.md and the skill
        print(groups_markdown(cfg))
        return 0
    if args.list_groups:
        tests = list_test_files(ROOT)
        for name, spec in sorted(cfg["groups"].items()):
            kind = "slow" if spec.get("slow") else "default"
            print(f"{name:<24}{kind:<9}{len(group_files(spec, tests)):>4} files")
        return 0
    if args.full or (args.update_durations and not args.run):
        if args.update_durations and not args.full:
            sel = Selection(verdict="full-default")
            stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
            results = execute(sel, cfg, workers, ROOT / "data" / "test_runs" / f"durations-{stamp}")
            if results and results[0].junit:
                print(f"durations written: {write_durations(ROOT, cfg, results[0].junit)}")
            return 0 if results_ok(results) else 1
        return run_full(cfg, workers, args.report, args.update_durations)
    if args.group:
        if args.group not in cfg["groups"]:
            print(f"unknown group {args.group!r}; see --list-groups", file=sys.stderr)
            return 2
        junit = ROOT / "data" / "test_runs" / f"group-{args.group}.xml"
        junit.parent.mkdir(parents=True, exist_ok=True)
        argv_ = [sys.executable, "-m", "pytest", *pytest_args(workers, ["-m", f"group_{args.group}"], str(junit))]
        res = run_phase("group", argv_, ROOT, dict(os.environ), junit)
        return 0 if res.ok else 1

    durations = load_durations(ROOT, cfg)
    start = time.monotonic()
    graph = Graph.build(ROOT)
    if args.replay_last:
        return replay(ROOT, cfg, args.replay_last, base, graph, durations)
    if args.explain:
        sel = select(ROOT, cfg, [args.explain], graph, durations)
        mb = "-"
        print(render_plan(sel, workers, mb, verbose=True))
        py = [args.explain] if args.explain.endswith(".py") else []
        reached = graph.reverse_closure(py)
        for path in sorted(sel.default_files):
            if path in reached:
                print("  chain: " + " <- ".join(chain(reached, path)))
        return 0
    mb, paths = changed_paths(ROOT, base)
    sel = select(ROOT, cfg, paths, graph, durations)
    select_secs = time.monotonic() - start
    if args.json:
        print(json.dumps({**sel.to_json(), "workers": workers, "merge_base": mb, "select_seconds": round(select_secs, 2)}, indent=2))
        return 0
    print(render_plan(sel, workers, mb, args.verbose))
    print("\ncommands:\n" + render_commands(sel, cfg, workers))
    print(f"\n(selection took {select_secs:.1f}s)")
    if not args.run:
        return 0
    if sel.verdict == "full":
        print("\nsafety rule hit: running the FULL run (same as --full --report)")
        return run_full(cfg, workers, True, False)
    outdir = ROOT / "data" / "test_runs" / f"gate-{datetime.now(UTC).strftime('%Y%m%dT%H%M%SZ')}"
    results: list[PhaseResult] = []
    crashed = False
    try:
        execute(sel, cfg, workers, outdir, results=results)
    except BaseException:
        crashed = True
        raise
    finally:
        print("\n" + summarize(sel, mb, workers, results, cfg))
        if crashed:
            print("- result: **FAIL** (the gate itself crashed; see the traceback)")
    return 0 if results_ok(results) else 1


if __name__ == "__main__":
    sys.exit(main())
