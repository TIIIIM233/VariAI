/**
 * Pure helpers for embedded input variables ("parameters") on composition
 * modules. DOM-free so the publish checkbox, insert dialog and instance
 * editor can share and unit-test the same normalisation, diffing, hint and
 * publish-row rules under `node --test`.
 *
 * Stable "keys" are the original input variable names recorded when a
 * subgraph is published (e.g. W). A snapshot local variable may have a
 * renamed actual name (e.g. W_2) to avoid capture, so the two are kept
 * separate here: embeddedVariables/embeddedValues are keyed by stable key,
 * while shape hints are looked up by actual name when known.
 */

import { formatShape, parseShapeInput } from "./doc.mjs";
import { defaultPortRows } from "./subgraph.mjs";

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function own(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function normalizeShape(value) {
  // null/undefined mean "no explicit shape"; [] is the explicit scalar pin and
  // must survive normalisation. Only a non-array or a malformed dim is absent.
  if (!Array.isArray(value)) {
    return null;
  }
  const shape = [];
  for (const dim of value) {
    if (typeof dim === "number" && Number.isFinite(dim)) {
      shape.push(dim);
    } else if (typeof dim === "string" && dim.trim() !== "") {
      shape.push(dim);
    } else {
      return null;
    }
  }
  return shape;
}

/**
 * Editor text for a shape: [] is the explicit scalar pin, "" is "no shape".
 * The native editor's comma syntax stays; only the scalar needs brackets so
 * it is not confused with a missing declaration.
 */
export function embeddedShapeText(shape) {
  if (!Array.isArray(shape)) {
    return "";
  }
  return shape.length === 0 ? "[]" : formatShape(shape);
}

/** Parse one embedded shape input: blank means no shape, [] means scalar. */
export function parseEmbeddedShapeText(text) {
  if (text === null || text === undefined) {
    return { ok: true, shape: null };
  }
  const trimmed = String(text).trim();
  if (trimmed === "") {
    return { ok: true, shape: null };
  }
  if (/^\[\s*\]$/.test(trimmed)) {
    return { ok: true, shape: [] };
  }
  try {
    const parsed = parseShapeInput(trimmed);
    return { ok: true, shape: Array.isArray(parsed) ? parsed : null };
  } catch {
    return { ok: false, shape: null };
  }
}

/** Normalise one embedded value: trimmed dtype; shape omitted only when undeclared. */
export function normalizeEmbeddedValue(value) {
  if (!isPlainObject(value)) {
    return null;
  }
  const dtype = typeof value.dtype === "string" ? value.dtype.trim() : "";
  if (!dtype) {
    return null;
  }
  const shape = normalizeShape(value.shape);
  return shape === null ? { dtype } : { dtype, shape };
}

/** Normalise a {stable key: value} map, dropping malformed entries. */
export function normalizeEmbeddedMap(value) {
  if (!isPlainObject(value)) {
    return {};
  }
  const entries = [];
  for (const key of Object.keys(value)) {
    if (typeof key !== "string" || key === "") {
      continue;
    }
    const normalized = normalizeEmbeddedValue(value[key]);
    if (normalized) {
      entries.push([key, normalized]);
    }
  }
  // Object.fromEntries defines own properties, so a "__proto__" variable name
  // can never pollute a prototype.
  return Object.fromEntries(entries);
}

function nonEmptyMap(value) {
  return isPlainObject(value) && Object.keys(value).length > 0;
}

/**
 * Library defaults for a version: version.embeddedVariables first, then the
 * derived versionMeta entry supplied by GET /api/library.
 */
export function embeddedDefaults(versionRecord, versionMeta = null) {
  let source = null;
  if (isPlainObject(versionRecord) && nonEmptyMap(versionRecord.embeddedVariables)) {
    source = versionRecord.embeddedVariables;
  } else if (isPlainObject(versionMeta) && nonEmptyMap(versionMeta.embeddedVariables)) {
    source = versionMeta.embeddedVariables;
  } else if (isPlainObject(versionRecord) && isPlainObject(versionRecord.versionMeta)
      && nonEmptyMap(versionRecord.versionMeta.embeddedVariables)) {
    source = versionRecord.versionMeta.embeddedVariables;
  }
  return normalizeEmbeddedMap(source);
}

/** Scan a subgraph node for `variables.<actual>.embedded` declarations. */
function scanEmbedded(node) {
  const values = [];
  const names = [];
  if (!isPlainObject(node) || !isPlainObject(node.variables)) {
    return { values, names };
  }
  const seen = new Set();
  for (const name of Object.keys(node.variables)) {
    const variable = node.variables[name];
    if (!isPlainObject(variable)) {
      continue;
    }
    const key = variable.embedded;
    if (typeof key !== "string" || key === "" || seen.has(key)) {
      continue;
    }
    seen.add(key);
    names.push([key, name]);
    const value = normalizeEmbeddedValue({ dtype: variable.dtype, shape: variable.shape });
    if (value) {
      values.push([key, value]);
    }
  }
  return { values, names };
}

/** Current embedded values of one instance, keyed by stable key. */
export function embeddedFromNode(node) {
  return Object.fromEntries(scanEmbedded(node).values);
}

/** stable key -> actual local variable name for one instance. */
export function embeddedNames(node) {
  return Object.fromEntries(scanEmbedded(node).names);
}

function embeddedRow(key, value, defaultValue, actualName) {
  const hasDefault = Boolean(defaultValue);
  return {
    key,
    actualName: actualName || key,
    dtype: value ? value.dtype : "",
    shapeText: embeddedShapeText(value ? value.shape : null),
    defaultDtype: defaultValue ? defaultValue.dtype : "",
    defaultShapeText: embeddedShapeText(defaultValue ? defaultValue.shape : null),
    hasDefault,
  };
}

/** Rows for the insert dialog: start from the version defaults. */
export function embeddedRowsForInsert(versionRecord, versionMeta = null) {
  const defaults = embeddedDefaults(versionRecord, versionMeta);
  return Object.keys(defaults).map((key) =>
    embeddedRow(key, defaults[key], defaults[key], key));
}

/**
 * Rows for the bound-instance editor: start from what the instance currently
 * declares, but remember the pinned version defaults for hints and reset.
 */
export function embeddedRowsForInstance(versionRecord, node, versionMeta = null) {
  const defaults = embeddedDefaults(versionRecord, versionMeta);
  const current = embeddedFromNode(node);
  const names = embeddedNames(node);
  const keys = [...Object.keys(defaults)];
  for (const key of [...Object.keys(current), ...Object.keys(names)]) {
    if (!keys.includes(key)) {
      keys.push(key);
    }
  }
  return keys.map((key) => {
    const value = own(current, key) ? current[key] : defaults[key];
    return embeddedRow(key, value, defaults[key], names[key] || key);
  });
}

/** Parse every editable row into a complete {stable key: value} map. */
export function readEmbeddedRows(rows) {
  const pairs = [];
  const errors = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row.key !== "string" || row.key === "") {
      continue;
    }
    const key = row.key;
    const dtype = typeof row.dtype === "string" ? row.dtype.trim() : "";
    const shapeText = typeof row.shapeText === "string" ? row.shapeText : "";
    const parsedShape = parseEmbeddedShapeText(shapeText);
    const shape = parsedShape.shape;
    const shapeReadable = parsedShape.ok;
    let valid = true;
    if (!dtype) {
      errors.push({ key, field: "dtype", message: "内嵌变量 " + key + " 的 dtype 不能为空" });
      valid = false;
    }
    if (!shapeReadable) {
      errors.push({ key, field: "shape", message: "内嵌变量 " + key + " 的 shape 无法解析" });
      valid = false;
    }
    if (!valid) {
      continue;
    }
    pairs.push([key, shape === null ? { dtype } : { dtype, shape }]);
  }
  return { ok: errors.length === 0, values: Object.fromEntries(pairs), errors };
}

