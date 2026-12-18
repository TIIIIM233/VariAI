"""Service orchestration for versioned shared subgraphs.

The server layer only guards, parses, dispatches and maps status codes; every
preview/apply, token, lock, binding and save-pending rule lives here.  Route
handlers take ``(state, body)`` and return the response envelope; request
problems raise :class:`~vari_ai.subgraph_ports.SubgraphError`.
"""

from __future__ import annotations

import copy
import json
import secrets
from typing import Any

from .. import embedded as embedded_values
from .. import subgraph_expand as sx
from .. import subgraph_index as sidx
from .. import subgraph_ports as sp
from .. import subgraph_store as store
from ..document import Document
from . import embedded_service

INPUT, OUTPUT = sp.INPUT, sp.OUTPUT

_NEW_MODULE = "mod_" + "0" * 12  # placeholder shape; real ids are random
_MISSING = sx.MISSING


# --- small helpers ----------------------------------------------------------


def _digest_body(body: dict[str, Any]) -> str:
    stripped = {k: v for k, v in body.items() if k != "expected"}
    return sp.digest_json(stripped)


def _baselines(state) -> dict[str, str]:
    return {
        "baseModelDigest": sp.model_digest(state.text),
        "baseBindingsDigest": sp.digest_json(state.bindings),
    }


def _issue(code: str, message: str, path: str = "") -> dict[str, str]:
    return sp.issue(path, code, message)


def _find_module(library: dict[str, Any], module_id: str):
    for module in library.get("modules", []):
        if module.get("moduleId") == module_id:
            return module
    return None


def _find_version(module, version):
    versions = module.get("versions", []) if module else []
    if version is None:
        return versions[-1] if versions else None
    for record in versions:
        if record.get("version") == version:
            return record
    return None


def _load_library(state):
    """Load the library; a missing dir/file is an empty available library."""
    return store.load_library(state.library_dir)


def _binding_roots(state):
    roots = []
    for binding in state.bindings:
        path = tuple(binding.get("path", []))
        name = binding.get("name")
        if isinstance(name, str):
            roots.append((binding.get("instanceId"), path + (name,), binding))
    return roots


def _find_locker(state, target_path, *, exclude_instance_id=None):
    """Return the binding whose instance scope contains target_path, if any.

    A binding root is ``path + [name]``; a target equal to that root or inside
    it is locked.  ``exclude_instance_id`` skips the operating instance itself
    so upgrade/detach/copy only reject when nested inside *another* instance.
    """
    target = tuple(target_path)
    for instance_id, root, binding in _binding_roots(state):
        if exclude_instance_id is not None and instance_id == exclude_instance_id:
            continue
        if len(target) >= len(root) and target[: len(root)] == root:
            return binding
    return None


def _check_not_locked(state, target_path, *, exclude_instance_id=None):
    locker = _find_locker(state, target_path, exclude_instance_id=exclude_instance_id)
    if locker is not None:
        name = locker.get("name", "")
        path = ".".join(locker.get("path", [])) or "根作用域"
        sp.fail(_issue("locked-ancestor",
                       f"目标在锁定的组合模块实例 {path}.{name} 内，不能写入或操作",
                       f"modules.{name}"))


def _verify_token(state, body, kind: str) -> dict[str, Any]:
    token = body.get("expected")
    if not isinstance(token, dict) or token.get("kind") != kind:
        sp.fail(_issue("stale-preview", "预览令牌无效或已过期，请重新预览", "expected"))
    if token.get("requestDigest") != _digest_body(body):
        sp.fail(_issue("stale-preview", "请求内容与预览不一致，请重新预览", "expected"))
    base = _baselines(state)
    if token.get("baseModelDigest") != base["baseModelDigest"]:
        sp.fail(_issue("stale-preview", "模型已在预览后改变，请重新预览", "expected"))
    if token.get("baseBindingsDigest") != base["baseBindingsDigest"]:
        sp.fail(_issue("stale-preview", "绑定已在预览后改变，请重新预览", "expected"))
    return token


def _preview_envelope(preview: dict[str, Any]) -> dict[str, Any]:
    return {"ok": True, "preview": preview}


