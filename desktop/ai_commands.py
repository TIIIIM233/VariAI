"""In-memory live-canvas edit engine and trusted undo/redo (task-162).

``LiveCommands(state)`` is attached to the native ``LocalTransport`` live
session.  It is pure in-memory: ``prepare`` works on shadow copies, ``commit``
re-validates the prepared base and the library before adopting the candidate
document/bindings through the real AppState, and ``restore`` replays trusted
before/after snapshots captured by native binding changes. No model file,
sidecar, library or layout is ever written here.

Ordinary plans run through the bundled read-only ``variai_graph.apply_plan``.
The live-only ``rebind`` step uses the accepted binding index instead.
In a frozen build it comes from PyInstaller hidden imports (see
desktop/build_release.py); in source mode only the fixed worktree skill
scripts next to this checkout are loaded -- never an installed/user skill.
"""

from __future__ import annotations

import copy
import importlib.util
import json
import math
import secrets
import sys
from pathlib import Path

from vari_ai import subgraph_index as sidx
from vari_ai import subgraph_ports as sp
from vari_ai.app import server as app_server
from vari_ai.app import subgraph_service
from vari_ai.document import Document
from vari_ai.errors import VariError
from vari_ai.subgraph_ports import SubgraphError

__all__ = ["LiveCommands"]

# The live plan whitelist: offline ``delete`` is deliberately not opened.
ALLOWED_PLAN_OPS = frozenset({
    "put", "rename", "group", "release", "describe", "param_defs",
    "params", "axis", "solve", "delete_selection", "rebind",
})
EDIT_ARG_FIELDS = frozenset({"plan", "layout"})
_INSERT_FIELDS = frozenset({
    "path", "moduleId", "version", "name", "bindings", "params",
    "description", "embeddedValues",
})
_PREVIEW_ARG_FIELDS = _INSERT_FIELDS | {"layout"}
_APPLY_ARG_FIELDS = _INSERT_FIELDS | {"expected", "layout"}
_LAYOUT_FIELDS = frozenset({"positions", "edgeStyles"})
_POSITION_FIELDS = frozenset({"x", "y"})
_OPERATIONS = ("edit", "insert.preview", "insert.apply")


# ---------------------------------------------------------------------------
# Bundled read-only plan executor
# ---------------------------------------------------------------------------

_GRAPH_MODULE = None
_GRAPH_MODULE_SOURCE = None
_GRAPH_DEPENDENCIES = ("variai_edit", "variai_params", "variai_ports", "variai_graph")


def _graph_scripts_dir():
    """Fixed source-tree location; never an installed skill or user directory."""
    return (Path(__file__).resolve().parent.parent / ".agents" / "skills"
            / "variai-edit" / "scripts")


def _module_in_dir(module, directory):
    try:
        return Path(getattr(module, "__file__", "")).resolve().parent == directory.resolve()
    except (OSError, ValueError):
        return False


def _load_graph_module():
    """Return apply_plan's module: bundled when frozen, fixed worktree otherwise."""
    global _GRAPH_MODULE, _GRAPH_MODULE_SOURCE
    if _GRAPH_MODULE is not None:
        return _GRAPH_MODULE
    if getattr(sys, "frozen", False):
        import variai_graph as graph  # PyInstaller hidden-import (bundled copy)
        _GRAPH_MODULE = graph
        _GRAPH_MODULE_SOURCE = "frozen"
        return graph
    scripts = _graph_scripts_dir()
    saved = {name: sys.modules.get(name) for name in _GRAPH_DEPENDENCIES}
    reusable = all(saved[name] is not None and _module_in_dir(saved[name], scripts)
                   for name in _GRAPH_DEPENDENCIES)
    if not reusable:
        try:
            for name in _GRAPH_DEPENDENCIES:
                sys.modules.pop(name, None)
            for name in _GRAPH_DEPENDENCIES:
                path = scripts / (name + ".py")
                if not path.is_file():
                    raise ImportError("缺少仓库内置只读计划脚本: " + str(path))
                spec = importlib.util.spec_from_file_location(name, str(path))
                if spec is None or spec.loader is None:
                    raise ImportError("无法加载仓库内置只读计划脚本: " + str(path))
                module = importlib.util.module_from_spec(spec)
                sys.modules[name] = module
                spec.loader.exec_module(module)
        except Exception:
            for name, old in saved.items():
                if old is not None:
                    sys.modules[name] = old
                else:
                    sys.modules.pop(name, None)
            raise
    _GRAPH_MODULE = sys.modules["variai_graph"]
    _GRAPH_MODULE_SOURCE = "worktree"
    return _GRAPH_MODULE


# ---------------------------------------------------------------------------
# Small result/issue helpers
# ---------------------------------------------------------------------------


def _issue(path, code, message):
    return {"path": str(path), "code": str(code), "message": str(message)}


def _failure(status, errors):
    return {"ok": False, "status": status, "errors": list(errors)}


def _issues_from_exception(exc):
    raw = getattr(exc, "issues", None)
    out = []
    if isinstance(raw, list):
        for item in raw:
            if not isinstance(item, dict):
                continue
            code = item.get("code")
            if not isinstance(code, str) or not code:
                code = "plan" if "计划第" in str(exc) else "error"
            out.append(_issue(item.get("path", ""), code, item.get("message", str(exc))))
    if not out:
        code = getattr(exc, "code", None)
        if not isinstance(code, str) or not code:
            code = "error"
        out.append(_issue("", code, str(exc) or type(exc).__name__))
    return out


