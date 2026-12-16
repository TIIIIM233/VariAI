// graph-nav.mjs — 全局快速定位、可收起小地图与分级缩放导航层。
//
// 独立交互层：不写业务、不发 PUT、不反向引用 app；定位/居中/提示全部通过注入的
// act/notify/context 完成，集成组负责 import、构造 api 并在 render/viewChanged/快捷键处调用。
// 纯算法（索引、排名、坐标换算、LOD、选择）具名导出，可直接 node --test；createGraphNav 是薄 DOM 工厂。

const SVG_NS = "http://www.w3.org/2000/svg";
const SEP = " › ";

export const LOD_FAR_BELOW = 0.75;
export const LOD_NEAR_ABOVE = 1.5;
export const MAP_DEFAULT_OPEN = false;
export const MAP_LOGICAL_W = 200;
export const MAP_LOGICAL_H = 150;
export const MAP_PADDING = 10;
export const SEARCH_LIMIT = 50;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

function compareText(left, right) {
  const a = typeof left === "string" ? left : "";
  const b = typeof right === "string" ? right : "";
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** 路径数组逐段相等；null/undefined 路径按根作用域处理。 */
export function samePath(left, right) {
  const a = Array.isArray(left) ? left : [];
  const b = Array.isArray(right) ? right : [];
  return a.length === b.length && a.every((segment, index) => segment === b[index]);
}

/** 与 positions.positionKey 同构的稳定键：[...path, kind, name] 的 JSON。 */
export function navItemKey(path, kind, name) {
  return JSON.stringify([...(Array.isArray(path) ? path : []), kind, name]);
}

/** v2 文档里无子图 op、同时带 variables/modules 的裸作用域对象。 */
export function isSubgraphNode(node) {
  return isPlainObject(node)
    && !Object.hasOwn(node, "op")
    && isPlainObject(node.variables)
    && isPlainObject(node.modules);
}

/** 作用域路径的跨层级面包屑；根作用域返回空串（界面显示“根作用域”）。 */
export function breadcrumbOf(path) {
  return Array.isArray(path) ? path.join(SEP) : "";
}

/**
 * 递归遍历整份 v2 文档，建立跨所有作用域的定位索引。
 * 每个声明只属于一个作用域，因此变量/模块/子图都恰好出现一次，path 是其声明所在作用域。
 * 返回 { item:{path,kind,name}, name, kind, op, path, breadcrumb }，不修改文档。
 */
export function buildSearchIndex(doc) {
  const entries = [];
  if (!isPlainObject(doc)) return entries;
  const rootVariables = isPlainObject(doc.variables) ? doc.variables : {};
  const rootModules = isPlainObject(doc.modules) ? doc.modules : {};

  function pushEntry(kind, name, op, path) {
    entries.push({
      item: { path: [...path], kind, name },
      name,
      kind,
      op,
      path: [...path],
      breadcrumb: breadcrumbOf(path),
    });
  }

  function walkScope(variables, modules, path) {
    for (const [name, node] of Object.entries(modules)) {
      if (isSubgraphNode(node)) {
        pushEntry("subgraph", name, null, path);
        const subVariables = isPlainObject(node.variables) ? node.variables : {};
        const subModules = isPlainObject(node.modules) ? node.modules : {};
        walkScope(subVariables, subModules, [...path, name]);
      } else {
        const op = isPlainObject(node) && typeof node.op === "string" ? node.op : "";
        pushEntry("module", name, op, path);
      }
    }
    for (const name of Object.keys(variables)) {
      pushEntry("variable", name, null, path);
    }
  }

  walkScope(rootVariables, rootModules, []);
  return entries;
}

/**
 * 全局快速定位的过滤与排名：纯子串匹配（不构造正则，中文与 . ( [ + 等特殊字符按字面处理）。
 * 排名：名称精确 > 名称前缀 > 名称包含 > 算子精确/前缀/包含 > 面包屑（父作用域）包含；
 * 同分优先当前作用域、再更浅层级、再面包屑/名称/类型，保证同名跨层结果稳定且可区分。
 * 不修改输入索引；空查询返回空数组。
 */
export function queryIndex(index, query, options) {
  const list = Array.isArray(index) ? index : [];
  const q = typeof query === "string" ? query.trim().toLowerCase() : "";
  if (q === "") return [];
  const opts = isPlainObject(options) ? options : {};
  const currentPath = Array.isArray(opts.currentPath) ? opts.currentPath : [];
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : SEARCH_LIMIT;
  const scored = [];

  for (const entry of list) {
    if (!isPlainObject(entry) || typeof entry.name !== "string") continue;
    const name = entry.name.toLowerCase();
    const op = typeof entry.op === "string" ? entry.op.toLowerCase() : "";
    const crumb = typeof entry.breadcrumb === "string" ? entry.breadcrumb.toLowerCase() : "";
    let score = Infinity;
    if (name === q) score = 0;
    else if (name.startsWith(q)) score = 1;
    else if (name.includes(q)) score = 2;
    if (op) {
      if (op === q) score = Math.min(score, 3);
      else if (op.startsWith(q)) score = Math.min(score, 4);
      else if (op.includes(q)) score = Math.min(score, 5);
    }
    if (crumb && crumb.includes(q)) score = Math.min(score, 6);
    if (Number.isFinite(score)) scored.push({ entry, score });
  }

  scored.sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score;
    const aCurrent = samePath(a.entry.path, currentPath) ? 0 : 1;
    const bCurrent = samePath(b.entry.path, currentPath) ? 0 : 1;
    if (aCurrent !== bCurrent) return aCurrent - bCurrent;
    const aDepth = Array.isArray(a.entry.path) ? a.entry.path.length : 0;
    const bDepth = Array.isArray(b.entry.path) ? b.entry.path.length : 0;
    if (aDepth !== bDepth) return aDepth - bDepth;
    const crumbCompare = compareText(a.entry.breadcrumb, b.entry.breadcrumb);
    if (crumbCompare !== 0) return crumbCompare;
    const nameCompare = compareText(a.entry.name, b.entry.name);
    if (nameCompare !== 0) return nameCompare;
    return compareText(a.entry.kind, b.entry.kind);
  });

  return scored.slice(0, limit).map((item) => item.entry);
}

