"""Bounded positive-integer dimension algebra.

Optional, lazily-imported SymPy backend. Dimension text is only ever parsed
with an ast whitelist and explicitly constructed objects; there is no dynamic
code execution and no sympify/parse_expr of user strings. simplify_dim only
accepts text already validated and canonicalised by the shape whitelist; it
returns an int, old-syntax dimension str, or None (not applicable). It never
emits SymPy syntax. Cancelled AST is re-folded/rendered through shape's own
operators and canonical renderer via a lazy local import; this never calls
resolve_dim, so there is no recursion and no module-top import cycle.
"""
from __future__ import annotations

import ast
import functools
import operator

from .errors import ShapeError

_MAX_LEN = 500
_MAX_NODES = 200
_MAX_SYMPY_NODES = 60

_BIN_OPS = (ast.Add, ast.Sub, ast.Mult, ast.FloorDiv, ast.Mod)
_ALLOWED_NODES = (
    ast.Expression, ast.BinOp, ast.UnaryOp, ast.Name, ast.Constant, ast.Load,
    ast.Add, ast.Sub, ast.Mult, ast.FloorDiv, ast.Mod, ast.USub, ast.UAdd,
    ast.Call,
)

_OPS = {
    "==": operator.eq, "!=": operator.ne, "<": operator.lt,
    "<=": operator.le, ">": operator.gt, ">=": operator.ge,
}


def _parse(text):
    if not isinstance(text, str) or len(text) > _MAX_LEN or "#" in text:
        return None
    try:
        tree = ast.parse(text, mode="eval")
    except Exception:
        return None
    nodes = list(ast.walk(tree))
    if len(nodes) > _MAX_NODES:
        return None
    for nd in nodes:
        if not isinstance(nd, _ALLOWED_NODES):
            return None
        if isinstance(nd, ast.Constant):
            v = nd.value
            if type(v) is not int or isinstance(v, bool):
                return None
        if isinstance(nd, ast.Call):
            f = nd.func
            if not (isinstance(f, ast.Name) and f.id == "broadcast"):
                return None
            if nd.keywords or len(nd.args) < 2:
                return None
    return tree.body


def _key(node):
    try:
        return ast.dump(node, include_attributes=False)
    except Exception:
        return None


def _same(a, b):
    ka, kb = _key(a), _key(b)
    return ka is not None and ka == kb


def _positive_atom(node):
    # A base symbol is assumed a positive integer (>= 1). A literal positive
    # int is a known non-zero divisor. Derived expressions such as N - 1 are
    # deliberately NOT positive atoms: they may be zero (N == 1).
    if isinstance(node, ast.Name):
        return True
    if (isinstance(node, ast.Constant) and type(node.value) is int
            and not isinstance(node.value, bool) and node.value > 0):
        return True
    return False


def _divmod_parts(node):
    # FloorDiv/Mod are operator markers; the binary expression is ast.BinOp.
    if isinstance(node, ast.BinOp) and isinstance(node.op, (ast.FloorDiv, ast.Mod)):
        return node.left, node.right, node.op
    return None


def _has_unsafe_divmod(tree):
    for nd in ast.walk(tree):
        parts = _divmod_parts(nd)
        if parts is not None and not _positive_atom(parts[1]):
            return True
    return False


def _flatten_mul(node):
    coeff = 1
    factors = []
    stack = [node]
    while stack:
        x = stack.pop()
        if isinstance(x, ast.BinOp) and isinstance(x.op, ast.Mult):
            stack.append(x.left)
            stack.append(x.right)
        elif (isinstance(x, ast.Constant) and type(x.value) is int
              and not isinstance(x.value, bool)):
            coeff *= x.value
        elif (isinstance(x, ast.UnaryOp) and isinstance(x.op, ast.USub)
              and isinstance(x.operand, ast.Constant)
              and type(x.operand.value) is int):
            coeff *= -x.operand.value
        else:
            factors.append(x)
    return coeff, factors


def _has_name(factors, rid):
    return any(isinstance(f, ast.Name) and f.id == rid for f in factors)


def _remove_one_name(factors, rid):
    out = []
    removed = False
    for f in factors:
        if not removed and isinstance(f, ast.Name) and f.id == rid:
            removed = True
            continue
        out.append(f)
    return out, removed


def _add_terms(node):
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        return _add_terms(node.left) + _add_terms(node.right)
    return [node]


