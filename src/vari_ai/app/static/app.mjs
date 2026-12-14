/**
 * Browser shell for the VariAI model editor.
 *
 * The shell loads the model and the op catalog in parallel, lays the current
 * scope out with `layoutScope`, and repaints one SVG from scratch. Selecting
 * a variable opens the inspector, where its dtype and pinned shape can be
 * edited; selecting a module opens a parameter form generated from the op
 * catalog. Modules can be created from catalog defaults and deleted, and
 * every edit is validated by the server and redrawn from its reply. Saving
 * arrives in a later task.
 */

import {
  addModule,
  formatShape,
  getScope,
  isSubgraph,
  parseShapeInput,
  removeModule,
  scopeLabel,
  setModuleField,
  setVariable,
  visibleVariables,
} from "./doc.mjs";
import { layoutScope } from "./layout.mjs";

const SVG_NS = "http://www.w3.org/2000/svg";

// Field edits coalesce for this long before one whole-document PUT is sent.
const FIELD_DEBOUNCE_MS = 200;

// Layout draws every variable in a 24px square. The renderer centers a circle
// in that square and hangs the name and shape labels underneath, so a label
// never covers a neighbouring box.
const VARIABLE_RADIUS = 12;
const VARIABLE_NAME_OFFSET = 38;
const VARIABLE_SHAPE_OFFSET = 52;

// Extra canvas room past the layout bounds for labels under the rightmost
// and bottom variables.
const LABEL_PAD_RIGHT = 72;
const LABEL_PAD_BOTTOM = 32;

const state = {
  doc: null,
  shapes: {},
  ops: [],
  path: [],
  selected: null,
  pendingOp: "",
  docVersion: 0,
  fieldTimer: null,
  fieldPromise: null,
  fieldSaving: false,
  fieldQueued: false,
  editBase: null,
  putChain: Promise.resolve(),
};

const els = {
  canvas: document.getElementById("canvas"),
  errors: document.getElementById("errors"),
  breadcrumb: document.getElementById("breadcrumb"),
  opPicker: document.getElementById("op-picker"),
  addNode: document.getElementById("add-node"),
  removeNode: document.getElementById("remove-node"),
  variableForm: document.getElementById("variable-form"),
  varName: document.getElementById("var-name"),
  varDtype: document.getElementById("var-dtype"),
  varShape: document.getElementById("var-shape"),
  varApply: document.getElementById("var-apply"),
  moduleForm: document.getElementById("module-form"),
  nodeName: document.getElementById("node-name"),
  nodeOp: document.getElementById("node-op"),
  nodeCreate: document.getElementById("node-create"),
  nodeDelete: document.getElementById("node-delete"),
  fieldList: document.getElementById("field-list"),
};

const svg = document.createElementNS(SVG_NS, "svg");
svg.setAttribute("class", "graph");
svg.setAttribute("role", "presentation");
els.canvas.replaceChildren(svg);

// --- loading --------------------------------------------------------------

/**
 * Fetch the model and the op catalog together. The catalog is optional chrome:
 * its failure is reported but never stops the graph from rendering.
 */
async function load() {
  const [modelResult, opsResult] = await Promise.allSettled([
    fetchJson("/api/model"),
    fetchJson("/api/ops"),
  ]);
  const errors = [];

  if (modelResult.status === "fulfilled") {
    const payload = modelResult.value;
    errors.push(...payloadErrors(payload, "无法加载模型"));
    if (payload && payload.ok && payload.doc) {
      state.doc = payload.doc;
      state.shapes = shapeTable(payload.shapes);
    }
  } else {
    errors.push(issue("", `无法加载模型: ${messageOf(modelResult.reason)}`));
  }

  if (opsResult.status === "fulfilled") {
    const payload = opsResult.value;
    errors.push(...payloadErrors(payload, "无法加载算子目录"));
    if (payload && Array.isArray(payload.ops)) {
      state.ops = payload.ops.filter(
        (entry) => entry && typeof entry.op === "string",
      );
    }
  } else {
    errors.push(issue("", `无法加载算子目录: ${messageOf(opsResult.reason)}`));
  }

  if (!state.ops.some((entry) => entry.op === state.pendingOp)) {
    state.pendingOp = "";
  }
  renderOpPicker();
  render();
  renderErrors(errors);
}