def _port_table(version_record) -> dict[str, dict[str, Any]]:
    table = {}
    interface = version_record.get("interface", {})
    for list_key, direction in (("inputs", INPUT), ("outputs", OUTPUT)):
        for port in interface.get(list_key, []):
            if isinstance(port, dict) and port.get("portId"):
                table[port["portId"]] = {**port, "direction": direction}
    return table


def _version_meta(version_record) -> tuple[dict[str, Any], str]:
    """Return a version snapshot body's (paramDefs, description) for the UI."""
    if not isinstance(version_record, dict):
        return {}, ""
    snapshot = version_record.get("snapshot")
    modules = snapshot.get("modules") if isinstance(snapshot, dict) else None
    body = modules.get(sp.SNAPSHOT_BODY) if isinstance(modules, dict) else None
    if not isinstance(body, dict):
        return {}, ""
    raw_defs = body.get("paramDefs")
    defs = copy.deepcopy(dict(raw_defs)) if isinstance(raw_defs, dict) else {}
    raw_desc = body.get("description")
    desc = raw_desc if isinstance(raw_desc, str) else ""
    return defs, desc


def _version_embedded(version_record) -> dict[str, Any]:
    """Embedded defaults derived from one version snapshot body.

    Never stored in the library record: the stored version is immutable, so
    this read-only view is recomputed whenever the browser payload is built.
    """
    if not isinstance(version_record, dict):
        return {}
    snapshot = version_record.get("snapshot")
    modules = snapshot.get("modules") if isinstance(snapshot, dict) else None
    body = modules.get(sp.SNAPSHOT_BODY) if isinstance(modules, dict) else None
    if not isinstance(body, dict):
        return {}
    try:
        return embedded_values.embedded_variables(body)
    except Exception:
        return {}


def _enrich_ports(plan_ports, version_record):
    table = _port_table(version_record)
    enriched = []
    for entry in plan_ports:
        port = dict(entry)
        meta = table.get(entry.get("portId"), {})
        port.setdefault("dtype", meta.get("dtype"))
        port.setdefault("shape", meta.get("shape"))
        enriched.append(port)
    return enriched


# --- library ----------------------------------------------------------------


def _library_response(library: dict[str, Any]) -> dict[str, Any]:
    """Build the browser library response from an already-loaded library.

    Pure, read-only conversion: derived metadata is attached to deep copies of
    the modules, never to the passed library or its version records, and no
    file is read or written here.  GET /api/library and successful publish
    responses (including idempotent duplicates) share this view so the palette
    sees the same ``versionMeta`` immediately after a publish.
    """
    # Derived, read-only browser metadata lives beside (never inside) the
    # stored version records, which stay byte-for-byte what the library file
    # holds.  ``versionMeta`` aligns one entry per version; the module-level
    # ``paramDefs``/``description`` conveniences mirror the latest version.
    enriched: list[dict[str, Any]] = []
    for module in library.get("modules", []):
        if not isinstance(module, dict):
            enriched.append(copy.deepcopy(module))
            continue
        entry = copy.deepcopy(module)
        version_meta: list[dict[str, Any]] = []
        for record in entry.get("versions", []):
            if isinstance(record, dict):
                defs, desc = _version_meta(record)
                meta = {
                    "version": record.get("version"),
                    "paramDefs": defs,
                    "description": desc,
                }
                embedded_defaults = _version_embedded(record)
                if embedded_defaults:
                    # Derived fields live only on the response copy, never in
                    # the stored version record.  Old versions without embedded
                    # variables keep the exact pre-embedded payload shape.
                    record["embeddedVariables"] = copy.deepcopy(embedded_defaults)
                    meta["embeddedVariables"] = embedded_defaults
                version_meta.append(meta)
        latest = version_meta[-1] if version_meta else {"paramDefs": {}, "description": ""}
        entry["versionMeta"] = version_meta
        entry["paramDefs"] = copy.deepcopy(latest["paramDefs"])
        entry["description"] = latest["description"]
        if latest.get("embeddedVariables"):
            entry["embeddedVariables"] = copy.deepcopy(latest["embeddedVariables"])
        enriched.append(entry)
    return {"ok": True, "available": True, "warning": None,
            "modules": enriched}