def _status_for_issues(issues):
    for item in issues:
        code = str(item.get("code", "")).lower()
        if code.startswith("stale") or code in ("definition-mismatch",):
            return "stale"
    return "rejected"


def _is_finite_number(value):
    return (isinstance(value, (int, float)) and not isinstance(value, bool)
            and math.isfinite(value))


def _doc_digest(text):
    """Canonical digest of a document's JSON value (key-order independent)."""
    try:
        parsed = json.loads(text)
    except (TypeError, ValueError):
        return None
    return sp.digest_json(parsed)


def _snapshot_record(text, bindings):
    """One immutable trusted snapshot side: text, bindings and their digests."""
    return {
        "text": text,
        "bindings": copy.deepcopy(bindings),
        "doc_digest": _doc_digest(text),
        "bindings_digest": sp.digest_json(bindings),
    }


# ---------------------------------------------------------------------------
# Layout patch (structure only; real key validation/applying is the frontend's)
# ---------------------------------------------------------------------------


def _validate_layout(raw):
    """Validate the shape of a layout patch; return (normalized, issues)."""
    if not isinstance(raw, dict):
        return None, [_issue("layout", "type", "layout 必须是对象，可含 positions / edgeStyles")]
    issues = []
    for key in sorted(set(raw) - _LAYOUT_FIELDS):
        issues.append(_issue("layout." + str(key), "unknown-field",
                             "layout 包含未知字段: " + str(key) + "（只允许 positions、edgeStyles）"))
    out = {}
    if "positions" in raw:
        positions = raw["positions"]
        if not isinstance(positions, dict):
            issues.append(_issue("layout.positions", "type", "layout.positions 必须是对象"))
        else:
            cleaned = {}
            for key, value in positions.items():
                where = "layout.positions[" + repr(key) + "]"
                if not isinstance(key, str) or not key:
                    issues.append(_issue(where, "type", "positions 的 key 必须是非空字符串"))
                    continue
                if value is None:
                    cleaned[key] = None
                    continue
                if not isinstance(value, dict):
                    issues.append(_issue(where, "type", "position 必须是 {x,y} 或 null（删除）"))
                    continue
                extra = sorted(set(value) - _POSITION_FIELDS)
                if extra:
                    issues.append(_issue(where, "unknown-field",
                                         "position 包含未知字段: " + ", ".join(str(x) for x in extra)))
                    continue
                x, y = value.get("x"), value.get("y")
                if not _is_finite_number(x) or not _is_finite_number(y):
                    issues.append(_issue(where, "type", "position 的 x、y 必须是有限数字"))
                    continue
                cleaned[key] = {"x": x, "y": y}
            out["positions"] = cleaned
    if "edgeStyles" in raw:
        styles = raw["edgeStyles"]
        if not isinstance(styles, dict):
            issues.append(_issue("layout.edgeStyles", "type", "layout.edgeStyles 必须是对象"))
        else:
            cleaned = {}
            for key, value in styles.items():
                where = "layout.edgeStyles[" + repr(key) + "]"
                if not isinstance(key, str) or not key:
                    issues.append(_issue(where, "type", "edgeStyles 的 key 必须是非空字符串"))
                    continue
                if value is None:
                    cleaned[key] = None
                    continue
                if not isinstance(value, dict):
                    issues.append(_issue(where, "type", "style 必须是对象或 null（删除）"))
                    continue
                try:
                    json.dumps(value, ensure_ascii=False, allow_nan=False)
                except (TypeError, ValueError) as exc:
                    issues.append(_issue(where, "type", "style 必须可序列化为 JSON: " + str(exc)))
                    continue
                cleaned[key] = copy.deepcopy(value)
            out["edgeStyles"] = cleaned
    return out, issues


def _layout_has_patch(layout):
    return bool(layout.get("positions")) or bool(layout.get("edgeStyles"))


# ---------------------------------------------------------------------------
# Locked binding subtrees (stricter than ordinary PUT reconcile)
# ---------------------------------------------------------------------------


def _module_label(path, name):
    parts = list(path) + [name]
    return "modules." + ".modules.".join(str(part) for part in parts)


def _is_prefix(prefix, path):
    return len(prefix) <= len(path) and tuple(path[:len(prefix)]) == tuple(prefix)


def _locked_roots(state):
    roots = []
    bindings = getattr(state, "bindings", None)
    if not isinstance(bindings, list):
        return roots
    for binding in bindings:
        if not isinstance(binding, dict):
            continue
        path = binding.get("path")
        name = binding.get("name")
        if (isinstance(path, list) and all(isinstance(seg, str) for seg in path)
                and isinstance(name, str)):
            roots.append(tuple(path) + (name,))
    return roots


def _step_scope(step):
    scope = step.get("scope", [])
    if not isinstance(scope, list) or any(not isinstance(seg, str) for seg in scope):
        return None
    return tuple(scope)


def _allowed_root_step(step, scope, root):
    """Allow only instance operations, never a generic replace of the root."""
    op = step.get("op")
    if op == "rebind":
        return scope + (step.get("name"),) == root
    if op == "params" and step.get("kind") == "scope":
        return scope == root
    if op == "delete_selection":
        return any(isinstance(item, dict) and item.get("kind") == "subgraph"
                   and scope + (item.get("name"),) == root for item in step["items"])
    return (op in ("describe", "params", "rename") and step.get("kind") == "module"
            and scope + (step.get("name"),) == root)


