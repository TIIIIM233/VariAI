/**
 * Pure view model for the left component palette and its drop dialogs.
 *
 * DOM-free so grouping, search, disabled reasons, name prefills and catalog
 * field validation run under `node --test`. The browser shell owns panels,
 * focus, drag gestures and the dialogs themselves.
 */

import { isSubgraph } from "./doc.mjs";
import { bindingAt } from "./subgraph.mjs";

const BUSY_REASON = "正在同步修改，稍后再添加";
const LOCKED_REASON = "锁定视图只读，不能添加组件";
const LIBRARY_DRAFT_REASON = "当前有未连线草稿，先完成连线再插入组合模块";
const FIELD_TYPES = ["int", "float", "bool", "str", "json"];

/**
 * A fresh node instance name derived from an operator name. Invalid runs become
 * underscores, leading/trailing underscores are dropped, an empty result is
 * `node`, and a leading digit is prefixed with `m_`. Existing names in
 * `occupied` (Set or array, document modules plus drafts) get `_2`, `_3`, ...
 */
export function nextNodeName(op, occupied) {
  let base = String(op ?? "").replace(/[^A-Za-z0-9_]/g, "_").replace(/^_+|_+$/g, "");
  if (base === "") {
    base = "node";
  }
  if (/^[0-9]/.test(base)) {
    base = "m_" + base;
  }
  const taken = occupied instanceof Set
    ? occupied
    : new Set(Array.isArray(occupied) ? occupied : []);
  if (!taken.has(base)) {
    return base;
  }
  let counter = 2;
  while (taken.has(base + "_" + counter)) {
    counter += 1;
  }
  return base + "_" + counter;
}

function catalogFieldType(field) {
  const type = field && typeof field.type === "string" ? field.type : "";
  return FIELD_TYPES.includes(type) ? type : "json";
}

function rawText(value) {
  if (typeof value === "string") {
    return value;
  }
  if (value === undefined || value === null) {
    return "";
  }
  return String(value);
}

/**
 * Validate and parse a drop dialog's raw field values with the same rules as
 * the inspector's `readFieldValue`: bool is always present (false included),
 * empty int/float/json values are omitted (never sent as an invented null),
 * strings are kept as typed, and a required field with no value reports 必填.
 * `values` is ordered by the catalog fields and only carries sendable values;
 * every issue names its field so the dialog can list `{path, message}`.
 */
export function operatorFieldValues(fields, raw) {
  const list = Array.isArray(fields) ? fields : [];
  const source = raw && typeof raw === "object" ? raw : {};
  const values = {};
  const issues = [];
  for (const field of list) {
    if (!field || typeof field.name !== "string" || field.name === "") {
      continue;
    }
    const name = field.name;
    const type = catalogFieldType(field);
    const present = Object.hasOwn(source, name);
    const rawValue = present ? source[name] : undefined;
    if (type === "bool") {
      // A checkbox is always answerable: false is a real value, not an empty.
      let enabled;
      if (typeof rawValue === "string") {
        const text = rawValue.trim().toLowerCase();
        enabled = text === "true" || text === "1" || text === "on";
      } else {
        enabled = Boolean(rawValue);
      }
      values[name] = enabled;
      continue;
    }
    if (type === "str") {
      if ((rawValue === undefined || rawValue === null || rawValue === "") && field.required === true) {
        issues.push({ field: name, message: "必填" });
        continue;
      }
      if (present && rawValue !== undefined && rawValue !== null) {
        values[name] = String(rawValue);
      }
      continue;
    }
    const text = rawText(rawValue);
    if (text.trim() === "") {
      if (field.required === true) {
        issues.push({ field: name, message: "必填" });
      }
      continue;
    }
    if (type === "int" || type === "float") {
      const number = Number(text.trim());
      if (!Number.isFinite(number)) {
        issues.push({ field: name, message: `字段 "${name}" 不是有效数字` });
        continue;
      }
      if (type === "int" && !Number.isInteger(number)) {
        issues.push({ field: name, message: `字段 "${name}" 必须是整数` });
        continue;
      }
      values[name] = number;
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(text.trim());
    } catch {
      issues.push({ field: name, message: `字段 "${name}" 不是合法 JSON` });
      continue;
    }
    if (parsed !== null) {
      values[name] = parsed;
    }
  }
  return { ok: issues.length === 0, values, issues };
}

function searchParts(item) {
  const parts = [item.label, item.searchText, item.category];
  if (item.version !== undefined && item.version !== null && item.version !== "") {
    parts.push("v" + item.version, String(item.version));
  }
  return parts.filter((part) => typeof part === "string" && part !== "").join(" ").toLowerCase();
}

