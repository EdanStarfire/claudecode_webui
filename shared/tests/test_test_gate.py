"""Selection logic of scripts/test_gate.py on tiny fake repos (issue #2445). No network, no pytest runs."""

import subprocess

import pytest

from shared.tests.gate_support import load_gate

gate = load_gate()

CFG = {
    "settings": {
        "breadth_threshold": 0.6,
        "safety_files": ["**/conftest.py", "conftest.py", "pyproject.toml", "uv.lock"],
        "ignored": ["*.md", "docs/**"],
        "producer": "backend/tests/test_producer.py",
        "vitest_command": ["npx", "vitest", "run"],
        "vitest_equivalence": ["eq.test.js"],
    },
    "groups": {
        "proxy": {"tests": ["backend/tests/test_proxy*.py"], "triggers": ["backend/docker/proxy/**"]},
        "proxy_e2e": {
            "slow": True,
            "tests": ["backend/tests/test_e2e.py"],
            "triggers": ["backend/docker/proxy/**"],
        },
        "mixed": {"slow": True, "tests": ["backend/tests/test_mixed.py::TestA::test_slow"], "triggers": []},
    },
}


def make_repo(root, files: dict[str, str]):
    for rel, text in files.items():
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")


@pytest.fixture
def repo(tmp_path):
    files = {
        "backend/__init__.py": "",
        "backend/a.py": "X = 1\n",
        "backend/b.py": "from backend import a\n",
        "backend/c.py": "def f():\n    import backend.b\n",
        "backend/typed.py": "from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    import backend.a\n",
        "backend/strref.py": "T = 'backend.other'\nimport importlib\nm = importlib.import_module('backend.a')\n",
        "backend/other.py": "Y = 2\n",
        "backend/tests/__init__.py": "",
        "backend/tests/conftest.py": "import sys\nsys.modules.get('backend.other')\nS = 'backend.other'\n",
        "backend/tests/test_a.py": "import backend.a\n",
        "backend/tests/test_c.py": "from backend.c import f\n",
        "backend/tests/test_typed.py": "import backend.typed\n",
        "backend/tests/test_strref.py": "import backend.strref\nPATCH = 'backend.other.Y'\n",
        "backend/tests/test_unrelated.py": "import backend.other\n",
        "backend/tests/test_producer.py": "import backend.other\n",
        "backend/tests/test_proxy_one.py": "def test(): pass\n",
        "backend/tests/test_e2e.py": "import backend.c\n",
        "backend/tests/test_mixed.py": "import backend.other\n",
        "backend/docker/proxy/addon.py": "Z = 3\n",
        "backend/data.json": "{}",
        "shared/__init__.py": "",
        "frontend/src/x.vue": "",
    }
    make_repo(tmp_path, files)
    return tmp_path


def sel(repo, paths, durations=None, cfg=CFG):
    return gate.select(repo, cfg, paths, gate.Graph.build(repo), durations)


def test_transitive_and_local_import_selected_unrelated_not(repo):
    s = sel(repo, ["backend/a.py"])
    assert "backend/tests/test_a.py" in s.default_files
    assert s.default_files["backend/tests/test_c.py"].startswith("imports backend/a.py via")
    assert "backend/tests/test_unrelated.py" not in s.default_files


def test_type_checking_import_is_not_a_dependency_but_literal_refs_are(repo):
    s = sel(repo, ["backend/a.py"])
    assert "backend/tests/test_typed.py" not in s.default_files
    # literal importlib.import_module in a source module counts
    assert "backend/tests/test_strref.py" in s.default_files
    # a module-name string in a test file (patch target) counts; in a source module it does not
    s = sel(repo, ["backend/other.py"])
    assert "backend/tests/test_strref.py" in s.default_files
    assert "backend/tests/test_unrelated.py" in s.default_files


def test_conftest_string_ref_does_not_select_everything(repo):
    s = sel(repo, ["backend/other.py"])
    assert "backend/tests/test_a.py" not in s.default_files
    assert "backend/tests/test_unrelated.py" in s.default_files


def test_changed_test_file_is_selected(repo):
    s = sel(repo, ["backend/tests/test_unrelated.py"])
    assert s.default_files == {"backend/tests/test_unrelated.py": "changed test file"}
    assert s.verdict == "partial"


def test_frontend_only_selects_vitest_and_producer(repo):
    s = sel(repo, ["frontend/src/x.vue"])
    assert s.vitest == "full"
    assert list(s.default_files) == ["backend/tests/test_producer.py"]
    assert not s.slow_targets
    cmds = dict(gate.plan_commands(s, 3))
    assert cmds["default"][-1] == "backend/tests/test_producer.py"
    assert gate.vitest_argv(CFG, s.vitest) == ["npx", "vitest", "run"]