def _relocated_root(step, scope, root, released_names):
    """Move a complete subtree, preserving everything below its direct child."""
    if not _is_prefix(scope, root) or len(root) <= len(scope):
        return root
    tail = root[len(scope):]
    name = step.get("name")
    if not isinstance(name, str):
        return root
    op = step.get("op")
    members = step.get("members")
    if op == "group" and isinstance(members, list) and tail[0] in members:
        return scope + (name,) + tail
    if tail[0] != name:
        return root
    if op == "rename" and step.get("kind") == "module" and isinstance(step.get("to"), str):
        return scope + (step["to"],) + tail[1:]
    if op == "release" and len(tail) > 1:
        return scope + (released_names.get(tail[1], tail[1]),) + tail[2:]
    return root


def _module_targets(step, scope):
    """All module addresses read or written by a step, including destinations."""
    op, kind = step["op"], step.get("kind")
    if op == "param_defs" or (op == "params" and kind == "scope"):
        return {scope}
    if op == "delete_selection":
        items = step.get("items")
        if not isinstance(items, list):
            return set()
        names = [item.get("name") for item in items if isinstance(item, dict)
                 and item.get("kind") in ("module", "subgraph")]
    elif op == "group":
        members = step.get("members")
        names = [step.get("name"), *(members if isinstance(members, list) else [])]
    elif op == "rename" and kind == "module":
        names = [step.get("name"), step.get("to")]
    elif op in ("release", "axis", "rebind") or (
            kind == "module" and op in ("params", "put", "describe")):
        names = [step.get("name")]
    else:
        return set()
    return {scope + (name,) for name in names if isinstance(name, str)}


def _moves_whole_subtree(step, scope, target, root, protected):
    if not _is_prefix(target, root):
        return False
    op = step.get("op")
    if op == "group":
        # Only members travel into the group; its destination must be free.
        return target != scope + (step.get("name"),)
    if op == "release" or (op == "rename" and step.get("kind") == "module"):
        # A bound root containing another binding is not a plain ancestor.
        return target not in protected and target == scope + (step.get("name"),)
    return False


def _binding_routes(plan, roots, layout, applied=None):
    """Track each original root through successive scopes, checking locks at every step.

    Preflight can check up to the first release. Its generated child names are
    known only after shadow execution, so resume with the trusted graph results.
    """
    routes = {root: root for root in roots}
    mutable = {}
    if not roots:
        return routes, mutable
    reserved = set()
    layout_locks = set(roots)
    issues = []

    for index, step in enumerate(plan):
        if not isinstance(step, dict):
            continue
        op = step.get("op")
        if not isinstance(op, str):
            continue
        scope = _step_scope(step)
        if scope is None:
            continue
        where_prefix = "plan[" + str(index) + "]"
        protected = set(routes.values()) | reserved
        if any(_is_prefix(root, scope) for root in protected):
            if not (op == "params" and step.get("kind") == "scope"):
                issues.append(_issue(where_prefix, "binding-locked",
                                     "实时编辑不能进入绑定实例内部修改定义；请从父层操作实例"))
                continue
        targets = _module_targets(step, scope)
        for target in targets:
            for root in protected:
                if not (_is_prefix(root, target) or _is_prefix(target, root)):
                    continue
                if root not in reserved and (
                        _moves_whole_subtree(step, scope, target, root, protected)
                        or (root == target and _allowed_root_step(step, scope, root))):
                    continue
                issues.append(_issue(where_prefix, "binding-locked",
                                     f"不能拆解或改写绑定实例 {_module_label(root[:-1], root[-1])}，"
                                     "不能改动其内部、替换其祖先或复用已改名/删除的实例"))
                break
        if issues:
            continue
        released_names = {}
        if op == "release":
            if applied is None:
                return None  # Collision names come only from the native graph result.
            result = applied[index]
            # An unbound child can also reclaim a deleted/renamed instance slot.
            if any(_is_prefix(scope + (child,), root) for child in result["movedModules"]
                   for root in reserved):
                issues.append(_issue(where_prefix, "binding-locked", "解组不能复用已改名/删除的实例路径"))
                continue
            released_names = {item["from"]: item["to"] for item in result["renamedModules"]}
        for original, current in list(routes.items()):
            if current in targets:
                if op == "delete_selection":
                    reserved.add(current)
                    del routes[original]
                    continue
                if op in ("params", "describe"):
                    field = "description" if op == "describe" else "params"
                    mutable.setdefault(original, set()).add(field)
            moved = _relocated_root(step, scope, current, released_names)
            if moved == current:
                continue
            if op == "rename" and current == scope + (step["name"],):
                reserved.update((current, moved))
            routes[original] = moved
            layout_locks.add(moved)

    # The tile itself belongs to its parent. Layout entries below it do not.
    for table, patch in layout.items():
        for key in patch:
            try:
                parts = json.loads(key)
            except ValueError:
                continue  # malformed layout keys are rejected by the page
            if not isinstance(parts, list) or not parts:
                continue
            path = parts[:-2] if table == "positions" else parts[0]
            if isinstance(path, list) and any(_is_prefix(root, path) for root in layout_locks):
                issues.append(_issue("layout." + table, "binding-locked", "不能编辑锁定实例内部的布局"))
    if issues:
        sp.fail(issues)
    return routes, mutable


def _locate_node(doc, path, name):
    if not isinstance(doc, dict) or not isinstance(name, str):
        return None
    node = doc
    if not isinstance(path, list) or any(not isinstance(seg, str) for seg in path):
        return None
    for segment in path:
        modules = node.get("modules") if isinstance(node, dict) else None
        if not isinstance(modules, dict) or segment not in modules:
            return None
        node = modules[segment]
        if not isinstance(node, dict) or "op" in node:
            return None
    modules = node.get("modules") if isinstance(node, dict) else None
    if not isinstance(modules, dict):
        return None
    return modules.get(name)


