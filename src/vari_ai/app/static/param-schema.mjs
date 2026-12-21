/**
 * Parameter schema and lightweight parameter forms for the VariAI web editor.
 *
 * Pure half (usable from `node --test`): validates paramDefs and values with
 * the same rules as `vari_ai.parameters.validate_defs` / `resolve_params`,
 * converts between typed values and form text, and evaluates form controls
 * without materialising defaults.  The DOM half at the bottom exports
 * `createParamValuesForm` for the insert-module dialog and other callers that
 * need a small standalone parameter form.
 */

export const PARAM_TYPES = Object.freeze([
  "int", "float", "bool", "string", "enum", "ints", "dim", "dims",
]);

export const TYPE_LABELS = Object.freeze({
  int: "整数 int",
  float: "浮点数 float",
  bool: "布尔 bool",
  string: "文本 string",
  enum: "枚举 enum",
  ints: "整数数组 ints",
  dim: "维度 dim",
  dims: "维度数组 dims",
});

export const DEF_FIELDS = Object.freeze([
  "type", "default", "description", "min", "max", "choices", "required",
]);
export const DESCRIPTION_MAX = 4096;
export const MAX_TEXT_CHARS = 4096;
export const MAX_PARAMS = 64;
export const MAX_INTS_ITEMS = 64;
export const MAX_SAFE_INTEGER = 9007199254740991;
export const MAX_SYMBOL_CHARS = 64;
export const MAX_DIMS_ITEMS = 64;
export const MAX_DIM_EXPR_CHARS = 500;
export const MAX_DIM_EXPR_NODES = 200;
const MAX_SAFE_BIGINT = BigInt(MAX_SAFE_INTEGER);

const PY_KEYWORDS = new Set([
  "False", "None", "True", "and", "as", "assert", "async", "await", "break",
  "class", "continue", "def", "del", "elif", "else", "except", "finally",
  "for", "from", "global", "if", "import", "in", "is", "lambda", "nonlocal",
  "not", "or", "pass", "raise", "return", "try", "while", "with", "yield",
]);
const RESERVED_NAMES = new Set(["__proto__", "constructor", "prototype"]);
const PARAM_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const SYMBOL_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const DEF_FIELD_SET = new Set(DEF_FIELDS);
const INT_TEXT_RE = /^[+-]?\d+$/;
const FLOAT_TEXT_RE = /^[+-]?(?:(?:\d+\.?\d*)|(?:\.\d+))(?:[eE][+-]?\d+)?$/;

function own(object, key) {
  return object !== null && object !== undefined
    && Object.prototype.hasOwnProperty.call(object, key);
}

