// note-tips.mjs — safe, light-weight hover notes for variables, operators and subgraphs.
//
// installNoteTips({root, getContext}) delegates every listener to the stable
// canvas root and computes a note only after the pointer dwells on one item for
// about 350ms.  It never lays out, routes or derives shapes for the whole graph:
// it reads only the hovered item from the live doc and shape tables returned by
// getContext().  Everything is rendered with textContent (no innerHTML, no eval),
// native <title> tooltips are temporarily held while a note is open, and the
// floating card is clamped to the viewport.  Inputs are read with own-property
// checks so __proto__/constructor names can never pollute prototypes.

export const NOTE_TIP_DELAY = 350;

const KIND_LABEL = { variable: "变量", module: "算子", subgraph: "子图" };
const KINDS = new Set(["variable", "module", "subgraph"]);
const MAX_DESCRIPTION = 4096;
const VIEW_MARGIN = 8;
const VIEW_GAP = 10;
const MODULE_RESERVED = new Set([
  "op", "inputs", "outputs", "description", "params", "paramDefs", "param_defs",
]);

// One controller per root: installing twice reuses the listeners and overlay.
const controllers = new WeakMap();
// Native <title> text held off the DOM while a note is open (keyed by owner).
const heldTitles = new WeakMap();

// ---- tiny own-property helpers -------------------------------------------

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}
function isParamRef(value) {
  return isPlainObject(value) && hasOwn(value, "$param") && typeof value.$param === "string";
}
function finiteNumber(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

// ---- text and value formatting -------------------------------------------

function displayText(value, max = 600) {
  if (typeof value === "string") return value.length > max ? value.slice(0, max) + "…" : value;
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (typeof value === "boolean") return value ? "true" : "false";
  return "";
}
function descriptionText(value) {
  if (typeof value !== "string") return "";
  return value.length > MAX_DESCRIPTION ? value.slice(0, MAX_DESCRIPTION) + "…" : value;
}
function formatValue(value) {
  if (value === undefined) return "";
  if (typeof value === "string") return value.length > 600 ? value.slice(0, 600) + "…" : value;
  if (typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (Array.isArray(value)) {
    const parts = [];
    for (let index = 0; index < value.length && index < 64; index += 1) {
      parts.push(formatValue(value[index]));
    }
    return "[" + parts.join(", ") + (value.length > 64 ? ", …" : "") + "]";
  }
  if (isPlainObject(value)) {
    try {
      const json = JSON.stringify(value);
      if (typeof json === "string") return json.length > 600 ? json.slice(0, 600) + "…" : json;
    } catch { /* circular or exotic: fall through */ }
  }
  return "";
}
function formatShapeText(shape) {
  if (!Array.isArray(shape)) return "";
  if (shape.length === 0) return "标量";
  return shape.map((dim) => (typeof dim === "number" && Number.isFinite(dim) ? String(dim) : displayText(dim, 120))).join(", ");
}
function inferType(value) {
  if (typeof value === "boolean") return "bool";
  if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
  if (typeof value === "string") return "string";
  return "";
}

// ---- path, scope and shape-table lookup ----------------------------------

function normalizePath(value) {
  if (!Array.isArray(value)) return [];
  const path = [];
  for (const segment of value) {
    if (typeof segment !== "string" || segment.length === 0) return [];
    path.push(segment);
  }
  return path;
}
function parsePathAttribute(raw) {
  if (typeof raw !== "string" || raw === "") return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    for (const segment of parsed) if (typeof segment !== "string") return null;
    return parsed.slice();
  } catch {
    return null;
  }
}
function samePath(left, right) {
  return Array.isArray(left) && Array.isArray(right)
    && left.length === right.length
    && left.every((segment, index) => segment === right[index]);
}
function scopeAt(doc, path) {
  if (!isPlainObject(doc) || !Array.isArray(path)) return null;
  let scope = doc;
  for (const segment of path) {
    if (typeof segment !== "string" || segment.length === 0) return null;
    if (!hasOwn(scope, "modules")) return null;
    const modules = scope.modules;
    if (!isPlainObject(modules) || !hasOwn(modules, segment)) return null;
    const next = modules[segment];
    if (!isPlainObject(next) || hasOwn(next, "op")) return null;
    scope = next;
  }
  return isPlainObject(scope) ? scope : null;
}
function findVariableDeclaration(doc, path, name) {
  if (!isPlainObject(doc) || typeof name !== "string" || name === "") return null;
  for (let length = path.length; length >= 0; length -= 1) {
    const prefix = path.slice(0, length);
    const scope = scopeAt(doc, prefix);
    if (!scope || !hasOwn(scope, "variables")) continue;
    const variables = scope.variables;
    if (!isPlainObject(variables) || !hasOwn(variables, name)) continue;
    const body = variables[name];
    if (isPlainObject(body)) return { declaration: body, declaredPath: prefix };
  }
  return null;
}
function shapeTableForPath(ctx, path) {
  if (!ctx || typeof ctx !== "object") return null;
  const tables = isPlainObject(ctx.scopeShapes) ? ctx.scopeShapes : null;
  if (tables) {
    const slashKey = path.join("/");
    if (hasOwn(tables, slashKey) && isPlainObject(tables[slashKey])) return tables[slashKey];
    const jsonKey = JSON.stringify(path);
    if (hasOwn(tables, jsonKey) && isPlainObject(tables[jsonKey])) return tables[jsonKey];
  }
  // The root table may be omitted on legacy replies; the current view may also
  // receive its table directly through `shapes` when scopeShapes has no entry.
  if (isPlainObject(ctx.shapes) && (path.length === 0 || samePath(path, ctx.path))) return ctx.shapes;
  return null;
}
function lookupShape(ctx, path, name) {
  const table = shapeTableForPath(ctx, path);
  if (!table || !hasOwn(table, name)) return null;
  const shape = table[name];
  if (Array.isArray(shape)) return shape;
  if (typeof shape === "string") {
    const text = shape.trim();
    if (text !== "" && text !== "?") return text;
  }
  return null;
}

// ---- parameter rows: defaults, values and direct-parent references --------

function makeParamRow(name, def, values, outer) {
  const validDef = isPlainObject(def);
  const hasRaw = isPlainObject(values) && hasOwn(values, name);
  const raw = hasRaw ? values[name] : undefined;
  const hasDefault = validDef && hasOwn(def, "default") && def.default !== undefined;
  const type = validDef && typeof def.type === "string" ? def.type : "";
  const description = validDef && typeof def.description === "string" ? def.description : "";
  const required = validDef
    ? (hasOwn(def, "required") ? def.required === true : !hasDefault)
    : false;
  let origin = "unset";
  let reference = "";
  let value;
  let hasValue = false;
  if (hasRaw && isParamRef(raw)) {
    reference = raw.$param;
    if (isPlainObject(outer) && hasOwn(outer, reference)) {
      value = outer[reference];
      hasValue = true;
      origin = "reference";
    } else {
      origin = "reference-missing";
    }
  } else if (hasRaw) {
    value = raw;
    hasValue = true;
    origin = "value";
  } else if (hasDefault) {
    value = def.default;
    hasValue = true;
    origin = "default";
  } else if (required) {
    origin = "missing";
  }
  let choices = [];
  if (validDef && Array.isArray(def.choices)) {
    choices = def.choices
      .filter((choice) => typeof choice === "string" || typeof choice === "number" || typeof choice === "boolean")
      .map((choice) => String(choice));
  }
  return {
    name, type, description, required, hasDefault,
    defaultValue: hasDefault ? def.default : undefined,
    raw, reference, value, hasValue, origin, choices, isConfig: false,
  };
}

function resolveParamRows(defs, values, outer) {
  const rows = [];
  const resolved = Object.create(null);
  const declared = new Set();
  if (isPlainObject(defs)) {
    for (const key of Object.keys(defs)) {
      declared.add(key);
      const row = makeParamRow(key, defs[key], values, outer);
      rows.push(row);
      if (row.hasValue) resolved[key] = row.value;
    }
  }
  if (isPlainObject(values)) {
    for (const key of Object.keys(values)) {
      if (declared.has(key)) continue;
      const row = makeParamRow(key, null, values, outer);
      rows.push(row);
      if (row.hasValue) resolved[key] = row.value;
    }
  }
  return { rows, resolved };
}

function scopeParams(doc, path) {
  if (!Array.isArray(path) || path.length === 0) return Object.create(null);
  const scope = scopeAt(doc, path);
  if (!scope) return Object.create(null);
  const parent = scopeParams(doc, path.slice(0, -1));
  const defs = hasOwn(scope, "paramDefs") ? scope.paramDefs : null;
  const values = hasOwn(scope, "params") ? scope.params : null;
  return resolveParamRows(defs, values, parent).resolved;
}

// ---- operator catalog and config rows ------------------------------------

function catalogKey(entry) {
  if (!isPlainObject(entry)) return "";
  if (typeof entry.op === "string") return entry.op;
  if (typeof entry.name === "string") return entry.name;
  return "";
}
function findOpEntry(ops, op) {
  if (!Array.isArray(ops) || typeof op !== "string" || op === "") return null;
  for (const entry of ops) {
    if (isPlainObject(entry) && catalogKey(entry) === op) return entry;
  }
  return null;
}
function entryParamDefs(entry) {
  if (!isPlainObject(entry)) return null;
  if (isPlainObject(entry.paramDefs)) return entry.paramDefs;
  if (isPlainObject(entry.param_defs)) return entry.param_defs;
  return null;
}

// Show the non-param configuration of an operator (for built-ins, axis).  The
// catalog says whether a field exists; any extra own key is a lenient fallback
// for a catalog that has not caught up yet.  `params` is never re-exposed as a
// plain field here: it already has its own parameter rows.
function buildConfigRows(node, entry, op, outer) {
  const rows = [];
  const fieldList = [];
  if (isPlainObject(entry) && Array.isArray(entry.fields)) {
    for (const field of entry.fields) {
      if (isPlainObject(field) && typeof field.name === "string") fieldList.push(field);
    }
  }
  const fieldByName = new Map();
  for (const field of fieldList) if (!fieldByName.has(field.name)) fieldByName.set(field.name, field);
  const keys = [];
  for (const field of fieldList) if (!keys.includes(field.name)) keys.push(field.name);
  if (isPlainObject(node)) {
    for (const key of Object.keys(node)) {
      if (MODULE_RESERVED.has(key)) continue;
      if (fieldByName.has(key) || keys.includes(key)) continue;
      keys.push(key);
    }
  }
  if ((op === "concat" || op === "split") && !keys.includes("axis")) keys.push("axis");
  for (const key of keys) {
    const field = fieldByName.get(key) || null;
    const hasField = Boolean(field);
    const hasRaw = isPlainObject(node) && hasOwn(node, key);
    const raw = hasRaw ? node[key] : undefined;
    const hasDefault = hasField && hasOwn(field, "default") && field.default !== undefined;
    const isAxisDefault = (op === "concat" || op === "split") && key === "axis"
      && (!hasRaw || raw === null || raw === undefined);
    let origin = "unset";
    let reference = "";
    let value;
    let hasValue = false;
    if (hasRaw && isParamRef(raw)) {
      reference = raw.$param;
      if (isPlainObject(outer) && hasOwn(outer, reference)) {
        value = outer[reference];
        hasValue = true;
        origin = "reference";
      } else {
        origin = "reference-missing";
      }
    } else if (isAxisDefault) {
      value = 0;
      hasValue = true;
      origin = "default";
    } else if (hasRaw && raw !== undefined) {
      value = raw;
      hasValue = true;
      origin = "value";
    } else if (hasDefault) {
      value = field.default;
      hasValue = true;
      origin = "default";
    } else if (hasField && field.required === true) {
      origin = "missing";
    }
    const type = hasField && typeof field.type === "string"
      ? field.type
      : (isAxisDefault ? "int" : inferType(value));
    const description = hasField && typeof field.description === "string" ? field.description : "";
    rows.push({
      name: key, type, description,
      required: hasField ? field.required === true : false,
      hasDefault,
      defaultValue: hasDefault ? field.default : (isAxisDefault ? 0 : undefined),
      raw, reference, value, hasValue, origin,
      choices: [], isConfig: true,
    });
  }
  return rows;
}

// ---- note models ----------------------------------------------------------

function extraTitleText(title, note) {
  if (typeof title !== "string") return "";
  let text = title.trim();
  if (text === "") return "";
  if (note.name && text.startsWith(note.name)) text = text.slice(note.name.length).trim();
  if (note.op && text.replace(/^[\s·•|｜:：\-]+/, "") === note.op) return "";
  for (const piece of [note.shapeText, note.shapeRaw, "（固定）", "(固定)", "固定"]) {
    if (!piece) continue;
    text = text.split(piece).join(" ").trim();
  }
  text = text.replace(/^[\s·•|｜:：\-]+/, "").replace(/[\s·•|｜:：\-]+$/, "");
  if (/^[（）()]+$/.test(text)) return "";
  text = text.replace(/^[（(]\s*/, "").replace(/\s*[）)]$/, "").trim();
  text = text.replace(/\s+/g, " ");
  if (text === "" || text === note.name || text === note.op) return "";
  if (Object.values(KIND_LABEL).includes(text)) return "";
  return text;
}

function buildVariableNote(ctx, doc, path, name, item) {
  const found = findVariableDeclaration(doc, path, name);
  const declaration = found ? found.declaration : null;
  const declaredPath = found ? found.declaredPath : null;
  const pinned = Boolean(declaration && Array.isArray(declaration.shape) && declaration.shape.length > 0);
  let shape = lookupShape(ctx, path, name);
  if (shape === null && pinned) shape = declaration.shape;
  const shapeKnown = shape !== null;
  const shapeText = shapeKnown ? (Array.isArray(shape) ? formatShapeText(shape) : displayText(shape, 120)) : "";
  const dtypeText = declaration && typeof declaration.dtype === "string" && declaration.dtype !== ""
    ? displayText(declaration.dtype, 80)
    : "未知";
  const facts = [];
  facts.push({
    key: "shape", label: "形状",
    value: shapeKnown ? shapeText : "未知",
    tag: pinned ? "固定" : (shapeKnown ? "推导" : ""),
    tagTone: pinned ? "pinned" : "derived",
  });
  facts.push({ key: "dtype", label: "数据类型", value: dtypeText });
  if (declaredPath && !samePath(declaredPath, path)) {
    facts.push({
      key: "origin", label: "来源",
      value: "外层作用域" + (declaredPath.length > 0 ? " · " + declaredPath.join(" / ") : ""),
    });
  }
  const sections = [];
  const description = declaration ? descriptionText(declaration.description) : "";
  if (description.trim() !== "") sections.push({ id: "description", title: "说明", text: description });
  const note = {
    kind: "variable", name, op: "",
    shapeText, shapeRaw: Array.isArray(shape) ? shape.map((dim) => String(dim)).join(",") : "",
    scopeText: path.join(" / "), facts, sections, params: [], hint: "",
  };
  note.hint = extraTitleText(item.titleText, note);
  return note;
}

function buildModuleNote(ctx, doc, path, name, node, item) {
  const op = typeof node.op === "string" ? node.op : "";
  const ops = Array.isArray(ctx.ops) ? ctx.ops : [];
  const entry = findOpEntry(ops, op);
  const outer = scopeParams(doc, path);
  const catalogDefs = entryParamDefs(entry);
  const paramDefs = catalogDefs !== null ? catalogDefs : (isPlainObject(node.paramDefs) ? node.paramDefs : null);
  const values = isPlainObject(node.params) ? node.params : null;
  const paramResult = resolveParamRows(paramDefs, values, outer);
  const paramNames = new Set(paramResult.rows.map((row) => row.name));
  const configRows = buildConfigRows(node, entry, op, outer).filter((row) => !paramNames.has(row.name));
  const params = [...paramResult.rows, ...configRows];
  const facts = [];
  const inputs = Array.isArray(node.inputs) ? node.inputs.filter((value) => typeof value === "string") : [];
  const outputs = Array.isArray(node.outputs) ? node.outputs.filter((value) => typeof value === "string") : [];
  const portParts = [];
  if (Array.isArray(node.inputs)) {
    portParts.push("输入 " + inputs.length + (inputs.length ? "（" + inputs.map((value) => displayText(value, 80)).join("、") + "）" : ""));
  }
  if (Array.isArray(node.outputs)) {
    portParts.push("输出 " + outputs.length + (outputs.length ? "（" + outputs.map((value) => displayText(value, 80)).join("、") + "）" : ""));
  }
  if (portParts.length > 0) facts.push({ key: "ports", label: "端口", value: portParts.join(" · ") });
  if (outputs.length > 0) {
    const shaped = [];
    for (const outputName of outputs) {
      const shape = lookupShape(ctx, path, outputName);
      if (shape !== null) shaped.push(outputName + "：" + (Array.isArray(shape) ? formatShapeText(shape) : displayText(shape, 80)));
    }
    if (shaped.length > 0) facts.push({ key: "output-shapes", label: "输出形状", value: shaped.join("；") });
  }
  const sections = [];
  const instanceDesc = descriptionText(node.description);
  if (instanceDesc.trim() !== "") sections.push({ id: "instance", title: "本实例说明", text: instanceDesc });
  const definitionDesc = entry ? descriptionText(entry.description) : "";
  if (definitionDesc.trim() !== "") {
    sections.push({ id: "definition", title: "算子定义说明", text: definitionDesc, definition: true });
  }
  const note = {
    kind: "module", name, op, shapeText: "", shapeRaw: "",
    scopeText: path.join(" / "), facts, sections, params, hint: "",
  };
  note.hint = extraTitleText(item.titleText, note);
  return note;
}

function buildSubgraphNote(ctx, doc, path, name, node, item) {
  const scope = isPlainObject(node) ? node : null;
  const outer = scopeParams(doc, path);
  const defs = scope && hasOwn(scope, "paramDefs") ? scope.paramDefs : null;
  const values = scope && hasOwn(scope, "params") ? scope.params : null;
  const params = resolveParamRows(defs, values, outer).rows;
  const facts = [];
  if (scope) {
    const variables = isPlainObject(scope.variables) ? Object.keys(scope.variables).length : 0;
    const modules = isPlainObject(scope.modules) ? Object.keys(scope.modules).length : 0;
    facts.push({ key: "content", label: "内容", value: variables + " 个变量 · " + modules + " 个模块" });
  }
  const sections = [];
  const description = scope ? descriptionText(scope.description) : "";
  if (description.trim() !== "") sections.push({ id: "instance", title: "本实例说明", text: description });
  const note = {
    kind: "subgraph", name, op: "", shapeText: "", shapeRaw: "",
    scopeText: path.join(" / "), facts, sections, params, hint: "",
  };
  note.hint = extraTitleText(item.titleText, note);
  return note;
}

function buildFallbackNote(path, name, kind, item) {
  const note = {
    kind, name, op: "", shapeText: "", shapeRaw: "",
    scopeText: path.join(" / "), facts: [], sections: [], params: [], hint: "",
  };
  note.hint = extraTitleText(item.titleText, note);
  return note;
}

/** Build the structured hover note for one resolved item. Pure and read-only. */
export function buildNoteTip(ctx, item) {
  if (!item || typeof item !== "object") return null;
  const rawKind = KINDS.has(item.kind) ? item.kind : "";
  const name = typeof item.name === "string" ? item.name : "";
  if (rawKind === "" || name === "") return null;
  const context = isPlainObject(ctx) ? ctx : {};
  const path = normalizePath(item.path);
  const doc = isPlainObject(context.doc) ? context.doc : null;
  const scope = doc ? scopeAt(doc, path) : null;
  let kind = rawKind;
  let target = null;
  if (scope && kind !== "variable" && hasOwn(scope, "modules") && isPlainObject(scope.modules) && hasOwn(scope.modules, name)) {
    target = scope.modules[name];
    if (isPlainObject(target)) kind = hasOwn(target, "op") ? "module" : "subgraph";
  }
  if (kind === "module" && !isPlainObject(target) && rawKind === "subgraph") kind = "subgraph";
  if (kind === "subgraph") {
    if (!isPlainObject(target)) target = scopeAt(doc, [...path, name]);
    return buildSubgraphNote(context, doc, path, name, isPlainObject(target) ? target : null, item);
  }
  if (kind === "module") {
    if (!isPlainObject(target)) return buildFallbackNote(path, name, "module", item);
    return buildModuleNote(context, doc, path, name, target, item);
  }
  return buildVariableNote(context, doc, path, name, item);
}

// ---- rendering (textContent only) ----------------------------------------

function makeEl(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.setAttribute("class", className);
  if (text !== undefined && text !== null && text !== "") node.textContent = text;
  return node;
}
function clearChildren(node) {
  if (!node) return;
  while (node.firstChild) node.removeChild(node.firstChild);
}
function paramOriginText(row) {
  switch (row.origin) {
    case "reference": return "引用 " + row.reference;
    case "reference-missing": return "引用 " + row.reference + "（未解析）";
    case "default": return "默认";
    case "value": return row.isConfig ? "设置值" : "实例值";
    case "missing": return row.required ? "必填未提供" : "未设置";
    default: return "未设置";
  }
}
function paramValueText(row) {
  if (row.hasValue) return formatValue(row.value);
  if (row.origin === "reference-missing") return "未解析";
  if (row.origin === "missing") return "未提供";
  return "—";
}
function renderParamRow(doc, row) {
  const line = makeEl(doc, "div", "note-tip-param");
  line.setAttribute("data-param", row.name);
  line.setAttribute("data-origin", row.origin);
  if (row.origin === "reference" || row.origin === "reference-missing") line.classList.add("is-reference");
  if (row.origin === "missing" || row.origin === "reference-missing") line.classList.add("is-missing");
  if (row.origin === "default") line.classList.add("is-default");
  const head = makeEl(doc, "div", "note-tip-param-head");
  head.appendChild(makeEl(doc, "code", "note-tip-param-name", row.name));
  if (row.type) head.appendChild(makeEl(doc, "span", "note-tip-param-type", row.type));
  head.appendChild(makeEl(doc, "span", "note-tip-param-value", paramValueText(row)));
  head.appendChild(makeEl(doc, "span", "note-tip-param-origin", paramOriginText(row)));
  line.appendChild(head);
  let descText = row.description;
  if (Array.isArray(row.choices) && row.choices.length > 0) {
    descText = (descText ? descText + " " : "") + "可选：" + row.choices.join(" / ");
  }
  if (descText) line.appendChild(makeEl(doc, "div", "note-tip-param-desc", descText));
  return line;
}

function renderNote(doc, tipEl, note) {
  clearChildren(tipEl);
  tipEl.setAttribute("data-kind", note.kind);
  const head = makeEl(doc, "div", "note-tip-head");
  const badge = makeEl(doc, "span", "note-tip-badge", KIND_LABEL[note.kind] || "条目");
  badge.setAttribute("data-kind", note.kind);
  head.appendChild(badge);
  head.appendChild(makeEl(doc, "strong", "note-tip-name", note.name || "（未命名）"));
  if (note.op) head.appendChild(makeEl(doc, "span", "note-tip-op", note.op));
  tipEl.appendChild(head);
  if (note.scopeText) tipEl.appendChild(makeEl(doc, "div", "note-tip-scope", "作用域：" + note.scopeText));
  if (Array.isArray(note.facts) && note.facts.length > 0) {
    const facts = makeEl(doc, "div", "note-tip-facts");
    for (const fact of note.facts) {
      const row = makeEl(doc, "div", "note-tip-fact");
      row.setAttribute("data-fact", fact.key);
      row.appendChild(makeEl(doc, "span", "note-tip-fact-label", fact.label));
      const value = makeEl(doc, "span", "note-tip-fact-value", fact.value);
      if (fact.tag) {
        const tag = makeEl(doc, "span", "note-tip-tag tag-" + (fact.tagTone || "derived"), fact.tag);
        value.appendChild(tag);
      }
      row.appendChild(value);
      facts.appendChild(row);
    }
    tipEl.appendChild(facts);
  }
  for (const section of note.sections || []) {
    if (!section || !section.text) continue;
    const block = makeEl(doc, "section", "note-tip-section");
    block.setAttribute("data-section", section.id || "section");
    block.appendChild(makeEl(doc, "div", "note-tip-section-title", section.title || "说明"));
    const body = makeEl(doc, "p", "note-tip-desc" + (section.definition ? " note-tip-def" : ""), section.text);
    body.setAttribute("data-note-desc", section.id || "description");
    block.appendChild(body);
    tipEl.appendChild(block);
  }
  if (Array.isArray(note.params) && note.params.length > 0) {
    const block = makeEl(doc, "section", "note-tip-params");
    block.appendChild(makeEl(doc, "div", "note-tip-section-title", "参数"));
    for (const row of note.params) block.appendChild(renderParamRow(doc, row));
    tipEl.appendChild(block);
  }
  if (note.hint) tipEl.appendChild(makeEl(doc, "p", "note-tip-hint", note.hint));
}

// ---- DOM target resolution ------------------------------------------------

function readAttr(node, name) {
  if (!node || typeof node !== "object") return null;
  try {
    if (typeof node.getAttribute === "function") {
      const value = node.getAttribute(name);
      return value === null || value === undefined ? null : String(value);
    }
  } catch { /* fall through */ }
  const attributes = node.attributes;
  if (attributes) {
    try {
      if (typeof attributes.getNamedItem === "function") {
        const attr = attributes.getNamedItem(name);
        return attr ? String(attr.value) : null;
      }
      if (hasOwn(attributes, name)) {
        const attr = attributes[name];
        return attr && typeof attr === "object" && "value" in attr ? String(attr.value) : String(attr);
      }
    } catch { /* ignore */ }
  }
  return null;
}
function hasClass(node, name) {
  if (!node) return false;
  try {
    const list = node.classList;
    if (list && typeof list.contains === "function" && list.contains(name)) return true;
  } catch { /* ignore */ }
  const raw = readAttr(node, "class");
  return typeof raw === "string" && raw.split(/\s+/).includes(name);
}
function directTitle(node) {
  const children = node && node.children;
  if (!children || typeof children.length !== "number") return { el: null, text: "" };
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index];
    if (!child) continue;
    const tag = String(child.localName || child.tagName || "").toLowerCase();
    if (tag === "title") {
      return { el: child, text: child.textContent === null || child.textContent === undefined ? "" : String(child.textContent) };
    }
  }
  return { el: null, text: "" };
}
function titleInfo(node) {
  const direct = directTitle(node);
  if (direct.text !== "") return direct;
  const held = heldTitles.get(node);
  if (typeof held === "string" && held !== "") return { el: direct.el, text: held };
  const attr = readAttr(node, "title");
  return { el: direct.el, text: attr || "" };
}
function isMiniTarget(node) {
  return hasClass(node, "sg-mini-node") || hasClass(node, "sg-mini-var")
    || hasClass(node, "sg-mini-open") || hasClass(node, "sg-mini-subgraph");
}
function makeItem(element, kind, name, base, names, title) {
  const ownTitle = title || titleInfo(element);
  let titleText = ownTitle.text || "";
  if (titleText === "") {
    const attr = readAttr(element, "title");
    if (attr) titleText = attr;
  }
  return {
    element, kind, name, titleEl: ownTitle.el || null, titleText,
    base: Array.isArray(base) ? base.slice() : null,
    names: Array.isArray(names) ? names.slice() : [],
  };
}