def _existing_binding_issues(bindings, old_doc, new_doc):
    """Every existing binding root must stay at its path/name with the same full subtree."""
    issues = []
    if not isinstance(bindings, list):
        return [_issue("bindings", "binding-invalid", "当前绑定记录不是数组")]
    for index, binding in enumerate(bindings):
        if not isinstance(binding, dict):
            issues.append(_issue("bindings[" + str(index) + "]", "binding-invalid", "绑定记录必须是对象"))
            continue
        path = binding.get("path")
        name = binding.get("name")
        if (not isinstance(path, list) or any(not isinstance(seg, str) for seg in path)
                or not isinstance(name, str)):
            issues.append(_issue("bindings[" + str(index) + "]", "binding-invalid", "绑定记录缺少有效 path/name"))
            continue
        label = _module_label(path, name)
        old_node = _locate_node(old_doc, path, name)
        new_node = _locate_node(new_doc, path, name)
        if new_node is None:
            issues.append(_issue(label, "binding-locked",
                                 "实时编辑不能删除或移走锁定的组合模块实例 " + label
                                 + "（含改名、祖先替换或整棵删除）；请使用现有组合模块流程"))
            continue
        if old_node is not None and new_node != old_node:
            issues.append(_issue(label, "binding-locked",
                                 "实时编辑不能修改锁定的组合模块实例 " + label
                                 + " 的完整子树（含 description/params、变量、模块、嵌套）；请使用现有组合模块流程"))
            continue
        digest = binding.get("snapshotDigest")
        if isinstance(digest, str) and sidx.binding_digest(new_node) != digest:
            issues.append(_issue(label, "binding-locked",
                                 "锁定的组合模块实例 " + label + " 的快照摘要与绑定记录不符"))
    return issues


def _edit_bindings(bindings, old_doc, new_doc, routes, mutable, shadow_nodes):
    """Check migrated instances and any removed after an in-place port rewrite."""
    updated = []
    for binding in bindings:
        root = tuple(binding["path"]) + (binding["name"],)
        if root not in routes and root not in shadow_nodes:
            continue  # explicit whole-instance deletion with no release
        *path, new_name = routes.get(root, root)
        node = (_locate_node(new_doc, path, new_name) if root in routes
                else shadow_nodes[root])
        expected = dict(_locate_node(old_doc, binding["path"], binding["name"]))
        if node is None or "op" in node:
            sp.fail(sp.issue(_module_label(path, new_name), "binding-locked", "迁移后的绑定实例不存在或被替换"))
        for field in mutable.get(root, ()):
            if field in node:
                expected[field] = node[field]
            else:
                expected.pop(field, None)
        digest = sidx.binding_digest(node)
        if sidx.binding_digest(expected) != digest:
            sp.fail(sp.issue(_module_label(path, new_name), "binding-locked",
                             "计划改动了绑定实例内部或端口引用；请先解决变量重名，改接端口用单步 rebind"))
        if root not in routes:
            continue  # validated but explicitly deleted
        if root in mutable:
            try:
                sidx._validate_root_meta(new_doc, path, new_name, node)
            except sidx._MetaInvalid as exc:
                sp.fail(sp.issue(_module_label(path, new_name), "params-invalid", exc.message))
        updated.append(dict(binding, path=path, name=new_name, snapshotDigest=digest))
    return updated


def _rebind(doc, bindings, step):
    """One explicit live-only mapping update; offline graph plans have no bindings."""
    path, name = _step_scope(step), step.get("name")
    if path is None or not isinstance(name, str) or set(step) - {"op", "scope", "name", "ports"}:
        sp.fail(sp.issue("plan[0]", "invalid-rebind", "rebind 仅接受 scope、name、ports"))
    binding = sidx.binding_for(bindings, path, name)
    if binding is None:
        sp.fail(sp.issue("plan[0].name", "instance-not-found", "重绑目标必须是已有组合模块实例"))
    new_doc, changed = sidx.rebind_instance(doc, binding, step.get("ports"))
    if changed["ports"] == binding["ports"]:
        sp.fail(sp.issue("plan[0].ports", "noop", "rebind 未改动任何端口；只移动实例请直接提交布局"))
    updated = [changed if b["instanceId"] == binding["instanceId"] else b for b in bindings]
    return new_doc, updated, [dict(step, scope=list(path))]


def _validate_snapshot_bindings(text, bindings):
    """Validate a restored snapshot's full binding set against its document."""
    try:
        doc = json.loads(text)
    except (TypeError, ValueError) as exc:
        return [_issue("", "json", "历史快照不是合法 JSON: " + str(exc))]
    if not isinstance(bindings, list):
        return [_issue("bindings", "binding-invalid", "历史快照的绑定记录不是数组")]
    issues = []
    seen_ids = set()
    seen_paths = set()
    for index, raw in enumerate(bindings):
        base = "bindings[" + str(index) + "]"
        try:
            checked = sidx._validate_binding(raw, doc, base)
        except sidx._Reject as exc:
            issues.append(_issue(base, exc.code, exc.message))
            continue
        except Exception as exc:
            issues.append(_issue(base, "binding-invalid", str(exc)))
            continue
        if checked["instanceId"] in seen_ids:
            issues.append(_issue(base, "binding-invalid", "instanceId 重复: " + str(checked["instanceId"])))
        seen_ids.add(checked["instanceId"])
        key = (tuple(checked["path"]), checked["name"])
        if key in seen_paths:
            issues.append(_issue(base, "binding-invalid", "绑定路径与实例名重复"))
        seen_paths.add(key)
    return issues