def library_payload(state) -> dict[str, Any]:
    try:
        library = _load_library(state)
    except sp.SubgraphError as exc:
        first = exc.issues[0] if exc.issues else {
            "path": "library.json", "code": "library-unavailable",
            "message": "组合模块图库不可用"}
        return {"ok": True, "available": False, "warning": first, "modules": []}
    return _library_response(library)


# --- publish ----------------------------------------------------------------


def _evaluate_publish(state, body, library, module_id):
    path = list(body.get("path", []))
    name = body.get("name")
    module_name = body.get("moduleName")
    category = body.get("category", "")
    port_map = body.get("portMap") or {}
    ports_spec = body.get("ports") if isinstance(body.get("ports"), dict) else {}
    inputs_ov = ports_spec.get("inputs")
    outputs_ov = ports_spec.get("outputs")

    existing = _find_module(library, module_id)
    same_name = None
    if existing is not None:
        latest_record = existing["versions"][-1]
        previous_interface = latest_record.get("interface")
        expected_latest = latest_record["version"]
        next_version = expected_latest + 1
    else:
        for module in library.get("modules", []):
            if module.get("name") == module_name:
                same_name = module
                break
        # A brand-new module id has no previous interface of its own.  A
        # same-name module is a different id: do not pass its interface as an
        # inheritable previous, or an identical idempotent retry regenerates
        # the same v1 ids and trips port-id-conflict before the store's
        # same-name duplicate branch (contract F1).  The store handles
        # same-name idempotency / module-exists via semantic origins and the
        # expected_latest=0 CAS; known-id version inheritance is unchanged in
        # the existing-module branch above.
        previous_interface = None
        expected_latest = 0
        next_version = 1

    # Only pass the optional keyword when the request actually carries the
    # field, so older collaborators/mocks with the pre-embedded signature keep
    # working for requests that never mention embedded inputs.
    if "embeddedInputs" in body:
        built = sp.build_snapshot(state.document, path, name,
                                  embedded_inputs=body["embeddedInputs"])
    else:
        built = sp.build_snapshot(state.document, path, name)
    candidates = built["candidates"]
    embedded_variables = built.get("embeddedVariables")
    if not isinstance(embedded_variables, dict):
        embedded_variables = {}
    snapshot = built["snapshot"]
    body = snapshot.get("modules", {}).get(sp.SNAPSHOT_BODY, {})
    publish_defs = copy.deepcopy(body.get("paramDefs", {})) if isinstance(body, dict) else {}
    publish_desc = body.get("description", "") if isinstance(body, dict) else ""
    dependencies = sx.collect_dependencies(state.bindings, tuple(path) + (name,))
    ops = sx.collect_ops(snapshot)
    content = sp.content_digest(snapshot, dependencies, ops)
    seed = f"{content}:v{next_version}"
    iface = sp.build_interface(
        candidates, seed=seed, inputs=inputs_ov, outputs=outputs_ov,
        previous_ports=previous_interface, port_map=port_map)
    definition = {
        "snapshot": snapshot,
        "interface": iface["interface"],
        "dependencies": dependencies,
        "ops": ops,
    }
    semantic = sp.semantic_digest(definition, iface["port_origins"])
    definition_digest = sp.definition_digest(definition)
    latest_record = None
    target_module = existing or same_name
    if target_module is not None:
        latest_record = target_module["versions"][-1]
    duplicate = bool(latest_record and latest_record.get("semanticDigest") == semantic)
    return {
        "moduleId": module_id, "moduleName": module_name, "category": category,
        "definition": definition, "semanticDigest": semantic,
        "definitionDigest": definition_digest, "expectedLatest": expected_latest,
        "nextVersion": next_version, "previousInterface": previous_interface,
        "candidates": candidates, "duplicate": duplicate,
        "existingVersion": latest_record["version"] if latest_record else None,
        "description": publish_desc if isinstance(publish_desc, str) else "",
        "paramDefs": publish_defs if isinstance(publish_defs, dict) else {},
        "embeddedVariables": embedded_variables,
    }


