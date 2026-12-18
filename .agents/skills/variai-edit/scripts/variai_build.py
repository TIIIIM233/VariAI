#!/usr/bin/env python3
"""受控离线新建/导出 VariAI v2 模型目录: preview / apply。

DRAFT 是独立的完整 v2 主模型文件，文件名成为成品主件名；成品写入一个父目录已存在、
自身尚不存在的全新目录，只新建、永不覆盖，无需 --stopped。原生校验复用同目录
variai_edit.run_check（含临时 ops 复核），布局校验委托同目录 variai_layout。
TOKEN 绑定规范目标路径、草稿与所有实际输入字节、--from、checker 与源基线。
"""
from __future__ import annotations

import argparse
import difflib
import hashlib
import json
import os
import stat
import sys
from pathlib import Path

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

import variai_edit as core
import variai_params as vp
import variai_ports as vport

BUILD_SCHEMA = "variai-build-1"
TOKEN_PREFIX = "vb1-"
OPS_FIELDS = frozenset(("version", "ops"))
OPS_ENTRY_FIELDS = frozenset(("name", "source", "description", "paramDefs", "ports"))
OPS_VERSION = 1
ROLE_LABELS = {"ops": "算子(ops)", "layout": "布局(layout)"}


class LayoutInvalid(core.Failure):
    """布局内容错误；继承旧布局时可降级为 warning。"""


def _has_backup_part(path):
    prefix = core.BACKUP_PREFIX.lower()
    return any(str(part).lower().startswith(prefix) for part in Path(path).parts)


def _norm_key(path):
    return os.path.normcase(os.path.realpath(os.path.abspath(os.fspath(path))))


def _check_links(raw, role):
    links = core.link_components(os.path.abspath(str(raw)))
    if links:
        raise core.Failure("拒绝链接/目录联接路径作为" + role + ": " + "; ".join(links),
                           issues=[core.issue(raw, role + " 路径包含符号链接或目录联接")])


def _reject_hardlinked(path, role):
    try:
        nlink = os.stat(path).st_nlink
    except OSError:
        nlink = 1
    if nlink > 1:
        raise core.Failure(role + "存在多个硬链接(nlink>1); 请复制为独立文件后再使用。",
                           issues=[core.issue(path, role + "是硬链接")])


def _validate_out(raw):
    if not isinstance(raw, str) or not raw.strip():
        raise core.Failure("缺少 --out DIR(父目录已存在、自身尚不存在的全新输出目录)。", code=2,
                           issues=[core.issue("--out", "缺少输出目录路径")])
    p = Path(os.path.abspath(raw))
    _check_links(p, "输出目录")
    if _has_backup_part(p):
        raise core.Failure("拒绝对备份目录创建输出: " + str(p), code=2,
                           issues=[core.issue(p, "输出目录位于备份路径内")])
    parent = p.parent
    try:
        pinfo = os.stat(parent)
    except OSError as exc:
        raise core.Failure("输出目录的父目录不存在或不可访问: " + str(parent) + " (" + str(exc) + ")", code=2,
                           issues=[core.issue(parent, "父目录不存在或不可访问: " + str(exc))])
    if not stat.S_ISDIR(pinfo.st_mode):
        raise core.Failure("输出目录的父目录不是目录: " + str(parent), code=2,
                           issues=[core.issue(parent, "父目录不是目录")])
    if os.path.lexists(str(p)):
        raise core.Failure("输出目录已存在，拒绝覆盖: " + str(p), code=1,
                           issues=[core.issue(p, "输出目录已存在")])
    try:
        out = p.resolve(strict=False)
    except OSError as exc:
        raise core.Failure("无法解析输出目录路径: " + str(exc), issues=[core.issue(p, str(exc))])
    if os.path.lexists(str(out)):
        raise core.Failure("输出目录已存在，拒绝覆盖: " + str(out), code=1,
                           issues=[core.issue(out, "输出目录已存在")])
    return out, parent


def _check_out_free(out):
    links = core.link_components(str(out))
    if links:
        raise core.Failure("输出目录路径包含符号链接或目录联接: " + "; ".join(links),
                           issues=[core.issue(out, "输出路径包含链接")])
    parent = out.parent
    try:
        pinfo = os.stat(parent)
    except OSError as exc:
        raise core.Failure("输出目录的父目录不存在或不可访问: " + str(parent) + " (" + str(exc) + ")",
                           issues=[core.issue(parent, "父目录不存在或不可访问: " + str(exc))])
    if not stat.S_ISDIR(pinfo.st_mode):
        raise core.Failure("输出目录的父目录不是目录: " + str(parent),
                           issues=[core.issue(parent, "父目录不是目录")])
    if os.path.lexists(str(out)):
        raise core.Failure("输出目录已存在，拒绝覆盖: " + str(out),
                           issues=[core.issue(out, "输出目录已存在")])