// Derive which scopes this preview node lives inside.  `base` is the explicit
// enclosing-scope path from an expanded group data-note-path; when absent the
// context path is prepended at show time.  `names` are the subgraph names that
// enclose the node, outermost first.
function derivePreview(element, root) {
  const names = [];
  let base = null;
  let current = element.parentNode;
  let guard = 0;
  while (current && current !== root && guard < 500) {
    guard += 1;
    const kind = readAttr(current, "data-note-kind") || readAttr(current, "data-kind");
    const parsed = parsePathAttribute(readAttr(current, "data-note-path"));
    if (hasClass(current, "sg-mini-open")) {
      let name = readAttr(current, "data-note-name");
      if (!name) name = titleInfo(current).text.trim();
      if (name) names.unshift(name);
    } else if (kind === "subgraph" && parsed !== null) {
      base = parsed;
      const name = readAttr(current, "data-note-name") || titleInfo(current).text.trim();
      if (name) names.unshift(name);
      break;
    } else if (kind === "subgraph") {
      const name = readAttr(current, "data-note-name") || titleInfo(current).text.trim();
      if (name && (hasClass(current, "node") || readAttr(current, "data-note-name") !== null)) names.unshift(name);
      break;
    }
    current = current.parentNode;
  }
  return { base, names };
}