/** One JSON request; a non-JSON body (or a bare non-JSON error) is a failure. */
async function fetchJson(url, options) {
  const response = await fetch(url, options);
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error(`HTTP ${response.status}`);
  }
  if (!response.ok && !(payload && Array.isArray(payload.errors))) {
    throw new Error(`HTTP ${response.status}`);
  }
  return payload;
}

/**
 * Collect located issues from a response envelope. A failed response without
 * an `errors` list still yields one readable error instead of silence.
 */
function payloadErrors(payload, fallback) {
  const raw = payload && Array.isArray(payload.errors) ? payload.errors : [];
  if (raw.length > 0) {
    return raw.map((error) => ({
      path: typeof error?.path === "string" ? error.path : "",
      message: typeof error?.message === "string" ? error.message : fallback,
    }));
  }
  if (payload && payload.ok === false) {
    return [issue("", fallback)];
  }
  return [];
}

function issue(path, message) {
  return { path, message };
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/** Fill both op selects with the catalog, placeholder first, and sync them. */
function renderOpPicker() {
  const placeholderText = state.ops.length === 0 ? "无可用算子" : "选择算子…";
  const options = state.ops.map((entry) => {
    const option = document.createElement("option");
    option.value = entry.op;
    option.textContent = entry.op;
    return option;
  });
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = placeholderText;
  els.opPicker.replaceChildren(placeholder, ...options);
  els.nodeOp.replaceChildren(
    placeholder.cloneNode(true),
    ...options.map((option) => option.cloneNode(true)),
  );
  els.opPicker.value = state.pendingOp;
  els.nodeOp.value = state.pendingOp;
  renderModuleControls();
}

/** Pick the op a new node will be created with; both selects stay in step. */
function setPendingOp(value) {
  const known = state.ops.some((entry) => entry.op === value);
  state.pendingOp = known ? value : "";
  els.opPicker.value = state.pendingOp;
  els.nodeOp.value = state.pendingOp;
}

/** The catalog entry for `op`, or null when the catalog does not know it. */
function catalogEntry(op) {
  return state.ops.find((entry) => entry.op === op) || null;
}

/** Editable field descriptors for `op`, in catalog order. */
function catalogFields(op) {
  const entry = catalogEntry(op);
  if (!entry || !Array.isArray(entry.fields)) {
    return [];
  }
  return entry.fields.filter(
    (field) => field && typeof field.name === "string",
  );
}

/** Default configuration for a new node: every catalog field at its default. */
function catalogDefaults(op) {
  const fields = {};
  for (const field of catalogFields(op)) {
    const value = Object.hasOwn(field, "default") && field.default !== undefined
      ? field.default
      : null;
    fields[field.name] = value === null ? null : JSON.parse(JSON.stringify(value));
  }
  return fields;
}

// --- errors ---------------------------------------------------------------

/** Replace the error list with the located issues from the last request. */
function renderErrors(errors) {
  const items = errors.map((error) => {
    const item = document.createElement("li");
    item.className = "error";
    if (error.path) {
      item.dataset.path = error.path;
      const location = document.createElement("span");
      location.className = "error-path";
      location.textContent = error.path;
      item.append(location);
    }
    const message = document.createElement("span");
    message.className = "error-message";
    message.textContent = error.message;
    item.append(message);
    return item;
  });
  els.errors.replaceChildren(...items);
}

// --- rendering ------------------------------------------------------------

/** Repaint the whole shell from the current document and scope path. */
function render() {
  renderBreadcrumb();
  renderInspector();
  redrawGraph();
}

/** Repaint only the graph; field edits and PUT replies use this on success. */
function redrawGraph() {
  drawGraph(state.doc ? layoutScope(state.doc, state.path) : null);
}

function renderBreadcrumb() {
  els.breadcrumb.textContent = state.doc
    ? scopeLabel(state.doc, state.path)
    : "top";
}

// --- selection and inspector ---------------------------------------------

function selectVariable(name) {
  if (!state.doc) {
    return;
  }
  if (!Object.hasOwn(visibleVariables(state.doc, state.path), name)) {
    return;
  }
  state.selected = { kind: "variable", path: [...state.path], name };
  render();
}

/** Click a module box: select it and show its catalog fields. */
function selectModule(name) {
  if (!state.doc) {
    return;
  }
  let scope;
  try {
    scope = getScope(state.doc, state.path);
  } catch {
    return;
  }
  const node = scope.modules[name];
  if (!node || isSubgraph(node)) {
    return;
  }
  state.selected = { kind: "module", path: [...state.path], name };
  setPendingOp(typeof node.op === "string" ? node.op : "");
  render();
}

function selectedVariable() {
  const selection = state.selected;
  if (!selection || selection.kind !== "variable" || !state.doc) {
    return null;
  }
  if (!samePath(selection.path, state.path)) {
    return null;
  }
  const body = visibleVariables(state.doc, state.path)[selection.name];
  return body === undefined ? null : { name: selection.name, body };
}

/** The selected leaf module in the current scope, or null. */
function selectedModule() {
  const selection = state.selected;
  if (!selection || selection.kind !== "module" || !state.doc) {
    return null;
  }
  if (!samePath(selection.path, state.path)) {
    return null;
  }
  let scope;
  try {
    scope = getScope(state.doc, state.path);
  } catch {
    return null;
  }
  if (!Object.hasOwn(scope.modules, selection.name)) {
    return null;
  }
  const node = scope.modules[selection.name];
  if (!node || isSubgraph(node)) {
    return null;
  }
  return { name: selection.name, node };
}

function samePath(left, right) {
  return Array.isArray(left) && Array.isArray(right)
    && left.length === right.length
    && left.every((segment, index) => segment === right[index]);
}

/** Show the selected variable and module forms; hide the variable form. */
function renderInspector() {
  const variable = selectedVariable();
  if (!variable) {
    els.variableForm.hidden = true;
  } else {
    els.varName.value = variable.name;
    els.varDtype.value = typeof variable.body.dtype === "string" ? variable.body.dtype : "";
    els.varShape.value = formatShape(variable.body.shape);
    els.variableForm.hidden = false;
  }
  renderModuleForm();
}

/** Rebuild the module panel: create controls, selected name, and fields. */
function renderModuleForm() {
  const selected = selectedModule();
  els.nodeName.value = selected ? selected.name : "";
  if (!selected) {
    els.fieldList.replaceChildren(fieldHint("点击模块框编辑参数"));
  } else {
    const fields = catalogFields(selected.node.op);
    if (fields.length === 0) {
      const known = catalogEntry(selected.node.op) !== null;
      els.fieldList.replaceChildren(
        fieldHint(known ? "该算子没有参数" : "未知算子，没有可编辑字段"),
      );
    } else {
      els.fieldList.replaceChildren(
        ...fields.map((field) => fieldRow(selected.node, field)),
      );
    }
  }
  renderModuleControls();
}

/** Enable create/delete controls from the current document and selection. */
function renderModuleControls() {
  const hasDoc = Boolean(state.doc);
  const selected = selectedModule();
  const noOps = state.ops.length === 0;
  els.opPicker.disabled = noOps;
  els.nodeOp.disabled = noOps;
  els.addNode.disabled = !hasDoc;
  els.nodeCreate.disabled = !hasDoc;
  els.removeNode.disabled = !selected;
  els.nodeDelete.disabled = !selected;
}

function fieldHint(text) {
  const hint = document.createElement("span");
  hint.className = "field-hint";
  hint.textContent = text;
  return hint;
}

/** One catalog field as a labelled input carrying `data-field`. */
function fieldRow(node, field) {
  const type = fieldType(field);
  const label = document.createElement("label");
  label.className = type === "bool" ? "field field-bool" : "field";
  const caption = document.createElement("span");
  caption.className = "field-label";
  caption.textContent = field.required ? `${field.name} *` : field.name;
  const input = document.createElement("input");
  input.dataset.field = field.name;
  input.dataset.type = type;
  input.autocomplete = "off";
  input.spellcheck = false;
  const value = currentFieldValue(node, field);
  if (type === "bool") {
    input.type = "checkbox";
    input.checked = Boolean(value);
    label.append(input, caption);
  } else {
    input.type = type === "int" || type === "float" ? "number" : "text";
    if (type === "int") {
      input.step = "1";
    } else if (type === "float") {
      input.step = "any";
    } else if (type === "json") {
      input.placeholder = "JSON";
    }
    input.value = formatFieldValue(value, type);
    label.append(caption, input);
  }
  return label;
}

function fieldType(field) {
  return ["int", "float", "bool", "str", "json"].includes(field.type)
    ? field.type
    : "json";
}

function currentFieldValue(node, field) {
  if (Object.hasOwn(node, field.name)) {
    return node[field.name];
  }
  return Object.hasOwn(field, "default") ? field.default : null;
}

function formatFieldValue(value, type) {
  if (value === null || value === undefined) {
    return "";
  }
  if (type === "json") {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function drawGraph(layout) {
  svg.replaceChildren();
  if (!layout) {
    svg.setAttribute("width", "0");
    svg.setAttribute("height", "0");
    return;
  }
  const width = layout.width + LABEL_PAD_RIGHT;
  const height = layout.height + LABEL_PAD_BOTTOM;
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(height));
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);

  // Edges go first so boxes and circles paint over their endpoints.
  for (const line of edgeLines(layout)) {
    svg.append(line);
  }
  for (const module of layout.modules) {
    svg.append(moduleNode(module));
  }
  const visible = state.doc ? visibleVariables(state.doc, state.path) : {};
  for (const variable of layout.variables) {
    svg.append(variableNode(variable, visible[variable.name]));
  }
}

/** Every drawable edge, anchored at module ports and trimmed to circles. */
function edgeLines(layout) {
  const modules = new Map(layout.modules.map((module) => [module.name, module]));
  const variables = new Map(layout.variables.map((variable) => [variable.name, variable]));
  const inputTotals = new Map();
  const outputTotals = new Map();
  for (const edge of layout.edges) {
    if (edge.to.kind === "module") {
      inputTotals.set(edge.to.name, (inputTotals.get(edge.to.name) ?? 0) + 1);
    }
    if (edge.from.kind === "module") {
      outputTotals.set(edge.from.name, (outputTotals.get(edge.from.name) ?? 0) + 1);
    }
  }

  const inputSeen = new Map();
  const outputSeen = new Map();
  const lines = [];
  for (const edge of layout.edges) {
    if (edge.from.kind === "variable" && edge.to.kind === "module") {
      const variable = variables.get(edge.from.name);
      const module = modules.get(edge.to.name);
      const index = takePort(inputSeen, edge.to.name);
      if (!variable || !module) {
        continue;
      }
      const center = variableCenter(variable);
      const end = {
        x: module.x,
        y: portY(module, index, inputTotals.get(module.name) ?? 0),
      };
      lines.push(edgeEl(pointOnCircle(center, end, VARIABLE_RADIUS), end));
    } else if (edge.from.kind === "module" && edge.to.kind === "variable") {
      const module = modules.get(edge.from.name);
      const variable = variables.get(edge.to.name);
      const index = takePort(outputSeen, edge.from.name);
      if (!module || !variable) {
        continue;
      }
      const center = variableCenter(variable);
      const start = {
        x: module.x + module.w,
        y: portY(module, index, outputTotals.get(module.name) ?? 0),
      };
      lines.push(edgeEl(start, pointOnCircle(center, start, VARIABLE_RADIUS)));
    }
  }
  return lines;
}

function moduleNode(module) {
  const isSubgraph = module.kind === "subgraph";
  const label = isSubgraph ? module.name : `${module.name} · ${module.op || "?"}`;
  const group = svgEl("g", {
    class: `node ${module.kind}${isSelected(module.kind, module.name) ? " selected" : ""}`,
    "data-kind": module.kind,
    "data-name": module.name,
  });
  const title = svgEl("title");
  title.textContent = isSubgraph ? `${module.name}（子图）` : label;
  if (!isSubgraph) {
    group.addEventListener("click", () => selectModule(module.name));
  }
  group.append(
    title,
    svgEl("rect", {
      x: module.x,
      y: module.y,
      width: module.w,
      height: module.h,
      rx: 8,
      ry: 8,
    }),
    svgText(label, {
      class: "node-label",
      x: round(module.x + module.w / 2),
      y: round(module.y + module.h / 2 + 4),
      "text-anchor": "middle",
    }),
  );
  return group;
}

function variableNode(variable, body) {
  const center = variableCenter(variable);
  const shape = displayedShape(variable, body);
  const pinned = isPinned(body);
  const classes = ["variable"];
  if (isSelected("variable", variable.name)) {
    classes.push("selected");
  }
  if (pinned) {
    classes.push("pinned");
  }
  const group = svgEl("g", {
    class: classes.join(" "),
    "data-kind": "variable",
    "data-name": variable.name,
    "data-pinned": pinned ? "true" : null,
  });
  group.addEventListener("click", () => selectVariable(variable.name));
  const title = svgEl("title");
  title.textContent = pinned
    ? `${variable.name} · ${shape}（固定）`
    : `${variable.name} · ${shape}`;
  group.append(
    title,
    svgEl("circle", { cx: round(center.x), cy: round(center.y), r: VARIABLE_RADIUS }),
    svgText(variable.name, {
      class: "variable-name",
      x: round(center.x),
      y: round(variable.y + VARIABLE_NAME_OFFSET),
      "text-anchor": "middle",
    }),
    svgText(shape, {
      class: "variable-shape",
      x: round(center.x),
      y: round(variable.y + VARIABLE_SHAPE_OFFSET),
      "text-anchor": "middle",
    }),
  );
  return group;
}

// --- editing --------------------------------------------------------------

/** Copy the document so a rejected edit never mutates the displayed state. */
function cloneDoc(doc) {
  return JSON.parse(JSON.stringify(doc));
}

/**
 * Send one whole-document PUT. Requests run one after another so two replies
 * can never cross, and each caller adopts its reply only when the document
 * version still matches the edit it sent.
 */
function putModel(draft) {
  const run = state.putChain.then(() => fetchJson("/api/model", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(draft),
  }));
  state.putChain = run.then(() => undefined, () => undefined);
  return run;
}