def _reject_draft_binding(draft):
    logical = core.names_for(draft.name)["subgraphs"]
    try:
        with os.scandir(draft.parent) as it:
            matches = [entry.name for entry in it if entry.name.lower() == logical.lower()]
    except OSError as exc:
        raise core.Failure("无法检查草稿目录以排除绑定索引: " + str(exc),
                           issues=[core.issue(draft.parent, "无法检查草稿旁绑定索引: " + str(exc))])
    if matches:
        found = draft.parent / sorted(matches)[0]
        raise core.Failure("草稿旁存在子图绑定索引 " + sorted(matches)[0] + ": 拒绝直接使用带绑定的草稿; "
                           "请另存无绑定的独立草稿，禁止绕过已有绑定索引。",
                           issues=[core.issue(found, "草稿存在子图绑定索引，离线新建拒绝")])


def _load_sidecar_candidate(raw, role):
    if not isinstance(raw, str) or not raw.strip():
        raise core.Failure("--" + role + " 需要独立的 JSON 候选文件路径。", code=2,
                           issues=[core.issue("--" + role, "缺少候选路径")])
    p = Path(os.path.abspath(raw))
    _check_links(p, "--" + role + " 候选")
    if _has_backup_part(p):
        raise core.Failure("拒绝从备份目录取 --" + role + " 候选: " + str(p), code=2,
                           issues=[core.issue(p, "候选位于备份路径内")])
    try:
        st = os.lstat(p)
    except OSError as exc:
        raise core.Failure("--" + role + " 候选文件不存在或不可访问: " + str(p) + " (" + str(exc) + ")", code=2,
                           issues=[core.issue(p, "--" + role + " 候选不存在或不可访问: " + str(exc))])
    if core.is_link(p) or stat.S_ISLNK(st.st_mode):
        raise core.Failure("拒绝链接/目录联接作为 --" + role + " 候选: " + str(p), code=2,
                           issues=[core.issue(p, "--" + role + " 候选是符号链接或目录联接")])
    if not stat.S_ISREG(st.st_mode):
        raise core.Failure("--" + role + " 候选不是常规文件: " + str(p), code=2,
                           issues=[core.issue(p, "--" + role + " 候选不是常规文件")])
    if st.st_nlink > 1:
        raise core.Failure("--" + role + " 候选存在多个硬链接(nlink>1); 请复制为独立文件后再使用。", code=2,
                           issues=[core.issue(p, "--" + role + " 候选是硬链接")])
    try:
        resolved = p.resolve(strict=True)
        data = resolved.read_bytes()
    except OSError as exc:
        raise core.Failure("无法读取 --" + role + " 候选: " + str(exc), issues=[core.issue(p, str(exc))])
    if _has_backup_part(resolved):
        raise core.Failure("拒绝从备份目录取 --" + role + " 候选: " + str(resolved), code=2,
                           issues=[core.issue(resolved, "候选位于备份路径内")])
    return {"path": resolved, "data": data, "sha256": core.sha_bytes(data)}


def _ensure_distinct(entries):
    seen = []
    for role, path in entries:
        if path is None:
            continue
        for other_role, other_path in seen:
            if core.same_file(path, other_path):
                raise core.Failure("同路径冲突: " + role + " 与 " + other_role +
                                   " 指向同一文件/同路径，拒绝; 草稿、伴随候选、--from 与 checker 必须是彼此独立的文件。",
                                   code=2, issues=[core.issue(path, "与 " + other_role + " 同路径")])
        seen.append((role, path))