function sameEmbeddedValue(left, right) {
  if (!left || !right || left.dtype !== right.dtype) {
    return false;
  }
  const aHas = Array.isArray(left.shape);
  const bHas = Array.isArray(right.shape);
  if (aHas !== bHas) {
    return false; // missing shape vs explicit scalar [] are different states
  }
  if (!aHas) {
    return true;
  }
  const a = left.shape;
  const b = right.shape;
  return a.length === b.length && a.every((dim, index) => dim === b[index]);
}

/**
 * Diff edited rows against a baseline for a request body.
 *
 * Insert: baseline === defaults, so untouched rows are omitted and nothing is
 * ever sent as null. Instance edit: baseline is the instance current value;
 * a value equal to the pinned library default is sent as null so the engine
 * clears the override. Invalid rows yield no partial values map.
 */
export function embeddedRequestValues(rows, options = {}) {
  const baseline = normalizeEmbeddedMap(options.baseline);
  const defaults = normalizeEmbeddedMap(options.defaults);
  const restoreWithNull = options.restoreWithNull === true;
  const read = readEmbeddedRows(rows);
  if (!read.ok) {
    return { ok: false, values: {}, errors: read.errors, hasChanges: false };
  }
  const pairs = [];
  for (const key of Object.keys(read.values)) {
    const value = read.values[key];
    if (own(baseline, key) && sameEmbeddedValue(value, baseline[key])) {
      continue;
    }
    if (restoreWithNull && own(defaults, key) && sameEmbeddedValue(value, defaults[key])) {
      // Only a real current value needs clearing; an absent declaration is
      // already at the default, so it must not look dirty on open.
      if (own(baseline, key)) {
        pairs.push([key, null]);
      }
      continue;
    }
    pairs.push([key, value]);
  }
  return {
    ok: true,
    values: Object.fromEntries(pairs),
    errors: [],
    hasChanges: pairs.length > 0,
  };
}