export function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isSafeIntegerNumber(value) {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

/** Count Unicode code points (the same unit Python calls a character). */
export function countChars(text) {
  return Array.from(typeof text === "string" ? text : String(text)).length;
}

/** Whether text contains an unpaired UTF-16 surrogate. */
export function hasLoneSurrogate(text) {
  if (typeof text !== "string") {
    return false;
  }
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function isValidParamName(name) {
  return typeof name === "string" && PARAM_NAME_RE.test(name)
    && !PY_KEYWORDS.has(name) && !RESERVED_NAMES.has(name);
}

export function isValidSymbol(name) {
  return typeof name === "string" && SYMBOL_RE.test(name)
    && !PY_KEYWORDS.has(name) && !RESERVED_NAMES.has(name);
}

// --- restricted dimension expressions -------------------------------------
// A dim string is kept verbatim (never evaluated as code): only integer
// literals, symbol names, unary minus and + - * // % with parentheses are
// allowed.  A tiny recursive-descent parser mirrors the Python AST whitelist;
// every identifier and numeric literal is checked against the same bounds as
// the interpreter, and constant divisors folding to zero are rejected here.

class DimSyntaxError extends Error {}

function bigintFloorDiv(left, right) {
  let quotient = left / right;
  if (left % right !== 0n && ((left < 0n) !== (right < 0n))) {
    quotient -= 1n;
  }
  return quotient;
}

function tokenizeDimExpression(text) {
  const tokens = [];
  let index = 0;
  while (index < text.length) {
    const ch = text[index];
    if (ch === " ") {
      index += 1;
      continue;
    }
    if (ch >= "0" && ch <= "9") {
      const start = index;
      while (index < text.length && text[index] >= "0" && text[index] <= "9") {
        index += 1;
      }
      const digits = text.slice(start, index);
      if (digits.length > 1 && digits[0] === "0") {
        return { ok: false, error: `整数 ${digits} 不允许前导零` };
      }
      const value = BigInt(digits);
      if (value > MAX_SAFE_BIGINT) {
        return { ok: false, error: `整数字面量 ${digits} 超出安全整数范围 ±${MAX_SAFE_INTEGER}` };
      }
      tokens.push({ kind: "num", value, start });
      continue;
    }
    if ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z")) {
      const start = index;
      while (index < text.length) {
        const c = text[index];
        if ((c >= "A" && c <= "Z") || (c >= "a" && c <= "z") || (c >= "0" && c <= "9") || c === "_") {
          index += 1;
        } else {
          break;
        }
      }
      const name = text.slice(start, index);
      if (name.length > MAX_SYMBOL_CHARS) {
        return { ok: false, error: `符号名 ${JSON.stringify(name.slice(0, 20) + "…")} 过长（最多 ${MAX_SYMBOL_CHARS} 个字符）` };
      }
      if (!isValidSymbol(name)) {
        if (PY_KEYWORDS.has(name)) {
          return { ok: false, error: `不允许 Python 保留字 ${JSON.stringify(name)}` };
        }
        if (RESERVED_NAMES.has(name)) {
          return { ok: false, error: `不允许保留名 ${JSON.stringify(name)}` };
        }
        return { ok: false, error: `标识符 ${JSON.stringify(name)} 不合法` };
      }
      tokens.push({ kind: "name", value: name, start });
      continue;
    }
    if (ch === "+" || ch === "-" || ch === "%") {
      tokens.push({ kind: "op", value: ch, start: index });
      index += 1;
      continue;
    }
    if (ch === "*") {
      if (text[index + 1] === "*") {
        return { ok: false, error: "维度表达式不允许幂运算 **" };
      }
      tokens.push({ kind: "op", value: "*", start: index });
      index += 1;
      continue;
    }
    if (ch === "/") {
      if (text[index + 1] !== "/") {
        return { ok: false, error: "维度表达式只允许整除 //（不支持单斜杠 /）" };
      }
      tokens.push({ kind: "op", value: "//", start: index });
      index += 2;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen", start: index });
      index += 1;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen", start: index });
      index += 1;
      continue;
    }
    if (ch === ".") {
      return { ok: false, error: "维度表达式不允许属性访问或小数（.）" };
    }
    if (ch === "[") {
      return { ok: false, error: "维度表达式不允许下标访问（[ ]）" };
    }
    if (ch === "]") {
      return { ok: false, error: "维度表达式不允许下标访问或多余的 ]" };
    }
    return { ok: false, error: `维度表达式包含非法字符 ${JSON.stringify(ch)}` };
  }
  return { ok: true, tokens };
}

/** Check one dim expression string; returns an error clause or null. */
function dimExpressionIssue(text) {
  if (typeof text !== "string") {
    return "维度表达式必须是字符串";
  }
  if (countChars(text) > MAX_DIM_EXPR_CHARS) {
    return `维度表达式最多 ${MAX_DIM_EXPR_CHARS} 个字符`;
  }
  if (text.trim() !== text) {
    return "维度表达式首尾不能有空白";
  }
  if (text === "") {
    return "维度表达式不能为空";
  }
  if (text.includes("#")) {
    return "维度表达式不允许 # 注释";
  }
  const lexed = tokenizeDimExpression(text);
  if (!lexed.ok) {
    return lexed.error;
  }
  const tokens = lexed.tokens;
  let position = 0;
  let nodes = 1; // ast.Expression root
  let parenDepth = 0;
  let hasSymbol = false;
  const peek = () => tokens[position] || null;
  const later = (token) => (token ? token.start + 1 : text.length + 1);
  function addNodes(weight) {
    nodes += weight;
    if (nodes > MAX_DIM_EXPR_NODES) {
      throw new DimSyntaxError(`维度表达式节点数超过上限 ${MAX_DIM_EXPR_NODES}`);
    }
  }
  function constantValue(value) {
    return { constant: value, linear: { coeffs: new Map(), const: value } };
  }
  function symbolValue(name) {
    return { constant: null, linear: { coeffs: new Map([[name, 1n]]), const: 0n } };
  }
  function linearResult(linear) {
    if (linear.coeffs.size === 0) {
      return { constant: linear.const, linear };
    }
    return { constant: null, linear };
  }
  // A small affine fold proves "N - N" is the constant 0 and "N - N - 1" is
  // the constant -1, so constant zero divisors and negative constants are
  // rejected without attempting the full symbolic algebra the backend does.
  function combineLinear(token, left, right) {
    if (left.linear === null || right.linear === null) {
      return { constant: null, linear: null };
    }
    const sign = token.value === "-" ? -1n : 1n;
    const coeffs = new Map(left.linear.coeffs);
    for (const [name, amount] of right.linear.coeffs) {
      const next = (coeffs.get(name) || 0n) + sign * amount;
      if (next === 0n) coeffs.delete(name);
      else coeffs.set(name, next);
    }
    return linearResult({
      coeffs,
      const: left.linear.const + sign * right.linear.const,
    });
  }
  function scaleLinear(linear, factor) {
    const coeffs = new Map();
    for (const [name, amount] of linear.coeffs) {
      const next = amount * factor;
      if (next !== 0n) coeffs.set(name, next);
    }
    return linearResult({ coeffs, const: linear.const * factor });
  }
  function foldBinary(token, left, right) {
    if (token.value === "+" || token.value === "-") {
      return combineLinear(token, left, right);
    }
    if (token.value === "*") {
      if (left.constant === 0n || right.constant === 0n) return constantValue(0n);
      if (left.constant !== null && right.constant !== null) {
        return constantValue(left.constant * right.constant);
      }
      if (left.constant !== null && right.linear !== null) {
        return scaleLinear(right.linear, left.constant);
      }
      if (right.constant !== null && left.linear !== null) {
        return scaleLinear(left.linear, right.constant);
      }
      return { constant: null, linear: null };
    }
    if (left.constant !== null && right.constant !== null) {
      if (token.value === "//") {
        return constantValue(bigintFloorDiv(left.constant, right.constant));
      }
      return constantValue(
        left.constant - bigintFloorDiv(left.constant, right.constant) * right.constant,
      );
    }
    return { constant: null, linear: null };
  }
  function parsePrimary() {
    const token = peek();
    if (token === null) {
      throw new DimSyntaxError("维度表达式不完整：缺少操作数");
    }
    let result;
    if (token.kind === "num") {
      position += 1;
      addNodes(1);
      result = constantValue(token.value);
    } else if (token.kind === "name") {
      position += 1;
      addNodes(2); // Name + Load
      hasSymbol = true;
      result = symbolValue(token.value);
    } else if (token.kind === "lparen") {
      position += 1;
      parenDepth += 1;
      if (parenDepth > 200) {
        throw new DimSyntaxError("维度表达式括号嵌套过深（上限 200 层）");
      }
      result = parseAdd();
      const close = peek();
      if (close === null || close.kind !== "rparen") {
        throw new DimSyntaxError("维度表达式括号不匹配：缺少 )");
      }
      position += 1;
      parenDepth -= 1;
    } else if (token.kind === "rparen") {
      throw new DimSyntaxError(`维度表达式第 ${token.start + 1} 个字符处有多余的 )`);
    } else {
      throw new DimSyntaxError(`维度表达式第 ${token.start + 1} 个字符处需要操作数`);
    }
    const next = peek();
    if (next !== null && next.kind === "lparen") {
      throw new DimSyntaxError(`维度表达式不允许函数调用（第 ${next.start + 1} 个字符）`);
    }
    return result;
  }
  function parseUnary() {
    const token = peek();
    if (token !== null && token.kind === "op" && token.value === "-") {
      position += 1;
      addNodes(2); // UnaryOp + USub
      const operand = parseUnary();
      if (operand.linear === null) {
        return { constant: null, linear: null };
      }
      return scaleLinear(operand.linear, -1n);
    }
    if (token !== null && token.kind === "op" && token.value === "+") {
      throw new DimSyntaxError(`维度表达式不允许一元正号（第 ${token.start + 1} 个字符）`);
    }
    return parsePrimary();
  }
  function parseMul() {
    let left = parseUnary();
    for (;;) {
      const token = peek();
      if (token === null || token.kind !== "op"
          || (token.value !== "*" && token.value !== "//" && token.value !== "%")) {
        break;
      }
      position += 1;
      addNodes(2); // BinOp + operator node
      const right = parseUnary();
      if ((token.value === "//" || token.value === "%") && right.constant === 0n) {
        throw new DimSyntaxError(`维度表达式第 ${token.start + 1} 个字符处除数为常量 0（不允许零除）`);
      }
      left = foldBinary(token, left, right);
    }
    return left;
  }
  function parseAdd() {
    let left = parseMul();
    for (;;) {
      const token = peek();
      if (token === null || token.kind !== "op"
          || (token.value !== "+" && token.value !== "-")) {
        break;
      }
      position += 1;
      addNodes(2); // BinOp + operator node
      const right = parseMul();
      left = foldBinary(token, left, right);
    }
    return left;
  }
  let parsed;
  try {
    parsed = parseAdd();
    const leftover = peek();
    if (leftover !== null) {
      if (leftover.kind === "rparen") {
        throw new DimSyntaxError(`维度表达式第 ${leftover.start + 1} 个字符处有多余的 )`);
      }
      throw new DimSyntaxError(`维度表达式第 ${later(leftover)} 个字符处缺少运算符`);
    }
  } catch (error) {
    if (error instanceof DimSyntaxError) {
      return error.message;
    }
    throw error;
  }
  if (!hasSymbol) {
    return "维度表达式必须包含至少一个符号（纯数字字符串不是合法维度值；正整数请直接写整数）";
  }
  if (parsed.constant !== null && parsed.constant < 0n) {
    return `维度表达式常量折叠结果为负数（${parsed.constant}），维度不能为负`;
  }
  return null;
}

function dimsItemIssue(item) {
  if (typeof item === "number") {
    if (!Number.isInteger(item) || !Number.isSafeInteger(item)) {
      if (Number.isInteger(item)) {
        return `整数超出安全整数范围 ±${MAX_SAFE_INTEGER}`;
      }
      return "必须是正整数、-1 占位或含符号的维度表达式";
    }
    if (item === -1) {
      return null;
    }
    if (item >= 1) {
      return null;
    }
    return "整数项必须是正整数，或 -1 占位";
  }
  if (typeof item === "string") {
    return dimExpressionIssue(item);
  }
  return "必须是正整数、-1 占位或含符号的维度表达式";
}

function splitDimListItems(inner) {
  const items = [];
  let current = "";
  let quote = "";
  let depth = 0;
  for (let index = 0; index < inner.length; index += 1) {
    const ch = inner[index];
    if (quote !== "") {
      if (ch === quote) {
        quote = "";
      } else if (ch === "\\") {
        return { ok: false, error: "字符串维度不支持转义字符" };
      }
      current += ch;
      continue;
    }
    if (ch === "\"" || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(") {
      depth += 1;
      current += ch;
      continue;
    }
    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      current += ch;
      continue;
    }
    if ((ch === "," || ch === "，") && depth === 0) {
      items.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (quote !== "") {
    return { ok: false, error: "维度数组的引号未闭合" };
  }
  items.push(current);
  return { ok: true, items };
}

/** Validate a real JSON array (types are already decoded, not UI text). */
function validateJsonDimsArray(items, prefix) {
  if (items.length > MAX_DIMS_ITEMS) {
    return { ok: false, error: `${prefix}维度数组最多 ${MAX_DIMS_ITEMS} 项` };
  }
  const values = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const itemLabel = `参数值[${index}]（第 ${index + 1} 项）`;
    if (typeof item === "string") {
      const issue = dimExpressionIssue(item);
      if (issue !== null) {
        return { ok: false, error: `${prefix}${itemLabel}${issue}` };
      }
      values.push(item);
      continue;
    }
    if (typeof item === "number") {
      const issue = dimsItemIssue(item);
      if (issue !== null) {
        return { ok: false, error: `${prefix}${itemLabel}${issue}` };
      }
      values.push(item);
      continue;
    }
    if (item === true || item === false || item === null) {
      return {
        ok: false,
        error: `${prefix}${itemLabel}不能是布尔值或 null；符号 true/false/null 请写成带引号的字符串`,
      };
    }
    return {
      ok: false,
      error: `${prefix}${itemLabel}必须是正整数、-1 占位或含符号的维度表达式（不支持嵌套数组或对象）`,
    };
  }
  return { ok: true, value: values };
}

/** Parse the UI dims text forms into the JSON dims list (strings kept verbatim). */
function parseDimsText(raw, prefix) {
  let inner = raw;
  if (raw.startsWith("[")) {
    if (!raw.endsWith("]")) {
      return { ok: false, error: `${prefix}维度数组缺少右括号 ]` };
    }
    // A real JSON array is validated by its decoded JSON types first: true,
    // false and null stay booleans/null instead of turning into symbol names.
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return validateJsonDimsArray(parsed, prefix);
      }
    } catch {
      // Not JSON (e.g. [B, H, -1] or [B*H, D//H]); fall through to the UI list
      // syntax that also accepts bare symbols and single/double quotes.
    }
    inner = raw.slice(1, -1).trim();
    if (inner === "") {
      return { ok: true, value: [] };
    }
  } else if (raw.startsWith("]") || raw.endsWith("[")) {
    return { ok: false, error: `${prefix}维度数组括号不匹配` };
  }
  const split = splitDimListItems(inner);
  if (!split.ok) {
    return { ok: false, error: `${prefix}${split.error}` };
  }
  const values = [];
  for (let index = 0; index < split.items.length; index += 1) {
    const itemLabel = `参数值[${index}]（第 ${index + 1} 项）`;
    const rawItem = split.items[index];
    const item = rawItem.trim();
    if (item === "") {
      return { ok: false, error: `${prefix}${itemLabel}不能为空` };
    }
    if (item === "true" || item === "false" || item === "null") {
      return {
        ok: false,
        error: `${prefix}${itemLabel}不能把 ${item} 当作符号；符号 ${item} 请写成带引号的字符串`,
      };
    }
    if (item[0] === "\"" || item[0] === "'") {
      const quote = item[0];
      if (item.length < 2 || item[item.length - 1] !== quote) {
        return { ok: false, error: `${prefix}${itemLabel}引号未闭合` };
      }
      const text = item.slice(1, -1);
      if (text.includes("\\")) {
        return { ok: false, error: `${prefix}${itemLabel}字符串维度不支持转义字符` };
      }
      if (text.includes(quote)) {
        return { ok: false, error: `${prefix}${itemLabel}引号内包含非法引号` };
      }
      const issue = dimExpressionIssue(text);
      if (issue !== null) {
        return { ok: false, error: `${prefix}${itemLabel}${issue}` };
      }
      values.push(text);
      continue;
    }
    if (/^-?\d+$/.test(item)) {
      if (item === "-1") {
        values.push(-1);
        continue;
      }
      if (/^[1-9]\d*$/.test(item)) {
        values.push(Number(item));
        continue;
      }
      return { ok: false, error: `${prefix}${itemLabel}整数项必须是正整数，或 -1 占位` };
    }
    const issue = dimExpressionIssue(item);
    if (issue !== null) {
      return { ok: false, error: `${prefix}${itemLabel}${issue}` };
    }
    values.push(item);
  }
  return { ok: true, value: values };
}

