"""Black-box CLI tests for the offline variai-edit skill; a fake subprocess.run replaces the trusted checker."""
import importlib.util, io, json, os, subprocess, tempfile, unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock
WORKTREE = Path(__file__).resolve().parents[1]
SCRIPT = WORKTREE / ".agents" / "skills" / "variai-edit" / "scripts" / "variai_edit.py"
MODEL, OPS = "demo.json", "demo.json.ops.json"
LAYOUT, SUBGRAPHS = "demo.layout.json", "demo.json.subgraphs.json"
ORIGINAL = '{"version": 2, "variables": {"x": {"dtype": "float32", "shape": ["B", "N"]}, "b": {"dtype": "float32", "shape": ["B", "N"]}, "y": {"dtype": "float32"}}, "modules": {"join": {"op": "concat", "inputs": ["x", "b"], "outputs": ["y"], "axis": 1}}}'
EDITED = ORIGINAL.replace('"axis": 1', '"axis": 0')
OPS_TEXT = '{"version":1,"ops":[]}'
LAYOUT_TEXT = '{"version":1,"nodes":{}}'
SUBGRAPHS_TEXT = '{"version":1,"bindings":[]}'

class FakeChecker:
    issues = [{"path": "modules.join", "message": "axis 9 out of range"}]
    responses = {
        "ok": (0, {"ok": True, "shapes": {"y": ["2 * B", "N"]}, "issues": [], "warnings": []}),
        "warning": (0, {"ok": True, "shapes": {"y": ["2 * B", "N"]}, "issues": [], "warnings": ["layout not checked"]}),
        "issues1": (1, {"ok": False, "issues": issues}), "okfalse": (0, {"ok": False, "issues": issues}), "pseudo": (0, {"ok": True, "issues": issues}),
        "nonzero": (2, {"ok": True, "issues": []}), "garbage": (0, "not JSON"),
    }
    def __init__(self):
        self.calls, self.on_call, self.mode = [], None, "ok"
    def __call__(self, argv, **kwargs):
        stage = Path(argv[2]); ops = stage.with_name(stage.name + ".ops.json")
        self.calls.append({"argv": [str(a) for a in argv], "shell": kwargs.get("shell"), "stage": stage,
                           "candidate": stage.read_bytes() if stage.is_file() else None,
                           "ops": ops.read_bytes() if ops.is_file() else None})
        if self.on_call: self.on_call()
        rc, body = self.responses[self.mode]
        return subprocess.CompletedProcess(argv, rc, stdout=body if isinstance(body, str) else json.dumps(body), stderr="")
def load_cli():
    spec = importlib.util.spec_from_file_location("variai_edit_under_test", SCRIPT)
    mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
    assert callable(getattr(mod, "main", None)), f"skill script has no main(): {SCRIPT}"
    return mod

class SkillTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.dir = self.root / "models"; self.dir.mkdir()
        self.model, self.ops = self.dir / MODEL, self.dir / OPS
        for path, text in ((self.model, ORIGINAL), (self.ops, OPS_TEXT), (self.dir / LAYOUT, LAYOUT_TEXT),
                           (self.dir / "notes.txt", "unrelated"), (self.dir / "other.json", "{}")):
            path.write_bytes(text.encode("utf-8"))
        self.new = self.root / "new" / MODEL; self.new.parent.mkdir(); self.new.write_bytes(EDITED.encode("utf-8"))
        self.checker = self.root / "VariAI.exe"; self.checker.write_bytes(b"")
        self.fake = FakeChecker(); self.enterContext(mock.patch("subprocess.run", self.fake))
        self.cli = load_cli()
    def call(self, argv, mode="ok"):
        self.fake.mode = mode
        out, err = io.TextIOWrapper(io.BytesIO(), encoding="utf-8"), io.TextIOWrapper(io.BytesIO(), encoding="utf-8")
        with redirect_stdout(out), redirect_stderr(err):
            rc = self.cli.main(argv)
        out.flush(); err.flush()
        stdout, stderr = out.buffer.getvalue().decode("utf-8", "replace"), err.buffer.getvalue().decode("utf-8", "replace")
        try: return rc, json.loads(stdout), stdout, stderr
        except json.JSONDecodeError: return rc, None, stdout, stderr
    def ok(self, argv, mode="ok"):
        rc, data, out, err = self.call(argv, mode=mode)
        self.assertEqual(rc, 0, msg=f"{argv[0]} failed: {out}\n{err}")
        self.assertIsInstance(data, dict, msg=out); self.assertIs(data.get("ok"), True, msg=out)
        return data
    def refused(self, argv, *words, mode="ok"):
        rc, data, out, err = self.call(argv, mode)
        self.assertNotEqual(rc, 0, msg=f"expected non-zero exit: {out}\n{err}")
        self.assertIsInstance(data, dict, msg=f"expected one JSON object: {out!r}\n{err}")
        self.assertIs(data.get("ok"), False, msg=out)
        message = str(data.get("error") or ""); self.assertTrue(message.strip(), msg=f"failure needs a readable error: {out}")
        for word in words: self.assertIn(word, message.lower(), msg=f"missing {word!r} in failure: {out}")
        return data
    def base(self, insp):
        return insp["base"] if isinstance(insp["base"], str) else json.dumps(insp["base"], ensure_ascii=False, separators=(",", ":"))
    def prepare(self, candidate=None):
        base = self.base(self.ok(["inspect", str(self.model)]))
        return base, self.ok(self.preview_args(base, candidate))["token"]
    def preview_args(self, base, candidate=None, model=None):
        return ["preview", str(model or self.model), "--candidate", str(candidate or self.new), "--checker", str(self.checker), "--base", base]
    def apply_args(self, base, token, stopped=True, candidate=None, model=None):
        argv = ["apply", str(model or self.model), "--candidate", str(candidate or self.new), "--checker", str(self.checker), "--base", base, "--expect", token]
        return argv + ["--stopped"] if stopped else argv
    def snapshot(self):
        return {p.relative_to(self.dir).as_posix(): p.read_bytes() for p in self.dir.rglob("*") if p.is_file() and not p.is_symlink()}
    def assert_checker_call(self, call):
        stage = call["stage"]
        self.assertEqual(Path(call["argv"][0]).resolve(), self.checker.resolve()); self.assertEqual(call["argv"][1], "check")
        self.assertFalse(call["shell"]); self.assertEqual(stage.name, MODEL)
        self.assertNotEqual(stage.parent.resolve(), self.dir.resolve())
        self.assertEqual((call["candidate"], call["ops"]), (self.new.read_bytes(), self.ops.read_bytes()))
        self.assertFalse(stage.exists(), "temporary check directory must be cleaned up")

    def test_inspect_preview_apply_backup_target_unique_and_index(self):
        before = self.snapshot(); insp = self.ok(["inspect", str(self.model)])
        self.assertEqual((self.fake.calls, set(insp["sidecars"])), ([], {OPS, LAYOUT}))
        self.assertTrue(insp["base"]); self.assertIsInstance(insp["summary"], dict)
        self.assertEqual(self.snapshot(), before)
        base = self.base(insp); original = self.model.read_bytes(); ops_bytes = self.ops.read_bytes()
        layout_bytes = (self.dir / LAYOUT).read_bytes(); candidate_bytes = self.new.read_bytes()
        preview = self.ok(self.preview_args(base)); self.assertTrue(preview["token"])
        self.assertIn('"axis": 1', preview["diff"]); self.assertIn('"axis": 0', preview["diff"])
        self.assertEqual((preview["shapes"], preview["warnings"]), ({"y": ["2 * B", "N"]}, []))
        self.assertEqual(len(self.fake.calls), 1); self.assert_checker_call(self.fake.calls[0])
        self.assertEqual(self.snapshot(), before)
        applied = self.ok(self.apply_args(base, preview["token"])); backup = Path(applied["backup"])
        self.assertTrue(backup.is_dir()); self.assertIn(applied["backup"], str(applied.get("restore", "")))
        self.assertEqual(self.model.read_bytes(), candidate_bytes)
        self.assertEqual((self.ops.read_bytes(), (self.dir / LAYOUT).read_bytes()), (ops_bytes, layout_bytes))
        self.assertEqual([(backup / n).read_bytes() for n in (MODEL, OPS, LAYOUT)], [original, ops_bytes, layout_bytes])
        self.assertEqual({p.name for p in backup.iterdir()}, {MODEL, OPS, LAYOUT})
        self.assertEqual(len(self.fake.calls), 2); self.assert_checker_call(self.fake.calls[1])
        after = self.snapshot()
        self.refused(self.preview_args(base, candidate=self.model, model=backup / MODEL), "备份")
        self.assertEqual(self.snapshot(), after)
        second = self.root / "second" / MODEL; second.parent.mkdir(); second.write_bytes(original)
        new_base = self.base(self.ok(["inspect", str(self.model)]))
        self.refused(self.apply_args(new_base, preview["token"], candidate=second), "token")
        self.assertEqual(self.snapshot(), after)
        second_token = self.ok(self.preview_args(new_base, second))["token"]
        second_backup = Path(self.ok(self.apply_args(new_base, second_token, candidate=second))["backup"])
        self.assertNotEqual(backup, second_backup)
        self.assertEqual(((second_backup / MODEL).read_bytes(), self.model.read_bytes(), (backup / MODEL).read_bytes()), (candidate_bytes, original, original))
        (self.dir / SUBGRAPHS).write_bytes(SUBGRAPHS_TEXT.encode("utf-8"))
        insp = self.ok(["inspect", str(self.model)]); self.assertEqual(set(insp["sidecars"]), {OPS, LAYOUT, SUBGRAPHS})
        sub_base = self.base(insp); before_sub = self.snapshot()
        self.refused(self.preview_args(sub_base), "子图"); self.refused(self.apply_args(sub_base, "dummy-token"), "子图")
        self.assertEqual((self.snapshot(), (self.dir / SUBGRAPHS).read_bytes()), (before_sub, SUBGRAPHS_TEXT.encode("utf-8")))

    def test_conflicts_recheck_and_targets_refuse_without_writing(self):
        insp = self.ok(["inspect", str(self.model)]); base0 = self.base(insp); before = self.snapshot()
        self.refused(self.preview_args(base0, candidate=self.model), "候选")
        self.refused(self.preview_args(base0, candidate=SCRIPT), "自身")
        self.refused(self.preview_args(base0, model=self.ops), "伴随")
        self.assertEqual((self.fake.calls, self.snapshot()), ([], before))
        base, token = self.prepare(); original = self.model.read_bytes(); candidate = self.new.read_bytes()
        ops_original = self.ops.read_bytes(); drifted = ops_original + b" "
        self.fake.on_call = lambda: self.ops.write_bytes(drifted)
        self.refused(self.apply_args(base, token), "基线"); self.fake.on_call = None
        self.assertEqual((len(self.fake.calls), self.model.read_bytes(), self.ops.read_bytes()), (2, original, drifted))
        self.assertEqual([p for p in self.dir.iterdir() if p.is_dir()], [])
        self.ops.write_bytes(ops_original)
        self.refused(self.apply_args(base, token, stopped=False), "--stopped", "停止"); self.assertEqual(self.snapshot(), before)
        self.refused(self.apply_args(base, "wrong-token"), "token")
        self.new.write_bytes(candidate + b" "); self.refused(self.apply_args(base, token), "token")
        self.assertEqual(self.snapshot(), before); self.new.write_bytes(candidate)
        self.ops.write_bytes(ops_original + b"!"); drifted_ops = self.snapshot()
        self.refused(self.apply_args(base, token), "base")
        self.assertEqual((self.model.read_bytes(), self.snapshot()), (original, drifted_ops)); self.assertEqual(len(self.fake.calls), 2)
        with self.model.open("ab") as fh: fh.write(b" ")
        drifted_main = (self.model.read_bytes(), self.snapshot()); self.refused(self.preview_args(base), "base")
        self.assertEqual((self.model.read_bytes(), self.snapshot()), drifted_main)

    def test_checker_failures_preserve_issues_and_warnings_pass(self):
        base = self.base(self.ok(["inspect", str(self.model)])); original, before = self.model.read_bytes(), self.snapshot()
        issues = [{"path": "modules.join", "message": "axis 9 out of range"}]
        for mode in ("issues1", "okfalse", "pseudo", "garbage", "nonzero"):
            with self.subTest(mode=mode):
                data = self.refused(self.preview_args(base), mode=mode); self.assertEqual(self.snapshot(), before)
                if mode in ("issues1", "okfalse", "pseudo"): self.assertEqual(data["issues"], issues)
        preview = self.ok(self.preview_args(base), mode="warning")
        self.assertEqual((preview["shapes"], preview["warnings"]), ({"y": ["2 * B", "N"]}, ["layout not checked"]))
        data = self.refused(self.apply_args(base, preview["token"]), mode="issues1")
        self.assertEqual((self.model.read_bytes(), data["issues"], self.snapshot()), (original, issues, before))

    def test_invalid_candidates_are_refused_before_checker(self):
        base = self.base(self.ok(["inspect", str(self.model)])); before = self.snapshot()
        cases = {
            "identical": (ORIGINAL, "相同"), "version 3": (EDITED.replace('"version": 2', '"version": 3'), "version"),
            "duplicate key": (EDITED.replace('"axis": 0', '"axis": 0, "axis": 1'), "重复"),
            "non-finite": (EDITED.replace('"axis": 0', '"axis": NaN'), "非有限"),
        }
        for name, (text, keyword) in cases.items():
            with self.subTest(name):
                candidate = self.root / "bad" / name.replace(" ", "-") / MODEL; candidate.parent.mkdir(parents=True)
                candidate.write_bytes(text.encode("utf-8")); self.refused(self.preview_args(base, candidate), keyword)
        self.assertEqual((self.fake.calls, self.snapshot()), ([], before))

    def test_symlink_targets_are_refused_when_supported(self):
        link = self.root / "linked.json"
        try:
            os.symlink(self.model, link)
        except (OSError, NotImplementedError):
            self.skipTest("symlink creation is not permitted in this environment")
        before = self.snapshot(); base = self.base(self.ok(["inspect", str(self.model)]))
        self.refused(self.preview_args(base, model=link), "链接")
        candidate_link = self.root / "linked-candidate.json"; os.symlink(self.new, candidate_link)
        self.refused(self.preview_args(base, candidate=candidate_link), "链接")
        self.assertEqual(self.snapshot(), before)

if __name__ == "__main__":
    unittest.main(verbosity=2)
