/**
 * VariAI beta.3 metadata editor: the inspector panel for variables, leaf
 * modules and subgraph instances/definitions, plus the operator registration
 * parameter/description editor.  All user text is written with textContent or
 * input values (never innerHTML); no eval and no prototype writes are used.
 *
 * Public entry point: `createMetaEditor({ onApply })` ->
 *   { render(ctx), registration(container), readRegistration(),
 *     resetRegistration(), focus() }.
 *
 * `onApply(patch)` receives an incremental body patch; `undefined` values
 * mean "delete this key".  A rejected promise or thrown error is shown in
 * the panel and the draft inputs are preserved.
 */

import { getScope } from "./doc.mjs";
import {
  DESCRIPTION_MAX,
  PARAM_TYPES,
  TYPE_LABELS,
  axisRefOptions,
  constraintText,
  controlFromParamValue,
  countChars,
  decodeEnumSelection,
  deepEqual,
  descriptionIssue,
  enumDefaultOptions,
  enumValueOptions,
  evaluateParamControls,
  formatValueText,
  isParamRef,
  isPlainObject,
  isValidParamName,
  newDefRow,
  parameterHintText,
  parseChoicesText,
  parseValueText,
  rowsFromDefs,
  rowsToDefs,
  typeLabel,
  validateAxisControl,
  validateDefs,
} from "./param-schema.mjs";

const META_KINDS = new Set(["variable", "module", "subgraph"]);
const KIND_LABELS = { variable: "变量", module: "节点", subgraph: "子图" };

function own(object, key) {
  return object !== null && object !== undefined
    && Object.prototype.hasOwnProperty.call(object, key);
}

function cloneValue(value) {
  if (Array.isArray(value)) {
    return value.map(cloneValue);
  }
  if (isPlainObject(value)) {
    const copy = {};
    for (const key of Object.keys(value)) {
      Object.defineProperty(copy, key, {
        value: cloneValue(value[key]), enumerable: true, writable: true, configurable: true,
      });
    }
    return copy;
  }
  return value;
}

function messageOf(error) {
  if (error && typeof error.message === "string" && error.message !== "") {
    return error.message;
  }
  return typeof error === "string" && error !== "" ? error : "应用失败";
}

function normalizeAxis(raw) {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (isPlainObject(raw) && isParamRef(raw)) {
    return { $param: typeof raw.$param === "string" ? raw.$param : "" };
  }
  return cloneValue(raw);
}

function axisToControl(raw) {
  if (raw === undefined || raw === null) {
    return { mode: "literal", text: "", ref: "" };
  }
  if (isPlainObject(raw) && isParamRef(raw)) {
    return {
      mode: "ref",
      text: "",
      ref: typeof raw.$param === "string" ? raw.$param : "",
    };
  }
  return {
    mode: "literal",
    text: typeof raw === "string" || typeof raw === "number" ? String(raw) : formatValueText("int", raw),
    ref: "",
  };
}

function entryDefs(entry) {
  if (!entry || !isPlainObject(entry.paramDefs)) {
    return {};
  }
  return cloneValue(entry.paramDefs);
}

function moduleHasAxis(nodeObj, entry) {
  if (own(nodeObj, "axis")) {
    return true;
  }
  if (!entry) {
    return false;
  }
  if (entry.op === "concat" || entry.op === "split") {
    return true;
  }
  const fields = Array.isArray(entry.fields) ? entry.fields : [];
  return fields.some((field) => field && field.name === "axis");
}

/**
 * Build a pure draft state for one selected body.  `pathLength` is how many
 * enclosing subgraph scopes contain the selection: references are only valid
 * inside a subgraph (never at the document root).  `scopeDefs` is the direct
 * parent scope paramDefs object (or null/undefined at/under an undeclared
 * scope).
 */
export function createMetaState({
  node = null,
  kind = "none",
  entry = null,
  scopeDefs = null,
  pathLength = 0,
  locked = false,
  instanceOnly = false,
} = {}) {
  const kindValue = META_KINDS.has(kind) ? kind : "none";
  const nodeObj = isPlainObject(node) ? node : {};
  const description = typeof nodeObj.description === "string" ? nodeObj.description : "";
  const defsEditable = kindValue === "subgraph" && !instanceOnly && !locked;
  let rawDefs = {};
  if (kindValue === "subgraph") {
    rawDefs = isPlainObject(nodeObj.paramDefs) ? cloneValue(nodeObj.paramDefs) : {};
  } else if (kindValue === "module") {
    rawDefs = entryDefs(entry);
  }
  const paramsKind = kindValue === "module" || kindValue === "subgraph";
  const existingParams = paramsKind && isPlainObject(nodeObj.params) ? cloneValue(nodeObj.params) : {};
  const rows = (kindValue === "subgraph" || kindValue === "module") ? rowsFromDefs(rawDefs) : [];
  const nextRowId = rows.reduce((max, row) => Math.max(max, Number(row.id) || 0), 0) + 1;
  const controls = new Map();
  const firstRowByName = new Map();
  for (const row of rows) {
    if (!firstRowByName.has(row.name)) {
      firstRowByName.set(row.name, row.id);
      const body = isPlainObject(rawDefs[row.name]) ? rawDefs[row.name] : { type: row.type };
      controls.set(row.id, controlFromParamValue(body, own(existingParams, row.name) ? existingParams[row.name] : undefined));
    } else {
      controls.set(row.id, { mode: "literal", text: "", ref: "" });
    }
  }
  let refDefs = null;
  if (pathLength > 0 && scopeDefs && isPlainObject(scopeDefs)) {
    refDefs = validateDefs(scopeDefs).defs;
  }
  let hasAxis = false;
  let axis = { mode: "literal", text: "", ref: "" };
  if (kindValue === "module") {
    hasAxis = moduleHasAxis(nodeObj, entry);
    axis = axisToControl(nodeObj.axis);
  }
  let baseDefs = {};
  if (kindValue === "subgraph" && defsEditable) {
    baseDefs = rowsToDefs(rows).defs;
  } else if (paramsKind) {
    baseDefs = validateDefs(rawDefs).defs;
  }
  const defNames = new Set(Object.keys(baseDefs));
  const unknownParamNames = paramsKind
    ? Object.keys(existingParams).filter((name) => !defNames.has(name))
    : [];
  const controlsArray = [];
  const seenControlNames = new Set();
  for (const row of rows) {
    if (defNames.has(row.name) && !seenControlNames.has(row.name)) {
      seenControlNames.add(row.name);
      controlsArray.push({ ...controls.get(row.id), id: row.id, name: row.name });
    }
  }
  const baseParams = paramsKind
    ? evaluateParamControls(baseDefs, controlsArray, { refDefs }).params
    : {};
  return {
    node: nodeObj,
    kind: kindValue,
    entry,
    locked: Boolean(locked),
    instanceOnly: Boolean(instanceOnly),
    description,
    rawDefs,
    rows,
    nextRowId,
    controls,
    defsEditable,
    refDefs,
    hasAxis,
    axis,
    unknownParamNames,
    base: {
      description,
      defs: baseDefs,
      params: baseParams,
      axis: kindValue === "module" ? normalizeAxis(nodeObj.axis) : undefined,
    },
  };
}

/** Controls for the parameter fields after the current defs are known. */
function currentControls(state, defs) {
  const out = [];
  const seen = new Set();
  for (const row of state.rows) {
    if (own(defs, row.name) && !seen.has(row.name)) {
      seen.add(row.name);
      out.push({ ...(state.controls.get(row.id) || { mode: "literal", text: "", ref: "" }), id: row.id, name: row.name });
    }
  }
  return out;
}

/**
 * Evaluate one draft state: client-side validation + incremental body patch.
 * Defaults are never materialised, references stay objects, and untouched
 * fields are omitted from the patch.
 */
