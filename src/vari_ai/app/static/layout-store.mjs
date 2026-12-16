/**
 * Independent sidecar layout store for the web editor.
 *
 * Manual positions and edge styles are page-only state, kept beside the model
 * in an optional layout sidecar through the separate /api/layout endpoint.
 * They never enter the v2 document, its history, signature, bindings, PUT or
 * model save.  Every API here is total for storage problems: warnings are
 * returned instead of throwing, and no unsupported endpoint is requested on an
 * old server that does not advertise X-VariAI-Layout: 1.
 */

import { pruneEdgeStyles } from "./edge-edit.mjs";

const LAYOUT_URL = "/api/layout";
const STYLE_MODES = new Set(["straight", "elbow", "curve"]);

let layoutSupported = false;

// Per-document load reliability.  Only canonical layout keys and booleans are
// tracked here; the model document and layout entries are never cached.
let loadUnreliable = false;
let loadBaselineKey = null;

function resetLoadState() {
  loadUnreliable = false;
  loadBaselineKey = null;
}

/** Enable layout requests only after GET /api/model advertised support. */
export function setLayoutSupport(enabled) {
  const next = enabled === true;
  if (!next || next !== layoutSupported) {
    resetLoadState();
  }
  layoutSupported = next;
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isScope(value) {
  return isPlainObject(value)
    && isPlainObject(value.variables)
    && isPlainObject(value.modules);
}

function isSubgraphNode(value) {
  return isScope(value) && !Object.hasOwn(value, "op");
}

function scopeChain(doc, path) {
  if (!isScope(doc) || !Array.isArray(path)) {
    return null;
  }
  const chain = [doc];
  let scope = doc;
  for (const segment of path) {
    if (typeof segment !== "string" || segment === "") {
      return null;
    }
    if (!Object.hasOwn(scope.modules, segment)) {
      return null;
    }
    const node = scope.modules[segment];
    if (!isSubgraphNode(node)) {
      return null;
    }
    chain.push(node);
    scope = node;
  }
  return chain;
}

/** Whether a JSON position key names an item visible in this scope layer. */
function positionKeyExists(doc, key) {
  if (typeof key !== "string") {
    return false;
  }
  let parsed;
  try {
    parsed = JSON.parse(key);
  } catch {
    return false;
  }
  if (!Array.isArray(parsed) || parsed.length < 2) {
    return false;
  }
  const kind = parsed[parsed.length - 2];
  const name = parsed[parsed.length - 1];
  if (kind !== "module" && kind !== "subgraph" && kind !== "variable") {
    return false;
  }
  if (typeof name !== "string" || name === "") {
    return false;
  }
  const path = parsed.slice(0, -2);
  if (!path.every((segment) => typeof segment === "string")) {
    return false;
  }
  const chain = scopeChain(doc, path);
  if (chain === null) {
    return false;
  }
  const scope = chain[chain.length - 1];
  if (kind === "variable") {
    return chain.some(
      (item) => isPlainObject(item.variables) && Object.hasOwn(item.variables, name),
    );
  }
  if (!Object.hasOwn(scope.modules, name)) {
    return false;
  }
  const node = scope.modules[name];
  if (kind === "subgraph") {
    return isSubgraphNode(node);
  }
  return isPlainObject(node) && !isSubgraphNode(node);
}

function entriesOf(value) {
  if (value instanceof Map) {
    return value.entries();
  }
  if (isPlainObject(value)) {
    return Object.entries(value);
  }
  return [];
}

function cleanPositions(doc, source) {
  const cleaned = new Map();
  for (const [key, value] of entriesOf(source)) {
    if (typeof key !== "string" || !positionKeyExists(doc, key)) {
      continue;
    }
    if (!isPlainObject(value)) {
      continue;
    }
    if (!Number.isFinite(value.x) || !Number.isFinite(value.y)) {
      continue;
    }
    cleaned.set(key, { x: value.x, y: value.y });
  }
  return cleaned;
}

function cleanStyle(value) {
  if (!isPlainObject(value)) {
    return null;
  }
  if (typeof value.mode !== "string" || !STYLE_MODES.has(value.mode)) {
    return null;
  }
  const cleaned = { mode: value.mode };
  if (Object.hasOwn(value, "points")) {
    if (!Array.isArray(value.points)) {
      return null;
    }
    const points = [];
    for (const point of value.points) {
      if (!isPlainObject(point)) {
        return null;
      }
      if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
        return null;
      }
      points.push({ x: point.x, y: point.y });
    }
    cleaned.points = points;
  }
  return cleaned;
}

function cleanStyles(doc, source) {
  const cleaned = new Map();
  const candidates = new Map();
  for (const [key, value] of entriesOf(source)) {
    if (typeof key === "string") {
      candidates.set(key, value);
    }
  }
  const valid = pruneEdgeStyles(candidates, doc);
  for (const [key, value] of valid) {
    const style = cleanStyle(value);
    if (style !== null) {
      cleaned.set(key, style);
    }
  }
  return cleaned;
}

function sortedEntries(map) {
  return [...map.entries()].sort((left, right) => (
    left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0
  ));
}

/**
 * Canonical layout string for dirty comparison: valid entries only, sorted by
 * key, with points normalized to coordinate pairs.  Invalid/stale entries are
 * excluded so their disappearance does not count as a layout change.
 */
export function layoutKey(doc, positions, edgeStyles) {
  const cleanPositionsMap = cleanPositions(doc, positions);
  const cleanStylesMap = cleanStyles(doc, edgeStyles);
  const positionEntries = sortedEntries(cleanPositionsMap).map(
    ([key, point]) => [key, point.x, point.y],
  );
  const styleEntries = sortedEntries(cleanStylesMap).map(([key, style]) => [
    key,
    style.mode,
    style.points === undefined
      ? []
      : style.points.map((point) => [point.x, point.y]),
  ]);
  return JSON.stringify({ positions: positionEntries, edgeStyles: styleEntries });
}