/** 上下方向键的活动下标：无选中时向下到首项、向上到末项；边界夹取不循环。 */
export function moveActive(current, direction, count) {
  const length = Number.isInteger(count) ? count : 0;
  if (length <= 0) return -1;
  const dir = direction < 0 ? -1 : 1;
  let index = Number.isInteger(current) ? current : -1;
  if (index < 0) return dir > 0 ? 0 : length - 1;
  if (index >= length) index = length - 1;
  const next = index + dir;
  if (next < 0) return 0;
  if (next > length - 1) return length - 1;
  return next;
}

/** 分级缩放档位：低倍率 far 隐藏次要文字；normal 保持原样；near 恢复并展示全部细节。 */
export function lodLevel(zoom) {
  const z = typeof zoom === "number" && Number.isFinite(zoom) ? zoom : NaN;
  if (!Number.isFinite(z) || z <= 0) return "normal";
  if (z < LOD_FAR_BELOW) return "far";
  if (z >= LOD_NEAR_ABOVE) return "near";
  return "normal";
}

const NEAR_PORT_FONT = 7.6;
const NEAR_META_FONT = 7;
const NEAR_VARIABLE_FONT = 7.2;
const NEAR_INSET = 16;
const NEAR_TEXT_MAX = 180;

/** 估算小字标注宽度：CJK/全角按 1em，其余按 0.56em。只用于适配节点空隙。 */
export function estimateTextWidth(text, fontSize = 10) {
  const value = typeof text === "string" ? text : "";
  const size = Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 10;
  let width = 0;
  for (const char of value) {
    const code = char.codePointAt(0) || 0;
    width += code >= 0x2e80 ? size : size * 0.56;
  }
  return width;
}

/** 按可用宽度截断并加省略号；空串与极小预算返回空串，从不抛错或改动原文。 */
export function fitNearText(text, maxWidth, fontSize = 10) {
  const value = typeof text === "string" ? text : "";
  if (value === "") return "";
  const limit = Number.isFinite(maxWidth) && maxWidth > 0 ? maxWidth : 0;
  const size = Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 10;
  if (limit <= 0) return "";
  if (estimateTextWidth(value, size) <= limit) return value;
  const ellipsis = "…";
  const ellipsisWidth = size * 0.56;
  if (limit < ellipsisWidth) return "";
  let width = 0;
  let out = "";
  for (const char of value) {
    const charWidth = estimateTextWidth(char, size);
    if (width + charWidth + ellipsisWidth > limit + 1e-9) break;
    out += char;
    width += charWidth;
  }
  return out + ellipsis;
}

function fitPortsText(inputs, outputs, maxWidth, fontSize) {
  const inList = Array.isArray(inputs) ? inputs.map((value) => String(value)) : [];
  const outList = Array.isArray(outputs) ? outputs.map((value) => String(value)) : [];
  if (inList.length === 0 && outList.length === 0) return "";
  const left = "入 " + (inList.length ? inList.join(", ") : "—");
  const right = "出 " + (outList.length ? outList.join(", ") : "—");
  const separator = " · ";
  if (inList.length === 0) return fitNearText(right, maxWidth, fontSize);
  if (outList.length === 0) return fitNearText(left, maxWidth, fontSize);
  const full = left + separator + right;
  if (estimateTextWidth(full, fontSize) <= maxWidth) return full;
  const separatorWidth = estimateTextWidth(separator, fontSize);
  const budget = Math.max(0, maxWidth - separatorWidth);
  const leftWidth = estimateTextWidth(left, fontSize) || 1;
  const rightWidth = estimateTextWidth(right, fontSize) || 1;
  const leftBudget = budget * leftWidth / (leftWidth + rightWidth);
  const rightBudget = budget - leftBudget;
  return fitNearText(left, leftBudget, fontSize) + separator + fitNearText(right, rightBudget, fontSize);
}

function scopeChainOf(doc, path) {
  const chain = [];
  let scope = isPlainObject(doc) ? doc : null;
  if (!scope) return chain;
  chain.push(scope);
  for (const segment of Array.isArray(path) ? path : []) {
    if (!isPlainObject(scope.modules) || !Object.hasOwn(scope.modules, segment)) break;
    const next = scope.modules[segment];
    if (!isPlainObject(next)) break;
    scope = next;
    chain.push(scope);
  }
  return chain;
}

function visibleVariableBody(chain, name) {
  let body = null;
  for (const scope of chain) {
    if (isPlainObject(scope.variables) && Object.hasOwn(scope.variables, name)) {
      const candidate = scope.variables[name];
      body = isPlainObject(candidate) ? candidate : null;
    }
  }
  return body;
}

function bindingFor(bindings, path, name) {
  for (const binding of Array.isArray(bindings) ? bindings : []) {
    if (isPlainObject(binding) && binding.name === name && samePath(binding.path, path)) return binding;
  }
  return null;
}

function nearFieldValue(value) {
  if (typeof value === "string") return value.length > 24 ? value.slice(0, 23) + "…" : value;
  if (typeof value === "number" || typeof value === "boolean" || value === null) return String(value);
  if (typeof value === "undefined" || typeof value === "function" || typeof value === "symbol") return "";
  try {
    const json = JSON.stringify(value);
    if (typeof json !== "string") return "";
    return json.length > 24 ? json.slice(0, 23) + "…" : json;
  } catch {
    return "";
  }
}

function moduleMetaText(node) {
  if (!isPlainObject(node)) return "";
  const parts = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === "op" || key === "inputs" || key === "outputs" || key === "variables" || key === "modules") continue;
    const text = nearFieldValue(value);
    if (text !== "") parts.push(key + "=" + text);
  }
  return parts.join(" · ");
}

