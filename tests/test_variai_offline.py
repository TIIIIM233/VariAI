"""Black-box offline regression tests for the variai-edit skill additions.

Standard library unittest only.  Every test builds its own private temporary
fixtures.  The trusted checker is simulated by a temporary ordinary file named
VariAI.exe plus an in-process mock of subprocess.run; no executable, service,
network, user model or example model is ever touched.
"""
import hashlib
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

sys.dont_write_bytecode = True

WORKTREE = Path(__file__).resolve().parents[1]
SKILL = WORKTREE / ".agents" / "skills" / "variai-edit"
SCRIPTS = SKILL / "scripts"
EDIT = SCRIPTS / "variai_edit.py"
GRAPH = SCRIPTS / "variai_graph.py"
BUILD = SCRIPTS / "variai_build.py"
LAYOUT = SCRIPTS / "variai_layout.py"
_REAL_RUN = subprocess.run


def dumps(value):
    return json.dumps(value, ensure_ascii=False, indent=2) + "\n"


def copy_doc(doc):
    return json.loads(json.dumps(doc, ensure_ascii=False))


def fingerprint(doc):
    """Independent implementation of the published layout structure fingerprint."""
    def is_scope(value):
        return (isinstance(value, dict) and isinstance(value.get("variables"), dict)
                and isinstance(value.get("modules"), dict))

    def is_subgraph(node):
        return is_scope(node) and "op" not in node

    def structure(scope):
        if not isinstance(scope, dict):
            return {"v": [], "m": {}}
        variables = scope.get("variables")
        names = sorted(variables.keys()) if isinstance(variables, dict) else []
        modules = {}
        raw_modules = scope.get("modules")
        if isinstance(raw_modules, dict):
            for name in sorted(raw_modules.keys()):
                node = raw_modules[name]
                if not isinstance(node, dict):
                    continue
                if is_subgraph(node):
                    modules[name] = {"k": "s", "c": structure(node)}
                else:
                    inputs = node.get("inputs")
                    outputs = node.get("outputs")
                    modules[name] = {
                        "k": "m",
                        "i": [str(v) for v in inputs] if isinstance(inputs, list) else [],
                        "o": [str(v) for v in outputs] if isinstance(outputs, list) else [],
                    }
        return {"v": names, "m": modules}

    text = json.dumps(structure(doc), ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return "sha256:" + hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def snapshot(root):
    root = Path(root)
    result = {}
    if not root.exists():
        return result
    for path in sorted(root.rglob("*")):
        rel = path.relative_to(root).as_posix()
        if path.is_symlink():
            result[rel] = ("link", os.readlink(path))
        elif path.is_dir():
            result[rel] = ("dir",)
        else:
            result[rel] = ("file", path.read_bytes())
    return result


# --------------------------------------------------------------------------- #
# Fixtures: every model below is self-contained and synthetic.
# --------------------------------------------------------------------------- #

# Standalone new model: add(a, b) -> c, layout keys refer to module "join".
NEW_DOC = {
    "version": 2,
    "variables": {
        "a": {"dtype": "float32", "shape": ["B", "N"]},
        "b": {"dtype": "float32", "shape": ["B", "N"]},
        "c": {"dtype": "float32", "shape": ["B", "N"]},
    },
    "modules": {"join": {"op": "add", "inputs": ["a", "b"], "outputs": ["c"]}},
}
OLD_DOC = copy_doc(NEW_DOC)

# Same structure as OLD_DOC (same layout fingerprint) with new dtype values.
FROM_DOC = copy_doc(OLD_DOC)
for _variable in FROM_DOC["variables"].values():
    _variable["dtype"] = "float64"

# Added declaration changes the layout fingerprint but keeps every key valid.
FROM_RESHAPED_DOC = copy_doc(OLD_DOC)
FROM_RESHAPED_DOC["variables"]["extra"] = {"dtype": "float32", "shape": ["B", "N"]}

# Renamed module makes the old layout keys stale.
FROM_BROKEN_DOC = copy_doc(OLD_DOC)
FROM_BROKEN_DOC["modules"]["combine"] = FROM_BROKEN_DOC["modules"].pop("join")

POS_KEY = json.dumps(["module", "join"])
EDGE_KEY = json.dumps([[], "join", "inputs", 0, "a"])
POS_KEY_ALT = json.dumps(["module", "combine"])
EDGE_KEY_ALT = json.dumps([[], "combine", "inputs", 0, "a"])

NEW_LAYOUT_RAW = {
    "version": 1,
    "positions": {POS_KEY: {"x": 120, "y": -45.5}},
    "edgeStyles": {EDGE_KEY: {"mode": "curve", "points": [{"x": 10, "y": 20}]}},
}
OLD_LAYOUT_RAW = {
    "version": 1,
    "model": fingerprint(OLD_DOC),
    "positions": {POS_KEY: {"x": 300, "y": 40}},
    "edgeStyles": {EDGE_KEY: {"mode": "elbow"}},
}
FIXED_LAYOUT_RAW = {
    "version": 1,
    "positions": {POS_KEY_ALT: {"x": 7, "y": 8}},
    "edgeStyles": {EDGE_KEY_ALT: {"mode": "straight"}},
}

OPS_SOURCE = "def RowTail(x):\n    return x[:-1]\n"
OLD_OPS_RAW = {"version": 1, "ops": [{"name": "RowTail", "source": OPS_SOURCE}]}
NEW_OPS_RAW = {
    "version": 1,
    "ops": [
        {"name": "RowTail", "source": OPS_SOURCE},
        {"name": "RowHead", "source": "def RowHead(x):\n    return x[1:]\n"},
    ],
}

# Recursive scopes with lexical shadowing: root declares x, block privately
# declares x and mid, deep privately declares k; block references its own x.
SHADOW_DOC = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32", "shape": ["B", "N"]},
        "w": {"dtype": "float32", "shape": ["B", "N"]},
        "scaled": {"dtype": "float32"},
        "y": {"dtype": "float32", "shape": ["B", "N"]},
        "trash": {"dtype": "float32", "shape": ["B", "N"]},
        "buf": {"dtype": "float32", "shape": ["B", "N"]},
    },
    "modules": {
        "scale": {"op": "mul", "inputs": ["x", "w"], "outputs": ["scaled"]},
        "sink": {"op": "add", "inputs": ["scaled", "x"], "outputs": ["trash"]},
        "block": {
            "variables": {
                "x": {"dtype": "float32", "shape": ["B", "N"]},
                "mid": {"dtype": "float32", "shape": ["B", "N"]},
            },
            "modules": {
                "seed": {"op": "add", "inputs": ["scaled", "w"], "outputs": ["x"]},
                "deep": {
                    "variables": {"k": {"dtype": "float32", "shape": ["B", "N"]}},
                    "modules": {
                        "twice": {"op": "add", "inputs": ["x", "x"], "outputs": ["k"]},
                        "mix": {"op": "mul", "inputs": ["k", "x"], "outputs": ["mid"]},
                    },
                },
                "join": {"op": "add", "inputs": ["mid", "x"], "outputs": ["y"]},
            },
        },
    },
}


# Strict delete_selection fixture. Root declares x/w/scaled/y/trash/buf plus a
# variable named like module "scale"; block privately declares x and mid, deep
# privately declares k. block/seed reads root scaled and w; block/join writes
# root y; block/deep reads block's own x (which shadows root x).
DELETE_DOC = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32", "shape": ["B", "N"]},
        "w": {"dtype": "float32", "shape": ["B", "N"]},
        "scaled": {"dtype": "float32", "shape": ["B", "N"]},
        "y": {"dtype": "float32", "shape": ["B", "N"]},
        "trash": {"dtype": "float32", "shape": ["B", "N"]},
        "buf": {"dtype": "float32", "shape": ["B", "N"]},
        "scale": {"dtype": "float32", "shape": ["B", "N"]},
        "unused": {"dtype": "float32"},
    },
    "modules": {
        "scale": {"op": "mul", "inputs": ["x", "w"], "outputs": ["scaled"]},
        "sink": {"op": "add", "inputs": ["scaled", "x"], "outputs": ["trash"]},
        "tail": {"op": "add", "inputs": ["trash", "w"], "outputs": ["buf"]},
        "block": {
            "variables": {
                "x": {"dtype": "float32", "shape": ["B", "N"]},
                "mid": {"dtype": "float32", "shape": ["B", "N"]},
            },
            "modules": {
                "seed": {"op": "add", "inputs": ["scaled", "w"], "outputs": ["x"]},
                "deep": {
                    "variables": {"k": {"dtype": "float32", "shape": ["B", "N"]}},
                    "modules": {
                        "twice": {"op": "add", "inputs": ["x", "x"], "outputs": ["k"]},
                        "mix": {"op": "mul", "inputs": ["k", "x"], "outputs": ["mid"]},
                    },
                },
                "join": {"op": "add", "inputs": ["mid", "x"], "outputs": ["y"]},
            },
        },
    },
}


# Rename reverse capture: renaming outer x to t would pull references to
# outer x inside this subtree into block's existing private t.  Both variants
# must be refused, and must not rewrite those references to the private t.
REVERSE_CAPTURE_DOC = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32", "shape": ["B", "N"]},
        "w": {"dtype": "float32", "shape": ["B", "N"]},
        "z": {"dtype": "float32", "shape": ["B", "N"]},
        "y": {"dtype": "float32", "shape": ["B", "N"]},
    },
    "modules": {
        "scale": {"op": "mul", "inputs": ["x", "w"], "outputs": ["z"]},
        "block": {
            "variables": {"t": {"dtype": "float32", "shape": ["B", "N"]}},
            "modules": {
                "make_t": {"op": "add", "inputs": ["x", "w"], "outputs": ["t"]},
                "use_t": {"op": "mul", "inputs": ["t", "x"], "outputs": ["y"]},
            },
        },
    },
}

# Same reverse capture, but the reference to outer x sits in a deeper scope
# below the scope that declares the private t.
REVERSE_CAPTURE_DEEP_DOC = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32", "shape": ["B", "N"]},
        "w": {"dtype": "float32", "shape": ["B", "N"]},
        "z": {"dtype": "float32", "shape": ["B", "N"]},
        "y": {"dtype": "float32", "shape": ["B", "N"]},
    },
    "modules": {
        "scale": {"op": "mul", "inputs": ["x", "w"], "outputs": ["z"]},
        "block": {
            "variables": {"t": {"dtype": "float32", "shape": ["B", "N"]}},
            "modules": {
                "make_t": {"op": "mul", "inputs": ["x", "w"], "outputs": ["t"]},
                "deep": {
                    "variables": {},
                    "modules": {
                        "use_t": {"op": "mul", "inputs": ["t", "x"], "outputs": ["y"]},
                    },
                },
            },
        },
    },
}

# Same private t, but nothing below block reads outer x: renaming root x to t
# merely shadows the root name for block without capturing any reference, so
# the rename is allowed and block's private t keeps its own uses.
REVERSE_CAPTURE_CONTROL_DOC = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32", "shape": ["B", "N"]},
        "w": {"dtype": "float32", "shape": ["B", "N"]},
        "z": {"dtype": "float32", "shape": ["B", "N"]},
        "y": {"dtype": "float32", "shape": ["B", "N"]},
    },
    "modules": {
        "scale": {"op": "mul", "inputs": ["x", "w"], "outputs": ["z"]},
        "block": {
            "variables": {"t": {"dtype": "float32", "shape": ["B", "N"]}},
            "modules": {
                "make_t": {"op": "mul", "inputs": ["w", "w"], "outputs": ["t"]},
                "use_t": {"op": "add", "inputs": ["t", "w"], "outputs": ["y"]},
            },
        },
    },
}

CHAIN_DOC = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32", "shape": ["B", "N"]},
        "w": {"dtype": "float32", "shape": ["B", "N"]},
        "mid": {"dtype": "float32", "shape": ["B", "N"]},
        "y": {"dtype": "float32", "shape": ["B", "N"]},
        "tail": {"dtype": "float32", "shape": ["B", "N"]},
    },
    "modules": {
        "first": {"op": "mul", "inputs": ["x", "w"], "outputs": ["mid"]},
        "second": {"op": "add", "inputs": ["mid", "w"], "outputs": ["y"]},
        "after": {"op": "add", "inputs": ["y", "x"], "outputs": ["tail"]},
    },
}

GROUP_BLOCKED_DOC = {
    "version": 2,
    "variables": copy_doc(CHAIN_DOC["variables"]),
    "modules": {
        "first": {"op": "mul", "inputs": ["x", "w"], "outputs": ["mid"]},
        "second": {"op": "add", "inputs": ["mid", "w"], "outputs": ["y"]},
        "peek": {"op": "add", "inputs": ["mid", "w"], "outputs": ["tail"]},
    },
}

NESTED_GROUP_DOC = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32", "shape": ["B", "N"]},
        "w": {"dtype": "float32", "shape": ["B", "N"]},
        "y": {"dtype": "float32", "shape": ["B", "N"]},
    },
    "modules": {
        "outer": {
            "variables": {"mid": {"dtype": "float32", "shape": ["B", "N"]}},
            "modules": {
                "first": {"op": "mul", "inputs": ["x", "w"], "outputs": ["mid"]},
                "second": {"op": "add", "inputs": ["mid", "w"], "outputs": ["y"]},
            },
        },
    },
}

# Block already declares private mid and a module named second; root also has
# module second and variable mid, so releasing must choose _2 suffixes.
RELEASE_DOC = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32", "shape": ["B", "N"]},
        "w": {"dtype": "float32", "shape": ["B", "N"]},
        "mid": {"dtype": "float32", "shape": ["B", "N"]},
        "y": {"dtype": "float32", "shape": ["B", "N"]},
        "z": {"dtype": "float32", "shape": ["B", "N"]},
    },
    "modules": {
        "outside": {"op": "add", "inputs": ["x", "w"], "outputs": ["mid"]},
        "second": {"op": "add", "inputs": ["mid", "x"], "outputs": ["y"]},
        "Block": {
            "variables": {"mid": {"dtype": "float32", "shape": ["B", "N"]}},
            "modules": {
                "first": {"op": "mul", "inputs": ["x", "w"], "outputs": ["mid"]},
                "second": {"op": "add", "inputs": ["mid", "w"], "outputs": ["z"]},
            },
        },
    },
}

UNICODE_DOC = {
    "version": 2,
    "variables": {
        "输入": {"dtype": "float32", "shape": ["B", "N"]},
        "权重": {"dtype": "float32", "shape": ["B", "N"]},
        "输出": {"dtype": "float32", "shape": ["B", "N"]},
    },
    "modules": {
        "融合": {"op": "add", "inputs": ["输入", "权重"], "outputs": ["输出"]},
    },
}

# Same shape as RELEASE_DOC plus pre-existing second_2/mid_2, so release must
# skip both taken names and land on second_3 / mid_3.
RELEASE_MULTI_DOC = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32", "shape": ["B", "N"]},
        "w": {"dtype": "float32", "shape": ["B", "N"]},
        "mid": {"dtype": "float32", "shape": ["B", "N"]},
        "mid_2": {"dtype": "float32", "shape": ["B", "N"]},
        "y": {"dtype": "float32", "shape": ["B", "N"]},
        "y2": {"dtype": "float32", "shape": ["B", "N"]},
        "z": {"dtype": "float32", "shape": ["B", "N"]},
    },
    "modules": {
        "outside": {"op": "add", "inputs": ["x", "w"], "outputs": ["mid"]},
        "second": {"op": "add", "inputs": ["mid", "x"], "outputs": ["y"]},
        "second_2": {"op": "add", "inputs": ["x", "w"], "outputs": ["y2"]},
        "Block": {
            "variables": {"mid": {"dtype": "float32", "shape": ["B", "N"]}},
            "modules": {
                "first": {"op": "mul", "inputs": ["x", "w"], "outputs": ["mid"]},
                "second": {"op": "add", "inputs": ["mid", "w"], "outputs": ["z"]},
            },
        },
    },
}

INVALID_WIRE_DOC = {
    "version": 2,
    "variables": {
        "a": {"dtype": "float32", "shape": ["B", "N"]},
        "c": {"dtype": "float32", "shape": ["B", "N"]},
    },
    "modules": {"bad": {"op": "add", "inputs": ["a", "ghost"], "outputs": ["c"]}},
}

# Releasing Outer must move its private variable and both children (including
# the nested deep subgraph) up while preserving deep's own private k.
RELEASE_NESTED_DOC = {
    "version": 2,
    "variables": {
        "x": {"dtype": "float32", "shape": ["B", "N"]},
        "w": {"dtype": "float32", "shape": ["B", "N"]},
        "y": {"dtype": "float32", "shape": ["B", "N"]},
    },
    "modules": {
        "Outer": {
            "variables": {"mid": {"dtype": "float32", "shape": ["B", "N"]}},
            "modules": {
                "deep": {
                    "variables": {"k": {"dtype": "float32", "shape": ["B", "N"]}},
                    "modules": {
                        "twice": {"op": "add", "inputs": ["x", "x"], "outputs": ["k"]},
                        "mix": {"op": "mul", "inputs": ["k", "x"], "outputs": ["mid"]},
                    },
                },
                "join": {"op": "add", "inputs": ["mid", "x"], "outputs": ["y"]},
            },
        },
    },
}