/** Read one generated field input as the value the document stores. */
function readFieldValue(input, type) {
  const field = input.dataset.field;
  if (type === "bool") {
    return Boolean(input.checked);
  }
  const text = input.value;
  if (type === "int" || type === "float") {
    const trimmed = text.trim();
    if (trimmed === "") {
      return null;
    }
    const number = Number(trimmed);
    if (!Number.isFinite(number)) {
      throw new Error(`字段 "${field}" 不是有效数字`);
    }
    if (type === "int" && !Number.isInteger(number)) {
      throw new Error(`字段 "${field}" 必须是整数`);
    }
    return number;
  }
  if (type === "json") {
    const trimmed = text.trim();
    if (trimmed === "") {
      return null;
    }
    try {
      return JSON.parse(trimmed);
    } catch {
      throw new Error(`字段 "${field}" 不是合法 JSON`);
    }
  }
  return text;
}

function cancelFieldTimer() {
  if (state.fieldTimer !== null) {
    clearTimeout(state.fieldTimer);
    state.fieldTimer = null;
  }
}

function scheduleFieldFlush() {
  cancelFieldTimer();
  state.fieldTimer = setTimeout(() => {
    state.fieldTimer = null;
    flushFieldEdits();
  }, FIELD_DEBOUNCE_MS);
}