export function typeLabel(type) {
  return TYPE_LABELS[type] || `未知类型 ${String(type)}`;
}

function safeText(value) {
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value === "string" || typeof value === "number"
      || typeof value === "boolean") {
    return String(value);
  }
  try {
    const text = JSON.stringify(value);
    return typeof text === "string" ? text : String(value);
  } catch {
    return String(value);
  }
}

/** Text for an editable control; a missing value is the empty string. */
export function formatValueText(defOrType, value) {
  const type = typeof defOrType === "string"
    ? defOrType
    : (isPlainObject(defOrType) ? defOrType.type : "");
  if (value === undefined) {
    return "";
  }
  if (value === null) {
    return "null";
  }
  if (type === "ints") {
    if (Array.isArray(value)) {
      if (value.length === 0) {
        return "[]";
      }
      return value.map((item) => (
        typeof item === "number" || typeof item === "string"
          ? String(item) : safeText(item)
      )).join(", ");
    }
    return safeText(value);
  }
  if (type === "dims") {
    if (Array.isArray(value)) {
      if (value.length === 0) {
        return "[]";
      }
      return value.map((item) => {
        if (typeof item === "string") {
          // Bare JSON literal words are rejected as list items; quote a real
          // symbol with the same spelling so it survives an edit round-trip.
          if (item === "true" || item === "false" || item === "null") {
            return JSON.stringify(item);
          }
          return item;
        }
        return typeof item === "number" ? String(item) : safeText(item);
      }).join(", ");
    }
    return safeText(value);
  }
  if (type === "bool") {
    return typeof value === "boolean" ? String(value) : safeText(value);
  }
  return safeText(value);
}

/** A human readable type/default/constraints line for one parameter. */
export function constraintText(def) {
  if (!isPlainObject(def)) {
    return "";
  }
  const parts = [typeLabel(def.type)];
  if (def.type === "enum" && Array.isArray(def.choices)) {
    parts.push(`可选：${def.choices.map((item) => JSON.stringify(item)).join(" / ")}`);
  }
  if (own(def, "min")) {
    parts.push(`最小 ${safeText(def.min)}`);
  }
  if (own(def, "max")) {
    parts.push(`最大 ${safeText(def.max)}`);
  }
  if (own(def, "default")) {
    const shown = formatValueText(def, def.default).replace(/\s*\n\s*/g, " ");
    parts.push(`默认 ${shown === "" ? "\"\"" : shown}`);
  } else {
    parts.push("必填（无默认）");
  }
  return parts.join(" · ");
}

/** Hint text for one parameter row, including its description when present. */
export function parameterHintText(def) {
  const base = constraintText(def);
  if (isPlainObject(def) && typeof def.description === "string"
      && def.description.trim() !== "") {
    return `${base} · ${def.description.trim()}`;
  }
  return base;
}

export function descriptionIssue(raw) {
  if (raw === undefined) {
    return null;
  }
  if (typeof raw !== "string") {
    return "描述必须是字符串";
  }
  if (hasLoneSurrogate(raw)) {
    return "描述包含非法的 Unicode 代理项字符";
  }
  const count = countChars(raw);
  if (count > DESCRIPTION_MAX) {
    return `描述最多 ${DESCRIPTION_MAX} 个字符（当前 ${count} 个）`;
  }
  return null;
}

export function validateDescription(raw) {
  const issue = descriptionIssue(raw);
  const value = typeof raw === "string" ? raw : "";
  if (issue !== null) {
    return { ok: false, value, error: issue };
  }
  return { ok: true, value: raw === undefined ? "" : raw };
}

function numberIssue(def, value, name, what = "值") {
  const prefix = name ? `参数 ${name}: ` : "";
  const type = def.type;
  if (type === "int") {
    if (typeof value !== "number" || !Number.isInteger(value)) {
      return `${prefix}${what}必须是整数`;
    }
    if (!Number.isSafeInteger(value)) {
      return `${prefix}${what}超出安全整数范围 ±${MAX_SAFE_INTEGER}`;
    }
  } else {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return `${prefix}${what}必须是有限数值`;
    }
    if (Number.isInteger(value) && Math.abs(value) > MAX_SAFE_INTEGER) {
      return `${prefix}${what}超出安全整数范围 ±${MAX_SAFE_INTEGER}`;
    }
  }
  if (own(def, "min") && value < def.min) {
    return `${prefix}${what} ${value} 小于最小值 ${def.min}`;
  }
  if (own(def, "max") && value > def.max) {
    return `${prefix}${what} ${value} 大于最大值 ${def.max}`;
  }
  return null;
}

/** Validate one concrete literal value (never a reference) against a def. */
export function validateParamValue(def, value, name = "") {
  const prefix = name ? `参数 ${name}: ` : "";
  if (!isPlainObject(def)) {
    return { ok: false, error: `${prefix}参数定义必须是对象` };
  }
  const type = def.type;
  if (value === null || value === undefined) {
    return { ok: false, error: `${prefix}值不能为空` };
  }
  if (type === "int" || type === "float") {
    const issue = numberIssue(def, value, name, "值");
    return issue === null ? { ok: true, value } : { ok: false, error: issue };
  }
  if (type === "bool") {
    if (typeof value !== "boolean") {
      return { ok: false, error: `${prefix}值必须是布尔值` };
    }
    return { ok: true, value };
  }
  if (type === "string") {
    if (typeof value !== "string") {
      return { ok: false, error: `${prefix}值必须是字符串` };
    }
    if (hasLoneSurrogate(value)) {
      return { ok: false, error: `${prefix}字符串包含非法的 Unicode 代理项字符` };
    }
    if (countChars(value) > MAX_TEXT_CHARS) {
      return { ok: false, error: `${prefix}字符串最多 ${MAX_TEXT_CHARS} 个字符` };
    }
    return { ok: true, value };
  }
  if (type === "enum") {
    if (typeof value !== "string" || !Array.isArray(def.choices)
        || !def.choices.includes(value)) {
      return { ok: false, error: `${prefix}值必须是 choices 中的一项` };
    }
    return { ok: true, value };
  }
  if (type === "ints") {
    if (!Array.isArray(value)) {
      return { ok: false, error: `${prefix}值必须是整数数组` };
    }
    if (value.length > MAX_INTS_ITEMS) {
      return { ok: false, error: `${prefix}值最多 ${MAX_INTS_ITEMS} 个整数` };
    }
    for (const item of value) {
      if (typeof item !== "number" || !Number.isInteger(item)) {
        return { ok: false, error: `${prefix}值只能包含整数` };
      }
      if (!Number.isSafeInteger(item)) {
        return { ok: false, error: `${prefix}值包含超出安全整数范围 ±${MAX_SAFE_INTEGER} 的整数` };
      }
    }
    return { ok: true, value };
  }
  if (type === "dims") {
    if (!Array.isArray(value)) {
      return { ok: false, error: `${prefix}值必须是维度数组` };
    }
    if (value.length > MAX_DIMS_ITEMS) {
      return { ok: false, error: `${prefix}维度数组最多 ${MAX_DIMS_ITEMS} 项` };
    }
    for (let index = 0; index < value.length; index += 1) {
      const issue = dimsItemIssue(value[index]);
      if (issue !== null) {
        return { ok: false, error: `${prefix}参数值[${index}]（第 ${index + 1} 项）${issue}` };
      }
    }
    return { ok: true, value: value.slice() };
  }
  if (type === "dim") {
    if (typeof value === "number") {
      if (!Number.isSafeInteger(value) || value < 1) {
        return { ok: false, error: `${prefix}值必须是正整数、单个合法符号或含符号的维度表达式` };
      }
      return { ok: true, value };
    }
    if (typeof value === "string") {
      const issue = dimExpressionIssue(value);
      if (issue !== null) {
        return { ok: false, error: `${prefix}${issue}` };
      }
      return { ok: true, value };
    }
    return { ok: false, error: `${prefix}值必须是正整数、单个合法符号或含符号的维度表达式` };
  }
  return { ok: false, error: `${prefix}未知类型 ${JSON.stringify(type)}` };
}

function parseIntListText(raw, prefix) {
  let items;
  if (raw.startsWith("[")) {
    try {
      items = JSON.parse(raw);
    } catch {
      return { ok: false, error: `${prefix}值必须是整数数组` };
    }
    if (!Array.isArray(items)) {
      return { ok: false, error: `${prefix}值必须是整数数组` };
    }
  } else {
    const tokens = raw.split(/[\s,，]+/u).filter((token) => token !== "");
    if (tokens.length === 0) {
      return { ok: false, error: `${prefix}值必须是整数数组` };
    }
    items = [];
    for (const token of tokens) {
      if (!INT_TEXT_RE.test(token)) {
        return { ok: false, error: `${prefix}值只能包含整数` };
      }
      items.push(Number(token));
    }
  }
  if (items.length > MAX_INTS_ITEMS) {
    return { ok: false, error: `${prefix}值最多 ${MAX_INTS_ITEMS} 个整数` };
  }
  for (const item of items) {
    if (typeof item !== "number" || !Number.isInteger(item)) {
      return { ok: false, error: `${prefix}值只能包含整数` };
    }
    if (!Number.isSafeInteger(item)) {
      return { ok: false, error: `${prefix}值包含超出安全整数范围 ±${MAX_SAFE_INTEGER} 的整数` };
    }
  }
  return { ok: true, value: items };
}

