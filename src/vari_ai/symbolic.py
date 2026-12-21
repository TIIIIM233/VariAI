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
import math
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


def _is_positive_int(node):
    return (isinstance(node, ast.Constant) and type(node.value) is int
            and not isinstance(node.value, bool) and node.value > 0)


def _is_positive_expr(node):
    """Conservatively prove a dimension expression is a positive integer.

    Only positive integer literals, base symbols (>= 1), and additions or
    multiplications of such expressions qualify. Subtraction, floor division,
    modulo, calls and derived terms such as ``N - 1`` may be zero or negative,
    so callers must not assume them non-zero (for example to cancel them).
    """
    if _is_positive_int(node) or isinstance(node, ast.Name):
        return True
    if isinstance(node, ast.BinOp) and isinstance(node.op, (ast.Add, ast.Mult)):
        return _is_positive_expr(node.left) and _is_positive_expr(node.right)
    return False


def _divmod_parts(node):
    # FloorDiv/Mod are operator markers; the binary expression is ast.BinOp.
    if isinstance(node, ast.BinOp) and isinstance(node.op, (ast.FloorDiv, ast.Mod)):
        return node.left, node.right, node.op
    return None


def _has_unsafe_divmod(tree):
    for nd in ast.walk(tree):
        parts = _divmod_parts(nd)
        if parts is not None and not _is_positive_expr(parts[1]):
            return True
    return False


def _flatten_mul(node):
    # Split a product into its integer coefficient and its other factors.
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
        elif isinstance(x, ast.UnaryOp) and isinstance(x.op, (ast.USub, ast.UAdd)):
            if isinstance(x.op, ast.USub):
                coeff = -coeff
            stack.append(x.operand)
        else:
            factors.append(x)
    return coeff, factors


def _canonical_key(node):
    # Structural identity under shape's commutative canonical folding.
    try:
        value = _shape_canonical(node)
    except ShapeError:
        return ("raw", ast.dump(node, include_attributes=False))
    if isinstance(value, int):
        return ("int", value)
    if isinstance(value, str):
        return ("str", value)
    return ("raw", ast.dump(node, include_attributes=False))


def _build_product(coeff, factors):
    # Rebuild ``coeff * factors...`` as an AST product.
    if coeff == 0:
        return ast.Constant(0)
    node = None
    if coeff != 1 or not factors:
        node = ast.Constant(coeff)
    for factor in factors:
        node = factor if node is None else ast.BinOp(node, ast.Mult(), factor)
    return node


def _sum_terms(node):
    # Flatten additions/subtractions to additive terms; subtracted terms are
    # wrapped in a unary minus, which _flatten_mul turns into a coefficient.
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        return _sum_terms(node.left) + _sum_terms(node.right)
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Sub):
        return _sum_terms(node.left) + [
            ast.UnaryOp(ast.USub(), term) for term in _sum_terms(node.right)]
    return [node]


def _sum_nodes(terms):
    kept = [term for term in terms
            if not (isinstance(term, ast.Constant)
                    and type(term.value) is int and term.value == 0)]
    if not kept:
        return ast.Constant(0)
    node = kept[0]
    for term in kept[1:]:
        node = ast.BinOp(node, ast.Add(), term)
    return node