# --------------------------------------------------------------------------- #
# Helpers
# --------------------------------------------------------------------------- #

def load_cli(path):
    """Import a skill script as a module so subprocess.run can be mocked."""
    name = Path(path).stem
    if name in sys.modules:
        return sys.modules[name]
    directory = str(Path(path).parent)
    if directory not in sys.path:
        sys.path.insert(0, directory)
    spec = importlib.util.spec_from_file_location(name, str(path))
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def build_args(command, draft, out, checker, ops=None, layout=None,
               from_model=None, base=None, expect=None):
    argv = [command, str(draft), "--out", str(out), "--checker", str(checker)]
    if ops is not None:
        argv += ["--ops", str(ops)]
    if layout is not None:
        argv += ["--layout", str(layout)]
    if from_model is not None:
        argv += ["--from", str(from_model)]
    if base is not None:
        argv += ["--base", str(base)]
    if expect is not None:
        argv += ["--expect", str(expect)]
    return argv


class FakeChecker:
    """In-process stand-in for the trusted VariAI.exe check subprocess."""

    def __init__(self):
        self.mode = "ok"
        self.calls = []
        self.on_call = None
        self.issues = [{"path": "modules.join", "message": "axis 9 out of range"}]
        self.shapes = {"c": ["B", "N"]}

    def __call__(self, argv, **kwargs):
        args = [str(a) for a in argv]
        stage = Path(args[2]) if len(args) > 2 else Path("missing-stage")
        ops = stage.with_name(stage.name + ".ops.json")
        self.calls.append({
            "argv": args,
            "shell": kwargs.get("shell"),
            "stage": stage,
            "candidate": stage.read_bytes() if stage.is_file() else None,
            "ops": ops.read_bytes() if ops.is_file() else None,
        })
        if self.on_call:
            self.on_call()
        mode = self.mode
        if mode == "ok":
            rc, body = 0, {"ok": True, "shapes": dict(self.shapes), "issues": [], "warnings": []}
        elif mode == "warning":
            rc, body = 0, {"ok": True, "shapes": dict(self.shapes), "issues": [],
                           "warnings": ["校验器提示: 布局未检查"]}
        elif mode == "issues":
            rc, body = 1, {"ok": False, "issues": list(self.issues), "shapes": {}, "warnings": []}
        elif mode == "pseudo":
            rc, body = 0, {"ok": True, "shapes": {}, "issues": list(self.issues), "warnings": []}
        elif mode == "garbage":
            rc, body = 0, "not JSON"
        elif mode == "nonzero":
            rc, body = 2, {"ok": True, "shapes": {}, "issues": [], "warnings": []}
        else:
            raise AssertionError("unknown fake checker mode: " + mode)
        text = body if isinstance(body, str) else json.dumps(body, ensure_ascii=False)
        return subprocess.CompletedProcess(argv, rc, text, "")


class OfflineCase(unittest.TestCase):
    """Shared temporary fixture, CLI invocation and assertion helpers."""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="variai-offline-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.models = self.root / "models"
        self.models.mkdir()
        self.exports = self.root / "exports"
        self.exports.mkdir()
        self.checker = self.root / "VariAI.exe"
        self.checker.write_bytes(b"MZ fake checker")
        self.fake = None

    def need(self, path):
        if not Path(path).is_file():
            self.fail("缺少待测脚本: " + str(path))

    def patch_checker(self, mode="ok"):
        fake = FakeChecker()
        fake.mode = mode
        patcher = mock.patch("subprocess.run", fake)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.fake = fake
        return fake

    def invoke(self, script, argv):
        self.need(script)
        module = load_cli(script)
        self.assertTrue(callable(getattr(module, "main", None)), "script has no main(): " + str(script))
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            rc = module.main([str(a) for a in argv])
        stdout, stderr = out.getvalue(), err.getvalue()
        try:
            data = json.loads(stdout)
        except json.JSONDecodeError:
            data = None
        return rc, data, stdout, stderr

    def ok(self, script, argv, *words):
        rc, data, stdout, stderr = self.invoke(script, argv)
        self.assertEqual(rc, 0, msg="command failed: " + repr(argv) + "\n" + stdout + "\n" + stderr)
        self.assertIsInstance(data, dict, msg="stdout must be one JSON object: " + repr(stdout))
        self.assertIs(data.get("ok"), True, msg=stdout)
        blob = json.dumps(data, ensure_ascii=False).lower()
        for word in words:
            self.assertIn(word.lower(), blob, msg="missing " + repr(word) + ": " + stdout)
        return data

    def refused(self, script, argv, *words):
        rc, data, stdout, stderr = self.invoke(script, argv)
        self.assertNotEqual(rc, 0, msg="expected non-zero exit: " + repr(argv) + "\n" + stdout + "\n" + stderr)
        self.assertIsInstance(data, dict, msg="expected one JSON object: " + repr(stdout) + "\n" + stderr)
        self.assertIs(data.get("ok"), False, msg=stdout)
        error = data.get("error")
        self.assertIsInstance(error, str, msg="failure needs an error string: " + stdout)
        self.assertTrue(error.strip(), msg="failure needs a readable error: " + stdout)
        blob = (error + " " + json.dumps(data.get("issues", []), ensure_ascii=False)).lower()
        for word in words:
            self.assertIn(word.lower(), blob, msg="missing " + repr(word) + " in failure: " + stdout)
        return data

    def cli(self, script, argv, cwd=None):
        self.need(script)
        proc = _REAL_RUN(
            [sys.executable, "-B", str(script)] + [str(a) for a in argv],
            cwd=str(cwd or self.root), capture_output=True, text=True,
            encoding="utf-8", errors="replace", timeout=120, check=False,
        )
        try:
            data = json.loads(proc.stdout)
        except json.JSONDecodeError:
            data = None
        return proc.returncode, data, proc.stdout, proc.stderr

    def refused_any(self, script, argv, *words):
        """Refused as JSON; the message contains at least one of the keywords."""
        data = self.refused(script, argv)
        blob = (data.get("error", "") + " " + json.dumps(data.get("issues", []), ensure_ascii=False)).lower()
        self.assertTrue(any(word.lower() in blob for word in words),
                        msg="expected one of " + repr(words) + " in failure: " + json.dumps(data, ensure_ascii=False))
        return data

    def cli_ok(self, script, argv, cwd=None):
        rc, data, stdout, stderr = self.cli(script, argv, cwd=cwd)
        self.assertEqual(rc, 0, msg="CLI failed: " + repr(argv) + "\n" + stdout + "\n" + stderr)
        self.assertIsInstance(data, dict, msg="CLI stdout must be one JSON object: " + repr(stdout))
        self.assertIs(data.get("ok"), True, msg=stdout)
        return data

    def cli_refused(self, script, argv, cwd=None, *words):
        rc, data, stdout, stderr = self.cli(script, argv, cwd=cwd)
        self.assertNotEqual(rc, 0, msg="expected non-zero exit: " + stdout + "\n" + stderr)
        self.assertIsInstance(data, dict, msg="expected one JSON object: " + repr(stdout))
        self.assertIs(data.get("ok"), False, msg=stdout)
        error = data.get("error")
        self.assertIsInstance(error, str)
        self.assertTrue(error.strip(), msg=stdout)
        blob = (error + " " + json.dumps(data.get("issues", []), ensure_ascii=False)).lower()
        for word in words:
            self.assertIn(word.lower(), blob, msg="missing " + repr(word) + " in failure: " + stdout)
        return data

    def edit_base(self, model):
        data = self.cli_ok(EDIT, ["inspect", str(model)])
        self.assertIsInstance(data.get("base"), str)
        self.assertTrue(data["base"].startswith("b1-"), msg=str(data.get("base")))
        return data["base"]

    def assert_check_call(self, call, draft_name, candidate_bytes, ops_bytes):
        self.assertEqual(Path(call["argv"][0]).resolve(), self.checker.resolve())
        self.assertEqual(call["argv"][1], "check")
        self.assertFalse(call["shell"])
        self.assertEqual(call["stage"].name, draft_name)
        self.assertFalse(call["stage"].resolve().is_relative_to(self.root),
                         "check must run in an isolated temporary directory")
        self.assertEqual(call["candidate"], candidate_bytes)
        self.assertEqual(call["ops"], ops_bytes)
        self.assertFalse(call["stage"].exists(), "temporary check directory must be cleaned up")

    def assert_files(self, data, out_dir, expected):
        """Check a build files list; expected maps role -> (name, bytes)."""
        files = data.get("files")
        self.assertIsInstance(files, list, msg="build result must list its files")
        by_role = {}
        for record in files:
            self.assertIsInstance(record, dict)
            role = record.get("role")
            self.assertIn(role, ("main", "ops", "layout"), msg=str(record))
            self.assertNotIn(role, by_role, msg="duplicate role " + str(role))
            by_role[role] = record
        self.assertEqual(set(by_role), set(expected), msg="roles: " + repr(sorted(by_role)))
        for role, (name, content) in expected.items():
            record = by_role[role]
            target = (Path(out_dir) / name).resolve()
            self.assertEqual(record.get("name"), name)
            self.assertEqual(Path(record.get("path", "")).resolve(), target)
            self.assertEqual(record.get("bytes"), len(content), msg=role + " bytes")
            self.assertEqual(record.get("sha256"), hashlib.sha256(content).hexdigest(), msg=role + " sha256")
            if target.exists():
                self.assertEqual(target.read_bytes(), content, msg=role + " content")
        return by_role


# --------------------------------------------------------------------------- #
# build preview/apply for brand-new models
# --------------------------------------------------------------------------- #

