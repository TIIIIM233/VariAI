"""Service-free native channel for the versioned subgraph library.

"VariAI.exe library ..." (or "python desktop/launcher.py library ...") reuses
AppState and subgraph_service without starting a loopback server or a browser.
It only reads and writes the model file, its companion index and the library
directory that the caller names explicitly on the command line: no user path,
environment default or directory scan is guessed.

Workflow (preview never writes; apply needs the preview token and explicit
--stopped authorization):

  library list    --library DIR
  library show    --library DIR --module-id ID [--version N]
  library inspect --model MODEL --library DIR
  library publish preview|apply --model MODEL --library DIR --path A.B --name N \
          --module-name NAME [--category C] [--module-id ID] \
          [--embedded-inputs W,b] [--ports JSON] [--port-map JSON]
  library insert preview|apply --model MODEL --library DIR --path A.B --name N \
          --module-id ID [--version N] [--bindings JSON] [--params JSON] \
          [--description TEXT] [--embedded-values JSON]
  library embedded preview|apply --model MODEL --library DIR --path A.B --name N \
          --instance-id ID [--embedded-values JSON]
  library upgrade preview|apply --model MODEL --library DIR --path A.B --name N \
          [--version N] [--bindings JSON]

Structured options accept inline JSON or @FILE.  --path is a dotted parent-scope
path (empty or omitted means the root); --embedded-inputs is a comma list or a
JSON array; --values is accepted as an alias of --embedded-values.  Every preview prints one JSON object on stdout; pipe it to a file
and pass that file to --token-file when applying in another process.  A token is
ordinary JSON bound to the request, model and binding digests, so it stays valid
across processes until one of them changes.  --stopped is the user authorization:
the CLI never detects or stops a process itself.  Model writes then take the same
native per-model mutex as the desktop GUI (desktop.gui.acquire_path_lock),
re-read the model from disk under that lock, apply and save model then index.  A
model whose companion index reports a warning is refused for every mutating
command so a degraded index is never silently cleared or overwritten.

Exit codes: 0 success (preview canApply true); 1 operation rejected, preview
canApply false, index warning or IO failure; 2 usage, file, JSON or missing
--stopped/token problem; 3 stale preview or other concurrency conflict.
"""

from __future__ import annotations

import argparse
import contextlib
import copy
import json
import os
import sys
from pathlib import Path
from typing import Any, Iterator

from vari_ai import subgraph_ports as sp
from vari_ai.app import subgraph_service as service
from vari_ai.app.server import AppState
from vari_ai.errors import DocumentError

EXIT_OK = 0
EXIT_REJECTED = 1
EXIT_USAGE = 2
EXIT_CONFLICT = 3

#: Error codes that mean "the world moved; preview again" rather than "the
#: request itself is invalid".  They map to exit code 3 so a caller can tell a
#: conflict from an ordinary validation rejection.
_CONFLICT_CODES = frozenset({
    "stale-preview", "stale-binding", "publish-conflict", "module-exists",
    "definition-mismatch", "source-missing", "upgrade-target", "locked-ancestor",
    "bound-instance", "binding-locked", "model-locked",
})

_EPILOG = """\
Exit codes:
  0  success (a preview with canApply true counts as success)
  1  rejected: preview canApply false, validation issue, index warning, IO error
  2  usage: bad arguments, missing or unreadable file, invalid JSON, missing
     --stopped or preview token
  3  conflict: stale preview/token or concurrent library/model change

Preview, then apply in another process:
  python desktop/launcher.py library insert preview --model M.json --library L \\
      --path "" --name block_1 --module-id mod_... --bindings @bindings.json \\
      --embedded-values @values.json > preview.json
  python desktop/launcher.py library insert apply --model M.json --library L \\
      --path "" --name block_1 --module-id mod_... --bindings @bindings.json \\
      --embedded-values @values.json --token-file preview.json --stopped
"""


class _UsageError(Exception):
    """An argument-shape problem reported as one JSON envelope, never a trace."""


