// wire-hints.mjs — 拖动连线时的实时可达性反馈。
//
// 纯分类器 classifyWireHint 不碰 DOM，可在 node:test 中直接验证；createWireHints 在其外
// 包一层跟随光标的浅色浮层。反馈只读：复用 edge-edit 的 planReconnect 做结构校验（它内部
// 克隆文档、绝不修改入参），但丢弃返回的克隆，不发网络、不改业务、不拦截 edge-ui 既有高亮
// 与提交流程。拖动中同一悬停目标只校验一次（记忆化），避免每帧克隆全图；clear/结束/Esc/
// 失焦/切作用域由 edge-ui 或 app 调用 clear 彻底清理。

import { getScope, isSubgraph } from "./doc.mjs";
import { planReconnect, edgeKey } from "./edge-edit.mjs";

export const WIRE_TONE = {
  OK: "ok",
  REPLACE: "replace",
  PENDING: "pending",
  INVALID: "invalid",
  READONLY: "readonly",
  MUTED: "muted",
};

const { OK, REPLACE, PENDING, INVALID, READONLY, MUTED } = WIRE_TONE;

// ---- 形状表保守解读：未知/空/? 都视为无法确定，绝不假装成功 ----

function normShape(value) {
  if (value == null) return null;
  if (Array.isArray(value)) return value.length ? value.map((x) => String(x)).join(",") : null;
  const text = String(value).trim();
  if (!text || text === "?" || text.indexOf("?") !== -1) return null;
  return text;
}

function shapeOneKnown(shapes, name) {
  if (!name || !shapes) return false;
  return normShape(shapes[name]) != null;
}

function shapesKnown(shapes, a, b) {
  return shapeOneKnown(shapes, a) && shapeOneKnown(shapes, b);
}

function shapesEqual(shapes, a, b) {
  const sa = normShape(shapes && shapes[a]);
  const sb = normShape(shapes && shapes[b]);
  return sa != null && sb != null && sa === sb;
}

function safeScope(doc, path) {
  try {
    return getScope(doc, path);
  } catch {
    return null;
  }
}

// 读取目标端口当前连接的变量（交换时被替换的那一个），用于形状置信比较。只读原文档。
function readPortVariable(doc, path, target) {
  const scope = safeScope(doc, path);
  const node = scope && scope.modules ? scope.modules[target.module] : null;
  if (!node) return undefined;
  const list = Array.isArray(node[target.portKind]) ? node[target.portKind] : [];
  return list[target.index];
}

// ---- 新连线（无既有 edge）：输出/变量 -> 输入端口 ----

function classifyNew({ variable, target, ctx }) {
  const sourceVar = typeof variable === "string" ? variable : "";
  if (!sourceVar) return { tone: MUTED, label: "" };
  if (!target || target.kind !== "port") return { tone: MUTED, label: "" };

  // 新连线沿 写者->读者 方向：输出端只能落到输入端口。
  if (target.portKind === "outputs") {
    return { tone: INVALID, label: "输出端不能接到输出端口：新连线请放到输入端口" };
  }
  if (target.portKind !== "inputs") {
    return { tone: INVALID, label: "只能连接到同向的输入端口" };
  }

  const doc = ctx.doc;
  if (!doc) {
    // 集成上下文尚未提供 doc：不假装可连，给琥珀待确认而非绿色。
    return { tone: PENDING, label: "可放置，形状与连接待服务端推导确认" };
  }

  const path = Array.isArray(ctx.path) ? ctx.path : [];
  const scope = safeScope(doc, path);
  const node = scope && scope.modules ? scope.modules[target.module] : null;
  if (!node) {
    return { tone: INVALID, label: `当前图层不存在目标模块 "${target.module}"` };
  }
  if (isSubgraph(node)) {
    return { tone: READONLY, label: "子图边界端口由专门的端口交互处理" };
  }

  const outputs = Array.isArray(node.outputs) ? node.outputs : [];
  // 同模块自读：目标模块自己写出 sourceVar，再把它接回自己的输入会形成回路（服务端 cycle 拒绝）。
  if (outputs.indexOf(sourceVar) !== -1) {
    return { tone: INVALID, label: "不能连接到模块自身的输出（同模块自读会形成回路）" };
  }

  const inputs = Array.isArray(node.inputs) ? node.inputs : [];
  const idx = target.index;
  const append = target.append === true;

  if (!append) {
    if (!Number.isInteger(idx) || idx < 0 || idx >= inputs.length) {
      return { tone: INVALID, label: "目标端口下标非法或不是已有端口" };
    }
    const current = inputs[idx];
    if (current === sourceVar) {
      return { tone: MUTED, label: "该端口已连接此变量，无需改动" };
    }
    // 落到已占用输入口：新线替换旧连接（蓝色替换），形状未知/不一致则降级琥珀。
    if (!shapesKnown(ctx.shapes, sourceVar, current)) {
      return { tone: PENDING, label: "将替换该端口原有连接，形状待服务端推导确认" };
    }
    if (!shapesEqual(ctx.shapes, sourceVar, current)) {
      return { tone: PENDING, label: "将替换连接，但两端形状不一致，待服务端推导确认" };
    }
    return { tone: REPLACE, label: "将替换该端口的原有连接" };
  }

  // 追加（+）空位：index 必须等于该侧原端口数，与 planReconnect 的追加校验一致。
  const expectedCount = inputs.length;
  if (!Number.isInteger(idx) || idx !== expectedCount) {
    return { tone: INVALID, label: `追加端口下标非法：追加位应在第 ${expectedCount} 个端口后` };
  }
  if (!shapeOneKnown(ctx.shapes, sourceVar)) {
    return { tone: PENDING, label: "可追加连接，形状待服务端推导确认" };
  }
  return { tone: OK, label: "可以连接到追加端口" };
}