class BuildNewTests(OfflineCase):
    def setUp(self):
        super().setUp()
        self.need(BUILD)
        self.draft_dir = self.root / "草稿"
        self.draft_dir.mkdir()
        self.draft = self.draft_dir / "新模型.json"
        self.draft.write_bytes(dumps(NEW_DOC).encode("utf-8"))
        self.spec = self.root / "输入"
        self.spec.mkdir()
        self.ops = self.spec / "new.ops.json"
        self.ops.write_bytes(dumps(NEW_OPS_RAW).encode("utf-8"))
        self.layout = self.spec / "new.layout.json"
        self.layout.write_bytes(dumps(NEW_LAYOUT_RAW).encode("utf-8"))
        self.layout_module = load_cli(LAYOUT)
        self.expected_layout = self.layout_module.layout_bytes(NEW_DOC, self.layout.read_bytes())

    def preview(self, out=None, **kwargs):
        return build_args("preview", kwargs.pop("draft", self.draft), out or self.exports / "fresh",
                          kwargs.pop("checker", self.checker), kwargs.pop("ops", self.ops),
                          kwargs.pop("layout", self.layout), **kwargs)

    def apply(self, token, out=None, **kwargs):
        return build_args("apply", kwargs.pop("draft", self.draft), out or self.exports / "fresh",
                          kwargs.pop("checker", self.checker), kwargs.pop("ops", self.ops),
                          kwargs.pop("layout", self.layout), expect=token, **kwargs)

    def test_new_preview_apply_publishes_exclusive_files_and_binds_token(self):
        fake = self.patch_checker()
        out = self.exports / "fresh"
        draft_bytes, ops_bytes = self.draft.read_bytes(), self.ops.read_bytes()
        before = snapshot(self.root)

        preview = self.ok(BUILD, self.preview(), "token")
        self.assertIsInstance(preview.get("token"), str)
        self.assertTrue(preview["token"].strip())
        self.assertEqual(preview.get("shapes"), fake.shapes)
        self.assertEqual(preview.get("warnings"), [])
        self.assertEqual(preview.get("issues"), [])
        self.assertIsInstance(preview.get("diff"), str)
        self.assertIn("join", preview["diff"])
        self.assertFalse(out.exists(), "preview must not create the output directory")
        self.assertEqual(snapshot(self.root), before, "preview must not change any input or directory")
        self.assertEqual(len(fake.calls), 1)
        self.assert_check_call(fake.calls[0], self.draft.name, draft_bytes, ops_bytes)
        self.assert_files(preview, out, {
            "main": (self.draft.name, draft_bytes),
            "ops": (self.draft.name + ".ops.json", ops_bytes),
            "layout": ("新模型.layout.json", self.expected_layout),
        })

        # Wrong or missing TOKEN must be refused before any checker call or mkdir.
        self.refused(BUILD, self.apply("vb1-" + "0" * 64), "token")
        self.assertEqual(len(fake.calls), 1)
        self.assertFalse(out.exists())
        self.refused(BUILD, build_args("apply", self.draft, out, self.checker,
                                       ops=self.ops, layout=self.layout))
        self.assertEqual(len(fake.calls), 1)
        self.assertFalse(out.exists())
        self.assertEqual(snapshot(self.root), before)

        applied = self.ok(BUILD, self.apply(preview["token"]))
        self.assertTrue(applied.get("published", True))
        self.assertEqual(Path(applied["model"]).resolve(), (out / self.draft.name).resolve())
        self.assertEqual(applied.get("shapes"), fake.shapes)
        self.assertEqual(applied.get("warnings"), [])
        self.assertEqual(applied.get("issues"), [])
        self.assert_files(applied, out, {
            "main": (self.draft.name, draft_bytes),
            "ops": (self.draft.name + ".ops.json", ops_bytes),
            "layout": ("新模型.layout.json", self.expected_layout),
        })
        self.assertEqual({p.name for p in out.iterdir()}, {
            self.draft.name, self.draft.name + ".ops.json", "新模型.layout.json"})
        self.assertEqual(len(fake.calls), 2)
        self.assert_check_call(fake.calls[1], self.draft.name, draft_bytes, ops_bytes)
        self.assertEqual(self.draft.read_bytes(), draft_bytes)
        self.assertEqual(self.ops.read_bytes(), ops_bytes)
        self.assertEqual(self.layout.read_bytes(), dumps(NEW_LAYOUT_RAW).encode("utf-8"))

        layout_obj = json.loads((out / "新模型.layout.json").read_text(encoding="utf-8"))
        self.assertEqual(layout_obj, {
            "version": 1,
            "model": fingerprint(NEW_DOC),
            "positions": {POS_KEY: {"x": 120, "y": -45.5}},
            "edgeStyles": {EDGE_KEY: {"mode": "curve", "points": [{"x": 10, "y": 20}]}},
        })

        # Existing output directory is never overwritten, even on re-apply with a valid token.
        published = snapshot(out)
        self.refused(BUILD, self.apply(preview["token"]), "存在")
        self.assertEqual(snapshot(out), published)
        self.assertEqual(len(fake.calls), 2)

    def test_existing_or_invalid_output_directories_are_refused_before_checking(self):
        fake = self.patch_checker()
        existing_dir = self.exports / "already"
        existing_dir.mkdir()
        self.refused(BUILD, self.preview(out=existing_dir), "存在")
        self.assertEqual(list(existing_dir.iterdir()), [])

        existing_file = self.exports / "a-file"
        existing_file.write_bytes(b"keep me")
        self.refused(BUILD, self.preview(out=existing_file), "存在")
        self.assertEqual(existing_file.read_bytes(), b"keep me")

        missing_parent = self.exports / "missing" / "deep"
        self.refused(BUILD, self.preview(out=missing_parent), "父目录")
        self.assertFalse(missing_parent.parent.exists())

        file_parent = self.exports / "file-parent"
        file_parent.write_bytes(b"x")
        self.refused(BUILD, self.preview(out=file_parent / "child"), "父目录")

        self.refused(BUILD, self.preview(out=self.draft), "存在")
        self.assertEqual(fake.calls, [])
        self.assertEqual(self.draft.read_bytes(), dumps(NEW_DOC).encode("utf-8"))

        # A directory created between preview and apply is still refused.
        between = self.exports / "between"
        token = self.ok(BUILD, self.preview(out=between))["token"]
        between.mkdir()
        self.refused(BUILD, self.apply(token, out=between), "存在")
        self.assertEqual(list(between.iterdir()), [])
        self.assertEqual(len(fake.calls), 1)

        # Abbreviated options and relative checkers are rejected by the CLI contract.
        self.refused(BUILD, ["preview", str(self.draft), "--outp", str(self.exports / "x"),
                             "--checker", str(self.checker)])
        self.refused(BUILD, self.preview(out=self.exports / "relative-checker",
                                        checker="VariAI.exe"), "绝对路径")
        bad_checker = self.root / "fake-checker.py"
        bad_checker.write_text("print('no')", encoding="utf-8")
        self.refused(BUILD, self.preview(out=self.exports / "bad-checker", checker=bad_checker))
        self.assertFalse((self.exports / "x").exists())
        self.assertEqual(len(fake.calls), 1)

    def test_invalid_draft_ops_and_layout_fail_before_checker_and_write_nothing(self):
        fake = self.patch_checker()
        before = snapshot(self.exports)
        bad_dir = self.root / "坏输入"
        bad_dir.mkdir()

        draft_cases = [
            ("版本", dumps(NEW_DOC).replace('"version": 2', '"version": 3'), "version"),
            ("重复键", dumps(NEW_DOC).replace('"version": 2,', '"version": 2, "version": 2,'), "重复"),
            ("非有限", '{"version": 2, "variables": {"a": {"dtype": "float32", "shape": [NaN]}}, "modules": {}}', "非有限"),
            ("坏JSON", '{"version": 2,', "json"),
            ("顶层数组", "[]", "对象"),
        ]
        for label, text, word in draft_cases:
            with self.subTest(draft=label):
                candidate = bad_dir / (label + ".json")
                candidate.write_text(text, encoding="utf-8")
                out = self.exports / ("draft-" + label)
                self.refused(BUILD, build_args("preview", candidate, out, self.checker), word)
                self.assertFalse(out.exists())
        sidecar_named = bad_dir / "candidate.json.ops.json"
        sidecar_named.write_text(dumps(NEW_DOC), encoding="utf-8")
        self.refused(BUILD, build_args("preview", sidecar_named, self.exports / "sidecar-draft", self.checker))
        missing = bad_dir / "missing.json"
        self.refused(BUILD, build_args("preview", missing, self.exports / "missing-draft", self.checker), "不存在")

        ops_cases = [
            ("ops版本", {"version": 2, "ops": []}, "算子"),
            ("ops非数组", {"version": 1, "ops": {}}, "算子"),
            ("ops未知字段", {"version": 1, "ops": [], "extra": 1}, "算子"),
            ("ops条目缺少source", {"version": 1, "ops": [{"name": "RowTail"}]}, "算子"),
            ("ops条目未知字段", {"version": 1, "ops": [{"name": "RowTail", "source": OPS_SOURCE, "extra": 1}]}, "算子"),
            ("ops重名", {"version": 1, "ops": [{"name": "RowTail", "source": OPS_SOURCE},
                                                {"name": "RowTail", "source": OPS_SOURCE}]}, "算子"),
        ]
        for label, payload, word in ops_cases:
            with self.subTest(ops=label):
                ops_file = bad_dir / (label + ".ops.json")
                ops_file.write_text(dumps(payload), encoding="utf-8")
                out = self.exports / ("ops-" + label)
                argv = ["preview", str(self.draft), "--out", str(out), "--checker", str(self.checker),
                        "--ops", str(ops_file)]
                self.refused(BUILD, argv, word)
                self.assertFalse(out.exists())

        layout_bad_cases = [
            ("layout版本", dumps({"version": 2, "positions": {}, "edgeStyles": {}}), "布局"),
            ("layout非有限", '{"version": 1, "positions": {"[\\"module\\", \\"join\\"]": {"x": NaN, "y": 0}}}', "布局"),
            ("layout未知顶层", dumps({"version": 1, "positions": {}, "edgeStyles": {}, "extra": 1}), "布局"),
            ("layout未知位置键", dumps({"version": 1, "positions": {json.dumps(["module", "nope"]): {"x": 1, "y": 2}}, "edgeStyles": {}}), "布局"),
            ("layout坏线型", dumps({"version": 1, "positions": {}, "edgeStyles": {EDGE_KEY: {"mode": "zigzag"}}}), "布局"),
            ("layout线键不匹配", dumps({"version": 1, "positions": {}, "edgeStyles": {json.dumps([[], "join", "inputs", 0, "b"]): {"mode": "straight"}}}), "布局"),
            ("layout额外字段", dumps({"version": 1, "positions": {POS_KEY: {"x": 1, "y": 2, "z": 3}}, "edgeStyles": {}}), "布局"),
            ("layout重复键", '{"version": 1, "version": 1, "positions": {}, "edgeStyles": {}}', "布局"),
        ]
        for label, text, word in layout_bad_cases:
            with self.subTest(layout=label):
                layout_file = bad_dir / (label + ".layout.json")
                layout_file.write_text(text, encoding="utf-8")
                out = self.exports / ("layout-" + label)
                argv = ["preview", str(self.draft), "--out", str(out), "--checker", str(self.checker),
                        "--layout", str(layout_file)]
                self.refused(BUILD, argv, word)
                self.assertFalse(out.exists())

        # A subgraph boundary edge cannot be verified offline.  Use real
        # subgraphs from an actual draft so the refusal is about the boundary
        # itself, not about a missing module.
        subgraph_draft = bad_dir / "子图草稿.json"
        subgraph_draft.write_text(dumps(SHADOW_DOC), encoding="utf-8")
        boundary_cases = [
            ("根子图边界", [[], "block", "inputs", 0, "x"]),
            ("嵌套子图边界", [["block"], "deep", "inputs", 0, "x"]),
        ]
        for label, key in boundary_cases:
            with self.subTest(layout=label):
                layout_file = bad_dir / (label + ".layout.json")
                layout_file.write_text(dumps({"version": 1, "positions": {},
                                              "edgeStyles": {json.dumps(key): {"mode": "straight"}}}),
                                       encoding="utf-8")
                out = self.exports / ("layout-" + label)
                argv = ["preview", str(subgraph_draft), "--out", str(out),
                        "--checker", str(self.checker), "--layout", str(layout_file)]
                data = self.refused(BUILD, argv, "布局", "子图边界")
                self.assertNotIn("不存在", data.get("error", ""),
                                 msg="must fail for the subgraph boundary, not a missing module")
                self.assertFalse(out.exists())

        # Inputs must be distinct files.
        self.refused(BUILD, ["preview", str(self.draft), "--out", str(self.exports / "same-ops"),
                             "--checker", str(self.checker), "--ops", str(self.draft)])
        self.refused(BUILD, ["preview", str(self.draft), "--out", str(self.exports / "same-layout"),
                             "--checker", str(self.checker), "--layout", str(self.draft)])
        self.refused(BUILD, ["preview", str(self.draft), "--out", str(self.exports / "same-sidecars"),
                             "--checker", str(self.checker), "--ops", str(self.ops),
                             "--layout", str(self.ops)])
        self.assertEqual(fake.calls, [], "invalid inputs must never reach the trusted checker")
        self.assertEqual(snapshot(self.exports), before, "failed builds must not leave output directories")

    def test_checker_failures_preserve_issues_and_apply_rechecks(self):
        fake = self.patch_checker()
        out = self.exports / "fresh"
        before = snapshot(self.root)
        for mode in ("issues", "pseudo", "garbage", "nonzero"):
            with self.subTest(mode=mode):
                fake.mode = mode
                data = self.refused(BUILD, self.preview(), "check")
                if mode in ("issues", "pseudo"):
                    self.assertEqual(data.get("issues"), FakeChecker().issues)
                self.assertFalse(out.exists())
                self.assertEqual(snapshot(self.root), before)

        fake.mode = "warning"
        preview = self.ok(BUILD, self.preview())
        self.assertEqual(preview.get("warnings"), ["校验器提示: 布局未检查"])
        self.assertEqual(preview.get("shapes"), fake.shapes)
        self.assertFalse(out.exists())
        self.assertEqual(len(fake.calls), 5)

        fake.mode = "issues"
        data = self.refused(BUILD, self.apply(preview["token"]), "check")
        self.assertEqual(data.get("issues"), FakeChecker().issues)
        self.assertFalse(out.exists(), "failed apply must not create the output directory")
        self.assertEqual(snapshot(self.root), before)
        self.assertEqual(len(fake.calls), 6)

        fake.mode = "warning"
        applied = self.ok(BUILD, self.apply(preview["token"]))
        self.assertEqual(applied.get("warnings"), ["校验器提示: 布局未检查"])
        self.assertTrue(out.is_dir())
        self.assertEqual(len(fake.calls), 7)
        self.assert_check_call(fake.calls[-1], self.draft.name, self.draft.read_bytes(), self.ops.read_bytes())

    def test_token_binds_target_and_every_input_byte(self):
        fake = self.patch_checker()
        out = self.exports / "fresh"
        preview = self.ok(BUILD, self.preview(out=out))
        token = preview["token"]
        draft_bytes, ops_bytes = self.draft.read_bytes(), self.ops.read_bytes()
        layout_bytes = self.layout.read_bytes()
        checker_bytes = self.checker.read_bytes()
        baseline_calls = len(fake.calls)

        # A different target directory is a different plan.
        alt = self.exports / "other-target"
        self.refused(BUILD, self.apply(token, out=alt), "token")
        self.assertFalse(alt.exists())

        # A different draft path with identical bytes is a different plan too.
        other_draft = self.draft_dir / "另一个.json"
        other_draft.write_bytes(draft_bytes)
        self.refused(BUILD, build_args("apply", other_draft, out, self.checker, ops=self.ops,
                                       layout=self.layout, expect=token), "token")
        self.assertFalse(out.exists())

        # A different checker path with identical bytes is a different plan.
        other_checker = self.root / "VariAI2.exe"
        other_checker.write_bytes(checker_bytes)
        self.refused(BUILD, build_args("apply", self.draft, out, other_checker, ops=self.ops,
                                       layout=self.layout, expect=token), "token")

        drift = [
            ("draft", self.draft, draft_bytes + b" "),
            ("ops", self.ops, ops_bytes + b" "),
            ("layout", self.layout, layout_bytes + b" "),
            ("checker", self.checker, checker_bytes + b"!"),
        ]
        for label, path, changed in drift:
            with self.subTest(drift=label):
                path.write_bytes(changed)
                try:
                    self.refused(BUILD, self.apply(token), "token")
                    self.assertFalse(out.exists())
                finally:
                    path.write_bytes({"draft": draft_bytes, "ops": ops_bytes,
                                      "layout": layout_bytes, "checker": checker_bytes}[label])
        self.assertEqual(len(fake.calls), baseline_calls, "token mismatch must be refused before running check")
        self.assertFalse(out.exists())

        # With every byte restored the original token is still valid.
        applied = self.ok(BUILD, self.apply(token))
        self.assertTrue(out.is_dir())
        self.assert_files(applied, out, {
            "main": (self.draft.name, draft_bytes),
            "ops": (self.draft.name + ".ops.json", ops_bytes),
            "layout": ("新模型.layout.json", self.expected_layout),
        })
        self.assertEqual(len(fake.calls), baseline_calls + 1)

    def test_new_build_without_optional_sidecars_supports_unicode_paths(self):
        fake = self.patch_checker()
        draft_dir = self.root / "独立草稿"
        draft_dir.mkdir()
        draft = draft_dir / "我的模型.json"
        draft.write_text(dumps(UNICODE_DOC), encoding="utf-8")
        out = self.exports / "中文导出目录"
        preview = self.ok(BUILD, build_args("preview", draft, out, self.checker))
        self.assertFalse(out.exists())
        self.assert_files(preview, out, {"main": (draft.name, draft.read_bytes())})
        self.assertEqual(len(fake.calls), 1)
        self.assert_check_call(fake.calls[0], draft.name, draft.read_bytes(), None)
        applied = self.ok(BUILD, build_args("apply", draft, out, self.checker, expect=preview["token"]))
        self.assert_files(applied, out, {"main": (draft.name, draft.read_bytes())})
        self.assertEqual({p.name for p in out.iterdir()}, {draft.name})
        self.assertEqual(len(fake.calls), 2)

    def test_ops_source_is_never_executed_or_echoed(self):
        fake = self.patch_checker()
        marker = self.root / "ops-executed.marker"
        source = ("import pathlib\n"
                  "pathlib.Path(r'" + str(marker) + "').write_text('pwn')\n"
                  "def Touchy(x):\n"
                  "    return x\n")
        ops = self.spec / "touchy.ops.json"
        ops.write_bytes(dumps({"version": 1, "ops": [{"name": "Touchy", "source": source}]}).encode("utf-8"))
        out = self.exports / "no-exec"
        preview = self.ok(BUILD, build_args("preview", self.draft, out, self.checker,
                                            ops=ops, layout=self.layout))
        self.assertFalse(marker.exists(), "build must not execute ops source; only the trusted EXE may check it")
        self.assertEqual(len(fake.calls), 1)
        self.assertEqual(fake.calls[0]["ops"], ops.read_bytes())
        for forbidden in ("Touchy", "write_text", str(marker)):
            self.assertNotIn(forbidden, json.dumps(preview, ensure_ascii=False))
        applied = self.ok(BUILD, build_args("apply", self.draft, out, self.checker,
                                            ops=ops, layout=self.layout, expect=preview["token"]))
        self.assertFalse(marker.exists())
        self.assertEqual((out / (self.draft.name + ".ops.json")).read_bytes(), ops.read_bytes())
        for forbidden in ("Touchy", "write_text", str(marker)):
            self.assertNotIn(forbidden, json.dumps(applied, ensure_ascii=False))

    def test_hardlinked_draft_backup_paths_and_duplicate_roles_are_refused(self):
        fake = self.patch_checker()
        out = self.exports / "must-not-exist"
        hard = self.root / "硬链接草稿.json"
        try:
            os.link(self.draft, hard)
        except (OSError, NotImplementedError):
            hard = None
        if hard is not None:
            self.refused(BUILD, build_args("preview", hard, out, self.checker), "硬链接")
            self.assertFalse(out.exists())
            hard.unlink()
            self.assertEqual(os.stat(self.draft).st_nlink, 1)

        backup = self.root / ".variai-edit-backup-build"
        backup.mkdir()
        self.refused(BUILD, self.preview(out=backup / "new"), "备份")
        self.assertFalse((backup / "new").exists())
        backup_ops = backup / "old.ops.json"
        backup_ops.write_bytes(dumps(NEW_OPS_RAW).encode("utf-8"))
        self.refused(BUILD, self.preview(out=out, ops=backup_ops), "备份")

        # The checker must be a distinct file from the draft and every sidecar candidate.
        self.refused(BUILD, self.preview(out=out, checker=self.draft), "同路径", "同一")
        self.refused(BUILD, self.preview(out=out, ops=self.draft), "同路径", "同一")
        self.assertEqual(fake.calls, [])
        self.assertFalse(out.exists())



# --------------------------------------------------------------------------- #
# build preview/apply based on an existing model (--from/--base, sidecar reuse)
# --------------------------------------------------------------------------- #