def _parse_ops_candidate(data, label):
    where = str(label)
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise core.Failure("算子候选不是有效 UTF-8: " + str(exc),
                           issues=[core.issue(where, "UTF-8 解码失败: " + str(exc))])
    try:
        obj = core.strict_load(text, where)
    except core.Failure as exc:
        raise core.Failure("算子候选 JSON 无效: " + str(exc), issues=exc.issues)
    if not isinstance(obj, dict):
        raise core.Failure("算子定义顶层必须是 JSON 对象。",
                           issues=[core.issue(where, "算子定义顶层不是对象")])
    unknown = sorted(key for key in obj if key not in OPS_FIELDS)
    if unknown:
        raise core.Failure("算子定义包含未知字段: " + ", ".join(unknown),
                           issues=[core.issue(where, "算子定义未知字段: " + ", ".join(unknown))])
    version = obj.get("version")
    if type(version) is not int or version != OPS_VERSION:
        raise core.Failure("仅支持 ops version 1 的完整算子定义，实际 version=" + repr(version) + "。",
                           issues=[core.issue(where, "ops version 必须为整数 1")])
    entries = obj.get("ops")
    if not isinstance(entries, list):
        raise core.Failure("算子定义缺少完整的 ops 数组。",
                           issues=[core.issue(where, "ops 必须是数组")])
    seen = set()
    for index, item in enumerate(entries):
        if not isinstance(item, dict):
            raise core.Failure("算子定义 ops[" + str(index) + "] 必须是对象。",
                               issues=[core.issue(where, "ops 条目不是对象")])
        extra = sorted(key for key in item if key not in OPS_ENTRY_FIELDS)
        if extra:
            raise core.Failure("算子定义 ops[" + str(index) + "] 包含未知字段: " + ", ".join(extra),
                               issues=[core.issue(where, "ops 条目未知字段: " + ", ".join(extra))])
        name = item.get("name")
        source = item.get("source")
        if not isinstance(name, str) or not name:
            raise core.Failure("算子定义 ops[" + str(index) + "].name 必须是非空字符串。",
                               issues=[core.issue(where, "ops 名称缺失或无效")])
        if not isinstance(source, str):
            raise core.Failure("算子定义 ops[" + str(index) + "].source 必须是字符串。",
                               issues=[core.issue(where, "ops 源码字段类型无效")])
        if "description" in item:
            try:
                vp.validate_description(item["description"])
            except ValueError as exc:
                raise core.Failure("算子定义 ops[" + str(index) + "].description 无效: " + str(exc),
                                   issues=[core.issue(where, "ops 说明字段无效: " + str(exc))])
        if "paramDefs" in item:
            if item["paramDefs"] is None:
                raise core.Failure("算子定义 ops[" + str(index) + "].paramDefs 无效: paramDefs 必须是对象，不能为 null（无定义请省略该字段）。",
                                   issues=[core.issue(where, "ops 参数定义不能为 null")])
            try:
                vp.validate_defs(item["paramDefs"])
            except ValueError as exc:
                raise core.Failure("算子定义 ops[" + str(index) + "].paramDefs 无效: " + str(exc),
                                   issues=[core.issue(where, "ops 参数定义无效: " + str(exc))])
        if "ports" in item:
            if item["ports"] is None:
                raise core.Failure("算子定义 ops[" + str(index) + "].ports 无效: ports 必须是对象，不能为 null（旧模式请省略该字段）。",
                                   issues=[core.issue(where, "ops 端口定义不能为 null")])
            try:
                vport.normalize_ports(item["ports"],
                                      param_defs=item.get("paramDefs") if isinstance(item.get("paramDefs"), dict) else None)
            except ValueError as exc:
                raise core.Failure("算子定义 ops[" + str(index) + "].ports 无效: " + str(exc),
                                   issues=[core.issue(where, "ops 端口定义无效: " + str(exc))])
        if name in seen:
            raise core.Failure("算子定义重名: " + name[:80],
                               issues=[core.issue(where, "ops 名称重复")])
        seen.add(name)


def _layout_bytes(doc, raw, label, *, allow_stale_model=False):
    try:
        import variai_layout
    except Exception as exc:
        message = "无法导入布局校验模块 variai_layout: " + type(exc).__name__ + ": " + str(exc)
        raise core.Failure(message, issues=[core.issue(label, "布局校验模块不可用")])
    try:
        if allow_stale_model:
            result = variai_layout.layout_bytes(doc, raw, allow_stale_model=True)
        else:
            result = variai_layout.layout_bytes(doc, raw)
    except ValueError as exc:
        message = "布局无效: " + str(exc)
        raise LayoutInvalid(message, issues=[core.issue(label, message)])
    except Exception as exc:
        message = "布局校验失败(" + type(exc).__name__ + "): " + str(exc)
        raise core.Failure(message, issues=[core.issue(label, message)])
    if not isinstance(result, (bytes, bytearray)):
        raise core.Failure("布局校验模块未返回字节。",
                           issues=[core.issue(label, "layout_bytes 返回值无效")])
    return bytes(result)


def _make_diff(old_bytes, new_bytes, old_name, new_name):
    old = old_bytes.decode("utf-8-sig")
    new = new_bytes.decode("utf-8-sig")
    text = "\n".join(difflib.unified_diff(old.splitlines(), new.splitlines(), fromfile=old_name,
                                           tofile=new_name, n=3, lineterm=""))
    if not text.strip() and old_bytes != new_bytes:
        return "(字节不同，但行级文本相同: 可能仅换行/BOM 不同。)"
    return text