function nearShapeText(shape) {
  return Array.isArray(shape) ? shape.map((dim) => String(dim)).join("×") : "";
}

/**
 * 高倍率（near）档的只读属性标注：端口名放在节点框内顶部空隙，字段/绑定摘要放在
 * 底部空隙，变量 dtype 与固定/推导形状放在 chip 下方；不覆盖名称、算子或端口圆形。
 * 返回的 x/y 为世界坐标，text 已按各自 maxWidth 适配；只读输入，不改文档或布局。
 */
export function buildNearDetails(input) {
  const source = isPlainObject(input) ? input : {};
  const layout = isPlainObject(source.layout) ? source.layout : null;
  if (!layout) return [];
  const doc = isPlainObject(source.doc) ? source.doc : null;
  const path = Array.isArray(source.path) ? source.path : [];
  const shapeTable = isPlainObject(source.shapes) ? source.shapes : {};
  const bindings = Array.isArray(source.bindings) ? source.bindings : [];
  const chain = scopeChainOf(doc, path);
  const scope = chain.length ? chain[chain.length - 1] : null;
  const scopeModules = scope && isPlainObject(scope.modules) ? scope.modules : {};
  const details = [];
  for (const entry of Array.isArray(layout.modules) ? layout.modules : []) {
    if (!finiteBox(entry) || typeof entry.name !== "string") continue;
    const kind = entry.kind === "subgraph" ? "subgraph" : "module";
    const node = Object.hasOwn(scopeModules, entry.name) ? scopeModules[entry.name] : null;
    let inputs = [];
    let outputs = [];
    if (kind === "subgraph") {
      inputs = Array.isArray(entry.inputs) ? [...entry.inputs] : [];
      outputs = Array.isArray(entry.outputs) ? [...entry.outputs] : [];
      if (Array.isArray(entry.inputLabels) && entry.inputLabels.length) {
        inputs = inputs.map((value, index) => entry.inputLabels[index] || value);
      }
      if (Array.isArray(entry.outputLabels) && entry.outputLabels.length) {
        outputs = outputs.map((value, index) => entry.outputLabels[index] || value);
      }
    } else if (isPlainObject(node)) {
      inputs = Array.isArray(node.inputs) ? node.inputs : [];
      outputs = Array.isArray(node.outputs) ? node.outputs : [];
    }
    const maxWidth = Math.max(0, entry.w - NEAR_INSET * 2);
    const portText = fitPortsText(inputs, outputs, maxWidth, NEAR_PORT_FONT);
    if (portText !== "") {
      details.push({
        key: navItemKey(path, kind, entry.name) + ":ports",
        kind, name: entry.name, slot: "top",
        x: entry.x + entry.w / 2, y: entry.y + 10.5, maxWidth, text: portText,
      });
    }
    let meta = "";
    if (kind === "subgraph") {
      const binding = bindingFor(bindings, path, entry.name);
      if (binding) {
        const moduleName = typeof binding.moduleName === "string" && binding.moduleName ? binding.moduleName : "组合模块";
        meta = "绑定 " + moduleName + (Number.isInteger(binding.version) ? " · v" + binding.version : "");
      }
    } else {
      meta = moduleMetaText(node);
    }
    meta = fitNearText(meta, maxWidth, NEAR_META_FONT);
    if (meta !== "") {
      details.push({
        key: navItemKey(path, kind, entry.name) + ":meta",
        kind, name: entry.name, slot: "bottom",
        x: entry.x + entry.w / 2, y: entry.y + entry.h - 4.4, maxWidth, text: meta,
      });
    }
  }
  for (const entry of Array.isArray(layout.variables) ? layout.variables : []) {
    if (!finiteBox(entry) || typeof entry.name !== "string") continue;
    const body = visibleVariableBody(chain, entry.name);
    const dtype = body && typeof body.dtype === "string" ? body.dtype : "";
    const serverShape = Array.isArray(shapeTable[entry.name]) && shapeTable[entry.name].length ? shapeTable[entry.name] : null;
    const pinnedShape = body && Array.isArray(body.shape) && body.shape.length ? body.shape : null;
    const layoutShape = Array.isArray(entry.shape) && entry.shape.length ? entry.shape : null;
    let shapeText = "形状未定";
    if (serverShape) shapeText = "推导 " + nearShapeText(serverShape);
    else if (pinnedShape) shapeText = "固定 " + nearShapeText(pinnedShape);
    else if (layoutShape) shapeText = "形状 " + nearShapeText(layoutShape);
    const raw = dtype ? dtype + " · " + shapeText : shapeText;
    const maxWidth = Math.min(NEAR_TEXT_MAX, Math.max(104, entry.w + 20));
    const text = fitNearText(raw, maxWidth, NEAR_VARIABLE_FONT);
    if (text !== "") {
      details.push({
        key: navItemKey(path, "variable", entry.name) + ":shape",
        kind: "variable", name: entry.name, slot: "variable",
        x: entry.x + entry.w / 2, y: entry.y + entry.h + 11.5, maxWidth, text,
      });
    }
  }
  return details;
}

function finiteBox(box) {
  return isPlainObject(box) && [box.x, box.y, box.w, box.h].every(Number.isFinite);
}

/** 当前作用域布局里模块与变量盒的世界并集，支持负坐标；无有效盒时返回 null。 */
export function contentBounds(layout) {
  if (!isPlainObject(layout)) return null;
  const modules = Array.isArray(layout.modules) ? layout.modules : [];
  const variables = Array.isArray(layout.variables) ? layout.variables : [];
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  let found = false;
  for (const box of [...modules, ...variables]) {
    if (!finiteBox(box)) continue;
    found = true;
    left = Math.min(left, box.x);
    top = Math.min(top, box.y);
    right = Math.max(right, box.x + box.w);
    bottom = Math.max(bottom, box.y + box.h);
  }
  if (!found) return null;
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}

