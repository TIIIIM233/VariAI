"""Cross-process atomic storage for the user-level subgraph library.

The library is one canonical JSON file under a user data directory.  Every
write happens under an exclusive native file lock and goes through a sibling
``.tmp`` file plus :func:`os.replace`; readers validate the complete library
(schema, version chain, digests, definitions, dependencies) and treat any
problem as ``library-unavailable`` instead of trusting a partial document.
"""

from __future__ import annotations

import contextlib
import copy
import json
import os
import re
import sys
import time
from collections.abc import Callable, Iterator, Mapping
from pathlib import Path
from typing import Any

from . import subgraph_ports as sp

if os.name == "nt":
    import msvcrt
else:  # pragma: no cover - exercised on POSIX only
    import fcntl

LIBRARY_FILE = "library.json"
LIBRARY_VERSION = sp.LIBRARY_VERSION
LOCK_FILE = sp.LOCK_FILE
LOCK_TIMEOUT_SECONDS = 5.0

_MODULE_ID_RE = re.compile(r"^mod_[0-9a-f]{12}$")
_MODULE_FIELDS = frozenset({"moduleId", "name", "category", "versions"})
_VERSION_FIELDS = frozenset(
    {"version", "definitionDigest", "semanticDigest", "snapshot", "interface",
     "dependencies", "ops"}
)
_DEFINITION_FIELDS = ("snapshot", "interface", "dependencies", "ops")


# --- small helpers ----------------------------------------------------------


def _library_path(root: Any) -> Path:
    return Path(root) / LIBRARY_FILE


def _io_error(message: str, path: Any = "") -> sp.SubgraphError:
    return sp.SubgraphError(message, [sp.issue(str(path), "io", message)])


def _unavailable(message: str, detail: list[dict[str, str]] | None = None) -> sp.SubgraphError:
    issues = [sp.issue(LIBRARY_FILE, "library-unavailable", message)]
    if detail:
        issues.extend(dict(item) for item in detail)
    return sp.SubgraphError(message, issues)


def _valid_module_id(value: Any, path: str = "moduleId") -> str:
    if not isinstance(value, str) or not _MODULE_ID_RE.match(value):
        sp.fail(sp.issue(path, "module-id", f"moduleId 必须形如 mod_<12hex>: {value!r}"))
    return value


def _valid_name(value: Any, path: str = "moduleName") -> str:
    if not isinstance(value, str):
        sp.fail(sp.issue(path, "type", "模块名必须是字符串"))
    normalized = value.strip()
    if not normalized:
        sp.fail(sp.issue(path, "name", "模块名不能为空"))
    if len(normalized) > 80:
        sp.fail(sp.issue(path, "limit-name", "模块名过长（上限 80 字符）"))
    return normalized


def _valid_category(value: Any, path: str = "category") -> str:
    if not isinstance(value, str):
        sp.fail(sp.issue(path, "type", "分类必须是字符串"))
    normalized = value.strip()
    if len(normalized) > 40:
        sp.fail(sp.issue(path, "limit-category", "分类过长（上限 40 字符）"))
    return normalized


def _library_order(module: Any) -> tuple[str, str, str]:
    if not isinstance(module, Mapping):
        return ("", "", "")
    return (str(module.get("category", "")), str(module.get("name", "")),
            str(module.get("moduleId", "")))


def _prefix(prefix: str, issues: list[dict[str, str]]) -> list[dict[str, str]]:
    result = []
    for item in issues:
        path = str(item.get("path", ""))
        result.append({**item, "path": f"{prefix}.{path}" if path else prefix})
    return result


# --- paths and locking -------------------------------------------------------


def default_library_dir() -> Path:
    """Return the user-level subgraph library directory without touching disk."""
    override = os.environ.get("VARI_AI_LIBRARY_DIR")
    if override:
        return Path(override).expanduser()
    if sys.platform == "win32":
        base = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
        return Path(base) / "VariAI" / "subgraphs"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "VariAI" / "subgraphs"
    base = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
    return Path(base) / "vari-ai" / "subgraphs"