class _Parser(argparse.ArgumentParser):
    def error(self, message: str):  # noqa: D401 - argparse contract
        raise _UsageError(message)


class _CliFailure(Exception):
    """A located, machine-readable failure with its own exit class."""

    def __init__(self, code: str, message: str, *, path: str = "",
                 exit_code: int = EXIT_REJECTED) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.path = path
        self.exit_code = exit_code


# --- command line -----------------------------------------------------------


def _add_model_options(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--model", required=True, metavar="FILE",
                        help="已有模型 JSON 文件（显式路径；不存在即拒绝，不新建、不猜测）")
    parser.add_argument("--library", required=True, metavar="DIR",
                        help="组合模块图库目录（显式路径；不回退到默认目录或环境变量）")


def _add_apply_options(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--token-file", metavar="FILE",
                        help="预览输出的 JSON 文件（整份 preview 或 token 对象）")
    parser.add_argument("--token", metavar="JSON",
                        help="内联预览 token JSON（与 --token-file 二选一）")
    parser.add_argument("--stopped", action="store_true",
                        help="人工确认已停止该模型的本地服务/管理窗口并授权写回")


def _add_publish_options(parser: argparse.ArgumentParser) -> None:
    _add_model_options(parser)
    parser.add_argument("--path", default=None, metavar="A.B",
                        help="父作用域点分路径；省略或空串表示根作用域")
    parser.add_argument("--name", required=True, metavar="NAME",
                        help="要发布的子图在父作用域中的节点名")
    parser.add_argument("--module-name", required=True, metavar="NAME",
                        help="图库中的模块显示名")
    parser.add_argument("--category", default=None, metavar="TEXT", help="模块分类")
    parser.add_argument("--module-id", default=None, metavar="mod_<12hex>",
                        help="已有模块 id（发布新版本）；省略则新建模块")
    parser.add_argument("--embedded-inputs", default=None, metavar="W,b|JSON",
                        help="要内嵌的输入端口稳定 key（逗号列表、JSON 数组或 @FILE）")
    parser.add_argument("--ports", default=None, metavar="JSON|@FILE",
                        help="端口显示名/顺序覆盖：{\"inputs\": [...], \"outputs\": [...]}")
    parser.add_argument("--port-map", default=None, metavar="JSON|@FILE",
                        help="端口 id 继承映射：{旧 key: 新 key}")


def _add_insert_options(parser: argparse.ArgumentParser) -> None:
    _add_model_options(parser)
    parser.add_argument("--path", default=None, metavar="A.B",
                        help="父作用域点分路径；省略或空串表示根作用域")
    parser.add_argument("--name", required=True, metavar="NAME",
                        help="新实例在当前作用域中的节点名")
    parser.add_argument("--module-id", required=True, metavar="mod_<12hex>",
                        help="要插入的图库模块 id")
    parser.add_argument("--version", type=int, default=None, metavar="N",
                        help="要插入的版本号；省略取最新版本")
    parser.add_argument("--bindings", default=None, metavar="JSON|@FILE",
                        help="端口绑定：{portId: {name, create?, declareShape?}}")
    parser.add_argument("--params", default=None, metavar="JSON|@FILE",
                        help="实例参数覆盖：{参数名: 值}")
    parser.add_argument("--description", default=None, metavar="TEXT",
                        help="实例说明覆盖（省略沿用版本默认）")
    parser.add_argument("--embedded-values", "--values", dest="embedded_values",
                        default=None, metavar="JSON|@FILE",
                        help="内嵌变量当前值：{稳定key: {dtype, shape?} | null}（--values 同义）")


def _add_embedded_options(parser: argparse.ArgumentParser) -> None:
    _add_model_options(parser)
    parser.add_argument("--path", default=None, metavar="A.B",
                        help="实例所在作用域的点分路径；省略或空串表示根作用域")
    parser.add_argument("--name", required=True, metavar="NAME", help="实例节点名")
    parser.add_argument("--instance-id", required=True, metavar="inst_<12hex>",
                        help="该实例在绑定索引中的 instanceId（防错绑）")
    parser.add_argument("--embedded-values", "--values", dest="embedded_values",
                        default=None, metavar="JSON|@FILE",
                        help="内嵌变量当前值：{稳定key: {dtype, shape?} | null}（--values 同义）")