function emptyResult(warning = "") {
  return { positions: new Map(), edgeStyles: new Map(), warning };
}

function payloadWarning(data) {
  if (isPlainObject(data) && typeof data.warning === "string" && data.warning !== "") {
    return data.warning;
  }
  if (isPlainObject(data) && Array.isArray(data.errors)) {
    const messages = data.errors
      .map((entry) => (
        isPlainObject(entry) && typeof entry.message === "string" ? entry.message : ""
      ))
      .filter((message) => message.length > 0);
    if (messages.length > 0) {
      return messages.join("；");
    }
  }
  return "";
}

function statusDetail(response) {
  return response && Number.isFinite(response.status) ? `（HTTP ${response.status}）` : "";
}

function errorDetail(error) {
  return error && typeof error.message === "string" && error.message !== ""
    ? error.message
    : "未知错误";
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * Load and validate the saved layout for `doc`, pruning entries whose items or
 * ports no longer exist.  Against an old server (support not enabled) this
 * returns empty maps without issuing any fetch; storage failures become a
 * visible warning and never throw.
 */
export async function loadLayout(doc) {
  if (!layoutSupported) {
    return emptyResult("");
  }
  const failed = (warning) => {
    const result = emptyResult(warning);
    loadUnreliable = true;
    loadBaselineKey = layoutKey(doc, result.positions, result.edgeStyles);
    return result;
  };
  try {
    const response = await fetch(LAYOUT_URL, {
      method: "GET",
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    if (!response || response.ok === false) {
      const data = response ? await readJson(response) : null;
      const detail = payloadWarning(data);
      return failed(detail || `无法读取布局${statusDetail(response)}`);
    }
    const data = await readJson(response);
    if (!isPlainObject(data) || data.ok !== true) {
      return failed(payloadWarning(data) || "无法读取布局：服务响应格式不正确");
    }
    const parts = [];
    if (typeof data.warning === "string" && data.warning !== "") {
      parts.push(data.warning);
    }
    if (!isPlainObject(data.positions) || !isPlainObject(data.edgeStyles)) {
      parts.push("布局服务响应缺少 positions 或 edgeStyles 对象，已忽略无效部分");
    }
    const positions = cleanPositions(doc, isPlainObject(data.positions) ? data.positions : {});
    const edgeStyles = cleanStyles(doc, isPlainObject(data.edgeStyles) ? data.edgeStyles : {});
    const warning = parts.join("；");
    loadUnreliable = warning !== "";
    loadBaselineKey = layoutKey(doc, positions, edgeStyles);
    return { positions, edgeStyles, warning };
  } catch (error) {
    return failed("无法读取布局：" + errorDetail(error));
  }
}

/**
 * Save the cleaned layout for `doc`.  Only positions and edgeStyles are sent,
 * only after a model save succeeds (caller contract), and an unsupported old
 * server never receives a layout request: a real dirty layout instead yields
 * a restart hint that does not block model editing.
 */
export async function saveLayout(doc, positions, edgeStyles) {
  const cleanPositionsMap = cleanPositions(doc, positions);
  const cleanStylesMap = cleanStyles(doc, edgeStyles);
  if (!layoutSupported) {
    if (cleanPositionsMap.size === 0 && cleanStylesMap.size === 0) {
      return { warning: "" };
    }
    return { warning: "当前服务不支持独立布局保存；重启服务后即可保存位置与连线线型。" };
  }
  if (loadUnreliable) {
    const pendingKey = layoutKey(doc, cleanPositionsMap, cleanStylesMap);
    const isFallbackEmpty = cleanPositionsMap.size === 0 && cleanStylesMap.size === 0;
    const unchanged = loadBaselineKey !== null && pendingKey === loadBaselineKey;
    if (isFallbackEmpty || unchanged) {
      return { warning: "上次布局读取未成功，无法确认服务器上已有的布局；已保留已有布局并跳过本次保存。请恢复布局服务或刷新页面后重试。" };
    }
  }
  try {
    const body = JSON.stringify({
      positions: positionsToObject(cleanPositionsMap),
      edgeStyles: stylesToObject(cleanStylesMap),
    });
    const response = await fetch(LAYOUT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-VariAI-Request": "1" },
      body,
    });
    if (!response || response.ok === false) {
      const data = response ? await readJson(response) : null;
      const detail = payloadWarning(data);
      return { warning: detail || `无法保存布局${statusDetail(response)}` };
    }
    const data = await readJson(response);
    if (!isPlainObject(data) || data.ok !== true) {
      const detail = payloadWarning(data);
      return { warning: detail || "无法保存布局：服务响应格式不正确" };
    }
    const warning = typeof data.warning === "string" ? data.warning : "";
    if (warning === "") {
      loadUnreliable = false;
      loadBaselineKey = layoutKey(doc, cleanPositionsMap, cleanStylesMap);
    }
    return { warning };
  } catch (error) {
    return { warning: "无法保存布局：" + errorDetail(error) };
  }
}

function positionsToObject(map) {
  const entries = sortedEntries(map).map(([key, point]) => [key, { x: point.x, y: point.y }]);
  return Object.fromEntries(entries);
}

function stylesToObject(map) {
  const entries = sortedEntries(map).map(([key, style]) => [
    key,
    style.points === undefined
      ? { mode: style.mode }
      : { mode: style.mode, points: style.points.map((point) => ({ x: point.x, y: point.y })) },
  ]);
  return Object.fromEntries(entries);
}
