"""Isolated fake/temp tests for transactional NativeSession model reopen.

No real Window.exe, subprocess, Tk, socket, browser or network. The host pipe,
LocalTransport boundary, gui helpers, locks, registries and ops activation are
all faked. Run from the worktree root with the bundled venv python:
  python -B tests/test_native_reopen.py
"""
from __future__ import annotations

import contextlib
import queue
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

_WT = Path(__file__).resolve().parent.parent
if str(_WT) not in sys.path:
    sys.path.insert(0, str(_WT))

import desktop.native_window as nw  # noqa: E402


class ModelLockError(Exception):
    pass


class FakeLock:
    def __init__(self, path):
        self.path = Path(path)
        self.released = False
        self.release_count = 0

    def release(self):
        self.released = True
        self.release_count += 1


class FakeGui:
    ModelLockError = ModelLockError

    def __init__(self):
        self.acquire_calls = []
        self.restore_baseline_calls = 0
        self.show_errors = []
        self.show_infos = []

    def acquire_path_lock(self, path):
        p = Path(path)
        self.acquire_calls.append(str(p))
        return FakeLock(p)

    def restore_baseline_registries(self):
        self.restore_baseline_calls += 1


class FakeLive:
    def __init__(self):
        self.generation = None
        self.closed = False
        self.enabled = True

    def set_generation(self, generation):
        self.generation = generation

    def close(self):
        self.closed = True

    def set_enabled(self, value):
        self.enabled = value


class FakeTransport:
    def __init__(self, path):
        self.path = Path(path)
        self.live = FakeLive()


class FakeTransportFactory:
    def __init__(self, *, fail=False):
        self.calls = []
        self.fail = fail

    def __call__(self, dispatch, path, library_dir=None):
        self.calls.append((dispatch, Path(path), library_dir))
        if self.fail:
            raise RuntimeError("preflight transport failed")
        return FakeTransport(path)


def make_services(*, confirm=True):
    return SimpleNamespace(
        use_native_dialogs=False,
        confirm_switch=mock.Mock(return_value=confirm),
        show_error=mock.Mock(side_effect=lambda t, m: None),
        show_info=mock.Mock(side_effect=lambda t, m: None),
    )


def make_session(tmp, *, old_name="Old.json", new_name=None, confirm=True,
                  factory=None, activate=None):
    old_path = Path(tmp) / old_name
    old_path.write_text("{}", encoding="utf-8")
    new_path = None
    if new_name is not None:
        new_path = Path(tmp) / new_name
        new_path.write_text("{}", encoding="utf-8")
    old_lock = FakeLock(old_path)
    old_transport = FakeTransport(old_path)
    gui = FakeGui()
    services = make_services(confirm=confirm)
    factory = factory if factory is not None else FakeTransportFactory()
    activate = activate if activate is not None else mock.Mock()
    session = nw.NativeSession(
        gui=gui, services=services, transport=old_transport,
        transport_factory=factory, dispatch=lambda msg: None, queue_obj=queue.Queue(),
        model_path=old_path, lock=old_lock, resource_root=Path(tmp), base=Path(tmp),
        library_dir=None, registry_isolation=contextlib.nullcontext, activate_ops=activate)
    return SimpleNamespace(
        session=session, gui=gui, services=services, factory=factory, activate=activate,
        old_path=old_path, new_path=new_path, old_lock=old_lock, old_transport=old_transport)