/**
 * Push accumulated field edits: clone the local document, send it, and adopt
 * the server reply. A rejected edit restores the document from before the
 * edit burst, while the typed input stays put so it can be corrected.
 */
async function flushFieldEdits() {
  cancelFieldTimer();
  if (!state.doc || state.editBase === null) {
    return true;
  }
  if (state.fieldSaving) {
    state.fieldQueued = true;
    return state.fieldPromise;
  }
  state.fieldSaving = true;
  const task = (async () => {
    let ok = true;
    try {
      do {
        state.fieldQueued = false;
        ok = await pushFieldEdit();
      } while (ok && state.fieldQueued && state.editBase !== null);
    } finally {
      state.fieldSaving = false;
      state.fieldPromise = null;
    }
    return ok;
  })();
  state.fieldPromise = task;
  return task;
}

async function pushFieldEdit() {
  const version = state.docVersion;
  const base = cloneDoc(state.editBase);
  const draft = cloneDoc(state.doc);
  try {
    const payload = await putModel(draft);
    if (!payload || payload.ok !== true || !payload.doc) {
      if (state.docVersion === version) {
        state.doc = base;
        state.docVersion += 1;
        redrawGraph();
      }
      state.editBase = null;
      renderErrors(payloadErrors(payload, "无法更新模型"));
      return false;
    }
    state.shapes = shapeTable(payload.shapes);
    if (state.docVersion === version) {
      state.doc = payload.doc;
      state.docVersion += 1;
      state.editBase = null;
    }
    renderErrors([]);
    redrawGraph();
    return true;
  } catch (error) {
    if (state.docVersion === version) {
      state.doc = base;
      state.docVersion += 1;
      redrawGraph();
    }
    state.editBase = null;
    renderErrors([issue("", `无法更新模型: ${messageOf(error)}`)]);
    return false;
  }
}