def _check_previewed_target_metadata(locked_library, module_id, token, body):
    """Block a stale preview from overwriting a concurrent metadata change.

    Runs inside the library lock via publish's build callback. A request that
    intentionally renames an existing target (or retries a completed rename)
    is allowed: a conflict is raised only when a field changed after the
    preview AND the new request still carries a different value for that
    field. A target that disappeared keeps the store's existing CAS error.
    """
    original_name = token.get("targetName")
    if original_name is None:
        return
    current = _find_module(locked_library, module_id)
    if current is None:
        return
    requested_name = body.get("moduleName")
    requested_category = body.get("category", "")
    if not isinstance(requested_name, str) or not isinstance(requested_category, str):
        return  # Let the regular validation own type errors unchanged.
    requested_name = requested_name.strip()
    requested_category = requested_category.strip()
    current_name = current.get("name")
    current_category = current.get("category", "")
    original_category = token.get("targetCategory", "")
    if current_name != original_name and requested_name != current_name:
        sp.fail(_issue(
            "stale-preview",
            f"目标模块名称已在预览后改变（当前为“{current_name}”），请重新预览以确认",
            "moduleName",
        ))
    if current_category != original_category and requested_category != current_category:
        sp.fail(_issue(
            "stale-preview",
            f"目标模块分类已在预览后改变（当前为“{current_category}”），请重新预览以确认",
            "category",
        ))


def publish_preview(state, body):
    path = list(body.get("path", []))
    name = body.get("name")
    _check_not_locked(state, tuple(path) + (name,))
    library = _load_library(state)
    target = body.get("target") if isinstance(body.get("target"), dict) else {}
    module_id = target.get("moduleId") or ("mod_" + secrets.token_hex(6))
    ev = _evaluate_publish(state, body, library, module_id)
    target_record = _find_module(library, module_id)
    token = {
        "kind": "publish", **_baselines(state), "moduleId": module_id,
        "expectedLatest": ev["expectedLatest"],
        "definitionDigest": ev["definitionDigest"],
        "semanticDigest": ev["semanticDigest"],
        "requestDigest": _digest_body(body),
        "targetName": target_record.get("name") if target_record is not None else None,
        "targetCategory": (target_record.get("category", "")
                           if target_record is not None else None),
    }
    target_payload = {
        "moduleId": module_id,
        "expectedLatest": ev["expectedLatest"],
        "existing": target_record is not None,
        "name": target_record.get("name") if target_record is not None else None,
        "category": (target_record.get("category", "")
                     if target_record is not None else None),
    }
    preview = {
        "target": target_payload,
        "candidates": ev["candidates"],
        "previousPorts": ev["previousInterface"],
        "ports": ev["definition"]["interface"],
        "definitionDigest": ev["definitionDigest"],
        "semanticDigest": ev["semanticDigest"],
        "nextVersion": ev["nextVersion"],
        "duplicate": ev["duplicate"],
        "existingVersion": ev["existingVersion"],
        "description": ev["description"], "paramDefs": ev["paramDefs"],
        "embeddedVariables": ev["embeddedVariables"],
        "errors": [], "canApply": True, "token": token,
    }
    return _preview_envelope(preview)


def publish(state, body):
    token = _verify_token(state, body, "publish")
    path = list(body.get("path", []))
    name = body.get("name")
    _check_not_locked(state, tuple(path) + (name,))
    module_id = token["moduleId"]

    def build(locked_library):
        _check_previewed_target_metadata(locked_library, module_id, token, body)
        ev = _evaluate_publish(state, body, locked_library, module_id)
        return {key: ev[key] for key in
                ("moduleName", "category", "definition", "semanticDigest")}

    result = store.publish_version(
        state.library_dir, module_id=module_id,
        expected_latest=token["expectedLatest"],
        expected_digest=token["definitionDigest"],
        expected_semantic=token["semanticDigest"], build=build)
    # Reuse the library view already returned by the locked store operation:
    # derive the same browser metadata as GET without rereading files, and
    # without touching the raw stored version records.
    return {"ok": True, "module": result["module"], "version": result["version"],
            "created": result["created"], "duplicate": result["duplicate"],
            "definitionDigest": result["definitionDigest"],
            "library": _library_response(result["library"])}


# --- insert -----------------------------------------------------------------


def _insert_version(state, body, library):
    module_id = body.get("moduleId")
    module = _find_module(library, module_id)
    if module is None:
        sp.fail(_issue("module-not-found", f"图库中没有模块 {module_id!r}", "moduleId"))
    version_record = _find_version(module, body.get("version"))
    if version_record is None:
        sp.fail(_issue("version-not-found",
                       f"模块 {module.get('name')} 没有版本 {body.get('version')!r}", "version"))
    return module, version_record