class BuildFromTests(OfflineCase):
    def setUp(self):
        super().setUp()
        self.need(BUILD)
        self.spec = self.root / "输入"
        self.spec.mkdir()
        self.old = self.models / "旧模型.json"
        self.old.write_text(dumps(OLD_DOC), encoding="utf-8")
        self.old_ops = self.models / "旧模型.json.ops.json"
        self.old_ops.write_text(dumps(OLD_OPS_RAW), encoding="utf-8")
        self.old_layout = self.models / "旧模型.layout.json"
        self.old_layout.write_text(dumps(OLD_LAYOUT_RAW), encoding="utf-8")
        self.base = self.edit_base(self.old)
        self.drafts = self.root / "稿件"
        self.drafts.mkdir()
        self.draft = self.drafts / "新版.json"
        self.draft.write_text(dumps(FROM_DOC), encoding="utf-8")
        self.reshaped = self.drafts / "扩版.json"
        self.reshaped.write_text(dumps(FROM_RESHAPED_DOC), encoding="utf-8")
        self.broken = self.drafts / "改名.json"
        self.broken.write_text(dumps(FROM_BROKEN_DOC), encoding="utf-8")
        self.fixed_layout = self.spec / "fixed.layout.json"
        self.fixed_layout.write_text(dumps(FIXED_LAYOUT_RAW), encoding="utf-8")
        self.new_ops = self.spec / "new.ops.json"
        self.new_ops.write_text(dumps(NEW_OPS_RAW), encoding="utf-8")

    def from_args(self, command, draft, out, base=None, **kwargs):
        return build_args(command, draft, out, self.checker, from_model=self.old,
                          base=self.base if base is None else base, **kwargs)

    def test_from_inherits_ops_and_layout_across_renamed_draft(self):
        fake = self.patch_checker()
        out = self.exports / "inherited"
        old_state = snapshot(self.models)
        old_ops_bytes, old_layout_bytes = self.old_ops.read_bytes(), self.old_layout.read_bytes()
        expected_layout = load_cli(LAYOUT).layout_bytes(FROM_DOC, old_layout_bytes)

        preview = self.ok(BUILD, self.from_args("preview", self.draft, out))
        self.assertFalse(out.exists())
        self.assertEqual(len(fake.calls), 1)
        self.assert_check_call(fake.calls[0], self.draft.name, self.draft.read_bytes(), old_ops_bytes)
        self.assertEqual(preview.get("warnings"), [])
        self.assertEqual(preview.get("shapes"), fake.shapes)
        self.assert_files(preview, out, {
            "main": (self.draft.name, self.draft.read_bytes()),
            "ops": (self.draft.name + ".ops.json", old_ops_bytes),
            "layout": ("新版.layout.json", expected_layout),
        })

        applied = self.ok(BUILD, self.from_args("apply", self.draft, out, expect=preview["token"]))
        self.assert_files(applied, out, {
            "main": (self.draft.name, self.draft.read_bytes()),
            "ops": (self.draft.name + ".ops.json", old_ops_bytes),
            "layout": ("新版.layout.json", expected_layout),
        })
        self.assertEqual({p.name for p in out.iterdir()},
                         {self.draft.name, self.draft.name + ".ops.json", "新版.layout.json"})
        layout_obj = json.loads((out / "新版.layout.json").read_text(encoding="utf-8"))
        self.assertEqual(layout_obj["version"], 1)
        self.assertEqual(layout_obj["model"], fingerprint(FROM_DOC))
        self.assertEqual(layout_obj["positions"], {POS_KEY: {"x": 300, "y": 40}})
        self.assertEqual(layout_obj["edgeStyles"], {EDGE_KEY: {"mode": "elbow"}})
        self.assertEqual(snapshot(self.models), old_state, "the source model and its sidecars must stay untouched")
        self.assertEqual(len(fake.calls), 2)
        self.assert_check_call(fake.calls[1], self.draft.name, self.draft.read_bytes(), old_ops_bytes)

    def test_from_respects_structural_layout_compatibility_and_omits_stale_layout(self):
        fake = self.patch_checker()
        old_ops_bytes, old_layout_bytes = self.old_ops.read_bytes(), self.old_layout.read_bytes()
        old_state = snapshot(self.models)

        # Adding an unused declaration changes the fingerprint but leaves every old key valid.
        out1 = self.exports / "reshaped"
        expected_layout = load_cli(LAYOUT).layout_bytes(FROM_RESHAPED_DOC, old_layout_bytes,
                                                        allow_stale_model=True)
        self.assertNotEqual(fingerprint(FROM_RESHAPED_DOC), fingerprint(OLD_DOC))
        preview1 = self.ok(BUILD, self.from_args("preview", self.reshaped, out1))
        self.assertEqual(preview1.get("warnings"), [])
        self.assert_files(preview1, out1, {
            "main": (self.reshaped.name, self.reshaped.read_bytes()),
            "ops": (self.reshaped.name + ".ops.json", old_ops_bytes),
            "layout": ("扩版.layout.json", expected_layout),
        })
        applied1 = self.ok(BUILD, self.from_args("apply", self.reshaped, out1,
                                                 expect=preview1["token"]))
        self.assert_files(applied1, out1, {
            "main": (self.reshaped.name, self.reshaped.read_bytes()),
            "ops": (self.reshaped.name + ".ops.json", old_ops_bytes),
            "layout": ("扩版.layout.json", expected_layout),
        })
        layout1 = json.loads((out1 / "扩版.layout.json").read_text(encoding="utf-8"))
        self.assertEqual(layout1["model"], fingerprint(FROM_RESHAPED_DOC))
        self.assertEqual(layout1["positions"], {POS_KEY: {"x": 300, "y": 40}})
        self.assertEqual(layout1["edgeStyles"], {EDGE_KEY: {"mode": "elbow"}})
        self.assertEqual(layout1["version"], 1)

        # Renaming the module makes the inherited keys stale: omit layout + warning, keep ops.
        out2 = self.exports / "renamed"
        preview2 = self.ok(BUILD, self.from_args("preview", self.broken, out2))
        warnings2 = preview2.get("warnings")
        self.assertIsInstance(warnings2, list)
        self.assertTrue(any("布局" in item for item in warnings2),
                        "stale layout must be omitted with a warning: " + repr(warnings2))
        self.assert_files(preview2, out2, {
            "main": (self.broken.name, self.broken.read_bytes()),
            "ops": (self.broken.name + ".ops.json", old_ops_bytes),
        })
        self.assertFalse(out2.exists())
        applied2 = self.ok(BUILD, self.from_args("apply", self.broken, out2,
                                                 expect=preview2["token"]))
        self.assertEqual({p.name for p in out2.iterdir()},
                         {self.broken.name, self.broken.name + ".ops.json"})
        self.assertTrue(any("布局" in item for item in applied2.get("warnings", [])))
        self.assert_files(applied2, out2, {
            "main": (self.broken.name, self.broken.read_bytes()),
            "ops": (self.broken.name + ".ops.json", old_ops_bytes),
        })

        # Passing the stale old layout explicitly is invalid and must not fall back to omission.
        out3 = self.exports / "explicit-stale"
        self.refused(BUILD, self.from_args("preview", self.broken, out3,
                                           layout=self.old_layout), "布局")
        self.assertFalse(out3.exists())

        # A fresh explicit layout is validated against the new draft and published.
        out4 = self.exports / "explicit-fresh"
        preview4 = self.ok(BUILD, self.from_args("preview", self.broken, out4,
                                                 layout=self.fixed_layout))
        self.assertFalse(any("布局" in w for w in preview4.get("warnings", [])))
        applied4 = self.ok(BUILD, self.from_args("apply", self.broken, out4,
                                                 layout=self.fixed_layout,
                                                 expect=preview4["token"]))
        self.assertIn("layout", {record["role"] for record in applied4["files"]})
        layout4 = json.loads((out4 / "改名.layout.json").read_text(encoding="utf-8"))
        self.assertEqual(layout4["model"], fingerprint(FROM_BROKEN_DOC))
        self.assertEqual(layout4["positions"], {POS_KEY_ALT: {"x": 7, "y": 8}})
        self.assertEqual(layout4["edgeStyles"], {EDGE_KEY_ALT: {"mode": "straight"}})

        # A corrupted old layout is omitted with a warning too (never silently trimmed).
        self.old_layout.write_text(dumps({"version": 1, "model": "sha256:" + "0" * 16,
                                         "positions": {POS_KEY: {"x": 1, "y": 2}},
                                         "edgeStyles": {}}), encoding="utf-8")
        base2 = self.edit_base(self.old)
        out5 = self.exports / "old-layout-bad"
        preview5 = self.ok(BUILD, self.from_args("preview", self.draft, out5, base=base2))
        self.assertTrue(any("布局" in item for item in preview5.get("warnings", [])))
        self.assertEqual({r["role"] for r in preview5["files"]}, {"main", "ops"})
        self.assertEqual(len(fake.calls), 7)
        self.assertEqual(fake.calls[0]["ops"], old_ops_bytes)
        self.assertNotEqual(snapshot(self.models), old_state)  # only our deliberate old-layout edit

    def test_from_rejects_stale_base_binding_and_bad_parameter_pairs(self):
        fake = self.patch_checker()
        # Preview first, then change the old baseline: apply must refuse without creating outputs.
        out = self.exports / "stale"
        token = self.ok(BUILD, self.from_args("preview", self.draft, out))["token"]
        ops_bytes = self.old_ops.read_bytes()
        self.old_ops.write_bytes(ops_bytes + b" ")
        self.refused(BUILD, self.from_args("apply", self.draft, out, expect=token), "base")
        self.assertFalse(out.exists())
        self.old_ops.write_bytes(ops_bytes)
        self.assertEqual(len(fake.calls), 1, "stale baseline must be refused before checking again")

        # Stale preview is refused as well.
        self.old_ops.write_bytes(ops_bytes + b" ")
        self.refused(BUILD, self.from_args("preview", self.draft, self.exports / "stale-preview"), "base")
        self.old_ops.write_bytes(ops_bytes)

        # A base that belongs to another model is refused.
        other = self.root / "其他模型.json"
        other.write_text(dumps(NEW_DOC), encoding="utf-8")
        other_base = self.edit_base(other)
        self.refused(BUILD, build_args("preview", self.draft, self.exports / "other-base",
                                       self.checker, from_model=self.old, base=other_base), "base")
        self.refused(BUILD, build_args("preview", self.draft, self.exports / "wrong-base",
                                       self.checker, from_model=self.old,
                                       base="b1-" + "0" * 64), "base")

        # --from and --base must be supplied together, and --from is only for existing models.
        self.refused(BUILD, build_args("preview", self.draft, self.exports / "no-base",
                                       self.checker, from_model=self.old))
        self.refused(BUILD, build_args("preview", self.draft, self.exports / "no-from",
                                       self.checker, base=self.base))
        self.refused(BUILD, build_args("apply", self.draft, self.exports / "no-base-apply",
                                       self.checker, from_model=self.old, expect="vb1-x"))

        # A bound source model is read-only for build.
        bound_index = self.old.with_name(self.old.name + ".subgraphs.json")
        bound_index.write_text(dumps({"version": 1, "bindings": []}), encoding="utf-8")
        self.refused(BUILD, self.from_args("preview", self.draft, self.exports / "bound-source"), "绑定")
        self.assertFalse((self.exports / "bound-source").exists())
        bound_index.unlink()

        # A draft with its own binding index is refused too.
        draft_index = self.draft.with_name(self.draft.name + ".subgraphs.json")
        draft_index.write_text(dumps({"version": 1, "bindings": []}), encoding="utf-8")
        self.refused(BUILD, self.from_args("preview", self.draft, self.exports / "bound-draft"), "绑定")
        draft_index.unlink()

        # DRAFT may not be the --from original (same file) or a hard link to it.
        self.refused(BUILD, self.from_args("preview", self.old, self.exports / "same-draft"), "同一")
        try:
            hard = self.drafts / "硬链接.json"
            os.link(self.old, hard)
        except (OSError, NotImplementedError):
            hard = None
        if hard is not None:
            self.refused(BUILD, self.from_args("preview", hard, self.exports / "hard-draft"))
        self.assertEqual(len(fake.calls), 1, "refusals must not run the trusted checker")
        self.assertFalse((self.exports / "bound-source").exists())

    def test_from_explicit_ops_replaces_inherited_ops(self):
        fake = self.patch_checker()
        out = self.exports / "new-ops"
        new_ops_bytes = self.new_ops.read_bytes()
        preview = self.ok(BUILD, self.from_args("preview", self.draft, out, ops=self.new_ops))
        self.assertEqual(len(fake.calls), 1)
        self.assert_check_call(fake.calls[0], self.draft.name, self.draft.read_bytes(), new_ops_bytes)
        applied = self.ok(BUILD, self.from_args("apply", self.draft, out, ops=self.new_ops,
                                                expect=preview["token"]))
        ops_out = out / (self.draft.name + ".ops.json")
        self.assertEqual(ops_out.read_bytes(), new_ops_bytes)
        self.assertNotEqual(ops_out.read_bytes(), self.old_ops.read_bytes())
        # Layout was still inherited because only --ops was overridden.
        self.assertTrue((out / "新版.layout.json").is_file())
        self.assertEqual(len(fake.calls), 2)
        self.assert_check_call(fake.calls[1], self.draft.name, self.draft.read_bytes(), new_ops_bytes)



# --------------------------------------------------------------------------- #
# variai_edit.py in-place overwrite: preview TOKEN also binds the checker
# --------------------------------------------------------------------------- #

class EditCheckerBindingTests(OfflineCase):
    """Previewing an overwrite of an old model binds the approved checker path/bytes."""

    def setUp(self):
        super().setUp()
        self.need(EDIT)
        self.model = self.models / "旧模型.json"
        self.model.write_text(dumps(OLD_DOC), encoding="utf-8")
        self.ops = self.models / "旧模型.json.ops.json"
        self.ops.write_text(dumps(OLD_OPS_RAW), encoding="utf-8")
        self.layout = self.models / "旧模型.layout.json"
        self.layout.write_text(dumps(OLD_LAYOUT_RAW), encoding="utf-8")
        self.candidate = self.root / "候选.json"
        self.candidate.write_text(dumps(FROM_DOC), encoding="utf-8")
        self.base = self.edit_base(self.model)

    def preview_argv(self, checker=None):
        return ["preview", str(self.model), "--candidate", str(self.candidate),
                "--checker", str(checker or self.checker), "--base", self.base]

    def apply_argv(self, token, checker=None):
        return ["apply", str(self.model), "--candidate", str(self.candidate),
                "--checker", str(checker or self.checker), "--base", self.base,
                "--expect", token, "--stopped"]

    def backups(self):
        return sorted(p for p in self.root.rglob("*")
                      if p.is_dir() and p.name.startswith(".variai-edit-backup-"))

    def test_edit_apply_refuses_checker_path_and_byte_drift_before_calling_it(self):
        fake = self.patch_checker()
        before = snapshot(self.root)
        preview = self.ok(EDIT, self.preview_argv(), "token")
        token = preview["token"]
        self.assertEqual(len(fake.calls), 1)
        self.assertEqual(snapshot(self.root), before, "preview must not write the old model or its sidecars")
        self.assertEqual(self.backups(), [])
        checker_bytes = self.checker.read_bytes()

        # The same checker bytes behind another path are a different approved checker.
        other_checker = self.root / "VariAI2.exe"
        other_checker.write_bytes(checker_bytes)
        after_clone = snapshot(self.root)
        self.refused(EDIT, self.apply_argv(token, checker=other_checker), "token", "checker")
        self.assertEqual(len(fake.calls), 1, "checker path mismatch must be refused before running check")
        self.assertEqual(snapshot(self.root), after_clone, "refused apply must not write anything")
        self.assertEqual(self.backups(), [], "refused apply must not create a backup")
        other_checker.unlink()

        # Byte drift at the approved checker path invalidates the preview TOKEN too.
        self.checker.write_bytes(checker_bytes + b"!")
        after_drift = snapshot(self.root)
        self.refused(EDIT, self.apply_argv(token), "token", "checker")
        self.assertEqual(len(fake.calls), 1, "checker byte drift must be refused before running check")
        self.assertEqual(snapshot(self.root), after_drift, "refused apply must not write anything")
        self.assertEqual(self.backups(), [], "refused apply must not create a backup")
        self.checker.write_bytes(checker_bytes)
        self.assertEqual(snapshot(self.root), before)

        # Restoring the approved checker keeps the original TOKEN valid.
        applied = self.ok(EDIT, self.apply_argv(token), "backup")
        self.assertEqual(self.model.read_bytes(), self.candidate.read_bytes())
        self.assertTrue(Path(applied["backup"]).is_dir())
        self.assertEqual(len(fake.calls), 2)

    def test_edit_refuses_checker_changed_during_validation(self):
        fake = self.patch_checker()
        checker_bytes = self.checker.read_bytes()
        before = snapshot(self.root)

        def drift():
            self.checker.write_bytes(checker_bytes + b"!")

        # Preview must not mint a TOKEN when its checker changed while it ran.
        fake.on_call = drift
        try:
            data = self.refused_any(EDIT, self.preview_argv(), "checker", "校验程序")
        finally:
            fake.on_call = None
        self.assertEqual(len(fake.calls), 1)
        blob = (data.get("error", "") + " "
                + json.dumps(data.get("issues", []), ensure_ascii=False)).lower()
        self.assertTrue(any(word in blob for word in ("变化", "校验期间", "changed")), msg=blob)
        self.checker.write_bytes(checker_bytes)
        self.assertEqual(snapshot(self.root), before, "refused preview must leave all files untouched")
        self.assertEqual(self.backups(), [])

        # Apply re-runs the checker; a change during that validation must be
        # caught before any backup is created or the model is replaced.
        preview = self.ok(EDIT, self.preview_argv(), "token")
        self.assertEqual(len(fake.calls), 2)
        token = preview["token"]
        fake.on_call = drift
        try:
            data = self.refused_any(EDIT, self.apply_argv(token), "checker", "校验程序")
        finally:
            fake.on_call = None
        self.assertEqual(len(fake.calls), 3, "apply must check once and then refuse")
        blob = (data.get("error", "") + " "
                + json.dumps(data.get("issues", []), ensure_ascii=False)).lower()
        self.assertTrue(any(word in blob for word in ("变化", "校验期间", "changed")), msg=blob)
        self.assertEqual(self.backups(), [], "refused apply must not create a backup")
        self.checker.write_bytes(checker_bytes)
        self.assertEqual(snapshot(self.root), before,
                         "refused apply must not write the model, sidecars or a backup")


# --------------------------------------------------------------------------- #
# variai_graph.py edit: put / delete / rename / solve and plan validation
# --------------------------------------------------------------------------- #