function rectContainsPoint(rect, x, y) {
  if (!rect || typeof rect !== "object") return false;
  const left = finiteNumber(rect.left, finiteNumber(rect.x, null));
  const top = finiteNumber(rect.top, finiteNumber(rect.y, null));
  if (left === null || top === null) return false;
  let right = finiteNumber(rect.right, null);
  let bottom = finiteNumber(rect.bottom, null);
  const width = finiteNumber(rect.width, null);
  const height = finiteNumber(rect.height, null);
  if (right === null && width !== null) right = left + width;
  if (bottom === null && height !== null) bottom = top + height;
  if (right === null || bottom === null) return false;
  return x >= left && x <= right && y >= top && y <= bottom;
}
function miniDepth(node, group) {
  let depth = 0;
  let current = node.parentNode;
  while (current && current !== group) {
    if (isMiniTarget(current)) depth += 1;
    current = current.parentNode;
  }
  return depth;
}
// Preview cards are read-only and carry pointer-events: none, so real browser
// hover events target the expanded subgraph group, not the mini mark under the
// cursor.  Hit-test the preview geometry on the spot (no layout/routing work):
// pick the innermost mini node containing the pointer, preferring the smaller
// box on overlap.
function previewCandidate(group, x, y) {
  if (!group || typeof group.querySelectorAll !== "function") return null;
  let nodes;
  try { nodes = group.querySelectorAll(".sg-mini-node, .sg-mini-var, .sg-mini-open"); } catch { return null; }
  if (!nodes || typeof nodes.length !== "number") return null;
  let best = null;
  for (const node of nodes) {
    let rect;
    try { rect = node.getBoundingClientRect(); } catch { continue; }
    if (!rectContainsPoint(rect, x, y)) continue;
    const width = Math.max(0, finiteNumber(rect.width, 0) || 0);
    const height = Math.max(0, finiteNumber(rect.height, 0) || 0);
    if (!(width > 0 || height > 0)) continue;
    const depth = miniDepth(node, group);
    const area = Math.max(1, width * height);
    if (!best || depth > best.depth || (depth === best.depth && area <= best.area)) {
      best = { node, depth, area };
    }
  }
  return best;
}
function refineWithPreview(item, pointer, root) {
  if (!item || !item.element || !pointer) return item;
  if (isMiniTarget(item.element)) return item;
  if (typeof item.element.querySelector !== "function") return item;
  // Cheap gate: only expanded subgraph cards contain a preview to hit-test.
  let hasPreview = false;
  try { hasPreview = Boolean(item.element.querySelector(".sg-preview")); } catch { hasPreview = false; }
  if (!hasPreview) return item;
  const x = pointer.x;
  const y = pointer.y;
  if (typeof x !== "number" || !Number.isFinite(x) || typeof y !== "number" || !Number.isFinite(y)) return item;
  const found = previewCandidate(item.element, x, y);
  if (!found) return item;
  return resolveTarget(found.node, root) || item;
}
function previewAcrossRoot(root, pointer) {
  if (!root || typeof root.querySelectorAll !== "function" || !pointer) return null;
  const x = pointer.x;
  const y = pointer.y;
  if (typeof x !== "number" || !Number.isFinite(x) || typeof y !== "number" || !Number.isFinite(y)) return null;
  let groups;
  try { groups = root.querySelectorAll(".node.subgraph, [data-note-kind=\"subgraph\"]"); } catch { return null; }
  if (!groups || typeof groups.length !== "number") return null;
  let best = null;
  for (const group of groups) {
    if (!group || isMiniTarget(group) || typeof group.querySelectorAll !== "function") continue;
    let expanded = false;
    try { expanded = typeof group.querySelector === "function" && Boolean(group.querySelector(".sg-preview")); } catch { expanded = false; }
    if (!expanded) continue;
    const found = previewCandidate(group, x, y);
    if (!found) continue;
    if (!best || found.depth > best.found.depth || (found.depth === best.found.depth && found.area < best.found.area)) {
      best = { group, found };
    }
  }
  if (!best) return null;
  return resolveTarget(best.found.node, root);
}