def _plan_insert(state, body, path, name, version_record, module):
    """Call sx.plan_insert, forwarding embedded_values only when requested."""
    kwargs: dict[str, Any] = {
        "module_name": module.get("name"),
        "params": body["params"] if "params" in body else _MISSING,
        "description": body["description"] if "description" in body else _MISSING,
    }
    if "embeddedValues" in body:
        kwargs["embedded_values"] = body["embeddedValues"]
    return sx.plan_insert(
        state.document, path, name, version_record,
        body.get("bindings") or {}, **kwargs)


def _candidate_embedded(doc, path, name, supplied=None):
    """(embeddedVariables, embeddedNames) for a planned candidate document."""
    node = embedded_service.find_instance_node(doc, path, name)
    names = embedded_service.embedded_names(node)
    values = supplied if isinstance(supplied, dict) else None
    if values is None:
        if node is not None:
            try:
                values = embedded_values.embedded_variables(node)
            except Exception:
                values = {}
        else:
            values = {}
    return values, names


def insert_preview(state, body):
    path = list(body.get("path", []))
    _check_not_locked(state, path)
    library = _load_library(state)
    module, version_record = _insert_version(state, body, library)
    name = body.get("name") or sx.default_instance_name(
        state.document, path, module.get("name"))
    plan = _plan_insert(state, body, path, name, version_record, module)
    ports = _enrich_ports(plan["ports"], version_record)
    embedded_variables, embedded_names = _candidate_embedded(
        plan.get("doc"), path, name, plan.get("embeddedVariables"))
    shapes, scope_shapes = embedded_service.candidate_shapes(plan.get("doc"))
    token = {
        "kind": "insert", **_baselines(state),
        "moduleId": module["moduleId"], "version": version_record["version"],
        "definitionDigest": version_record["definitionDigest"],
        "requestDigest": _digest_body(body),
    }
    preview = {
        "module": {"moduleId": module["moduleId"], "name": module.get("name"),
                   "category": module.get("category"), "version": version_record["version"]},
        "name": name, "ports": ports, "errors": plan["issues"],
        "canApply": bool(plan["ok"]), "token": token,
        "description": plan.get("description", ""),
        "paramDefs": plan.get("paramDefs", {}),
        "params": plan.get("params", {}),
        "embeddedVariables": embedded_variables,
        "embeddedNames": embedded_names,
        "shapes": shapes,
        "scope_shapes": scope_shapes,
    }
    return _preview_envelope(preview)


def insert(state, body):
    token = _verify_token(state, body, "insert")
    path = list(body.get("path", []))
    _check_not_locked(state, path)
    library = _load_library(state)
    module, version_record = _insert_version(state, body, library)
    if version_record["definitionDigest"] != token.get("definitionDigest"):
        sp.fail(_issue("definition-mismatch", "库中目标版本摘要与预览不一致，请重新预览", "version"))
    name = body.get("name")
    plan = _plan_insert(state, body, path, name, version_record, module)
    if not plan["ok"]:
        sp.fail(plan["issues"])
    candidate = plan["doc"]
    document = Document.load(json.dumps(candidate, ensure_ascii=False))
    binding = sidx.make_binding(
        version_record, module_id=module["moduleId"], module_name=module.get("name"),
        category=module.get("category", ""), path=path, name=name,
        ports=plan["binding_ports"], doc=candidate)
    new_bindings = list(state.bindings) + [binding]
    state._adopt_document(document, new_bindings)
    payload = state.payload()
    embedded_variables, embedded_names = _candidate_embedded(
        candidate, path, name, plan.get("embeddedVariables"))
    payload["applied"] = {
        "kind": "insert", "path": path, "name": name,
        "instanceId": binding["instanceId"], "moduleId": module["moduleId"],
        "toVersion": version_record["version"],
        "definitionDigest": version_record["definitionDigest"], "modelChanged": True,
        "description": plan.get("description", ""), "params": plan.get("params", {}),
        "embeddedVariables": embedded_variables, "embeddedNames": embedded_names}
    return payload


# --- upgrade ----------------------------------------------------------------