def _try_lock(handle: Any) -> None:
    if os.name == "nt":
        handle.seek(0)
        msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
    else:  # pragma: no cover - POSIX only
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)


def _unlock(handle: Any) -> None:
    if os.name == "nt":
        handle.seek(0)
        msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
    else:  # pragma: no cover - POSIX only
        fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


@contextlib.contextmanager
def library_lock(root: Any) -> Iterator[Path]:
    """Hold the exclusive library lock, waiting up to LOCK_TIMEOUT_SECONDS."""
    root_path = Path(root)
    lock_path = root_path / LOCK_FILE
    handle = None
    try:
        try:
            root_path.mkdir(parents=True, exist_ok=True)
            handle = open(lock_path, "a+b")
            if os.fstat(handle.fileno()).st_size < 1:
                handle.write(b"\0")
                handle.flush()
        except OSError as exc:
            raise _io_error(f"无法打开图库锁 {lock_path}: {exc}", lock_path) from exc
        deadline = time.monotonic() + LOCK_TIMEOUT_SECONDS
        while True:
            try:
                _try_lock(handle)
                break
            except OSError as exc:
                if time.monotonic() >= deadline:
                    raise _io_error(
                        f"等待图库锁超时（{LOCK_TIMEOUT_SECONDS} 秒）: {lock_path}", lock_path
                    ) from exc
                time.sleep(0.03)
        try:
            yield root_path
        finally:
            try:
                _unlock(handle)
            except OSError:
                pass
    finally:
        if handle is not None:
            handle.close()


# --- reading and writing -----------------------------------------------------


def load_library(root: Any) -> dict[str, Any]:
    """Load and strictly validate the library; a missing file is an empty library."""
    path = _library_path(root)
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return {"version": LIBRARY_VERSION, "modules": []}
    except (OSError, UnicodeError) as exc:
        raise _unavailable(f"无法读取图库 {path}: {exc}") from exc
    try:
        payload = json.loads(text)
    except (TypeError, ValueError) as exc:
        raise _unavailable(f"图库不是合法 JSON: {exc}",
                           [sp.issue(LIBRARY_FILE, "json", f"图库不是合法 JSON: {exc}")]) from exc
    try:
        validate_library(payload)
    except sp.SubgraphError as exc:
        raise _unavailable(f"图库损坏: {exc.message}", exc.issues) from exc
    return payload