function shapeFromTable(table, name) {
  if (!isPlainObject(table) || typeof name !== "string" || !own(table, name)) {
    return null;
  }
  const shape = table[name];
  // scope_shapes can carry [] for an explicitly declared scalar: keep it.
  if (!Array.isArray(shape)) {
    return null;
  }
  return [...shape];
}

/**
 * Inferred native shape for one embedded variable from a preview envelope.
 * The candidate scope table (`scope_shapes[<parent>/<instance>]`) is
 * authoritative; if present it must contain the variable, otherwise the hint
 * is unknown. Falling back to the root table could show a shadowed root shape.
 */
export function embeddedShapeHint(preview, key, actualName = key, scopePath = null) {
  if (!isPlainObject(preview)) {
    return null;
  }
  if (isPlainObject(preview.scope_shapes)) {
    let scopeKey = "";
    if (Array.isArray(scopePath)) {
      scopeKey = scopePath.join("/");
    } else if (typeof scopePath === "string") {
      scopeKey = scopePath;
    }
    if (!own(preview.scope_shapes, scopeKey)) {
      return null;
    }
    const table = preview.scope_shapes[scopeKey];
    return shapeFromTable(table, actualName) || shapeFromTable(table, key);
  }
  if (isPlainObject(preview.shapes)) {
    return shapeFromTable(preview.shapes, actualName) || shapeFromTable(preview.shapes, key);
  }
  return null;
}

/**
 * {stable key: inferred shape} for the given editor rows.
 * `preview.embeddedNames` (when the server supplies it) wins over the row
 * actualName, which in turn wins over the stable key. Options accept either
 * a complete scopePath or parent path + instance name.
 */