def _current_binding(state, body):
    path = list(body.get("path", []))
    name = body.get("name")
    binding = sidx.binding_for(state.bindings, path, name)
    if binding is None:
        sp.fail(_issue("instance-not-found", f"找不到绑定实例 {name!r}", f"modules.{name}"))
    return path, name, binding


def _recover_versions(state, library, binding, target_version=None):
    module = _find_module(library, binding.get("moduleId"))
    if module is None:
        sp.fail(_issue("source-missing",
                       "图库中找不到该实例的来源模块，升级已禁用（绑定仍保留）", "moduleId"))
    current = _find_version(module, binding.get("version"))
    if current is None or current.get("definitionDigest") != binding.get("definitionDigest"):
        sp.fail(_issue("source-missing",
                       "钉住的模块版本或定义指纹无法在图库找回，升级已禁用", "version"))
    target = _find_version(module, target_version) if target_version is not None else module["versions"][-1]
    if target is None:
        sp.fail(_issue("version-not-found", f"没有目标版本 {target_version!r}", "version"))
    return module, current, target


def upgrade_preview(state, body):
    path, name, binding = _current_binding(state, body)
    _check_not_locked(state, tuple(path) + (name,), exclude_instance_id=binding.get("instanceId"))
    library = _load_library(state)
    module, current, target = _recover_versions(state, library, binding, body.get("version"))
    plan = sx.plan_upgrade(
        state.document, path, name, binding, current, target,
        body.get("bindings") or {}, module_name=binding.get("moduleName"))
    ports = _enrich_ports(plan["ports"], target)
    changes = plan.get("changes", {})
    embedded_variables, embedded_names = _candidate_embedded(
        plan.get("doc"), path, name, plan.get("embeddedVariables"))
    shapes, scope_shapes = embedded_service.candidate_shapes(plan.get("doc"))
    token = {
        "kind": "upgrade", **_baselines(state),
        "instanceId": binding.get("instanceId"),
        "currentVersion": binding.get("version"),
        "currentDefinitionDigest": binding.get("definitionDigest"),
        "targetVersion": target["version"],
        "targetDefinitionDigest": target["definitionDigest"],
        "requestDigest": _digest_body(body),
    }
    preview = {
        "fromVersion": current["version"], "toVersion": target["version"],
        "fromDefinitionDigest": current["definitionDigest"],
        "toDefinitionDigest": target["definitionDigest"],
        "module": {"moduleId": module["moduleId"], "name": module.get("name")},
        "ports": ports,
        "diff": {k: changes.get(k) for k in ("added", "removed", "renamed", "reordered")},
        "outputImpacts": changes.get("outputImpacts", []),
        "errors": plan["issues"], "canApply": bool(plan["ok"]), "token": token,
        "description": plan.get("description", ""),
        "paramDefs": plan.get("paramDefs", {}),
        "params": plan.get("params", {}),
        "embeddedVariables": embedded_variables,
        "embeddedChanges": changes.get("embedded", []),
        "embeddedNames": embedded_names,
        "shapes": shapes,
        "scope_shapes": scope_shapes,
    }
    return _preview_envelope(preview)


def upgrade(state, body):
    token = _verify_token(state, body, "upgrade")
    path, name, binding = _current_binding(state, body)
    if (binding.get("instanceId") != token.get("instanceId")
            or binding.get("version") != token.get("currentVersion")
            or binding.get("definitionDigest") != token.get("currentDefinitionDigest")):
        sp.fail(_issue("stale-preview", "实例绑定已变化，请重新预览升级", "expected"))
    _check_not_locked(state, tuple(path) + (name,), exclude_instance_id=binding.get("instanceId"))
    library = _load_library(state)
    module, current, target = _recover_versions(state, library, binding, body.get("version"))
    if target["definitionDigest"] != token.get("targetDefinitionDigest"):
        sp.fail(_issue("definition-mismatch", "目标版本摘要与预览不一致，请重新预览", "version"))
    plan = sx.plan_upgrade(
        state.document, path, name, binding, current, target,
        body.get("bindings") or {}, module_name=binding.get("moduleName"))
    if not plan["ok"]:
        sp.fail(plan["issues"])
    candidate = plan["doc"]
    new_text = json.dumps(candidate, ensure_ascii=False)
    document = Document.load(new_text)
    model_changed = document.dump() != state.text
    updated = sidx.make_binding(
        target, module_id=binding.get("moduleId"),
        module_name=module.get("name"), category=module.get("category", ""),
        path=path, name=name, ports=plan["binding_ports"], doc=candidate,
        instance_id=binding.get("instanceId"))
    new_bindings = []
    replaced = False
    for existing in state.bindings:
        if existing.get("instanceId") == binding.get("instanceId") and not replaced:
            new_bindings.append(updated)
            replaced = True
        else:
            new_bindings.append(existing)
    if not replaced:
        new_bindings.append(updated)
    state._adopt_document(document, new_bindings)
    payload = state.payload()
    embedded_variables, embedded_names = _candidate_embedded(
        candidate, path, name, plan.get("embeddedVariables"))
    payload["applied"] = {
        "kind": "upgrade", "path": path, "name": name,
        "instanceId": binding.get("instanceId"), "moduleId": binding.get("moduleId"),
        "fromVersion": current["version"], "toVersion": target["version"],
        "definitionDigest": target["definitionDigest"], "modelChanged": model_changed,
        "description": plan.get("description", ""), "params": plan.get("params", {}),
        "embeddedVariables": embedded_variables, "embeddedNames": embedded_names}
    return payload


