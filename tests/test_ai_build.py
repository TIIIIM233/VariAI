"""Isolated tests for freezing the live-edit engine's read-only plan scripts (task-162).

No PyInstaller run, no build, no executable and no real example model are
touched here; tests only inspect the generated argv and copy synthetic files.
"""

from __future__ import annotations

import importlib.util
import pathlib
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
MOD_PATH = ROOT / "desktop" / "build_release.py"

_spec = importlib.util.spec_from_file_location("variai_build_release_live_test", MOD_PATH)
br = importlib.util.module_from_spec(_spec)
assert _spec.loader is not None
_spec.loader.exec_module(br)

SKILL_SCRIPTS_REL = pathlib.Path(".agents") / "skills" / "variai-edit" / "scripts"


def _values(argv, flag):
    return [argv[index + 1] for index, item in enumerate(argv) if item == flag and index + 1 < len(argv)]


class AiBuildTests(unittest.TestCase):
    def _argv(self, root, mode="onefile"):
        root = pathlib.Path(root)
        return br.build_pyinstaller_argv(
            python_exe="python", root=root,
            generated_dir=root / "gen", distpath=root / "dist",
            workpath=root / "work", specpath=root / "spec",
            mode=mode, name="VariAI.CLI")

    def test_repo_skill_scripts_are_on_pyi_paths_and_graph_deps_frozen(self):
        with tempfile.TemporaryDirectory(prefix="variai-ai-build-") as tmp:
            fake_root = pathlib.Path(tmp) / "fake-repo"
            for mode in ("onefile", "onedir"):
                with self.subTest(mode=mode):
                    argv = self._argv(fake_root, mode)
                    paths = _values(argv, "--paths")
                    expected = str(fake_root / SKILL_SCRIPTS_REL)
                    self.assertIn(expected, paths,
                                  "PyInstaller must be able to import the repo skill scripts")
                    self.assertIn(str(fake_root), paths)
                    self.assertIn(str(fake_root / "src"), paths)
                    hidden = _values(argv, "--hidden-import")
                    for module in ("variai_graph", "variai_edit", "variai_params",
                                   "variai_ports", "desktop.ai_commands",
                                   "desktop.ai_live", "desktop.ai_mailbox"):
                        self.assertIn(module, hidden,
                                      "frozen build must include " + module)
                    # No external/user skill directory or installed package path.
                    for path in paths:
                        low = path.replace("\\", "/").lower()
                        self.assertNotIn(".dsh", low)
                        self.assertNotIn("site-packages", low)
                        if "variai-edit" in low:
                            self.assertTrue(low.startswith(str(fake_root).replace("\\", "/").lower()),
                                            "only the repo skills path may be added: " + path)

    def test_real_repo_argv_keeps_existing_flags_and_freezes_worktree_scripts(self):
        argv = self._argv(ROOT, "onedir")
        expected_scripts = str(ROOT / SKILL_SCRIPTS_REL)
        self.assertIn(expected_scripts, _values(argv, "--paths"))
        self.assertEqual(pathlib.Path(expected_scripts).resolve().parent.parent,
                         (ROOT / ".agents" / "skills").resolve())
        hidden = _values(argv, "--hidden-import")
        for module in ("tkinter", "desktop.gui", "desktop.bridge",
                       "desktop.library_cli", "desktop.native_window",
                       "desktop.local_transport", "variai_graph"):
            self.assertIn(module, hidden)
        # Existing resource/static flags remain untouched.
        add_data = _values(argv, "--add-data")
        static = str(ROOT / "src" / "vari_ai" / "app" / "static")
        self.assertTrue(any(item.startswith(static + ";") or item.startswith(static + ":")
                            for item in add_data), add_data)
        self.assertIn("--onedir", argv)
        self.assertIn("--noupx", argv)
        self.assertEqual(argv[-1], str(ROOT / "desktop" / "launcher.py"))
        # The skill *bundle* destination is separate; only scripts are put on --paths.
        self.assertNotIn(str(ROOT / ".agents" / "skills" / "variai-edit"), _values(argv, "--paths"))

    def test_portable_skill_copy_includes_live_client_and_graph_scripts(self):
        with tempfile.TemporaryDirectory(prefix="variai-ai-build-skill-") as tmp:
            tmp_path = pathlib.Path(tmp)
            skill = tmp_path / ".agents" / "skills" / "variai-edit"
            (skill / "references").mkdir(parents=True)
            (skill / "scripts").mkdir(parents=True)
            (skill / "examples").mkdir(parents=True)
            (skill / "SKILL.md").write_text("skill", encoding="utf-8")
            (skill / "references" / "library.md").write_text("lib", encoding="utf-8")
            (skill / "references" / "live.md").write_text("live", encoding="utf-8")
            for name in ("variai_graph.py", "variai_edit.py", "variai_params.py",
                         "variai_ports.py", "variai_live.py"):
                (skill / "scripts" / name).write_text("# " + name + "\n", encoding="utf-8")
            (skill / "examples" / "branches.json").write_text("{}", encoding="utf-8")
            # Forbidden noise must not be copied.
            (skill / "scripts" / "__pycache__").mkdir()
            (skill / "scripts" / "__pycache__" / "variai_graph.cpython-311.pyc").write_bytes(b"pyc")
            (skill / "examples" / "model.json").write_text("{}", encoding="utf-8")
            stage = tmp_path / "stage"
            result = br.copy_portable_skills(root=tmp_path, stage_top=stage)
            self.assertFalse(result.get("skipped"), result)
            copied = set(result["files"])
            for rel in ("scripts/variai_graph.py", "scripts/variai_edit.py",
                        "scripts/variai_params.py", "scripts/variai_ports.py",
                        "scripts/variai_live.py", "references/live.md", "SKILL.md"):
                self.assertIn(rel, copied)
            self.assertNotIn("examples/model.json", copied)
            self.assertFalse(any("__pycache__" in name or name.endswith(".pyc") for name in copied))
            for rel in copied:
                self.assertTrue((stage / "skills" / "variai-edit" / rel).is_file(), rel)

    def test_build_release_has_no_installed_skill_dependency(self):
        src = MOD_PATH.read_text(encoding="utf-8")
        self.assertNotIn(".dsh", src)
        self.assertNotIn("USERPROFILE", src)
        # The only skill constants point at the repo-relative tree.
        self.assertIn('SKILL_BUNDLE_REL = pathlib.Path(".agents") / "skills" / "variai-edit"', src)
        self.assertIn("SKILL_SCRIPTS_REL", src)


if __name__ == "__main__":
    unittest.main(verbosity=2)