export function embeddedShapeHints(preview, rows, options = {}) {
  const { path = [], name = null, scopePath = null, names = null } = options || {};
  let scope = scopePath;
  if (scope === null || scope === undefined) {
    scope = Array.isArray(path) ? [...path] : [];
    if (typeof name === "string" && name !== "") {
      scope.push(name);
    }
  }
  const previewNames = isPlainObject(preview) && isPlainObject(preview.embeddedNames)
    ? preview.embeddedNames : null;
  const pairs = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row.key !== "string" || row.key === "") {
      continue;
    }
    const actualName = (names && own(names, row.key) ? names[row.key] : null)
      || (previewNames && typeof previewNames[row.key] === "string" ? previewNames[row.key] : null)
      || row.actualName || row.key;
    const hint = embeddedShapeHint(preview, row.key, actualName, scope);
    if (hint) {
      pairs.push([row.key, hint]);
    }
  }
  return Object.fromEntries(pairs);
}

/** Stable cache identity for the bound-instance embedded editor. */
export function embeddedBindingKey(binding) {
  if (!isPlainObject(binding)) {
    return "";
  }
  return JSON.stringify([
    binding.instanceId ?? null,
    Array.isArray(binding.path) ? binding.path : [],
    binding.name ?? "",
    binding.version ?? null,
    binding.definitionDigest ?? "",
  ]);
}

function optionsFor(previousPorts, direction) {
  const source = isPlainObject(previousPorts)
    ? previousPorts[direction === "output" ? "outputs" : "inputs"]
    : null;
  return (Array.isArray(source) ? source : [])
    .filter((port) => port && port.portId)
    .map((port) => ({ portId: port.portId, name: port.name }));
}

/**
 * Rebase publish rows on a preview response without losing the user's work.
 *
 * The server preview omits candidates that were selected as embedded inputs,
 * so embedded rows are kept from the previous rows (so unchecking works).
 * Names, row order and still-valid inheritance survive; options are always
 * refreshed from the latest previousPorts; candidates that truly disappeared
 * are dropped.
 */
export function mergePublishRows(previousRows, candidates, previousPorts) {
  const fresh = defaultPortRows(Array.isArray(candidates) ? candidates : [], previousPorts || null);
  const freshByKey = new Map(fresh.map((row) => [row.key, row]));
  const seen = new Set();
  const rows = [];
  for (const old of Array.isArray(previousRows) ? previousRows : []) {
    if (!old || typeof old.key !== "string" || seen.has(old.key)) {
      continue;
    }
    seen.add(old.key);
    const next = freshByKey.get(old.key);
    const keepEmbedded = old.direction !== "output" && old.embedded === true;
    if (!next && !keepEmbedded) {
      continue;
    }
    const direction = next ? next.direction : "input";
    const base = next || {
      key: old.key,
      direction,
      dtype: old.dtype,
      shape: Array.isArray(old.shape) ? old.shape : null,
      options: optionsFor(previousPorts, direction),
    };
    const options = Array.isArray(base.options) ? base.options : [];
    const inherit = old.inherit && options.some((option) => option.portId === old.inherit)
      ? old.inherit : "";
    rows.push({
      ...base,
      name: typeof old.name === "string" ? old.name : (base.name || old.key),
      inherit,
      embedded: keepEmbedded,
    });
  }
  for (const next of fresh) {
    if (seen.has(next.key)) {
      continue;
    }
    seen.add(next.key);
    rows.push({ ...next, embedded: false });
  }
  return rows;
}

/** Original candidate keys currently marked embedded (inputs only). */
export function embeddedInputsOf(rows) {
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => row && row.direction !== "output" && row.embedded === true
      && typeof row.key === "string" && row.key !== "")
    .map((row) => row.key);
}

/**
 * Publish request port edits for all rows: embedded inputs stay out of ports
 * and portMap entirely while keeping their place in the row list.
 */
