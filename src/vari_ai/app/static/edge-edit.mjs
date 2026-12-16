/**
 * Pure edge-key, atomic endpoint reconnect and stale edge-style pruning.
 *
 * An edge descriptor E = { module, kind, index, variable } identifies one module
 * port in the currently viewed subgraph layer (`path` is that scope path array).
 * Every operation is non-mutating on the input document: planReconnect deep-clones
 * first, applies setPort/removePort to the clone, and only returns that clone on
 * success; any thrown error leaves the original document, edge, drop and drafts
 * untouched. The server remains the final validator of legality; these checks only
 * conservatively refuse unsafe local edits. No DOM, no app import.
 */

import { getScope, isSubgraph, setPort, removePort } from "./doc.mjs";

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

/** Frozen style-map key: JSON.stringify([path, module, kind, index, variable]). */
export function edgeKey(path, edge) {
  return JSON.stringify([path, edge.module, edge.kind, edge.index, edge.variable]);
}

/** Resolve and precisely validate the dragged edge against the current layer. */
function resolveSource(doc, path, edge) {
  const scope = getScope(doc, path);
  if (!isPlainObject(edge)) {
    throw new Error("连线信息无效：缺少端口描述");
  }
  const { module: moduleName, kind, index, variable } = edge;
  if (typeof moduleName !== "string" || moduleName.trim() === "") {
    throw new Error("连线缺少模块名");
  }
  if (kind !== "inputs" && kind !== "outputs") {
    throw new Error("端口方向必须是 inputs 或 outputs");
  }
  if (!Number.isInteger(index) || index < 0) {
    throw new Error("端口下标非法");
  }
  if (typeof variable !== "string" || variable.trim() === "") {
    throw new Error("连线缺少变量名");
  }
  if (!Object.prototype.hasOwnProperty.call(scope.modules, moduleName)) {
    throw new Error(`当前图层不存在模块 "${moduleName}"，不能跨图层重接`);
  }
  const node = scope.modules[moduleName];
  if (isSubgraph(node)) {
    throw new Error("子图边界端口由专门的端口交互处理，不能在此重接");
  }
  const ports = node[kind];
  if (!Array.isArray(ports)) {
    throw new Error(`模块 "${moduleName}" 没有 ${kind} 端口`);
  }
  if (index >= ports.length) {
    throw new Error(`模块 "${moduleName}" 的 ${kind} 端口下标 ${index} 越界`);
  }
  // Precise match of old variable, index and layer: a stale descriptor must not
  // rebind a different wire (duplicate inputs share a variable but not an index).
  if (ports[index] !== variable) {
    throw new Error("连线已变化或端口不匹配，请重新选择要重接的端点");
  }
  return { scope, node, moduleName, kind, index, variable, ports };
}

/** Validate the module-side drop target and enforce same-direction / no-subgraph. */
function resolveTarget(scope, drop, edgeKind) {
  const m1 = drop.module;
  const k1 = drop.kind;
  if (typeof m1 !== "string" || m1.trim() === "") {
    throw new Error("放置目标缺少模块名");
  }
  if (k1 !== edgeKind) {
    throw new Error("只能拖到同向端口：输入接输入、输出接输出（端口方向不匹配）");
  }
  if (!Object.prototype.hasOwnProperty.call(scope.modules, m1)) {
    throw new Error(`当前图层不存在目标模块 "${m1}"，不能跨图层放置`);
  }
  const node1 = scope.modules[m1];
  if (isSubgraph(node1)) {
    throw new Error("不能放到子图边界端口，子图端口由专门的端口交互处理");
  }
  return { m1, k1, node1 };
}

/** Leaf-module names in this scope whose inputs read `variable` (excluding one module). */
function readersOf(scope, variable, excludeModule) {
  const names = [];
  for (const [name, node] of Object.entries(scope.modules)) {
    if (name === excludeModule || isSubgraph(node)) continue;
    const inputs = Array.isArray(node.inputs) ? node.inputs : [];
    if (inputs.includes(variable)) names.push(name);
  }
  return names;
}

/** Every leaf-module output port currently writing `variable`, as {module,index}. */
function writersOf(scope, variable) {
  const hits = [];
  for (const [name, node] of Object.entries(scope.modules)) {
    if (isSubgraph(node)) continue;
    const outputs = Array.isArray(node.outputs) ? node.outputs : [];
    outputs.forEach((value, index) => {
      if (value === variable) hits.push({ module: name, index });
    });
  }
  return hits;
}