def test_path_map_covers_subprocess_dependency_and_slow_group(repo):
    s = sel(repo, ["backend/docker/proxy/addon.py"])
    assert "backend/tests/test_proxy_one.py" in s.default_files
    assert "backend/tests/test_e2e.py" in s.slow_targets
    assert set(s.groups) == {"proxy", "proxy_e2e"}


def test_slow_runs_only_when_selected(repo):
    assert "backend/tests/test_e2e.py" not in sel(repo, ["backend/other.py"]).slow_targets
    s = sel(repo, ["backend/c.py"])
    assert "backend/tests/test_e2e.py" in s.slow_targets
    s = sel(repo, ["backend/other.py"])
    assert "backend/tests/test_mixed.py::TestA::test_slow" in s.slow_targets


def test_safety_files_force_full(repo):
    for path in ("pyproject.toml", "uv.lock", "backend/tests/conftest.py", "conftest.py"):
        s = sel(repo, [path])
        assert s.verdict == "full", path
        assert s.vitest == "full"
    assert [label for label, _ in gate.plan_commands(sel(repo, ["uv.lock"]), 2)] == ["default", "slow"]


def test_unmapped_file_selects_full_default_suite(repo):
    s = sel(repo, ["backend/data.json"])
    assert s.verdict == "full-default"
    assert any("fail-safe" in n for n in s.notes)
    assert gate.plan_commands(s, 2)[0][1] == ["-n", "2", "--dist", "worksteal", "-q"]


def test_docs_only_selects_nothing(repo):
    s = sel(repo, ["README.md", "docs/a.md", "frontend/dist/index.html"])
    assert s.verdict == "none"
    assert gate.plan_commands(s, 2) == []
    assert gate.vitest_argv(CFG, s.vitest) is None


def test_breadth_threshold_trips_by_time_share(repo):
    durations = {"files": {f: 1.0 for f in gate.list_test_files(repo)}}
    durations["files"]["backend/tests/test_a.py"] = 100.0
    assert sel(repo, ["backend/a.py"], durations).verdict == "full-default"
    assert sel(repo, ["backend/other.py"], durations).verdict == "partial"


def test_deleted_or_renamed_module_selects_its_importers(repo):
    (repo / "backend/a.py").unlink()
    s = sel(repo, ["backend/a.py", "backend/a2.py"])
    assert "backend/tests/test_a.py" in s.default_files


def test_parse_name_status_returns_both_rename_paths():
    text = "R100\told/x.py\tnew/x.py\nM\ty.py\nD\tz.py\n"
    assert gate.parse_name_status(text) == ["old/x.py", "new/x.py", "y.py", "z.py"]


def test_changed_paths_from_git(tmp_path):
    def run(*a):
        subprocess.run(["git", *a], cwd=tmp_path, check=True, capture_output=True)

    run("init", "-q", "-b", "main")
    run("config", "user.email", "t@t")
    run("config", "user.name", "t")
    (tmp_path / "a.py").write_text("1")
    run("add", ".")
    run("commit", "-qm", "init")
    run("checkout", "-qb", "feat")
    (tmp_path / "a.py").write_text("2")
    (tmp_path / "new.py").write_text("3")
    _mb, paths = gate.changed_paths(tmp_path, "main")
    assert paths == ["a.py", "new.py"]


def test_worker_count():
    assert gate.worker_count(4, 0.3, {}) == 4
    assert gate.worker_count(4, 4.0, {}) == 4  # our own previous gate
    assert gate.worker_count(4, 7.0, {}) == 2  # oversubscribed by other work
    assert gate.worker_count(16, 0, {}) == 4
    assert gate.worker_count(1, 9.0, {}) == 1
    assert gate.worker_count(4, 3.0, {"TEST_WORKERS": "2"}) == 2


def test_failure_exit_codes_and_summary_on_failure(repo):
    s = sel(repo, ["backend/a.py"])
    bad = gate.PhaseResult("default", ["pytest"], 1, 3.0)
    ok = gate.PhaseResult("slow", ["pytest"], 5, 1.0)  # 5 = nothing collected
    assert not gate.results_ok([bad, ok])
    assert gate.results_ok([ok])
    assert not gate.results_ok([gate.PhaseResult("vitest", ["npx"], 5, 1.0)])
    text = gate.summarize(s, "abc", 2, [bad], CFG)
    assert "**FAIL**" in text and "FAILED without a junit report" in text


def test_junit_counts(tmp_path):
    xml = tmp_path / "j.xml"
    xml.write_text(
        '<testsuites><testsuite><testcase classname="a.b" name="t1" time="0.5"/>'
        '<testcase classname="a.b" name="t2" time="1"><failure message="x"/></testcase>'
        '<testcase classname="a.b" name="t3" time="0"><skipped message="why"/></testcase></testsuite></testsuites>'
    )
    res = gate.parse_junit(tmp_path, xml)
    assert (res.tests, res.passed, res.failed, res.skipped) == (3, 1, 1, 1)
    assert res.skip_reasons == {"why": 1}