/**
 * 把世界内容盒等比放进固定逻辑尺寸的小地图，居中并留 padding。
 * 返回 scale/原点与世界边界，供 worldToMap/mapToWorld 与可视区矩形共用；负坐标自然成立。
 */
export function makeMapView(bounds, mapWidth, mapHeight, padding) {
  if (!isPlainObject(bounds)) return null;
  const mw = Number.isFinite(mapWidth) && mapWidth > 0 ? mapWidth : MAP_LOGICAL_W;
  const mh = Number.isFinite(mapHeight) && mapHeight > 0 ? mapHeight : MAP_LOGICAL_H;
  const pad = Number.isFinite(padding) && padding >= 0 ? padding : MAP_PADDING;
  const bl = bounds.left;
  const bt = bounds.top;
  const bw = Number.isFinite(bounds.width) ? bounds.width : bounds.right - bounds.left;
  const bh = Number.isFinite(bounds.height) ? bounds.height : bounds.bottom - bounds.top;
  if (![bl, bt, bw, bh].every(Number.isFinite)) return null;
  const availW = Math.max(1, mw - pad * 2);
  const availH = Math.max(1, mh - pad * 2);
  const scaleX = bw > 0 ? availW / bw : Infinity;
  const scaleY = bh > 0 ? availH / bh : Infinity;
  let scale = Math.min(scaleX, scaleY);
  if (!Number.isFinite(scale) || scale <= 0) scale = 1;
  const contentW = bw * scale;
  const contentH = bh * scale;
  return {
    scale,
    originX: (mw - contentW) / 2,
    originY: (mh - contentH) / 2,
    boundsLeft: bl,
    boundsTop: bt,
    mapWidth: mw,
    mapHeight: mh,
    padding: pad,
  };
}

export function worldToMap(view, x, y) {
  if (!isPlainObject(view)) return { x: 0, y: 0 };
  const wx = Number.isFinite(x) ? x : 0;
  const wy = Number.isFinite(y) ? y : 0;
  return {
    x: view.originX + (wx - view.boundsLeft) * view.scale,
    y: view.originY + (wy - view.boundsTop) * view.scale,
  };
}

export function mapToWorld(view, mx, my) {
  if (!isPlainObject(view) || !view.scale) return { x: 0, y: 0 };
  const px = Number.isFinite(mx) ? mx : 0;
  const py = Number.isFinite(my) ? my : 0;
  return {
    x: view.boundsLeft + (px - view.originX) / view.scale,
    y: view.boundsTop + (py - view.originY) / view.scale,
  };
}

/** 鼠标客户区坐标 → 小地图逻辑坐标（按 svg 显示矩形与 viewBox 换算），并夹在面板内。 */
export function clientToMapPoint(clientX, clientY, rect, mapWidth, mapHeight) {
  if (!isPlainObject(rect) || !(rect.width > 0) || !(rect.height > 0)) return { x: 0, y: 0 };
  const mw = Number.isFinite(mapWidth) && mapWidth > 0 ? mapWidth : MAP_LOGICAL_W;
  const mh = Number.isFinite(mapHeight) && mapHeight > 0 ? mapHeight : MAP_LOGICAL_H;
  const cx = Number.isFinite(clientX) ? clientX : rect.left;
  const cy = Number.isFinite(clientY) ? clientY : rect.top;
  const rx = Number.isFinite(rect.left) ? rect.left : 0;
  const ry = Number.isFinite(rect.top) ? rect.top : 0;
  const x = ((cx - rx) / rect.width) * mw;
  const y = ((cy - ry) / rect.height) * mh;
  return { x: clamp(x, 0, mw), y: clamp(y, 0, mh) };
}

/** 两个世界角点归一化为可视矩形；缺角或非有限值返回 null。 */
export function normalizeWorldRect(p0, p1) {
  if (!isPlainObject(p0) || !isPlainObject(p1)) return null;
  if (![p0.x, p0.y, p1.x, p1.y].every(Number.isFinite)) return null;
  return {
    left: Math.min(p0.x, p1.x),
    top: Math.min(p0.y, p1.y),
    right: Math.max(p0.x, p1.x),
    bottom: Math.max(p0.y, p1.y),
  };
}

/** 世界可视矩形 → 小地图上的指示框（逻辑坐标）。 */
export function worldRectToMap(view, rect) {
  if (!isPlainObject(view) || !isPlainObject(rect)) return null;
  const topLeft = worldToMap(view, rect.left, rect.top);
  const bottomRight = worldToMap(view, rect.right, rect.bottom);
  return {
    x: topLeft.x,
    y: topLeft.y,
    width: Math.max(0, bottomRight.x - topLeft.x),
    height: Math.max(0, bottomRight.y - topLeft.y),
  };
}

/** 选择项的稳定键集合；选择项为 {path,kind,name}[]。 */
export function selectionKeys(selection) {
  const set = new Set();
  if (!Array.isArray(selection)) return set;
  for (const item of selection) {
    if (isPlainObject(item) && typeof item.name === "string" && typeof item.kind === "string") {
      set.add(navItemKey(item.path, item.kind, item.name));
    }
  }
  return set;
}

/**
 * 判断当前作用域里的某个布局节点（{name,kind}，变量传 kind="variable"）是否在多选集合中。
 * 同名但处于不同作用域路径的节点互不选中；兼容不带 path 的旧选择项（同名同类型即选中）。
 */
export function isNodeSelected(target, currentPath, selection) {
  if (!isPlainObject(target) || typeof target.name !== "string" || typeof target.kind !== "string") {
    return false;
  }
  if (!Array.isArray(selection)) return false;
  const path = Array.isArray(currentPath) ? currentPath : [];
  const exactKey = navItemKey(path, target.kind, target.name);
  for (const item of selection) {
    if (!isPlainObject(item) || item.kind !== target.kind || item.name !== target.name) continue;
    if (samePath(item.path, path)) return true;
    if (item.path === undefined || item.path === null) return true;
  }
  return selectionKeys(selection).has(exactKey);
}