def write_library(root: Any, library: Mapping[str, Any]) -> None:
    """Canonicalise and atomically replace the library file (sorted modules)."""
    if not isinstance(library, Mapping):
        sp.fail(sp.issue("", "type", "图库必须是对象"))
    candidate = copy.deepcopy(dict(library))
    modules = candidate.get("modules")
    if isinstance(modules, list):
        candidate["modules"] = sorted(modules, key=_library_order)
    validate_library(candidate)
    text = sp.canonical_json(candidate) + "\n"
    path = _library_path(root)
    tmp = path.with_name(path.name + ".tmp")
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(tmp, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    except OSError:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise


# --- validation --------------------------------------------------------------


def _interface_directions(interface: Any) -> dict[str, str]:
    result: dict[str, str] = {}
    if not isinstance(interface, Mapping):
        return result
    for list_key, direction in (("inputs", sp.INPUT), ("outputs", sp.OUTPUT)):
        ports = interface.get(list_key, [])
        if isinstance(ports, list):
            for port in ports:
                if isinstance(port, Mapping) and isinstance(port.get("portId"), str):
                    result[port["portId"]] = direction
    return result


def _origins(interface: Any, previous: Any) -> dict[str, str | None]:
    previous_ids = _interface_directions(previous)
    result: dict[str, str | None] = {}
    if not isinstance(interface, Mapping):
        return result
    for list_key, direction in (("inputs", sp.INPUT), ("outputs", sp.OUTPUT)):
        ports = interface.get(list_key, [])
        if not isinstance(ports, list):
            continue
        for port in ports:
            if isinstance(port, Mapping) and isinstance(port.get("portId"), str):
                port_id = port["portId"]
                result[port_id] = port_id if previous_ids.get(port_id) == direction else None
    return result


def _validate_version(module: Mapping[str, Any], base: str, index: int,
                      previous_directions: dict[str, str], earlier_ids: set[str],
                      previous_interface: Any) -> tuple[list[dict[str, str]], dict[str, str], Any]:
    """Validate one version record; returns issues and the updated history."""
    issues: list[dict[str, str]] = []
    version = module["versions"][index]
    path = f"{base}.versions[{index}]"
    if not isinstance(version, Mapping):
        return [sp.issue(path, "type", "版本记录必须是对象")], previous_directions, previous_interface
    for key in sorted(set(version) - _VERSION_FIELDS):
        issues.append(sp.issue(f"{path}.{key}", "unknown-field", f"版本记录包含未知字段: {key}"))
    missing = [key for key in _VERSION_FIELDS if key not in version]
    for key in sorted(missing):
        issues.append(sp.issue(f"{path}.{key}", "missing", f"版本记录缺少字段: {key}"))
    number = version.get("version")
    if type(number) is not int or number != index + 1:
        issues.append(sp.issue(
            f"{path}.version", "version-sequence",
            f"版本号必须从 1 连续递增：期望 {index + 1}，收到 {number!r}",
        ))
    if missing:
        return issues, previous_directions, previous_interface
    try:
        sp.validate_definition(version)
    except sp.SubgraphError as exc:
        issues.extend(_prefix(path, exc.issues))
        return issues, previous_directions, previous_interface
    expected_digest = sp.definition_digest(version)
    if version.get("definitionDigest") != expected_digest:
        issues.append(sp.issue(
            f"{path}.definitionDigest", "definition-digest",
            f"definitionDigest 与定义内容不符：声明 {version.get('definitionDigest')!r}，应为 {expected_digest}",
        ))
    interface = version["interface"]
    current = _interface_directions(interface)
    for list_key, direction in (("inputs", sp.INPUT), ("outputs", sp.OUTPUT)):
        for port_index, port in enumerate(interface[list_key]):
            port_id = port["portId"]
            port_path = f"{path}.interface.{list_key}[{port_index}].portId"
            if port_id in previous_directions:
                if previous_directions[port_id] != direction:
                    issues.append(sp.issue(
                        port_path, "port-direction",
                        f"改向端口不得沿用旧 portId: {port_id}",
                    ))
            elif port_id in earlier_ids:
                issues.append(sp.issue(
                    port_path, "port-id-history",
                    f"新 portId 与历史版本冲突: {port_id}",
                ))
    expected_semantic = sp.semantic_digest(
        version, _origins(interface, previous_interface)
    )
    if version.get("semanticDigest") != expected_semantic:
        issues.append(sp.issue(
            f"{path}.semanticDigest", "semantic-digest",
            f"semanticDigest 与版本语义不符：声明 {version.get('semanticDigest')!r}，应为 {expected_semantic}",
        ))
    return issues, current, interface


def validate_library(library: Mapping[str, Any]) -> None:
    """Schema, version chain, digest and dependency validation for a library."""
    issues: list[dict[str, str]] = []
    if not isinstance(library, Mapping):
        sp.fail(sp.issue("", "type", "图库必须是对象"))
    for key in sorted(set(library) - {"version", "modules"}):
        issues.append(sp.issue(str(key), "unknown-field", f"图库包含未知字段: {key}"))
    for key in ("version", "modules"):
        if key not in library:
            issues.append(sp.issue(key, "missing", f"图库缺少字段: {key}"))
    version = library.get("version")
    if "version" in library and (type(version) is not int or version != LIBRARY_VERSION):
        issues.append(sp.issue(
            "version", "library-version",
            f"仅支持图库 version {LIBRARY_VERSION}，收到 {version!r}",
        ))
    modules = library.get("modules")
    if "modules" in library and not isinstance(modules, list):
        issues.append(sp.issue("modules", "type", "modules 必须是数组"))
    if issues:
        sp.fail(issues)
    assert isinstance(modules, list)

    names: dict[str, int] = {}
    ids: dict[str, int] = {}
    order: list[tuple[str, str, str]] = []
    for module_index, module in enumerate(modules):
        base = f"modules[{module_index}]"
        if not isinstance(module, Mapping):
            issues.append(sp.issue(base, "type", "模块必须是对象"))
            continue
        for key in sorted(set(module) - _MODULE_FIELDS):
            issues.append(sp.issue(f"{base}.{key}", "unknown-field", f"模块包含未知字段: {key}"))
        for key in ("moduleId", "name", "category", "versions"):
            if key not in module:
                issues.append(sp.issue(f"{base}.{key}", "missing", f"模块缺少字段: {key}"))
        module_id = module.get("moduleId")
        if "moduleId" in module and (not isinstance(module_id, str) or not _MODULE_ID_RE.match(module_id)):
            issues.append(sp.issue(f"{base}.moduleId", "module-id", f"moduleId 必须形如 mod_<12hex>: {module_id!r}"))
        elif isinstance(module_id, str):
            if module_id in ids:
                issues.append(sp.issue(f"{base}.moduleId", "duplicate-module-id", f"moduleId 重复: {module_id}"))
            ids.setdefault(module_id, module_index)
        name = module.get("name")
        if "name" in module:
            if not isinstance(name, str) or not name.strip() or len(name) > 80:
                issues.append(sp.issue(f"{base}.name", "name", f"模块名必须是非空字符串且不超过 80 字符: {name!r}"))
            elif name in names:
                issues.append(sp.issue(f"{base}.name", "duplicate-module-name", f"模块名重复: {name}"))
            else:
                names[name] = module_index
        category = module.get("category")
        if "category" in module and (not isinstance(category, str) or len(category) > 40):
            issues.append(sp.issue(f"{base}.category", "category", f"分类必须是不超过 40 字符的字符串: {category!r}"))
        if isinstance(module_id, str) and isinstance(name, str) and isinstance(category, str):
            order.append((category, name, module_id))
        raw_versions = module.get("versions")
        if "versions" in module:
            if not isinstance(raw_versions, list):
                issues.append(sp.issue(f"{base}.versions", "type", "versions 必须是数组"))
            elif not raw_versions:
                issues.append(sp.issue(f"{base}.versions", "version-sequence", "versions 不能为空"))
            else:
                previous_directions: dict[str, str] = {}
                earlier_ids: set[str] = set()
                previous_interface: Any = None
                for version_index in range(len(raw_versions)):
                    version_issues, current_directions, current_interface = _validate_version(
                        module, base, version_index, previous_directions, earlier_ids,
                        previous_interface,
                    )
                    issues.extend(version_issues)
                    if not version_issues:
                        earlier_ids |= set(previous_directions)
                        previous_directions = current_directions
                        previous_interface = current_interface
    if order != sorted(order):
        issues.append(sp.issue("modules", "library-order",
                               "模块必须按 (category, name, moduleId) 排序"))
    if issues:
        sp.fail(issues)

    # Dependency existence, digest match, acyclicity and depth over the whole library.
    for module_index, module in enumerate(modules):
        assert isinstance(module, Mapping)
        for version_index, version in enumerate(module["versions"]):
            assert isinstance(version, Mapping)
            dep_issues = check_dependencies(library, version["dependencies"],
                                            module_id=module["moduleId"])
            for item in dep_issues:
                path = str(item.get("path", ""))
                prefixed = f"modules[{module_index}].versions[{version_index}].{path}" if path else (
                    f"modules[{module_index}].versions[{version_index}]"
                )
                issues.append({**item, "path": prefixed})
    if issues:
        sp.fail(issues)


def check_dependencies(library: Mapping[str, Any], dependencies: Any, *,
                       module_id: str | None = None) -> list[dict[str, str]]:
    """Return issues for dependency existence, digest match, cycles and depth."""
    if not isinstance(dependencies, list):
        return [sp.issue("dependencies", "type", "dependencies 必须是数组")]
    issues: list[dict[str, str]] = []
    nodes = _node_index(library)
    direct: list[tuple[str, int]] = []
    for index, entry in enumerate(dependencies):
        base = f"dependencies[{index}]"
        if not isinstance(entry, Mapping):
            issues.append(sp.issue(base, "type", "依赖必须是对象"))
            continue
        mid, number, digest = entry.get("moduleId"), entry.get("version"), entry.get("definitionDigest")
        if not isinstance(mid, str) or type(number) is not int or not isinstance(digest, str):
            issues.append(sp.issue(base, "dependency-invalid", "依赖缺少 moduleId/version/definitionDigest"))
            continue
        node = nodes.get((mid, number))
        if node is None:
            issues.append(sp.issue(base, "dependency-missing", f"依赖的模块版本不存在: {mid} v{number}"))
            continue
        if node.get("definitionDigest") != digest:
            issues.append(sp.issue(
                f"{base}.definitionDigest", "dependency-mismatch",
                f"依赖 {mid} v{number} 的定义摘要不符：期望 {digest}，实际 {node.get('definitionDigest')}",
            ))
            continue
        direct.append((mid, number))

    memo: dict[tuple[str, int], int] = {}
    visiting: set[tuple[str, int]] = set()
    reported: set[tuple[str, int]] = set()

    def visit(key: tuple[str, int]) -> int:
        if key in memo:
            return memo[key]
        if key in visiting:
            if key not in reported:
                reported.add(key)
                issues.append(sp.issue(
                    "dependencies", "dependency-cycle",
                    f"依赖图存在环（涉及模块 {key[0]} v{key[1]}）",
                ))
            return 0
        visiting.add(key)
        node = nodes.get(key)
        deps = node.get("dependencies") if isinstance(node, Mapping) else []
        deepest = 0
        if isinstance(deps, list):
            for dependency in deps:
                if not isinstance(dependency, Mapping):
                    continue
                mid, number = dependency.get("moduleId"), dependency.get("version")
                if not isinstance(mid, str) or type(number) is not int:
                    continue
                child = (mid, number)
                if child in nodes:
                    deepest = max(deepest, visit(child))
        visiting.discard(key)
        memo[key] = 1 + deepest
        return memo[key]

    depths = [visit(key) for key in direct]
    candidate_depth = 1 + (max(depths) if depths else 0)
    if candidate_depth > sp.MAX_DEPENDENCY_DEPTH:
        label = f"模块 {module_id}" if module_id else "候选版本"
        issues.append(sp.issue(
            "dependencies", "limit-dependency-depth",
            f"{label} 的依赖深度 {candidate_depth} 超过上限 {sp.MAX_DEPENDENCY_DEPTH}",
        ))
    return issues


def _node_index(library: Any) -> dict[tuple[str, int], Mapping[str, Any]]:
    nodes: dict[tuple[str, int], Mapping[str, Any]] = {}
    if not isinstance(library, Mapping):
        return nodes
    modules = library.get("modules")
    if not isinstance(modules, list):
        return nodes
    for module in modules:
        if not isinstance(module, Mapping):
            continue
        mid = module.get("moduleId")
        versions = module.get("versions")
        if not isinstance(versions, list):
            continue
        for version in versions:
            if isinstance(version, Mapping) and type(version.get("version")) is int:
                nodes[(mid, version["version"])] = version
    return nodes


# --- publishing and metadata -------------------------------------------------


def publish_version(root: Any, *, module_id: str, expected_latest: int,
                    expected_digest: str, expected_semantic: str,
                    build: Callable[[dict[str, Any]], Mapping[str, Any]]) -> dict[str, Any]:
    """Append one immutable version under the library lock with CAS checks."""
    _valid_module_id(module_id)
    if type(expected_latest) is not int or expected_latest < 0:
        sp.fail(sp.issue("expected_latest", "type", "expected_latest 必须是非负整数"))
    if not isinstance(expected_digest, str) or not isinstance(expected_semantic, str):
        sp.fail(sp.issue("expected", "type", "expected_digest/expected_semantic 必须是字符串"))
    if not callable(build):
        sp.fail(sp.issue("build", "type", "build 必须是可调用对象"))
    with library_lock(root):
        library = load_library(root)
        modules: list[dict[str, Any]] = library["modules"]
        existing = next((m for m in modules if m.get("moduleId") == module_id), None)
        same_name = None
        built = build(copy.deepcopy(library))
        if not isinstance(built, Mapping):
            sp.fail(sp.issue("build", "type", "build 必须返回对象"))
        for key in ("moduleName", "category", "definition", "semanticDigest"):
            if key not in built:
                sp.fail(sp.issue(f"build.{key}", "missing", f"build 返回缺少字段: {key}"))
        module_name = _valid_name(built["moduleName"])
        category = _valid_category(built["category"])
        definition = built["definition"]
        semantic = built["semanticDigest"]
        if not isinstance(semantic, str):
            sp.fail(sp.issue("semanticDigest", "type", "semanticDigest 必须是字符串"))
        sp.validate_definition(definition)
        definition_digest = sp.definition_digest(definition)
        if existing is None:
            same_name = next((m for m in modules if m.get("name") == module_name), None)
        if existing is not None:
            latest_record = existing["versions"][-1]
            allowed = {_expected_semantic_value(definition, latest_record["interface"])}
        else:
            allowed = {_expected_semantic_value(definition, None)}
            if same_name is not None:
                allowed.add(_expected_semantic_value(
                    definition, same_name["versions"][-1]["interface"]))
        if semantic not in allowed:
            sp.fail(sp.issue(
                "semanticDigest", "semantic-digest",
                f"候选 semanticDigest 与定义不一致：收到 {semantic!r}",
            ))
        dependency_issues = check_dependencies(library, definition["dependencies"],
                                               module_id=module_id)
        if dependency_issues:
            sp.fail(dependency_issues)
        if existing is not None:
            history_issues = _candidate_port_issues(existing, definition["interface"])
            if history_issues:
                sp.fail(history_issues)

        # 1) Idempotent duplicate: same semantic as the target latest version.
        if existing is not None:
            target = existing
        else:
            target = same_name
        if target is not None:
            latest_record = target["versions"][-1]
            if latest_record.get("semanticDigest") == semantic:
                changed = False
                if target["name"] != module_name:
                    if any(m is not target and m.get("name") == module_name for m in modules):
                        sp.fail(sp.issue("moduleName", "module-exists",
                                         f"模块名已存在: {module_name}"))
                    target["name"] = module_name
                    changed = True
                if target["category"] != category:
                    target["category"] = category
                    changed = True
                if changed:
                    library["modules"] = sorted(modules, key=_library_order)
                    write_library(root, library)
                return {"module": copy.deepcopy(target),
                        "version": copy.deepcopy(latest_record),
                        "definitionDigest": latest_record["definitionDigest"],
                        "created": False, "duplicate": True,
                        "library": copy.deepcopy(library)}

        # 2) Compare-and-swap on the latest version and the previewed digests.
        actual_latest = existing["versions"][-1]["version"] if existing is not None else 0
        if expected_latest != actual_latest:
            sp.fail(sp.issue(
                "expected_latest", "publish-conflict",
                f"图库最新版本已为 v{actual_latest}（期望 v{expected_latest}），请重新预览",
            ))
        if expected_digest != definition_digest:
            sp.fail(sp.issue("definitionDigest", "stale-preview",
                             "候选 definitionDigest 与预览不一致，请重新预览"))
        if expected_semantic != semantic:
            sp.fail(sp.issue("semanticDigest", "stale-preview",
                             "候选 semanticDigest 与预览不一致，请重新预览"))
        # 3) A new module may not take another module's name.
        if existing is None and same_name is not None:
            sp.fail(sp.issue("moduleName", "module-exists", f"模块名已存在: {module_name}"))
        if existing is not None and any(m is not existing and m.get("name") == module_name
                                         for m in modules):
            sp.fail(sp.issue("moduleName", "module-exists", f"模块名已存在: {module_name}"))

        # 4) Validation is complete; append and atomically write.
        next_version = (existing["versions"][-1]["version"] if existing is not None else 0) + 1
        record = {
            "version": next_version,
            "definitionDigest": definition_digest,
            "semanticDigest": semantic,
            "snapshot": copy.deepcopy(definition["snapshot"]),
            "interface": copy.deepcopy(definition["interface"]),
            "dependencies": copy.deepcopy(definition["dependencies"]),
            "ops": copy.deepcopy(definition["ops"]),
        }
        if existing is None:
            module = {"moduleId": module_id, "name": module_name, "category": category,
                      "versions": [record]}
            modules.append(module)
        else:
            module = existing
            module["versions"].append(record)
            module["name"] = module_name
            module["category"] = category
        library["modules"] = sorted(modules, key=_library_order)
        write_library(root, library)
        return {"module": copy.deepcopy(module), "version": copy.deepcopy(record),
                "definitionDigest": definition_digest,
                "created": True, "duplicate": False, "library": copy.deepcopy(library)}


def _expected_semantic_value(definition: Mapping[str, Any], previous_interface: Any) -> str:
    return sp.semantic_digest(definition, _origins(definition["interface"], previous_interface))


def _candidate_port_issues(module: Mapping[str, Any], interface: Mapping[str, Any]) -> list[dict[str, str]]:
    versions = module["versions"]
    previous = _interface_directions(versions[-1]["interface"])
    earlier: set[str] = set()
    for record in versions[:-1]:
        earlier |= set(_interface_directions(record["interface"]))
    issues: list[dict[str, str]] = []
    for list_key, direction in (("inputs", sp.INPUT), ("outputs", sp.OUTPUT)):
        for port_index, port in enumerate(interface[list_key]):
            port_id = port["portId"]
            path = f"interface.{list_key}[{port_index}].portId"
            if port_id in previous:
                if previous[port_id] != direction:
                    issues.append(sp.issue(path, "port-direction",
                                           f"改向端口不得沿用旧 portId: {port_id}"))
            elif port_id in earlier:
                issues.append(sp.issue(path, "port-id-history",
                                       f"新 portId 与历史版本冲突: {port_id}"))
    return issues


def update_module_meta(root: Any, module_id: str, name: str | None = None,
                       category: str | None = None) -> dict[str, Any]:
    """Change mutable module metadata without adding a version."""
    _valid_module_id(module_id)
    new_name = _valid_name(name) if name is not None else None
    new_category = _valid_category(category) if category is not None else None
    with library_lock(root):
        library = load_library(root)
        modules: list[dict[str, Any]] = library["modules"]
        module = next((m for m in modules if m.get("moduleId") == module_id), None)
        if module is None:
            sp.fail(sp.issue("moduleId", "module-not-found", f"找不到模块: {module_id}"))
        changed = False
        if new_name is not None:
            if any(m is not module and m.get("name") == new_name for m in modules):
                sp.fail(sp.issue("moduleName", "module-exists", f"模块名已存在: {new_name}"))
            if module["name"] != new_name:
                module["name"] = new_name
                changed = True
        if new_category is not None and module["category"] != new_category:
            module["category"] = new_category
            changed = True
        if changed:
            library["modules"] = sorted(modules, key=_library_order)
            write_library(root, library)
        return copy.deepcopy(module)


__all__ = [
    "LIBRARY_FILE", "LIBRARY_VERSION", "LOCK_FILE", "LOCK_TIMEOUT_SECONDS",
    "check_dependencies", "default_library_dir", "library_lock", "load_library",
    "publish_version", "update_module_meta", "validate_library", "write_library",
]