/**
 * Build the four fixed palette groups for the current scope and library.
 * Operators keep catalog order; ordinary subgraphs are sorted by name with
 * the blank-subgraph entry first; bound instances, leaf modules and nested
 * scopes are excluded. Every item always carries `disabled` and `reason`.
 */
export function paletteView({
  ops = [],
  scope = null,
  path = [],
  bindings = [],
  library = null,
  draftsCount = 0,
  busy = false,
  locked = false,
  query = "",
} = {}) {
  const normalized = typeof query === "string" ? query.trim().toLowerCase() : "";
  const blockedReason = busy ? BUSY_REASON : locked ? LOCKED_REASON : "";
  const blocked = Boolean(blockedReason);
  const draftReason = draftsCount > 0 ? LIBRARY_DRAFT_REASON : "";
  const libraryDisabled = blocked || Boolean(draftReason);
  const libraryReason = blockedReason || draftReason;

  const operatorItems = { builtin: [], shape: [] };
  for (const entry of Array.isArray(ops) ? ops : []) {
    if (!entry || typeof entry.op !== "string" || entry.op === "") {
      continue;
    }
    // An old server omits origin: keep listing the op as a builtin operator.
    const origin = entry.origin === "shape" ? "shape" : "module";
    operatorItems[origin === "shape" ? "shape" : "builtin"].push({
      kind: "operator",
      key: "operator:" + entry.op,
      op: entry.op,
      origin,
      label: entry.op,
      searchText: entry.op + (origin === "shape" ? " 形状算子" : " 内置算子"),
      disabled: blocked,
      reason: blockedReason,
    });
  }

  const scopeModules = scope && typeof scope === "object"
    && scope.modules && typeof scope.modules === "object"
    ? scope.modules : {};
  const subgraphNames = Object.keys(scopeModules)
    .filter((name) => isSubgraph(scopeModules[name]) && !bindingAt(bindings, path, name))
    .sort();
  const subgraphItems = [{
    kind: "subgraph-blank",
    key: "subgraph-blank",
    label: "新建空白子图",
    searchText: "新建空白子图 子图",
    disabled: blocked,
    reason: blockedReason,
  }];
  for (const name of subgraphNames) {
    subgraphItems.push({
      kind: "subgraph-copy",
      key: "subgraph-copy:" + name,
      source: name,
      label: name,
      searchText: name + " 子图",
      disabled: blocked,
      reason: blockedReason,
    });
  }

  const libraryAvailable = Boolean(library) && library.available !== false;
  let libraryEmptyText = libraryAvailable ? "还没有组合模块" : "组合模块库不可用";
  const libraryItems = [];
  if (libraryAvailable) {
    const modules = Array.isArray(library.modules) ? library.modules : [];
    for (const mod of modules) {
      if (!mod || typeof mod.moduleId !== "string" || typeof mod.name !== "string") {
        continue;
      }
      const category = typeof mod.category === "string" ? mod.category : "";
      const versions = Array.isArray(mod.versions) ? [...mod.versions] : [];
      versions.sort((left, right) => Number(right && right.version) - Number(left && left.version));
      for (const record of versions) {
        if (!record || record.version === undefined || record.version === null || record.version === "") {
          continue;
        }
        const version = record.version;
        libraryItems.push({
          kind: "library-insert",
          key: "library:" + mod.moduleId + ":" + version,
          moduleId: mod.moduleId,
          moduleName: mod.name,
          version,
          category,
          label: mod.name + " · v" + version,
          searchText: [mod.name, category, "v" + version, "组合模块"].filter(Boolean).join(" "),
          disabled: libraryDisabled,
          reason: libraryReason,
        });
      }
    }
  }

  const groups = [
    { id: "builtin", label: "内置与导入算子", emptyText: "暂无可用算子", items: operatorItems.builtin },
    { id: "shape", label: "注册的形状算子", emptyText: "还没有网页注册的算子", items: operatorItems.shape },
    { id: "subgraphs", label: "子图", emptyText: "当前作用域没有普通子图", items: subgraphItems },
    { id: "library", label: "组合模块库", emptyText: libraryEmptyText, items: libraryItems },
  ];
  if (normalized !== "") {
    for (const group of groups) {
      group.items = group.items.filter((item) => searchParts(item).includes(normalized));
    }
  }
  return {
    groups,
    empty: groups.every((group) => group.items.length === 0),
    query: normalized,
  };
}