def _prepare(args, command):
    out, parent = _validate_out(args.out)
    checker = core.require_checker(args.checker)
    try:
        checker_bytes = Path(checker).read_bytes()
    except OSError as exc:
        raise core.Failure("无法读取校验程序以绑定 TOKEN: " + str(exc),
                           issues=[core.issue(checker, str(exc))])
    checker_sha = core.sha_bytes(checker_bytes)

    draft = core.locate_model(args.draft)
    _reject_hardlinked(draft, "草稿文件")
    try:
        draft_bytes = draft.read_bytes()
    except OSError as exc:
        raise core.Failure("无法读取草稿文件: " + str(exc), issues=[core.issue(draft, str(exc))])
    draft_doc = core.parse_model(draft_bytes, str(draft))
    draft_sha = core.sha_bytes(draft_bytes)

    from_model = None
    base = None
    source_files = None
    source_doc = None
    if args.from_path is not None:
        if args.base is None:
            raise core.Failure("使用 --from MODEL 时必须同时给出 --base BASE(旧模型 inspect 返回的 b1-... 基线)。",
                               code=2, issues=[core.issue("--base", "缺少与 --from 配对的 --base")])
        from_model = core.locate_model(args.from_path)
        if core.same_file(draft, from_model):
            raise core.Failure("草稿不能就是 --from 原件(含同一硬链接); 请另存为独立的新草稿文件后再构建。",
                               code=2, issues=[core.issue(draft, "草稿与 --from 原件是同一文件")])
        source_files, _source_names = core.snapshot(from_model)
        core.refuse_links(source_files)
        core.block_subgraphs(source_files, command)
        source_doc = core.parse_model(source_files["main"]["data"], str(from_model))
        digest = core.base_digest(from_model, source_files)
        core.require_base(args.base, digest, from_model)
        base = digest
    else:
        if args.base is not None:
            raise core.Failure("新建模式(未给出 --from)不能使用 --base; 只有以旧模型为基础复用伴随件时才需同时给出 --from MODEL --base BASE。",
                               code=2, issues=[core.issue("--base", "未指定 --from 时不应给出 --base")])
    _reject_draft_binding(draft)

    ops_in = _load_sidecar_candidate(args.ops, "ops") if args.ops is not None else None
    layout_in = _load_sidecar_candidate(args.layout, "layout") if args.layout is not None else None
    _ensure_distinct([
        ("DRAFT", draft),
        ("--from", from_model),
        ("--ops", ops_in["path"] if ops_in is not None else None),
        ("--layout", layout_in["path"] if layout_in is not None else None),
        ("--checker", Path(checker)),
    ])

    names = core.names_for(draft.name)
    warnings = []

    ops_bytes = None
    ops_sha = None
    ops_source = "none"
    ops_input = None
    ops_input_path = None
    ops_input_sha = None
    if ops_in is not None:
        _parse_ops_candidate(ops_in["data"], ops_in["path"])
        ops_bytes = ops_in["data"]
        ops_sha = ops_in["sha256"]
        ops_source = "given"
        ops_input = ops_in
        ops_input_path = ops_in["path"]
        ops_input_sha = ops_in["sha256"]
    elif source_files is not None and source_files["ops"]["exists"]:
        rec = source_files["ops"]
        if rec["link"] or rec["data"] is None:
            raise core.Failure("原模型算子伴随文件不可安全继承(链接或未读取)。",
                               issues=[core.issue(rec["path"], "ops 侧车不是可读常规文件")])
        _parse_ops_candidate(rec["data"], rec["path"])
        ops_bytes = rec["data"]
        ops_sha = rec["sha256"]
        ops_source = "inherited"
        ops_input_path = rec["path"]
        ops_input_sha = rec["sha256"]

    layout_bytes = None
    layout_sha = None
    layout_source = "none"
    layout_input = None
    layout_input_path = None
    layout_input_sha = None
    layout_input_bytes = None
    layout_reason = None
    if layout_in is not None:
        layout_bytes = _layout_bytes(draft_doc, layout_in["data"], layout_in["path"])
        layout_sha = core.sha_bytes(layout_bytes)
        layout_source = "given"
        layout_input = layout_in
        layout_input_path = layout_in["path"]
        layout_input_sha = layout_in["sha256"]
        layout_input_bytes = len(layout_in["data"])
    elif source_files is not None and source_files["layout"]["exists"]:
        rec = source_files["layout"]
        if rec["link"] or rec["data"] is None:
            raise core.Failure("原模型布局伴随文件不可安全继承(链接或未读取)。",
                               issues=[core.issue(rec["path"], "layout 侧车不是可读常规文件")])
        layout_input_path = rec["path"]
        layout_input_sha = rec["sha256"]
        layout_input_bytes = len(rec["data"])
        try:
            _layout_bytes(source_doc, rec["data"], rec["path"])
            inherited = _layout_bytes(draft_doc, rec["data"], rec["path"], allow_stale_model=True)
        except LayoutInvalid as exc:
            layout_source = "omitted"
            layout_reason = "原模型布局与新模型结构不兼容，已省略布局副本: " + str(exc)
            warnings.append(layout_reason)
        else:
            layout_bytes = inherited
            layout_sha = core.sha_bytes(inherited)
            layout_source = "inherited"

    outputs = [{
        "role": "main", "name": draft.name, "path": str(out / draft.name),
        "bytes": len(draft_bytes), "sha256": draft_sha, "data": draft_bytes,
    }]
    if ops_bytes is not None:
        outputs.append({
            "role": "ops", "name": names["ops"], "path": str(out / names["ops"]),
            "bytes": len(ops_bytes), "sha256": ops_sha, "data": ops_bytes,
        })
    if layout_bytes is not None:
        outputs.append({
            "role": "layout", "name": names["layout"], "path": str(out / names["layout"]),
            "bytes": len(layout_bytes), "sha256": layout_sha, "data": layout_bytes,
        })

    old_has = {}
    old_sha = {}
    for role in ("ops", "layout"):
        present = bool(source_files is not None and source_files[role]["exists"])
        old_has[role] = present
        old_sha[role] = source_files[role]["sha256"] if present else None

    def status_for(role, new_sha, source):
        if new_sha is None:
            return "omitted" if source == "omitted" else "absent"
        if old_has[role] and old_sha[role] == new_sha:
            return "unchanged"
        if old_has[role]:
            return "updated"
        return "added"

    ops_status = status_for("ops", ops_sha, ops_source)
    layout_status = status_for("layout", layout_sha, layout_source)

    def sidecar_entry(role, status, source, new_sha, new_size, input_path, input_sha, input_size, reason):
        return {
            "status": status,
            "source": source,
            "present": new_sha is not None,
            "name": names[role],
            "path": str(out / names[role]),
            "bytes": new_size if new_sha is not None else None,
            "sha256": new_sha,
            "input_path": str(input_path) if input_path is not None else None,
            "input_sha256": input_sha,
            "input_bytes": input_size,
            "old_present": old_has[role],
            "old_sha256": old_sha[role],
            "reason": reason,
        }

    sidecars = {
        "ops": sidecar_entry("ops", ops_status, ops_source, ops_sha,
                             len(ops_bytes) if ops_bytes is not None else None,
                             ops_input_path, ops_input_sha,
                             len(ops_bytes) if ops_bytes is not None else None, None),
        "layout": sidecar_entry("layout", layout_status, layout_source, layout_sha,
                                len(layout_bytes) if layout_bytes is not None else None,
                                layout_input_path, layout_input_sha, layout_input_bytes, layout_reason),
    }
    changed_sidecars = [role for role in ("ops", "layout")
                        if sidecars[role]["status"] in ("added", "updated", "omitted")]
    reused_sidecars = [role for role in ("ops", "layout")
                       if sidecars[role]["status"] == "unchanged"]
    omitted_sidecars = [role for role in ("ops", "layout")
                        if sidecars[role]["status"] == "omitted"]

    if from_model is not None:
        diff = _make_diff(source_files["main"]["data"], draft_bytes, from_model.name, draft.name + " (draft)")
    else:
        diff = _make_diff(b"", draft_bytes, draft.name + " (new)", draft.name + " (draft)")

    token_payload = {
        "schema": BUILD_SCHEMA,
        "target": {"out": _norm_key(out), "model_name": draft.name},
        "draft": {"path": _norm_key(draft), "sha256": draft_sha, "bytes": len(draft_bytes)},
        "ops": ({"path": _norm_key(ops_input_path), "sha256": ops_sha, "bytes": len(ops_bytes)}
                if ops_bytes is not None else None),
        "layout": ({"path": _norm_key(layout_input_path), "sha256": layout_input_sha,
                    "bytes": layout_input_bytes} if layout_input_sha is not None else None),
        "layout_output_sha256": layout_sha,
        "from": ({"path": _norm_key(from_model), "base": base,
                  "main_sha256": source_files["main"]["sha256"],
                  "ops_sha256": old_sha["ops"], "layout_sha256": old_sha["layout"]}
                 if from_model is not None else None),
        "checker": {"path": _norm_key(checker), "sha256": checker_sha, "bytes": len(checker_bytes)},
    }
    token_blob = json.dumps(token_payload, sort_keys=True, separators=(",", ":"),
                           ensure_ascii=True).encode("ascii")
    token = TOKEN_PREFIX + hashlib.sha256(token_blob).hexdigest()

    return {
        "command": command,
        "mode": "from" if from_model is not None else "new",
        "out": out, "parent": parent,
        "draft": draft, "draft_name": draft.name, "draft_bytes": draft_bytes,
        "draft_sha": draft_sha, "draft_doc": draft_doc,
        "checker": checker, "checker_bytes": checker_bytes, "checker_sha": checker_sha,
        "from_model": from_model, "base": base,
        "source_files": source_files, "source_doc": source_doc,
        "ops_bytes": ops_bytes, "ops_sha": ops_sha, "ops_source": ops_source,
        "ops_input": ops_in, "ops_input_path": ops_input_path, "ops_input_sha": ops_input_sha,
        "layout_bytes": layout_bytes, "layout_sha": layout_sha, "layout_source": layout_source,
        "layout_input": layout_in, "layout_input_path": layout_input_path,
        "layout_input_sha": layout_input_sha, "layout_input_bytes": layout_input_bytes,
        "layout_reason": layout_reason, "names": names, "outputs": outputs,
        "sidecars": sidecars, "changed_sidecars": changed_sidecars,
        "reused_sidecars": reused_sidecars, "omitted_sidecars": omitted_sidecars,
        "warnings": warnings, "diff": diff, "token": token,
    }