class GraphEditTests(OfflineCase):
    def setUp(self):
        super().setUp()
        self.need(GRAPH)
        self.model = self.models / "阴影模型.json"
        self.model.write_text(dumps(SHADOW_DOC), encoding="utf-8")
        self.base = self.edit_base(self.model)
        self.plans = self.root / "计划"
        self.plans.mkdir()
        self._plan_no = 0

    def write_plan(self, plan):
        self._plan_no += 1
        path = self.plans / ("plan-" + str(self._plan_no) + ".json")
        path.write_text(plan if isinstance(plan, str) else dumps(plan), encoding="utf-8")
        return path

    def edit_argv(self, plan, out, model=None, base=None, plan_path=None):
        return ["edit", str(model or self.model), "--base", str(base or self.base),
                "--plan", str(plan_path or self.write_plan(plan)), "--out", str(out)]

    def edit_ok(self, plan, out, model=None, base=None):
        data = self.ok(GRAPH, self.edit_argv(plan, out, model=model, base=base))
        self.assertEqual(data.get("command"), "edit")
        self.assertEqual(Path(data["out"]).resolve(), Path(out).resolve())
        self.assertEqual(Path(data["candidate"]).resolve(), Path(out).resolve())
        self.assertEqual(data.get("validated"), False)
        raw = Path(out).read_bytes()
        self.assertEqual(data.get("bytes"), len(raw))
        self.assertEqual(data.get("candidate_sha256"), hashlib.sha256(raw).hexdigest())
        self.assertIsInstance(data.get("plan_sha256"), str)
        self.assertIsInstance(data.get("steps"), (int, list))
        self.assertIsInstance(data.get("applied"), list)
        self.assertEqual(data.get("issues"), [])
        self.assertEqual(data.get("warnings"), [])
        self.assertTrue((Path(out).parent).is_dir())
        doc = json.loads(raw.decode("utf-8"))
        return data, doc

    def delete_fixture(self):
        model = self.models / "严格删除模型.json"
        model.write_bytes(dumps(DELETE_DOC).encode("utf-8"))
        return model, self.edit_base(model)

    def test_put_replace_delete_and_scope_defaults(self):
        original = snapshot(self.model)
        # Sequential batch: new variable + new writer, a nested declaration and a replacement.
        out1 = self.exports / "put.json"
        plan1 = [
            {"op": "put", "kind": "variable", "name": "newv",
             "value": {"dtype": "float32", "shape": ["B", "N"]}},
            {"op": "put", "kind": "module", "name": "fresh",
             "value": {"op": "add", "inputs": ["x", "w"], "outputs": ["newv"]}},
            {"op": "put", "kind": "variable", "name": "note",
             "value": {"dtype": "float32", "shape": ["B", "N"]}, "scope": ["block"]},
            {"op": "put", "kind": "variable", "name": "buf",
             "value": {"dtype": "float32", "shape": ["B", "M"]}},
        ]
        data, doc = self.edit_ok(plan1, out1)
        self.assertEqual(doc["version"], 2)
        self.assertEqual(doc["modules"]["fresh"],
                         {"op": "add", "inputs": ["x", "w"], "outputs": ["newv"]})
        self.assertEqual(doc["variables"]["newv"], {"dtype": "float32", "shape": ["B", "N"]})
        self.assertEqual(doc["variables"]["buf"], {"dtype": "float32", "shape": ["B", "M"]})
        self.assertNotIn("note", doc["variables"])
        block = doc["modules"]["block"]
        self.assertEqual(block["variables"]["note"], {"dtype": "float32", "shape": ["B", "N"]})
        self.assertEqual(set(block["variables"]), {"x", "mid", "note"})
        self.assertNotIn("fresh", block["modules"])
        self.assertEqual(len(data["applied"]), 4)
        self.assertEqual(snapshot(self.model), original, "edit must never alter the source model")

        # Whole replacement of an existing module and a pinned variable.
        out2 = self.exports / "replace.json"
        plan2 = [
            {"op": "put", "kind": "module", "name": "sink",
             "value": {"op": "mul", "inputs": ["scaled", "x"], "outputs": ["trash"]}},
            {"op": "put", "kind": "variable", "name": "scaled",
             "value": {"dtype": "float32", "shape": ["B", "N"]}},
        ]
        _, doc2 = self.edit_ok(plan2, out2)
        self.assertEqual(doc2["modules"]["sink"],
                         {"op": "mul", "inputs": ["scaled", "x"], "outputs": ["trash"]})
        self.assertEqual(doc2["variables"]["scaled"], {"dtype": "float32", "shape": ["B", "N"]})

        # Deleting a module and the variable it wrote, plus an unused declaration.
        out3 = self.exports / "delete.json"
        plan3 = [
            {"op": "delete", "kind": "module", "name": "sink"},
            {"op": "delete", "kind": "variable", "name": "trash"},
            {"op": "delete", "kind": "variable", "name": "buf"},
        ]
        _, doc3 = self.edit_ok(plan3, out3)
        self.assertNotIn("sink", doc3["modules"])
        self.assertNotIn("trash", doc3["variables"])
        self.assertNotIn("buf", doc3["variables"])
        self.assertEqual(set(doc3["modules"]), {"scale", "block"})
        self.assertEqual(set(doc3["variables"]), {"x", "w", "scaled", "y"})
        self.assertEqual(snapshot(self.model), original)

    def test_rename_root_variable_does_not_touch_shadowed_child_names(self):
        out = self.exports / "rename-root.json"
        _, doc = self.edit_ok(
            [{"op": "rename", "kind": "variable", "name": "x", "to": "x2"}], out)
        self.assertNotIn("x", doc["variables"])
        self.assertEqual(doc["variables"]["x2"], SHADOW_DOC["variables"]["x"])
        self.assertEqual(doc["modules"]["scale"]["inputs"], ["x2", "w"])
        self.assertEqual(doc["modules"]["sink"]["inputs"], ["scaled", "x2"])
        block = doc["modules"]["block"]
        self.assertEqual(set(block["variables"]), {"x", "mid"})
        self.assertEqual(block["modules"]["seed"]["outputs"], ["x"])
        self.assertEqual(block["modules"]["deep"]["modules"]["twice"]["inputs"], ["x", "x"])
        self.assertEqual(block["modules"]["deep"]["modules"]["mix"]["inputs"], ["k", "x"])
        self.assertEqual(block["modules"]["join"]["inputs"], ["mid", "x"])
        self.assertEqual(block["modules"]["seed"]["inputs"], ["scaled", "w"])

        # Renaming a root subgraph module only changes the module key.
        out2 = self.exports / "rename-module.json"
        _, doc2 = self.edit_ok(
            [{"op": "rename", "kind": "module", "name": "scale", "to": "scale2"}], out2)
        self.assertIn("scale2", doc2["modules"])
        self.assertNotIn("scale", doc2["modules"])
        self.assertEqual(doc2["modules"]["scale2"], SHADOW_DOC["modules"]["scale"])
        self.assertIn("block", doc2["modules"])

    def test_rename_shadowed_variable_updates_only_its_own_subtree(self):
        out = self.exports / "rename-block-x.json"
        _, doc = self.edit_ok(
            [{"op": "rename", "kind": "variable", "name": "x", "to": "x_b", "scope": ["block"]}],
            out)
        self.assertEqual(doc["variables"], SHADOW_DOC["variables"])
        self.assertEqual(doc["modules"]["scale"]["inputs"], ["x", "w"])
        self.assertEqual(doc["modules"]["sink"]["inputs"], ["scaled", "x"])
        block = doc["modules"]["block"]
        self.assertNotIn("x", block["variables"])
        self.assertEqual(block["variables"]["x_b"], SHADOW_DOC["variables"]["x"])
        self.assertEqual(sorted(block["variables"]), ["mid", "x_b"])
        self.assertEqual(block["modules"]["seed"]["outputs"], ["x_b"])
        self.assertEqual(block["modules"]["seed"]["inputs"], ["scaled", "w"])
        deep = block["modules"]["deep"]
        self.assertEqual(deep["modules"]["twice"]["inputs"], ["x_b", "x_b"])
        self.assertEqual(deep["modules"]["mix"]["inputs"], ["k", "x_b"])
        self.assertEqual(block["modules"]["join"]["inputs"], ["mid", "x_b"])
        self.assertEqual(deep["variables"], {"k": {"dtype": "float32", "shape": ["B", "N"]}})

        # Deepest scope rename leaves block's own x alone.
        out2 = self.exports / "rename-deep-k.json"
        _, doc2 = self.edit_ok(
            [{"op": "rename", "kind": "variable", "name": "k", "to": "k2",
              "scope": ["block", "deep"]}], out2)
        deep2 = doc2["modules"]["block"]["modules"]["deep"]
        self.assertEqual(deep2["variables"], {"k2": {"dtype": "float32", "shape": ["B", "N"]}})
        self.assertEqual(deep2["modules"]["twice"]["outputs"], ["k2"])
        self.assertEqual(deep2["modules"]["mix"]["inputs"], ["k2", "x"])
        self.assertEqual(doc2["modules"]["block"]["modules"]["join"]["inputs"], ["mid", "x"])

        # Renaming a nested module keeps every wire intact.
        out3 = self.exports / "rename-nested-module.json"
        _, doc3 = self.edit_ok(
            [{"op": "rename", "kind": "module", "name": "seed", "to": "seed2",
              "scope": ["block"]}], out3)
        block3 = doc3["modules"]["block"]
        self.assertNotIn("seed", block3["modules"])
        self.assertEqual(block3["modules"]["seed2"], SHADOW_DOC["modules"]["block"]["modules"]["seed"])
        self.assertEqual(doc3["modules"]["scale"], SHADOW_DOC["modules"]["scale"])

    def test_rename_refuses_duplicates_and_unintended_capture(self):
        out = self.exports / "must-not-exist.json"
        original = snapshot(self.model)
        cases = [
            ("root variable duplicate", [{"op": "rename", "kind": "variable", "name": "x", "to": "w"}], ("重名",)),
            ("root unused duplicate", [{"op": "rename", "kind": "variable", "name": "buf", "to": "x"}], ("重名",)),
            ("root module duplicate", [{"op": "rename", "kind": "module", "name": "scale", "to": "sink"}], ("重名",)),
            ("block local duplicate", [{"op": "rename", "kind": "variable", "name": "x", "to": "mid",
                                          "scope": ["block"]}], ("重名",)),
            ("capture outer referenced name", [{"op": "rename", "kind": "variable", "name": "x", "to": "w",
                                                  "scope": ["block"]}], ("捕获",)),
            ("capture outer scaled read", [{"op": "rename", "kind": "variable", "name": "x", "to": "scaled",
                                              "scope": ["block"]}], ("捕获",)),
            ("missing variable", [{"op": "rename", "kind": "variable", "name": "ghost", "to": "g2"}], ("不存在",)),
            ("missing module", [{"op": "rename", "kind": "module", "name": "ghost", "to": "g2"}], ("不存在",)),
        ]
        for label, plan, words in cases:
            with self.subTest(case=label):
                argv = self.edit_argv(plan, out)
                self.refused_any(GRAPH, argv, *words)
                self.assertFalse(out.exists())
        self.assertEqual(snapshot(self.model), original)

    def test_solve_flag_only_at_root_and_bad_plans_leave_no_outputs(self):
        out = self.exports / "solved.json"
        _, doc = self.edit_ok([{"op": "solve", "value": True}], out)
        self.assertIs(doc.get("solve"), True)
        self.assertEqual(doc["variables"], SHADOW_DOC["variables"])
        self.assertEqual(doc["modules"], SHADOW_DOC["modules"])

        # solve:false on the already-solved candidate clears the flag (key removed or false).
        solved_base = self.edit_base(out)
        second_dir = self.root / "第二轮"
        second_dir.mkdir()
        out2 = second_dir / "unsolved.json"
        _, doc2 = self.edit_ok([{"op": "solve", "value": False}], out2, model=out, base=solved_base)
        self.assertIsNot(doc2.get("solve"), True)
        self.assertEqual(doc2["variables"], SHADOW_DOC["variables"])

        bad_out = self.exports / "bad-plan.json"
        bad_cases = [
            ("solve in child", [{"op": "solve", "value": True, "scope": ["block"]}], ("solve", "根")),
            ("solve non-bool", [{"op": "solve", "value": 1}], ("solve", "布尔", "value", "参数")),
            ("unknown op", [{"op": "frobnicate"}], ("不支持", "op")),
            ("unknown step field", [{"op": "solve", "value": True, "bogus": 1}], ("未知", "字段")),
            ("scope not array", [{"op": "solve", "value": True, "scope": "block"}],
             ("scope", "数组", "参数", "计划")),
            ("scope missing", [{"op": "put", "kind": "variable", "name": "z",
                                 "value": {"dtype": "float32"}, "scope": ["nope"]}],
             ("不存在", "scope", "子图")),
            ("scope is leaf module", [{"op": "put", "kind": "variable", "name": "z",
                                        "value": {"dtype": "float32"}, "scope": ["scale"]}],
             ("子图", "scope", "不存在")),
            ("delete missing", [{"op": "delete", "kind": "variable", "name": "ghost"}], ("不存在",)),
            ("put bad kind", [{"op": "put", "kind": "widget", "name": "z", "value": {}}],
             ("kind", "参数", "计划")),
            ("put bad value", [{"op": "put", "kind": "variable", "name": "z", "value": 3}],
             ("value", "对象", "参数", "计划")),
            ("group empty members", [{"op": "group", "name": "B", "members": []}],
             ("members", "成员")),
            ("group name clash", [{"op": "group", "name": "scale", "members": ["sink"]}], ("重名",)),
            ("group missing member", [{"op": "group", "name": "B", "members": ["scale", "ghost"]}],
             ("不存在", "成员")),
            ("release missing", [{"op": "release", "name": "Nope"}], ("不存在",)),
            ("release leaf", [{"op": "release", "name": "scale"}], ("子图", "不存在", "scope")),
        ]
        for label, plan, words in bad_cases:
            with self.subTest(case=label):
                self.refused_any(GRAPH, self.edit_argv(plan, bad_out), *words)
                self.assertFalse(bad_out.exists())
        raw_cases = [
            ("not an array", '{"op": "solve", "value": true}', ("计划", "数组")),
            ("invalid JSON", "[", ("JSON", "计划")),
            ("duplicate key", '[{"op": "solve", "value": true, "value": false}]', ("重复",)),
            ("non-finite", '[{"op": "put", "kind": "variable", "name": "z", '
                           '"value": {"dtype": "float32", "shape": [NaN]}}]', ("非有限",)),
        ]
        for label, text, words in raw_cases:
            with self.subTest(raw=label):
                self.refused_any(GRAPH, self.edit_argv(text, bad_out), *words)
                self.assertFalse(bad_out.exists())
        self.assertEqual(sorted(p.name for p in self.exports.iterdir()), ["solved.json"])
        self.assertEqual(sorted(p.name for p in second_dir.iterdir()), ["unsolved.json"])
        self.assertEqual(json.loads(self.model.read_text(encoding="utf-8")), SHADOW_DOC)

    def test_base_conflicts_binding_and_output_path_rules(self):
        original = snapshot(self.model)
        original_main = self.model.read_bytes()
        exports_before = snapshot(self.exports)
        plan = [{"op": "solve", "value": True}]
        plan_file = self.write_plan(plan)

        def argv_for(out, base=None, model=None, plan_path=None):
            return ["edit", str(model or self.model), "--base", str(base if base is not None else self.base),
                    "--plan", str(plan_path or plan_file), "--out", str(out)]

        self.refused_any(GRAPH, argv_for(self.exports / "wrong-base.json", base="b1-" + "0" * 64),
                         "base", "基线")
        # A stale BASE after the source bytes changed is refused.
        self.model.write_bytes(self.model.read_bytes() + b" ")
        try:
            self.refused_any(GRAPH, argv_for(self.exports / "stale.json"), "base", "基线")
        finally:
            self.model.write_bytes(original_main)
        self.assertEqual(snapshot(self.model), original)

        # Missing / unreadable plan.
        missing_plan = self.plans / "missing-plan.json"
        self.refused_any(GRAPH, argv_for(self.exports / "no-plan.json", plan_path=missing_plan),
                         "计划", "不存在", "读取")
        self.refused(GRAPH, ["edit", str(self.model), "--base", self.base,
                             "--plan", str(plan_file)])

        # Output path rules: never overwrite, stay outside the source directory,
        # never write sidecar targets or backup directories.
        existing = self.exports / "already.json"
        existing.write_text("keep", encoding="utf-8")
        self.refused_any(GRAPH, argv_for(existing), "存在", "覆盖")
        self.assertEqual(existing.read_text(encoding="utf-8"), "keep")
        existing.unlink()

        self.refused_any(GRAPH, argv_for(self.models / "new.json"), "源目录")
        self.assertFalse((self.models / "new.json").exists())
        self.refused_any(GRAPH, argv_for(self.exports / "candidate.txt"), "json", "JSON")
        self.refused_any(GRAPH, argv_for(self.exports / "missing-parent" / "c.json"),
                         "父目录", "不存在")
        backup_dir = self.root / ".variai-edit-backup-test"
        backup_dir.mkdir()
        self.refused_any(GRAPH, argv_for(backup_dir / "c.json"), "备份", "backup")
        self.refused_any(GRAPH, argv_for(self.exports / "x.ops.json"), "伴随", "侧车", "json")

        # A bound model is read-only for edit, while map still reads it.
        index = self.model.with_name(self.model.name + ".subgraphs.json")
        index.write_text(dumps({"version": 1, "bindings": []}), encoding="utf-8")
        try:
            bound_base = self.edit_base(self.model)
            self.refused_any(GRAPH, argv_for(self.exports / "bound.json", base=bound_base),
                             "绑定", "子图")
            self.assertFalse((self.exports / "bound.json").exists())
            mapped = self.ok(GRAPH, ["map", str(self.model)])
            self.assertIs(mapped.get("bound"), True)
            self.assertIs(mapped.get("read_only"), True)
            self.assertTrue(mapped.get("scopes"))
        finally:
            index.unlink()

        self.assertEqual(snapshot(self.exports), exports_before,
                         "failed edits must not leave candidate files behind")
        self.assertEqual(snapshot(self.model), original)

    def test_unicode_model_map_and_rename(self):
        model = self.models / "中文模型.json"
        model.write_text(dumps(UNICODE_DOC), encoding="utf-8")
        base = self.edit_base(model)
        mapped = self.ok(GRAPH, ["map", str(model)])
        self.assertEqual(mapped["base"], base)
        text = json.dumps(mapped, ensure_ascii=False)
        for name in ("输入", "权重", "输出", "融合"):
            self.assertIn(name, text)
        out = self.exports / "重命名结果.json"
        _, doc = self.edit_ok(
            [{"op": "rename", "kind": "variable", "name": "输入", "to": "数据"}], out,
            model=model, base=base)
        self.assertEqual(set(doc["variables"]), {"数据", "权重", "输出"})
        self.assertEqual(doc["modules"]["融合"],
                         {"op": "add", "inputs": ["数据", "权重"], "outputs": ["输出"]})
        again = self.ok(GRAPH, ["map", str(out)])
        raw = json.dumps(again, ensure_ascii=False)
        self.assertIn("modules.融合.inputs[0]", raw)
        self.assertEqual(json.loads(model.read_text(encoding="utf-8")), UNICODE_DOC)

    def test_rename_refuses_reverse_capture_into_descendant_private_name(self):
        for label, doc in (("direct", REVERSE_CAPTURE_DOC), ("nested", REVERSE_CAPTURE_DEEP_DOC)):
            with self.subTest(case=label):
                model = self.models / ("反向捕获-" + label + ".json")
                model.write_bytes(dumps(doc).encode("utf-8"))
                base = self.edit_base(model)
                mapped = self.ok(GRAPH, ["map", str(model)])
                block = next(s for s in mapped["scopes"] if s["path"] == ["block"])
                self.assertEqual(block["variables"]["t"]["scope"], ["block"])
                self.assertIn("t", block["variables"], "block owns the private t")
                self.assertIn("x", {item["name"] for item in block["captures"]},
                              "block/descendants reference the outer x")
                self.assertTrue(any(wire["variable"] == "x" and wire["kind"] == "read"
                                    and wire["modulePath"][0] == "block" for wire in mapped["wires"]),
                                "fixture must read outer x from inside block")
                out = self.exports / ("reverse-capture-" + label + ".json")
                self.refused_any(GRAPH, self.edit_argv(
                    [{"op": "rename", "kind": "variable", "name": "x", "to": "t"}],
                    out, model=model, base=base),
                    "捕获", "反向", "阴影", "shadow")
                self.assertFalse(out.exists(), "a reverse-capturing rename must not produce a candidate")
                self.assertEqual(json.loads(model.read_text(encoding="utf-8")), doc)
                self.assertEqual(list(self.exports.glob("reverse-capture-" + label + "*.json")), [])

    def test_rename_allows_shadowing_when_no_outer_reference_would_be_captured(self):
        model = self.models / "反向捕获-对照.json"
        model.write_bytes(dumps(REVERSE_CAPTURE_CONTROL_DOC).encode("utf-8"))
        base = self.edit_base(model)
        out = self.exports / "reverse-capture-control.json"
        _, doc = self.edit_ok(
            [{"op": "rename", "kind": "variable", "name": "x", "to": "t"}], out,
            model=model, base=base)
        self.assertEqual(set(doc["variables"]), {"t", "w", "z", "y"})
        self.assertEqual(doc["variables"]["t"], REVERSE_CAPTURE_CONTROL_DOC["variables"]["x"])
        self.assertEqual(doc["modules"]["scale"],
                         {"op": "mul", "inputs": ["t", "w"], "outputs": ["z"]})
        # block's private t and every use that already resolves to it are untouched.
        self.assertEqual(doc["modules"]["block"], REVERSE_CAPTURE_CONTROL_DOC["modules"]["block"])
        mapped = self.ok(GRAPH, ["map", str(out)])
        block = next(s for s in mapped["scopes"] if s["path"] == ["block"])
        self.assertEqual(block["shadowed"].get("t"), [[]],
                         "private t now shadows the renamed root t")
        self.assertEqual({item["name"] for item in block["captures"]}, {"w", "y"},
                         "no reference to root t is captured from inside block")
        self.assertEqual(set(block["boundary"]["inputs"]), {"w"})
        self.assertEqual(set(block["boundary"]["outputs"]), {"y"})

    def test_delete_selection_single_leaf_subgraph_and_variable(self):
        model, base = self.delete_fixture()
        original = snapshot(model)

        # Omitted scope means root. Removing a leaf keeps its output variable,
        # the downstream reader and the nested block exactly as written.
        out = self.exports / "delete-leaf.json"
        leaf = [{"kind": "module", "name": "scale"}]
        data, doc = self.edit_ok(
            [{"op": "delete_selection", "items": leaf}], out, model=model, base=base)
        expected = copy_doc(DELETE_DOC)
        del expected["modules"]["scale"]
        self.assertEqual(doc, expected)
        self.assertEqual(doc["modules"]["sink"]["inputs"], ["scaled", "x"])
        self.assertEqual(doc["variables"], DELETE_DOC["variables"])
        self.assertEqual(data["applied"],
                         [{"op": "delete_selection", "scope": [], "items": leaf}])
        self.assertEqual(data["steps"], 1)
        self.assertIs(data.get("structure_changed"), True)

        # A variable-only delete leaves same-named module "scale" alone and is
        # not a structure change.
        out = self.exports / "delete-same-name-variable.json"
        data, doc = self.edit_ok(
            [{"op": "delete_selection", "scope": [],
              "items": [{"kind": "variable", "name": "scale"}]}],
            out, model=model, base=base)
        self.assertEqual(set(doc["variables"]), set(DELETE_DOC["variables"]) - {"scale"})
        self.assertEqual(doc["modules"], DELETE_DOC["modules"])
        self.assertIs(data.get("structure_changed"), False)

        # A subgraph is always removed as its whole tree; root declarations stay.
        out = self.exports / "delete-subgraph.json"
        data, doc = self.edit_ok(
            [{"op": "delete_selection", "items": [{"kind": "subgraph", "name": "block"}]}],
            out, model=model, base=base)
        expected = copy_doc(DELETE_DOC)
        del expected["modules"]["block"]
        self.assertEqual(doc, expected)
        self.assertIs(data.get("structure_changed"), True)

        # The same name may be selected once as a module and once as a variable.
        out = self.exports / "delete-both-same-name.json"
        both = [{"kind": "module", "name": "scale"},
                {"kind": "variable", "name": "scale"}]
        data, doc = self.edit_ok(
            [{"op": "delete_selection", "items": both}], out, model=model, base=base)
        expected = copy_doc(DELETE_DOC)
        del expected["variables"]["scale"]
        del expected["modules"]["scale"]
        self.assertEqual(doc, expected)
        self.assertEqual(data["applied"][0]["items"], both)

        # Deleting a custom-op leaf never edits or removes its registered operator
        # sidecar, and the candidate only drops the selected module.
        custom_doc = copy_doc(DELETE_DOC)
        custom_doc["variables"]["tail_out"] = {"dtype": "float32", "shape": ["B", "N"]}
        custom_doc["modules"]["rowtail"] = {"op": "RowTail", "inputs": ["x"],
                                            "outputs": ["tail_out"]}
        custom_model = self.models / "带算子删除模型.json"
        custom_model.write_text(dumps(custom_doc), encoding="utf-8")
        ops_file = self.models / "带算子删除模型.json.ops.json"
        ops_bytes = dumps({"version": 1, "ops": [
            {"name": "RowTail", "source": "def RowTail(x):\n    return x\n"}]}).encode("utf-8")
        ops_file.write_bytes(ops_bytes)
        custom_base = self.edit_base(custom_model)
        out = self.exports / "delete-custom-op.json"
        _, doc = self.edit_ok(
            [{"op": "delete_selection", "items": [{"kind": "module", "name": "rowtail"}]}],
            out, model=custom_model, base=custom_base)
        expected = copy_doc(custom_doc)
        del expected["modules"]["rowtail"]
        self.assertEqual(doc, expected)
        self.assertNotIn("RowTail", json.dumps(doc, ensure_ascii=False))
        self.assertEqual(ops_file.read_bytes(), ops_bytes)
        self.assertEqual(custom_model.read_text(encoding="utf-8"), dumps(custom_doc))
        self.assertEqual(snapshot(model), original)

    def test_delete_selection_batch_removes_modules_first_and_is_order_independent(self):
        model, base = self.delete_fixture()
        original = snapshot(model)
        items_a = [
            {"kind": "variable", "name": "scaled"},
            {"kind": "module", "name": "scale"},
            {"kind": "module", "name": "sink"},
            {"kind": "subgraph", "name": "block"},
        ]
        items_b = list(reversed(items_a))
        out_a = self.exports / "delete-batch-a.json"
        out_b = self.exports / "delete-batch-b.json"
        data_a, doc_a = self.edit_ok(
            [{"op": "delete_selection", "scope": [], "items": items_a}], out_a,
            model=model, base=base)
        data_b, doc_b = self.edit_ok(
            [{"op": "delete_selection", "items": items_b}], out_b, model=model, base=base)
        self.assertEqual(doc_a, doc_b)
        expected = copy_doc(DELETE_DOC)
        del expected["variables"]["scaled"]
        del expected["modules"]["scale"]
        del expected["modules"]["sink"]
        del expected["modules"]["block"]
        self.assertEqual(doc_a, expected)
        # Unselected declarations and the unrelated tail chain remain, even
        # though selected nodes used to write y and trash.
        self.assertEqual(set(doc_a["variables"]),
                         {"x", "w", "y", "trash", "buf", "scale", "unused"})
        self.assertEqual(set(doc_a["modules"]), {"tail"})
        self.assertEqual(doc_a["modules"]["tail"], DELETE_DOC["modules"]["tail"])
        self.assertEqual(data_a["applied"][0]["items"], items_a)
        self.assertEqual(data_b["applied"][0]["items"], items_b)
        self.assertEqual(data_a["applied"][0]["scope"], [])
        self.assertIs(data_a.get("structure_changed"), True)
        self.assertEqual(snapshot(model), original)

    def test_delete_selection_respects_shadowing_and_outer_fallback(self):
        model, base = self.delete_fixture()
        original = snapshot(model)

        # block's private x still has local readers/writers: it must be refused
        # even though deleting it would fall back to the outer x.
        out = self.exports / "delete-shadow-refused.json"
        data = self.refused_any(GRAPH, self.edit_argv(
            [{"op": "delete_selection", "scope": ["block"],
              "items": [{"kind": "variable", "name": "x"}]}], out, model=model, base=base),
            "x", "引用")
        self.assertIn("计划第 1 步", data["error"])
        self.assertFalse(out.exists())

        # Selecting the local writer and every local reader deletes block's x
        # only; the outer x and the other layers are untouched.
        out = self.exports / "delete-block-x.json"
        local = [
            {"kind": "variable", "name": "x"},
            {"kind": "module", "name": "seed"},
            {"kind": "subgraph", "name": "deep"},
            {"kind": "module", "name": "join"},
        ]
        _, doc = self.edit_ok(
            [{"op": "delete_selection", "scope": ["block"], "items": local}], out,
            model=model, base=base)
        expected = copy_doc(DELETE_DOC)
        del expected["modules"]["block"]["variables"]["x"]
        expected["modules"]["block"]["modules"] = {}
        self.assertEqual(doc, expected)
        self.assertEqual(doc["variables"], DELETE_DOC["variables"])
        self.assertIn("x", doc["variables"])

        # Deleting the outer x only needs its own layer's writer/readers gone;
        # references to block's shadowing x are a different variable.
        out = self.exports / "delete-root-x.json"
        root = [
            {"kind": "variable", "name": "x"},
            {"kind": "module", "name": "scale"},
            {"kind": "module", "name": "sink"},
        ]
        _, doc = self.edit_ok(
            [{"op": "delete_selection", "items": root}], out, model=model, base=base)
        expected = copy_doc(DELETE_DOC)
        del expected["variables"]["x"]
        del expected["modules"]["scale"]
        del expected["modules"]["sink"]
        self.assertEqual(doc, expected)
        self.assertEqual(doc["modules"]["block"], DELETE_DOC["modules"]["block"])

        # The same rules apply two scopes deep: remove deep's local k together
        # with its writer/reader, leaving the enclosing block and root alone.
        out = self.exports / "delete-deep-k.json"
        deep = [
            {"kind": "variable", "name": "k"},
            {"kind": "module", "name": "twice"},
            {"kind": "module", "name": "mix"},
        ]
        _, doc = self.edit_ok(
            [{"op": "delete_selection", "scope": ["block", "deep"], "items": deep}], out,
            model=model, base=base)
        expected = copy_doc(DELETE_DOC)
        expected["modules"]["block"]["modules"]["deep"] = {"variables": {}, "modules": {}}
        self.assertEqual(doc, expected)

        # A child scope cannot select an outer declaration or module.
        out = self.exports / "delete-outer-variable.json"
        self.refused_any(GRAPH, self.edit_argv(
            [{"op": "delete_selection", "scope": ["block"],
              "items": [{"kind": "variable", "name": "w"}]}], out, model=model, base=base),
            "w", "外层", "本地", "作用域", "不存在")
        self.assertFalse(out.exists())
        out = self.exports / "delete-outer-module.json"
        self.refused_any(GRAPH, self.edit_argv(
            [{"op": "delete_selection", "scope": ["block"],
              "items": [{"kind": "module", "name": "scale"}]}], out, model=model, base=base),
            "scale", "作用域", "不存在", "当前")
        self.assertFalse(out.exists())
        self.assertEqual(snapshot(model), original)

    def test_delete_selection_refuses_references_and_bad_items_atomically(self):
        model, base = self.delete_fixture()
        original = snapshot(model)
        exports_before = snapshot(self.exports)

        def one(kind, name):
            return [{"kind": kind, "name": name}]

        def step(items, **extra):
            return dict({"op": "delete_selection", "items": items}, **extra)

        cases = [
            ("read variable", [step(one("variable", "w"))], ("w", "引用")),
            ("write variable", [step(one("variable", "buf"))], ("buf", "引用")),
            ("descendant writer", [step(one("variable", "y"))], ("y", "引用")),
            ("descendant reader", [step(one("variable", "scaled"))], ("scaled", "引用")),
            ("shadowed local variable",
             [step(one("variable", "x"), scope=["block"])], ("x", "引用")),
            ("one blocked variable blocks whole step",
             [step(one("variable", "unused") + one("variable", "w"))], ("w", "引用")),
            ("blocked variable blocks selected modules too",
             [step(one("module", "scale") + one("variable", "w"))], ("w", "引用")),
            ("outer variable",
             [step(one("variable", "w"), scope=["block"])],
             ("w", "外层", "本地", "作用域", "不存在")),
            ("outer module",
             [step(one("module", "scale"), scope=["block"])],
             ("scale", "作用域", "不存在", "当前")),
            ("nested variable from root", [step(one("variable", "k"))],
             ("k", "不存在", "作用域")),
            ("nested module from root", [step(one("module", "seed"))],
             ("seed", "不存在", "作用域")),
            ("module kind on subgraph", [step(one("module", "block"))],
             ("block", "子图")),
            ("subgraph kind on leaf", [step(one("subgraph", "scale"))],
             ("scale", "子图", "模块")),
            ("variable kind on module", [step(one("variable", "sink"))],
             ("sink", "不存在", "变量")),
            ("module kind on variable", [step(one("module", "scaled"))],
             ("scaled", "不存在", "模块")),
            ("unknown kind", [step([{"kind": "port", "name": "scale"}])],
             ("port", "kind", "类型")),
            ("empty items", [step([])], ("items", "至少", "空")),
            ("missing items", [{"op": "delete_selection"}], ("items", "缺少")),
            ("items not array",
             [{"op": "delete_selection", "items": {"kind": "module", "name": "scale"}}],
             ("items", "数组")),
            ("item not object", [step(["scale"])], ("对象",)),
            ("missing item kind", [step([{"name": "unused"}])],
             ("kind", "缺少", "类型")),
            ("missing item name", [step([{"kind": "module"}])],
             ("name", "缺少", "名称")),
            ("non-string item name", [step([{"kind": "module", "name": 7}])],
             ("name", "名称", "字符串")),
            ("unknown item field",
             [step([{"kind": "module", "name": "scale", "path": []}])],
             ("未知", "字段", "path")),
            ("unknown step field", [dict(step(one("variable", "unused")), bogus=1)],
             ("未知", "字段", "bogus")),
            ("legacy fields on new op",
             [{"op": "delete_selection", "kind": "module", "name": "scale",
               "items": one("module", "scale")}], ("未知", "字段", "kind")),
            ("duplicate module",
             [step(one("module", "scale") + one("module", "scale"))],
             ("重复", "scale")),
            ("duplicate variable",
             [step(one("variable", "unused") + one("variable", "unused"))],
             ("重复", "unused")),
            ("missing module", [step(one("module", "ghost"))], ("ghost", "不存在")),
            ("missing variable", [step(one("variable", "ghost"))], ("ghost", "不存在")),
            ("missing subgraph", [step(one("subgraph", "ghost"))], ("ghost", "不存在")),
            ("scope not array", [step(one("module", "scale"), scope="block")],
             ("scope", "数组")),
            ("missing scope", [step(one("module", "scale"), scope=["nope"])],
             ("scope", "不存在", "nope")),
            ("scope is leaf", [step(one("module", "sink"), scope=["scale"])],
             ("scope", "子图", "scale")),
        ]
        for position, (label, plan, words) in enumerate(cases):
            with self.subTest(case=label):
                out = self.exports / ("bad-%02d.json" % position)
                data = self.refused_any(
                    GRAPH, self.edit_argv(plan, out, model=model, base=base), *words)
                self.assertTrue(data["error"].startswith("计划第 1 步: "), data["error"])
                self.assertEqual(data["issues"][0].get("path"), "plan[0]")
                self.assertFalse(out.exists(),
                                 "refused delete_selection must not write a candidate")
        self.assertEqual(snapshot(self.exports), exports_before)
        self.assertEqual(snapshot(model), original)

    def test_delete_selection_failure_is_atomic_and_legacy_delete_unchanged(self):
        model, base = self.delete_fixture()
        original = snapshot(model)
        exports_before = snapshot(self.exports)

        # A valid first step followed by a refused strict step must leave no
        # candidate at all (not a half-applied model).
        out = self.exports / "partial.json"
        plan = [
            {"op": "delete_selection", "items": [{"kind": "module", "name": "scale"}]},
            {"op": "delete_selection", "items": [{"kind": "variable", "name": "scaled"}]},
        ]
        data = self.refused(GRAPH, self.edit_argv(plan, out, model=model, base=base))
        self.assertIn("计划第 2 步", data["error"])
        self.assertEqual(data["issues"][0].get("path"), "plan[1]")
        self.assertTrue(any("scaled" in str(item.get("message", ""))
                            for item in data["issues"]))
        self.assertFalse(out.exists())
        self.assertEqual(snapshot(self.exports), exports_before)
        self.assertEqual(snapshot(model), original)

        # An occupied --out is still refused and keeps its bytes.
        occupied = self.exports / "occupied.json"
        occupied.write_text("keep", encoding="utf-8")
        self.refused_any(GRAPH, self.edit_argv(
            [{"op": "delete_selection", "items": [{"kind": "variable", "name": "unused"}]}],
            occupied, model=model, base=base), "存在", "覆盖")
        self.assertEqual(occupied.read_text(encoding="utf-8"), "keep")
        occupied.unlink()

        # Legacy delete keeps its permissive behaviour: a referenced variable is
        # still removed with warnings instead of blocking, and the candidate is
        # only an unvalidated proposal.
        legacy_out = self.exports / "legacy-variable.json"
        data = self.ok(GRAPH, self.edit_argv(
            [{"op": "delete", "kind": "variable", "name": "w"}], legacy_out,
            model=model, base=base))
        self.assertIs(data.get("validated"), False)
        self.assertFalse(data.get("structure_ok"))
        joined = " ".join(str(warning) for warning in data.get("warnings", []))
        self.assertIn("w", joined)
        self.assertIn("引用", joined)
        doc = json.loads(legacy_out.read_text(encoding="utf-8"))
        self.assertNotIn("w", doc["variables"])
        self.assertEqual(doc["modules"]["scale"], DELETE_DOC["modules"]["scale"])
        self.assertEqual(doc["modules"]["tail"], DELETE_DOC["modules"]["tail"])

        # Legacy delete of a leaf module is unchanged as well (variables stay).
        legacy_leaf = self.exports / "legacy-leaf.json"
        data = self.ok(GRAPH, self.edit_argv(
            [{"op": "delete", "kind": "module", "name": "scale"}], legacy_leaf,
            model=model, base=base))
        self.assertIs(data.get("validated"), False)
        doc = json.loads(legacy_leaf.read_text(encoding="utf-8"))
        self.assertEqual(set(doc["modules"]), {"sink", "tail", "block"})
        self.assertEqual(doc["variables"], DELETE_DOC["variables"])
        self.assertEqual(snapshot(model), original)

    @staticmethod
    def _scope(mapped, path):
        for scope in mapped.get("scopes", []):
            if scope.get("path") == list(path):
                return scope
        return None