def _divide_term_by_name(term, rid):
    # term // rid for a sum-distribution term; every term must contain rid.
    if isinstance(term, ast.Name):
        return ast.Constant(1) if term.id == rid else None
    if isinstance(term, ast.BinOp) and isinstance(term.op, ast.Mult):
        coeff, factors = _flatten_mul(term)
        if not _has_name(factors, rid):
            return None
        rest, removed = _remove_one_name(factors, rid)
        if not removed:
            return None
        node = ast.Constant(coeff) if coeff != 1 else None
        for f in rest:
            node = f if node is None else ast.BinOp(node, ast.Mult(), f)
        return node if node is not None else ast.Constant(1)
    return None


_PREC = {ast.Add: 2, ast.Sub: 2, ast.Mult: 4, ast.FloorDiv: 4, ast.Mod: 4}


def _prec(node):
    if isinstance(node, ast.BinOp):
        return _PREC.get(type(node.op), 8)
    return 8


def _render(node, minimum=0):
    if isinstance(node, ast.Constant) and type(node.value) is int:
        return str(node.value)
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.BinOp):
        p = _prec(node)
        left = _render(node.left, p + 1)
        right = _render(node.right, p + 1)
        if left is None or right is None:
            return None
        op = {ast.Add: " + ", ast.Sub: " - ", ast.Mult: " * ",
              ast.FloorDiv: " // ", ast.Mod: " % "}.get(type(node.op))
        if op is None:
            return None
        text = left + op + right
        return "(" + text + ")" if p < minimum else text
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
        inner = _render(node.operand, 9)
        return ("-" + inner) if inner is not None else None
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
        args = [_render(a, 0) for a in node.args]
        if any(a is None for a in args):
            return None
        return node.func.id + "(" + ", ".join(args) + ")"
    return None


def _shape_canonical(node):
    # Serialise the cancelled AST with stdlib, then re-fold/render through
    # shape's own operator algebra so factor/sum order and parentheses are
    # stable and a second resolve_dim pass is idempotent. Lazy local import;
    # never calls resolve_dim (no simplify recursion). ShapeError propagates
    # so a negative/zero constant keeps its original dimension error.
    from vari_ai.shape import _fold, _render, ShapeError
    text = ast.unparse(node)
    body = ast.parse(text, mode="eval").body
    value = _fold(body, None)
    if isinstance(value, int):
        if value < 0:
            raise ShapeError("维度不能为负数: " + str(value))
        return value
    out = _render(value)
    return out if isinstance(out, str) and out else None


_POLY_NODES = (ast.BinOp, ast.UnaryOp, ast.Name, ast.Constant, ast.Load,
               ast.Add, ast.Sub, ast.Mult, ast.USub, ast.UAdd)


def _sympy_polynomial(node):
    # Lazy bounded SymPy path for interleaved multiply/add expressions with
    # cancellable terms, e.g. (M + N) * 2 - 2 * N -> 2 * M or N*(N+1) - N*N -> N.
    # No floor/mod/call/pow/divisor-risk nodes; without SymPy, on unsupported
    # output, or when expansion does not shorten, return None and the caller
    # keeps the old canonical render.
    if _has_unsafe_divmod(node):
        return None
    has_mul = False
    has_addsub = False
    for nd in ast.walk(node):
        if isinstance(nd, (ast.FloorDiv, ast.Mod, ast.Call, ast.Pow)):
            return None
        if not isinstance(nd, _POLY_NODES):
            return None
        if isinstance(nd, ast.BinOp):
            if isinstance(nd.op, ast.Mult):
                has_mul = True
            if isinstance(nd.op, (ast.Add, ast.Sub)):
                has_addsub = True
    if not (has_mul and has_addsub):
        return None
    if sum(1 for _ in ast.walk(node)) > _MAX_SYMPY_NODES:
        return None
    try:
        import sympy

        def conv(n):
            if isinstance(n, ast.Name):
                return sympy.Symbol(n.id, integer=True, positive=True)
            if isinstance(n, ast.Constant):
                return sympy.Integer(n.value)
            if isinstance(n, ast.BinOp):
                l, r = conv(n.left), conv(n.right)
                if l is None or r is None:
                    return None
                if isinstance(n.op, ast.Add):
                    return l + r
                if isinstance(n.op, ast.Sub):
                    return l - r
                if isinstance(n.op, ast.Mult):
                    return l * r
            if isinstance(n, ast.UnaryOp) and isinstance(n.op, ast.USub):
                x = conv(n.operand)
                return -x if x is not None else None
            return None

        expr = conv(node)
        if expr is None:
            return None
        expanded = sympy.expand(expr)
        text = str(expanded)
        if ("**" in text or "/" in text or "%" in text or "Mod" in text
                or "floor" in text or "Pow" in text):
            return None
        return _parse(text)
    except Exception:
        return None