/**
 * Atomically reconnect one edge. Returns null when nothing changes, otherwise
 * { doc, edge, changed } where `edge` is the new descriptor for style migration
 * and `changed` lists affected module names. Throws a located Chinese Error on
 * any unsafe or invalid request without touching the input document.
 */
export function planReconnect(doc, path, edge, drop, drafts) {
  const src = resolveSource(doc, path, edge);
  const { moduleName: m0, kind: k0, index: i0, variable: v0 } = src;
  const scope = src.scope;

  if (!isPlainObject(drop)) {
    throw new Error("缺少放置目标");
  }

  const draftSet = drafts instanceof Set
    ? drafts
    : new Set(Array.isArray(drafts) ? drafts : []);
  const isDraft = (name) => draftSet.has(JSON.stringify([...path, name]));

  // --- Variable-end reconnect: drop = { variable } (same module port) ----------
  if (typeof drop.variable === "string") {
    const vnew = drop.variable;
    if (vnew.trim() === "") {
      throw new Error("新变量名不能为空");
    }
    if (vnew === v0) {
      return null; // same source, no change
    }

    if (k0 === "outputs") {
      // Moving a writer off v0 while readers still use it would orphan those readers.
      const readers = readersOf(scope, v0, m0);
      if (readers.length > 0) {
        const list = readers.map((n) => `"${n}"`).join("、");
        throw new Error(`变量 "${v0}" 仍被模块 ${list} 读取，不能改接输出端口`);
      }
      // Cross-module duplicate writer: setPort only checks within one module.
      const otherWriters = writersOf(scope, vnew)
        .filter((w) => !(w.module === m0 && w.index === i0));
      if (otherWriters.length > 0) {
        throw new Error(`变量 "${vnew}" 已有写入者，不能重复写入`);
      }
    }

    const next = cloneJson(doc);
    setPort(next, path, m0, k0, i0, vnew);
    return {
      doc: next,
      edge: { module: m0, kind: k0, index: i0, variable: vnew },
      changed: [m0],
    };
  }

  // --- Module-end reconnect: drop = { module, kind, index, append } -------------
  if (typeof drop.module === "string") {
    const { m1, k1, node1 } = resolveTarget(scope, drop, k0);
    const append = drop.append === true;

    // Draft/formal boundary: never split one cross-module change across the
    // local-draft / saved-formal divide or migrate between multiple drafts.
    if (m0 !== m1) {
      const d0 = isDraft(m0);
      const d1 = isDraft(m1);
      if (d0 && d1) {
        throw new Error("不能在多个草稿模块之间跨模块迁移连线，请先完成草稿或改为同模块编辑");
      }
      if (d0 !== d1) {
        throw new Error("不能在草稿模块与正式模块之间跨模块迁移连线，请先完成或保存草稿");
      }
    }

    if (!append) {
      // Drop on an existing occupied port: exchange the two port variables.
      const list = scope.modules[m1][k1];
      const i1 = drop.index;
      if (!Array.isArray(list) || !Number.isInteger(i1) || i1 < 0 || i1 >= list.length) {
        throw new Error("目标端口下标非法或不是已有端口");
      }
      const v1 = list[i1];

      if (m1 === m0 && k1 === k0 && i1 === i0) {
        return null; // dropped back onto the exact same port
      }
      if (v1 === v0) {
        return null; // exchanging equal variables changes nothing (duplicate inputs)
      }

      if (k0 === "outputs") {
        // The swap transfers each writer 1:1; refuse if either variable has an extra
        // writer that would coexist with the transferred one (duplicate write / 抢写).
        const extraV0 = writersOf(scope, v0)
          .filter((w) => !(w.module === m0 && w.index === i0));
        if (extraV0.length > 0) {
          throw new Error(`变量 "${v0}" 存在其他写入者，交换会造成重复写，已保守拒绝`);
        }
        const extraV1 = writersOf(scope, v1)
          .filter((w) => !(w.module === m1 && w.index === i1));
        if (extraV1.length > 0) {
          throw new Error(`变量 "${v1}" 存在其他写入者，交换会造成重复写，已保守拒绝`);
        }
      }

      const next = cloneJson(doc);
      if (m0 === m1) {
        // Same port array: one atomic in-place exchange on the clone. Sequential
        // setPort calls would see a transient duplicate for unique outputs, so the
        // exchange is done directly after all validation.
        const arr = getScope(next, path).modules[m0][k0];
        const tmp = arr[i0];
        arr[i0] = arr[i1];
        arr[i1] = tmp;
      } else {
        setPort(next, path, m0, k0, i0, v1);
        setPort(next, path, m1, k1, i1, v0);
      }
      return {
        doc: next,
        edge: { module: m1, kind: k1, index: i1, variable: v0 },
        changed: [...new Set([m0, m1])],
      };
    }

    // Append (+) drop. The "+" hotspot reports the target side original port count
    // as its index; reject malformed or inconsistent append indices before any
    // removal (non-integer, negative, or not equal to that original count). For a
    // same-module append node1/k1 is the source list itself, so this count is read
    // from the original node before removePort shifts indices.
    const appendOriginals = Array.isArray(node1[k1]) ? node1[k1] : [];
    const originalCount = appendOriginals.length;
    const rawAppendIndex = drop.index;
    if (
      !Number.isInteger(rawAppendIndex)
      || rawAppendIndex < 0
      || rawAppendIndex !== originalCount
    ) {
      throw new Error(`追加端口下标非法：append 下标必须等于该侧原有端口数 ${originalCount}`);
    }

    // A net-zero self move (the source is already the last port) changes nothing.
    if (m1 === m0 && k1 === k0 && i0 === src.ports.length - 1) {
      return null;
    }

    if (k0 === "outputs") {
      const extra = writersOf(scope, v0)
        .filter((w) => !(w.module === m0 && w.index === i0));
      if (extra.length > 0) {
        throw new Error(`变量 "${v0}" 存在其他写入者，迁移会造成重复写，已保守拒绝`);
      }
    }

    const next = cloneJson(doc);
    // removePort enforces output reader protection (throws while readers exist) and
    // splices the source index; indices after it shift down.
    removePort(next, path, m0, k0, i0);
    const targetNode = getScope(next, path).modules[m1];
    const targetList = Array.isArray(targetNode[k1]) ? targetNode[k1] : [];
    const appendIndex = targetList.length;
    setPort(next, path, m1, k1, appendIndex, v0);
    const newIndex = getScope(next, path).modules[m1][k1].length - 1;

    return {
      doc: next,
      edge: { module: m1, kind: k1, index: newIndex, variable: v0 },
      changed: [...new Set([m0, m1])],
    };
  }

  throw new Error("无法识别的放置目标：需要 {variable} 或 {module, kind, index, append}");
}