function kindLabel(kind) {
  if (kind === "module") return "模块";
  if (kind === "subgraph") return "子图";
  if (kind === "variable") return "变量";
  return "结果";
}

function round100(value) {
  return Math.round(value * 100) / 100;
}

function clearChildren(node) {
  while (node && node.firstChild) node.removeChild(node.firstChild);
}

function endpointBox(endpoint, moduleBoxes, variableBoxes) {
  if (!isPlainObject(endpoint) || typeof endpoint.name !== "string") return null;
  if (endpoint.kind === "variable") return variableBoxes.get(endpoint.name) || null;
  return moduleBoxes.get(endpoint.name) || null;
}

function boxCenter(box) {
  return { x: box.x + box.w / 2, y: box.y + box.h / 2 };
}

/**
 * 导航层工厂。api = { svg, canvas, point, context, notify, act }：
 * svg 主 SVG；canvas 是 #canvas 滚动容器（浮层挂其父 #canvas-area）；point 客户区→世界坐标；
 * context() 只读返回 doc/path/layout/selection/view 等；act("locate",item)/act("center",{x,y}) 进原业务。
 * 返回 { render, viewChanged, search, toggleMap, close }。
 */
export function createGraphNav(api) {
  const deps = isPlainObject(api) ? api : {};
  const svg = deps.svg;
  const canvas = deps.canvas;
  const point = deps.point;
  const notify = deps.notify;
  const act = deps.act;
  const context = typeof deps.context === "function" ? deps.context : () => ({});

  if (typeof document === "undefined") {
    return { render() {}, viewChanged() {}, search() {}, toggleMap() { return false; }, close() {} };
  }

  const MAP_W = MAP_LOGICAL_W;
  const MAP_H = MAP_LOGICAL_H;

  let mapOpen = MAP_DEFAULT_OPEN;
  let searchOpen = false;
  let lastFocused = null;
  let mapView = null;
  let viewGroupEl = null;
  let viewRectEl = null;
  let dragState = null;
  let searchIndex = [];
  let results = [];
  let activeIndex = -1;

  const area = resolveArea();
  const mapPanel = buildMapPanel();
  const searchPanel = buildSearchPanel();
  if (area) {
    area.appendChild(mapPanel);
    area.appendChild(searchPanel);
  }
  const mapSvg = mapPanel.querySelector(".gnav-map-svg");
  const mapEmpty = mapPanel.querySelector(".gnav-map-empty");
  const resultsEl = searchPanel.querySelector(".gnav-search-results");
  const inputEl = searchPanel.querySelector(".gnav-search-input");
  const emptyEl = searchPanel.querySelector(".gnav-search-empty");
  const countEl = searchPanel.querySelector(".gnav-search-count");

  // 捕获阶段监听外部 pointerdown：即使画布里的手势阻止冒泡，点击外侧也能关闭搜索；
  // 搜索浮层与两个开关按钮自身不关闭，浮层内部的 pointerdown 仍由 stopCanvasBubble 处理。
  document.addEventListener("pointerdown", onDocumentPointerDown, true);

  function resolveArea() {
    if (canvas && canvas.parentElement) return canvas.parentElement;
    return document.getElementById("canvas-area");
  }

  function safeContext() {
    try { return context() || {}; } catch { return {}; }
  }

  function currentPathOf(c) {
    return c && Array.isArray(c.path) ? c.path : [];
  }

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [name, value] of Object.entries(attrs)) {
        if (value === null || value === undefined) continue;
        if (name === "text") node.textContent = value;
        else node.setAttribute(name, String(value));
      }
    }
    if (children) {
      for (const child of [].concat(children)) if (child) node.appendChild(child);
    }
    return node;
  }

  function svgEl(tag, attrs) {
    const node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const [name, value] of Object.entries(attrs)) {
        if (value === null || value === undefined) continue;
        node.setAttribute(name, String(value));
      }
    }
    return node;
  }

  function stopCanvasBubble(node) {
    if (!node) return;
    node.addEventListener("pointerdown", (event) => event.stopPropagation());
    node.addEventListener("click", (event) => event.stopPropagation());
  }

  function buildMapPanel() {
    const closeButton = el("button", {
      type: "button", class: "gnav-map-close", "aria-label": "收起小地图", title: "收起小地图", text: "×",
    });
    const head = el("div", { class: "gnav-map-head" }, [
      el("span", { class: "gnav-map-title", text: "小地图" }),
      closeButton,
    ]);
    const mapSvgNode = svgEl("svg", {
      class: "gnav-map-svg",
      viewBox: "0 0 " + MAP_W + " " + MAP_H,
      preserveAspectRatio: "xMidYMid meet",
      role: "img",
      "aria-label": "画布小地图",
    });
    const body = el("div", { class: "gnav-map-body" }, [
      mapSvgNode,
      el("div", { class: "gnav-map-empty", hidden: "", text: "当前作用域暂无可显示节点" }),
    ]);
    const panel = el("div", {
      id: "graph-minimap", class: "gnav-map", "aria-hidden": "true", hidden: "",
    }, [head, body]);
    closeButton.addEventListener("click", (event) => {
      event.stopPropagation();
      closeMap();
      syncAria();
    });
    stopCanvasBubble(panel);
    mapSvgNode.addEventListener("pointerdown", onMapPointerDown);
    mapSvgNode.addEventListener("pointermove", onMapPointerMove);
    mapSvgNode.addEventListener("pointerup", onMapPointerUp);
    mapSvgNode.addEventListener("pointercancel", onMapPointerUp);
    return panel;
  }

  function buildSearchPanel() {
    const input = el("input", {
      class: "gnav-search-input",
      type: "text",
      role: "combobox",
      "aria-label": "全局快速定位",
      "aria-autocomplete": "list",
      "aria-expanded": "false",
      "aria-controls": "graph-search-results",
      placeholder: "搜索模块、算子、变量或子图…",
      autocomplete: "off",
      spellcheck: "false",
    });
    const resultsList = el("ul", {
      id: "graph-search-results", class: "gnav-search-results", role: "listbox", hidden: "",
    });
    const empty = el("div", {
      class: "gnav-search-empty", hidden: "", text: "没有匹配的模块、算子、变量或子图",
    });
    const hint = el("span", { class: "gnav-search-hint", text: "↑↓ 选择 · Enter 定位 · Esc 关闭" });
    const count = el("span", { class: "gnav-search-count" });
    const foot = el("div", { class: "gnav-search-foot" }, [hint, count]);
    const panel = el("div", {
      id: "graph-search-panel", class: "gnav-search", "aria-hidden": "true", hidden: "",
    }, [el("div", { class: "gnav-search-head" }, [input]), resultsList, empty, foot]);
    stopCanvasBubble(panel);
    input.addEventListener("input", onQueryInput);
    input.addEventListener("keydown", onSearchKeydown);
    resultsList.addEventListener("pointerdown", (event) => event.preventDefault());
    resultsList.addEventListener("click", onResultsClick);
    return panel;
  }

  function syncLod() {
    const c = safeContext();
    const zoom = c && c.view ? c.view.zoom : undefined;
    const level = lodLevel(zoom);
    if (area && area.setAttribute) area.setAttribute("data-gnav-lod", level);
    if (svg && svg.setAttribute) svg.setAttribute("data-gnav-lod", level);
  }

  function syncAria() {
    if (typeof document === "undefined") return;
    const searchButton = document.getElementById("graph-search");
    if (searchButton) {
      searchButton.setAttribute("aria-expanded", String(searchOpen));
      searchButton.setAttribute("aria-controls", "graph-search-panel");
    }
    const mapButton = document.getElementById("minimap-toggle");
    if (mapButton) mapButton.setAttribute("aria-pressed", String(mapOpen));
    if (inputEl) inputEl.setAttribute("aria-expanded", String(searchOpen));
    if (mapPanel) mapPanel.setAttribute("aria-hidden", String(!mapOpen));
    if (searchPanel) searchPanel.setAttribute("aria-hidden", String(!searchOpen));
  }

  function openSearch() {
    if (searchOpen) {
      if (inputEl) inputEl.focus({ preventScroll: true });
      return;
    }
    searchOpen = true;
    if (!lastFocused) lastFocused = document.activeElement;
    const c = safeContext();
    searchIndex = buildSearchIndex(c && c.doc);
    results = [];
    activeIndex = -1;
    if (inputEl) inputEl.value = "";
    renderResults("");
    if (searchPanel) {
      searchPanel.removeAttribute("hidden");
      searchPanel.classList.add("is-open");
    }
    syncAria();
    if (inputEl) inputEl.focus({ preventScroll: true });
  }

  function restoreFocus() {
    const target = lastFocused;
    lastFocused = null;
    if (!target) return;
    try {
      if (document.contains(target) && typeof target.focus === "function") {
        target.focus({ preventScroll: true });
      }
    } catch { /* 原焦点已移除时无需恢复 */ }
  }

  function closeSearch(options) {
    const restore = !options || options.restore !== false;
    const wasOpen = searchOpen;
    searchOpen = false;
    if (searchPanel) {
      searchPanel.classList.remove("is-open");
      searchPanel.setAttribute("hidden", "");
    }
    if (inputEl) inputEl.setAttribute("aria-expanded", "false");
    if (!restore) lastFocused = null;
    syncAria();
    if (wasOpen && restore) restoreFocus();
  }

  function onQueryInput() {
    if (!searchOpen) return;
    const c = safeContext();
    const q = inputEl ? inputEl.value : "";
    results = queryIndex(searchIndex, q, { currentPath: currentPathOf(c), limit: SEARCH_LIMIT });
    activeIndex = results.length ? 0 : -1;
    renderResults(q);
  }

  function renderResults(query) {
    if (!resultsEl) return;
    resultsEl.innerHTML = "";
    const q = typeof query === "string" ? query : (inputEl ? inputEl.value : "");
    const hasQuery = q.trim() !== "";
    if (countEl) countEl.textContent = results.length ? results.length + " 项" : "";
    if (emptyEl) emptyEl.hidden = !(hasQuery && results.length === 0);
    resultsEl.hidden = results.length === 0;
    results.forEach((entry, index) => {
      const name = el("span", { class: "gnav-search-result-name", text: entry.name });
      const kind = el("span", { class: "gnav-search-result-kind", text: kindLabel(entry.kind) });
      const crumb = entry.breadcrumb ? entry.breadcrumb : "根作用域";
      const pathText = el("span", { class: "gnav-search-result-path", text: crumb });
      const item = el("li", {
        class: "gnav-search-result" + (index === activeIndex ? " is-active" : ""),
        role: "option",
        id: "gnav-result-" + index,
        "aria-selected": index === activeIndex ? "true" : "false",
      }, [name, kind, pathText]);
      // 点击只由 resultsList 的事件委托 onResultsClick 处理；不再给 item 绑 click，
      // 否则一次冒泡会让 item 与 list 两个监听器各调一次 act("locate")。
      item.addEventListener("pointerenter", () => {
        activeIndex = index;
        renderActive();
      });
      resultsEl.appendChild(item);
    });
    if (inputEl) {
      inputEl.setAttribute("aria-expanded", "true");
      if (activeIndex >= 0 && results[activeIndex]) {
        inputEl.setAttribute("aria-activedescendant", "gnav-result-" + activeIndex);
      } else {
        inputEl.removeAttribute("aria-activedescendant");
      }
    }
  }

  function renderActive() {
    if (!resultsEl) return;
    const nodes = resultsEl.children;
    for (let i = 0; i < nodes.length; i += 1) {
      const on = i === activeIndex;
      nodes[i].classList.toggle("is-active", on);
      nodes[i].setAttribute("aria-selected", on ? "true" : "false");
    }
    if (inputEl) {
      if (activeIndex >= 0) inputEl.setAttribute("aria-activedescendant", "gnav-result-" + activeIndex);
      else inputEl.removeAttribute("aria-activedescendant");
    }
    const activeNode = activeIndex >= 0 ? nodes[activeIndex] : null;
    if (activeNode && typeof activeNode.scrollIntoView === "function") {
      activeNode.scrollIntoView({ block: "nearest" });
    }
  }

  function onResultsClick(event) {
    const itemNode = event.target.closest ? event.target.closest(".gnav-search-result") : null;
    if (!itemNode || !resultsEl) return;
    const index = Array.prototype.indexOf.call(resultsEl.children, itemNode);
    if (index >= 0 && results[index]) locateEntry(results[index]);
  }

  function onSearchKeydown(event) {
    if (!searchOpen) return;
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      if (results.length) {
        activeIndex = moveActive(activeIndex, 1, results.length);
        renderActive();
      }
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      if (results.length) {
        activeIndex = moveActive(activeIndex, -1, results.length);
        renderActive();
      }
    } else if (event.key === "Enter") {
      if (results.length && activeIndex >= 0 && results[activeIndex]) {
        event.preventDefault();
        event.stopPropagation();
        locateEntry(results[activeIndex]);
      }
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeSearch();
    }
  }

  function onDocumentPointerDown(event) {
    if (!searchOpen) return;
    const target = event.target;
    if (target && typeof target.closest === "function") {
      if (target.closest("#graph-search-panel")) return;
      if (target.closest("#graph-search, #minimap-toggle")) return;
    }
    // 不 preventDefault/stopPropagation，也不恢复焦点：让外侧的框选/平移/按钮点击照常继续。
    closeSearch({ restore: false });
  }

  function locateEntry(entry) {
    if (!entry || !entry.item) return;
    if (typeof act === "function") {
      try {
        act("locate", entry.item);
      } catch (error) {
        if (typeof notify === "function") {
          notify("定位失败：" + (error && error.message ? error.message : ""));
        }
      }
    }
    closeSearch();
  }

  function openMap() {
    mapOpen = true;
    if (mapPanel) {
      mapPanel.removeAttribute("hidden");
      mapPanel.classList.add("is-open");
      mapPanel.setAttribute("aria-hidden", "false");
    }
    renderMap();
    syncAria();
  }

  function endDrag() {
    dragState = null;
  }

  function closeMap() {
    mapOpen = false;
    endDrag();
    if (mapPanel) {
      mapPanel.classList.remove("is-open");
      mapPanel.setAttribute("hidden", "");
      mapPanel.setAttribute("aria-hidden", "true");
    }
    syncAria();
  }

  function toggleMap() {
    if (mapOpen) closeMap();
    else openMap();
    return mapOpen;
  }

  function visibleWorldRect() {
    if (!canvas || typeof point !== "function") return null;
    let rect;
    try { rect = canvas.getBoundingClientRect(); } catch { return null; }
    if (!rect || !(canvas.clientWidth > 0) || !(canvas.clientHeight > 0)) return null;
    const left = rect.left + (canvas.clientLeft || 0);
    const top = rect.top + (canvas.clientTop || 0);
    const p0 = point(left, top);
    const p1 = point(left + canvas.clientWidth, top + canvas.clientHeight);
    return normalizeWorldRect(p0, p1);
  }

  function renderMap() {
    if (!mapOpen || !mapSvg) return;
    const c = safeContext();
    const layout = c.layout;
    const path = currentPathOf(c);
    const selection = Array.isArray(c.selection) ? c.selection : [];
    const bounds = contentBounds(layout);
    clearChildren(mapSvg);
    viewGroupEl = null;
    viewRectEl = null;
    if (!bounds) {
      mapView = null;
      if (mapEmpty) mapEmpty.hidden = false;
      return;
    }
    if (mapEmpty) mapEmpty.hidden = true;
    const view = makeMapView(bounds, MAP_W, MAP_H, MAP_PADDING);
    mapView = view;
    const edgeGroup = svgEl("g", { class: "gnav-map-edges" });
    const nodeGroup = svgEl("g", { class: "gnav-map-nodes" });
    const viewGroup = svgEl("g", { class: "gnav-map-view-layer" });
    mapSvg.appendChild(edgeGroup);
    mapSvg.appendChild(nodeGroup);
    mapSvg.appendChild(viewGroup);
    viewGroupEl = viewGroup;
    viewRectEl = svgEl("rect", { class: "gnav-map-view" });
    viewGroup.appendChild(viewRectEl);
    drawViewport();

    const modules = Array.isArray(layout.modules) ? layout.modules : [];
    const variables = Array.isArray(layout.variables) ? layout.variables : [];
    const moduleBoxes = new Map();
    const variableBoxes = new Map();
    for (const m of modules) {
      if (m && typeof m.name === "string") moduleBoxes.set(m.name, m);
    }
    for (const v of variables) {
      if (v && typeof v.name === "string") variableBoxes.set(v.name, v);
    }

    const edges = Array.isArray(layout.edges) ? layout.edges : [];
    for (const edge of edges) {
      const from = endpointBox(edge && edge.from, moduleBoxes, variableBoxes);
      const to = endpointBox(edge && edge.to, moduleBoxes, variableBoxes);
      if (!from || !to) continue;
      const a = boxCenter(from);
      const b = boxCenter(to);
      const p1 = worldToMap(view, a.x, a.y);
      const p2 = worldToMap(view, b.x, b.y);
      edgeGroup.appendChild(svgEl("line", {
        class: "gnav-map-edge",
        x1: round100(p1.x), y1: round100(p1.y), x2: round100(p2.x), y2: round100(p2.y),
      }));
    }

    for (const m of modules) {
      if (!finiteBox(m)) continue;
      const kind = m.kind === "subgraph" ? "subgraph" : "module";
      const topLeft = worldToMap(view, m.x, m.y);
      const width = Math.max(1, m.w * view.scale);
      const height = Math.max(1, m.h * view.scale);
      const selected = isNodeSelected({ name: m.name, kind: m.kind || "module" }, path, selection);
      nodeGroup.appendChild(svgEl("rect", {
        class: "gnav-map-node is-" + kind + (selected ? " is-selected" : ""),
        x: round100(topLeft.x), y: round100(topLeft.y),
        width: round100(width), height: round100(height), rx: kind === "subgraph" ? 3 : 2,
      }));
    }

    for (const v of variables) {
      if (!finiteBox(v)) continue;
      const topLeft = worldToMap(view, v.x, v.y);
      const width = Math.max(1, v.w * view.scale);
      const height = Math.max(1, v.h * view.scale);
      const selected = isNodeSelected({ name: v.name, kind: "variable" }, path, selection);
      nodeGroup.appendChild(svgEl("rect", {
        class: "gnav-map-node is-variable" + (selected ? " is-selected" : ""),
        x: round100(topLeft.x), y: round100(topLeft.y),
        width: round100(width), height: round100(height), rx: 2,
      }));
    }

  }

  function drawViewport() {
    if (!viewRectEl || !mapView) return;
    const visible = visibleWorldRect();
    const indicator = visible ? worldRectToMap(mapView, visible) : null;
    if (!indicator) {
      viewRectEl.style.display = "none";
      return;
    }
    viewRectEl.style.display = "";
    viewRectEl.setAttribute("x", round100(indicator.x));
    viewRectEl.setAttribute("y", round100(indicator.y));
    viewRectEl.setAttribute("width", round100(indicator.width));
    viewRectEl.setAttribute("height", round100(indicator.height));
  }

  function updateViewport() {
    if (!mapOpen || !mapView) return;
    drawViewport();
  }

  function eventMapWorld(event) {
    if (!mapView || !mapSvg) return null;
    const rect = mapSvg.getBoundingClientRect();
    const mapPoint = clientToMapPoint(event.clientX, event.clientY, rect, MAP_W, MAP_H);
    return mapToWorld(mapView, mapPoint.x, mapPoint.y);
  }

  function actCenter(world) {
    if (!world || typeof act !== "function") return;
    try {
      act("center", { x: round100(world.x), y: round100(world.y) });
    } catch { /* 集成组尚未实现 center 时不影响小地图本身 */ }
  }

  function onMapPointerDown(event) {
    if (!mapOpen) return;
    if (event.button !== undefined && event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const world = eventMapWorld(event);
    if (!world) return;
    dragState = { pointerId: event.pointerId };
    try { mapSvg.setPointerCapture(event.pointerId); } catch { /* 不支持捕获时仍可拖动 */ }
    actCenter(world);
  }

  function onMapPointerMove(event) {
    if (!dragState) return;
    event.preventDefault();
    event.stopPropagation();
    const world = eventMapWorld(event);
    if (world) actCenter(world);
  }

  function onMapPointerUp(event) {
    if (!dragState) return;
    event.stopPropagation();
    try { mapSvg.releasePointerCapture(event.pointerId); } catch { /* 忽略 */ }
    endDrag();
  }

  function renderNear() {
    if (!svg || typeof svg.querySelectorAll !== "function") return;
    for (const stale of svg.querySelectorAll(".gnav-near-layer")) {
      if (stale.parentNode) stale.parentNode.removeChild(stale);
    }
    const c = safeContext();
    const details = buildNearDetails({
      doc: c.doc,
      path: currentPathOf(c),
      layout: c.layout,
      shapes: c.shapes,
      bindings: c.bindings,
    });
    if (!details.length) return;
    const nodeGroups = new Map();
    const variableGroups = new Map();
    for (const group of svg.querySelectorAll(".node")) {
      const name = typeof group.getAttribute === "function" ? group.getAttribute("data-name") : null;
      if (name !== null) nodeGroups.set(name, group);
    }
    for (const group of svg.querySelectorAll(".variable")) {
      const name = typeof group.getAttribute === "function" ? group.getAttribute("data-name") : null;
      if (name !== null) variableGroups.set(name, group);
    }
    let layer = null;
    let layerGroup = null;
    for (const detail of details) {
      const group = detail.kind === "variable" ? variableGroups.get(detail.name) : nodeGroups.get(detail.name);
      if (!group || typeof group.appendChild !== "function") continue;
      if (group !== layerGroup) {
        layer = svgEl("g", {
          class: "gnav-near-layer",
          "pointer-events": "none",
          "aria-hidden": "true",
        });
        group.appendChild(layer);
        layerGroup = group;
      }
      const suffix = detail.slot === "top" ? "ports" : detail.slot === "bottom" ? "meta" : "variable";
      const text = svgEl("text", {
        class: "gnav-near-detail gnav-near-" + suffix,
        x: round100(detail.x),
        y: round100(detail.y),
        "text-anchor": "middle",
        "pointer-events": "none",
        "aria-hidden": "true",
        "data-gnav-kind": detail.kind,
        "data-gnav-slot": detail.slot,
      });
      text.textContent = detail.text;
      layer.appendChild(text);
    }
  }

  function render() {
    syncLod();
    syncAria();
    if (mapOpen) renderMap();
    renderNear();
  }

  function viewChanged() {
    syncLod();
    // 缩放/平移/滚动只改变可视区指示框与 LOD 档位；小地图节点/边的内容变换不依赖主视图，
    // 不再每次 clearChildren 全量重建，render()（画布重绘、选区或布局变化）才整绘。
    if (mapOpen) updateViewport();
  }

  function search() {
    openSearch();
  }

  function close() {
    closeSearch();
    endDrag();
    syncAria();
  }

  return { render, viewChanged, search, toggleMap, close };
}