def _factor_sum(left):
    # Factor a common numeric coefficient and shared factors out of a sum:
    # 64 * N + 64 -> 64 * (N + 1). Zero terms are ignored. Returns
    # (factor, remainder) or None when there is no common factor to extract.
    data = []
    for term in _sum_terms(left):
        coeff, factors = _flatten_mul(term)
        if coeff == 0:
            continue
        data.append((coeff, list(factors),
                     [_canonical_key(factor) for factor in factors]))
    if not data:
        return (ast.Constant(1), ast.Constant(0))
    common_coeff = 0
    for coeff, _, _ in data:
        common_coeff = math.gcd(common_coeff, abs(coeff))
    common_counts = {}
    for key in data[0][2]:
        if key in common_counts:
            continue
        count = data[0][2].count(key)
        for _, _, keys in data[1:]:
            count = min(count, keys.count(key))
            if count == 0:
                break
        if count:
            common_counts[key] = count
    if common_coeff == 1 and not common_counts:
        return None
    representatives = {}
    for factor, key in zip(data[0][1], data[0][2]):
        representatives.setdefault(key, factor)
    factor_nodes = []
    for key, count in common_counts.items():
        factor_nodes.extend([representatives[key]] * count)
    factor_node = _build_product(common_coeff, factor_nodes)
    remainder_terms = []
    for coeff, factors, keys in data:
        needed = dict(common_counts)
        remaining = []
        for factor, key in zip(factors, keys):
            if needed.get(key, 0):
                needed[key] -= 1
                continue
            remaining.append(factor)
        remainder_terms.append(_build_product(coeff // common_coeff, remaining))
    remainder = _sum_nodes(remainder_terms)
    if isinstance(remainder, ast.Constant) and remainder.value == 0:
        return (ast.Constant(1), ast.Constant(0))
    return (factor_node, remainder)

def _exact_quotient(left, right):
    # Return a quotient AST only when left is provably divisible by right;
    # right is already known to be a positive expression. None means the
    # divisibility is unproven: p // (B * H) never assumes p is a multiple.
    if _canonical_key(left) == _canonical_key(right):
        return ast.Constant(1)

    if isinstance(left, ast.BinOp) and isinstance(left.op, (ast.Add, ast.Sub)):
        terms = _sum_terms(left)
        if len(terms) > 1:
            quotients = []
            for term in terms:
                quotient = _exact_quotient(term, right)
                if quotient is None:
                    quotients = None
                    break
                quotients.append(quotient)
            if quotients is not None:
                return _sum_nodes(quotients)
            # Every term divisible is not the only exact case: a common sum
            # factor can match the divisor, e.g. 64 * N + 64 = 64 * (N + 1).
            factored = _factor_sum(left)
            if factored is not None:
                factor, remainder = factored
                if isinstance(remainder, ast.Constant) and remainder.value == 0:
                    return ast.Constant(0)
                return _exact_quotient(
                    ast.BinOp(factor, ast.Mult(), remainder), right)

    left_coeff, left_factors = _flatten_mul(left)
    right_coeff, right_factors = _flatten_mul(right)
    if right_coeff <= 0:
        return None
    if left_coeff == 0:
        return ast.Constant(0)  # 0 is a multiple of every positive divisor

    remaining = list(left_factors)
    keys = [_canonical_key(factor) for factor in remaining]
    for factor in right_factors:
        key = _canonical_key(factor)
        try:
            index = keys.index(key)
        except ValueError:
            return None
        keys.pop(index)
        remaining.pop(index)
    if left_coeff % right_coeff != 0:
        return None
    return _build_product(left_coeff // right_coeff, remaining)


def _partial_fdiv(left, right):
    # floor((g * a) / (g * b)) == floor(a / b) for a positive integer g, so
    # removing a common positive factor is safe for //. The same is NOT true
    # for %: (B * D) % (B * H) must never become D % H.
    if isinstance(left, ast.BinOp) and isinstance(left.op, (ast.Add, ast.Sub)):
        partial = _partial_fdiv_sum(left, right)
        if partial is not None:
            return partial
        factored = _factor_sum(left)
        if factored is not None:
            factor, remainder = factored
            if not (isinstance(remainder, ast.Constant) and remainder.value == 0):
                return _partial_fdiv(
                    ast.BinOp(factor, ast.Mult(), remainder), right)
        return None
    left_coeff, left_factors = _flatten_mul(left)
    right_coeff, right_factors = _flatten_mul(right)
    if right_coeff <= 0:
        return None
    if left_coeff == 0:
        return ast.Constant(0)
    common_coeff = math.gcd(abs(left_coeff), right_coeff)
    remaining = list(left_factors)
    keys = [_canonical_key(factor) for factor in remaining]
    kept_right = []
    for factor in right_factors:
        key = _canonical_key(factor)
        try:
            index = keys.index(key)
        except ValueError:
            kept_right.append(factor)
            continue
        keys.pop(index)
        remaining.pop(index)
    if common_coeff == 1 and len(kept_right) == len(right_factors):
        return None  # nothing safe could be cancelled: keep the unknown quotient
    new_left = _build_product(left_coeff // common_coeff, remaining)
    new_right = _build_product(right_coeff // common_coeff, kept_right)
    if isinstance(new_right, ast.Constant) and new_right.value == 1:
        return new_left
    return ast.BinOp(new_left, ast.FloorDiv(), new_right)


def _partial_fdiv_sum(left, right):
    # Cancel only factors present in EVERY term of a sum against the divisor.
    right_coeff, right_factors = _flatten_mul(right)
    if right_coeff <= 0:
        return None
    # Each entry is [term, coefficient, factors, canonical factor keys].
    data = []
    for term in _sum_terms(left):
        coeff, factors = _flatten_mul(term)
        if coeff == 0:
            continue
        data.append([term, coeff, list(factors),
                     [_canonical_key(factor) for factor in factors]])
    if not data:
        return ast.Constant(0)
    common_coeff = right_coeff
    for _, coeff, _, _ in data:
        common_coeff = math.gcd(common_coeff, abs(coeff))
    changed = common_coeff != 1
    kept_right = []
    for factor in right_factors:
        key = _canonical_key(factor)
        positions = []
        for _, _, _, keys in data:
            try:
                positions.append(keys.index(key))
            except ValueError:
                positions = None
                break
        if positions is None:
            kept_right.append(factor)
            continue
        for entry, position in zip(data, positions):
            entry[2].pop(position)
            entry[3].pop(position)
        changed = True
    if not changed:
        return None
    terms = []
    for _, coeff, factors, _ in data:
        terms.append(_build_product(coeff // common_coeff, factors))
    new_left = _sum_nodes(terms)
    new_right = _build_product(right_coeff // common_coeff, kept_right)
    if isinstance(new_right, ast.Constant) and new_right.value == 1:
        return new_left
    return ast.BinOp(new_left, ast.FloorDiv(), new_right)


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
        # Safety first: reject the ENTIRE expression if it contains ANY divisor
        # not provably positive (e.g. N - 1 may be zero or negative) or any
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
        if is_mod:
            right = body.right
            if not _is_positive_expr(right):
                return None
            # Remainders are never partially cancelled: (B * D) % (B * H) is
            # not D % H. Only proven exact divisibility yields zero.
            if _exact_quotient(body.left, right) is not None:
                return 0
            return None

        if is_fdiv:
            right = body.right
            if not _is_positive_expr(right):
                return None
            exact = _exact_quotient(body.left, right)
            if exact is not None:
                return _shape_canonical(exact)
            partial = _partial_fdiv(body.left, right)
            if partial is not None:
                return _shape_canonical(partial)
            return None

        # General expressions keep their existing canonical render. Safe
        # polynomial distribution/difference cancellation via bounded, lazy
        # SymPy expansion (interleaved multiply/add with cancellable terms);
        # None keeps the old render without SymPy or when not shorter.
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


def _constant_int_value(node):
    if (isinstance(node, ast.Constant) and type(node.value) is int
            and not isinstance(node.value, bool)):
        return node.value
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.USub, ast.UAdd)):
        inner = node.operand
        if (isinstance(inner, ast.Constant) and type(inner.value) is int
                and not isinstance(inner.value, bool)):
            return -inner.value if isinstance(node.op, ast.USub) else inner.value
    return None


def _sum_dominates(sum_node, base_node):
    # True if sum_node is X + inc where X is structurally base_node and inc is
    # a provably positive expression (positive literal, base symbol, or an
    # Add/Mult of those). Either Add operand may be the base, so N + M
    # dominates BOTH N and M, not just the first returned side. Derived terms
    # such as N - 1 are not positive under _is_positive_expr (they may be 0).
    if not (isinstance(sum_node, ast.BinOp) and isinstance(sum_node.op, ast.Add)):
        return False
    if _key(base_node) is None:
        return False
    x, y = sum_node.left, sum_node.right
    if _key(x) == _key(base_node) and _is_positive_expr(y):
        return True
    if _key(y) == _key(base_node) and _is_positive_expr(x):
        return True
    return False


def _positive_expr_compare(expr, op, value):
    # expr is conservatively positive (>= 1) and value is an integer constant.
    # Positivity alone only decides boundaries at 0/1 and below; e.g. N + 1 >= 2
    # needs a sharper lower bound and stays unknown. Only proven facts return.
    if op == ">":
        return True if value <= 0 else None
    if op == ">=":
        return True if value <= 1 else None
    if op == "<":
        return False if value <= 1 else None
    if op == "<=":
        return False if value <= 0 else None
    if op == "==":
        return False if value <= 0 else None
    if op == "!=":
        return True if value <= 0 else None
    return None


def _is_negative_expr(node):
    # Conservatively prove a dimension expression is a negative integer: a
    # negated positive expression, a negative numeric coefficient times only
    # positive factors, or a sum/subtraction of known negative/positive parts.
    # Derived or possibly-zero forms such as -(B - 1), 1 - B or -B + H are
    # deliberately not guessed negative.
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
        return _is_positive_expr(node.operand)
    if isinstance(node, ast.BinOp):
        if isinstance(node.op, ast.Mult):
            coeff, factors = _flatten_mul(node)
            return coeff < 0 and all(_is_positive_expr(f) for f in factors)
        if isinstance(node.op, ast.Add):
            return _is_negative_expr(node.left) and _is_negative_expr(node.right)
        if isinstance(node.op, ast.Sub):
            if not _is_positive_expr(node.right):
                return False
            return (_constant_int_value(node.left) == 0
                    or _is_negative_expr(node.left))
    return False


def _negative_expr_compare(op, value):
    # expr is conservatively negative (<= -1) and value is an integer constant.
    # Only boundaries at 0/-1 can be decided from strict negativity; e.g.
    # -B < -1 stays unknown because B may be 1.
    if op == "<":
        return True if value >= 0 else None
    if op == "<=":
        return True if value >= -1 else None
    if op == ">":
        return False if value >= 0 else None
    if op == ">=":
        return False if value >= 0 else None
    if op == "==":
        return False if value >= 0 else None
    if op == "!=":
        return True if value >= 0 else None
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

    left_const = _constant_int_value(ln)
    right_const = _constant_int_value(rn)
    if left_const is not None and right_const is not None:
        return _OPS[op](left_const, right_const)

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

    # A conservatively positive expression is >= 1: decide comparisons against
    # integer bounds on either side, flipping the operator when it is on the
    # right (e.g. 0 < B * H and N + 1 > 0).
    if _is_positive_expr(ln) and right_const is not None:
        positive = _positive_expr_compare(ln, op, right_const)
        if positive is not None:
            return positive
    if _is_positive_expr(rn) and left_const is not None:
        positive = _positive_expr_compare(rn, flip.get(op, op), left_const)
        if positive is not None:
            return positive

    # A conservatively negative expression is <= -1: decide comparisons against
    # integer bounds on either side, flipping the operator when it is on the
    # right (e.g. -B < 0 and 0 > -B). Derived, possibly-zero forms such as
    # -(B - 1) or 1 - B are not negative and stay unknown.
    if _is_negative_expr(ln) and right_const is not None:
        negative = _negative_expr_compare(op, right_const)
        if negative is not None:
            return negative
    if _is_negative_expr(rn) and left_const is not None:
        negative = _negative_expr_compare(flip.get(op, op), left_const)
        if negative is not None:
            return negative

    # Distinct independent symbols are not proven unequal merely by name.
    if op == "==":
        return _sympy_equivalent(ln, rn)  # True or None; never False/guess
    return None