def _add_upgrade_options(parser: argparse.ArgumentParser) -> None:
    _add_model_options(parser)
    parser.add_argument("--path", default=None, metavar="A.B",
                        help="实例所在作用域的点分路径；省略或空串表示根作用域")
    parser.add_argument("--name", required=True, metavar="NAME", help="实例节点名")
    parser.add_argument("--version", type=int, default=None, metavar="N",
                        help="目标版本号；省略取最新版本")
    parser.add_argument("--bindings", default=None, metavar="JSON|@FILE",
                        help="新增/改向端口的绑定：{portId: {name, create?, declareShape?}}")


def _add_action_pair(commands, command: str, help_text: str, add_options) -> None:
    parent = commands.add_parser(command, help=help_text)
    actions = parent.add_subparsers(dest="action", metavar="<preview|apply>", required=True)
    for action, action_help in (("preview", "只读预览，打印 token 与形状"),
                                 ("apply", "凭预览 token 与 --stopped 写回")):
        leaf = actions.add_parser(action, help=action_help)
        add_options(leaf)
        if action == "apply":
            _add_apply_options(leaf)


def build_parser() -> argparse.ArgumentParser:
    parser = _Parser(
        prog="VariAI library",
        description="无服务原生的组合模块图库操作（共享 AppState 与 subgraph_service）。",
        epilog=_EPILOG,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    commands = parser.add_subparsers(dest="command", metavar="<command>", required=True)

    listing = commands.add_parser("list", help="列出图库模块、版本、端口与内嵌变量（只读）")
    listing.add_argument("--library", required=True, metavar="DIR",
                         help="组合模块图库目录（显式路径）")

    showing = commands.add_parser("show", help="读取一个模块/版本的完整定义与可用 portId（只读）")
    showing.add_argument("--library", required=True, metavar="DIR",
                         help="组合模块图库目录（显式路径）")
    showing.add_argument("--module-id", required=True, metavar="mod_<12hex>")
    showing.add_argument("--version", type=int, default=None, metavar="N",
                         help="版本号；省略取最新版本")

    inspecting = commands.add_parser("inspect", help="只读检查模型、绑定实例当前内嵌值与图库")
    _add_model_options(inspecting)

    _add_action_pair(commands, "publish", "发布组合模块（preview/apply）", _add_publish_options)
    _add_action_pair(commands, "insert", "插入模块实例（preview/apply）", _add_insert_options)
    _add_action_pair(commands, "embedded", "编辑实例内嵌变量（preview/apply）", _add_embedded_options)
    _add_action_pair(commands, "upgrade", "升级模块实例（preview/apply）", _add_upgrade_options)
    return parser


# --- explicit input parsing -------------------------------------------------


def _read_text(path_text: str, label: str) -> str:
    path = Path(path_text)
    try:
        return path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        raise _CliFailure("io", f"无法读取 {label} 文件 {path}: {exc}",
                          path=label, exit_code=EXIT_USAGE) from exc


def _reject_constant(name: str):
    raise ValueError(f"不支持的 JSON 常量 {name}")


def _loads(text: str, label: str) -> Any:
    try:
        return json.loads(text, parse_constant=_reject_constant)
    except ValueError as exc:
        raise _CliFailure("json-invalid", f"{label} 不是合法 JSON: {exc}",
                          path=label, exit_code=EXIT_USAGE) from exc


def _json_object(value: str, label: str) -> dict[str, Any]:
    text = _read_text(value[1:], label) if value.startswith("@") else value
    data = _loads(text, label)
    if not isinstance(data, dict):
        raise _CliFailure("type", f"{label} 必须是 JSON 对象",
                          path=label, exit_code=EXIT_USAGE)
    return data


def _parse_path(value: str | None) -> list[str]:
    if value is None:
        return []
    text = value.strip()
    if not text:
        return []
    if text.startswith("["):
        data = _loads(text, "--path")
        if not isinstance(data, list) or any(not isinstance(item, str) for item in data):
            raise _CliFailure("path-invalid", "--path 的 JSON 形式必须是字符串数组",
                              path="--path", exit_code=EXIT_USAGE)
        return list(data)
    parts = text.split(".")
    if any(not part for part in parts):
        raise _CliFailure("path-invalid", f"--path 不能有空作用域段: {value!r}",
                          path="--path", exit_code=EXIT_USAGE)
    return parts


def _parse_embedded_inputs(value: str | None) -> list[str] | None:
    if value is None:
        return None
    if value.startswith("@"):
        text = _read_text(value[1:], "--embedded-inputs")
    else:
        text = value
    if text.lstrip().startswith("["):
        data = _loads(text, "--embedded-inputs")
    else:
        data = [part.strip() for part in text.split(",") if part.strip()]
    if not isinstance(data, list) or any(not isinstance(item, str) for item in data):
        raise _CliFailure("type", "--embedded-inputs 必须是字符串数组（逗号列表或 JSON 数组）",
                          path="--embedded-inputs", exit_code=EXIT_USAGE)
    return list(data)


def _body_for(args: argparse.Namespace) -> dict[str, Any]:
    """Build the exact request body shared by preview and apply.

    The service token binds requestDigest to this body (minus expected), so
    preview and apply must build identical dictionaries from identical options.
    Optional keys are omitted when their option is absent.
    """
    path = _parse_path(getattr(args, "path", None))
    command = args.command
    if command == "publish":
        body: dict[str, Any] = {"path": path, "name": args.name,
                                "moduleName": args.module_name}
        if args.category is not None:
            body["category"] = args.category
        inputs = _parse_embedded_inputs(args.embedded_inputs)
        if inputs is not None:
            body["embeddedInputs"] = inputs
        if args.ports is not None:
            body["ports"] = _json_object(args.ports, "--ports")
        if args.port_map is not None:
            body["portMap"] = _json_object(args.port_map, "--port-map")
        if args.module_id is not None:
            body["target"] = {"moduleId": args.module_id}
        return body
    if command == "insert":
        body = {"path": path, "name": args.name, "moduleId": args.module_id}
        if args.version is not None:
            body["version"] = args.version
        if args.bindings is not None:
            body["bindings"] = _json_object(args.bindings, "--bindings")
        if args.params is not None:
            body["params"] = _json_object(args.params, "--params")
        if args.description is not None:
            body["description"] = args.description
        if args.embedded_values is not None:
            body["embeddedValues"] = _json_object(args.embedded_values, "--embedded-values")
        return body
    if command == "embedded":
        body = {"path": path, "name": args.name, "instanceId": args.instance_id}
        if args.embedded_values is not None:
            body["embeddedValues"] = _json_object(args.embedded_values, "--embedded-values")
        return body
    if command == "upgrade":
        body = {"path": path, "name": args.name}
        if args.version is not None:
            body["version"] = args.version
        if args.bindings is not None:
            body["bindings"] = _json_object(args.bindings, "--bindings")
        return body
    raise _UsageError(f"未知命令: {command!r}")


# --- token handling ---------------------------------------------------------


def _extract_token(value: Any) -> dict[str, Any] | None:
    """Accept a raw token object or a whole preview envelope printed earlier."""
    if not isinstance(value, dict):
        return None
    preview = value.get("preview")
    if isinstance(preview, dict):
        token = preview.get("token")
        return token if isinstance(token, dict) else None
    if "token" in value and "kind" not in value:
        token = value.get("token")
        return token if isinstance(token, dict) else None
    if "kind" in value or "requestDigest" in value or "baseModelDigest" in value:
        return value
    return None


def _read_token(args: argparse.Namespace) -> dict[str, Any]:
    token_file = getattr(args, "token_file", None)
    inline = getattr(args, "token", None)
    if token_file is not None and inline is not None:
        raise _CliFailure("usage", "--token-file 与 --token 只能给一个",
                          path="--token-file", exit_code=EXIT_USAGE)
    if token_file is not None:
        text = _read_text(token_file, "--token-file")
        data = _loads(text, "--token-file")
        token = _extract_token(data)
        if token is None:
            raise _CliFailure("token-invalid",
                              "--token-file 中找不到预览 token；请传 preview 输出整份 JSON 或 token 对象",
                              path="--token-file", exit_code=EXIT_USAGE)
        return token
    if inline is not None:
        token = _extract_token(_loads(inline, "--token"))
        if token is None:
            raise _CliFailure("token-invalid", "--token 不是有效的预览 token JSON",
                              path="--token", exit_code=EXIT_USAGE)
        return token
    raise _CliFailure("token-required",
                      "缺少预览 token：apply 必须带 --token-file（预览输出文件）或 --token",
                      path="--token-file", exit_code=EXIT_USAGE)


# --- state and guards -------------------------------------------------------


class _LibraryOnly:
    """The one attribute subgraph_service.library_payload needs for list/show."""

    def __init__(self, library_dir: Path) -> None:
        self.library_dir = library_dir


def _load_state(args: argparse.Namespace) -> AppState:
    model = Path(args.model)
    try:
        is_file = model.is_file()
    except OSError:
        is_file = False
    if not is_file:
        raise _CliFailure(
            "model-not-found",
            f"模型文件不存在或不是已有文件: {model}；library 只操作显式给出的已有模型，不会新建文件",
            path="--model", exit_code=EXIT_USAGE)
    try:
        return AppState(model, library_dir=Path(args.library))
    except DocumentError:
        raise
    except OSError as exc:
        raise _CliFailure("io", f"无法读取模型或模型旁算子定义: {exc}",
                          path=str(model), exit_code=EXIT_REJECTED) from exc


def _reject_index_warning(state: AppState) -> None:
    """Refuse mutation while the companion binding index is degraded.

    A warned index may have been read as zero bindings.  Saving an insertion or
    an embedded edit would then rewrite the index without the old bindings, so
    every mutating command stops here before touching anything.
    """
    warning = getattr(state, "index_warning", None)
    if not warning:
        return
    text = warning if isinstance(warning, str) else str(warning)
    raise _CliFailure(
        "index-warning",
        "模型伴随子图索引存在警告；为避免写回时清空或降级绑定，拒绝本次变更。"
        f"请先修复或移除索引后重新预览。警告: {text}",
        path="subgraphs.warnings", exit_code=EXIT_REJECTED)


@contextlib.contextmanager
def _model_lock(model_path: str) -> Iterator[None]:
    """Hold the exact per-model mutex the desktop GUI acquires for a model."""
    try:
        from desktop.gui import ModelLockError, acquire_path_lock
    except ImportError as exc:
        raise _CliFailure("model-lock-unavailable",
                          f"无法加载模型互斥锁（desktop.gui）: {exc}",
                          path="--model", exit_code=EXIT_REJECTED) from exc
    try:
        lock = acquire_path_lock(Path(model_path))
    except ModelLockError as exc:
        raise _CliFailure("model-locked", str(exc),
                          path="--model", exit_code=EXIT_CONFLICT) from exc
    try:
        yield
    finally:
        lock.release()


# --- library views ----------------------------------------------------------


def _module_with_embedded(module: Any) -> Any:
    """Copy a module and lift versionMeta.embeddedVariables onto versions if absent.

    subgraph_service.library_payload already attaches both; the merge is a
    defensive fallback so every version returned by list/show always carries
    the stable-key map the team contract promises.
    """
    copied = copy.deepcopy(module)
    if not isinstance(copied, dict):
        return copied
    versions = copied.get("versions")
    metas = copied.get("versionMeta")
    if isinstance(versions, list) and isinstance(metas, list):
        for index, record in enumerate(versions):
            if not isinstance(record, dict) or "embeddedVariables" in record:
                continue
            if index < len(metas) and isinstance(metas[index], dict):
                if "embeddedVariables" in metas[index]:
                    record["embeddedVariables"] = copy.deepcopy(metas[index]["embeddedVariables"])
    return copied


def _library_summary(payload: dict[str, Any]) -> dict[str, Any]:
    """List view: full module/version metadata but no snapshot payloads."""
    result: dict[str, Any] = {}
    for key in ("ok", "available", "warning"):
        if key in payload:
            result[key] = copy.deepcopy(payload[key])
    modules: list[Any] = []
    for module in payload.get("modules", []):
        if not isinstance(module, dict):
            modules.append(copy.deepcopy(module))
            continue
        copied = _module_with_embedded(module)
        entry = {key: value for key, value in copied.items() if key != "versions"}
        entry["versions"] = [
            {key: value for key, value in record.items() if key != "snapshot"}
            if isinstance(record, dict) else copy.deepcopy(record)
            for record in copied.get("versions", [])
        ]
        modules.append(entry)
    result["modules"] = modules
    return result


def _unavailable_warning(payload: dict[str, Any]) -> Any:
    warning = payload.get("warning")
    if isinstance(warning, dict):
        return warning
    if isinstance(warning, list) and warning:
        return warning[0]
    return sp.issue("library.json", "library-unavailable",
                    str(warning or "组合模块图库不可用"))


def _cmd_list(args: argparse.Namespace):
    payload = service.library_payload(_LibraryOnly(Path(args.library)))
    summary = _library_summary(payload)
    if not payload.get("available"):
        warning = _unavailable_warning(payload)
        return {"ok": False, "available": False, "warning": warning,
                "errors": [warning], "modules": []}, EXIT_REJECTED
    return summary, EXIT_OK


def _cmd_show(args: argparse.Namespace):
    payload = service.library_payload(_LibraryOnly(Path(args.library)))
    if not payload.get("available"):
        warning = _unavailable_warning(payload)
        raise _CliFailure(str(warning.get("code") or "library-unavailable"),
                          str(warning.get("message") or "组合模块图库不可用"),
                          path=str(warning.get("path") or "library.json"),
                          exit_code=EXIT_REJECTED)
    module = next((item for item in payload.get("modules", [])
                   if isinstance(item, dict) and item.get("moduleId") == args.module_id), None)
    if module is None:
        raise _CliFailure("module-not-found",
                          f"图库中没有模块 {args.module_id!r}；可用 library list 查 moduleId",
                          path="moduleId", exit_code=EXIT_REJECTED)
    module = _module_with_embedded(module)
    versions = module.get("versions", [])
    record = None
    if args.version is None:
        record = versions[-1] if versions else None
    else:
        record = next((item for item in versions
                       if isinstance(item, dict) and item.get("version") == args.version), None)
    if record is None:
        raise _CliFailure("version-not-found",
                          f"模块 {module.get('name')} 没有版本 {args.version!r}",
                          path="version", exit_code=EXIT_REJECTED)
    return {"ok": True, "module": module, "version": copy.deepcopy(record)}, EXIT_OK


def _locate_instance(document: Any, binding: dict[str, Any]) -> Any:
    scope = document
    path = binding.get("path", [])
    if not isinstance(path, list):
        return None
    for segment in path:
        modules = scope.get("modules") if isinstance(scope, dict) else None
        if not isinstance(modules, dict) or segment not in modules:
            return None
        scope = modules[segment]
    modules = scope.get("modules") if isinstance(scope, dict) else None
    if not isinstance(modules, dict):
        return None
    node = modules.get(binding.get("name"))
    if (isinstance(node, dict) and isinstance(node.get("variables"), dict)
            and isinstance(node.get("modules"), dict)):
        return node
    return None


def _fallback_embedded_variables(node: dict[str, Any]) -> dict[str, Any]:
    """Read stable-key declarations directly when vari_ai.embedded is absent."""
    result: dict[str, Any] = {}
    variables = node.get("variables", {})
    if not isinstance(variables, dict):
        return result
    for variable in variables.values():
        if not isinstance(variable, dict):
            continue
        key = variable.get("embedded")
        if not isinstance(key, str) or not key:
            continue
        value: dict[str, Any] = {"dtype": variable.get("dtype")}
        if "shape" in variable:
            value["shape"] = copy.deepcopy(variable["shape"])
        result[key] = value
    return result


def _embedded_variables_of(node: Any) -> dict[str, Any]:
    if not isinstance(node, dict):
        return {}
    try:
        from vari_ai.embedded import embedded_variables
    except ImportError:
        return _fallback_embedded_variables(node)
    return copy.deepcopy(embedded_variables(node))


def _bindings_with_embedded(state: AppState) -> list[Any]:
    """Attach each bound instance's current stable-key embedded values to inspect."""
    try:
        document = json.loads(state.text)
    except ValueError:
        document = {}
    result: list[Any] = []
    for binding in state.bindings:
        if not isinstance(binding, dict):
            result.append(copy.deepcopy(binding))
            continue
        entry = copy.deepcopy(binding)
        entry["embeddedVariables"] = _embedded_variables_of(
            _locate_instance(document, binding))
        result.append(entry)
    return result


def _cmd_inspect(args: argparse.Namespace):
    state = _load_state(args)
    library = _library_summary(service.library_payload(state))
    warnings = [state.index_warning] if state.index_warning else []
    return {
        "ok": True,
        "shapes": state.shapes,
        "scope_shapes": state.scope_shapes,
        "bindings": _bindings_with_embedded(state),
        "warnings": warnings,
        "errors": [],
        "library": library,
    }, EXIT_OK


# --- preview / apply --------------------------------------------------------


def _exit_for_issues(issues: Any, default: int = EXIT_REJECTED) -> int:
    if isinstance(issues, dict):
        issues = [issues]
    for item in issues or []:
        if isinstance(item, dict) and item.get("code") in _CONFLICT_CODES:
            return EXIT_CONFLICT
    return default


def _preview_outcome(result: Any):
    if not isinstance(result, dict):
        raise _CliFailure("internal", "预览返回了无法识别的结果", exit_code=EXIT_REJECTED)
    if result.get("ok") is False:
        return result, _exit_for_issues(result.get("errors"), EXIT_REJECTED)
    preview = result.get("preview")
    if isinstance(preview, dict) and not preview.get("canApply"):
        return result, EXIT_REJECTED
    return result, EXIT_OK


_PREVIEW_FUNCTIONS = {
    "insert": "insert_preview",
    "embedded": "embedded_preview",
    "upgrade": "upgrade_preview",
}
_APPLY_FUNCTIONS = {
    "insert": "insert",
    "embedded": "embedded",
    "upgrade": "upgrade",
}


def _run_action(args: argparse.Namespace, body: dict[str, Any]):
    command, action = args.command, args.action
    if command == "publish":
        state = _load_state(args)
        _reject_index_warning(state)
        if action == "preview":
            return _preview_outcome(service.publish_preview(state, body))
        result = service.publish(state, body)
        if isinstance(result, dict) and result.get("ok") is False:
            return result, _exit_for_issues(result.get("errors"), EXIT_REJECTED)
        return result, EXIT_OK

    if action == "preview":
        state = _load_state(args)
        _reject_index_warning(state)
        fn = getattr(service, _PREVIEW_FUNCTIONS[command])
        return _preview_outcome(fn(state, body))

    # Model write: the native per-model mutex is taken before re-reading the
    # model, so the apply baseline and the save happen under one exclusion.
    with _model_lock(args.model):
        state = _load_state(args)
        _reject_index_warning(state)
        fn = getattr(service, _APPLY_FUNCTIONS[command])
        result = fn(state, body)
        if not isinstance(result, dict):
            raise _CliFailure("internal", f"{command} apply 返回了无法识别的结果",
                              exit_code=EXIT_REJECTED)
        # A service-level rejection (for example a shape conflict that only
        # surfaced during apply) must be reported before anything is written:
        # never call state.save() for a rejected result.
        if result.get("ok") is False:
            return result, _exit_for_issues(result.get("errors"), EXIT_REJECTED)
        saved = state.save()
        result = dict(result)
        if isinstance(saved, dict):
            result["saved"] = saved
            errors = saved.get("errors") or []
            if errors:
                # save_state can fail after the model was already replaced
                # (index-io).  Keep the applied/save facts visible and make
                # the partial write a non-zero, truthful failure.
                result["ok"] = False
                result["errors"] = errors
                return result, _exit_for_issues(errors, EXIT_REJECTED)
        return result, EXIT_OK


def _run(args: argparse.Namespace):
    if args.command == "list":
        return _cmd_list(args)
    if args.command == "show":
        return _cmd_show(args)
    if args.command == "inspect":
        return _cmd_inspect(args)

    action = getattr(args, "action", None)
    if action not in ("preview", "apply"):
        raise _UsageError("需要 preview 或 apply")
    body = _body_for(args)
    if action == "apply":
        if not getattr(args, "stopped", False):
            raise _CliFailure(
                "stopped-required",
                "缺少 --stopped：apply 前必须由人工确认已停止该模型的 VariAI 本地服务/管理窗口并授权写回；"
                "本命令不会探测或结束任何进程。",
                path="--stopped", exit_code=EXIT_USAGE)
        body["expected"] = _read_token(args)
    return _run_action(args, body)


# --- output and entry point -------------------------------------------------


def _write_output(payload: Any) -> None:
    """Print exactly one JSON document; fall back to fd 1 without sys.stdout."""
    text = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    stream = sys.stdout
    if stream is not None:
        try:
            stream.write(text)
            stream.flush()
        except (OSError, ValueError):
            pass
        return
    # Windowed builds may leave sys.stdout as None; stdout redirection still
    # owns file descriptor 1 when it was set up by the caller.
    try:
        os.write(1, text.encode("utf-8"))
    except (OSError, ValueError):
        pass


def _issues_of(exc: Any) -> list[dict[str, Any]]:
    issues = getattr(exc, "issues", None)
    if issues:
        return [dict(item) for item in issues if isinstance(item, dict)] or [
            sp.issue("", "error", str(exc))]
    return [sp.issue("", "error", str(exc))]


def run_library(argv: list[str] | None = None) -> int:
    """Entry point used by the launcher; returns the process exit code."""
    parser = build_parser()
    try:
        args = parser.parse_args(list(argv) if argv is not None else None)
    except _UsageError as exc:
        _write_output({"ok": False, "errors": [sp.issue("", "usage", str(exc))]})
        return EXIT_USAGE
    except SystemExit as exc:  # --help prints help and exits 0
        return int(exc.code) if isinstance(exc.code, int) else EXIT_OK

    try:
        payload, code = _run(args)
    except _CliFailure as exc:
        payload = {"ok": False, "errors": [sp.issue(exc.path, exc.code, exc.message)]}
        code = exc.exit_code
    except sp.SubgraphError as exc:
        issues = _issues_of(exc)
        payload = {"ok": False, "errors": issues}
        code = _exit_for_issues(issues, EXIT_REJECTED)
    except DocumentError as exc:
        payload = {"ok": False, "errors": _issues_of(exc)}
        code = EXIT_REJECTED
    except OSError as exc:
        path = getattr(exc, "filename", "") or ""
        payload = {"ok": False, "errors": [sp.issue(str(path), "io", f"文件读写失败: {exc}")]}
        code = EXIT_REJECTED
    except UnicodeError as exc:
        payload = {"ok": False, "errors": [sp.issue("", "encoding", f"文本不是有效 UTF-8: {exc}")]}
        code = EXIT_REJECTED
    except KeyboardInterrupt:
        payload = {"ok": False, "errors": [sp.issue("", "interrupted", "操作被中断")]}
        code = EXIT_REJECTED
    except Exception as exc:  # never leak a traceback as the only output
        payload = {"ok": False, "errors": [sp.issue(
            "", "internal", f"内部错误: {type(exc).__name__}: {exc}")]}
        code = EXIT_REJECTED
    _write_output(payload)
    return code


__all__ = ["build_parser", "run_library"]