/**
 * Parse one form text for a parameter of `def.type`.  Empty text means "no
 * explicit value" unless `explicit` is true (the form's explicit-empty-string
 * toggle); callers then fall back to the default or report a missing value.
 * Never writes a default.  Enum values keep their exact whitespace.
 */
export function parseValueText(def, text, name = "", explicit = false) {
  if (!isPlainObject(def)) {
    return { ok: false, error: "参数定义必须是对象" };
  }
  if (text === undefined) {
    return { ok: true, unset: true };
  }
  if (text === null) {
    return { ok: false, error: name ? `参数 ${name}: 值不能为空` : "值不能为空" };
  }
  const prefix = name ? `参数 ${name}: ` : "";
  const type = def.type;
  let raw = typeof text === "string" ? text : String(text);
  if (type !== "string" && type !== "enum") {
    raw = raw.trim();
  }
  if (raw === "" && explicit !== true) {
    return { ok: true, unset: true };
  }
  if (type === "string") {
    if (hasLoneSurrogate(raw)) {
      return { ok: false, error: `${prefix}字符串包含非法的 Unicode 代理项字符` };
    }
    if (countChars(raw) > MAX_TEXT_CHARS) {
      return { ok: false, error: `${prefix}字符串最多 ${MAX_TEXT_CHARS} 个字符` };
    }
    return { ok: true, value: raw };
  }
  if (type === "enum") {
    return validateParamValue(def, raw, name);
  }
  if (type === "bool") {
    if (raw !== "true" && raw !== "false") {
      return { ok: false, error: `${prefix}值必须是 true 或 false` };
    }
    return { ok: true, value: raw === "true" };
  }
  if (type === "int") {
    if (!INT_TEXT_RE.test(raw)) {
      return { ok: false, error: `${prefix}值必须是整数` };
    }
    const value = Number(raw);
    if (!Number.isSafeInteger(value)) {
      return { ok: false, error: `${prefix}值超出安全整数范围 ±${MAX_SAFE_INTEGER}` };
    }
    const checked = validateParamValue(def, value, name);
    return checked.ok ? checked : { ok: false, error: checked.error };
  }
  if (type === "float") {
    if (!FLOAT_TEXT_RE.test(raw)) {
      return { ok: false, error: `${prefix}值必须是数值` };
    }
    const value = Number(raw);
    if (!Number.isFinite(value)) {
      return { ok: false, error: `${prefix}值必须是有限数值` };
    }
    if (Number.isInteger(value) && Math.abs(value) > MAX_SAFE_INTEGER
        && !/[.eE]/.test(raw)) {
      return { ok: false, error: `${prefix}值超出安全整数范围 ±${MAX_SAFE_INTEGER}` };
    }
    const checked = validateParamValue(def, value, name);
    return checked.ok ? checked : { ok: false, error: checked.error };
  }
  if (type === "ints") {
    const parsed = parseIntListText(raw, prefix);
    if (!parsed.ok) {
      return parsed;
    }
    return validateParamValue(def, parsed.value, name);
  }
  if (type === "dims") {
    const parsed = parseDimsText(raw, prefix);
    if (!parsed.ok) {
      return parsed;
    }
    return validateParamValue(def, parsed.value, name);
  }
  if (type === "dim") {
    if (/^[1-9]\d*$/.test(raw)) {
      const value = Number(raw);
      if (!Number.isSafeInteger(value)) {
        return { ok: false, error: `${prefix}值超出安全整数范围 ±${MAX_SAFE_INTEGER}` };
      }
      return validateParamValue(def, value, name);
    }
    const issue = dimExpressionIssue(raw);
    if (issue !== null) {
      return { ok: false, error: `${prefix}${issue}` };
    }
    return { ok: true, value: raw };
  }
  return { ok: false, error: `${prefix}未知类型 ${JSON.stringify(type)}` };
}

/** Whether a value looks like a parameter reference (even a malformed one). */
export function isParamRef(value) {
  return isPlainObject(value) && own(value, "$param");
}

export function isExactParamRef(value) {
  return isPlainObject(value) && Object.keys(value).length === 1 && own(value, "$param")
    && typeof value.$param === "string" && isValidParamName(value.$param);
}

export function controlFromParamValue(def, value) {
  if (value === undefined) {
    return { mode: "literal", text: "", ref: "", explicitEmpty: false };
  }
  if (isParamRef(value)) {
    return {
      mode: "ref",
      text: "",
      ref: typeof value.$param === "string" ? value.$param : "",
      explicitEmpty: false,
    };
  }
  // A stored empty string (string, or an enum whose choices include "") is an
  // explicit value distinct from an unset control that falls back to default.
  return {
    mode: "literal",
    text: formatValueText(def, value),
    ref: "",
    explicitEmpty: value === "",
  };
}

// Enum selects encode options by index so an empty-string choice and choices
// with surrounding whitespace never collide with the "unset" placeholder.
const ENUM_UNSET_VALUE = "__meta_enum_unset__";
const ENUM_NONE_VALUE = "__meta_enum_none__";
const ENUM_CHOICE_PREFIX = "__meta_enum_choice_";
const ENUM_INVALID_PREFIX = "__meta_enum_invalid_";

function enumChoiceValue(index) {
  return `${ENUM_CHOICE_PREFIX}${index}__`;
}

/** Readable label for one enum choice, including empty/whitespace values. */
export function enumChoiceLabel(choice) {
  if (choice === "") {
    return "（空字符串）";
  }
  if (typeof choice === "string" && (choice.trim() !== choice || /[\n\r\t]/.test(choice))) {
    return `（含空白：${JSON.stringify(choice)}）`;
  }
  return String(choice);
}

/** Decode one encoded enum option value back to its choice text. */
export function decodeEnumSelection(def, encoded) {
  const choices = isPlainObject(def) && Array.isArray(def.choices) ? def.choices : [];
  if (encoded === ENUM_UNSET_VALUE) return { kind: "unset", value: "" };
  if (encoded === ENUM_NONE_VALUE) return { kind: "none", value: "" };
  if (typeof encoded === "string" && encoded.startsWith(ENUM_CHOICE_PREFIX) && encoded.endsWith("__")) {
    const index = Number(encoded.slice(ENUM_CHOICE_PREFIX.length, -2));
    if (Number.isInteger(index) && index >= 0 && index < choices.length) {
      return { kind: "choice", value: choices[index] };
    }
  }
  return { kind: "invalid", value: "" };
}

/** Options + selected value for an enum parameter value control. */
export function enumValueOptions(def, control = {}) {
  const choices = isPlainObject(def) && Array.isArray(def.choices) ? def.choices : [];
  const options = [{
    value: ENUM_UNSET_VALUE,
    label: isPlainObject(def) && own(def, "default")
      ? `使用默认（${enumChoiceLabel(def.default)}）` : "未设置（必填）",
  }];
  choices.forEach((choice, index) => {
    options.push({ value: enumChoiceValue(index), label: enumChoiceLabel(choice) });
  });
  const text = typeof control.text === "string" ? control.text : "";
  let selected = ENUM_UNSET_VALUE;
  if (text === "") {
    if (control.explicitEmpty === true) {
      const index = choices.indexOf("");
      if (index >= 0) {
        selected = enumChoiceValue(index);
      } else {
        options.push({ value: ENUM_INVALID_PREFIX + "empty__", label: "（无效值：空字符串）" });
        selected = ENUM_INVALID_PREFIX + "empty__";
      }
    }
  } else {
    const index = choices.indexOf(text);
    if (index >= 0) {
      selected = enumChoiceValue(index);
    } else {
      options.push({ value: ENUM_INVALID_PREFIX + "current__", label: `（无效值：${JSON.stringify(text)}）` });
      selected = ENUM_INVALID_PREFIX + "current__";
    }
  }
  return { options, selected };
}

/** Options + selected value for an enum default control in the defs table. */
export function enumDefaultOptions(def, row = {}) {
  const choices = isPlainObject(def) && Array.isArray(def.choices) ? def.choices : [];
  const options = [{ value: ENUM_NONE_VALUE, label: "不设默认（必填）" }];
  choices.forEach((choice, index) => {
    options.push({ value: enumChoiceValue(index), label: enumChoiceLabel(choice) });
  });
  const wantsDefault = row.hasDefault === true
    || (typeof row.defaultText === "string" && row.defaultText !== "");
  let selected = ENUM_NONE_VALUE;
  if (wantsDefault) {
    const text = typeof row.defaultText === "string" ? row.defaultText : "";
    const index = choices.indexOf(text);
    if (index >= 0) {
      selected = enumChoiceValue(index);
    } else {
      options.push({
        value: ENUM_INVALID_PREFIX + "default__",
        label: text === "" ? "（无效默认值：空字符串）" : `（无效默认值：${JSON.stringify(text)}）`,
      });
      selected = ENUM_INVALID_PREFIX + "default__";
    }
  }
  return { options, selected };
}

// --- paramDefs validation -------------------------------------------------