# --------------------------------------------------------------------------- #
# variai_graph.py edit: group / release refactoring
# --------------------------------------------------------------------------- #

class GroupReleaseTests(OfflineCase):
    def setUp(self):
        super().setUp()
        self.need(GRAPH)
        self.plans = self.root / "计划"
        self.plans.mkdir()
        self.stage = self.root / "暂存"
        self.stage.mkdir()
        self._plan_no = 0
        self.chain = self.models / "链.json"
        self.chain.write_text(dumps(CHAIN_DOC), encoding="utf-8")
        self.blocked = self.models / "外引.json"
        self.blocked.write_text(dumps(GROUP_BLOCKED_DOC), encoding="utf-8")
        self.nested = self.models / "嵌套.json"
        self.nested.write_text(dumps(NESTED_GROUP_DOC), encoding="utf-8")
        self.release = self.models / "拆层.json"
        self.release.write_text(dumps(RELEASE_DOC), encoding="utf-8")
        self.release_multi = self.models / "多层避让.json"
        self.release_multi.write_text(dumps(RELEASE_MULTI_DOC), encoding="utf-8")
        self.release_nested = self.models / "保留后代.json"
        self.release_nested.write_text(dumps(RELEASE_NESTED_DOC), encoding="utf-8")

    def write_plan(self, plan):
        self._plan_no += 1
        path = self.plans / ("plan-" + str(self._plan_no) + ".json")
        path.write_text(plan if isinstance(plan, str) else dumps(plan), encoding="utf-8")
        return path

    def edit(self, model, plan, out):
        base = self.edit_base(model)
        return ["edit", str(model), "--base", base,
                "--plan", str(self.write_plan(plan)), "--out", str(out)]

    def edit_ok(self, model, plan, out):
        data = self.ok(GRAPH, self.edit(model, plan, out))
        self.assertEqual(Path(data["out"]).resolve(), Path(out).resolve())
        self.assertIs(data.get("validated"), False)
        self.assertIs(data.get("ok"), True)
        return data, json.loads(Path(out).read_text(encoding="utf-8"))

    def test_group_packages_members_and_private_variables(self):
        source_before = snapshot(self.chain)
        grouped = self.stage / "grouped.json"
        data, doc = self.edit_ok(self.chain, [
            {"op": "group", "name": "Block", "members": ["first", "second"], "private": ["mid"]},
        ], grouped)
        self.assertEqual(set(doc["variables"]), {"x", "w", "y", "tail"},
                         "mid must migrate out of the parent variables table")
        self.assertNotIn("mid", doc["variables"])
        self.assertEqual(set(doc["modules"]), {"Block", "after"})
        block = doc["modules"]["Block"]
        self.assertNotIn("op", block)
        self.assertEqual(set(block), {"variables", "modules"})
        self.assertEqual(block["variables"], {"mid": CHAIN_DOC["variables"]["mid"]})
        self.assertEqual(block["modules"], {
            "first": CHAIN_DOC["modules"]["first"],
            "second": CHAIN_DOC["modules"]["second"],
        })
        self.assertEqual(doc["modules"]["after"], CHAIN_DOC["modules"]["after"])
        self.assertEqual(len(data["applied"]), 1)
        self.assertEqual(snapshot(self.chain), source_before)

        # Releasing the grouped subgraph restores the original wiring exactly.
        released = self.exports / "released-roundtrip.json"
        _, restored = self.edit_ok(grouped, [{"op": "release", "name": "Block"}], released)
        self.assertEqual(restored, CHAIN_DOC)

    def test_group_inside_a_nested_scope_and_nested_release_roundtrip(self):
        source_before = snapshot(self.nested)
        grouped = self.stage / "nested-grouped.json"
        _, doc = self.edit_ok(self.nested, [
            {"op": "group", "name": "Block", "members": ["first", "second"],
             "private": ["mid"], "scope": ["outer"]},
        ], grouped)
        self.assertEqual(doc["variables"], NESTED_GROUP_DOC["variables"])
        outer = doc["modules"]["outer"]
        self.assertEqual(outer["variables"], {})
        self.assertEqual(set(outer["modules"]), {"Block"})
        block = outer["modules"]["Block"]
        self.assertEqual(block["variables"], {"mid": NESTED_GROUP_DOC["modules"]["outer"]["variables"]["mid"]})
        self.assertEqual(block["modules"], NESTED_GROUP_DOC["modules"]["outer"]["modules"])
        self.assertEqual(snapshot(self.nested), source_before)

        released = self.exports / "nested-released.json"
        _, restored = self.edit_ok(grouped, [
            {"op": "release", "name": "Block", "scope": ["outer"]},
        ], released)
        self.assertEqual(restored, NESTED_GROUP_DOC)

    def test_group_refuses_boundary_leaks_duplicates_and_bad_members(self):
        original = snapshot(self.blocked)
        out = self.exports / "must-not-exist.json"
        # A non-member module (peek) still reads mid, so mid cannot become private.
        self.refused_any(GRAPH, self.edit(self.blocked, [
            {"op": "group", "name": "Block", "members": ["first", "second"], "private": ["mid"]},
        ], out), "边界", "外部", "私有", "引用")
        self.assertFalse(out.exists())

        chain_before = snapshot(self.chain)
        cases = [
            ("name clashes with member", [{"op": "group", "name": "first", "members": ["first", "second"]}],
             ("重名",)),
            ("name clashes with other module", [{"op": "group", "name": "after", "members": ["first", "second"]}],
             ("重名",)),
            ("missing member", [{"op": "group", "name": "B", "members": ["first", "ghost"]}],
             ("不存在", "成员")),
            ("empty members", [{"op": "group", "name": "B", "members": []}],
             ("members", "成员")),
            ("members not array", [{"op": "group", "name": "B", "members": "first"}],
             ("members", "成员", "数组", "参数", "计划")),
            ("private missing", [{"op": "group", "name": "B", "members": ["first", "second"],
                                   "private": ["ghost"]}], ("不存在", "私有", "private", "声明")),
            # after (outside the group) reads y, so y cannot be moved inside.
            ("private boundary read outside", [{"op": "group", "name": "B", "members": ["first", "second"],
                                                 "private": ["mid", "y"]}],
             ("边界", "外部", "私有", "引用")),
            ("group missing scope", [{"op": "group", "name": "B", "members": ["first"],
                                       "scope": ["nope"]}], ("不存在", "scope", "子图")),
        ]
        for label, plan, words in cases:
            with self.subTest(case=label):
                self.refused_any(GRAPH, self.edit(self.chain, plan, out), *words)
                self.assertFalse(out.exists())
        self.assertEqual(snapshot(self.blocked), original)
        self.assertEqual(snapshot(self.chain), chain_before)

    def test_release_avoids_name_conflicts_and_rewrites_moved_references(self):
        source_before = snapshot(self.release)
        out = self.exports / "released-conflicts.json"
        _, doc = self.edit_ok(self.release, [{"op": "release", "name": "Block"}], out)
        self.assertNotIn("Block", doc["modules"])
        self.assertEqual(set(doc["modules"]), {"outside", "second", "first", "second_2"})
        self.assertEqual(set(doc["variables"]), {"x", "w", "mid", "mid_2", "y", "z"})
        self.assertEqual(doc["variables"]["mid"], RELEASE_DOC["variables"]["mid"])
        self.assertEqual(doc["variables"]["mid_2"], RELEASE_DOC["modules"]["Block"]["variables"]["mid"])
        # Unrelated pre-existing names stay untouched.
        self.assertEqual(doc["modules"]["outside"], RELEASE_DOC["modules"]["outside"])
        self.assertEqual(doc["modules"]["second"], RELEASE_DOC["modules"]["second"])
        # Moved modules keep their bodies but point at the renamed private variable.
        self.assertEqual(doc["modules"]["first"],
                         {"op": "mul", "inputs": ["x", "w"], "outputs": ["mid_2"]})
        self.assertEqual(doc["modules"]["second_2"],
                         {"op": "add", "inputs": ["mid_2", "w"], "outputs": ["z"]})
        self.assertEqual(snapshot(self.release), source_before)

        # When name_2 is already taken, the next free suffix is used.
        out2 = self.exports / "released-multi.json"
        _, doc2 = self.edit_ok(self.release_multi, [{"op": "release", "name": "Block"}], out2)
        self.assertNotIn("Block", doc2["modules"])
        self.assertEqual(set(doc2["modules"]),
                         {"outside", "second", "second_2", "first", "second_3"})
        self.assertIn("mid_2", doc2["variables"])
        self.assertIn("mid_3", doc2["variables"])
        self.assertNotIn("mid_4", doc2["variables"])
        self.assertEqual(doc2["modules"]["first"]["outputs"], ["mid_3"])
        self.assertEqual(doc2["modules"]["second_3"],
                         {"op": "add", "inputs": ["mid_3", "w"], "outputs": ["z"]})
        self.assertEqual(doc2["modules"]["second"], RELEASE_MULTI_DOC["modules"]["second"])
        self.assertEqual(doc2["modules"]["second_2"], RELEASE_MULTI_DOC["modules"]["second_2"])

        # Releasing something that is not a subgraph fails without a candidate.
        bad = self.exports / "release-bad.json"
        self.refused_any(GRAPH, self.edit(self.release, [{"op": "release", "name": "second"}], bad),
                         "不存在", "子图", "scope")
        self.assertFalse(bad.exists())

    def test_release_keeps_nested_descendant_subgraphs_intact(self):
        source_before = snapshot(self.release_nested)
        out = self.exports / "released-nested.json"
        _, doc = self.edit_ok(self.release_nested, [{"op": "release", "name": "Outer"}], out)
        self.assertNotIn("Outer", doc["modules"])
        self.assertEqual(set(doc["modules"]), {"deep", "join"})
        self.assertEqual(set(doc["variables"]), {"x", "w", "y", "mid"})
        outer = RELEASE_NESTED_DOC["modules"]["Outer"]
        self.assertEqual(doc["modules"]["deep"], outer["modules"]["deep"],
                         "nested descendants must move unchanged, including private k")
        self.assertEqual(doc["modules"]["join"], outer["modules"]["join"])
        self.assertEqual(doc["variables"]["mid"], outer["variables"]["mid"])
        self.assertEqual(snapshot(self.release_nested), source_before)