export function evaluateMetaState(state) {
  const kind = state.kind;
  const errors = [];
  const patch = {};
  if (kind === "none") {
    return {
      ok: false, errors: [{ scope: "node", message: "未找到可编辑的对象" }],
      patch: {}, hasChanges: false, params: {}, defs: {}, description: "",
      paramsErrorsByName: {}, axis: undefined, axisError: "",
    };
  }
  const descIssue = descriptionIssue(state.description);
  if (descIssue) {
    errors.push({ scope: "description", message: descIssue });
  }
  let defs = {};
  let defsOk = true;
  if (kind === "subgraph" && state.defsEditable) {
    const built = rowsToDefs(state.rows);
    defs = built.defs;
    defsOk = built.ok;
    for (const item of built.errors) {
      errors.push({ scope: "def", rowId: item.rowId, field: item.field, message: item.message });
    }
  } else if (kind === "subgraph" || kind === "module") {
    const validated = validateDefs(state.rawDefs);
    defs = validated.defs;
    defsOk = validated.ok;
    const rowIdByName = new Map();
    for (const row of state.rows) {
      if (!rowIdByName.has(row.name)) {
        rowIdByName.set(row.name, row.id);
      }
    }
    for (const item of validated.errors) {
      errors.push({
        scope: "def",
        rowId: item.name !== null && rowIdByName.has(item.name) ? rowIdByName.get(item.name) : null,
        field: item.field,
        message: item.message,
      });
    }
  } else {
    defs = {};
  }
  let params = {};
  let paramsErrorsByName = {};
  if (kind === "module" || kind === "subgraph") {
    const result = evaluateParamControls(defs, currentControls(state, defs), {
      refDefs: state.refDefs,
      unknownKeys: state.unknownParamNames,
    });
    params = result.params;
    paramsErrorsByName = result.errorsByName;
    for (const item of result.errors) {
      errors.push({ scope: "param", name: item.name, message: item.message });
    }
  }
  let axisValue;
  let axisError = "";
  const axisEditable = kind === "module" && state.hasAxis && !state.instanceOnly;
  if (axisEditable) {
    const axisResult = validateAxisControl(state.axis, state.refDefs);
    if (!axisResult.ok) {
      axisError = axisResult.error || "axis 无效";
      errors.push({ scope: "axis", message: axisError });
    } else if (!axisResult.unset) {
      axisValue = axisResult.value;
    }
  } else if (kind === "module" && state.hasAxis && state.instanceOnly) {
    axisValue = undefined;
  }
  const base = state.base;
  if (typeof state.description === "string" && state.description !== base.description) {
    patch.description = state.description === "" ? undefined : state.description;
  }
  if (kind === "module" || kind === "subgraph") {
    if (!deepEqual(params, base.params)) {
      patch.params = Object.keys(params).length > 0 ? params : undefined;
    }
  }
  if (kind === "subgraph" && state.defsEditable && defsOk && !deepEqual(defs, base.defs)) {
    patch.paramDefs = Object.keys(defs).length > 0 ? defs : undefined;
  }
  if (axisEditable && !deepEqual(axisValue, base.axis)) {
    patch.axis = axisValue === undefined ? undefined : axisValue;
  }
  return {
    ok: errors.length === 0,
    errors,
    patch,
    hasChanges: Object.keys(patch).length > 0,
    params,
    defs,
    defsOk,
    description: state.description,
    paramsErrorsByName,
    axis: axisValue,
    axisError,
  };
}

// --- shared DOM helpers ---------------------------------------------------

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