// ---- 改接已有边：复用 planReconnect 做唯一结构校验 ----

function classifyReconnect({ side, edge, target, ctx }) {
  const doc = ctx.doc;
  const path = Array.isArray(ctx.path) ? ctx.path : [];
  const drafts = ctx.drafts;

  if (!edge || typeof edge !== "object") {
    return { tone: INVALID, label: "连线信息无效：缺少端口描述" };
  }
  if (!doc) {
    // 集成组扩展 edgeContext 提供 doc/drafts/shapes 前的安全降级：不假装成功。
    return { tone: PENDING, label: "拖动中，松开后由应用校验连接" };
  }

  let drop = null;
  if (side === "variable") {
    if (!target || target.kind !== "variable") return { tone: MUTED, label: "" };
    drop = { variable: target.name };
  } else {
    if (!target || target.kind !== "port") return { tone: MUTED, label: "" };
    drop = {
      module: target.module,
      kind: target.portKind,
      index: target.index,
      append: target.append === true,
    };
  }

  let planned;
  try {
    planned = planReconnect(doc, path, edge, drop, drafts);
  } catch (error) {
    // 方向、草稿/正式混合、输出读者、同模块自读（setPort 不变量）、重复写、跨层、追加下标等。
    return { tone: INVALID, label: (error && error.message) || "当前目标不能放置连线" };
  }

  if (planned === null || planned === undefined) {
    return { tone: MUTED, label: "原端口，松开不会改动" };
  }

  const movedVar = edge.variable;
  const isSwap = side === "module" && target.kind === "port" && target.append !== true;

  // 结构合法后的形状置信度：无法确定就给琥珀，不直接承诺绿色/蓝色成功。
  let shapeOk = true;
  let shapeNote = "";
  if (side === "variable") {
    const newVar = drop.variable;
    if (!shapesKnown(ctx.shapes, movedVar, newVar)) {
      shapeOk = false; shapeNote = "形状待服务端推导确认";
    } else if (!shapesEqual(ctx.shapes, movedVar, newVar)) {
      shapeOk = false; shapeNote = "形状变化，待服务端推导确认";
    }
  } else if (isSwap) {
    const displaced = readPortVariable(doc, path, target);
    if (!shapesKnown(ctx.shapes, movedVar, displaced)) {
      shapeOk = false; shapeNote = "交换后形状待服务端推导确认";
    } else if (!shapesEqual(ctx.shapes, movedVar, displaced)) {
      shapeOk = false; shapeNote = "交换两端口形状不一致，待服务端推导确认";
    }
  } else if (!shapeOneKnown(ctx.shapes, movedVar)) {
    shapeOk = false; shapeNote = "形状待服务端推导确认";
  }

  if (!shapeOk) {
    const prefix = isSwap ? "将交换连接，" : "结构可连，";
    return { tone: PENDING, label: prefix + shapeNote };
  }

  if (isSwap) return { tone: REPLACE, label: "将交换两端口的连接" };
  if (side === "variable") return { tone: OK, label: `可以改接为变量 ${drop.variable}` };
  if (target.append === true) return { tone: OK, label: "可以迁移到追加端口" };
  return { tone: OK, label: "可以连接到该端口" };
}

/**
 * 纯分类入口：根据拖动身份、当前悬停目标与只读上下文，返回 { tone, label }。
 * tone 为 ok/replace/pending/invalid/readonly/muted 之一；label 为空表示无需显示。
 */
export function classifyWireHint(input) {
  const { side, edge, variable, target, ctx } = input || {};
  const c = ctx || {};

  if (c.locked) return { tone: READONLY, label: "当前作用域已锁定，连线为只读" };
  if (!target || target.kind === "none") return { tone: MUTED, label: "" };
  if (target.kind === "subgraph") {
    return { tone: READONLY, label: "子图边界端口由专门的端口交互处理，不能在此改接" };
  }

  if (side === "new" || !edge) return classifyNew({ variable, target, ctx: c });
  return classifyReconnect({ side, edge, target, ctx: c });
}

/**
 * 浮层工厂。api = { svg, canvas, context, point, notify, act }（与通用扩展工厂一致）。
 * 返回 { show, clear, viewChanged }。show/clear 由 app（新连线）与 edge-ui（端点改接）调用。
 */