# --------------------------------------------------------------------------- #
# variai_graph.py map: recursive scopes, reads/writes, shadowing, ops
# --------------------------------------------------------------------------- #

class MapTests(OfflineCase):
    def setUp(self):
        super().setUp()
        self.need(GRAPH)
        self.model = self.models / "阴影模型.json"
        self.model.write_bytes(dumps(SHADOW_DOC).encode("utf-8"))
        self.ops = self.models / "阴影模型.json.ops.json"
        self.ops.write_bytes(dumps(OLD_OPS_RAW).encode("utf-8"))
        self.base = self.edit_base(self.model)

    @staticmethod
    def scope(mapped, path):
        for scope in mapped.get("scopes", []):
            if scope.get("path") == list(path):
                return scope
        return None

    @staticmethod
    def use_paths(uses):
        return {use["path"] for use in uses}

    def test_map_reports_recursive_scopes_shadowing_wires_and_ops(self):
        before = snapshot(self.models)
        mapped = self.ok(GRAPH, ["map", str(self.model)])
        self.assertEqual(snapshot(self.models), before, "map must be strictly read-only")
        self.assertEqual(mapped.get("command"), "map")
        self.assertEqual(Path(mapped["model"]).resolve(), self.model.resolve())
        self.assertEqual(mapped.get("base"), self.base, "map base must match inspect base")
        self.assertIs(mapped.get("solve"), False)
        self.assertIs(mapped.get("bound"), False)
        self.assertIs(mapped.get("read_only"), False)
        self.assertIs(mapped.get("structure_ok"), True)
        self.assertEqual((mapped.get("issues"), mapped.get("missing"), mapped.get("warnings")),
                         ([], [], []))

        scopes = mapped["scopes"]
        self.assertEqual([s["path"] for s in scopes], [[], ["block"], ["block", "deep"]])
        self.assertEqual([s["name"] for s in scopes], ["root", "block", "deep"])
        self.assertEqual([s["depth"] for s in scopes], [0, 1, 2])

        root = self.scope(mapped, [])
        block = self.scope(mapped, ["block"])
        deep = self.scope(mapped, ["block", "deep"])
        self.assertEqual(set(root["variables"]),
                         {"x", "w", "scaled", "y", "trash", "buf"})
        self.assertEqual(set(block["variables"]), {"x", "mid"})
        self.assertEqual(set(deep["variables"]), {"k"})

        # Child boundaries are derived from the wiring; root is not a child scope.
        self.assertEqual(set(block["boundary"]["inputs"]), {"scaled", "w"})
        self.assertEqual(set(block["boundary"]["outputs"]), {"y"})
        self.assertEqual(deep["boundary"]["inputs"], ["x"])
        self.assertEqual(deep["boundary"]["outputs"], ["mid"])

        # Root x is only read by the two root modules; block's private x is separate.
        root_x = root["variables"]["x"]
        self.assertEqual(self.use_paths(root_x["readers"]),
                         {"modules.scale.inputs[0]", "modules.sink.inputs[1]"})
        self.assertEqual(root_x["writers"], [])
        self.assertEqual(root_x["scope"], [])
        self.assertEqual(root_x["shadows"], [])
        self.assertEqual(root_x["readers"][0],
                         {"module": "scale", "modulePath": ["scale"], "port": "inputs",
                          "index": 0, "path": "modules.scale.inputs[0]"})
        # A root variable read from deep scopes is still attached to the root declaration.
        self.assertEqual(self.use_paths(root["variables"]["w"]["readers"]),
                         {"modules.scale.inputs[1]", "modules.block.modules.seed.inputs[1]"})
        self.assertEqual(self.use_paths(root["variables"]["y"]["writers"]),
                         {"modules.block.modules.join.outputs[0]"})
        self.assertEqual(root["variables"]["buf"]["readers"], [])
        self.assertEqual(root["variables"]["buf"]["writers"], [])

        # Block's local x shadows root x and only collects uses that resolve to it.
        block_x = block["variables"]["x"]
        self.assertEqual(block_x["scope"], ["block"])
        self.assertEqual(block_x["shadows"], [[]])
        self.assertEqual(self.use_paths(block_x["readers"]), {
            "modules.block.modules.deep.modules.twice.inputs[0]",
            "modules.block.modules.deep.modules.twice.inputs[1]",
            "modules.block.modules.deep.modules.mix.inputs[1]",
            "modules.block.modules.join.inputs[1]",
        })
        self.assertEqual(self.use_paths(block_x["writers"]),
                         {"modules.block.modules.seed.outputs[0]"})
        self.assertEqual(block["shadowed"], {"x": [[]]})
        self.assertEqual(deep["shadowed"], {})
        self.assertEqual(self.use_paths(block["variables"]["mid"]["readers"]),
                         {"modules.block.modules.join.inputs[0]"})
        self.assertEqual(self.use_paths(block["variables"]["mid"]["writers"]),
                         {"modules.block.modules.deep.modules.mix.outputs[0]"})

        # captures record outer declarations referenced from inside a child scope.
        self.assertEqual({item["name"] for item in block["captures"]}, {"scaled", "w", "y"})
        block_caps = {item["name"]: item for item in block["captures"]}
        self.assertEqual(block_caps["w"]["declaredAt"], [])
        self.assertEqual(self.use_paths(block_caps["w"]["readers"]),
                         {"modules.block.modules.seed.inputs[1]"})
        self.assertEqual(block_caps["scaled"]["declaredAt"], [])
        self.assertEqual(self.use_paths(block_caps["scaled"]["readers"]),
                         {"modules.block.modules.seed.inputs[0]"})
        self.assertEqual(self.use_paths(block_caps["y"]["writers"]),
                         {"modules.block.modules.join.outputs[0]"})
        self.assertEqual({item["name"] for item in deep["captures"]}, {"x", "mid"})
        deep_caps = {item["name"]: item for item in deep["captures"]}
        self.assertEqual(deep_caps["x"]["declaredAt"], ["block"])
        self.assertEqual(self.use_paths(deep_caps["x"]["readers"]), {
            "modules.block.modules.deep.modules.twice.inputs[0]",
            "modules.block.modules.deep.modules.twice.inputs[1]",
            "modules.block.modules.deep.modules.mix.inputs[1]",
        })
        self.assertEqual(deep_caps["mid"]["declaredAt"], ["block"])
        self.assertEqual(self.use_paths(deep_caps["mid"]["writers"]),
                         {"modules.block.modules.deep.modules.mix.outputs[0]"})
        self.assertEqual(deep["captures"][0]["declaredAt"], ["block"])

        # Module listing: op modules expose ports/config; subgraphs expose counts + boundary.
        self.assertEqual(root["modules"]["scale"],
                         {"kind": "op", "op": "mul", "path": ["scale"],
                          "inputs": ["x", "w"], "outputs": ["scaled"], "config": {}})
        self.assertEqual(root["modules"]["block"]["kind"], "scope")
        self.assertEqual(root["modules"]["block"]["path"], ["block"])
        self.assertEqual(root["modules"]["block"]["variable_count"], 2)
        self.assertEqual(root["modules"]["block"]["module_count"], 3)
        self.assertEqual(deep["modules"]["twice"]["op"], "add")
        self.assertEqual(deep["modules"]["twice"]["path"], ["block", "deep", "twice"])
        self.assertNotIn("inputs", root["modules"]["block"])
        self.assertNotIn("op", root["modules"]["block"])

        # Registered operator names: builtins plus structurally valid sidecar names.
        self.assertEqual(mapped["ops"], sorted(mapped["ops"]))
        self.assertEqual(set(mapped["ops"]),
                         {"add", "sub", "mul", "div", "concat", "split", "RowTail"})
        detail = mapped["ops_detail"]
        self.assertEqual(set(detail["builtin"]), {"add", "sub", "mul", "div", "concat", "split"})
        self.assertEqual(detail["sidecar"], ["RowTail"])
        self.assertEqual(detail["used"], ["add", "mul"])
        self.assertEqual(detail["unknown"], [])
        self.assertIsNone(detail["sidecar_error"])
        serialized = json.dumps(mapped, ensure_ascii=False)
        self.assertNotIn("def RowTail", serialized, "map must never expose op source")
        self.assertNotIn("return x", serialized, "map must never expose op source")

        # Global wires are resolved lexical uses: block's x resolves to block's declaration.
        wires = mapped["wires"]
        self.assertEqual(len(wires), 18)
        for wire in wires:
            for key in ("kind", "variable", "declaredAt", "module", "modulePath", "port", "index", "path"):
                self.assertIn(key, wire)
            self.assertIn(wire["kind"], ("read", "write"))
        x_wires = [w for w in wires if w["variable"] == "x"]
        self.assertEqual(sorted((w["kind"], tuple(w["declaredAt"]), w["path"]) for w in x_wires), sorted([
            ("read", (), "modules.scale.inputs[0]"),
            ("read", (), "modules.sink.inputs[1]"),
            ("write", ("block",), "modules.block.modules.seed.outputs[0]"),
            ("read", ("block",), "modules.block.modules.deep.modules.twice.inputs[0]"),
            ("read", ("block",), "modules.block.modules.deep.modules.twice.inputs[1]"),
            ("read", ("block",), "modules.block.modules.deep.modules.mix.inputs[1]"),
            ("read", ("block",), "modules.block.modules.join.inputs[1]"),
        ]))
        self.assertEqual([w["path"] for w in wires if w["variable"] == "y" and w["kind"] == "write"],
                         ["modules.block.modules.join.outputs[0]"])

    def test_map_reports_broken_graphs_as_issues_but_still_maps(self):
        before = snapshot(self.models)
        bad = self.root / "坏图"
        bad.mkdir()
        wire_model = bad / "断线.json"
        wire_model.write_bytes(dumps(INVALID_WIRE_DOC).encode("utf-8"))
        wire_base = self.edit_base(wire_model)
        mapped = self.ok(GRAPH, ["map", str(wire_model)])
        self.assertIs(mapped.get("ok"), True)
        self.assertIs(mapped.get("structure_ok"), False)
        self.assertEqual(mapped.get("base"), wire_base)
        self.assertTrue(any(issue.get("code") == "wire" and "ghost" in issue.get("message", "")
                            for issue in mapped.get("issues", [])), msg=str(mapped.get("issues")))
        self.assertEqual([item["name"] for item in mapped.get("missing", [])], ["ghost"])
        missing = mapped["missing"][0]
        self.assertEqual(missing.get("path"), "modules.bad.inputs[1]")
        self.assertEqual(missing.get("modulePath"), ["bad"])
        self.assertEqual(missing.get("port"), "inputs")
        self.assertEqual(missing.get("index"), 1)
        root = self.scope(mapped, [])
        self.assertEqual([item["name"] for item in root.get("missing", [])], ["ghost"])
        self.assertIn("bad", root["modules"])

        unknown_model = bad / "未知算子.json"
        bad = copy_doc(NEW_DOC)
        bad["variables"]["b"] = {"dtype": "float32"}
        bad["modules"]["mystery"] = {"op": "warp", "inputs": ["a"], "outputs": ["b"]}
        unknown_model.write_bytes(dumps(bad).encode("utf-8"))
        mapped2 = self.ok(GRAPH, ["map", str(unknown_model)])
        self.assertIs(mapped2.get("structure_ok"), False)
        self.assertTrue(any(issue.get("code") == "unknown-op" and issue.get("path") == "modules.mystery.op"
                            for issue in mapped2.get("issues", [])), msg=str(mapped2.get("issues")))
        self.assertEqual(mapped2["ops_detail"]["unknown"], ["warp"])
        self.assertIn("warp", mapped2["ops_detail"]["used"])
        self.assertNotIn("warp", mapped2["ops"])
        self.assertEqual(mapped2["missing"], [])
        self.assertEqual(snapshot(self.models), before)

    def test_map_refuses_bad_models_with_json_failures(self):
        before = snapshot(self.models)
        missing = self.models / "missing.json"
        self.refused(GRAPH, ["map", str(missing)], "不存在")
        bad = self.root / "坏"
        bad.mkdir()
        cases = [
            ("badjson", '{"version": 2,', "json"),
            ("v3", dumps(NEW_DOC).replace('"version": 2', '"version": 3'), "version"),
            ("list", "[]", "对象"),
            ("dup", dumps(NEW_DOC).replace('"version": 2,', '"version": 2, "version": 2,'), "重复"),
            ("nan", '{"version": 2, "variables": {"a": {"dtype": "float32", "shape": [NaN, "N"]}}, "modules": {}}', "非有限"),
        ]
        for label, text, word in cases:
            with self.subTest(case=label):
                path = bad / (label + ".json")
                path.write_text(text, encoding="utf-8")
                self.refused(GRAPH, ["map", str(path)], word)
        sidecar_named = bad / "candidate.json.ops.json"
        sidecar_named.write_bytes(dumps(NEW_DOC).encode("utf-8"))
        self.refused(GRAPH, ["map", str(sidecar_named)], "伴随")
        non_json = bad / "model.txt"
        non_json.write_bytes(dumps(NEW_DOC).encode("utf-8"))
        self.refused(GRAPH, ["map", str(non_json)], "json")
        self.assertEqual(snapshot(self.models), before)

    def test_bound_model_is_readable_for_map(self):
        index = self.model.with_name(self.model.name + ".subgraphs.json")
        index.write_bytes(dumps({"version": 1, "bindings": []}).encode("utf-8"))
        try:
            mapped = self.ok(GRAPH, ["map", str(self.model)])
            self.assertIs(mapped.get("ok"), True)
            self.assertIs(mapped.get("bound"), True)
            self.assertIs(mapped.get("read_only"), True)
            self.assertEqual(len(mapped["scopes"]), 3)
            self.assertEqual(mapped.get("base"), self.edit_base(self.model))
        finally:
            index.unlink()