function variableSummaryText(node) {
  const dtype = typeof node.dtype === "string" ? node.dtype : "未知 dtype";
  const shape = Array.isArray(node.shape) ? node.shape.join(" × ") : "未固定形状";
  return `${dtype} · ${shape}（由原有属性表单编辑）`;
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

function typeSelectOptions(current) {
  const options = PARAM_TYPES.map((type) => ({ value: type, label: TYPE_LABELS[type] || type }));
  if (current !== "" && !PARAM_TYPES.includes(current)) {
    options.unshift({ value: current, label: `未知类型：${current}` });
  } else if (current === "") {
    options.unshift({ value: "", label: "请选择类型" });
  }
  return options;
}

/**
 * Editable paramDefs table shared by the inspector definition section and
 * the operator registration dialog.  `rows` are mutated in place.  Callers
 * rebuild the table for type/add/remove changes; choices edits only refresh
 * that row's default control in place (so typing keeps focus).
 */
function buildDefsTable({
  rows, editable, compact = false, onEdit, onChoices, onTypeChange, onAdd, onRemove, onCommit,
}) {
  const rowNodes = new Map();
  const table = h("table", { class: "meta-defs-table" + (compact ? " meta-defs-compact" : "") });
  const thead = h("thead", null, h("tr", null,
    h("th", { text: "参数名" }),
    h("th", { text: "类型" }),
    h("th", { text: "默认值" }),
    h("th", { text: "说明" }),
    h("th", { class: "meta-th-actions", text: "操作" }),
  ));
  const tbody = h("tbody");
  table.append(thead, tbody);

  function defaultControl(row) {
    const common = {
      class: "meta-input meta-default-input",
      "aria-label": `${row.name || "参数"} 的默认值`,
      "data-def-field": "default",
      disabled: !editable,
    };
    if (row.type === "bool") {
      const options = [
        { value: "", label: "不设默认（必填）" },
        { value: "true", label: "true" },
        { value: "false", label: "false" },
      ];
      if (row.defaultText !== "" && row.defaultText !== "true" && row.defaultText !== "false") {
        options.push({ value: row.defaultText, label: `无效值：${row.defaultText}` });
      }
      return selectEl({
        ...common,
        on: { change: (event) => {
          row.hasDefault = event.target.value !== "";
          row.defaultText = event.target.value;
          if (onEdit) onEdit(row, "default");
          if (onCommit) onCommit(row, "default");
        } },
      }, options, row.defaultText);
    }
    if (row.type === "enum") {
      const parsed = parseChoicesText(row.choicesText);
      const choices = parsed.ok ? parsed.choices : [];
      const defLike = { choices };
      const view = enumDefaultOptions(defLike, row);
      return selectEl({
        ...common,
        on: { change: (event) => {
          const decoded = decodeEnumSelection(defLike, event.target.value);
          if (decoded.kind === "none") {
            row.hasDefault = false;
            row.defaultText = "";
          } else if (decoded.kind === "choice") {
            row.hasDefault = true;
            row.defaultText = decoded.value;
          } else {
            return;
          }
          if (onEdit) onEdit(row, "default");
          if (onCommit) onCommit(row, "default");
        } },
      }, view.options, view.selected);
    }
    if (row.type === "string") {
      return h("textarea", {
        ...common,
        class: "meta-input meta-default-input meta-default-textarea",
        rows: 2,
        spellcheck: false,
        value: row.defaultText,
        placeholder: row.hasDefault === true && row.defaultText === ""
          ? "（当前为默认空字符串）" : "无默认（必填）；可多行",
        on: {
          input: (event) => {
            row.hasDefault = event.target.value !== "";
            row.defaultText = event.target.value;
            if (onEdit) onEdit(row, "default");
          },
          change: () => { if (onCommit) onCommit(row, "default"); },
        },
      });
    }
    const defaultPlaceholder = row.type === "dims"
      ? "无默认（必填）；如 [B, H, -1]"
      : (row.type === "dim" ? "无默认（必填）；如 N 或 B*H" : "无默认（必填）");
    return h("input", {
      ...common,
      type: "text",
      autocomplete: "off",
      spellcheck: false,
      value: row.defaultText,
      placeholder: defaultPlaceholder,
      on: {
        input: (event) => {
          row.hasDefault = event.target.value !== "";
          row.defaultText = event.target.value;
          if (onEdit) onEdit(row, "default");
        },
        change: () => { if (onCommit) onCommit(row, "default"); },
      },
    });
  }

  function rowFromRow(row) {
    const tr = h("tr", { class: "meta-def-main", dataset: { defRow: String(row.id) } });
    const nameInput = h("input", {
      type: "text", class: "meta-input", value: row.name, placeholder: "参数名",
      autocomplete: "off", spellcheck: false, disabled: !editable,
      "data-def-field": "name", "aria-label": "参数名",
      on: {
        input: (event) => { row.name = event.target.value; if (onEdit) onEdit(row, "name"); },
        change: () => { if (onCommit) onCommit(row, "name"); },
      },
    });
    const typeSelect = selectEl({
      class: "meta-input meta-select", "aria-label": "参数类型",
      "data-def-field": "type", disabled: !editable,
      on: { change: (event) => {
        row.type = event.target.value;
        row.hasDefault = false;
        row.defaultText = "";
        if (onTypeChange) onTypeChange(row);
      } },
    }, typeSelectOptions(row.type), row.type);
    const tdName = h("td", { class: "meta-cell meta-cell-name", dataset: { label: "参数名" } }, nameInput);
    const tdType = h("td", { class: "meta-cell meta-cell-type", dataset: { label: "类型" } }, typeSelect);
    const tdDefault = h("td", { class: "meta-cell meta-cell-default", dataset: { label: "默认值" } }, defaultControl(row));
    const descInput = h("input", {
      type: "text", class: "meta-input", value: row.description, placeholder: "参数说明（可选）",
      autocomplete: "off", spellcheck: false, disabled: !editable,
      "data-def-field": "description", "aria-label": "参数说明",
      on: { input: (event) => { row.description = event.target.value; if (onEdit) onEdit(row, "description"); } },
    });
    const tdDesc = h("td", { class: "meta-cell meta-cell-desc", dataset: { label: "说明" } }, descInput);
    const removeBtn = h("button", {
      type: "button", class: "meta-icon-btn meta-def-remove",
      title: "删除这个参数定义", "aria-label": `删除参数 ${row.name || ""}`,
      text: "×", disabled: !editable,
      on: { click: () => { if (onRemove) onRemove(row); } },
    });
    const tdActions = h("td", { class: "meta-cell meta-cell-actions" }, removeBtn);
    tr.append(tdName, tdType, tdDefault, tdDesc, tdActions);

    let extraRow = null;
    const extraCells = [];
    if (row.type === "int" || row.type === "float") {
      const minInput = h("input", {
        type: "text", class: "meta-input meta-mini", value: row.minText,
        placeholder: row.type === "int" ? "最小值（整数）" : "最小值",
        autocomplete: "off", spellcheck: false, disabled: !editable,
        "data-def-field": "min", "aria-label": "最小值",
        on: { input: (event) => { row.minText = event.target.value; if (onEdit) onEdit(row, "min"); } },
      });
      const maxInput = h("input", {
        type: "text", class: "meta-input meta-mini", value: row.maxText,
        placeholder: row.type === "int" ? "最大值（整数）" : "最大值",
        autocomplete: "off", spellcheck: false, disabled: !editable,
        "data-def-field": "max", "aria-label": "最大值",
        on: { input: (event) => { row.maxText = event.target.value; if (onEdit) onEdit(row, "max"); } },
      });
      extraCells.push(h("label", { class: "meta-constraint" }, h("span", { class: "meta-sub-label", text: "最小值" }), minInput));
      extraCells.push(h("label", { class: "meta-constraint" }, h("span", { class: "meta-sub-label", text: "最大值" }), maxInput));
    } else if (row.type === "enum") {
      const choicesInput = h("input", {
        type: "text", class: "meta-input meta-choices-input", value: row.choicesText,
        placeholder: "JSON 字符串数组，如 [\"a\",\"b\"]（或逗号分隔）",
        autocomplete: "off", spellcheck: false, disabled: !editable,
        "data-def-field": "choices", "aria-label": "枚举选项",
        on: {
          input: (event) => { row.choicesText = event.target.value; if (onEdit) onEdit(row, "choices"); },
          change: () => {
            const nodes = rowNodes.get(row.id);
            if (nodes) {
              const fresh = defaultControl(row);
              nodes.tdDefault.replaceChildren(fresh);
            }
            if (onChoices) onChoices(row);
          },
        },
      });
      extraCells.push(h("label", { class: "meta-constraint meta-constraint-wide" }, h("span", { class: "meta-sub-label", text: "枚举选项（非空、不重复，最多 64 项）" }), choicesInput));
    }
    if (extraCells.length > 0) {
      extraRow = h("tr", { class: "meta-def-extra", dataset: { defExtra: String(row.id) } },
        h("td", { colspan: "5" }, h("div", { class: "meta-constraint-row" }, extraCells)));
    }
    const errorText = h("p", { class: "meta-row-error", role: "alert", hidden: true });
    const errorRow = h("tr", { class: "meta-def-error-row", "data-def-error-row": String(row.id), hidden: true },
      h("td", { colspan: "5" }, errorText));
    rowNodes.set(row.id, { main: tr, extra: extraRow, errorRow, errorText, tdDefault });
    return extraRow ? [tr, extraRow, errorRow] : [tr, errorRow];
  }

  for (const row of rows) {
    tbody.append(...rowFromRow(row));
  }
  if (rows.length === 0) {
    tbody.append(h("tr", { class: "meta-defs-empty-row" }, h("td", { colspan: "5" },
      h("p", { class: "meta-empty", text: editable ? "尚未声明参数；点击“添加参数”新增一项。" : "未声明参数。" }))));
  }
  table.updateErrors = (errorMap) => {
    for (const [rowId, nodes] of rowNodes) {
      const list = errorMap instanceof Map ? errorMap.get(rowId) : undefined;
      const text = Array.isArray(list) ? list.join("；") : (typeof list === "string" ? list : "");
      nodes.errorText.textContent = text;
      nodes.errorText.hidden = text === "";
      nodes.errorRow.hidden = text === "";
      nodes.main.classList.toggle("meta-row-invalid", text !== "");
    }
  };
  table.addButton = h("button", {
    type: "button", class: "meta-add-btn",
    title: "声明一个新的子图参数", text: "＋ 添加参数", hidden: !editable,
    on: { click: () => { if (onAdd) onAdd(); } },
  });
  return table;
}

// --- state helpers used by the DOM layer --------------------------------

function defsForState(state) {
  if (state.kind === "subgraph" && state.defsEditable) {
    return rowsToDefs(state.rows).defs;
  }
  if (state.kind === "subgraph" || state.kind === "module") {
    return validateDefs(state.rawDefs).defs;
  }
  return {};
}

function paramPlaceholder(def) {
  const required = own(def, "default") ? "" : "必填，";
  const type = def.type;
  if (type === "int") return `${required}整数，如 64`;
  if (type === "float") return `${required}数值，如 0.5`;
  if (type === "ints") return `${required}整数列表，如 1, 2, 3（最多 64 个）`;
  if (type === "dim") return `${required}正整数、符号或表达式，如 64、N 或 B*H`;
  if (type === "dims") return `${required}维度列表，如 [B, H, -1]、B,H,-1 或 ["B","H",-1]`;
  if (type === "string") return `${required}文本（最多 4096 字符）`;
  return required + typeLabel(type);
}

/**
 * Build the metadata editor controller.  `onApply(patch)` is awaited; a
 * thrown/rejected error (or `{error: string}` result) is shown in
 * `#meta-editor-error` and all draft inputs are kept.
 */
export function createMetaEditor({ onApply } = {}) {
  const onApplyFn = typeof onApply === "function" ? onApply : null;

  // --- inspector (selected variable / leaf module / subgraph) -----------
  let metaHost = null;
  let metaRoot = null;
  let currentMetaKey = "";
  let metaState = null;
  let metaCtx = null;
  let metaLastEval = null;
  let metaBusy = false;
  let metaServerError = "";
  let metaValidationNote = "";
  let metaActive = false;
  let metaVarInfoEl = null;
  let metaDescInput = null;
  let metaDescCounter = null;
  let metaDescErrorEl = null;
  let metaDefsHost = null;
  let metaDefsErrorEl = null;
  let metaDefsTable = null;
  let metaParamsHost = null;
  let metaAxisHost = null;
  let metaApplyBtn = null;
  let metaStatusEl = null;
  let metaErrorEl = null;
  const metaSectionOpen = {};

  function metaSection(id, key, title, body, aside) {
    const details = h("details", {
      class: "meta-section",
      id,
      dataset: { metaSection: key },
      open: metaSectionOpen[key] !== false,
    });
    details.addEventListener("toggle", () => {
      metaSectionOpen[key] = details.open;
    });
    details.append(
      h("summary", { class: "meta-section-summary" },
        h("span", { class: "meta-section-title", text: title }),
        aside || null),
      h("div", { class: "meta-section-body" }, body),
    );
    return details;
  }

  function buildMetaParamRow(state, controlId, name, def) {
    const control = state.controls.get(controlId) || { mode: "literal", text: "", ref: "" };
    const editable = !state.locked;
    const row = h("div", {
      class: "meta-param-row",
      dataset: { metaParamRow: String(controlId), paramName: name },
    });
    const head = h("div", { class: "meta-param-head" });
    head.append(
      h("span", { class: "meta-param-name", text: name }),
      h("span", { class: "meta-param-type", text: typeLabel(def.type) }),
    );
    const refsAllowed = state.refDefs !== null || control.mode === "ref";
    if (refsAllowed) {
      const modeSelect = selectEl({
        class: "meta-mode-select",
        "aria-label": `${name} 的取值方式`,
        disabled: !editable,
        on: { change: (event) => {
          const current = state.controls.get(controlId) || { mode: "literal", text: "", ref: "" };
          const mode = event.target.value === "ref" ? "ref" : "literal";
          let ref = current.ref || "";
          if (mode === "ref" && ref === "") {
            const candidates = state.refDefs ? Object.keys(state.refDefs) : [];
            ref = candidates.includes(name) ? name : (candidates[0] || "");
          }
          state.controls.set(controlId, { ...current, mode, ref });
          metaServerError = "";
          refreshMetaParamsSection(controlId);
        } },
      }, [
        { value: "literal", label: "字面值" },
        { value: "ref", label: "引用上级参数" },
      ], control.mode === "ref" ? "ref" : "literal");
      head.append(modeSelect);
    }
    row.append(head);
    const valueRow = h("div", { class: "meta-param-value-row" });
    function resetControl() {
      state.controls.set(controlId, { mode: "literal", text: "", ref: "" });
      metaServerError = "";
      refreshMetaParamsSection(controlId);
    }
    if (control.mode === "ref") {
      const refs = state.refDefs || {};
      const options = [{ value: "", label: "选择上级参数…" }];
      for (const refName of Object.keys(refs)) {
        const target = refs[refName];
        const tail = own(target, "default") ? `默认 ${formatValueText(target, target.default)}` : "必填";
        options.push({ value: refName, label: `${refName}（${typeLabel(target.type)} · ${tail}）` });
      }
      if (control.ref && !own(refs, control.ref)) {
        options.push({ value: control.ref, label: `${control.ref}（未声明）` });
      }
      valueRow.append(selectEl({
        class: "meta-param-input",
        "aria-label": `${name} 引用的上级参数`,
        disabled: !editable,
        on: { change: (event) => {
          const current = state.controls.get(controlId) || { mode: "ref", text: "", ref: "" };
          state.controls.set(controlId, { ...current, mode: "ref", ref: event.target.value });
          metaServerError = "";
          syncMetaValidation();
        } },
      }, options, control.ref));
      valueRow.append(h("button", {
        type: "button", class: "meta-reset", text: "重置", disabled: !editable,
        title: "清除引用，恢复为未设置（不写入默认值）",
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
          disabled: !editable,
          on: { change: (event) => {
            const current = state.controls.get(controlId) || { mode: "literal", text: "", ref: "" };
            state.controls.set(controlId, { ...current, mode: "literal", text: event.target.value, ref: "", explicitEmpty: false });
            metaServerError = "";
            syncMetaValidation();
          } },
        }, options, control.text));
      } else if (type === "enum") {
        const view = enumValueOptions(def, control);
        valueRow.append(selectEl({
          class: "meta-param-input",
          "aria-label": name,
          disabled: !editable,
          on: { change: (event) => {
            const current = state.controls.get(controlId) || { mode: "literal", text: "", ref: "" };
            const decoded = decodeEnumSelection(def, event.target.value);
            if (decoded.kind === "unset") {
              state.controls.set(controlId, { ...current, mode: "literal", text: "", ref: "", explicitEmpty: false });
            } else if (decoded.kind === "choice") {
              state.controls.set(controlId, {
                ...current, mode: "literal", text: decoded.value, ref: "", explicitEmpty: decoded.value === "",
              });
            } else {
              return;
            }
            metaServerError = "";
            syncMetaValidation();
          } },
        }, view.options, view.selected));
      } else if (type === "string") {
        const explicitEmpty = control.explicitEmpty === true && control.text === "";
        valueRow.append(h("textarea", {
          class: "meta-param-input meta-string-input",
          rows: 2,
          "aria-label": name,
          spellcheck: false,
          value: control.text,
          placeholder: explicitEmpty ? '显式空字符串：""' : paramPlaceholder(def),
          disabled: !editable || explicitEmpty,
          on: { input: (event) => {
            const current = state.controls.get(controlId) || { mode: "literal", text: "", ref: "" };
            const text = event.target.value;
            state.controls.set(controlId, {
              ...current, mode: "literal", text, ref: "",
              explicitEmpty: text === "" ? current.explicitEmpty === true : false,
            });
            metaServerError = "";
            syncMetaValidation();
          } },
        }));
        valueRow.append(h("label", {
          class: "meta-explicit-wrap",
          title: '勾选后显式写入空字符串 ""；取消勾选或点击“重置”才省略该值（使用默认或报必填）',
        },
        h("input", {
          type: "checkbox",
          class: "meta-explicit-empty",
          checked: explicitEmpty,
          disabled: !editable,
          "aria-label": `${name} 设为显式空字符串`,
          on: { change: (event) => {
            const current = state.controls.get(controlId) || { mode: "literal", text: "", ref: "" };
            state.controls.set(controlId, {
              mode: "literal", text: "", ref: "", explicitEmpty: event.target.checked === true,
            });
            metaServerError = "";
            refreshMetaParamsSection(controlId);
            const cb = metaParamsHost ? metaParamsHost.querySelector(`[data-meta-param-row="${controlId}"] .meta-explicit-empty`) : null;
            if (cb && typeof cb.focus === "function") cb.focus();
          } },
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
          placeholder: paramPlaceholder(def),
          disabled: !editable,
          on: { input: (event) => {
            const current = state.controls.get(controlId) || { mode: "literal", text: "", ref: "" };
            state.controls.set(controlId, { ...current, mode: "literal", text: event.target.value, ref: "", explicitEmpty: false });
            metaServerError = "";
            syncMetaValidation();
          } },
        };
        if (type === "int" || type === "ints") props.inputMode = "numeric";
        else if (type === "float") props.inputMode = "decimal";
        valueRow.append(h("input", props));
      }
      valueRow.append(h("button", {
        type: "button", class: "meta-reset", text: "重置", disabled: !editable,
        title: "清除显式值，恢复默认值（不写入默认值）",
        on: { click: resetControl },
      }));
    }
    row.append(valueRow);
    let hint = parameterHintText(def);
    if (control.mode === "ref") {
      const target = state.refDefs && own(state.refDefs, control.ref) ? state.refDefs[control.ref] : null;
      hint = target
        ? `引用上级参数 ${control.ref}（${constraintText(target)}）`
        : `引用上级参数 ${control.ref || "（未选择）"}（未在直接上级声明）`;
      if (typeof def.description === "string" && def.description.trim() !== "") {
        hint += ` · ${def.description.trim()}`;
      }
    }
    row.append(h("p", { class: "meta-param-hint", text: hint }));
    row.append(h("p", { class: "meta-field-error", "data-param-error": name, role: "alert", hidden: true }));
    return row;
  }

  function refreshMetaParamsSection(focusId) {
    if (!metaParamsHost || !metaState) return;
    const defs = defsForState(metaState);
    const controls = currentControls(metaState, defs);
    const nodes = [];
    for (const control of controls) {
      nodes.push(buildMetaParamRow(metaState, control.id, control.name, defs[control.name]));
    }
    if (nodes.length === 0) {
      nodes.push(h("p", { class: "meta-empty", text: metaState.kind === "subgraph" ? "尚未声明子图参数；实例参数无需填写。" : "该算子没有声明可配置参数。" }));
    }
    if (metaState.unknownParamNames.length > 0) {
      nodes.push(h("p", { class: "meta-field-error", text: `存在未声明的参数：${metaState.unknownParamNames.join("、")}（应用时会移除）` }));
    }
    metaParamsHost.replaceChildren(...nodes);
    syncMetaValidation();
    if (focusId !== undefined && focusId !== null) {
      const target = metaParamsHost.querySelector(`[data-meta-param-row="${focusId}"] .meta-param-input`);
      if (target && typeof target.focus === "function") target.focus();
    }
  }

  function refreshMetaDefsEditor() {
    if (!metaDefsHost || !metaState) return;
    const state = metaState;
    const table = buildDefsTable({
      rows: state.rows,
      editable: state.defsEditable,
      compact: true,
      onEdit: () => { metaServerError = ""; syncMetaValidation(); },
      onChoices: () => { refreshMetaParamsSection(); syncMetaValidation(); },
      onTypeChange: (row) => {
        state.controls.set(row.id, { mode: "literal", text: "", ref: "" });
        refreshMetaDefsEditor();
        refreshMetaParamsSection();
        const target = metaDefsHost ? metaDefsHost.querySelector(`[data-def-row="${row.id}"] [data-def-field="default"]`) : null;
        if (target && typeof target.focus === "function") target.focus();
      },
      onAdd: () => {
        const row = newDefRow(state.nextRowId);
        state.nextRowId += 1;
        state.rows.push(row);
        state.controls.set(row.id, { mode: "literal", text: "", ref: "" });
        metaServerError = "";
        refreshMetaDefsEditor();
        refreshMetaParamsSection();
        const target = metaDefsHost ? metaDefsHost.querySelector(`[data-def-row="${row.id}"] [data-def-field="name"]`) : null;
        if (target && typeof target.focus === "function") target.focus();
      },
      onRemove: (row) => {
        state.rows = state.rows.filter((item) => item.id !== row.id);
        state.controls.delete(row.id);
        metaServerError = "";
        refreshMetaDefsEditor();
        refreshMetaParamsSection();
      },
      onCommit: (row, field) => {
        if (field === "name" || field === "default") {
          refreshMetaParamsSection();
        }
        syncMetaValidation();
      },
    });
    metaDefsTable = table;
    const tools = h("div", { class: "meta-defs-tools" },
      h("span", { class: "meta-hint", text: state.defsEditable ? "逐项编辑；默认值留空表示必填（无默认）。dim 可写整数、符号或表达式；dims 可写 [B, H, -1] 或 B, H, -1。" : "参数定义在此视图中只读。" }),
      table.addButton);
    metaDefsHost.replaceChildren(tools, table);
    syncMetaValidation();
  }

  function refreshMetaAxis() {
    if (!metaAxisHost || !metaState) return;
    const state = metaState;
    const control = state.axis;
    const editable = !state.locked;
    const refsAllowed = state.refDefs !== null || control.mode === "ref";
    const nodes = [];
    if (refsAllowed) {
      const options = [
        { value: "literal", label: "字面量整数" },
        { value: "ref", label: "引用上级参数（int）" },
      ];
      if (state.refDefs === null && control.mode !== "ref") {
        options[1].disabled = true;
      }
      nodes.push(h("div", { class: "meta-axis-mode-row" },
        h("span", { class: "meta-sub-label", text: "取值方式" }),
        selectEl({
          class: "meta-input meta-select meta-axis-mode",
          "aria-label": "axis 取值方式", disabled: !editable,
          on: { change: (event) => {
            const mode = event.target.value === "ref" ? "ref" : "literal";
            if (mode === "ref") {
              const candidates = axisRefOptions(state.refDefs);
              const preferred = candidates.some((item) => item.name === "axisParam") ? "axisParam" : (candidates[0] ? candidates[0].name : "");
              state.axis = { mode: "ref", text: "", ref: control.ref || preferred };
            } else {
              state.axis = { mode: "literal", text: control.text || "", ref: "" };
            }
            metaServerError = "";
            refreshMetaAxis();
          } },
        }, options, control.mode === "ref" ? "ref" : "literal"),
      ));
    }
    if (control.mode === "ref") {
      const candidates = axisRefOptions(state.refDefs);
      const options = [{ value: "", label: "选择上级 int 参数…" }];
      for (const item of candidates) {
        const target = item.def;
        options.push({ value: item.name, label: `${item.name}（默认 ${own(target, "default") ? formatValueText(target, target.default) : "必填"}）` });
      }
      if (control.ref && !candidates.some((item) => item.name === control.ref)) {
        options.push({ value: control.ref, label: `${control.ref}（未声明或不是 int）` });
      }
      nodes.push(h("div", { class: "meta-axis-value-row" },
        selectEl({
          class: "meta-input meta-select meta-axis-input",
          "aria-label": "axis 引用的上级参数", disabled: !editable,
          on: { change: (event) => {
            state.axis = { mode: "ref", text: "", ref: event.target.value };
            metaServerError = "";
            refreshMetaAxis();
          } },
        }, options, control.ref),
        h("button", {
          type: "button", class: "meta-reset meta-axis-restore", text: "恢复字面量", disabled: !editable,
          title: "把引用恢复为可编辑的整数（取被引用参数的默认值，否则 0）",
          on: { click: () => {
            let literal = "0";
            const target = state.refDefs && own(state.refDefs, control.ref) ? state.refDefs[control.ref] : null;
            if (target && target.type === "int" && own(target, "default") && Number.isInteger(target.default)) {
              literal = String(target.default);
            }
            state.axis = { mode: "literal", text: literal, ref: "" };
            metaServerError = "";
            refreshMetaAxis();
            const targetEl = metaAxisHost ? metaAxisHost.querySelector(".meta-axis-input") : null;
            if (targetEl && typeof targetEl.focus === "function") targetEl.focus();
          } },
        }),
      ));
    } else {
      nodes.push(h("div", { class: "meta-axis-value-row" },
        h("input", {
          type: "text", class: "meta-input meta-axis-input", inputMode: "numeric",
          value: control.text, placeholder: state.hasAxis && !state.locked ? "整数，如 1；留空不设置 axis（使用算子默认）" : "整数，如 1",
          "aria-label": "axis 字面量整数", autocomplete: "off", spellcheck: false, disabled: !editable,
          on: { input: (event) => {
            state.axis = { mode: "literal", text: event.target.value, ref: "" };
            metaServerError = "";
            syncMetaValidation();
          } },
        }),
      ));
    }
    nodes.push(h("p", { class: "meta-param-hint", text: control.mode === "ref" ? "运行时取直接父作用域中该 int 参数的已解析值；不会写回字面量。" : "内置 concat / split 的 axis 仍是顶层整数字段；留空表示不设置（使用算子默认）。" }));
    nodes.push(h("p", { class: "meta-field-error", "data-axis-error": "axis", role: "alert", hidden: true }));
    metaAxisHost.replaceChildren(...nodes);
    syncMetaValidation();
  }

  function buildMetaRoot() {
    const state = metaState;
    const ctx = metaCtx || {};
    const kind = state.kind;
    const root = h("section", { class: "meta-editor", "aria-label": "属性与参数编辑" });
    metaVarInfoEl = null;
    const kicker = h("div", { class: "meta-context" });
    kicker.append(
      h("span", { class: "meta-kind-badge", text: KIND_LABELS[kind] || kind }),
      h("span", { class: "meta-context-name", text: typeof ctx.name === "string" && ctx.name !== "" ? ctx.name : "未命名" }),
    );
    if (state.locked) kicker.append(h("span", { class: "meta-badge meta-badge-lock", text: "只读" }));
    if (state.instanceOnly) kicker.append(h("span", { class: "meta-badge meta-badge-instance", text: "实例" }));
    root.append(kicker);
    if (kind === "module") {
      const opName = isPlainObject(state.node) && typeof state.node.op === "string" ? state.node.op : "";
      if (state.entry && typeof state.entry.description === "string" && state.entry.description.trim() !== "") {
        root.append(h("div", { class: "meta-op-desc" },
          h("span", { class: "meta-sub-label", text: "算子说明" }),
          h("p", { class: "meta-op-desc-text", text: state.entry.description }),
        ));
      } else if (!state.entry) {
        root.append(h("p", { class: "meta-hint", text: `未知算子 ${opName || "（空）"}：没有可读取的参数定义。` }));
      }
    } else if (kind === "variable") {
      metaVarInfoEl = h("p", { class: "meta-var-info", text: variableSummaryText(state.node) });
      root.append(metaVarInfoEl);
    } else if (kind === "subgraph") {
      root.append(h("p", { class: "meta-hint", text: state.instanceOnly ? "实例绑定：只能修改本次实例的说明与实例参数；内部定义只读。" : "修改说明、子图参数定义，以及父级传入的实例参数。参数引用只取直接父作用域，嵌套需逐层显式传递。" }));
    }
    // Description section (all three kinds).
    metaDescInput = h("textarea", {
      id: "meta-description-input",
      class: "meta-desc-input",
      rows: 5,
      placeholder: kind === "variable" ? "多行纯文本说明（最多 4096 个字符）；留空清除。" : "多行纯文本说明（最多 4096 个字符），不参与形状与布局；留空清除。",
      spellcheck: false,
      value: state.description,
      disabled: state.locked,
      "aria-label": "描述",
      on: { input: (event) => {
        state.description = event.target.value;
        metaServerError = "";
        syncMetaValidation();
      } },
    });
    metaDescCounter = h("span", { class: "meta-desc-count" });
    metaDescErrorEl = h("p", { class: "meta-field-error", role: "alert", hidden: true });
    root.append(metaSection("meta-section-description", "description", "描述", [
      metaDescInput,
      h("div", { class: "meta-desc-foot" }, metaDescCounter, h("span", { class: "meta-hint", text: "纯文本 · 支持多行 · 留空清除" })),
      metaDescErrorEl,
    ]));
    // Subgraph definition params (hidden for instanceOnly).
    if (kind === "subgraph" && !state.instanceOnly) {
      metaDefsHost = h("div", { class: "meta-defs-host" });
      metaDefsErrorEl = h("p", { class: "meta-field-error", role: "alert", hidden: true });
      root.append(metaSection("meta-paramdefs-section", "paramDefs", "子图参数定义", [
        metaDefsHost,
        metaDefsErrorEl,
      ], h("span", { class: "meta-section-note", text: "声明后可被子图内部模块引用" })));
    }
    // Parameters (leaf module params / subgraph instance params).
    if (kind === "module" || kind === "subgraph") {
      metaParamsHost = h("div", { class: "meta-params-host" });
      const sectionTitle = kind === "subgraph" ? "实例参数" : "参数";
      const sectionId = kind === "subgraph" ? "meta-instance-params-section" : "meta-params-section";
      const aside = kind === "subgraph"
        ? h("span", { class: "meta-section-note", text: "父级传入 · 可引用直接上级参数" })
        : null;
      root.append(metaSection(sectionId, "params", sectionTitle, [metaParamsHost], aside));
    }
    // Built-in concat/split axis (top-level integer field, ref allowed only in subgraphs).
    if (kind === "module" && state.hasAxis && !state.instanceOnly) {
      metaAxisHost = h("div", { class: "meta-axis-host" });
      root.append(metaSection("meta-axis-section", "axis", "axis", [metaAxisHost]));
    }
    // Footer: apply, validation summary, server/app error.
    const actions = h("div", { class: "meta-actions" });
    if (!state.locked) {
      metaApplyBtn = h("button", {
        type: "button", id: "meta-editor-apply", class: "meta-apply-btn", text: "应用更改",
        title: "应用修改（校验通过后提交，可撤销）",
        on: { click: () => { applyMeta(); } },
      });
      actions.append(metaApplyBtn);
    } else {
      metaApplyBtn = null;
      actions.append(h("p", { class: "meta-locked-hint", text: "锁定视图只读，不能修改。" }));
    }
    metaStatusEl = h("p", { class: "meta-status", id: "meta-editor-status", role: "status", hidden: true });
    metaErrorEl = h("p", { class: "meta-error", id: "meta-editor-error", role: "alert", hidden: true });
    root.append(h("div", { class: "meta-footer" }, actions, metaStatusEl, metaErrorEl));
    metaRoot = root;
    refreshMetaDefsEditor();
    if (metaParamsHost) refreshMetaParamsSection();
    if (metaAxisHost) refreshMetaAxis();
    syncMetaValidation();
    return root;
  }

  function syncMetaValidation() {
    if (!metaState || !metaRoot) return null;
    const state = metaState;
    const evalResult = evaluateMetaState(state);
    metaLastEval = evalResult;
    if (metaDescCounter) {
      metaDescCounter.textContent = `${countChars(state.description)} / ${DESCRIPTION_MAX}`;
      metaDescCounter.classList.toggle("meta-over", descriptionIssue(state.description) !== null);
    }
    const descErr = evalResult.errors.find((item) => item.scope === "description");
    if (metaDescErrorEl) {
      metaDescErrorEl.textContent = descErr ? descErr.message : "";
      metaDescErrorEl.hidden = !descErr;
    }
    if (metaDescInput) metaDescInput.classList.toggle("meta-invalid", Boolean(descErr));
    if (metaDefsTable && typeof metaDefsTable.updateErrors === "function") {
      const map = new Map();
      for (const item of evalResult.errors) {
        if (item.scope === "def" && item.rowId !== null && item.rowId !== undefined) {
          if (!map.has(item.rowId)) map.set(item.rowId, []);
          map.get(item.rowId).push(item.message);
        }
      }
      metaDefsTable.updateErrors(map);
    }
    if (metaDefsErrorEl) {
      const messages = evalResult.errors
        .filter((item) => item.scope === "def" && (item.rowId === null || item.rowId === undefined))
        .map((item) => item.message);
      metaDefsErrorEl.textContent = messages.join("；");
      metaDefsErrorEl.hidden = messages.length === 0;
    }
    for (const rowEl of metaRoot.querySelectorAll("[data-meta-param-row]")) {
      const name = rowEl.getAttribute("data-param-name") || "";
      const message = evalResult.paramsErrorsByName && own(evalResult.paramsErrorsByName, name)
        ? evalResult.paramsErrorsByName[name] : "";
      const el = rowEl.querySelector("[data-param-error]");
      if (el) {
        el.textContent = message;
        el.hidden = message === "";
      }
      rowEl.classList.toggle("meta-invalid", message !== "");
    }
    if (metaAxisHost) {
      const el = metaAxisHost.querySelector("[data-axis-error]");
      if (el) {
        el.textContent = evalResult.axisError || "";
        el.hidden = !evalResult.axisError;
      }
      metaAxisHost.classList.toggle("meta-invalid", Boolean(evalResult.axisError));
    }
    if (metaApplyBtn) {
      const disabled = !evalResult.ok || !evalResult.hasChanges || metaBusy || !onApplyFn || state.locked;
      metaApplyBtn.disabled = disabled;
      metaApplyBtn.textContent = metaBusy ? "应用中…" : "应用更改";
      metaApplyBtn.title = state.locked
        ? "锁定视图只读"
        : !evalResult.ok ? "请先修正面板中的错误"
          : !evalResult.hasChanges ? "没有需要应用的修改"
            : !onApplyFn ? "没有可用的应用回调"
              : "应用修改（可撤销）";
    }
    if (metaStatusEl) {
      let text = "";
      let tone = "";
      if (metaValidationNote) {
        text = metaValidationNote;
        tone = "ok";
        metaValidationNote = "";
      } else if (!evalResult.ok) {
        text = `还有 ${evalResult.errors.length} 项需要修正`;
        tone = "warn";
      }
      metaStatusEl.textContent = text;
      metaStatusEl.hidden = text === "";
      metaStatusEl.dataset.tone = tone;
      metaStatusEl.classList.toggle("meta-status-warn", tone === "warn");
      metaStatusEl.classList.toggle("meta-status-ok", tone === "ok");
    }
    if (metaErrorEl) {
      metaErrorEl.textContent = metaServerError;
      metaErrorEl.hidden = metaServerError === "";
    }
    return evalResult;
  }

  async function applyMeta() {
    if (!metaState || metaState.locked || metaBusy) return;
    const appliedState = metaState;
    const result = syncMetaValidation();
    if (!result || !result.ok) {
      metaValidationNote = "";
      syncMetaValidation();
      return;
    }
    if (!result.hasChanges) {
      metaValidationNote = "没有需要应用的修改";
      syncMetaValidation();
      return;
    }
    if (!onApplyFn) {
      metaServerError = "没有可用的应用回调，无法保存";
      syncMetaValidation();
      return;
    }
    metaBusy = true;
    metaServerError = "";
    metaValidationNote = "";
    syncMetaValidation();
    const patch = result.patch;
    try {
      const outcome = await onApplyFn(patch);
      if (outcome && typeof outcome === "object" && typeof outcome.error === "string" && outcome.error !== "") {
        throw new Error(outcome.error);
      }
      appliedState.base = {
        description: result.description,
        defs: cloneValue(result.defs || {}),
        params: cloneValue(result.params || {}),
        axis: result.axis,
      };
      if (own(patch, "params")) {
        appliedState.unknownParamNames = [];
      }
      if (metaState === appliedState) {
        metaServerError = "";
        metaValidationNote = "已应用更改";
      }
    } catch (error) {
      if (metaState === appliedState) {
        metaServerError = messageOf(error);
        metaValidationNote = "";
      }
    } finally {
      metaBusy = false;
      if (metaState === appliedState) {
        syncMetaValidation();
      } else if (metaState && metaRoot) {
        syncMetaValidation();
      }
    }
  }

  function metaKeyFor(ctx, kind, node, entry, scopeDefs) {
    try {
      return JSON.stringify([
        Array.isArray(ctx.path) ? ctx.path : [],
        kind,
        typeof ctx.name === "string" ? ctx.name : "",
        ctx.locked === true,
        ctx.instanceOnly === true,
        node ? (node.description === undefined ? null : node.description) : null,
        node ? (node.paramDefs === undefined ? null : node.paramDefs) : null,
        node ? (node.params === undefined ? null : node.params) : null,
        node ? (node.axis === undefined ? null : node.axis) : null,
        kind === "module" && node && typeof node.op === "string" ? node.op : "",
        entry ? [entry.description === undefined ? null : entry.description,
          entry.paramDefs === undefined ? null : entry.paramDefs,
          entry.fields === undefined ? null : entry.fields] : null,
        scopeDefs === undefined ? null : scopeDefs,
      ]);
    } catch {
      return `${kind}:${ctx.name || ""}:${Array.isArray(ctx.path) ? ctx.path.join(".") : ""}:${Boolean(ctx.locked)}:${Boolean(ctx.instanceOnly)}:${Date.now()}`;
    }
  }

  function render(context) {
    const ctx = context && typeof context === "object" ? context : {};
    const container = ctx.container;
    if (!container || typeof container.replaceChildren !== "function") return;
    const kind = META_KINDS.has(ctx.kind) ? ctx.kind : "none";
    if (kind === "none" || !isPlainObject(ctx.node)) {
      if (metaRoot && metaRoot.parentNode) metaRoot.remove();
      if (metaHost === container && typeof container.replaceChildren === "function") {
        try { container.replaceChildren(); } catch { /* ignore */ }
      }
      metaRoot = null;
      metaVarInfoEl = null;
      metaHost = metaHost === container ? null : metaHost;
      currentMetaKey = "none";
      metaState = null;
      metaCtx = null;
      metaLastEval = null;
      metaActive = false;
      return;
    }
    const path = Array.isArray(ctx.path) ? ctx.path.slice() : [];
    const node = ctx.node;
    const ops = Array.isArray(ctx.ops) ? ctx.ops : [];
    const entry = kind === "module"
      ? (ops.find((item) => item && (item.op === node.op || item.name === node.op)) || null)
      : null;
    let scopeDefs = null;
    if (path.length > 0 && ctx.doc) {
      try {
        const scope = getScope(ctx.doc, path);
        if (scope && isPlainObject(scope.paramDefs)) scopeDefs = scope.paramDefs;
      } catch {
        scopeDefs = null;
      }
    }
    const key = metaKeyFor({ ...ctx, path }, kind, node, entry, scopeDefs);
    if (metaHost === container && metaRoot && metaRoot.parentNode === container && currentMetaKey === key && metaState) {
      metaCtx = { ...ctx, path };
      metaActive = true;
      if (kind === "variable" && metaVarInfoEl) {
        metaVarInfoEl.textContent = variableSummaryText(node);
      }
      return metaRoot;
    }
    metaState = createMetaState({
      node,
      kind,
      entry,
      scopeDefs,
      pathLength: path.length,
      locked: ctx.locked === true,
      instanceOnly: ctx.instanceOnly === true,
    });
    metaCtx = { ...ctx, path };
    currentMetaKey = key;
    metaHost = container;
    metaBusy = false;
    metaServerError = "";
    metaValidationNote = "";
    metaLastEval = null;
    const root = buildMetaRoot();
    container.replaceChildren(root);
    metaActive = true;
    syncMetaValidation();
    return root;
  }

  // --- operator registration dialog: description + paramDefs + preview params
  let regHost = null;
  let regRoot = null;
  let regState = null;
  let regLastEval = null;
  let regDescInput = null;
  let regDescCounter = null;
  let regDescErrorEl = null;
  let regDefsHost = null;
  let regDefsErrorEl = null;
  let regDefsTable = null;
  let regDefsCountEl = null;
  let regPreviewHost = null;
  let regPreviewCountEl = null;
  let regErrorsEl = null;
  let regStatusEl = null;
  const regSectionOpen = {};

  function emptyRegState() {
    return { description: "", rows: [], nextRowId: 1, controls: new Map(), serverError: "" };
  }

  function regSection(id, key, title, body, aside) {
    const details = h("details", {
      class: "meta-section",
      id,
      dataset: { regSection: key },
      open: regSectionOpen[key] !== false,
    });
    details.addEventListener("toggle", () => { regSectionOpen[key] = details.open; });
    details.append(
      h("summary", { class: "meta-section-summary" },
        h("span", { class: "meta-section-title", text: title }),
        aside || null),
      h("div", { class: "meta-section-body" }, body),
    );
    return details;
  }

  function evaluateRegistration() {
    const rowResult = rowsToDefs(regState.rows);
    const defs = rowResult.defs;
    const errors = rowResult.errors.map((item) => ({ ...item }));
    const descIssue = descriptionIssue(regState.description);
    if (descIssue) errors.push({ scope: "description", message: descIssue });
    const controls = [];
    const seen = new Set();
    for (const row of regState.rows) {
      if (own(defs, row.name) && !seen.has(row.name)) {
        seen.add(row.name);
        controls.push({ ...(regState.controls.get(row.id) || { mode: "literal", text: "", ref: "" }), id: row.id, name: row.name });
      }
    }
    const paramResult = evaluateParamControls(defs, controls, { refDefs: null });
    for (const item of paramResult.errors) {
      errors.push({ scope: "param", name: item.name, message: item.message });
    }
    return {
      defs,
      params: paramResult.params,
      errors,
      errorsByName: paramResult.errorsByName,
      valid: errors.length === 0,
      description: regState.description,
    };
  }

  function buildRegParamRow(rowId, name, def) {
    const control = regState.controls.get(rowId) || { mode: "literal", text: "", ref: "" };
    const row = h("div", { class: "meta-param-row", dataset: { regParamRow: String(rowId), paramName: name } });
    row.append(h("div", { class: "meta-param-head" },
      h("span", { class: "meta-param-name", text: name }),
      h("span", { class: "meta-param-type", text: typeLabel(def.type) }),
    ));
    const valueRow = h("div", { class: "meta-param-value-row" });
    if (def.type === "bool") {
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
        "aria-label": `${name} 的预览值`,
        on: { change: (event) => {
          regState.controls.set(rowId, { mode: "literal", text: event.target.value, ref: "", explicitEmpty: false });
          syncRegValidation();
        } },
      }, options, control.text));
    } else if (def.type === "enum") {
      const view = enumValueOptions(def, control);
      valueRow.append(selectEl({
        class: "meta-param-input",
        "aria-label": `${name} 的预览值`,
        on: { change: (event) => {
          const decoded = decodeEnumSelection(def, event.target.value);
          if (decoded.kind === "unset") {
            regState.controls.set(rowId, { mode: "literal", text: "", ref: "", explicitEmpty: false });
          } else if (decoded.kind === "choice") {
            regState.controls.set(rowId, {
              mode: "literal", text: decoded.value, ref: "", explicitEmpty: decoded.value === "",
            });
          } else {
            return;
          }
          syncRegValidation();
        } },
      }, view.options, view.selected));
    } else if (def.type === "string") {
      const explicitEmpty = control.explicitEmpty === true && control.text === "";
      valueRow.append(h("textarea", {
        class: "meta-param-input meta-string-input",
        rows: 2,
        "aria-label": `${name} 的预览值`,
        spellcheck: false,
        value: control.text,
        placeholder: explicitEmpty ? '显式空字符串：""' : paramPlaceholder(def),
        disabled: explicitEmpty,
        on: { input: (event) => {
          const current = regState.controls.get(rowId) || { mode: "literal", text: "", ref: "" };
          const text = event.target.value;
          regState.controls.set(rowId, {
            ...current, mode: "literal", text, ref: "",
            explicitEmpty: text === "" ? current.explicitEmpty === true : false,
          });
          syncRegValidation();
        } },
      }));
      valueRow.append(h("label", {
        class: "meta-explicit-wrap",
        title: '勾选后显式写入空字符串 ""；取消勾选或点击“重置”才省略该值（使用默认或报必填）',
      },
      h("input", {
        type: "checkbox", class: "meta-explicit-empty", checked: explicitEmpty,
        "aria-label": `${name} 设为显式空字符串`,
        on: { change: (event) => {
          regState.controls.set(rowId, {
            mode: "literal", text: "", ref: "", explicitEmpty: event.target.checked === true,
          });
          refreshRegPreview();
          syncRegValidation();
          const cb = regPreviewHost ? regPreviewHost.querySelector(`[data-reg-param-row="${rowId}"] .meta-explicit-empty`) : null;
          if (cb && typeof cb.focus === "function") cb.focus();
        } },
      }),
      h("span", { text: "空字符串" })));
    } else {
      const props = {
        class: "meta-param-input",
        type: "text",
        "aria-label": `${name} 的预览值`,
        autocomplete: "off",
        spellcheck: false,
        value: control.text,
        placeholder: paramPlaceholder(def),
        on: { input: (event) => {
          regState.controls.set(rowId, { mode: "literal", text: event.target.value, ref: "", explicitEmpty: false });
          syncRegValidation();
        } },
      };
      if (def.type === "int" || def.type === "ints") props.inputMode = "numeric";
      else if (def.type === "float") props.inputMode = "decimal";
      valueRow.append(h("input", props));
    }
    valueRow.append(h("button", {
      type: "button", class: "meta-reset", text: "重置",
      title: "清除预览值，恢复默认值（不写入默认值）",
      on: { click: () => {
        regState.controls.set(rowId, { mode: "literal", text: "", ref: "" });
        refreshRegPreview();
        syncRegValidation();
      } },
    }));
    row.append(valueRow);
    row.append(h("p", { class: "meta-param-hint", text: parameterHintText(def) }));
    row.append(h("p", { class: "meta-field-error", "data-reg-param-error": name, role: "alert", hidden: true }));
    return row;
  }

  function refreshRegPreview() {
    if (!regPreviewHost || !regState) return;
    const defs = rowsToDefs(regState.rows).defs;
    const nodes = [];
    const seen = new Set();
    for (const row of regState.rows) {
      if (own(defs, row.name) && !seen.has(row.name)) {
        seen.add(row.name);
        nodes.push(buildRegParamRow(row.id, row.name, defs[row.name]));
      }
    }
    if (nodes.length === 0) {
      nodes.push(h("p", { class: "meta-empty", text: "暂无有效参数定义；声明参数后这里会列出预览实例值（留空使用默认，不写入默认值）。" }));
    }
    regPreviewHost.replaceChildren(...nodes);
  }

  function refreshRegDefsTable() {
    if (!regDefsHost || !regState) return;
    const table = buildDefsTable({
      rows: regState.rows,
      editable: true,
      compact: false,
      onEdit: () => { syncRegValidation(); },
      onChoices: () => { refreshRegPreview(); syncRegValidation(); },
      onTypeChange: (row) => {
        regState.controls.set(row.id, { mode: "literal", text: "", ref: "" });
        refreshRegDefsTable();
        refreshRegPreview();
        const target = regDefsHost ? regDefsHost.querySelector(`[data-def-row="${row.id}"] [data-def-field="default"]`) : null;
        if (target && typeof target.focus === "function") target.focus();
      },
      onAdd: () => {
        const row = newDefRow(regState.nextRowId);
        regState.nextRowId += 1;
        regState.rows.push(row);
        regState.controls.set(row.id, { mode: "literal", text: "", ref: "" });
        refreshRegDefsTable();
        refreshRegPreview();
        const target = regDefsHost ? regDefsHost.querySelector(`[data-def-row="${row.id}"] [data-def-field="name"]`) : null;
        if (target && typeof target.focus === "function") target.focus();
      },
      onRemove: (row) => {
        regState.rows = regState.rows.filter((item) => item.id !== row.id);
        regState.controls.delete(row.id);
        refreshRegDefsTable();
        refreshRegPreview();
      },
      onCommit: (row, field) => {
        if (field === "name" || field === "default") refreshRegPreview();
        syncRegValidation();
      },
    });
    regDefsTable = table;
    if (table.addButton) table.addButton.id = "op-registration-add-param";
    const tools = h("div", { class: "meta-defs-tools" },
      h("span", { class: "meta-hint", text: "逐项编辑；默认值留空表示必填（无默认）。枚举可填 JSON 字符串数组或逗号分隔；dim 可写整数、符号或表达式，dims 可写 [B, H, -1] 或 B, H, -1。" }),
      table.addButton);
    regDefsHost.replaceChildren(tools, table);
  }

  function syncRegValidation() {
    if (!regState) return null;
    const evalResult = evaluateRegistration();
    regLastEval = evalResult;
    if (regDescCounter) {
      regDescCounter.textContent = `${countChars(regState.description)} / ${DESCRIPTION_MAX}`;
      regDescCounter.classList.toggle("meta-over", descriptionIssue(regState.description) !== null);
    }
    const descErr = evalResult.errors.find((item) => item.scope === "description");
    if (regDescErrorEl) {
      regDescErrorEl.textContent = descErr ? descErr.message : "";
      regDescErrorEl.hidden = !descErr;
    }
    if (regDescInput) regDescInput.classList.toggle("meta-invalid", Boolean(descErr));
    if (regDefsTable && typeof regDefsTable.updateErrors === "function") {
      const map = new Map();
      for (const item of evalResult.errors) {
        if (item.scope === "def" && item.rowId !== null && item.rowId !== undefined) {
          if (!map.has(item.rowId)) map.set(item.rowId, []);
          map.get(item.rowId).push(item.message);
        }
      }
      regDefsTable.updateErrors(map);
    }
    if (regDefsErrorEl) {
      const messages = evalResult.errors
        .filter((item) => item.scope === "def" && (item.rowId === null || item.rowId === undefined))
        .map((item) => item.message);
      regDefsErrorEl.textContent = messages.join("；");
      regDefsErrorEl.hidden = messages.length === 0;
    }
    if (regRoot) {
      for (const rowEl of regRoot.querySelectorAll("[data-reg-param-row]")) {
        const name = rowEl.getAttribute("data-param-name") || "";
        const message = evalResult.errorsByName && own(evalResult.errorsByName, name)
          ? evalResult.errorsByName[name] : "";
        const el = rowEl.querySelector("[data-reg-param-error]");
        if (el) {
          el.textContent = message;
          el.hidden = message === "";
        }
        rowEl.classList.toggle("meta-invalid", message !== "");
      }
    }
    if (regDefsCountEl) regDefsCountEl.textContent = `${Object.keys(evalResult.defs).length} 项`;
    if (regPreviewCountEl) regPreviewCountEl.textContent = `${Object.keys(evalResult.params).length} 项显式值`;
    if (regStatusEl) {
      const text = evalResult.valid ? "" : `还有 ${evalResult.errors.length} 项需要修正`;
      regStatusEl.textContent = text;
      regStatusEl.hidden = text === "";
    }
    if (regErrorsEl) {
      const messages = evalResult.errors.map((item) => item.message);
      regErrorsEl.replaceChildren(...messages.map((message) => h("li", { class: "meta-form-error-item", text: message })));
      regErrorsEl.hidden = messages.length === 0;
    }
    return evalResult;
  }

  function buildRegistrationRoot() {
    regRoot = h("section", { class: "op-registration", "aria-label": "算子参数与说明" });
    regDescInput = h("textarea", {
      id: "op-registration-description",
      class: "meta-desc-input",
      rows: 3,
      placeholder: "说明这个形状算子的用途、输入输出与参数含义（多行纯文本，最多 4096 个字符）",
      spellcheck: false,
      value: regState.description,
      "aria-label": "算子说明",
      on: { input: (event) => {
        regState.description = event.target.value;
        syncRegValidation();
      } },
    });
    regDescCounter = h("span", { class: "meta-desc-count", id: "op-registration-description-count" });
    regDescErrorEl = h("p", { class: "meta-field-error", id: "op-registration-description-error", role: "alert", hidden: true });
    regRoot.append(regSection("op-registration-section-description", "description", "算子说明", [
      regDescInput,
      h("div", { class: "meta-desc-foot" }, regDescCounter, h("span", { class: "meta-hint", text: "纯文本 · 会显示在悬停提示与算子目录中" })),
      regDescErrorEl,
    ]));
    regDefsCountEl = h("span", { class: "meta-section-note", text: "0 项" });
    regDefsHost = h("div", { class: "meta-defs-host", id: "op-registration-paramdefs" });
    regDefsErrorEl = h("p", { class: "meta-field-error", id: "op-registration-paramdefs-error", role: "alert", hidden: true });
    regRoot.append(regSection("op-registration-section-defs", "defs", "参数定义", [
      regDefsHost,
      regDefsErrorEl,
    ], regDefsCountEl));
    regPreviewCountEl = h("span", { class: "meta-section-note", text: "0 项显式值" });
    regPreviewHost = h("div", { class: "meta-params-host", id: "op-registration-preview-params" });
    regRoot.append(regSection("op-registration-section-preview", "preview", "预览参数", [
      h("p", { class: "meta-hint", text: "预览时使用的实例值：按类型填写，留空使用默认值；必填且无默认的参数必须填写。" }),
      regPreviewHost,
    ], regPreviewCountEl));
    regStatusEl = h("p", { class: "meta-status", id: "op-registration-status", role: "status", hidden: true });
    regErrorsEl = h("ul", { class: "meta-error-list", id: "op-registration-errors", role: "alert", hidden: true });
    regRoot.append(regStatusEl, regErrorsEl);
    if (regHost) regHost.replaceChildren(regRoot);
    refreshRegDefsTable();
    refreshRegPreview();
    syncRegValidation();
    return regRoot;
  }

  function registration(container) {
    if (!container || typeof container.replaceChildren !== "function") return null;
    if (regHost === container && regRoot && regRoot.parentNode === container && regState) {
      return regRoot;
    }
    if (regRoot && regRoot.parentNode && regRoot.parentNode !== container) regRoot.remove();
    if (regState === null) regState = emptyRegState();
    regHost = container;
    regRoot = null;
    buildRegistrationRoot();
    return regRoot;
  }

  function readRegistration() {
    if (!regState) {
      return { paramDefs: {}, description: "", params: {}, valid: true, errors: [] };
    }
    const evalResult = regRoot ? syncRegValidation() : evaluateRegistration();
    const errors = evalResult.errors.map((item) => item.message);
    return {
      paramDefs: evalResult.defs,
      description: regState.description,
      params: evalResult.params,
      valid: evalResult.valid,
      errors,
    };
  }

  function resetRegistration() {
    regState = emptyRegState();
    regLastEval = null;
    for (const key of Object.keys(regSectionOpen)) delete regSectionOpen[key];
    regDefsTable = null;
    regDescInput = null;
    regDescCounter = null;
    regDescErrorEl = null;
    regDefsHost = null;
    regDefsErrorEl = null;
    regDefsCountEl = null;
    regPreviewHost = null;
    regPreviewCountEl = null;
    regErrorsEl = null;
    regStatusEl = null;
    if (regHost && regRoot && regRoot.parentNode === regHost) {
      buildRegistrationRoot();
    } else {
      if (regRoot && regRoot.parentNode) regRoot.remove();
      regRoot = null;
    }
  }

  function focus() {
    function visible(el) {
      if (!el || !el.isConnected) return false;
      try {
        if (typeof el.closest === "function" && el.closest("[hidden]")) return false;
        if (typeof el.getClientRects === "function" && el.getClientRects().length === 0) return false;
      } catch {
        return true;
      }
      return true;
    }
    const regDesc = regRoot ? regRoot.querySelector("#op-registration-description") : null;
    const metaDesc = metaRoot ? metaRoot.querySelector("#meta-description-input") : null;
    let regDialogOpen = false;
    if (regRoot && typeof regRoot.closest === "function") {
      const dialog = regRoot.closest("dialog");
      regDialogOpen = !dialog || dialog.open === true || !("open" in dialog);
    }
    let target = null;
    if (regDialogOpen && visible(regDesc)) target = regDesc;
    if (!target && visible(metaDesc)) target = metaDesc;
    if (!target && visible(regDesc)) target = regDesc;
    if (!target) target = metaDesc || regDesc;
    if (!target || typeof target.focus !== "function") return false;
    target.focus();
    return document.activeElement === target;
  }

  return { render, registration, readRegistration, resetRegistration, focus };
}