/**
 * Return a new Map containing only edge-style entries whose ports still exist in
 * the document. Keys carry their own scope path, so valid styles in every layer are
 * kept and other layers are never dropped. The input Map is never mutated.
 */
export function pruneEdgeStyles(styles, doc) {
  const result = new Map();
  const entries = styles instanceof Map
    ? styles.entries()
    : Array.isArray(styles) ? styles : [];
  for (const [key, style] of entries) {
    if (edgeKeyStillExists(key, doc)) {
      result.set(key, style);
    }
  }
  return result;
}

function edgeKeyStillExists(key, doc) {
  if (typeof key !== "string") return false;
  let parsed;
  try {
    parsed = JSON.parse(key);
  } catch {
    return false;
  }
  if (!Array.isArray(parsed) || parsed.length !== 5) return false;
  const [path, moduleName, kind, index, variable] = parsed;
  if (!Array.isArray(path)) return false;
  if (typeof moduleName !== "string" || moduleName === "") return false;
  if (kind !== "inputs" && kind !== "outputs") return false;
  if (!Number.isInteger(index) || index < 0) return false;
  if (typeof variable !== "string" || variable === "") return false;

  let scope;
  try {
    scope = getScope(doc, path);
  } catch {
    return false; // deleted scope path: orphaned layer
  }
  if (!scope || !isPlainObject(scope.modules)) return false;
  if (!Object.prototype.hasOwnProperty.call(scope.modules, moduleName)) return false;
  const node = scope.modules[moduleName];
  // Derived subgraph boundary ports are owned by the dedicated port-context
  // interaction and are not stored as leaf port arrays; never prune their styles.
  if (isSubgraph(node)) return true;
  const ports = node[kind];
  if (!Array.isArray(ports)) return false;
  if (index >= ports.length) return false;
  return ports[index] === variable;
}