# --------------------------------------------------------------------------- #
# CLI surface: --help, no-args, real subprocess use from an arbitrary directory
# --------------------------------------------------------------------------- #

class CliSurfaceTests(OfflineCase):
    def test_help_no_args_and_no_bytecode_from_any_directory(self):
        for script in (EDIT, GRAPH, BUILD, LAYOUT):
            self.need(script)
        cwd = self.root / "其他目录"
        cwd.mkdir()
        before_scripts = sorted(p.name for p in SCRIPTS.iterdir())
        expectations = {
            EDIT: ("inspect", "preview", "apply"),
            GRAPH: ("map", "edit"),
            BUILD: ("preview", "apply"),
            LAYOUT: ("layout_bytes",),
        }
        for script, words in expectations.items():
            proc = _REAL_RUN([sys.executable, "-B", str(script), "--help"], cwd=str(cwd),
                             capture_output=True, text=True, encoding="utf-8",
                             errors="replace", timeout=120, check=False)
            self.assertEqual(proc.returncode, 0, msg=proc.stdout + proc.stderr)
            text = (proc.stdout + proc.stderr).lower()
            self.assertTrue(text.strip(), msg="--help must print usage")
            for word in words:
                self.assertIn(word.lower(), text, msg="--help missing " + repr(word) + ": " + text)
        for script in (EDIT, GRAPH, BUILD, LAYOUT):
            with self.subTest(noargs=script.name):
                rc, data, stdout, stderr = self.cli(script, [], cwd=cwd)
                self.assertNotEqual(rc, 0)
                self.assertIsInstance(data, dict, msg="expected one JSON object: " + repr(stdout))
                self.assertIs(data.get("ok"), False)
                self.assertIsInstance(data.get("error"), str)
                self.assertTrue(data["error"].strip())
        self.assertEqual(sorted(p.name for p in SCRIPTS.iterdir()), before_scripts,
                         "running the tools must not create __pycache__ or other files")

    def test_edit_help_lists_delete_selection(self):
        self.need(GRAPH)
        rc, _data, stdout, stderr = self.cli(GRAPH, ["edit", "--help"])
        self.assertEqual(rc, 0, msg=stdout + stderr)
        text = stdout + stderr
        for word in ("delete_selection", "items", "scope", "module", "subgraph",
                     "variable", "delete"):
            self.assertIn(word, text)


    def test_success_and_failure_are_single_json_from_arbitrary_cwd(self):
        for script in (EDIT, GRAPH, BUILD):
            self.need(script)
        cwd = self.root / "其他目录"
        cwd.mkdir()
        model = self.models / "cli.json"
        model.write_bytes(dumps(SHADOW_DOC).encode("utf-8"))
        plans = self.root / "计划"
        plans.mkdir()
        plan = plans / "plan.json"
        plan.write_text(dumps([{"op": "rename", "kind": "variable", "name": "x", "to": "x9"}]),
                        encoding="utf-8")
        out = self.exports / "cli-out.json"

        inspect = self.cli_ok(EDIT, ["inspect", str(model)], cwd=cwd)
        mapped = self.cli_ok(GRAPH, ["map", str(model)], cwd=cwd)
        self.assertEqual(mapped["base"], inspect["base"])
        self.assertEqual(mapped["command"], "map")
        edited = self.cli_ok(GRAPH, ["edit", str(model), "--base", inspect["base"],
                                     "--plan", str(plan), "--out", str(out)], cwd=cwd)
        self.assertEqual(Path(edited["out"]).resolve(), out.resolve())
        self.assertTrue(out.is_file())
        self.assertEqual(json.loads(out.read_text(encoding="utf-8"))["variables"]["x9"],
                         SHADOW_DOC["variables"]["x"])
        self.cli_refused(GRAPH, ["edit", str(model), "--base", inspect["base"],
                                 "--plan", str(plan), "--out", str(out)], cwd, "存在")
        self.cli_refused(GRAPH, ["map", str(self.models / "missing.json")], cwd, "不存在")

        # build failure path prints one JSON object and leaves no target behind.
        existing = self.exports / "occupied"
        existing.mkdir()
        draft = self.root / "draft.json"
        draft.write_bytes(dumps(NEW_DOC).encode("utf-8"))
        self.cli_refused(BUILD, ["preview", str(draft), "--out", str(existing),
                                 "--checker", str(self.checker)], cwd, "存在")
        self.assertEqual(list(existing.iterdir()), [])
        rc, data, stdout, stderr = self.cli(BUILD, ["preview", str(draft), "--out",
                                                    str(self.exports / "x"), "--checker",
                                                    str(self.checker), "--bogus"], cwd=cwd)
        self.assertNotEqual(rc, 0)
        self.assertIsInstance(data, dict)
        self.assertIs(data.get("ok"), False)
        self.assertIn("error", data)

class LinkTests(OfflineCase):
    """Symlink/junction rejection; skipped when the platform forbids creating links."""

    def setUp(self):
        super().setUp()
        for script in (GRAPH, BUILD):
            self.need(script)
        self.model = self.models / "阴影模型.json"
        self.model.write_bytes(dumps(SHADOW_DOC).encode("utf-8"))
        self.base = self.edit_base(self.model)
        self.plan = self.root / "plan.json"
        self.plan.write_bytes(dumps([{"op": "solve", "value": True}]).encode("utf-8"))
        self.draft = self.root / "draft.json"
        self.draft.write_bytes(dumps(NEW_DOC).encode("utf-8"))
        self.link = self.root / "linked-model.json"
        try:
            os.symlink(self.model, self.link)
        except (OSError, NotImplementedError):
            self.skipTest("symlink creation is not permitted in this environment")

    def test_symlinked_inputs_and_outputs_are_refused(self):
        before = snapshot(self.models)
        self.refused(GRAPH, ["map", str(self.link)], "链接")
        self.refused(GRAPH, ["edit", str(self.link), "--base", self.base, "--plan", str(self.plan),
                             "--out", str(self.exports / "a.json")], "链接")
        plan_link = self.root / "plan-link.json"
        os.symlink(self.plan, plan_link)
        self.refused(GRAPH, ["edit", str(self.model), "--base", self.base, "--plan", str(plan_link),
                             "--out", str(self.exports / "b.json")], "链接")
        out_link = self.exports / "out-link.json"
        os.symlink(self.exports / "target.json", out_link)
        self.refused(GRAPH, ["edit", str(self.model), "--base", self.base, "--plan", str(self.plan),
                             "--out", str(out_link)], "链接")
        self.refused(BUILD, build_args("preview", self.link, self.exports / "build-a", self.checker), "链接")
        outdir_link = self.exports / "outdir-link"
        os.symlink(self.exports / "outdir-target", outdir_link)
        self.refused(BUILD, build_args("preview", self.draft, outdir_link, self.checker), "链接")
        self.assertEqual(snapshot(self.models), before)
        self.assertFalse((self.exports / "target.json").exists())
        self.assertFalse((self.exports / "outdir-target").exists())
        self.assertFalse((self.exports / "a.json").exists())
        self.assertFalse((self.exports / "b.json").exists())


if __name__ == "__main__":
    unittest.main(verbosity=2)
