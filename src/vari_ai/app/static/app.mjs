/**
 * Browser shell for the VariAI model editor.
 *
 * The shell loads the model and the op catalog in parallel, lays the current
 * scope out with `layoutScope`, and repaints one SVG from scratch. This task
 * is read-only: editing controls render disabled in `index.html`, and the
 * inspector stays empty until a later task fills it from a selection.
 */

import { formatShape, scopeLabel } from "./doc.mjs";
import { layoutScope } from "./layout.mjs";

const SVG_NS = "http://www.w3.org/2000/svg";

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
  ops: [],
  path: [],
  selected: null,
};

const els = {
  canvas: document.getElementById("canvas"),
  errors: document.getElementById("errors"),
  breadcrumb: document.getElementById("breadcrumb"),
  opPicker: document.getElementById("op-picker"),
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
      renderOpPicker();
    }
  } else {
    errors.push(issue("", `无法加载算子目录: ${messageOf(opsResult.reason)}`));
  }

  render();
  renderErrors(errors);
}

/** One JSON request; a non-JSON body (or a bare non-JSON error) is a failure. */
async function fetchJson(url) {
  const response = await fetch(url);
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

/** Fill the (still disabled) op picker with the catalog, placeholder first. */
function renderOpPicker() {
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = state.ops.length === 0 ? "无可用算子" : "选择算子…";
  const options = state.ops.map((entry) => {
    const option = document.createElement("option");
    option.value = entry.op;
    option.textContent = entry.op;
    return option;
  });
  els.opPicker.replaceChildren(placeholder, ...options);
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
  drawGraph(state.doc ? layoutScope(state.doc, state.path) : null);
}

function renderBreadcrumb() {
  els.breadcrumb.textContent = state.doc
    ? scopeLabel(state.doc, state.path)
    : "top";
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
  for (const variable of layout.variables) {
    svg.append(variableNode(variable));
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

function variableNode(variable) {
  const center = variableCenter(variable);
  const shape = formatShape(variable.shape) || "?";
  const group = svgEl("g", {
    class: `variable${isSelected("variable", variable.name) ? " selected" : ""}`,
    "data-kind": "variable",
    "data-name": variable.name,
  });
  const title = svgEl("title");
  title.textContent = `${variable.name} · ${shape}`;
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

// --- helpers --------------------------------------------------------------

function isSelected(kind, name) {
  return state.selected !== null
    && state.selected.kind === kind
    && state.selected.name === name;
}

function variableCenter(variable) {
  return { x: variable.x + VARIABLE_RADIUS, y: variable.y + VARIABLE_RADIUS };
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

load().catch((error) => {
  renderErrors([issue("", `页面初始化失败: ${messageOf(error)}`)]);
});