@functools.lru_cache(maxsize=256)
def simplify_dim(text):
    body = _parse(text)
    if body is None:
        return None
    try:
        # Safety first: reject the ENTIRE expression if it contains ANY possibly
        # zero divisor (e.g. N // (N - 1) nested inside a product/modulus) or any
        # broadcast/function Call. Otherwise coefficient/modulo cancellation such
        # as ((N // (N - 1)) * 4) % 4 -> 0 would swallow a division-by-zero risk,
        # and (broadcast(N, M) * 4) % 4 -> 0 would swallow the broadcast
        # precondition. No simplification; the caller keeps the old render.
        if _has_unsafe_divmod(body):
            return None
        if any(isinstance(nd, ast.Call) for nd in ast.walk(body)):
            return None

        is_mod = isinstance(body, ast.BinOp) and isinstance(body.op, ast.Mod)
        is_fdiv = isinstance(body, ast.BinOp) and isinstance(body.op, ast.FloorDiv)
        if (is_mod or is_fdiv) and not _positive_atom(body.right):
            return None

        if is_mod:
            right = body.right
            if _same(body.left, right):
                return 0  # N % N, with N a known positive atom
            if (isinstance(right, ast.Constant) and type(right.value) is int
                    and not isinstance(right.value, bool) and right.value > 0):
                coeff, factors = _flatten_mul(body.left)
                if factors and coeff % right.value == 0:
                    return 0  # (8 * N) % 4: whole product is a multiple of k
            return None

        if is_fdiv:
            right = body.right
            if not isinstance(right, ast.Name):
                return None  # only base-symbol divisors are proven non-zero here
            rid = right.id
            left = body.left

            if isinstance(left, ast.BinOp) and isinstance(left.op, ast.Add):
                terms = _add_terms(left)
                quot = []
                for term in terms:
                    q = _divide_term_by_name(term, rid)
                    if q is None:
                        return None  # a term lacks the factor: no safe distribution
                    quot.append(q)
                node = quot[0]
                for q in quot[1:]:
                    node = ast.BinOp(node, ast.Add(), q)
                return _shape_canonical(node)

            coeff, factors = _flatten_mul(left)
            if _has_name(factors, rid):
                rest, removed = _remove_one_name(factors, rid)
                if not removed:
                    return None
                if not rest:
                    return coeff  # N // N -> 1 (or 8*N//N -> 8)
                node = ast.Constant(coeff) if coeff != 1 else None
                for f in rest:
                    node = f if node is None else ast.BinOp(node, ast.Mult(), f)
                return _shape_canonical(node)
            return None

       # Only the unsafe-divisor cancellation/modulo patterns are simplified;
       # general expressions keep their existing canonical render.
        # Safe polynomial distribution/difference cancellation via bounded,
        # lazy SymPy expansion (interleaved multiply/add with cancellable
        # terms); None keeps the old render without SymPy or when not shorter.
        poly_node = _sympy_polynomial(body)
        if poly_node is not None:
            canonical = _shape_canonical(poly_node)
            if canonical is not None and (isinstance(canonical, int) or len(str(canonical)) < len(text)):
                return canonical
        return None
    except ShapeError:
        raise
    except Exception:
        return None


def _as_ast(value):
    if type(value) is int and not isinstance(value, bool):
        return ast.Constant(value)
    if isinstance(value, str):
        return _parse(value)
    return None


def _positive_increment(node):
    # Strictly positive additive term: a positive literal or a base
    # positive-integer symbol (N, M). Derived terms such as N - 1 are not Add
    # nodes and are not assumed strictly positive here.
    if isinstance(node, ast.Constant):
        return type(node.value) is int and not isinstance(node.value, bool) and node.value > 0
    return isinstance(node, ast.Name)


def _sum_dominates(sum_node, base_node):
    # True if sum_node is X + inc where X is structurally base_node and inc is
    # a strictly positive term (literal > 0 or a base symbol such as N/M).
    # Either Add operand may be the base, so N + M dominates BOTH N and M, not
    # just the first returned side. Derived terms (N - 1) are not positive
    # increments via _positive_increment (they may be zero).
    if not (isinstance(sum_node, ast.BinOp) and isinstance(sum_node.op, ast.Add)):
        return False
    if _key(base_node) is None:
        return False
    x, y = sum_node.left, sum_node.right
    if _key(x) == _key(base_node) and _positive_increment(y):
        return True
    if _key(y) == _key(base_node) and _positive_increment(x):
        return True
    return False


