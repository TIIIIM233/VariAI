// wire-hints.mjs — 拖动连线时的实时可达性反馈。
//
// 纯分类器 classifyWireHint 不碰 DOM，可在 node:test 中直接验证；createWireHints 在其外
// 包一层跟随光标的浅色浮层。反馈只读：复用 edge-edit 的 planReconnect 做结构校验（它内部
// 克隆文档、绝不修改入参），但丢弃返回的克隆，不发网络、不改业务、不拦截 edge-ui 既有高亮
// 与提交流程。拖动中同一悬停目标只校验一次（记忆化），避免每帧克隆全图；clear/结束/Esc/
// 失焦/切作用域由 edge-ui 或 app 调用 clear 彻底清理。

import { getScope, isSubgraph, portUsers } from "./doc.mjs";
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

// ---- 内置算子硬约束：与 Python 端 _Elementwise / Concat / Split 保持一致 ----
// 自定义算子不在此表，保持保守：结构合法时交由服务端推导校验。
const BUILTIN_LIMITS = {
  add: { label: "Add", inputs: { min: 2, max: 2 }, outputs: { min: 1, max: 1 }, elementwise: true },
  sub: { label: "Sub", inputs: { min: 2, max: 2 }, outputs: { min: 1, max: 1 }, elementwise: true },
  mul: { label: "Mul", inputs: { min: 2, max: 2 }, outputs: { min: 1, max: 1 }, elementwise: true },
  div: { label: "Div", inputs: { min: 2, max: 2 }, outputs: { min: 1, max: 1 }, elementwise: true },
  concat: { label: "Concat", inputs: { min: 2, max: null }, outputs: { min: 1, max: 1 }, derived: true },
  split: { label: "Split", inputs: { min: 1, max: 1 }, outputs: { min: 1, max: null }, derived: true },
};

export function builtinLimits(node) {
  if (!node || typeof node.op !== "string") return null;
  const key = node.op.trim().toLowerCase();
  const spec = Object.prototype.hasOwnProperty.call(BUILTIN_LIMITS, key) ? BUILTIN_LIMITS[key] : null;
  return spec ? { key, ...spec } : null;
}


function portKindText(kind) {
  return kind === "inputs" ? "输入" : "输出";
}