# ---------------------------------------------------------------------------
# Shadow helpers
# ---------------------------------------------------------------------------


def _shadow_state(state):
    """A shallow state copy whose document/bindings can be replaced without touching state."""
    shadow = copy.copy(state)
    shadow.bindings = copy.deepcopy(getattr(state, "bindings", []))
    return shadow


def _ops_meta(state):
    """Shape-op parameter metadata for apply_plan's params validation."""
    meta = {}
    ops = getattr(state, "ops", None)
    if isinstance(ops, dict):
        for name, op in ops.items():
            if not isinstance(name, str):
                continue
            defs = getattr(op, "param_defs", None)
            meta[name] = {"paramDefs": copy.deepcopy(defs) if isinstance(defs, dict) else {}}
    return meta


def _library_digest(state):
    library = subgraph_service._load_library(state)
    return sp.digest_json(library)


def _shadow_payload(document, bindings, state, applied):
    """Build the full AppState.payload() shape for a candidate document."""
    payload = {
        "ok": True,
        "doc": json.loads(document.dump()),
        "shapes": app_server._shape_table(document),
        "scope_shapes": app_server._scope_shapes(document),
        "errors": [],
        "subgraphs": {
            "bindings": copy.deepcopy(bindings),
            "warnings": ([state.index_warning]
                         if getattr(state, "index_warning", None) else []),
        },
    }
    if applied is not None:
        payload["applied"] = copy.deepcopy(applied)
    return payload


def _validate_insert_bindings(state, old_doc, new_doc, before_bindings, after_bindings):
    """Existing bindings unchanged; exactly one appended, fully valid binding record."""
    issues = _existing_binding_issues(before_bindings, old_doc, new_doc)
    if not isinstance(after_bindings, list):
        return issues + [_issue("bindings", "binding-invalid", "插入后的绑定记录不是数组")]
    if len(after_bindings) != len(before_bindings) + 1:
        issues.append(_issue("bindings", "binding-invalid", "插入必须且只能追加一条绑定记录"))
        return issues
    if after_bindings[:len(before_bindings)] != before_bindings:
        issues.append(_issue("bindings", "binding-invalid", "插入不能修改或删除既有绑定记录"))
    idx = len(before_bindings)
    raw = after_bindings[-1]
    try:
        checked = sidx._validate_binding(raw, new_doc, "bindings[" + str(idx) + "]")
    except sidx._Reject as exc:
        issues.append(_issue("bindings[" + str(idx) + "]", exc.code, exc.message))
        return issues
    except Exception as exc:
        issues.append(_issue("bindings[" + str(idx) + "]", "binding-invalid", str(exc)))
        return issues
    for earlier in before_bindings:
        if isinstance(earlier, dict):
            if earlier.get("instanceId") == checked["instanceId"]:
                issues.append(_issue("bindings[" + str(idx) + "]", "binding-invalid",
                                     "新增绑定的 instanceId 与既有绑定重复"))
            if (earlier.get("path") == checked["path"] and earlier.get("name") == checked["name"]):
                issues.append(_issue(_module_label(checked["path"], checked["name"]),
                                     "binding-invalid", "新增绑定与既有绑定路径/实例名重复"))
    return issues


# ---------------------------------------------------------------------------
# LiveCommands
# ---------------------------------------------------------------------------