def _positive_name_compare(ln, op, rn):
    # Base positive-integer symbol axioms against 0/1 bounds. Only proven
    # True facts are returned; unknown/boundary cases stay None.
    name = None
    const = None
    name_left = False
    if isinstance(ln, ast.Name) and isinstance(rn, ast.Constant):
        name, const, name_left = ln, rn.value, True
    elif isinstance(rn, ast.Name) and isinstance(ln, ast.Constant):
        name, const, name_left = rn, ln.value, False
    if name is None or type(const) is not int or isinstance(const, bool):
        return None
    if const not in (0, 1):
        return None
    # Normalise to: name OP const  (flip when the name is on the right).
    if not name_left:
        flip = {"<": ">", "<=": ">=", ">": "<", ">=": "<=", "==": "==", "!=": "!="}
        op = flip.get(op, op)
    if const == 0:
        if op in (">", ">="):
            return True   # N > 0, N >= 0 (N >= 1)
        if op == "==":
            return False  # a positive base symbol is never zero (also 0 == N)
        if op == "!=":
            return True
    if const == 1:
        if op == ">=":
            return True   # N >= 1
    return None


def _sympy_equivalent(ln, rn):
    # Optional bounded polynomial identity proof. Returns True only for a
    # symbolic zero difference (never a sampled numeric example), else None.
    if _key(ln) == _key(rn):
        return True
    allowed = (ast.BinOp, ast.Add, ast.Mult, ast.Name, ast.Constant, ast.Load)
    for nd in list(ast.walk(ln)) + list(ast.walk(rn)):
        if not isinstance(nd, allowed):
            return None
        if isinstance(nd, ast.Constant) and (type(nd.value) is not int or isinstance(nd.value, bool)):
            return None
    if sum(1 for _ in ast.walk(ln)) + sum(1 for _ in ast.walk(rn)) > _MAX_SYMPY_NODES:
        return None
    try:
        import sympy  # lazy, offline optional backend

        def conv(n):
            if isinstance(n, ast.Name):
                return sympy.Symbol(n.id, integer=True, positive=True)
            if isinstance(n, ast.Constant):
                return sympy.Integer(n.value)
            if isinstance(n, ast.BinOp) and isinstance(n.op, ast.Add):
                return conv(n.left) + conv(n.right)
            if isinstance(n, ast.BinOp) and isinstance(n.op, ast.Mult):
                return conv(n.left) * conv(n.right)
            return None

        sl, sr = conv(ln), conv(rn)
        if sl is None or sr is None:
            return None
        # Bounded polynomial expansion only; no unbounded simplify() call.
        if sympy.expand(sl - sr) == 0:
            return True
    except Exception:
        return None
    return None


@functools.lru_cache(maxsize=512)
def compare_dims(left, op, right):
    if op not in _OPS:
        return None
    if (type(left) is int and type(right) is int
            and not isinstance(left, bool) and not isinstance(right, bool)):
        return _OPS[op](left, right)

    ln, rn = _as_ast(left), _as_ast(right)
    if ln is None or rn is None:
        return None

    # Unknown / possibly-zero denominators: no equality fast path, no proof.
    if _has_unsafe_divmod(ln) or _has_unsafe_divmod(rn):
        return None

    kl, kr = _key(ln), _key(rn)
    if kl is not None and kl == kr:
        # Reflexive comparison of a denominator-safe expression: op(0, 0)
        # yields the correct self boolean for all six operators (<= / >=
        # included), which min/max idempotence and ordering proofs rely on.
        # Possibly-zero divisors were rejected above, so this never masks one.
        return _OPS[op](0, 0)

    growth_true = (">", ">=", "!=")
    growth_false = ("<", "<=", "==")
    flip = {"<": ">", "<=": ">=", ">": "<", ">=": "<=", "==": "==", "!=": "!="}

    # (X + inc) OP X, sum on the left; either Add operand may be the base, so
    # N + M proves greater than both N and M (max(N, M, N+M) -> N+M).
    if _sum_dominates(ln, rn):
        if op in growth_true:
            return True
        if op in growth_false:
            return False

    # X OP (X + inc), sum on the right: flip to (X + inc) fop X.
    if _sum_dominates(rn, ln):
        fop = flip.get(op, op)
        if fop in growth_true:
            return True
        if fop in growth_false:
            return False

    positive = _positive_name_compare(ln, op, rn)
    if positive is not None:
        return positive

    # Distinct independent symbols are not proven unequal merely by name.
    if op == "==":
        return _sympy_equivalent(ln, rn)  # True or None; never False/guess
    return None