function resolveTarget(target, root) {
  if (!target || typeof target !== "object" || !root) return null;
  let node = target;
  let guard = 0;
  while (node && node !== root && guard < 500) {
    guard += 1;
    if (node._isDocument) return null;
    const kindAttr = readAttr(node, "data-note-kind");
    const nameAttr = readAttr(node, "data-note-name");
    if (KINDS.has(kindAttr) && typeof nameAttr === "string" && nameAttr !== "") {
      const parsed = parsePathAttribute(readAttr(node, "data-note-path"));
      if (parsed !== null) return makeItem(node, kindAttr, nameAttr, parsed, []);
      if (isMiniTarget(node)) {
        const derived = derivePreview(node, root);
        return makeItem(node, kindAttr, nameAttr, derived.base, derived.names);
      }
      return makeItem(node, kindAttr, nameAttr, null, []);
    }
    if (isMiniTarget(node)) {
      const title = titleInfo(node);
      let kind = "module";
      if (hasClass(node, "sg-mini-var")) kind = "variable";
      else if (hasClass(node, "sg-mini-subgraph") || hasClass(node, "sg-mini-open")) kind = "subgraph";
      let name = title.text.trim();
      if (kind === "module") {
        const separator = name.lastIndexOf(" · ");
        if (separator >= 0) name = name.slice(0, separator).trim();
      }
      if (name === "" && typeof node.querySelector === "function") {
        const label = node.querySelector(".sg-mini-name, .sg-mini-var-name, .sg-mini-open-name");
        if (label && typeof label.textContent === "string") name = label.textContent.trim();
      }
      if (name !== "") {
        const derived = derivePreview(node, root);
        return makeItem(node, kind, name, derived.base, derived.names, title);
      }
    } else {
      const legacyKind = readAttr(node, "data-kind");
      const legacyName = readAttr(node, "data-name");
      const tag = legacyKind === "op" ? "module" : legacyKind;
      if (KINDS.has(tag) && typeof legacyName === "string" && legacyName !== ""
          && (hasClass(node, "node") || hasClass(node, "variable") || legacyKind !== null)) {
        return makeItem(node, tag, legacyName, null, []);
      }
    }
    node = node.parentNode;
  }
  return null;
}