def _verify_candidate_unchanged(role, path, expected_sha):
    label = ROLE_LABELS.get(role, role)
    try:
        links = core.link_components(str(path))
        if links:
            raise core.Failure("--" + role + " " + label + "候选路径在校验期间出现链接: " + "; ".join(links),
                               issues=[core.issue(path, "候选路径包含链接")])
        st = os.lstat(path)
        if core.is_link(path) or not stat.S_ISREG(st.st_mode) or st.st_nlink > 1:
            raise core.Failure("--" + role + " " + label + "候选在校验期间不再是独立常规文件。",
                               issues=[core.issue(path, label + "候选不是独立常规文件")])
        data = path.read_bytes()
    except OSError as exc:
        raise core.Failure("无法重新读取 --" + role + " " + label + "候选: " + str(exc),
                           issues=[core.issue(path, str(exc))])
    if core.sha_bytes(data) != expected_sha:
        raise core.Failure("--" + role + " " + label + "候选在校验期间发生变化; 请重新 preview 获取新 TOKEN。",
                           issues=[core.issue(path, label + "候选字节已变化")])


def _verify_after_check(state):
    draft = state["draft"]
    try:
        links = core.link_components(str(draft))
        if links:
            raise core.Failure("草稿路径在校验期间出现链接: " + "; ".join(links),
                               issues=[core.issue(draft, "草稿路径包含符号链接或目录联接")])
        st = os.lstat(draft)
        if core.is_link(draft) or not stat.S_ISREG(st.st_mode) or st.st_nlink > 1:
            raise core.Failure("草稿路径在校验期间不再是独立常规文件: " + str(draft),
                               issues=[core.issue(draft, "草稿不是独立常规文件")])
        data = draft.read_bytes()
    except OSError as exc:
        raise core.Failure("无法重新读取草稿文件: " + str(exc),
                           issues=[core.issue(draft, "草稿读取失败: " + str(exc))])
    if core.sha_bytes(data) != state["draft_sha"]:
        raise core.Failure("草稿文件在校验期间发生变化; 请重新 preview 获取新 TOKEN。",
                           issues=[core.issue(draft, "草稿字节已变化")])
    for role in ("ops", "layout"):
        inp = state.get(role + "_input")
        if inp is not None:
            _verify_candidate_unchanged(role, inp["path"], inp["sha256"])
    try:
        current = Path(state["checker"]).read_bytes()
    except OSError as exc:
        raise core.Failure("无法重新读取校验程序(checker): " + str(exc),
                           issues=[core.issue(state["checker"], "checker 读取失败: " + str(exc))])
    if len(current) != len(state["checker_bytes"]) or core.sha_bytes(current) != state["checker_sha"]:
        raise core.Failure("校验程序(checker)在校验期间发生变化; 请重新 preview 获取新 TOKEN。",
                           issues=[core.issue(state["checker"], "checker 字节已变化")])
    if state["from_model"] is not None:
        core.check_baseline(state["from_model"], state["base"])
    _reject_draft_binding(draft)
    _check_out_free(state["out"])