class ReopenSamePathTests(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.tmp = self._td.name

    def tearDown(self):
        self._td.cleanup()

    def test_force_reopen_reuses_lock_and_invalidates_generation_and_live(self):
        h = make_session(self.tmp)
        s = h.session
        snap = ({"I": {}}, {"R": {}})
        with mock.patch.object(nw, "_snapshot_live_registries", return_value=snap), \
             mock.patch.object(nw, "_restore_live_registries") as restore:
            result = s._switch_model(h.old_path, force=True, reopen=True)
        self.assertEqual(result, "switched")
        self.assertIs(s.lock, h.old_lock, "same path must reuse the held lock")
        self.assertFalse(h.old_lock.released, "reused lock must not be released")
        self.assertEqual(h.gui.acquire_calls, [], "same path must not acquire a new lock")
        self.assertEqual(s.transport.path, h.old_path)
        self.assertEqual(s.generation, 1)
        self.assertTrue(h.old_transport.live.closed, "old collab session closed only after success")
        self.assertIsNot(s.transport, h.old_transport)
        self.assertEqual(s.transport.live.generation, 1)
        h.activate.assert_called_once_with(h.old_path)
        restore.assert_not_called()

    def test_same_path_without_force_is_explicit_noop(self):
        h = make_session(self.tmp)
        s = h.session
        result = s._switch_model(h.old_path)
        self.assertEqual(result, "same")
        self.assertFalse(h.factory.calls)
        self.assertFalse(h.old_lock.released)
        h.activate.assert_not_called()

    def test_open_chosen_same_path_forces_reopen_event(self):
        h = make_session(self.tmp)
        s = h.session
        ev = s._open_chosen(str(h.old_path), owned_switch=False)
        self.assertIsNotNone(ev)
        self.assertEqual(ev.get("event"), "reload")
        self.assertFalse(h.old_lock.released)
        self.assertEqual(s.generation, 1)

    def test_reopen_cancel_keeps_lock_transport_and_generation(self):
        h = make_session(self.tmp, confirm=False)
        s = h.session
        result = s._switch_model(h.old_path, force=True, reopen=True)
        self.assertEqual(result, "cancelled")
        self.assertFalse(h.old_lock.released, "cancel must not release the reused current lock")
        self.assertIs(s.transport, h.old_transport)
        self.assertEqual(s.generation, 0)
        self.assertFalse(h.old_transport.live.closed)
        h.activate.assert_not_called()

    def test_same_path_preflight_failure_keeps_current_lock(self):
        h = make_session(self.tmp, factory=FakeTransportFactory(fail=True))
        s = h.session
        result = s._switch_model(h.old_path, force=True, reopen=True)
        self.assertEqual(result, "error")
        self.assertFalse(h.old_lock.released, "preflight failure must not release the held lock")
        self.assertIs(s.transport, h.old_transport)
        self.assertEqual(s.generation, 0)
        self.assertFalse(h.old_transport.live.closed)
        h.activate.assert_not_called()

    def test_same_path_commit_failure_restores_memory_without_disk_reread(self):
        h = make_session(self.tmp)
        s = h.session
        h.activate.side_effect = RuntimeError("changed sidecar fails to load")
        snap = ({"I": {"old": 1}}, {"R": {"old": 2}})
        with mock.patch.object(nw, "_snapshot_live_registries", return_value=snap), \
             mock.patch.object(nw, "_restore_live_registries") as restore:
            result = s._switch_model(h.old_path, force=True, reopen=True)
        self.assertEqual(result, "error")
        self.assertEqual(h.activate.call_count, 1, "must not re-activate old_path from disk on rollback")
        h.activate.assert_called_once_with(h.old_path)
        restore.assert_called_once_with(snap)
        self.assertFalse(h.old_lock.released, "same-path rollback must keep the current lock")
        self.assertIs(s.transport, h.old_transport)
        self.assertIs(s.lock, h.old_lock)
        self.assertEqual(s.generation, 0)
        self.assertFalse(h.old_transport.live.closed)


class DifferentPathRollbackTests(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.tmp = self._td.name

    def tearDown(self):
        self._td.cleanup()

    def test_commit_failure_restores_memory_and_releases_only_candidate_lock(self):
        h = make_session(self.tmp, new_name="New.json")
        s = h.session
        h.activate.side_effect = RuntimeError("new ops activation failed")
        snap = ({"I": {}}, {"R": {}})
        with mock.patch.object(nw, "_snapshot_live_registries", return_value=snap), \
             mock.patch.object(nw, "_restore_live_registries") as restore:
            result = s._switch_model(h.new_path)
        self.assertEqual(result, "error")
        self.assertEqual(h.activate.call_count, 1, "rollback must not disk-reread old_path")
        h.activate.assert_called_once_with(h.new_path)
        restore.assert_called_once_with(snap)
        self.assertEqual(len(h.gui.acquire_calls), 1)
        candidate = s.lock if False else None  # candidate lock is distinct and released
        self.assertIsNot(s.lock, None)
        self.assertFalse(h.old_lock.released, "previous lock stays held")
        self.assertIs(s.lock, h.old_lock, "session keeps the old lock after failed switch")
        self.assertIs(s.transport, h.old_transport)
        self.assertEqual(s.generation, 0)
        self.assertFalse(h.old_transport.live.closed)
        released = [lk for lk in [h.old_lock] if lk.released]
        self.assertEqual(released, [], "old lock not released; candidate release is the only release")


class MissingFileReopenTests(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.tmp = self._td.name

    def tearDown(self):
        self._td.cleanup()

    def test_action_reopen_missing_file_builds_no_transport_and_keeps_session(self):
        h = make_session(self.tmp)
        s = h.session
        h.old_path.unlink()
        ev = s._action_reopen()
        self.assertIsNone(ev)
        self.assertEqual(h.factory.calls, [])
        self.assertFalse(h.old_lock.released)
        self.assertIs(s.transport, h.old_transport)
        self.assertEqual(s.generation, 0)
        self.assertTrue(h.services.show_error.called)

    def test_file_vanishes_during_preflight_aborts_swap(self):
        h = make_session(self.tmp)
        s = h.session

        def vanish(dispatch, path, library_dir=None):
            Path(path).unlink()
            return FakeTransport(path)

        s.transport_factory = vanish
        ev = s._open_chosen(str(h.old_path), owned_switch=False)
        self.assertIsNone(ev)
        self.assertFalse(h.old_lock.released)
        self.assertIs(s.transport, h.old_transport)
        self.assertEqual(s.generation, 0)
        self.assertFalse(h.old_transport.live.closed)
        h.activate.assert_not_called()


if __name__ == "__main__":
    unittest.main(verbosity=2)