// ---- native title hold ----------------------------------------------------

function stashNativeTitles(item, root) {
  const stash = { titles: [], attrs: [] };
  const seenTitles = new Set();
  const seenNodes = new Set();
  let node = item.element;
  let guard = 0;
  while (node && node !== root && guard < 500) {
    guard += 1;
    if (!seenNodes.has(node)) {
      seenNodes.add(node);
      const title = directTitle(node);
      if (title.el && !seenTitles.has(title.el)) {
        seenTitles.add(title.el);
        const parent = title.el.parentNode;
        const next = title.el.nextSibling || null;
        if (parent && typeof parent.removeChild === "function") {
          const heldText = title.el.textContent === null || title.el.textContent === undefined ? "" : String(title.el.textContent);
          heldTitles.set(node, heldText);
          stash.titles.push({ el: title.el, parent, next, node });
          parent.removeChild(title.el);
        }
      }
      const attr = readAttr(node, "title");
      if (attr !== null && attr !== "" && typeof node.removeAttribute === "function") {
        stash.attrs.push({ node, value: attr });
        node.removeAttribute("title");
      }
    }
    node = node.parentNode;
  }
  return stash;
}
function restoreNativeTitles(stash) {
  if (!stash) return;
  for (let index = stash.titles.length - 1; index >= 0; index -= 1) {
    const entry = stash.titles[index];
    if (entry.node) heldTitles.delete(entry.node);
    const parent = entry.parent;
    if (!parent || parent.isConnected === false) continue;
    try {
      if (entry.next && entry.next.parentNode === parent) parent.insertBefore(entry.el, entry.next);
      else if (typeof parent.appendChild === "function") parent.appendChild(entry.el);
    } catch { /* ignore */ }
  }
  for (const entry of stash.attrs) {
    if (entry.node && typeof entry.node.setAttribute === "function") {
      try { entry.node.setAttribute("title", entry.value); } catch { /* ignore */ }
    }
  }
}