function defErrors(name, body) {
  const errors = [];
  const label = typeof name === "string" && name !== "" ? `参数 ${name}: ` : "参数: ";
  const add = (field, message) => {
    errors.push({ name: typeof name === "string" ? name : null, field, message: `${label}${message}` });
  };
  if (!isPlainObject(body)) {
    add("def", "定义必须是对象");
    return errors;
  }
  for (const key of Object.keys(body)) {
    if (!DEF_FIELD_SET.has(key)) {
      add(key, `未知字段 ${JSON.stringify(key)}`);
    }
  }
  if (!own(body, "type")) {
    add("type", "缺少 type");
  } else if (typeof body.type !== "string" || !PARAM_TYPES.includes(body.type)) {
    add("type", `type 必须是 ${PARAM_TYPES.join("/")} 之一`);
  }
  const type = body.type;
  if (own(body, "description")) {
    if (body.description === null) {
      add("description", "description 不能为 null");
    } else if (typeof body.description !== "string") {
      add("description", "description 必须是字符串");
    } else if (hasLoneSurrogate(body.description)) {
      add("description", "description 包含非法的 Unicode 代理项字符");
    } else if (countChars(body.description) > MAX_TEXT_CHARS) {
      add("description", `description 最多 ${MAX_TEXT_CHARS} 个字符`);
    }
  }
  const hasDefault = own(body, "default");
  if (own(body, "required")) {
    if (typeof body.required !== "boolean") {
      add("required", "required 必须是布尔值");
    } else if (body.required && hasDefault) {
      add("required", "required:true 不能同时声明 default");
    } else if (!body.required && !hasDefault) {
      add("required", "required:false 必须同时声明 default");
    }
  }
  if (own(body, "choices")) {
    if (type !== "enum") {
      add("choices", "choices 只适用于 enum 类型");
    } else if (!Array.isArray(body.choices) || body.choices.length === 0) {
      add("choices", "choices 必须是非空字符串数组");
    } else if (body.choices.length > 64) {
      add("choices", "choices 最多 64 项");
    } else {
      const seen = new Set();
      for (const item of body.choices) {
        if (typeof item !== "string") {
          add("choices", "choices 只能包含字符串");
          break;
        }
        if (hasLoneSurrogate(item) || countChars(item) > MAX_TEXT_CHARS) {
          add("choices", "choices 选项必须是合法的有限文本");
          break;
        }
        if (seen.has(item)) {
          add("choices", `choices 不能包含重复项 ${JSON.stringify(item)}`);
          break;
        }
        seen.add(item);
      }
    }
  }
  if (type === "enum" && !own(body, "choices")) {
    add("choices", "enum 类型需要非空的 choices");
  }
  const hasMin = own(body, "min");
  const hasMax = own(body, "max");
  if (hasMin || hasMax) {
    if (type !== "int" && type !== "float") {
      add("min", "min/max 只适用于 int 或 float 类型");
    } else {
      let boundsOk = true;
      for (const key of ["min", "max"]) {
        if (!own(body, key)) {
          continue;
        }
        const value = body[key];
        if (type === "int") {
          if (typeof value !== "number" || !Number.isInteger(value)) {
            add(key, `${key} 必须是整数`);
            boundsOk = false;
          } else if (!Number.isSafeInteger(value)) {
            add(key, `${key} 超出安全整数范围 ±${MAX_SAFE_INTEGER}`);
            boundsOk = false;
          }
        } else if (typeof value !== "number" || !Number.isFinite(value)) {
          add(key, `${key} 必须是有限数值`);
          boundsOk = false;
        } else if (Number.isInteger(value) && Math.abs(value) > MAX_SAFE_INTEGER) {
          add(key, `${key} 超出安全整数范围 ±${MAX_SAFE_INTEGER}`);
          boundsOk = false;
        }
      }
      if (boundsOk && hasMin && hasMax && body.min > body.max) {
        add("min", "min 不能大于 max");
      }
    }
  }
  if (hasDefault) {
    const checked = validateParamValue(body, body.default, "");
    if (!checked.ok) {
      add("default", `default 值无效：${checked.error}`);
    }
  }
  return errors;
}

function copyJsonValue(value) {
  if (Array.isArray(value)) {
    return value.map(copyJsonValue);
  }
  if (isPlainObject(value)) {
    const copy = {};
    for (const key of Object.keys(value)) {
      Object.defineProperty(copy, key, {
        value: copyJsonValue(value[key]), enumerable: true, writable: true, configurable: true,
      });
    }
    return copy;
  }
  return value;
}

/**
 * Validate a paramDefs object.  Returns a copy of the valid entries with
 * exactly the fields that were written (like the Python `validate_defs`),
 * plus a flat list of errors naming the parameter.
 */
export function validateDefs(raw) {
  if (raw === undefined) {
    return { ok: true, defs: {}, errors: [] };
  }
  if (!isPlainObject(raw)) {
    return {
      ok: false, defs: {},
      errors: [{ name: null, field: "paramDefs", message: "paramDefs 必须是对象" }],
    };
  }
  const errors = [];
  const names = Object.keys(raw);
  if (names.length > MAX_PARAMS) {
    errors.push({ name: null, field: "paramDefs", message: `paramDefs 最多 ${MAX_PARAMS} 个参数` });
  }
  const defs = {};
  for (const name of names) {
    if (!isValidParamName(name)) {
      errors.push({
        name: String(name),
        field: "name",
        message: `参数名不合法: ${JSON.stringify(name)}（需匹配 [A-Za-z][A-Za-z0-9_]{0,31}，不能是 Python 关键字或保留名）`,
      });
      continue;
    }
    const body = raw[name];
    const rowErrors = defErrors(name, body);
    if (rowErrors.length > 0) {
      errors.push(...rowErrors);
    } else {
      defs[name] = copyJsonValue(body);
    }
  }
  return { ok: errors.length === 0, defs, errors };
}

export function validateDef(name, body) {
  const errors = [];
  if (!isValidParamName(name)) {
    errors.push({
      name: String(name),
      field: "name",
      message: `参数名不合法: ${JSON.stringify(name)}（需匹配 [A-Za-z][A-Za-z0-9_]{0,31}，不能是 Python 关键字或保留名）`,
    });
  }
  errors.push(...defErrors(name, body));
  return { ok: errors.length === 0, errors };
}

/** Validate one explicit params mapping against definitions (UI-level check). */
export function validateParams(rawDefs, values, options = {}) {
  const defsInfo = validateDefs(rawDefs);
  const errors = defsInfo.errors.map((item) => ({ name: item.name, field: item.field, message: item.message }));
  if (values !== undefined && !isPlainObject(values)) {
    errors.push({ name: null, field: "params", message: "参数值必须是对象" });
    return { ok: false, params: {}, errors };
  }
  const vals = values === undefined ? {} : values;
  const rawNames = isPlainObject(rawDefs) ? Object.keys(rawDefs) : [];
  for (const key of Object.keys(vals)) {
    if (!rawNames.includes(key)) {
      errors.push({ name: key, field: "params", message: `未知参数: ${key}` });
    }
  }
  const refDefs = isPlainObject(options.refDefs) ? options.refDefs : null;
  const params = {};
  const seenErrors = new Set();
  const pushError = (name, message) => {
    const key = `${name}:${message}`;
    if (seenErrors.has(key)) {
      return;
    }
    seenErrors.add(key);
    errors.push({ name, field: "params", message });
  };
  for (const [name, def] of Object.entries(defsInfo.defs)) {
    if (own(vals, name)) {
      const raw = vals[name];
      if (raw === null) {
        pushError(name, `参数 ${name}: 值不能为空`);
        continue;
      }
      if (isPlainObject(raw)) {
        if (Object.keys(raw).length !== 1 || !own(raw, "$param")) {
          pushError(name, `参数 ${name}: 参数引用必须恰好是 {"$param": 参数名}`);
          continue;
        }
        const ref = raw.$param;
        if (typeof ref !== "string" || ref === "") {
          pushError(name, `参数 ${name}: 参数引用名必须是非空字符串`);
          continue;
        }
        if (!isValidParamName(ref)) {
          pushError(name, `参数 ${name}: 参数引用名不合法: ${JSON.stringify(ref)}`);
          continue;
        }
        if (refDefs === null || !own(refDefs, ref)) {
          pushError(name, `参数 ${name}: 引用的上级参数 ${ref} 未声明`);
          continue;
        }
        params[name] = { $param: ref };
      } else {
        const checked = validateParamValue(def, raw, name);
        if (!checked.ok) {
          pushError(name, checked.error);
        } else {
          params[name] = copyJsonValue(checked.value);
        }
      }
    } else if (!own(def, "default")) {
      pushError(name, `参数 ${name}: 缺少必填参数值`);
    }
  }
  return { ok: errors.length === 0, params, errors };
}

// --- form controls --------------------------------------------------------

/**
 * Evaluate form controls for an already validated `defs` map.  Each control
 * is `{ mode: "literal"|"ref", text, ref, id?, name }`; `refDefs` lists the
 * parameters declared in the direct parent scope (null when references are
 * not allowed).  Returns the explicit params mapping (`params`), never
 * filling defaults, and errors with the parameter name.
 */
export function evaluateParamControls(defs, controls, options = {}) {
  const refDefs = isPlainObject(options.refDefs) ? options.refDefs : null;
  const errors = [];
  const errorsByName = Object.create(null);
  const params = {};
  const byName = new Map();
  for (const control of Array.isArray(controls) ? controls : []) {
    if (!isPlainObject(control) || typeof control.name !== "string") {
      continue;
    }
    if (!byName.has(control.name)) {
      byName.set(control.name, control);
    }
  }
  const addError = (name, message) => {
    errors.push({ name, message });
    if (name && !own(errorsByName, name)) {
      errorsByName[name] = message;
    }
  };
  for (const [name, def] of Object.entries(isPlainObject(defs) ? defs : {})) {
    const control = byName.get(name) || { mode: "literal", text: "", ref: "" };
    const mode = control.mode === "ref" ? "ref" : "literal";
    if (mode === "ref") {
      const ref = typeof control.ref === "string" ? control.ref.trim() : "";
      if (ref === "") {
        addError(name, `参数 ${name}: 请选择要引用的上级参数`);
      } else if (!isValidParamName(ref)) {
        addError(name, `参数 ${name}: 参数引用名不合法: ${JSON.stringify(ref)}`);
      } else if (refDefs === null || !own(refDefs, ref)) {
        addError(name, `参数 ${name}: 引用的上级参数 ${ref} 未声明`);
      } else {
        params[name] = { $param: ref };
      }
      continue;
    }
    const text = control.text === undefined || control.text === null
      ? "" : String(control.text);
    const explicit = control.explicitEmpty === true;
    if (text === "" && !explicit) {
      // A blank, non-explicit control means "no explicit value" (default or missing).
      if (!own(def, "default")) {
        addError(name, `参数 ${name}: 缺少必填参数值`);
      }
      continue;
    }
    const parsed = parseValueText(def, text, name, explicit);
    if (!parsed.ok) {
      addError(name, parsed.error);
      continue;
    }
    if (parsed.unset) {
      if (!own(def, "default")) {
        addError(name, `参数 ${name}: 缺少必填参数值`);
      }
      continue;
    }
    params[name] = copyJsonValue(parsed.value);
  }
  for (const key of Array.isArray(options.unknownKeys) ? options.unknownKeys : []) {
    if (typeof key === "string" && key !== "") {
      addError(key, `未知参数: ${key}`);
    }
  }
  return { ok: errors.length === 0, params, errors, errorsByName };
}