// Append reconnect can move a port between modules or reorder within one module.
// Classify the builtin hard limits from the FINAL planned document, not the target
// drop alone: moving into Mul may exceed max, removing from Mul may drop below min.
function appendMoveVerdict({ doc, planned, path, edge, target, drafts, shapes }) {
  if (!planned || !planned.doc) return null;
  const beforeScope = safeScope(doc, path);
  const finalScope = safeScope(planned.doc, path);
  if (!finalScope || !finalScope.modules) return null;
  const sourceName = edge.module;
  const targetName = target.module;
  const sameModule = sourceName === targetName;
  const draftSet = drafts instanceof Set ? drafts : new Set(Array.isArray(drafts) ? drafts : []);
  const changedSet = new Set(Array.isArray(planned.changed) ? planned.changed : []);
  const names = (sameModule ? [targetName] : [sourceName, targetName])
    .filter((name) => changedSet.size === 0 || changedSet.has(name));
  // 上限：最终模块的输入/输出数（同一模块只检查一次）。
  for (const name of names) {
    const node = finalScope.modules[name];
    if (!node || isSubgraph(node)) continue;
    const spec = builtinLimits(node);
    if (!spec) continue;
    for (const kind of ["inputs", "outputs"]) {
      const list = Array.isArray(node[kind]) ? node[kind] : [];
      const max = spec[kind] && spec[kind].max;
      if (max != null && list.length > max) {
        return {
          tone: INVALID,
          label: `模块 "${name}"（${spec.label}）最多 ${max} 个${portKindText(kind)}，迁移后会有 ${list.length} 个，超出上限，服务端会拒绝`,
        };
      }
    }
  }
  // 下限：原本合规正式源被移走端口后少于下限为红；草稿、仍缺端口、同模块重排保守待补齐。
  for (const name of names) {
    const node = finalScope.modules[name];
    if (!node || isSubgraph(node)) continue;
    const spec = builtinLimits(node);
    if (!spec) continue;
    const beforeNode = beforeScope && beforeScope.modules ? beforeScope.modules[name] : null;
    const isDraft = draftSet.has(JSON.stringify([...path, name]));
    for (const kind of ["inputs", "outputs"]) {
      const list = Array.isArray(node[kind]) ? node[kind] : [];
      const min = spec[kind] && spec[kind].min;
      if (min == null || list.length >= min) continue;
      const beforeList = beforeNode && Array.isArray(beforeNode[kind]) ? beforeNode[kind] : [];
      const decreased = beforeList.length > list.length;
      if (!sameModule && !isDraft && name === sourceName && decreased && beforeList.length >= min) {
        return {
          tone: INVALID,
          label: `源模块 "${name}"（${spec.label}）至少需要 ${min} 个${portKindText(kind)}，移走该端口后只剩 ${list.length} 个，低于下限，服务端会拒绝`,
        };
      }
      const prefix = isDraft ? "草稿模块" : "模块";
      return {
        tone: PENDING,
        label: `${prefix} "${name}"（${spec.label}）仍缺少${portKindText(kind)}端口（至少 ${min} 个，当前 ${list.length} 个），待补齐后由服务端校验`,
      };
    }
  }
  // 形状与派生：追加改接在 derived 或未知/不一致形状前不假装成功。
  let derivedLabel = null;
  let inputsUncertain = false;
  for (const name of names) {
    const node = finalScope.modules[name];
    if (!node || isSubgraph(node)) continue;
    const spec = builtinLimits(node);
    if (spec && spec.derived && !derivedLabel) derivedLabel = spec.label;
    const inputs = Array.isArray(node.inputs) ? node.inputs : [];
    if (inputs.some((item) => !shapeOneKnown(shapes, item))) {
      inputsUncertain = true;
    } else if (spec && spec.elementwise) {
      const first = normShape(shapes[inputs[0]]);
      if (inputs.some((item) => normShape(shapes[item]) !== first)) inputsUncertain = true;
    }
  }
  if (derivedLabel) {
    return { tone: PENDING, label: `结构可迁移，但 ${derivedLabel} 的拼接/拆分形状与轴兼容待服务端推导确认` };
  }
  if (inputsUncertain) {
    return { tone: PENDING, label: "结构可迁移，但输入形状尚未确定或不一致，待服务端推导确认" };
  }
  return null;
}

// ---- 新连线（无既有 edge）：输出/变量 -> 输入端口 ----