def _run_check(state):
    files = {"ops": {"exists": False}}
    if state["ops_bytes"] is not None:
        files["ops"] = {
            "exists": True, "link": False, "data": state["ops_bytes"],
            "sha256": state["ops_sha"], "path": state["ops_input_path"],
            "name": state["names"]["ops"], "actual": state["names"]["ops"],
        }
    shapes, checker_warnings = core.run_check(state["checker"], state["draft"],
                                               state["draft_bytes"], files)
    _verify_after_check(state)
    return shapes, checker_warnings


def _write_new_file(path, data, created):
    p = str(path)
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)
    try:
        fd = os.open(p, flags, 0o666)
    except FileExistsError:
        raise core.Failure("目标文件已存在，拒绝覆盖: " + p,
                           issues=[core.issue(path, "目标文件已存在")])
    except OSError as exc:
        raise core.Failure("无法独占创建输出文件: " + p + ": " + str(exc),
                           issues=[core.issue(path, "创建输出文件失败: " + str(exc))])
    try:
        initial = os.fstat(fd)
    except OSError:
        initial = None
    rec = {
        "path": p,
        "dev": initial.st_dev if initial is not None else None,
        "ino": initial.st_ino if initial is not None else None,
        "sha256": core.sha_bytes(data),
        "verify_sha": None,
        "partial_mark": None,
    }
    created.append(rec)
    try:
        fh = os.fdopen(fd, "wb")
        fd = None
        with fh:
            fh.write(data)
            fh.flush()
            try:
                os.fsync(fh.fileno())
            except OSError:
                pass
        try:
            closed = os.lstat(p)
            if stat.S_ISREG(closed.st_mode) and not core.is_link(p):
                rec["dev"] = closed.st_dev
                rec["ino"] = closed.st_ino
        except OSError:
            pass
        rec["verify_sha"] = rec["sha256"]
    except BaseException as exc:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass
        try:
            now = os.lstat(p)
            if stat.S_ISREG(now.st_mode) and not core.is_link(p):
                rec["dev"] = now.st_dev
                rec["ino"] = now.st_ino
                rec["partial_mark"] = (now.st_size, now.st_mtime_ns)
        except OSError:
            pass
        if isinstance(exc, core.Failure):
            raise
        if isinstance(exc, OSError):
            raise core.Failure("写入新文件失败: " + p + ": " + str(exc),
                               issues=[core.issue(path, "写入失败: " + str(exc))])
        raise