/**
 * Editable table model for a paramDefs object.  Rows keep raw form text so
 * invalid input from an imported document stays visible and editable;
 * ids are stable across renames so their instance values can follow a row.
 */
export function rowsFromDefs(defs) {
  const rows = [];
  let nextId = 1;
  const source = isPlainObject(defs) ? defs : {};
  for (const name of Object.keys(source)) {
    const body = isPlainObject(source[name]) ? source[name] : {};
    const type = typeof body.type === "string" ? body.type : "";
    const hasDefault = own(body, "default");
    const choicesText = Array.isArray(body.choices)
      ? JSON.stringify(body.choices)
      : (own(body, "choices") ? safeText(body.choices) : "");
    rows.push({
      id: nextId,
      name,
      type,
      hasDefault,
      defaultText: hasDefault ? formatValueText(type, body.default) : "",
      description: typeof body.description === "string" ? body.description : "",
      descriptionPresent: own(body, "description"),
      required: own(body, "required") && typeof body.required === "boolean" ? body.required : null,
      minText: own(body, "min") ? formatValueText(type, body.min) : "",
      maxText: own(body, "max") ? formatValueText(type, body.max) : "",
      choicesText,
    });
    nextId += 1;
  }
  return rows;
}

export function newDefRow(id, overrides = {}) {
  return {
    id,
    name: "",
    type: "int",
    hasDefault: false,
    defaultText: "",
    description: "",
    descriptionPresent: false,
    required: null,
    minText: "",
    maxText: "",
    choicesText: "",
    ...overrides,
  };
}

/** Parse the comma/newline separated choices text used by the defs editor. */
export function parseChoicesText(text) {
  const raw = typeof text === "string" ? text : "";
  if (raw.trim() === "") {
    return { ok: false, error: "choices 必须是非空字符串数组" };
  }
  let items;
  if (raw.trim().startsWith("[")) {
    try {
      items = JSON.parse(raw);
    } catch {
      return { ok: false, error: "choices JSON 数组格式错误" };
    }
    if (!Array.isArray(items) || items.some((item) => typeof item !== "string")) {
      return { ok: false, error: "choices 必须是非空字符串数组" };
    }
  } else {
    items = raw.split(/[,，\n]/).map((item) => item.trim());
    if (items.some((item) => item === "")) {
      return { ok: false, error: "choices 选项不能为空" };
    }
  }
  if (items.length === 0) {
    return { ok: false, error: "choices 必须是非空字符串数组" };
  }
  if (items.length > 64) {
    return { ok: false, error: "choices 最多 64 项" };
  }
  const seen = new Set();
  for (const item of items) {
    if (seen.has(item)) {
      return { ok: false, error: `choices 不能包含重复项 ${JSON.stringify(item)}` };
    }
    if (hasLoneSurrogate(item) || countChars(item) > MAX_TEXT_CHARS) {
      return { ok: false, error: "choices 选项必须是合法的有限文本" };
    }
    seen.add(item);
  }
  return { ok: true, choices: items };
}

function parseBoundText(type, text, label) {
  const raw = typeof text === "string" ? text.trim() : "";
  if (raw === "") {
    return { ok: true, unset: true };
  }
  if (!FLOAT_TEXT_RE.test(raw)) {
    return { ok: false, error: `${label} 必须是${type === "int" ? "整数" : "有限数值"}` };
  }
  const value = Number(raw);
  if (type === "int") {
    if (!Number.isInteger(value) || !Number.isSafeInteger(value)) {
      return { ok: false, error: `${label} 必须是安全整数` };
    }
    return { ok: true, value };
  }
  if (!Number.isFinite(value)) {
    return { ok: false, error: `${label} 必须是有限数值` };
  }
  if (Number.isInteger(value) && Math.abs(value) > MAX_SAFE_INTEGER) {
    return { ok: false, error: `${label} 超出安全整数范围 ±${MAX_SAFE_INTEGER}` };
  }
  return { ok: true, value };
}

/**
 * Build a paramDefs object from editable rows.  Returns the best-effort
 * definitions (valid names/types) for the parameter controls, plus row
 * errors `{rowId, field, message}`.  Defaults/ranges/choices are validated
 * with the shared rules; untouched fields are not written.
 */
export function rowsToDefs(rows) {
  const errors = [];
  const defs = {};
  const seenNames = new Set();
  let ordinal = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    ordinal += 1;
    const rowId = row && row.id !== undefined ? row.id : `row-${ordinal}`;
    const rawName = row && typeof row.name === "string" ? row.name.trim() : "";
    const label = rawName !== "" ? `参数 ${rawName}: ` : `第 ${ordinal} 个参数: `;
    const add = (field, message) => {
      errors.push({ rowId, field, message: `${label}${message}` });
    };
    const type = row && typeof row.type === "string" ? row.type : "";
    let rowValid = true;
    if (rawName === "") {
      add("name", "参数名不能为空");
      rowValid = false;
    } else if (!isValidParamName(rawName)) {
      add("name", "参数名需匹配 [A-Za-z][A-Za-z0-9_]{0,31}，不能是 Python 关键字或保留名");
      rowValid = false;
    } else if (seenNames.has(rawName)) {
      add("name", `参数名重复: ${rawName}`);
      rowValid = false;
    }
    if (type === "" || !PARAM_TYPES.includes(type)) {
      add("type", `type 必须是 ${PARAM_TYPES.join("/")} 之一`);
      rowValid = false;
    }
    const def = {};
    if (type !== "") {
      def.type = type;
    }
    const description = row && typeof row.description === "string" ? row.description : "";
    const descriptionWanted = Boolean(row && row.descriptionPresent === true) || description !== "";
    if (descriptionWanted) {
      if (hasLoneSurrogate(description)) {
        add("description", "description 包含非法的 Unicode 代理项字符");
      } else if (countChars(description) > MAX_TEXT_CHARS) {
        add("description", `description 最多 ${MAX_TEXT_CHARS} 个字符`);
      } else {
        def.description = description;
      }
    }
    if (type === "enum") {
      const parsed = parseChoicesText(row && row.choicesText);
      if (!parsed.ok) {
        add("choices", parsed.error);
      } else {
        def.choices = parsed.choices;
      }
    } else if (row && typeof row.choicesText === "string" && row.choicesText.trim() !== "") {
      add("choices", "choices 只适用于 enum 类型");
    }
    if (type === "int" || type === "float") {
      let boundsOk = true;
      for (const [key, text] of [["min", row && row.minText], ["max", row && row.maxText]]) {
        const parsed = parseBoundText(type, text, key);
        if (!parsed.ok) {
          add(key, parsed.error);
          boundsOk = false;
        } else if (!parsed.unset) {
          def[key] = parsed.value;
        }
      }
      if (boundsOk && own(def, "min") && own(def, "max") && def.min > def.max) {
        add("min", "min 不能大于 max");
      }
    } else if (row && ((typeof row.minText === "string" && row.minText.trim() !== "")
      || (typeof row.maxText === "string" && row.maxText.trim() !== ""))) {
      add("min", "min/max 只适用于 int 或 float 类型");
    }
    const wantsDefault = Boolean(row && (row.hasDefault === true
      || (typeof row.defaultText === "string" && row.defaultText !== "")));
    if (row && row.required === true && !wantsDefault) {
      def.required = true;
    } else if (row && row.required === false && wantsDefault) {
      def.required = false;
    }
    if (wantsDefault && type !== "") {
      const defaultText = row && typeof row.defaultText === "string" ? row.defaultText : "";
      if (defaultText === "" && type === "string") {
        def.default = "";
      } else if (defaultText === "") {
        add("default", "默认值不能为空（没有默认值请留空）");
      } else if (type === "bool") {
        if (defaultText !== "true" && defaultText !== "false") {
          add("default", "default 必须是 true 或 false");
        } else {
          def.default = defaultText === "true";
        }
      } else if (type === "enum") {
        if (Array.isArray(def.choices) && !def.choices.includes(defaultText)) {
          add("default", "default 必须是 choices 中的一项");
        } else {
          def.default = defaultText;
        }
      } else {
        const parsed = parseValueText(def, defaultText, "");
        if (!parsed.ok) {
          add("default", `default 值无效：${parsed.error}`);
        } else if (parsed.unset) {
          add("default", "默认值不能为空（没有默认值请留空）");
        } else {
          def.default = parsed.value;
        }
      }
    }
    // An explicit required flag survives only while it agrees with whether a
    // default is present.  Adding a default to a required:true row (or clearing
    // the default of a required:false row) in the UI drops the stale flag
    // instead of producing a forbidden required/default combination.
    if (rowValid) {
      seenNames.add(rawName);
      defs[rawName] = def;
    }
  }
  return { ok: errors.length === 0, defs, errors };
}

// --- comparison & axis ----------------------------------------------------

