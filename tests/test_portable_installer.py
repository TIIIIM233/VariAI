# Isolated stdlib-unittest tests for the per-user VariAI MSI installer (task-215).
# Builds a real MSI from throwaway fake payload under a TemporaryDirectory,
# inspects the database read-only, and runs registration-free msiexec /a
# administrative extraction into an isolated temp TARGETDIR. Never installs
# (/i), registers, or uninstalls on the host; never touches real models,
# galleries, LOCALAPPDATA/VariAI user data, or running services. Stdlib only
# (no pytest import) so unittest discovery works in a build venv without pytest.
from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BUILD_PS1 = ROOT / 'desktop' / 'installer' / 'build_msi.ps1'
VERIFY_PS1 = ROOT / 'desktop' / 'installer' / 'verify_msi.ps1'

FILES = {
    'VariAI.exe': b'MZ fake VariAI launcher payload for installer test',
    'Starter.json': b'{ root: x, note: synthetic sample }',
    'AI编辑说明书.md': '# AI 编辑说明书 示例内容'.encode('utf-8'),
    'AI编辑说明书.html': '<!doctype html><meta charset=utf-8><title>AI编辑说明书</title>'.encode('utf-8'),
    '人工可视化编辑说明书.html': '<!doctype html><meta charset=utf-8><title>人工可视化编辑说明书</title>'.encode('utf-8'),
    '快速开始.txt': '快速开始：双击 VariAI.exe 打开中文界面。'.encode('utf-8'),
    '第三方许可/LICENSE.txt': b'Third-party license placeholder.',
    '第三方许可/NOTICE.txt': b'VariAI installer test notice.',
    'docs/desktop/visual.html': b'<html><body>visual manual</body></html>',
    'docs/desktop/ai.html': b'<html><body>ai guide</body></html>',
}


def _write_payload(root):
    for rel, data in FILES.items():
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)


def _run_powershell(script, args, timeout):
    powershell = shutil.which('powershell') or 'powershell.exe'
    cmd = [powershell, '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', str(script)] + args
    return subprocess.run(cmd, capture_output=True, timeout=timeout)


@unittest.skipUnless(sys.platform == 'win32', 'Windows-only installer build')
class PortableInstallerTests(unittest.TestCase):
    def test_build_verify_admin_extract_no_overwrite(self):
        if not BUILD_PS1.exists() or not VERIFY_PS1.exists():
            self.skipTest('installer scripts not present in this worktree')
        with tempfile.TemporaryDirectory(prefix='variai-msi-test-') as td:
            tmp = Path(td)
            fake_dist = tmp / 'VariAI'
            _write_payload(fake_dist)
            msi = tmp / 'VariAI-Setup-x64.msi'
            rb = _run_powershell(BUILD_PS1, ['-DistDir', str(fake_dist), '-OutMsi', str(msi)], 240)
            self.assertEqual(rb.returncode, 0, 'build out=' + rb.stdout.decode('utf-8', 'replace') + ' err=' + rb.stderr.decode('utf-8', 'replace'))
            self.assertTrue(msi.exists() and msi.stat().st_size > 0)
            self.assertEqual(msi.read_bytes()[:4], bytes([208, 207, 17, 224]))
            rb2 = _run_powershell(BUILD_PS1, ['-DistDir', str(fake_dist), '-OutMsi', str(msi)], 240)
            self.assertNotEqual(rb2.returncode, 0, 'second build must not overwrite')
            self.assertIn(b'refusing to overwrite', rb2.stderr + rb2.stdout)
            rv = _run_powershell(VERIFY_PS1, ['-MsiPath', str(msi)], 120)
            vout = rv.stdout.decode('utf-8', 'replace')
            verr = rv.stderr.decode('utf-8', 'replace')
            self.assertEqual(rv.returncode, 0, 'verify out=' + vout + ' err=' + verr)
            data = json.loads(vout)
            chk = data['checks']
            for k in ['x64Template', 'purePerUser', 'installChainOk', 'userShortcuts', 'associationFree', 'dataDirNotManaged', 'embeddedCabinet', 'countsConsistent']:
                self.assertIs(chk.get(k), True, k + ' => ' + json.dumps(chk, ensure_ascii=False))
            self.assertEqual(data['counts']['files'], len(FILES))
            self.assertEqual(data['counts']['shortcuts'], 2)
            props = data['properties']
            self.assertEqual(props['ProductName'], 'VariAI')
            self.assertTrue(str(props['ProductVersion']).startswith('0.1.0'))
            self.assertIn(props.get('ALLUSERS'), (None, ''))
            self.assertIn(props.get('MSIINSTALLPERUSER'), (None, ''))
            dirs = data['directories']
            self.assertTrue(any(d['key'] == 'LocalAppDataFolder' and d['parent'] == 'TARGETDIR' for d in dirs))
            self.assertTrue(any(d['key'] == 'INSTALLDIR' and d['parent'] == 'LOCALPROGRAMS' for d in dirs))
            sc_dirs = sorted(s['directory'] for s in data['shortcuts'])
            self.assertEqual(sc_dirs, ['DesktopFolder', 'ProgramMenuFolder'])
            extract = tmp / 'admin'
            logf = tmp / 'admin.log'
            ra = subprocess.run([
                'msiexec.exe', '/a', str(msi), '/qn',
                'TARGETDIR=' + str(extract), '/l*v', str(logf),
            ], capture_output=True, timeout=240)
            if ra.returncode != 0:
                tail = logf.read_text(encoding='utf-8', errors='replace')[-3000:] if logf.exists() else ''
                self.fail('admin extract rc=%s log=%s err=%s' % (ra.returncode, tail, ra.stderr.decode('utf-8', 'replace')))
            self.assertTrue(extract.exists(), 'admin extraction dir missing')
            exe_hits = [p for p in extract.rglob('VariAI.exe') if p.is_file()]
            self.assertTrue(exe_hits, 'VariAI.exe not found in admin image')
            install_root = exe_hits[0].parent
            for rel, payload in FILES.items():
                target = install_root / rel
                self.assertTrue(target.is_file(), 'missing extracted: ' + rel + ' at ' + str(target))
                self.assertEqual(target.read_bytes(), payload, 'bytes/name mismatch: ' + rel)


if __name__ == '__main__':
    unittest.main()