/** One field input: apply it to the local document and debounce a PUT. */
function applyFieldInput(event) {
  const input = event.target;
  if (!(input instanceof HTMLElement) || !input.dataset || !input.dataset.field) {
    return;
  }
  const selected = selectedModule();
  if (!selected || !state.doc) {
    return;
  }
  const fieldName = input.dataset.field;
  const type = input.dataset.type || "text";
  let value;
  try {
    value = readFieldValue(input, type);
  } catch (error) {
    renderErrors([issue("", messageOf(error))]);
    return;
  }
  let draft;
  try {
    draft = cloneDoc(state.doc);
    setModuleField(draft, state.path, selected.name, fieldName, value);
  } catch (error) {
    renderErrors([issue("", messageOf(error))]);
    return;
  }
  if (state.editBase === null) {
    state.editBase = cloneDoc(state.doc);
  }
  state.doc = draft;
  state.docVersion += 1;
  renderErrors([]);
  scheduleFieldFlush();
}

/**
 * Add a node from catalog defaults. A fresh node has empty ports, which the
 * server's built-in arity checks reject until wiring exists, so the draft
 * stays local (R6) and the box appears immediately.
 */
async function createNode() {
  if (!state.doc) {
    return;
  }
  const flushed = await flushFieldEdits();
  if (!flushed || !state.doc) {
    return;
  }
  const name = els.nodeName.value.trim();
  const op = els.nodeOp.value || state.pendingOp;
  let draft;
  try {
    draft = cloneDoc(state.doc);
    addModule(draft, state.path, name, op, [], [], catalogDefaults(op));
  } catch (error) {
    renderErrors([issue("", messageOf(error))]);
    return;
  }
  state.editBase = null;
  state.doc = draft;
  state.docVersion += 1;
  state.selected = { kind: "module", path: [...state.path], name };
  setPendingOp(op);
  renderErrors([]);
  render();
}