function canonicalValue(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalValue);
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) {
        Object.defineProperty(out, key, {
          value: canonicalValue(value[key]), enumerable: true, writable: true, configurable: true,
        });
      }
    }
    return out;
  }
  return value;
}

export function deepEqual(left, right) {
  return JSON.stringify(canonicalValue(left)) === JSON.stringify(canonicalValue(right));
}

/** Parse a literal axis text; empty means "not set" (operator default). */
export function parseAxisText(text) {
  const raw = typeof text === "string" ? text.trim() : "";
  if (raw === "") {
    return { ok: true, unset: true };
  }
  if (!INT_TEXT_RE.test(raw)) {
    return { ok: false, error: "axis 必须是整数（如 0、1、-1）" };
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    return { ok: false, error: `axis 超出安全整数范围 ±${MAX_SAFE_INTEGER}` };
  }
  return { ok: true, value };
}

/** Validate one `{mode,text,ref}` axis control against direct-parent defs. */
export function validateAxisControl(control, refDefs) {
  const mode = control && control.mode === "ref" ? "ref" : "literal";
  if (mode === "ref") {
    const ref = control && typeof control.ref === "string" ? control.ref.trim() : "";
    if (ref === "") {
      return { ok: false, error: "axis: 请选择要引用的上级参数" };
    }
    if (!isValidParamName(ref)) {
      return { ok: false, error: `axis: 引用的参数名不合法: ${JSON.stringify(ref)}` };
    }
    const defs = isPlainObject(refDefs) ? refDefs : null;
    if (defs === null || !own(defs, ref)) {
      return { ok: false, error: `axis: 引用的上级参数 ${ref} 未声明` };
    }
    const body = defs[ref];
    const typ = isPlainObject(body) ? body.type : null;
    if (typ !== "int") {
      return { ok: false, error: `axis: 只能引用 int 类型的参数（${ref} 是 ${String(typ)}）` };
    }
    return { ok: true, value: { $param: ref } };
  }
  const parsed = parseAxisText(control ? control.text : "");
  if (!parsed.ok) {
    return parsed;
  }
  return parsed.unset ? { ok: true, unset: true } : { ok: true, value: parsed.value };
}

/** Declared reference names usable by an axis selector (int/dim first-class). */
export function axisRefOptions(refDefs) {
  const defs = isPlainObject(refDefs) ? refDefs : {};
  const out = [];
  for (const name of Object.keys(defs)) {
    if (!isValidParamName(name)) {
      continue;
    }
    const body = defs[name];
    const typ = isPlainObject(body) ? body.type : null;
    if (typ === "int") {
      out.push({ name, def: body });
    }
  }
  return out;
}

// --- DOM form (insert dialog / standalone parameter form) ----------------

function h(tag, props, ...children) {
  const node = document.createElement(tag);
  if (props) {
    for (const key of Object.keys(props)) {
      const value = props[key];
      if (value === undefined || value === null || value === false) {
        continue;
      }
      if (key === "class") {
        node.className = value;
      } else if (key === "text") {
        node.textContent = String(value);
      } else if (key === "dataset") {
        for (const name of Object.keys(value)) {
          if (value[name] !== undefined && value[name] !== null) {
            node.dataset[name] = String(value[name]);
          }
        }
      } else if (key === "on") {
        for (const eventName of Object.keys(value)) {
          if (typeof value[eventName] === "function") {
            node.addEventListener(eventName, value[eventName]);
          }
        }
      } else if (key in node) {
        try {
          node[key] = value;
        } catch {
          node.setAttribute(key, String(value));
        }
      } else {
        node.setAttribute(key, value === true ? "" : String(value));
      }
    }
  }
  appendChildren(node, children);
  return node;
}

function appendChildren(node, children) {
  for (const child of children) {
    if (child === undefined || child === null || child === false) {
      continue;
    }
    if (Array.isArray(child)) {
      appendChildren(node, child);
    } else if (typeof child === "string" || typeof child === "number") {
      node.append(document.createTextNode(String(child)));
    } else {
      node.append(child);
    }
  }
}

function selectEl(props, options, value) {
  const select = h("select", props || {});
  for (const option of options) {
    select.append(h("option", { value: String(option.value), text: option.label }));
  }
  const wanted = value === undefined || value === null ? "" : String(value);
  select.value = wanted;
  return select;
}

function valuePlaceholder(def) {
  const required = own(def, "default") ? "" : "必填，";
  const type = def.type;
  if (type === "int") {
    return `${required}整数，如 64`;
  }
  if (type === "float") {
    return `${required}数值，如 0.5`;
  }
  if (type === "ints") {
    return `${required}整数列表，如 1, 2, 3`;
  }
  if (type === "dim") {
    return `${required}正整数、符号或表达式，如 64、N 或 B*H`;
  }
  if (type === "dims") {
    return `${required}维度列表，如 [B, H, -1]、B,H,-1 或 ["B","H",-1]`;
  }
  if (type === "string") {
    return `${required}文本`;
  }
  return required + typeLabel(type);
}

/**
 * Standalone parameter-values form for the insert-module dialog and similar
 * callers.  It renders one field per paramDefs entry plus an optional instance
 * description, supports literal values and direct-parent references (only
 * when `outerDefs` is passed; pass null/omit at the root scope), and returns
 * only explicit values — defaults are never written into `params`.
 *
 * @param {{container: Element, defs?: object, values?: object, outerDefs?: object|null,
 *          description?: string, showDescription?: boolean, onChange?: Function}} options
 * @returns {{render: Function, read: Function, validate: Function, focus: Function, destroy: Function}}
 */
