#!/usr/bin/env python3
'''可选 symbolic extra 与离线 sympy/mpmath 打包接入的单元测试。

直接运行：python -B tests/test_symbolic_packaging.py
'''
from __future__ import annotations

import os
import pathlib
import subprocess
import sys
import tempfile
import tomllib
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'desktop'))

import build_release as br  # noqa: E402


def _write(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding='utf-8')


def _has_flag(argv, flag, pkg):
    for j, a in enumerate(argv):
        if a == flag and j + 1 < len(argv) and argv[j + 1] == pkg:
            return True
    return False


class TestSymbolicPackaging(unittest.TestCase):
    def test_pyproject_symbolic_extra_optional(self):
        data = tomllib.loads((ROOT / 'pyproject.toml').read_text(encoding='utf-8'))
        deps = list(data.get('project', {}).get('dependencies', []))
        self.assertFalse(any('sympy' in d.lower() for d in deps))
        opt = data.get('project', {}).get('optional-dependencies', {})
        self.assertIn('symbolic', opt)
        symbolic = ' '.join(opt['symbolic']).lower()
        self.assertIn('sympy', symbolic)
        self.assertIn('mpmath', symbolic)
        self.assertIn('solver', opt)
        self.assertTrue(any('z3' in d.lower() for d in opt['solver']))

    def test_argv_uses_hidden_import_not_collect_all(self):
        with tempfile.TemporaryDirectory() as td:
            t = pathlib.Path(td)
            argv_on = br.build_pyinstaller_argv(
                python_exe=sys.executable, root=ROOT, generated_dir=t / 'gen',
                distpath=t / 'dist', workpath=t / 'build', specpath=t,
                include_z3=True, include_symbolic=True, name='VariAI.CLI', mode='onedir')
            self.assertTrue(_has_flag(argv_on, '--hidden-import', 'sympy'), argv_on)
            self.assertTrue(_has_flag(argv_on, '--hidden-import', 'mpmath'), argv_on)
            self.assertFalse(_has_flag(argv_on, '--collect-all', 'sympy'))
            self.assertFalse(_has_flag(argv_on, '--collect-all', 'mpmath'))
            self.assertTrue(_has_flag(argv_on, '--collect-all', 'z3'), 'z3 收集不应受影响')
            argv_off = br.build_pyinstaller_argv(
                python_exe=sys.executable, root=ROOT, generated_dir=t / 'gen',
                distpath=t / 'dist', workpath=t / 'build', specpath=t,
                include_z3=False, include_symbolic=False, name='VariAI.CLI', mode='onedir')
            off = ' '.join(argv_off)
            self.assertNotIn('sympy', off)
            self.assertNotIn('mpmath', off)
            argv_default = br.build_pyinstaller_argv(
                python_exe=sys.executable, root=ROOT, generated_dir=t / 'gen',
                distpath=t / 'dist', workpath=t / 'build', specpath=t)
            self.assertNotIn('sympy', ' '.join(argv_default))

    def test_probe_discovers_both_dist_info_layouts(self):
        with tempfile.TemporaryDirectory() as td:
            t = pathlib.Path(td)
            site_root = t / 'offline-pkgs'
            sym_dist = site_root / 'sympy-1.14.0-py313' / 'Lib' / 'site-packages'
            sym_di = sym_dist / 'sympy-1.14.0.dist-info'
            _write(sym_dist / 'sympy' / '__init__.py', '')
            _write(sym_di / 'METADATA', '''Metadata-Version: 2.1
Name: sympy
Version: 1.14.0
Summary: synthetic offline package
License: BSD-3-Clause''')
            _write(sym_di / 'licenses' / 'LICENSE', 'SYMPY-LICENSE')
            mpm_dist = site_root / 'mpmath-1.3.0-py313' / 'Lib' / 'site-packages'
            mpm_di = mpm_dist / 'mpmath-1.3.0.dist-info'
            _write(mpm_dist / 'mpmath' / '__init__.py', '')
            _write(mpm_di / 'METADATA', '''Metadata-Version: 2.1
Name: mpmath
Version: 1.3.0
Summary: synthetic offline package
License: BSD-3-Clause''')
            _write(mpm_di / 'LICENSE', 'MPMATH-LICENSE')
            pythonpath = str(sym_dist) + os.pathsep + str(mpm_dist)
            with mock.patch.dict(os.environ, {'PYTHONPATH': pythonpath}):
                data = br.probe_target_python(subprocess.run, sys.executable)
            specs = data.get('specs', {})
            versions = data.get('versions', {})
            dists = data.get('dists', {})
            self.assertIs(specs.get('sympy'), True, specs)
            self.assertIs(specs.get('mpmath'), True, specs)
            self.assertEqual(versions.get('sympy'), '1.14.0', versions)
            self.assertEqual(versions.get('mpmath'), '1.3.0', versions)
            sym_paths = [pathlib.Path(x) for x in dists.get('sympy', {}).get('license_files', [])]
            mpm_paths = [pathlib.Path(x) for x in dists.get('mpmath', {}).get('license_files', [])]
            self.assertTrue(
                any(q.name == 'LICENSE' and 'licenses' in q.parts and 'sympy-1.14.0.dist-info' in q.parts for q in sym_paths),
                sym_paths)
            self.assertTrue(
                any(q.name == 'LICENSE' and q.parent.name == 'mpmath-1.3.0.dist-info' for q in mpm_paths),
                mpm_paths)

    def test_gather_dist_info_licenses(self):
        with tempfile.TemporaryDirectory() as td:
            t = pathlib.Path(td)
            dest = t / 'third_party'
            root = t / 'repo'
            sym_lic = t / 'sympy-1.14.0.dist-info' / 'licenses' / 'LICENSE'
            mpm_lic = t / 'mpmath-1.3.0.dist-info' / 'LICENSE'
            _write(sym_lic, 'SYMPY-LICENSE-CONTENT')
            _write(mpm_lic, 'MPMATH-LICENSE-CONTENT')
            probe = {
                'python': '3.14.4', 'platform': 'win32',
                'versions': {'sympy': '1.14.0', 'mpmath': '1.3.0'},
                'dists': {
                    'sympy': {'version': '1.14.0', 'license_files': [str(sym_lic)], 'metadata_file': None},
                    'mpmath': {'version': '1.3.0', 'license_files': [str(mpm_lic)], 'metadata_file': None},
                },
                'python_license': None, 'tcl_tk_licenses': [],
            }
            copied = br.gather_licenses(dest, probe, root)
            copied_names = [n for n, _src in copied]
            self.assertIn('sympy-LICENSE', copied_names)
            self.assertIn('mpmath-LICENSE', copied_names)
            self.assertTrue((dest / 'sympy-LICENSE').is_file())
            self.assertTrue((dest / 'mpmath-LICENSE').is_file())
            index = dest / '许可说明.txt'
            self.assertTrue(index.is_file())
            text = index.read_text(encoding='utf-8')
            self.assertIn('sympy', text)
            self.assertIn('mpmath', text)


if __name__ == '__main__':
    unittest.main(verbosity=2)