/**
 * Delete the selected module. The local document is cloned first; a reference
 * guard fails without a request, and a rejected PUT restores the old document.
 */
async function deleteSelectedModule() {
  const selected = selectedModule();
  if (!selected || !state.doc) {
    return;
  }
  const flushed = await flushFieldEdits();
  if (!flushed || !state.doc) {
    return;
  }
  const still = selectedModule();
  if (!still || still.name !== selected.name) {
    return;
  }
  const previous = state.doc;
  const previousVersion = state.docVersion;
  let draft;
  try {
    draft = cloneDoc(previous);
    removeModule(draft, state.path, selected.name);
  } catch (error) {
    renderErrors([issue("", messageOf(error))]);
    return;
  }
  state.editBase = null;
  state.doc = draft;
  state.docVersion = previousVersion + 1;
  state.selected = null;
  renderErrors([]);
  render();
  try {
    const payload = await putModel(draft);
    if (!payload || payload.ok !== true || !payload.doc) {
      restoreAfterFailedDelete(previous, selected);
      renderErrors(payloadErrors(payload, "无法删除节点"));
      return;
    }
    state.shapes = shapeTable(payload.shapes);
    if (state.docVersion === previousVersion + 1) {
      state.doc = payload.doc;
      state.docVersion += 1;
    }
    render();
  } catch (error) {
    restoreAfterFailedDelete(previous, selected);
    renderErrors([issue("", `无法删除节点: ${messageOf(error)}`)]);
  }
}

function restoreAfterFailedDelete(previous, selected) {
  state.doc = previous;
  state.docVersion += 1;
  if (state.selected === null) {
    state.selected = { kind: "module", path: [...state.path], name: selected.name };
  }
  render();
}