class LiveCommands:
    """Shadow prepare -> revalidated commit -> trusted binding restore."""

    # The page history keeps at most 50 entries; keeping the same bounded
    # number of trusted handles stops full before/after snapshots growing
    # without limit over a long-lived window.  Oldest handles are evicted FIFO;
    # a handle whose current side no longer matches is invalidated on restore
    # (a branch/new edit after undo therefore cannot resurrect stale redo).
    MAX_HANDLES = 50

    def __init__(self, state):
        if state is None:
            raise TypeError("LiveCommands(state) 需要一个已加载的 AppState")
        self.state = state
        self._candidate = None
        self._handles = {}
        self._last_commit = None

    def _drop_undone_handles(self):
        """A fresh commit forks history: old undone (redo) handles are invalidated.

        Mirrors the page rule that a new edit after undo clears the redo stack;
        handles still on the linear undo path (not currently undone) survive.
        """
        for handle in [key for key, record in self._handles.items()
                       if record.get("undone") is True]:
            self._handles.pop(handle, None)

    # -- lifecycle ---------------------------------------------------------

    def discard(self):
        """Drop only the prepared candidate; trusted undo/redo handles survive."""
        self._candidate = None
        return None

    def reset(self):
        """Drop the candidate and every trusted handle (new boot / reload / model)."""
        self._candidate = None
        self._handles.clear()
        self._last_commit = None
        return None

    # -- prepare -----------------------------------------------------------

    def prepare(self, op, args, epoch):
        try:
            return self._prepare(op, args, epoch)
        except Exception as exc:
            return _failure("rejected", _issues_from_exception(exc))

    def _prepare(self, op, args, epoch):
        if not isinstance(op, str) or op not in _OPERATIONS:
            return _failure("rejected", [_issue("op", "unknown-op",
                                                "不支持的实时编辑操作: " + repr(op)
                                                + "（可用: edit/insert.preview/insert.apply）")])
        if type(epoch) is not int or epoch < 0:
            return _failure("rejected", [_issue("epoch", "type",
                                                "epoch 必须是页面 history.epoch 的整数（非负）")])
        if not isinstance(args, dict):
            return _failure("rejected", [_issue("args", "type", "args 必须是 JSON 对象")])
        if op == "edit":
            return self._prepare_edit(args, epoch)
        return self._prepare_insert(op, args, epoch)

    def _prepare_edit(self, args, epoch):
        unknown = sorted(set(args) - EDIT_ARG_FIELDS)
        if unknown:
            return _failure("rejected", [_issue(
                "args", "unknown-field",
                "edit.args 包含未知字段: " + ", ".join(str(x) for x in unknown)
                + "（只允许 plan、layout；不接受文件/模型路径）")])
        if "plan" not in args and "layout" not in args:
            return _failure("rejected", [_issue(
                "args", "missing", "edit.args 至少需要 plan 或 layout 之一")])
        if "plan" in args and not isinstance(args.get("plan"), list):
            return _failure("rejected", [_issue("plan", "type", "plan 必须是操作数组（不要传 null）")])
        plan = args.get("plan") if "plan" in args else None
        layout = {}
        if "layout" in args:
            layout, errors = _validate_layout(args.get("layout"))
            if errors:
                return _failure("rejected", errors)

        # A new edit candidate replaces any previous edit/insert.apply candidate.
        self._candidate = None
        plan_steps = [] if plan is None else plan
        bad = []
        for index, step in enumerate(plan_steps):
            if not isinstance(step, dict):
                continue  # apply_plan reports the positioned failure
            opname = step.get("op")
            if opname == "delete":
                bad.append(_issue("plan[" + str(index) + "]", "delete-disabled",
                                  "实时编辑不开放旧 delete；请改用 delete_selection（同一层 items；"
                                  "仍被引用的所选变量会整步拒绝并列出引用）"))
            elif isinstance(opname, str) and opname not in ALLOWED_PLAN_OPS:
                bad.append(_issue("plan[" + str(index) + "]", "unknown-op",
                                  "实时编辑不支持的计划操作: " + repr(opname)
                                  + "（可用: " + "/".join(sorted(ALLOWED_PLAN_OPS)) + "）"))
        if bad:
            return _failure("rejected", bad)

        old_doc = json.loads(self.state.text)
        roots = _locked_roots(self.state)
        routes = _binding_routes(plan_steps, roots, layout)
        if self.state.bindings:
            issues = _validate_snapshot_bindings(self.state.text, self.state.bindings)
            if issues:
                return _failure("rejected", issues)

        rebind = any(isinstance(s, dict) and s.get("op") == "rebind" for s in plan_steps)
        if rebind and len(plan_steps) != 1:
            return _failure("rejected", [_issue("plan", "invalid-rebind", "rebind 必须作为单独一步提交")])
        if rebind:
            candidate_json, new_bindings, applied = _rebind(old_doc, self.state.bindings, plan_steps[0])
        else:
            candidate_json = copy.deepcopy(old_doc)
            # The graph moves child objects and rewrites leaf ports in place. Keep
            # references across release so a later deletion cannot hide a rewrite.
            shadow_nodes = ({root: _locate_node(candidate_json, list(root[:-1]), root[-1])
                             for root in roots} if routes is None else {})
            applied, _, _ = _load_graph_module().apply_plan(
                candidate_json, copy.deepcopy(plan_steps), _ops_meta(self.state))
            if routes is None:
                routes = _binding_routes(plan_steps, roots, layout, applied)

        try:
            raw_text = json.dumps(candidate_json, ensure_ascii=False, allow_nan=False)
            document = Document.load(raw_text)
        except Exception as exc:
            return _failure("rejected", _issues_from_exception(exc))
        candidate_text = document.dump()
        candidate_doc = json.loads(candidate_text)

        if not rebind:
            new_bindings = _edit_bindings(self.state.bindings, old_doc, candidate_doc,
                                          *routes, shadow_nodes=shadow_nodes)
        if new_bindings:
            binding_issues = _validate_snapshot_bindings(candidate_text, new_bindings)
            if binding_issues:
                return _failure("rejected", binding_issues)

        if candidate_doc == old_doc and not _layout_has_patch(layout):
            return _failure("rejected", [_issue(
                "plan", "noop",
                "计划应用后模型没有任何实际改动（且未提供有效 layout 变更）；未创建候选")])

        prepare_id = "p_" + secrets.token_urlsafe(12)
        applied_copy = copy.deepcopy(applied)
        payload = _shadow_payload(document, new_bindings, self.state, applied_copy)
        self._candidate = {
            "id": prepare_id,
            "kind": "edit",
            "epoch": epoch,
            "base_text": self.state.text,
            "base_bindings": copy.deepcopy(self.state.bindings),
            "plan": copy.deepcopy(plan_steps),
            "layout": copy.deepcopy(layout),
            "after_text": candidate_text,
            "after_bindings": new_bindings,
            "after_document": document,
            "after_doc": candidate_doc,
            "applied": applied_copy,
        }
        return {"ok": True, "prepareId": prepare_id, "payload": payload,
                "layout": copy.deepcopy(layout)}

    def _prepare_insert(self, op, args, epoch):
        allowed = _APPLY_ARG_FIELDS if op == "insert.apply" else _PREVIEW_ARG_FIELDS
        unknown = sorted(set(args) - allowed)
        if unknown:
            return _failure("rejected", [_issue(
                "args", "unknown-field",
                "insert 请求包含未知字段: " + ", ".join(str(x) for x in unknown)
                + "（不接受文件/模型路径）")])
        layout = {}
        if "layout" in args:
            layout, errors = _validate_layout(args.get("layout"))
            if errors:
                return _failure("rejected", errors)
        body = {key: copy.deepcopy(value) for key, value in args.items() if key != "layout"}

        if op == "insert.preview":
            try:
                result = subgraph_service.insert_preview(self.state, body)
            except Exception as exc:
                errors = _issues_from_exception(exc)
                return _failure(_status_for_issues(errors), errors)
            if not isinstance(result, dict) or result.get("ok") is not True or not isinstance(result.get("preview"), dict):
                return _failure("rejected", [_issue("", "preview", "预览服务返回了无效结果")])
            out = {"ok": True, "preview": result["preview"]}
            if "layout" in args:
                out["layout"] = copy.deepcopy(layout)
            return out

        # insert.apply: prepare a shadow insert with the real preview token.
        self._candidate = None
        if "expected" not in body or body.get("expected") is None:
            return _failure("rejected", [_issue(
                "expected", "missing-expected",
                "insert.apply 需要 expected 预览令牌；请先 insert.preview 并携带其 token")])
        base_text = self.state.text
        base_bindings = copy.deepcopy(self.state.bindings)
        try:
            library_digest = _library_digest(self.state)
        except Exception as exc:
            errors = _issues_from_exception(exc)
            return _failure(_status_for_issues(errors), errors)
        shadow = _shadow_state(self.state)
        try:
            shadow_payload = subgraph_service.insert(shadow, body)
        except Exception as exc:
            errors = _issues_from_exception(exc)
            return _failure(_status_for_issues(errors), errors)
        after_text = shadow.text
        after_bindings = copy.deepcopy(shadow.bindings)
        try:
            after_doc = json.loads(after_text)
            old_doc = json.loads(base_text)
        except (TypeError, ValueError) as exc:
            return _failure("rejected", _issues_from_exception(exc))
        binding_issues = _validate_insert_bindings(
            self.state, old_doc, after_doc, base_bindings, after_bindings)
        if binding_issues:
            return _failure("rejected", binding_issues)
        applied = copy.deepcopy(shadow_payload.get("applied")) if isinstance(shadow_payload, dict) else None
        if not isinstance(applied, dict):
            return _failure("rejected", [_issue("", "applied", "插入服务没有返回 applied 摘要")])
        try:
            document = Document.load(after_text)
        except Exception as exc:
            return _failure("rejected", _issues_from_exception(exc))
        after_text = document.dump()
        after_doc = json.loads(after_text)
        binding_issues = _validate_insert_bindings(
            self.state, old_doc, after_doc, base_bindings, after_bindings)
        if binding_issues:
            return _failure("rejected", binding_issues)
        payload = _shadow_payload(document, after_bindings, self.state, applied)
        prepare_id = "p_" + secrets.token_urlsafe(12)
        self._candidate = {
            "id": prepare_id,
            "kind": "insert.apply",
            "epoch": epoch,
            "base_text": base_text,
            "base_bindings": base_bindings,
            "library_digest": library_digest,
            "body": copy.deepcopy(body),
            "layout": copy.deepcopy(layout),
            "after_text": after_text,
            "after_bindings": copy.deepcopy(after_bindings),
            "after_document": document,
            "after_doc": after_doc,
            "applied": applied,
        }
        return {"ok": True, "prepareId": prepare_id, "payload": payload,
                "layout": copy.deepcopy(layout)}

    # -- commit ------------------------------------------------------------

    def commit(self, prepare_id):
        try:
            # Idempotent replay of the most recent commit attempt (response-loss safety):
            # never adopts or executes twice; only the cached result is returned.
            if (isinstance(prepare_id, str) and self._last_commit is not None
                    and self._last_commit.get("prepareId") == prepare_id):
                return copy.deepcopy(self._last_commit["result"])
            candidate = self._candidate
            if (not isinstance(prepare_id, str) or not prepare_id or candidate is None
                    or candidate.get("id") != prepare_id):
                return _failure("stale", [_issue(
                    "prepareId", "stale-prepare",
                    "预检候选不存在、已被使用或已失效；请重新读取快照后再预检")])
            self._candidate = None
            if candidate["kind"] == "edit":
                result = self._commit_edit(candidate)
            else:
                result = self._commit_insert(candidate)
            self._last_commit = {"prepareId": prepare_id, "result": copy.deepcopy(result)}
            return result
        except Exception as exc:
            return _failure("rejected", _issues_from_exception(exc))

    def _base_matches(self, candidate):
        return (self.state.text == candidate["base_text"]
                and self.state.bindings == candidate["base_bindings"])

    def _stale_base(self):
        return _failure("stale", [_issue(
            "", "stale-base",
            "模型或绑定在预检后已改变，候选已失效；请重新读取快照后再计划")])

    def _commit_edit(self, candidate):
        # Base match is the only re-check the edit needs: the plan + Document.load
        # + locked-binding checks already ran on the shadow copy in prepare, so a
        # matching base lets us adopt that validated candidate Document directly
        # (no second apply_plan / second inference).
        if not self._base_matches(candidate):
            return self._stale_base()
        return self._adopt_candidate(candidate)

    def _adopt_candidate(self, candidate):
        """Only native snapshots can restore a changed binding set (including deletion)."""
        document = candidate.get("after_document")
        if not isinstance(document, Document):
            try:
                document = Document.load(candidate["after_text"])
            except Exception as exc:
                return _failure("stale", _issues_from_exception(exc))
        changed = candidate["base_bindings"] != candidate["after_bindings"]
        if candidate["after_bindings"]:
            issues = _validate_snapshot_bindings(candidate["after_text"], candidate["after_bindings"])
            if issues:
                return _failure("stale", issues)
        self.state._adopt_document(document, copy.deepcopy(candidate["after_bindings"]))
        self._drop_undone_handles()
        payload = copy.deepcopy(self.state.payload())
        payload["applied"] = copy.deepcopy(candidate["applied"])
        result = {"ok": True, "payload": payload}
        if changed:
            result["handle"] = self._remember_change(candidate)
        return result

    def _remember_change(self, candidate):
        handle = "h_" + secrets.token_urlsafe(18)
        self._handles[handle] = {
            "epoch": candidate["epoch"],
            "undone": False,
            "before": _snapshot_record(candidate["base_text"], candidate["base_bindings"]),
            "after": _snapshot_record(candidate["after_text"], candidate["after_bindings"]),
        }
        while len(self._handles) > self.MAX_HANDLES:
            # FIFO eviction mirrors the page history cap; the oldest snapshots
            # are the least likely still to be reachable by undo/redo.
            self._handles.pop(next(iter(self._handles)))
        return handle

    def _commit_insert(self, candidate):
        if not self._base_matches(candidate):
            return self._stale_base()
        try:
            library_digest = _library_digest(self.state)
        except Exception as exc:
            return _failure("stale", _issues_from_exception(exc))
        if library_digest != candidate["library_digest"]:
            return _failure("stale", [_issue(
                "library", "stale-library",
                "组合模块库在预检后已改变，插入候选已失效；请重新预览并携带新 expected")])
        shadow = _shadow_state(self.state)
        try:
            subgraph_service.insert(shadow, candidate["body"])
        except Exception as exc:
            return _failure("stale", _issues_from_exception(exc))
        if shadow.text != candidate["after_text"]:
            return _failure("stale", [_issue(
                "", "stale-candidate",
                "重新执行插入得到的候选与预检时不一致，候选已失效；请重新预览")])
        def _without_instance(binding):
            copied = copy.deepcopy(binding) if isinstance(binding, dict) else binding
            if isinstance(copied, dict):
                copied.pop("instanceId", None)
            return copied
        if ([_without_instance(b) for b in shadow.bindings]
                != [_without_instance(b) for b in candidate["after_bindings"]]):
            return _failure("stale", [_issue(
                "bindings", "stale-candidate",
                "重新执行插入得到的绑定与预检时不一致，候选已失效；请重新预览")])
        old_doc = json.loads(self.state.text)
        new_doc = json.loads(candidate["after_text"])
        binding_issues = _validate_insert_bindings(
            self.state, old_doc, new_doc, candidate["base_bindings"],
            candidate["after_bindings"])
        if binding_issues:
            return _failure("stale", binding_issues)
        return self._adopt_candidate(candidate)

    # -- trusted undo/redo -------------------------------------------------

    def restore(self, handle, direction, epoch):
        try:
            return self._restore(handle, direction, epoch)
        except Exception as exc:
            return _failure("rejected", _issues_from_exception(exc))

    def _restore(self, handle, direction, epoch):
        if direction not in ("undo", "redo"):
            return _failure("rejected", [_issue("direction", "invalid-direction",
                                                'direction 必须是 "undo" 或 "redo"')])
        if type(epoch) is not int or epoch < 0:
            return _failure("rejected", [_issue("epoch", "type",
                                                "epoch 必须是页面 history.epoch 的整数（非负）")])
        if not isinstance(handle, str) or not handle:
            return _failure("rejected", [_issue("handle", "type", "handle 必须是非空字符串")])
        record = self._handles.get(handle)
        if record is None:
            return _failure("stale", [_issue(
                "handle", "unknown-handle",
                "历史句柄不存在或已失效（可能来自旧会话/已重置）；不会改动当前模型")])
        if epoch != record["epoch"]:
            self._handles.pop(handle, None)
            return _failure("stale", [_issue(
                "epoch", "epoch-mismatch",
                "历史句柄属于另一个页面 epoch，条目已失效；不会改动当前模型")])

        # Any restore attempt for a live handle invalidates a pending candidate.
        self._candidate = None
        expected = record["after"] if direction == "undo" else record["before"]
        target = record["before"] if direction == "undo" else record["after"]
        # Compare canonical digests, not raw JSON text: a JS PUT may reorder
        # object keys while leaving the same document/bindings.  A branch or
        # any real change on the current side still mismatches and invalidates.
        if (_doc_digest(self.state.text) != expected.get("doc_digest")
                or sp.digest_json(self.state.bindings) != expected.get("bindings_digest")):
            self._handles.pop(handle, None)
            return _failure("stale", [_issue(
                "handle", "current-mismatch",
                "当前模型/绑定与该历史条目的预期一侧不符，条目已失效；不会改动当前模型")])

        snapshot_issues = _validate_snapshot_bindings(target["text"], target["bindings"])
        if snapshot_issues:
            self._handles.pop(handle, None)
            return _failure("stale", snapshot_issues)
        try:
            document = Document.load(target["text"])
        except Exception as exc:
            self._handles.pop(handle, None)
            return _failure("stale", _issues_from_exception(exc))

        self.state._adopt_document(document, copy.deepcopy(target["bindings"]))
        record["undone"] = direction == "undo"
        self._last_commit = None
        payload = copy.deepcopy(self.state.payload())
        return {"ok": True, "payload": payload}