# --- detach / edit-copy -----------------------------------------------------


def _verify_instance(body, binding):
    if body.get("instanceId") != binding.get("instanceId") or body.get("version") != binding.get("version"):
        sp.fail(_issue("stale-binding", "实例版本或标识已变化，请重新操作", "expected"))


def detach(state, body):
    path, name, binding = _current_binding(state, body)
    _verify_instance(body, binding)
    _check_not_locked(state, tuple(path) + (name,), exclude_instance_id=binding.get("instanceId"))
    origin = {
        "moduleId": binding.get("moduleId"), "version": binding.get("version"),
        "definitionDigest": binding.get("definitionDigest"),
        "instanceId": binding.get("instanceId")}
    state.bindings = [b for b in state.bindings
                      if b.get("instanceId") != binding.get("instanceId")]
    payload = state.payload()
    payload["detached"] = {"origin": origin}
    return payload


def _unique_copy_name(parent_scope, name, requested=None):
    modules = parent_scope.get("modules", {})
    occupied = set(modules) if isinstance(modules, dict) else set()
    if requested:
        if not isinstance(requested, str) or not requested.isidentifier():
            sp.fail(_issue("name-invalid", f"副本名必须是合法标识符: {requested!r}", "copyName"))
        if requested in occupied:
            sp.fail(_issue("name-exists", f"作用域已存在节点 {requested}", "copyName"))
        return requested
    base = f"{name}_copy"
    candidate, counter = base, 2
    while candidate in occupied:
        candidate, counter = f"{base}_{counter}", counter + 1
    return candidate


def _collect_subtree_names(node) -> set[str]:
    names: set[str] = set()
    def walk(scope):
        if not isinstance(scope, dict):
            return
        variables = scope.get("variables", {})
        if isinstance(variables, dict):
            names.update(variables)
        modules = scope.get("modules", {})
        if isinstance(modules, dict):
            for child in modules.values():
                if isinstance(child, dict):
                    if "op" in child:
                        for key in ("inputs", "outputs"):
                            items = child.get(key, [])
                            if isinstance(items, list):
                                names.update(i for i in items if isinstance(i, str))
                    else:
                        walk(child)
    walk(node)
    return names


