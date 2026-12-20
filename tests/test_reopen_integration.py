"""In-memory LocalTransport to bridge to NativeSession reopen/rollback; synthetic temp JSON only, no real window, service or process."""
from __future__ import annotations

import json
import queue
import sys
import tempfile
import unittest
from pathlib import Path

_WT = Path(__file__).resolve().parent.parent
if str(_WT) not in sys.path:
    sys.path.insert(0, str(_WT))

from desktop import gui  # noqa: E402
import desktop.native_window as nw  # noqa: E402
from test_native_reopen import FakeLock, make_services  # noqa: E402


def _write_model(path, axis):
    path.write_text(
        json.dumps({
            "version": 2,
            "variables": {"x": {"dtype": "float32", "shape": [axis]}},
            "modules": {},
        }),
        encoding="utf-8",
    )


class ReopenIntegrationTests(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.tmp = self._td.name
        root = Path(self.tmp)
        self.model_path = root / "synthetic.json"
        self.q = queue.Queue()
        _write_model(self.model_path, 7)
        self.lock = FakeLock(self.model_path)
        self.services = make_services()
        transport = nw._real_transport_factory(self.q.put, self.model_path, root / "lib")
        self.session = nw.NativeSession(
            gui=gui,
            services=self.services,
            transport=transport,
            transport_factory=nw._real_transport_factory,
            dispatch=self.q.put,
            queue_obj=self.q,
            model_path=self.model_path,
            lock=self.lock,
            resource_root=root,
            base=root,
            library_dir=root / "lib",
            registry_isolation=nw._real_registry_isolation,
            activate_ops=nw._real_activate_ops,
        )

    def tearDown(self):
        self._td.cleanup()

    def _shape(self):
        return json.loads(self.session.transport.state.text)["variables"]["x"]["shape"]

    def _reopen(self):
        response = self.session.transport.request({
            "id": 10,
            "method": "POST",
            "path": "/api/desktop/action",
            "headers": {
                "Host": "variai.invalid",
                "Origin": "https://variai.invalid",
                "Content-Type": "application/json",
                "X-VariAI-Request": "1",
            },
            "body": json.dumps({"action": "reopen"}),
        })
        self.assertEqual(response["status"], 200, response)
        return self.session._drain_queue()

    def test_reopen_cancel_refresh_badjson_samepath_stale_lock_missing(self):
        s = self.session
        p = self.model_path
        lock = self.lock
        services = self.services

        _write_model(p, 13)
        self.assertEqual(self._shape(), [7])

        services.confirm_switch.return_value = False
        self.assertFalse(self._reopen())
        self.assertEqual(self._shape(), [7])
        self.assertEqual(s.generation, 0)
        self.assertIs(s.lock, lock)
        self.assertFalse(lock.released)

        services.confirm_switch.return_value = True
        events = self._reopen()
        self.assertEqual(events, [{"event": "reload", "title": p.name}])
        self.assertEqual(self._shape(), [13])
        self.assertEqual(s.generation, 1)
        self.assertTrue(s._is_stale_write({"method": "PUT", "generation": 0}))
        self.assertFalse(lock.released)
        self.assertIs(s.lock, lock)

        current_transport = s.transport
        p.write_text("broken", encoding="utf-8")
        self.assertFalse(self._reopen())
        self.assertIs(s.transport, current_transport)
        self.assertEqual(s.generation, 1)
        self.assertEqual(self._shape(), [13])
        self.assertFalse(lock.released)
        self.assertEqual(p.read_text(encoding="utf-8"), "broken")

        _write_model(p, 16)
        opened = s._open_chosen(p)
        self.assertEqual(opened["event"], "reload")
        self.assertEqual(opened["title"], p.name)
        self.assertEqual(s.generation, 2)
        self.assertEqual(self._shape(), [16])
        self.assertFalse(lock.released)
        self.assertIs(s.lock, lock)

        p.unlink()
        before_missing = s.transport
        self.assertFalse(self._reopen())
        self.assertIs(s.transport, before_missing)
        self.assertEqual(s.generation, 2)
        self.assertEqual(self._shape(), [16])
        self.assertFalse(lock.released)
        self.assertIs(s.lock, lock)


if __name__ == "__main__":
    unittest.main(verbosity=2)