// ---- viewport placement ---------------------------------------------------

function anchorBox(anchor) {
  if (!anchor || typeof anchor !== "object") return null;
  let left = finiteNumber(anchor.left, finiteNumber(anchor.x, null));
  let top = finiteNumber(anchor.top, finiteNumber(anchor.y, null));
  if (left === null || top === null) return null;
  let width = finiteNumber(anchor.width, null);
  let height = finiteNumber(anchor.height, null);
  if (width === null) {
    const right = finiteNumber(anchor.right, null);
    width = right === null ? 0 : right - left;
  }
  if (height === null) {
    const bottom = finiteNumber(anchor.bottom, null);
    height = bottom === null ? 0 : bottom - top;
  }
  if (!(width > 0 || height > 0)) return null;
  width = Math.max(0, width);
  height = Math.max(0, height);
  return { left, top, width, height, right: left + width, bottom: top + height };
}

/** Pure viewport-avoidance math for one floating card. */
export function computeNoteTipPosition(options = {}) {
  const margin = Math.max(0, finiteNumber(options.margin, VIEW_MARGIN));
  const gap = Math.max(0, finiteNumber(options.gap, VIEW_GAP));
  const vw = Math.max(1, finiteNumber(options.viewport && options.viewport.width, 1024));
  const vh = Math.max(1, finiteNumber(options.viewport && options.viewport.height, 768));
  const width = Math.max(0, finiteNumber(options.tipWidth, 0));
  const height = Math.max(0, finiteNumber(options.tipHeight, 0));
  const maxLeft = Math.max(margin, vw - margin - width);
  const maxTop = Math.max(margin, vh - margin - height);
  const box = anchorBox(options.anchor);
  let left;
  let top;
  let placement;
  if (box) {
    placement = "below";
    left = box.left + box.width / 2 - width / 2;
    top = box.bottom + gap;
    if (top + height > vh - margin) {
      const aboveTop = box.top - gap - height;
      if (aboveTop >= margin) {
        top = aboveTop;
        placement = "above";
      } else {
        const belowRoom = vh - margin - (box.bottom + gap);
        const aboveRoom = box.top - gap - margin;
        if (aboveRoom > belowRoom && aboveRoom > 0) {
          top = Math.max(margin, aboveTop);
          placement = "above";
        } else {
          placement = "viewport";
        }
      }
    }
    left = Math.min(Math.max(left, margin), maxLeft);
    top = Math.min(Math.max(top, margin), maxTop);
  } else {
    placement = "pointer";
    const px = finiteNumber(options.pointer && options.pointer.x, vw / 2);
    const py = finiteNumber(options.pointer && options.pointer.y, vh / 2);
    left = px + 14;
    top = py + 16;
    if (left + width > vw - margin) left = px - 14 - width;
    if (top + height > vh - margin) top = py - 16 - height;
    left = Math.min(Math.max(left, margin), maxLeft);
    top = Math.min(Math.max(top, margin), maxTop);
  }
  return { left: Math.round(left), top: Math.round(top), placement, width, height };
}

function viewportSize(win, doc) {
  let width = win && typeof win.innerWidth === "number" && win.innerWidth > 0 ? win.innerWidth : 0;
  let height = win && typeof win.innerHeight === "number" && win.innerHeight > 0 ? win.innerHeight : 0;
  if ((!width || !height) && doc) {
    const rootEl = doc.documentElement;
    if (!width && rootEl && typeof rootEl.clientWidth === "number" && rootEl.clientWidth > 0) width = rootEl.clientWidth;
    if (!height && rootEl && typeof rootEl.clientHeight === "number" && rootEl.clientHeight > 0) height = rootEl.clientHeight;
  }
  return { width: width || 1024, height: height || 768 };
}

// ---- Escape ownership ------------------------------------------------------