def edit_copy(state, body):
    path, name, binding = _current_binding(state, body)
    _verify_instance(body, binding)
    _check_not_locked(state, tuple(path) + (name,), exclude_instance_id=binding.get("instanceId"))
    doc = json.loads(state.text)
    parent_scope = doc
    for segment in path:
        parent_scope = parent_scope["modules"][segment]
    modules = parent_scope.get("modules", {})
    if name not in modules:
        sp.fail(_issue(f"modules.{name}", "instance-not-found", f"找不到实例节点 {name}"))
    old_node = modules[name]
    copy_name = _unique_copy_name(parent_scope, name, body.get("copyName"))

    port_order = binding.get("portOrder", [])
    ports = binding.get("ports", {})
    output_ids = {p.get("portId") for p in port_order if p.get("direction") == OUTPUT}
    output_vars = [ports[pid] for pid in output_ids if isinstance(ports.get(pid), str)]

    parent_variables = parent_scope.setdefault("variables", {})
    used = set(parent_variables) | set(modules) | _collect_subtree_names(old_node)
    rename_map: dict[str, str] = {}
    new_declarations: dict[str, dict[str, Any]] = {}
    for old_var in output_vars:
        base = f"{copy_name}__{old_var}"
        new_var, counter = base, 2
        while new_var in used:
            new_var, counter = f"{base}_{counter}", counter + 1
        used.add(new_var)
        rename_map[old_var] = new_var
        declaration = parent_variables.get(old_var)
        if not isinstance(declaration, dict):
            for port in port_order:
                if port.get("direction") == OUTPUT and ports.get(port.get("portId")) == old_var:
                    declaration = {"dtype": port.get("dtype")}
                    if port.get("shape") is not None:
                        declaration["shape"] = copy.deepcopy(port.get("shape"))
                    break
        new_declarations[new_var] = copy.deepcopy(declaration) if isinstance(declaration, dict) else {"dtype": "float32"}

    copied = sidx._rewrite_node(old_node, rename_map)
    modules[copy_name] = copied
    parent_variables.update(new_declarations)

    new_root = tuple(path) + (copy_name,)
    old_root = tuple(path) + (name,)
    cloned = sidx.clone_bindings_under(
        state.bindings, doc, old_root, new_root, rename_ports=rename_map)

    document = Document.load(json.dumps(doc, ensure_ascii=False))
    new_bindings = list(state.bindings) + cloned
    state._adopt_document(document, new_bindings)
    origin = {
        "moduleId": binding.get("moduleId"), "version": binding.get("version"),
        "definitionDigest": binding.get("definitionDigest"),
        "instanceId": binding.get("instanceId")}
    payload = state.payload()
    payload["copy"] = {"path": path, "name": copy_name, "origin": origin}
    return payload


# --- PUT reconcile and save -------------------------------------------------


def reconcile_after_put(old_doc, new_doc, bindings):
    result = sidx.reconcile_on_put(old_doc, new_doc, bindings)
    if result.get("issues"):
        raise sp.SubgraphError("实例绑定被锁定，PUT 被拒绝", result["issues"])
    return result["bindings"]


def save_state(state) -> dict[str, Any]:
    """Atomic model-then-index save with pending-index retry semantics."""
    model_changed = (state.saved_model_digest is None
                     or sp.model_digest(state.text) != state.saved_model_digest)
    bindings_changed = sp.digest_json(state.bindings) != sp.digest_json(state.saved_bindings)
    needs_index = (state.index_pending or bindings_changed or
                   (model_changed and (bool(state.bindings) or state.index_present)))
    if not model_changed and not needs_index:
        return {"model": False, "bindings": False, "errors": []}

    model_written = False
    if model_changed:
        state._write_model()  # OSError propagates with the original path/ semantics
        state.saved_model_digest = sp.model_digest(state.text)
        model_written = True

    if not needs_index:
        return {"model": model_written, "bindings": False, "errors": []}

    index_name = sidx.index_path(state.path).name
    try:
        sidx.write_index(state.path, state.text, state.bindings)
    except OSError as exc:
        state.index_pending = True
        if model_written:
            message = f"模型已保存，绑定未保存：{exc}"
        else:
            message = f"绑定未保存，仍使用上次成功绑定：{exc}"
        return {"model": model_written, "bindings": False,
                "errors": [{"path": index_name, "code": "index-io", "message": message}]}

    state.saved_bindings = copy.deepcopy(state.bindings)
    state.index_present = True
    state.index_pending = False
    state.index_warning = None
    return {"model": model_written, "bindings": True, "errors": []}


# --- embedded instance editing ----------------------------------------------


def embedded_preview(state, body):
    """Preview embedded-value edits on a bound instance without adopting them."""
    return embedded_service.embedded_preview(state, body)


def embedded(state, body):
    """Apply embedded-value edits after the preview token still matches."""
    return embedded_service.embedded(state, body)


__all__ = ["library_payload", "publish_preview", "publish", "insert_preview", "insert",
           "upgrade_preview", "upgrade", "detach", "edit_copy", "reconcile_after_put",
           "save_state", "embedded_preview", "embedded"]