export function createParamValuesForm(options = {}) {
  const host = options.container || null;
  const defsInfo = validateDefs(options.defs);
  const defs = defsInfo.defs;
  const defErrorTexts = defsInfo.errors.map((item) => item.message);
  const outerProvided = options.outerDefs !== undefined && options.outerDefs !== null;
  const outerInfo = outerProvided ? validateDefs(options.outerDefs) : null;
  const refDefs = outerProvided && outerInfo ? outerInfo.defs : null;
  const initialValues = isPlainObject(options.values) ? options.values : {};
  const controls = new Map();
  for (const name of Object.keys(defs)) {
    controls.set(name, controlFromParamValue(defs[name], own(initialValues, name) ? initialValues[name] : undefined));
  }
  let description = typeof options.description === "string" ? options.description : "";
  const showDescription = options.showDescription !== false;
  const onChange = typeof options.onChange === "function" ? options.onChange : null;
  let root = null;
  let descInput = null;
  let descCounter = null;
  let descErrorEl = null;
  let errorList = null;
  let statusEl = null;
  let paramList = null;
  let firstFocusable = null;
  const rowEls = new Map();

  function controlArray() {
    return Object.keys(defs).map((name) => ({ ...controls.get(name), name }));
  }
  function notify() {
    if (onChange) {
      try {
        onChange();
      } catch {
        // A host listener error must never break the form state.
      }
    }
  }
  function compute() {
    const result = evaluateParamControls(defs, controlArray(), { refDefs });
    const errors = [...defErrorTexts, ...result.errors.map((item) => item.message)];
    const descIssue = descriptionIssue(description);
    if (descIssue) {
      errors.push(descIssue);
    }
    return {
      params: result.params,
      errors,
      errorsByName: result.errorsByName,
      descError: descIssue,
      valid: errors.length === 0,
    };
  }
  function refreshErrors(precomputed) {
    const computed = precomputed || compute();
    if (errorList) {
      errorList.replaceChildren(...computed.errors.map((message) => h("li", {
        class: "meta-form-error-item",
        text: message,
      })));
      errorList.hidden = computed.errors.length === 0;
    }
    for (const [name, row] of rowEls) {
      if (!row.isConnected && !(root && root.contains(row))) {
        continue;
      }
      const el = row.querySelector("[data-param-error]");
      if (!el) {
        continue;
      }
      const message = computed.errorsByName[name] || "";
      el.textContent = message;
      el.hidden = message === "";
      row.classList.toggle("meta-invalid", message !== "");
    }
    if (descCounter) {
      descCounter.textContent = `${countChars(description)} / ${DESCRIPTION_MAX}`;
      descCounter.classList.toggle("meta-over", descriptionIssue(description) !== null);
    }
    if (descErrorEl) {
      const message = computed.descError || "";
      descErrorEl.textContent = message;
      descErrorEl.hidden = message === "";
    }
    if (statusEl) {
      statusEl.textContent = computed.valid ? "" : `还有 ${computed.errors.length} 项需要修正`;
      statusEl.hidden = computed.valid;
    }
    return computed;
  }
  function hintFor(name, def, control) {
    const base = parameterHintText(def);
    if (control && control.mode === "ref") {
      const target = refDefs && own(refDefs, control.ref) ? refDefs[control.ref] : null;
      const refText = target
        ? `引用上级参数 ${control.ref}（${constraintText(target)}）`
        : `引用上级参数 ${control.ref || "（未选择）"}（未在直接上级声明）`;
      return `${refText}${typeof def.description === "string" && def.description.trim() !== "" ? ` · ${def.description.trim()}` : ""}`;
    }
    return base;
  }
  function rebuildRow(name, focusSelector) {
    const old = rowEls.get(name);
    const def = defs[name];
    if (!def) {
      return;
    }
    const fresh = buildRow(name, def, controls.get(name));
    if (old && old.parentNode) {
      old.replaceWith(fresh);
    } else if (paramList) {
      paramList.append(fresh);
    }
    rowEls.set(name, fresh);
    refreshErrors();
    if (focusSelector) {
      const target = fresh.querySelector(focusSelector);
      if (target && typeof target.focus === "function") {
        target.focus();
      }
    }
  }
  function buildRow(name, def, control) {
    const row = h("div", { class: "meta-param-row", dataset: { paramName: name } });
    const head = h("div", { class: "meta-param-head" });
    head.append(
      h("span", { class: "meta-param-name", text: name }),
      h("span", { class: "meta-param-type", text: typeLabel(def.type) }),
    );
    const modeAllowed = outerProvided || control.mode === "ref";
    if (modeAllowed) {
      const modeSelect = selectEl({
        class: "meta-mode-select",
        "aria-label": `${name} 的取值方式`,
        on: {
          change: (event) => {
            const mode = event.target.value === "ref" ? "ref" : "literal";
            const current = controls.get(name) || { mode: "literal", text: "", ref: "" };
            let ref = current.ref || "";
            if (mode === "ref" && ref === "") {
              const candidates = refDefs ? Object.keys(refDefs) : [];
              ref = candidates.includes(name) ? name : (candidates[0] || "");
            }
            controls.set(name, { ...current, mode, ref });
            rebuildRow(name, ".meta-param-input");
            notify();
          },
        },
      }, [
        { value: "literal", label: "字面值" },
        { value: "ref", label: outerProvided ? "引用上级参数" : "引用上级参数（不可用）" },
      ], control.mode === "ref" ? "ref" : "literal");
      head.append(modeSelect);
    }
    row.append(head);
    const valueRow = h("div", { class: "meta-param-value-row" });
    function resetControl() {
      controls.set(name, { mode: "literal", text: "", ref: "" });
      rebuildRow(name, ".meta-param-input");
      notify();
    }
    if (control.mode === "ref") {
      const refs = refDefs || {};
      const options = [{ value: "", label: outerProvided ? "选择上级参数…" : "上级作用域不允许引用" }];
      for (const refName of Object.keys(refs)) {
        const target = refs[refName];
        const tail = own(target, "default")
          ? `默认 ${formatValueText(target, target.default)}`
          : "必填";
        options.push({ value: refName, label: `${refName}（${typeLabel(target.type)} · ${tail}）` });
      }
      if (control.ref && !own(refs, control.ref)) {
        options.push({ value: control.ref, label: `${control.ref}（未声明）` });
      }
      valueRow.append(selectEl({
        class: "meta-param-input",
        "aria-label": `${name} 引用的上级参数`,
        on: {
          change: (event) => {
            const current = controls.get(name) || { mode: "ref", text: "", ref: "" };
            controls.set(name, { ...current, mode: "ref", ref: event.target.value });
            const rowEl = rowEls.get(name);
            if (rowEl) {
              const hint = rowEl.querySelector(".meta-param-hint");
              if (hint) {
                hint.textContent = hintFor(name, def, controls.get(name));
              }
            }
            refreshErrors();
            notify();
          },
        },
      }, options, control.ref));
      valueRow.append(h("button", {
        type: "button",
        class: "meta-reset",
        title: "清除引用，恢复为未设置",
        text: "重置",
        on: { click: resetControl },
      }));
    } else {
      const type = def.type;
      if (type === "bool") {
        const options = [
          { value: "", label: own(def, "default") ? `使用默认（${String(def.default)}）` : "未设置（必填）" },
          { value: "true", label: "true（开）" },
          { value: "false", label: "false（关）" },
        ];
        if (control.text !== "" && control.text !== "true" && control.text !== "false") {
          options.push({ value: control.text, label: `无效值：${control.text}` });
        }
        valueRow.append(selectEl({
          class: "meta-param-input",
          "aria-label": name,
          on: {
            change: (event) => {
              const current = controls.get(name) || { mode: "literal", text: "", ref: "" };
              controls.set(name, { ...current, mode: "literal", text: event.target.value, ref: "", explicitEmpty: false });
              refreshErrors();
              notify();
            },
          },
        }, options, control.text));
      } else if (type === "enum") {
        const view = enumValueOptions(def, control);
        valueRow.append(selectEl({
          class: "meta-param-input",
          "aria-label": name,
          on: {
            change: (event) => {
              const current = controls.get(name) || { mode: "literal", text: "", ref: "" };
              const decoded = decodeEnumSelection(def, event.target.value);
              if (decoded.kind === "unset") {
                controls.set(name, { ...current, mode: "literal", text: "", ref: "", explicitEmpty: false });
              } else if (decoded.kind === "choice") {
                controls.set(name, {
                  ...current, mode: "literal", text: decoded.value, ref: "", explicitEmpty: decoded.value === "",
                });
              } else {
                return;
              }
              refreshErrors();
              notify();
            },
          },
        }, view.options, view.selected));
      } else if (type === "string") {
        const explicitEmpty = control.explicitEmpty === true && control.text === "";
        valueRow.append(h("textarea", {
          class: "meta-param-input meta-string-input",
          rows: 2,
          "aria-label": name,
          spellcheck: false,
          value: control.text,
          placeholder: explicitEmpty ? '显式空字符串：""' : valuePlaceholder(def),
          disabled: explicitEmpty,
          on: {
            input: (event) => {
              const current = controls.get(name) || { mode: "literal", text: "", ref: "" };
              const text = event.target.value;
              controls.set(name, {
                ...current, mode: "literal", text, ref: "",
                explicitEmpty: text === "" ? current.explicitEmpty === true : false,
              });
              refreshErrors();
              notify();
            },
          },
        }));
        valueRow.append(h("label", {
          class: "meta-explicit-wrap",
          title: '勾选后显式写入空字符串 ""；取消勾选或点击“重置”才省略该值（使用默认或报必填）',
        },
        h("input", {
          type: "checkbox",
          class: "meta-explicit-empty",
          checked: explicitEmpty,
          "aria-label": `${name} 设为显式空字符串`,
          on: {
            change: (event) => {
              controls.set(name, {
                mode: "literal", text: "", ref: "", explicitEmpty: event.target.checked === true,
              });
              rebuildRow(name, ".meta-explicit-empty");
              notify();
            },
          },
        }),
        h("span", { text: "空字符串" })));
      } else {
        const props = {
          class: "meta-param-input",
          type: "text",
          "aria-label": name,
          autocomplete: "off",
          spellcheck: false,
          value: control.text,
          placeholder: valuePlaceholder(def),
          on: {
            input: (event) => {
              const current = controls.get(name) || { mode: "literal", text: "", ref: "" };
              controls.set(name, { ...current, mode: "literal", text: event.target.value, ref: "", explicitEmpty: false });
              refreshErrors();
              notify();
            },
          },
        };
        if (type === "int" || type === "ints") {
          props.inputMode = "numeric";
        } else if (type === "float") {
          props.inputMode = "decimal";
        }
        valueRow.append(h("input", props));
      }
      valueRow.append(h("button", {
        type: "button",
        class: "meta-reset",
        title: "清除显式值，恢复默认值（不写入默认值）",
        text: "重置",
        on: { click: resetControl },
      }));
    }
    row.append(valueRow);
    row.append(h("p", { class: "meta-param-hint", text: hintFor(name, def, control) }));
    const error = h("p", { class: "meta-field-error", "data-param-error": name, role: "alert", hidden: true });
    row.append(error);
    return row;
  }

  function buildDescriptionBlock() {
    const wrap = h("div", { class: "meta-field meta-desc-field" });
    wrap.append(h("label", { class: "meta-label", text: "实例说明（可选，留空沿用定义说明）" }));
    descInput = h("textarea", {
      class: "meta-desc-input",
      rows: 3,
      placeholder: "可选，多行纯文本；留空沿用定义说明",
      spellcheck: false,
      value: description,
      on: {
        input: (event) => {
          description = event.target.value;
          refreshErrors();
          notify();
        },
      },
    });
    descCounter = h("span", { class: "meta-desc-count", text: `${countChars(description)} / ${DESCRIPTION_MAX}` });
    descErrorEl = h("p", { class: "meta-field-error", role: "alert", hidden: true });
    wrap.append(descInput);
    wrap.append(h("div", { class: "meta-desc-foot" }, descCounter));
    wrap.append(descErrorEl);
    return wrap;
  }

  function render() {
    if (!host) {
      return null;
    }
    root = h("div", { class: "meta-insert-form" });
    rowEls.clear();
    firstFocusable = null;
    paramList = null;
    descInput = null;
    descCounter = null;
    descErrorEl = null;
    if (showDescription) {
      root.append(buildDescriptionBlock());
    }
    paramList = h("div", { class: "meta-param-list" });
    for (const name of Object.keys(defs)) {
      const row = buildRow(name, defs[name], controls.get(name));
      rowEls.set(name, row);
      paramList.append(row);
      if (!firstFocusable) {
        firstFocusable = row.querySelector("input, select, textarea, button");
      }
    }
    if (Object.keys(defs).length === 0) {
      paramList.append(h("p", { class: "meta-empty", text: "该模块没有可配置参数。" }));
    }
    root.append(h("div", { class: "meta-params-block" },
      h("div", { class: "meta-block-head" }, h("span", { class: "meta-label", text: "参数" })),
      paramList,
    ));
    statusEl = h("p", { class: "meta-form-status", role: "status", hidden: true });
    errorList = h("ul", { class: "meta-error-list", role: "alert", hidden: true });
    root.append(statusEl, errorList);
    host.replaceChildren(root);
    refreshErrors();
    return root;
  }

  function read() {
    const computed = refreshErrors();
    return {
      params: computed.params,
      description,
      valid: computed.valid,
      errors: computed.errors,
    };
  }

  function validate() {
    const result = read();
    return { ok: result.valid, errors: result.errors, params: result.params, description: result.description };
  }

  function focus() {
    const target = descInput || firstFocusable || (root ? root.querySelector("input, select, textarea, button") : null);
    if (target && typeof target.focus === "function") {
      target.focus();
      return true;
    }
    return false;
  }

  function destroy() {
    if (root && root.parentNode) {
      root.remove();
    }
    root = null;
    rowEls.clear();
  }

  return { render, read, validate, focus, destroy };
}