function isTextInputTarget(target) {
  let node = target;
  let guard = 0;
  while (node && typeof node === "object" && guard < 30) {
    guard += 1;
    const tag = String(node.localName || node.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select") return true;
    if (node.isContentEditable === true) return true;
    const editable = readAttr(node, "contenteditable");
    if (editable !== null && editable !== "false") return true;
    if (node === target) {
      const role = readAttr(node, "role");
      if (role === "textbox" || role === "searchbox" || role === "combobox") return true;
    }
    node = node.parentNode;
  }
  return false;
}
function isDialogOpen(doc, event) {
  if (event && event.target && typeof event.target === "object") {
    let node = event.target;
    let guard = 0;
    while (node && node !== doc && guard < 30) {
      guard += 1;
      const tag = String(node.localName || node.tagName || "").toLowerCase();
      if (tag === "dialog" && (node.open === true || readAttr(node, "open") !== null)) return true;
      node = node.parentNode;
    }
  }
  if (!doc) return false;
  try {
    if (typeof doc.querySelectorAll === "function") {
      const dialogs = doc.querySelectorAll("dialog");
      if (dialogs && typeof dialogs.length === "number") {
        for (const dialog of dialogs) {
          if (dialog && (dialog.open === true || readAttr(dialog, "open") !== null)) return true;
        }
      }
    }
  } catch { /* ignore */ }
  try {
    if (typeof doc.querySelector === "function") {
      if (doc.querySelector("dialog[open]")) return true;
      const modal = doc.querySelector("[aria-modal='true']");
      if (modal && modal.hidden !== true) return true;
    }
  } catch { /* ignore */ }
  try {
    if (typeof doc.querySelectorAll === "function") {
      const roleDialogs = doc.querySelectorAll("[role='dialog'], [role='alertdialog']");
      if (roleDialogs && typeof roleDialogs.length === "number") {
        for (const dialog of roleDialogs) {
          if (dialog && dialog.hidden !== true && readAttr(dialog, "hidden") === null) return true;
        }
      }
    }
  } catch { /* ignore */ }
  return false;
}
function escapeOwnedByEnvironment(event, doc, dragActive) {
  if (dragActive) return true;
  if (event && (event.isComposing === true || event.keyCode === 229)) return true;
  if (isTextInputTarget(event && event.target)) return true;
  if (doc && doc.activeElement && doc.activeElement !== (event && event.target) && isTextInputTarget(doc.activeElement)) return true;
  return isDialogOpen(doc, event);
}

// ---- installation ---------------------------------------------------------

/**
 * Install delegated hover notes on a stable canvas root.
 * Returns {element, hide, destroy}; installing again on the same root returns
 * the same controller and only refreshes getContext/delayMs.
 */
export function installNoteTips(options = {}) {
  const root = options && options.root;
  const getContext = options && options.getContext;
  const inert = { element: null, hide() {}, destroy() {} };
  if (!root || typeof root !== "object" || typeof getContext !== "function") return inert;
  const existing = controllers.get(root);
  if (existing) {
    existing.hooks.getContext = getContext;
    const delay = options && options.delayMs;
    if (typeof delay === "number" && Number.isFinite(delay) && delay >= 0) existing.hooks.delayMs = delay;
    return existing.api;
  }
  const doc = root.ownerDocument || (typeof document !== "undefined" ? document : null);
  if (!doc || typeof doc.createElement !== "function") return inert;
  const win = doc.defaultView || (typeof window !== "undefined" ? window : null);
  const hooks = {
    getContext,
    delayMs: options && typeof options.delayMs === "number" && Number.isFinite(options.delayMs) && options.delayMs >= 0
      ? options.delayMs
      : NOTE_TIP_DELAY,
  };
  const state = {
    hover: null,
    timer: null,
    shown: false,
    stash: null,
    pointer: { x: 0, y: 0 },
    drag: null,
    destroyed: false,
    escConsumed: false,
  };
  const listeners = [];
  const tipEl = doc.createElement("div");
  tipEl.setAttribute("class", "note-tip");
  tipEl.setAttribute("role", "tooltip");
  tipEl.setAttribute("aria-hidden", "true");
  tipEl.hidden = true;
  const host = doc.body || doc.documentElement || root;
  if (host && typeof host.appendChild === "function") host.appendChild(tipEl);

  function bind(target, type, fn, opts) {
    if (!target || typeof target.addEventListener !== "function") return;
    target.addEventListener(type, fn, opts);
    listeners.push({ target, type, fn, opts });
  }
  function clearTimer() {
    if (state.timer !== null) {
      const timer = state.timer;
      state.timer = null;
      try { clearTimeout(timer); } catch { /* ignore */ }
    }
  }
  function restoreStash() {
    if (!state.stash) return;
    try { restoreNativeTitles(state.stash); } catch { /* ignore */ }
    state.stash = null;
  }
  function hideOverlay() {
    if (state.shown || tipEl.hidden !== true) {
      tipEl.hidden = true;
      tipEl.setAttribute("aria-hidden", "true");
    }
    state.shown = false;
    clearChildren(tipEl);
    try {
      tipEl.removeAttribute("data-kind");
      tipEl.removeAttribute("data-placement");
    } catch { /* ignore */ }
  }
  function clearHover() {
    clearTimer();
    state.hover = null;
    restoreStash();
    hideOverlay();
  }
  function updatePointer(event) {
    if (!event) return;
    if (typeof event.clientX === "number" && Number.isFinite(event.clientX)
        && typeof event.clientY === "number" && Number.isFinite(event.clientY)) {
      state.pointer = { x: event.clientX, y: event.clientY };
    }
  }

  function positionTip(item) {
    let rect = null;
    try {
      if (item.element && typeof item.element.getBoundingClientRect === "function") {
        rect = item.element.getBoundingClientRect();
      }
    } catch { rect = null; }
    const viewport = viewportSize(win, doc);
    let width = 0;
    let height = 0;
    try {
      width = Number(tipEl.offsetWidth) || 0;
      height = Number(tipEl.offsetHeight) || 0;
    } catch { /* ignore */ }
    if ((!width || !height) && typeof tipEl.getBoundingClientRect === "function") {
      try {
        const box = tipEl.getBoundingClientRect();
        if (box) {
          width = width || (Number(box.width) || 0);
          height = height || (Number(box.height) || 0);
        }
      } catch { /* ignore */ }
    }
    const position = computeNoteTipPosition({
      anchor: rect, viewport, tipWidth: width, tipHeight: height, pointer: state.pointer,
    });
    if (tipEl.style) {
      tipEl.style.left = position.left + "px";
      tipEl.style.top = position.top + "px";
    }
    tipEl.setAttribute("data-placement", position.placement);
  }

  function showNow() {
    if (state.destroyed) return;
    const hover = state.hover;
    if (!hover) return;
    if (typeof root.contains === "function" && !root.contains(hover.element)) {
      clearHover();
      return;
    }
    let ctx = null;
    try { ctx = hooks.getContext(); } catch { ctx = null; }
    if (!ctx || typeof ctx !== "object") { clearHover(); return; }
    const contextPath = normalizePath(ctx.path);
    const path = hover.base !== null ? hover.base.concat(hover.names) : contextPath.concat(hover.names);
    const item = { ...hover, path };
    let note = null;
    try { note = buildNoteTip(ctx, item); } catch { note = null; }
    if (!note) { clearHover(); return; }
    try { renderNote(doc, tipEl, note); } catch { clearHover(); return; }
    tipEl.hidden = false;
    tipEl.setAttribute("aria-hidden", "false");
    state.shown = true;
    positionTip(item);
  }

  function beginHover(item, event) {
    clearHover();
    state.hover = item;
    updatePointer(event);
    try { state.stash = stashNativeTitles(item, root); } catch { state.stash = null; }
    state.timer = setTimeout(() => {
      state.timer = null;
      showNow();
    }, hooks.delayMs);
  }

  // ---- delegated handlers -------------------------------------------------

  function onOver(event) {
    if (state.destroyed) return;
    updatePointer(event);
    let item = resolveTarget(event && event.target, root);
    item = refineWithPreview(item, state.pointer, root);
    if (!item && !state.drag) item = previewAcrossRoot(root, state.pointer);
    if (!item) {
      if (state.hover) clearHover();
      return;
    }
    if (state.drag) {
      if (state.hover) clearHover();
      return;
    }
    if (state.hover && state.hover.element === item.element) return;
    beginHover(item, event);
  }
  function onOut(event) {
    if (state.destroyed || !state.hover) return;
    const related = event && event.relatedTarget;
    if (related) {
      const next = resolveTarget(related, root);
      if (next && next.element === state.hover.element) return;
    }
    clearHover();
  }
  function onDown(event) {
    if (state.destroyed) return;
    updatePointer(event);
    state.escConsumed = false;
    clearHover();
    state.drag = {
      x: finiteNumber(event && event.clientX, state.pointer.x),
      y: finiteNumber(event && event.clientY, state.pointer.y),
      moved: false,
    };
  }
  function onMove(event) {
    if (state.destroyed) return;
    updatePointer(event);
    if (state.drag) {
      if (typeof event.clientX === "number" && typeof event.clientY === "number") {
        if (Math.hypot(event.clientX - state.drag.x, event.clientY - state.drag.y) > 5) state.drag.moved = true;
      }
      if (typeof event.buttons === "number" && event.buttons === 0) {
        state.drag = null; // the release happened outside our reach; fall through as hover
      } else {
        if (state.hover || state.shown || state.timer !== null) clearHover();
        return;
      }
    }
    if (typeof event.buttons === "number" && event.buttons > 0) {
      if (state.hover || state.shown || state.timer !== null) clearHover();
      state.drag = state.drag || { x: state.pointer.x, y: state.pointer.y, moved: true };
      return;
    }
    let item = resolveTarget(event && event.target, root);
    item = refineWithPreview(item, state.pointer, root);
    if (!item) item = previewAcrossRoot(root, state.pointer);
    if (!item) {
      if (state.hover) clearHover();
      return;
    }
    if (state.hover && state.hover.element === item.element) return;
    beginHover(item, event);
  }
  function onUp(event) {
    if (state.destroyed) return;
    updatePointer(event);
    const drag = state.drag;
    state.drag = null;
    if (drag && drag.moved) return;
    let item = resolveTarget(event && event.target, root);
    item = refineWithPreview(item, state.pointer, root);
    if (!item) item = previewAcrossRoot(root, state.pointer);
    if (!item) return;
    if (state.hover && state.hover.element === item.element) return;
    beginHover(item, event);
  }
  function onCancel() {
    state.drag = null;
    clearHover();
  }
  function onLeave() {
    clearHover();
  }
  function onScroll() {
    clearHover();
  }
  function onKeydown(event) {
    if (!event) return;
    const isEscape = event.key === "Escape" || event.key === "Esc" || event.keyCode === 27;
    if (!isEscape) return;
    // Dragging/wiring, form controls and open dialogs own Escape; never consume it.
    if (state.drag || escapeOwnedByEnvironment(event, doc, false)) {
      state.escConsumed = false;
      if (!state.drag && (state.hover || state.shown || state.timer !== null || state.stash)) clearHover();
      return;
    }
    const visible = state.shown === true && tipEl.hidden === false;
    if (visible) {
      // The note is actually on screen: this Escape only closes it.  preventDefault
      // plus stopPropagation keeps scope-exit / selection / menu handlers out of this
      // key press; the next fresh Escape is not consumed and reaches the app.
      clearHover();
      state.escConsumed = true;
      if (typeof event.preventDefault === "function") event.preventDefault();
      if (typeof event.stopPropagation === "function") event.stopPropagation();
      return;
    }
    if (event.repeat === true && state.escConsumed) {
      // Held-key auto-repeat from the press that closed the note must not navigate.
      if (typeof event.preventDefault === "function") event.preventDefault();
      if (typeof event.stopPropagation === "function") event.stopPropagation();
      return;
    }
    state.escConsumed = false;
    if (state.hover || state.shown || state.timer !== null || state.stash) clearHover();
    // Not visible: never consume — the second Escape (or a pending-note Escape) belongs to the app.
  }
  function onKeyup(event) {
    if (event && (event.key === "Escape" || event.key === "Esc" || event.keyCode === 27)) {
      state.escConsumed = false;
    }
  }
  function onWindowUp() { state.drag = null; }
  function onWindowUpCancel(event) {
    if (event && event.target && typeof root.contains === "function" && root.contains(event.target)) return;
    state.drag = null;
  }
  function onBlur() { state.drag = null; state.escConsumed = false; clearHover(); }
  function onContext() { state.drag = null; clearHover(); }
  function onResize() { if (state.hover || state.shown) clearHover(); }

  const capture = true;
  bind(root, "pointerover", onOver, capture);
  bind(root, "pointerout", onOut, capture);
  bind(root, "pointerdown", onDown, capture);
  bind(root, "pointermove", onMove, capture);
  bind(root, "pointerup", onUp, capture);
  bind(root, "pointercancel", onCancel, capture);
  bind(root, "pointerleave", onLeave, capture);
  bind(root, "mouseover", onOver, capture);
  bind(root, "mouseout", onOut, capture);
  bind(root, "mousedown", onDown, capture);
  bind(root, "mousemove", onMove, capture);
  bind(root, "mouseup", onUp, capture);
  bind(root, "mouseleave", onLeave, capture);
  bind(root, "contextmenu", onContext, capture);
  bind(root, "keydown", onKeydown, capture);
  bind(root, "keyup", onKeyup, capture);
  bind(root, "scroll", onScroll, { capture: true, passive: true });
  if (doc && typeof doc.addEventListener === "function") {
    bind(doc, "scroll", onScroll, { capture: true, passive: true });
    bind(doc, "keydown", onKeydown, capture);
    bind(doc, "keyup", onKeyup, capture);
    bind(doc, "pointerup", onWindowUp, false);
    bind(doc, "mouseup", onWindowUp, false);
    bind(doc, "pointercancel", onCancel, capture);
  }
  if (win && typeof win.addEventListener === "function") {
    bind(win, "scroll", onScroll, { capture: true, passive: true });
    bind(win, "keydown", onKeydown, capture);
    bind(win, "keyup", onKeyup, capture);
    bind(win, "blur", onBlur, capture);
    bind(win, "resize", onResize, capture);
    bind(win, "pointerup", onWindowUp, false);
    bind(win, "mouseup", onWindowUp, false);
    bind(win, "pointercancel", onWindowUpCancel, capture);
    bind(win, "pointermove", onWindowUpCancel, capture);
  }

  const api = {
    element: tipEl,
    hide: clearHover,
    destroy() {
      if (state.destroyed) return;
      state.destroyed = true;
      try { clearHover(); } catch { /* ignore */ }
      for (const entry of listeners) {
        try {
          if (typeof entry.target.removeEventListener === "function") {
            entry.target.removeEventListener(entry.type, entry.fn, entry.opts);
          }
        } catch { /* ignore */ }
      }
      listeners.length = 0;
      try { if (tipEl.parentNode) tipEl.parentNode.removeChild(tipEl); } catch { /* ignore */ }
      controllers.delete(root);
    },
  };
  controllers.set(root, { hooks, api });
  return api;
}