export function publishPortsRequest(rows) {
  const ports = { inputs: [], outputs: [] };
  const portMap = {};
  const embeddedInputs = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row.key !== "string" || row.key === "") {
      continue;
    }
    if (row.direction === "output") {
      ports.outputs.push({ key: row.key, name: row.name });
    } else if (row.embedded === true) {
      embeddedInputs.push(row.key);
      continue;
    } else {
      ports.inputs.push({ key: row.key, name: row.name });
    }
    if (row.inherit) {
      portMap[row.key] = row.inherit;
    }
  }
  return { ports, portMap, embeddedInputs };
}

/** Short publish-preview note describing the chosen embedded inputs. */
export function embeddedPublishNote(preview, request) {
  const keys = request && Array.isArray(request.embeddedInputs) ? request.embeddedInputs : [];
  if (keys.length === 0) {
    return "";
  }
  const variables = isPlainObject(preview) && isPlainObject(preview.embeddedVariables)
    ? preview.embeddedVariables : {};
  const parts = [];
  for (const key of keys) {
    if (typeof key !== "string" || key === "") {
      continue;
    }
    const value = own(variables, key) ? variables[key] : null;
    const dtype = value && typeof value.dtype === "string" ? value.dtype : "";
    const shape = value && Array.isArray(value.shape) ? embeddedShapeText(value.shape) : "";
    const detail = [dtype, shape].filter(Boolean).join(" · ");
    parts.push(detail ? key + "（" + detail + "）" : key);
  }
  if (parts.length === 0) {
    return "";
  }
  return "将内嵌 " + parts.join("、") + "为模块内部变量：它们不再出现在对外输入端口，插入实例时可分别设置 dtype 和形状。";
}

function embeddedValueText(value) {
  if (!isPlainObject(value)) {
    return "—";
  }
  const dtype = typeof value.dtype === "string" && value.dtype !== "" ? value.dtype : "?";
  const shape = Array.isArray(value.shape) ? embeddedShapeText(value.shape) : "未写形状";
  return dtype + " · " + shape;
}

/** Upgrade preview embedded changes from the shapes the service may emit. */
export function embeddedUpgradeChanges(preview) {
  if (!isPlainObject(preview)) {
    return [];
  }
  const sources = [
    preview.embeddedChanges,
    isPlainObject(preview.changes) ? preview.changes.embedded : null,
    isPlainObject(preview.diff) ? preview.diff.embedded : null,
  ];
  for (const source of sources) {
    if (Array.isArray(source)) {
      return source.filter((entry) => entry && typeof entry.key === "string" && entry.key !== "");
    }
  }
  return [];
}

/**
 * Short Chinese lines for the upgrade preview diff. Unchanged entries are
 * omitted; when a version has no embedded changes this returns an empty list
 * so the pre-existing upgrade UI stays byte-for-byte unchanged.
 */
export function embeddedUpgradeNotes(preview) {
  const notes = [];
  for (const change of embeddedUpgradeChanges(preview)) {
    const key = change.key;
    const status = typeof change.status === "string" ? change.status : "";
    if (status === "added") {
      notes.push("新增内嵌 " + key + "（" + embeddedValueText(change.to || change.default) + "）");
    } else if (status === "removed") {
      notes.push("移除内嵌 " + key + (change.overridden === true
        ? "（当前实例有覆盖；须先清除覆盖或重配）"
        : "（未覆盖，随新版移除）"));
    } else if (status === "default-changed") {
      notes.push("内嵌 " + key + " 默认值 " + embeddedValueText(change.from)
        + " → " + embeddedValueText(change.to || change.default));
    } else if (status === "override-kept") {
      notes.push("内嵌 " + key + " 保留实例覆盖 " + embeddedValueText(change.to)
        + "（新默认 " + embeddedValueText(change.default) + "）");
    } else if (status === "unchanged") {
      continue;
    } else {
      notes.push("内嵌 " + key + "：" + (status || "变化"));
    }
  }
  return notes;
}