export function createWireHints(api) {
  const a = api || {};
  const svg = a.svg;
  const canvas = a.canvas;
  const context = a.context;

  let el = null;
  let lastKey = null;
  let lastResult = null;
  let lastPayload = null;

  function ctxNow() {
    try {
      return (typeof context === "function" && context()) || {};
    } catch {
      return {};
    }
  }

  function ensureEl() {
    if (el) return el;
    if (typeof document === "undefined") return null;
    const parent = (canvas && canvas.parentElement) || canvas || document.body;
    const box = document.createElement("div");
    box.className = "wire-hint";
    box.setAttribute("role", "status");
    box.setAttribute("aria-live", "polite");
    box.style.pointerEvents = "none";
    box.style.position = "fixed";
    box.style.zIndex = "1000";
    box.style.display = "none";
    try {
      parent.appendChild(box);
    } catch {
      document.body.appendChild(box);
    }
    el = box;
    return box;
  }

  // 与 edge-ui 的落点选择器保持一致，但只读、不修改 g.drop，不拦截旧反馈。
  function targetFromPoint(clientX, clientY) {
    let node = null;
    try {
      node = document.elementFromPoint(clientX, clientY);
    } catch {
      node = null;
    }
    if (!node || !node.closest) return { kind: "none" };
    if (node.closest(".subgraph-port, [data-port-derived=true]")) return { kind: "subgraph" };

    const v = node.closest(".variable[data-name]");
    if (v && (!svg || svg.contains(v))) return { kind: "variable", name: v.dataset.name };

    const p = node.closest(".port-hit[data-port-module][data-port-kind][data-port-index][data-port-append]");
    if (p && (!svg || svg.contains(p))) {
      return {
        kind: "port",
        module: p.dataset.portModule,
        portKind: p.dataset.portKind,
        index: Number(p.dataset.portIndex),
        append: p.dataset.portAppend === "true",
      };
    }
    return { kind: "none" };
  }

  function keyFor(payload, target, c) {
    const edge = payload.edge;
    const path = Array.isArray(c.path) ? c.path : [];
    const edgePart = edge ? edgeKey(path, edge) : "new:" + (payload.variable || "");
    let targetPart = "none";
    if (target.kind === "variable") targetPart = "v:" + target.name;
    else if (target.kind === "port") {
      targetPart = "p:" + target.module + ":" + target.portKind + ":" + target.index + ":" + target.append;
    } else if (target.kind === "subgraph") {
      targetPart = "sub";
    }
    return payload.side + "|" + edgePart + "|" + targetPart;
  }

  function render(result, clientX, clientY) {
    const box = ensureEl();
    if (!box) return;
    if (!result || !result.label) {
      box.style.display = "none";
      box.textContent = "";
      return;
    }
    box.textContent = result.label;
    box.className = "wire-hint tone-" + result.tone;
    box.style.display = "block";

    const M = 8;
    const GAP = 14;
    const vw = (typeof window !== "undefined" && window.innerWidth) || 1280;
    const vh = (typeof window !== "undefined" && window.innerHeight) || 800;
    const w = box.offsetWidth || 220;
    const h = box.offsetHeight || 34;
    let left = clientX + GAP;
    let top = clientY + GAP;
    if (left + w > vw - M) left = clientX - w - GAP;
    if (top + h > vh - M) top = clientY - h - GAP;
    left = Math.max(M, Math.min(left, vw - w - M));
    top = Math.max(M, Math.min(top, vh - h - M));
    box.style.left = left + "px";
    box.style.top = top + "px";
  }

  function show(payload) {
    const p = payload || {};
    lastPayload = p;
    const c = ctxNow();
    const target = targetFromPoint(p.clientX, p.clientY);
    const key = keyFor(p, target, c);

    let result;
    if (key === lastKey && lastResult) {
      result = lastResult; // 同一悬停目标：记忆化，不再跑 planReconnect 克隆。
    } else {
      result = classifyWireHint({
        side: p.side,
        edge: p.edge || null,
        variable: p.variable,
        target,
        ctx: c,
      });
      lastKey = key;
      lastResult = result;
    }
    render(result, p.clientX, p.clientY);
  }

  function clear() {
    lastKey = null;
    lastResult = null;
    lastPayload = null;
    if (el) {
      el.style.display = "none";
      el.textContent = "";
    }
  }

  // 缩放/平移/滚动后由 edge-ui.viewChanged 或 app 调用，按最后光标位置重新夹取定位。
  function viewChanged() {
    if (el && el.style.display !== "none" && lastPayload && lastPayload.clientX != null) {
      render(lastResult, lastPayload.clientX, lastPayload.clientY);
    }
  }

  // 失焦彻底清理（只读监听，不拦截、不 preventDefault）。Esc/结束/切作用域由 edge-ui/app 调 clear。
  if (typeof window !== "undefined" && window.addEventListener) {
    window.addEventListener("blur", () => clear(), false);
  }

  return { show, clear, viewChanged };
}