/**
 * Apply the variable form: mutate a copy, send the whole document to the
 * server, and adopt its reply only when the server accepted the edit.
 */
async function applyVariableEdit(event) {
  event.preventDefault();
  const selected = selectedVariable();
  if (!selected || els.varApply.disabled) {
    return;
  }
  const patch = {
    dtype: els.varDtype.value.trim(),
    shape: parseShapeInput(els.varShape.value),
  };
  let draft;
  try {
    draft = cloneDoc(state.doc);
    setVariable(draft, state.path, selected.name, patch);
  } catch (error) {
    renderErrors([issue("", messageOf(error))]);
    return;
  }

  renderErrors([]);
  els.varApply.disabled = true;
  try {
    const payload = await putModel(draft);
    if (!payload || payload.ok !== true || !payload.doc) {
      renderErrors(payloadErrors(payload, "无法更新模型"));
      return;
    }
    state.doc = payload.doc;
    state.shapes = shapeTable(payload.shapes);
    render();
  } catch (error) {
    renderErrors([issue("", `无法更新模型: ${messageOf(error)}`)]);
  } finally {
    els.varApply.disabled = false;
  }
}

// --- helpers --------------------------------------------------------------

function isSelected(kind, name) {
  return state.selected !== null
    && state.selected.kind === kind
    && state.selected.name === name
    && samePath(state.selected.path, state.path);
}

function variableCenter(variable) {
  return { x: variable.x + VARIABLE_RADIUS, y: variable.y + VARIABLE_RADIUS };
}

/** Shape text for one variable: the server-derived shape first, then the pin. */
function displayedShape(variable, body) {
  const fromServer = state.shapes[variable.name];
  const shape = Array.isArray(fromServer)
    ? fromServer
    : (body && Array.isArray(body.shape) ? body.shape : variable.shape);
  return formatShape(shape) || "?";
}

/** A non-empty shape declaration is a pin; unpinned inputs keep an empty []. */
function isPinned(body) {
  return Boolean(body && Array.isArray(body.shape) && body.shape.length > 0);
}

/** Keep only a plain name -> shape table from an API reply. */
function shapeTable(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

/** Vertical center of port `index` out of `total` on a module edge. */
function portY(box, index, total) {
  if (total <= 0) {
    return box.y + box.h / 2;
  }
  return box.y + (box.h * (index + 1)) / (total + 1);
}

/** The point on the circle rim in the direction of `toward`. */
function pointOnCircle(center, toward, radius) {
  const dx = toward.x - center.x;
  const dy = toward.y - center.y;
  const length = Math.hypot(dx, dy);
  if (length === 0) {
    return { x: center.x, y: center.y };
  }
  return {
    x: center.x + (dx / length) * radius,
    y: center.y + (dy / length) * radius,
  };
}

function takePort(seen, name) {
  const index = seen.get(name) ?? 0;
  seen.set(name, index + 1);
  return index;
}

function edgeEl(start, end) {
  return svgEl("line", {
    class: "edge",
    x1: round(start.x),
    y1: round(start.y),
    x2: round(end.x),
    y2: round(end.y),
  });
}

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value !== null && value !== undefined) {
      node.setAttribute(name, String(value));
    }
  }
  return node;
}

function svgText(text, attrs) {
  const node = svgEl("text", attrs);
  node.textContent = text;
  return node;
}

function round(value) {
  return Math.round(value * 10) / 10;
}

// --- startup --------------------------------------------------------------

els.variableForm.addEventListener("submit", applyVariableEdit);
els.moduleForm.addEventListener("submit", (event) => event.preventDefault());
els.nodeCreate.addEventListener("click", createNode);
els.addNode.addEventListener("click", createNode);
els.nodeDelete.addEventListener("click", deleteSelectedModule);
els.removeNode.addEventListener("click", deleteSelectedModule);
els.opPicker.addEventListener("change", () => setPendingOp(els.opPicker.value));
els.nodeOp.addEventListener("change", () => setPendingOp(els.nodeOp.value));
els.fieldList.addEventListener("input", applyFieldInput);

renderOpPicker();

load().catch((error) => {
  renderErrors([issue("", `页面初始化失败: ${messageOf(error)}`)]);
});