def _cleanup_created(out, created, dir_created, dir_id):
    if not dir_created:
        return
    for rec in reversed(created):
        path = Path(rec["path"])
        try:
            st = os.lstat(path)
        except OSError:
            continue
        if core.is_link(path) or not stat.S_ISREG(st.st_mode):
            continue
        if (rec.get("dev") is not None and rec.get("ino") is not None
                and (st.st_dev, st.st_ino) != (rec["dev"], rec["ino"])):
            continue
        try:
            if rec.get("verify_sha") is not None:
                if core.sha_file(path) != rec["verify_sha"]:
                    continue
            else:
                mark = rec.get("partial_mark")
                if mark is None or (st.st_size, st.st_mtime_ns) != mark:
                    continue
            path.unlink()
        except OSError:
            continue
    try:
        st = os.lstat(out)
        if (dir_id is not None and (st.st_dev, st.st_ino) == dir_id
                and stat.S_ISDIR(st.st_mode) and not core.is_link(out)):
            os.rmdir(out)
    except OSError:
        pass


def _fsync_dir(path):
    if os.name == "nt":
        return
    try:
        fd = os.open(str(path), os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        try:
            os.close(fd)
        except OSError:
            pass


def _publish(state):
    out = state["out"]
    created = []
    dir_created = False
    dir_id = None
    try:
        _verify_after_check(state)
        try:
            os.mkdir(str(out))
        except FileExistsError:
            raise core.Failure("输出目录已存在，拒绝覆盖: " + str(out),
                               issues=[core.issue(out, "输出目录已存在")])
        except OSError as exc:
            raise core.Failure("无法独占创建输出目录: " + str(out) + ": " + str(exc),
                               issues=[core.issue(out, "创建输出目录失败: " + str(exc))])
        dir_created = True
        try:
            dst = os.lstat(out)
            if stat.S_ISDIR(dst.st_mode) and not core.is_link(out):
                dir_id = (dst.st_dev, dst.st_ino)
        except OSError:
            dir_id = None
        for item in state["outputs"]:
            _write_new_file(item["path"], item["data"], created)
        for rec in created:
            path = Path(rec["path"])
            try:
                st = os.lstat(path)
            except OSError as exc:
                raise core.Failure("写入后无法复核新文件: " + str(path) + ": " + str(exc),
                                   issues=[core.issue(path, str(exc))])
            if (core.is_link(path) or not stat.S_ISREG(st.st_mode)
                    or (st.st_dev, st.st_ino) != (rec["dev"], rec["ino"])):
                raise core.Failure("写入后新文件被替换或改动: " + str(path),
                                   issues=[core.issue(path, "新文件写入后发生变化")])
            if core.sha_file(path) != rec["sha256"]:
                raise core.Failure("写入后新文件哈希不一致: " + str(path),
                                   issues=[core.issue(path, "新文件哈希不一致")])
        _fsync_dir(out)
    except BaseException:
        _cleanup_created(out, created, dir_created, dir_id)
        raise


def _result(state, command, shapes, warnings):
    files = [{key: item[key] for key in ("role", "name", "path", "bytes", "sha256")}
             for item in state["outputs"]]
    return {
        "ok": True,
        "command": command,
        "mode": state["mode"],
        "draft": str(state["draft"]),
        "out": str(state["out"]),
        "dir": str(state["out"]),
        "model": str(state["out"] / state["draft_name"]),
        "files": files,
        "file_names": [item["name"] for item in files],
        "token": state["token"],
        "shapes": shapes,
        "warnings": warnings,
        "issues": [],
        "diff": state["diff"],
        "sidecars": state["sidecars"],
        "changed_sidecars": state["changed_sidecars"],
        "reused_sidecars": state["reused_sidecars"],
        "omitted_sidecars": state["omitted_sidecars"],
        "from": str(state["from_model"]) if state["from_model"] is not None else None,
        "base": state["base"],
        "checker": state["checker"],
        "draft_sha256": state["draft_sha"],
        "main_sha256": state["draft_sha"],
        "published": False,
    }


def cmd_preview(args):
    state = _prepare(args, "preview")
    shapes, checker_warnings = _run_check(state)
    warnings = list(state["warnings"]) + list(checker_warnings)
    return core.emit(_result(state, "preview", shapes, warnings), 0)


def cmd_apply(args):
    state = _prepare(args, "apply")
    given = args.expect.strip() if isinstance(args.expect, str) else ""
    if not given or given != state["token"]:
        raise core.Failure("预览 TOKEN 不匹配: 输入文件/字节、--from/BASE、checker、目标路径或布局/算子与 preview 时不一致(或 --expect 缺失)。请重新 preview。",
                           code=1, issues=[core.issue("--expect", "TOKEN 不匹配或缺失")])
    shapes, checker_warnings = _run_check(state)
    _publish(state)
    warnings = list(state["warnings"]) + list(checker_warnings)
    result = _result(state, "apply", shapes, warnings)
    result["published"] = True
    result["created_dir"] = str(state["out"])
    result["written"] = [item["path"] for item in result["files"]]
    return core.emit(result, 0)


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise core.Failure("参数错误: " + message, code=2,
                           issues=[core.issue("arguments", message)])


def build_parser():
    parser = Parser(
        prog="variai_build.py", allow_abbrev=False,
        description=("受控离线新建/导出 VariAI v2 模型目录: preview / apply。DRAFT 是独立的完整 v2 主文件，"
                     "文件名成为成品主件名；只新建父目录已存在的全新目录、永不覆盖，无需 --stopped。"),
    )
    sub = parser.add_subparsers(dest="command", metavar="{preview,apply}")
    for name in ("preview", "apply"):
        if name == "preview":
            action = "预览：隔离校验并返回 TOKEN、diff、shapes 与将写入的文件清单；不创建输出目录。"
        else:
            action = "应用：用 --expect TOKEN 核对全部输入与目标路径后重新校验，安全独占发布到全新目录。"
        p = sub.add_parser(name, allow_abbrev=False, help=action, description=action)
        p.add_argument("draft", metavar="DRAFT", help="独立的完整 v2 主模型文件；只读，文件名成为成品主件名")
        p.add_argument("--out", required=True, metavar="DIR",
                       help="输出目录：父目录必须已存在，DIR 自身必须尚不存在；只新建、永不覆盖")
        p.add_argument("--checker", required=True, metavar="EXE",
                       help="受信任 VariAI 校验程序的绝对路径；不经 shell 调用 check")
        p.add_argument("--ops", metavar="OPS", default=None,
                       help='独立新文件中的完整 ops 候选 JSON: {"version":1,"ops":[{"name":"...","source":"def ...","description":"...","paramDefs":{...},"ports":{...}}]}（ports/description/paramDefs 可选；新端口模式带 ports）')
        p.add_argument("--layout", metavar="LAYOUT", default=None,
                       help="完整布局候选 JSON（version:1、positions、edgeStyles，可省略 model）；严格校验后写入副本")
        p.add_argument("--from", dest="from_path", metavar="MODEL", default=None,
                       help="旧模型原件：只读；必须与 --base 同用，用于复用旧 ops/兼容旧 layout")
        p.add_argument("--base", metavar="BASE", default=None,
                       help="旧模型 inspect 返回的 b1-... 源基线；必须与 --from 同时给出")
        if name == "apply":
            p.add_argument("--expect", required=True, metavar="TOKEN",
                           help="preview 返回的 vb1-... TOKEN；输入、checker 或目标路径变化即拒绝")
    return parser


def main(argv=None):
    raw_args = sys.argv[1:] if argv is None else list(argv)
    args_list = [core.coerce_arg(value) for value in raw_args]
    command = args_list[0] if args_list and args_list[0] in ("preview", "apply") else None
    try:
        args = build_parser().parse_args(args_list)
        command = getattr(args, "command", None) or command
        if command == "preview":
            return cmd_preview(args)
        if command == "apply":
            return cmd_apply(args)
        return core.emit({"ok": False, "command": None,
                          "error": "用法: variai_build.py {preview|apply} ...; 无参数不执行任何写入。", "issues": []}, 2)
    except core.Failure as exc:
        result = {"ok": False, "command": command, "error": str(exc), "issues": exc.issues}
        result.update(exc.extra)
        return core.emit(result, exc.code if isinstance(exc.code, int) else 1)
    except SystemExit as exc:
        code = exc.code
        return code if isinstance(code, int) else (0 if code is None else 2)
    except Exception as exc:
        try:
            sys.stderr.write(type(exc).__name__ + ": " + str(exc) + "\n")
            sys.stderr.flush()
        except Exception:
            pass
        return core.emit({"ok": False, "command": command,
                          "error": type(exc).__name__ + ": " + str(exc), "issues": []}, 1)


if __name__ == "__main__":
    raise SystemExit(main())