function classifyNew({ variable, target, ctx }) {
  const sourceVar = typeof variable === "string" ? variable : "";
  if (!sourceVar) return { tone: MUTED, label: "" };
  if (!target || target.kind !== "port") return { tone: MUTED, label: "" };

  if (target.portKind === "outputs") {
    // 新建草稿的输出正是这样填的：普通变量没有固定方向，可绑定为输出写入者；
    // 只有改接既有连线端点时才要求输入/输出同向（由 planReconnect 判定）。
    return classifyNewOutput({ sourceVar, target, ctx });
  }
  if (target.portKind !== "inputs") {
    return { tone: INVALID, label: "只能连接到模块的输入或输出端口" };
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

  const spec = builtinLimits(node);
  if (!append) {
    if (!Number.isInteger(idx) || idx < 0 || idx >= inputs.length) {
      return { tone: INVALID, label: "目标端口下标非法或不是已有端口" };
    }
    const current = inputs[idx];
    if (current === sourceVar) {
      return { tone: MUTED, label: "该端口已连接此变量，无需改动" };
    }
    if (spec) {
      if (spec.inputs.max != null && inputs.length > spec.inputs.max) {
        return { tone: INVALID, label: `模块 "${target.module}"（${spec.label}）最多 ${spec.inputs.max} 个输入，当前已有 ${inputs.length} 个` };
      }
      if (spec.inputs.min != null && inputs.length < spec.inputs.min) {
        return {
          tone: PENDING,
          label: `模块 "${target.module}"（${spec.label}）至少需要 ${spec.inputs.min} 个输入，当前仅 ${inputs.length} 个，替换后仍待补齐`,
        };
      }
    }
    // 落到已占用输入口：新线替换旧连接（蓝色替换），形状未知/不一致则降级琥珀。
    if (!shapesKnown(ctx.shapes, sourceVar, current)) {
      return { tone: PENDING, label: "将替换该端口原有连接，形状待服务端推导确认" };
    }
    if (!shapesEqual(ctx.shapes, sourceVar, current)) {
      return { tone: PENDING, label: "将替换连接，但两端形状不一致，待服务端推导确认" };
    }
    if (spec && spec.derived) {
      return { tone: PENDING, label: "结构可替换连接，拼接/拆分的形状与轴兼容待服务端推导确认" };
    }
    return { tone: REPLACE, label: "将替换该端口的原有连接" };
  }

  // 追加（+）空位：index 必须等于该侧原端口数，与 planReconnect 的追加校验一致。
  const expectedCount = inputs.length;
  if (!Number.isInteger(idx) || idx !== expectedCount) {
    return { tone: INVALID, label: `追加端口下标非法：追加位应在第 ${expectedCount} 个端口后` };
  }
  if (spec) {
    const afterCount = inputs.length + 1;
    if (spec.inputs.max != null && afterCount > spec.inputs.max) {
      return {
        tone: INVALID,
        label: `模块 "${target.module}"（${spec.label}）最多 ${spec.inputs.max} 个输入，当前已有 ${inputs.length} 个，不能再追加`,
      };
    }
    if (spec.inputs.min != null && afterCount < spec.inputs.min) {
      return {
        tone: PENDING,
        label: `可追加该输入，但模块 "${target.module}"（${spec.label}）至少需要 ${spec.inputs.min} 个输入，追加后仍只有 ${afterCount} 个，待补齐后由服务端推导`,
      };
    }
    if (spec.derived) {
      return { tone: PENDING, label: "结构可追加连接，拼接/拆分的形状与轴兼容待服务端推导确认" };
    }
    if (spec.elementwise) {
      const after = [...inputs, sourceVar];
      if (after.some((name) => !shapeOneKnown(ctx.shapes, name))) {
        return { tone: PENDING, label: "可追加连接，输入形状待服务端推导确认" };
      }
      const first = normShape(ctx.shapes[after[0]]);
      if (after.some((name) => normShape(ctx.shapes[name]) !== first)) {
        return { tone: PENDING, label: "可追加连接，但输入形状不一致，待服务端推导确认" };
      }
    }
  }
  if (!shapeOneKnown(ctx.shapes, sourceVar)) {
    return { tone: PENDING, label: "可追加连接，形状待服务端推导确认" };
  }
  return { tone: OK, label: "可以连接到追加端口" };
}

// ---- 新连线的输出端口绑定（变量无固定方向；新建草稿的输出由此填入） ----
function classifyNewOutput({ sourceVar, target, ctx }) {
  const doc = ctx.doc;
  if (!doc) {
    return { tone: PENDING, label: "可放置，输出绑定与形状待服务端推导确认" };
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
  const inputs = Array.isArray(node.inputs) ? node.inputs : [];
  // 同模块自读：该模块已读取此变量，再把它作为输出写入会同时读写同一变量。
  if (inputs.indexOf(sourceVar) !== -1) {
    return { tone: INVALID, label: "该模块的输入已读取此变量，不能再作为同模块输出（同模块自读会形成回路）" };
  }
  const outputs = Array.isArray(node.outputs) ? node.outputs : [];
  const idx = target.index;
  const append = target.append === true;
  const spec = builtinLimits(node);

  if (!append) {
    if (!Number.isInteger(idx) || idx < 0 || idx >= outputs.length) {
      return { tone: INVALID, label: "目标输出端口下标非法或不是已有端口" };
    }
    const current = outputs[idx];
    if (current === sourceVar) {
      return { tone: MUTED, label: "该输出端口已写入此变量，无需改动" };
    }
    // 已有写者：同一变量在全层只能有一个写入者。
    const otherWriters = portUsers(doc, path, sourceVar).writers;
    if (otherWriters.length > 0) {
      return { tone: INVALID, label: `变量 "${sourceVar}" 已有写入者（模块 "${otherWriters[0]}"），不能重复写入` };
    }
    // 输出读者：换掉旧写入变量前，确认全层（含跨层可见读者）没有模块还读取它。
    // 不按展示名过滤，避免跨层定位串与同层模块名冲突而漏报。
    const readers = portUsers(doc, path, current).readers;
    if (readers.length > 0) {
      return { tone: INVALID, label: `变量 "${current}" 仍被模块 "${readers[0]}" 读取，替换该输出端口会使其失去写入者` };
    }
    if (spec) {
      if (spec.outputs.max != null && outputs.length > spec.outputs.max) {
        return { tone: INVALID, label: `模块 "${target.module}"（${spec.label}）最多 ${spec.outputs.max} 个输出，当前已有 ${outputs.length} 个` };
      }
      if (spec.outputs.min != null && outputs.length < spec.outputs.min) {
        return { tone: PENDING, label: `模块 "${target.module}"（${spec.label}）至少需要 ${spec.outputs.min} 个输出，当前仅 ${outputs.length} 个，替换后仍待补齐` };
      }
    }
    if (!shapesKnown(ctx.shapes, sourceVar, current)) {
      return { tone: PENDING, label: "将替换该输出端口的写入变量，形状待服务端推导确认" };
    }
    if (!shapesEqual(ctx.shapes, sourceVar, current)) {
      return { tone: PENDING, label: "将替换输出端口的写入变量，但两端形状不一致，待服务端推导确认" };
    }
    if (spec && spec.derived) {
      return { tone: PENDING, label: "结构可替换输出，运算形状与轴兼容待服务端推导确认" };
    }
    return { tone: REPLACE, label: `将用变量 "${sourceVar}" 替换该输出端口原有的写入变量 "${current}"` };
  }

  // 追加（+）输出空位：index 必须等于输出端口原数。
  const expected = outputs.length;
  if (!Number.isInteger(idx) || idx !== expected) {
    return { tone: INVALID, label: `追加端口下标非法：追加位应在第 ${expected} 个输出端口后` };
  }
  const existingWriters = portUsers(doc, path, sourceVar).writers;
  if (existingWriters.length > 0) {
    return { tone: INVALID, label: `变量 "${sourceVar}" 已有写入者（模块 "${existingWriters[0]}"），不能重复写入` };
  }
  if (spec) {
    const afterCount = outputs.length + 1;
    if (spec.outputs.max != null && afterCount > spec.outputs.max) {
      return {
        tone: INVALID,
        label: `模块 "${target.module}"（${spec.label}）最多 ${spec.outputs.max} 个输出，当前已有 ${outputs.length} 个，不能再追加`,
      };
    }
    if (spec.outputs.min != null && afterCount < spec.outputs.min) {
      return {
        tone: PENDING,
        label: `可追加该输出，但模块 "${target.module}"（${spec.label}）至少需要 ${spec.outputs.min} 个输出，追加后仍只有 ${afterCount} 个，待补齐后由服务端推导`,
      };
    }
  }
  if (spec && spec.derived) {
    return { tone: PENDING, label: "结构可追加输出连接，拆分/拼接的形状与轴兼容待服务端推导确认" };
  }
  if (!shapeOneKnown(ctx.shapes, sourceVar)) {
    return { tone: PENDING, label: "可追加输出连接，形状待服务端推导确认" };
  }
  return { tone: OK, label: "可以连接到该输出端口（作为新的写入者）" };
}

// ---- 从算子输出起拖：既有输出复用其绑定变量；追加输出（+）直连输入时新建本层变量 ----

function freshWireName(ctx) {
  const scope = safeScope(ctx.doc, Array.isArray(ctx.path) ? ctx.path : []);
  const used = new Set(scope && scope.variables ? Object.keys(scope.variables) : []);
  if (ctx.shapes && typeof ctx.shapes === "object") {
    for (const name of Object.keys(ctx.shapes)) used.add(name);
  }
  if (scope && scope.modules) {
    for (const node of Object.values(scope.modules)) {
      if (!node || isSubgraph(node)) continue;
      for (const kind of ["inputs", "outputs"]) {
        for (const name of Array.isArray(node[kind]) ? node[kind] : []) used.add(name);
      }
    }
  }
  let name = "__wire_new__";
  while (used.has(name)) name += "_";
  return name;
}

function classifyOutputDrag({ variable, output, target, ctx }) {
  const c = ctx || {};
  if (!output || typeof output !== "object") {
    return { tone: INVALID, label: "输出端口描述无效" };
  }
  if (output.kind !== "outputs") {
    return { tone: INVALID, label: "输出端口描述无效：只能从 outputs 起拖" };
  }
  if (typeof output.module !== "string" || !output.module) {
    return { tone: INVALID, label: "输出端口描述无效：缺少模块名" };
  }
  const index = output.index;
  const append = output.append === true;
  if (!Number.isInteger(index) || index < 0) {
    return { tone: INVALID, label: "源输出端口下标非法" };
  }
  if (!target || target.kind === "none") return { tone: MUTED, label: "" };
  if (target.kind !== "variable" && target.kind !== "port") {
    return { tone: INVALID, label: "非法目标：只能放到变量或输入端口上" };
  }

  const path = Array.isArray(c.path) ? c.path : [];
  const doc = c.doc;
  let sourceVar = typeof variable === "string" ? variable : "";
  if (doc) {
    const scope = safeScope(doc, path);
    const node = scope && scope.modules ? scope.modules[output.module] : null;
    if (!node) return { tone: INVALID, label: `当前图层不存在源模块 "${output.module}"` };
    if (isSubgraph(node)) return { tone: READONLY, label: "子图边界端口由专门的端口交互处理" };
    const outputs = Array.isArray(node.outputs) ? node.outputs : [];
    if (append) {
      if (index !== outputs.length) {
        return { tone: INVALID, label: `追加端口下标非法：追加位应在第 ${outputs.length} 个输出端口后` };
      }
      const max = builtinLimits(node)?.outputs.max;
      if (max != null && outputs.length >= max) {
        return { tone: INVALID, label: `模块 "${output.module}" 最多 ${max} 个输出，不能再追加` };
      }
      sourceVar = "";
    } else {
      if (index >= outputs.length) {
        return { tone: INVALID, label: "源输出端口下标非法或不是已有端口" };
      }
      sourceVar = outputs[index];
      if (typeof sourceVar !== "string" || !sourceVar) {
        return { tone: INVALID, label: "源输出端口未绑定变量" };
      }
    }
  } else if (!append && !sourceVar) {
    return { tone: INVALID, label: "源输出端口缺少已绑定变量" };
  }

  // 变量目标：把输出伪装成目标端口，复用“变量 -> 输出端口”的绑定规则。
  if (target.kind === "variable") {
    if (typeof target.name !== "string" || !target.name) {
      return { tone: INVALID, label: "非法目标：变量名缺失" };
    }
    return classifyNew({
      variable: target.name,
      target: { kind: "port", module: output.module, portKind: "outputs", index, append },
      ctx: c,
    });
  }

  if (typeof target.module !== "string" || !target.module) {
    return { tone: INVALID, label: "非法目标：端口缺少模块名" };
  }
  if (target.portKind !== "inputs" && target.portKind !== "outputs") {
    return { tone: INVALID, label: "只能连接到模块的输入端口或变量" };
  }
  if (doc) {
    const scope = safeScope(doc, path);
    const tnode = scope && scope.modules ? scope.modules[target.module] : null;
    if (tnode && isSubgraph(tnode)) {
      return { tone: READONLY, label: "子图边界端口由专门的端口交互处理" };
    }
  }
  if (target.portKind === "outputs") {
    const sameEnd = target.module === output.module
      && target.index === index
      && (target.append === true) === append;
    if (sameEnd) return { tone: MUTED, label: "原端口，松开不会改动" };
    return { tone: INVALID, label: "输出不能连接到输出端口，只能连到输入端口或变量" };
  }

  if (append) {
    if (target.module === output.module) {
      return { tone: INVALID, label: "不能把输出直接连回同一模块的输入（同模块自读会形成回路）" };
    }
    const verdict = classifyNew({ variable: freshWireName(c), target, ctx: c });
    if (verdict.tone === OK || verdict.tone === PENDING) {
      return { tone: verdict.tone, label: "将自动新建本层变量并连接：" + verdict.label };
    }
    return verdict;
  }
  if (!sourceVar) return { tone: INVALID, label: "源输出端口缺少已绑定变量" };
  return classifyNew({ variable: sourceVar, target, ctx: c });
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

  // 追加改接（含跨模块/同模块重排）：以 planned.doc 最终端口数和 changed 模块判定内置硬约束与推导不确定性。
  if (side === "module" && target.kind === "port" && target.append === true) {
    const appendVerdict = appendMoveVerdict({
      doc, planned, path, edge, target, drafts, shapes: ctx.shapes,
    });
    if (appendVerdict) return appendVerdict;
  }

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
  const { side, edge, variable, output, target, ctx } = input || {};
  const c = ctx || {};

  if (c.locked) return { tone: READONLY, label: "当前作用域已锁定，连线为只读" };
  if (!target || target.kind === "none") return { tone: MUTED, label: "" };
  if (target.kind === "subgraph") {
    return { tone: READONLY, label: "子图边界端口由专门的端口交互处理，不能在此改接" };
  }

  if (side === "new" || !edge) {
    const reason = output?.appendReason || target.appendReason;
    if (reason) return { tone: INVALID, label: reason };
    if (output) return classifyOutputDrag({ variable, output, target, ctx: c });
    return classifyNew({ variable, target, ctx: c });
  }
  return classifyReconnect({ side, edge, target, ctx: c });
}

/**
 * 浮层工厂。api = { svg, canvas, context, point, notify, act }（与通用扩展工厂一致）。
 * 返回 { show, clear, viewChanged, targetFromPoint }。show/clear 由 app（新连线）与 edge-ui（端点改接）调用；
 * targetFromPoint 暴露给 app 解析输出起拖的落点。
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
  let lastTarget = null;
  let marked = [];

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
    const boundary = node.closest(".subgraph-port, [data-port-derived=true]");
    if (boundary) return { kind: "subgraph", el: boundary };

    const v = node.closest(".variable[data-name]");
    if (v && (!svg || svg.contains(v))) {
      return {
        kind: "variable",
        name: v.dataset.name,
        el: v,
        chipEl: v.querySelector ? v.querySelector(".chip") : null,
      };
    }

    const p = node.closest(".port-hit[data-port-module][data-port-kind][data-port-index][data-port-append]");
    if (p && (!svg || svg.contains(p))) {
      return {
        kind: "port",
        module: p.dataset.portModule,
        portKind: p.dataset.portKind,
        index: Number(p.dataset.portIndex),
        append: p.dataset.portAppend === "true",
        appendReason: p.dataset.appendReason,
        hitEl: p,
        groupEl: p.closest(".port-group"),
        portEl: (p.closest(".port-group") && p.closest(".port-group").querySelector)
          ? p.closest(".port-group").querySelector(".port")
          : p.closest(".port"),
      };
    }
    return { kind: "none" };
  }

  function keyFor(payload, target, c) {
    const edge = payload.edge;
    const path = Array.isArray(c.path) ? c.path : [];
    const edgePart = edge ? edgeKey(path, edge) : "new:" + (payload.variable || "");
    const o = payload.output;
    const outputPart = o
      ? "|out:" + o.module + ":" + o.kind + ":" + o.index + ":" + (o.append === true)
      : "";
    let targetPart = "none";
    if (target.kind === "variable") targetPart = "v:" + target.name;
    else if (target.kind === "port") {
      targetPart = "p:" + target.module + ":" + target.portKind + ":" + target.index + ":" + target.append;
    } else if (target.kind === "subgraph") {
      targetPart = "sub";
    }
    const pathTag = JSON.stringify(path);
    const lockTag = c && c.locked ? "locked" : "open";
    return payload.side + "|" + pathTag + "|" + lockTag + "|" + edgePart + outputPart + "|" + targetPart;
  }

  // 临时描边/光晕：只写 data-wire-tone 属性，绝不改 classList/落点/业务状态。
  function dropHighlights() {
    for (const node of marked) {
      try { if (node && node.removeAttribute) node.removeAttribute("data-wire-tone"); } catch { /* noop */ }
    }
    marked = [];
    if (svg && typeof svg.querySelectorAll === "function") {
      try {
        for (const node of svg.querySelectorAll("[data-wire-tone]")) node.removeAttribute("data-wire-tone");
      } catch { /* noop */ }
    }
  }

  function mark(node, tone) {
    if (!node || !node.setAttribute) return;
    node.setAttribute("data-wire-tone", tone);
    marked.push(node);
  }

  function highlightTarget(target, tone) {
    dropHighlights();
    if (!target || target.kind === "none" || !tone) return;
    if (target.kind === "port") {
      mark(target.groupEl, tone);
      mark(target.portEl, tone);
    } else if (target.kind === "variable") {
      mark(target.el, tone);
      mark(target.chipEl, tone);
    } else if (target.kind === "subgraph") {
      mark(target.el, tone);
    }
  }

  function render(result, clientX, clientY, target) {
    const box = ensureEl();
    if (!result || !result.label) {
      dropHighlights();
      if (box) {
        box.style.display = "none";
        box.textContent = "";
      }
      return;
    }
    highlightTarget(target, result.tone);
    if (!box) return;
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
        output: p.output || null,
        target,
        ctx: c,
      });
      lastKey = key;
      lastResult = result;
    }
    lastTarget = target;
    render(result, p.clientX, p.clientY, target);
  }

  function clear() {
    lastKey = null;
    lastResult = null;
    lastPayload = null;
    lastTarget = null;
    dropHighlights();
    if (el) {
      el.style.display = "none";
      el.textContent = "";
    }
  }

  // 缩放/平移/滚动后由 edge-ui.viewChanged 或 app 调用，按最后光标位置重新夹取定位。
  function viewChanged() {
    if (el && el.style.display !== "none" && lastPayload && lastPayload.clientX != null) {
      render(lastResult, lastPayload.clientX, lastPayload.clientY, lastTarget);
    }
  }

  // 失焦彻底清理（只读监听，不拦截、不 preventDefault）。Esc/结束/切作用域由 edge-ui/app 调 clear。
  if (typeof window !== "undefined" && window.addEventListener) {
    window.addEventListener("blur", () => clear(), false);
  }

  return { show, clear, viewChanged, targetFromPoint };
}