def test_serial_slow_group_runs_in_its_own_non_parallel_phase(repo):
    cfg = {**CFG, "groups": {**CFG["groups"], "proxy_e2e": {**CFG["groups"]["proxy_e2e"], "parallel": False}}}
    s = sel(repo, ["backend/docker/proxy/addon.py"], cfg=cfg)
    cmds = dict(gate.plan_commands(s, 3, cfg))
    assert cmds["slow-serial"][:2] == ["-n", "0"] and "--dist" not in cmds["slow-serial"]
    assert cmds["slow-serial"][-1] == "backend/tests/test_e2e.py"
    assert "backend/tests/test_e2e.py" not in cmds.get("slow", [])
    full = dict(gate.plan_commands(sel(repo, ["uv.lock"], cfg=cfg), 3, cfg))
    assert full["slow"][-1] == "slow and not group_proxy_e2e"
    assert full["slow-proxy_e2e"][-1] == "slow and group_proxy_e2e"


def test_slow_tests_are_not_selected_through_deep_import_chains(repo):
    # test_e2e imports backend.c which imports backend.b which imports backend.a (2 hops from a)
    s = sel(repo, ["backend/a.py"])
    assert "backend/tests/test_c.py" in s.default_files  # default tests follow the whole chain
    assert "backend/tests/test_e2e.py" not in s.slow_targets
    assert "backend/tests/test_e2e.py" in sel(repo, ["backend/c.py"]).slow_targets


def test_run_exits_nonzero_and_prints_summary_when_a_phase_fails(repo, monkeypatch, capsys):
    """--run with a stub runner: failing pytest phase -> exit 1, summary block with the failed id."""
    cfg = gate.load_config(gate.ROOT)
    failing = gate.PhaseResult("default", ["pytest"], 1, 1.0)
    failing.junit = gate.JunitResult(tests=1, failed=1, cases=[("a.py", "a.py::test_x", "failed", 0.1)])

    def stub_execute(sel, cfg_, workers, outdir, strict_proxy=False, results=None):
        results.append(failing)
        return results

    monkeypatch.setattr(gate, "load_config", lambda root=None: cfg)
    monkeypatch.setattr(gate, "changed_paths", lambda root, base: ("abc1234567", ["shared/tests/test_x.py"]))
    monkeypatch.setattr(gate, "execute", stub_execute)
    monkeypatch.setattr(gate.Graph, "build", classmethod(lambda cls, root=None: gate.Graph()))
    assert gate.main(["--run"]) == 1
    out = capsys.readouterr().out
    assert "### Test gate summary" in out and "**FAIL**" in out and "FAILED a.py::test_x" in out


def test_run_exits_zero_on_a_green_stub(repo, monkeypatch, capsys):
    cfg = gate.load_config(gate.ROOT)
    ok = gate.PhaseResult("default", ["pytest"], 0, 1.0)
    ok.junit = gate.JunitResult(tests=2, cases=[])

    def stub_execute(sel, cfg_, workers, outdir, strict_proxy=False, results=None):
        results.append(ok)
        return results

    monkeypatch.setattr(gate, "load_config", lambda root=None: cfg)
    monkeypatch.setattr(gate, "changed_paths", lambda root, base: ("abc1234567", ["shared/tests/test_x.py"]))
    monkeypatch.setattr(gate, "execute", stub_execute)
    monkeypatch.setattr(gate.Graph, "build", classmethod(lambda cls, root=None: gate.Graph()))
    assert gate.main(["--run"]) == 0
    assert "**PASS**" in capsys.readouterr().out


def _git_repo(path):
    run = lambda *a: subprocess.run(["git", *a], cwd=path, check=True, capture_output=True)  # noqa: E731
    run("init", "-q", "-b", "main")
    run("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "i")
    return run


def test_full_preflight_clean_on_branch_with_node_modules(tmp_path):
    _git_repo(tmp_path)
    (tmp_path / "frontend" / "node_modules").mkdir(parents=True)
    assert gate.full_preflight(tmp_path) == []


def test_full_preflight_reports_detached_head_and_missing_node_modules(tmp_path):
    run = _git_repo(tmp_path)
    run("checkout", "-q", "--detach")
    problems = gate.full_preflight(tmp_path)
    assert any("detached" in p for p in problems)
    assert any("node_modules" in p for p in problems)


def test_full_run_fails_fast_before_running_anything(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(gate, "full_preflight", lambda root: ["HEAD is detached: x"])

    def boom(*a, **k):
        raise AssertionError("execute must not run when the preflight fails")

    monkeypatch.setattr(gate, "execute", boom)
    assert gate.run_full({}, 1, True, False) == 2
    assert "HEAD is detached" in capsys.readouterr().err
