/**
 * Non-mutating, one-level release ("释放到上一级") of an ordinary subgraph.
 *
 * Releasing dissolves a bare subgraph scope: its direct leaf modules and nested
 * subgraphs move into the parent scope, its directly declared variables move to
 * the parent scope too, and the emptied subgraph node is removed. Only the
 * ordinary subgraph itself is dissolved; nested subgraphs stay intact.
 *
 * Names that already exist at the parent scope (or any visible ancestor) are
 * never overwritten: they receive the first free deterministic suffix `_2`,
 * `_3`, ... Names that do not conflict are kept. A private variable rename
 * rewrites only ports that really resolve to that variable, stopping at a
 * descendant scope that shadows the old name. Candidate names that would let a
 * descendant private declaration capture a rewritten port are skipped too.
 *
 * Nothing here touches the DOM or the network. The input document, bindings
 * and drafts are read only; a rejected release never mutates anything.
 */

import { bindingAt, enclosingBinding, isSubgraphLocked, originKey } from "./subgraph.mjs";

const PORT_KEYS = ["inputs", "outputs"];
const SCOPE_SEPARATOR = " › ";

/**
 * The Chinese reason this subgraph cannot be released, or "" when it can.
 * Blocking is limited to the target itself: a bound instance, an ancestor
 * binding, a binding inside its subtree, a draft inside its subtree, or extra
 * node fields that cannot be merged without losing data. Unrelated drafts or
 * bindings elsewhere in the parent scope do not block.
 */
export function releaseBlockReason(doc, path, name, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const target = inspectTarget(doc, path, name);
  if (target.reason) {
    return target.reason;
  }
  const bindings = normalizeBindings(opts.bindings);
  const lockReason = lockBlockReason(bindings, target);
  if (lockReason) {
    return lockReason;
  }
  const bindingReason = internalBindingReason(bindings, target);
  if (bindingReason) {
    return bindingReason;
  }
  const draft = firstDraftUnder(normalizeDraftKeys(opts.drafts), target.nodePath);
  if (draft !== null) {
    return "子图「" + target.name + "」的子树内仍有草稿节点「" + draft[draft.length - 1]
      + "」，请先完成连线后再释放到上一级";
  }
  return "";
}

/**
 * Plan a release without touching the input document. Throws a Chinese Error
 * when `releaseBlockReason` would report a reason. On success returns
 * `{doc, moduleNames, variableNames, items, renames}`:
 * - moduleNames / variableNames include every direct child module/subgraph and
 *   every directly declared variable, renamed or not;
 * - items selects all moved nodes and variables at the parent scope;
 * - renames lists only the changed names.
 */
export function planReleaseSubgraph(doc, path, name, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const reason = releaseBlockReason(doc, path, name, opts);
  if (reason !== "") {
    throw new Error(reason);
  }
  const target = inspectTarget(doc, path, name);
  const scopePath = [...target.path];
  const scope = target.node;
  const variableOldNames = Object.keys(scope.variables);
  const moduleOldNames = Object.keys(scope.modules);

  // Variables: avoid every name visible at the parent (own and ancestor
  // declarations plus boundary names sibling subgraphs expose by wiring),
  // every private variable of this subgraph, and any variable declared by a
  // nested scope in this subtree so a descendant shadow can never capture a
  // rewritten port. Sibling private/unused declarations are not boundary
  // names; an unnormalized original may still declare a boundary name locally.
  const visibleVariables = new Set();
  for (const ancestor of target.chain) {
    for (const variableName of Object.keys(ancestor.variables)) {
      visibleVariables.add(variableName);
    }
  }
  for (const siblingName of Object.keys(target.parent.modules)) {
    if (siblingName === name) {
      continue;
    }
    const sibling = target.parent.modules[siblingName];
    if (!isSubgraph(sibling)) {
      continue;
    }
    const boundary = exposedBoundaryNames(sibling);
    for (const variableName of boundary.inputs) {
      visibleVariables.add(variableName);
    }
    for (const variableName of boundary.outputs) {
      visibleVariables.add(variableName);
    }
  }
  const reservedVariables = new Set(visibleVariables);
  for (const oldName of variableOldNames) {
    reservedVariables.add(oldName);
  }
  const descendantVariables = subtreeDeclaredVariables(scope);
  const variableNames = new Map();
  const variableRenames = [];
  for (const oldName of variableOldNames) {
    let newName;
    if (visibleVariables.has(oldName)) {
      newName = safeVariableName(oldName, reservedVariables, descendantVariables);
    } else {
      newName = oldName;
    }
    reservedVariables.add(newName);
    variableNames.set(oldName, newName);
    if (newName !== oldName) {
      variableRenames.push({ kind: "variable", from: oldName, to: newName });
    }
  }

  // Modules/subgraphs: the released subgraph own name is freed before moving,
  // so a child with that name may reuse it. Existing siblings and unchanged
  // sibling originals are reserved.
  const parentModules = new Set(Object.keys(target.parent.modules));
  parentModules.delete(name);
  const reservedModules = new Set(parentModules);
  for (const oldName of moduleOldNames) {
    reservedModules.add(oldName);
  }
  const moduleNames = new Map();
  const moduleRenames = [];
  for (const oldName of moduleOldNames) {
    let newName;
    if (parentModules.has(oldName)) {
      newName = freshName(oldName, reservedModules);
    } else {
      newName = oldName;
    }
    reservedModules.add(newName);
    moduleNames.set(oldName, newName);
    if (newName !== oldName) {
      moduleRenames.push({
        kind: isSubgraph(scope.modules[oldName]) ? "subgraph" : "module",
        from: oldName,
        to: newName,
      });
    }
  }

  // Work only on a fresh document from here on.
  const next = cloneValue(doc);
  const nextParent = scopeAt(next, scopePath);
  const nextScope = nextParent.modules[name];

  // Rewrite every port that still resolves to a renamed private variable,
  // including ports inside nested subgraphs; a nested private declaration of
  // the old name shadows it and its whole subtree is left alone.
  for (const [oldName, newName] of variableNames) {
    if (newName !== oldName) {
      rewriteVariableReferences(nextScope, oldName, newName);
    }
  }

  for (const oldName of variableOldNames) {
    defineOwn(nextParent.variables, variableNames.get(oldName), nextScope.variables[oldName]);
  }
  const nextModules = {};
  for (const key of Object.keys(nextParent.modules)) {
    if (key === name) {
      for (const oldName of moduleOldNames) {
        defineOwn(nextModules, moduleNames.get(oldName), nextScope.modules[oldName]);
      }
    } else {
      defineOwn(nextModules, key, nextParent.modules[key]);
    }
  }
  nextParent.modules = nextModules;

  const items = [];
  for (const oldName of moduleOldNames) {
    items.push({
      kind: isSubgraph(scope.modules[oldName]) ? "subgraph" : "module",
      path: [...scopePath],
      name: moduleNames.get(oldName),
    });
  }
  for (const oldName of variableOldNames) {
    items.push({ kind: "variable", path: [...scopePath], name: variableNames.get(oldName) });
  }
  return {
    doc: next,
    moduleNames,
    variableNames,
    items,
    renames: [...moduleRenames, ...variableRenames],
  };
}

/**
 * Carry subgraph origin hints through a release plan without mutating the
 * supplied Map. Hints outside the released shell's old subtree are kept
 * verbatim. The shell's own hint, leaf-module hints under it, and stale paths
 * are dropped; hints for nested subgraphs that really moved follow the new
 * path: only the first moved segment may be renamed by plan.moduleNames, while
 * deeper segments are unchanged. A fresh Map is built so a reused shell name
 * neither inherits the old shell hint nor lets it overwrite the moved child.
 */
export function releaseOriginHints(plan, { path, name, originHints } = {}) {
  const source = originHints instanceof Map ? originHints : null;
  const result = new Map();
  if (source === null) {
    return result;
  }
  const parentPath = Array.isArray(path) ? [...path] : [];
  const shellPath = [...parentPath, name];
  const moduleNames = plan && plan.moduleNames instanceof Map ? plan.moduleNames : null;
  const nextDoc = plan && plan.doc ? plan.doc : null;
  const moved = [];
  for (const [key, hint] of source) {
    const segments = originSegments(key);
    if (segments === null || !isPrefix(shellPath, segments)) {
      result.set(key, hint);
      continue;
    }
    if (segments.length === shellPath.length || moduleNames === null) {
      continue;
    }
    const oldRootName = segments[shellPath.length];
    if (!moduleNames.has(oldRootName)) {
      continue;
    }
    const newRootName = moduleNames.get(oldRootName);
    if (typeof newRootName !== "string" || newRootName === "") {
      continue;
    }
    const nextSegments = [...parentPath, newRootName, ...segments.slice(shellPath.length + 1)];
    if (!subgraphAtPath(nextDoc, nextSegments)) {
      continue;
    }
    const nextKey = originKey(
      nextSegments.slice(0, -1),
      nextSegments[nextSegments.length - 1],
    );
    moved.push([nextKey, hint]);
  }
  for (const [key, hint] of moved) {
    result.set(key, hint);
  }
  return result;
}

function originSegments(key) {
  if (typeof key !== "string") {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(key);
  } catch {
    return null;
  }
  return isValidPath(parsed) ? parsed : null;
}

function subgraphAtPath(doc, segments) {
  if (!isScope(doc) || !isValidPath(segments)) {
    return false;
  }
  let scope = doc;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index];
    if (!Object.hasOwn(scope.modules, segment)) {
      return false;
    }
    const child = scope.modules[segment];
    if (!isSubgraph(child)) {
      return false;
    }
    scope = child;
  }
  const leafName = segments[segments.length - 1];
  if (!Object.hasOwn(scope.modules, leafName)) {
    return false;
  }
  return isSubgraph(scope.modules[leafName]);
}

// --- validation and inspection --------------------------------------------

function inspectTarget(doc, path, name) {
  if (!isScope(doc)) {
    return { reason: "文档根不是作用域，无法释放子图" };
  }
  if (!isValidPath(path)) {
    return { reason: "作用域路径不合法，无法释放子图" };
  }
  if (typeof name !== "string" || name.trim() === "") {
    return { reason: "子图名称必须是非空字符串" };
  }
  const chain = [doc];
  let parent = doc;
  for (const segment of path) {
    if (!Object.hasOwn(parent.modules, segment)) {
      return { reason: "作用域「" + label(path) + "」不存在，无法释放子图" };
    }
    const child = parent.modules[segment];
    if (!isScope(child)) {
      return { reason: "作用域「" + label(path) + "」不存在或不是作用域，无法释放子图" };
    }
    chain.push(child);
    parent = child;
  }
  if (!Object.hasOwn(parent.modules, name)) {
    return { reason: "子图「" + name + "」不存在" };
  }
  const node = parent.modules[name];
  if (!isSubgraph(node)) {
    return { reason: "节点「" + name + "」不是普通子图，只有普通子图可以释放到上一级" };
  }
  const extraFields = Object.keys(node).filter((key) => key !== "variables" && key !== "modules");
  if (extraFields.length > 0) {
    return {
      reason: "子图「" + name + "」含有无法无损合并的字段：" + extraFields.join("、") + "，不能释放",
    };
  }
  return {
    reason: "",
    chain,
    parent,
    node,
    path: [...path],
    name,
    nodePath: [...path, name],
  };
}

function lockBlockReason(bindings, target) {
  if (!isSubgraphLocked(bindings, target.path, target.name)) {
    return "";
  }
  if (bindingAt(bindings, target.path, target.name)) {
    return "子图「" + target.name + "」是已绑定共享模块的实例（被锁定），不能释放到上一级";
  }
  const holder = enclosingBinding(bindings, target.nodePath, { strict: true });
  const holderName = holder && typeof holder.name === "string" ? holder.name : "";
  return "子图「" + target.name + "」位于已锁定的共享子图"
    + (holderName ? "「" + holderName + "」" : "") + "内，不能释放到上一级";
}

function internalBindingReason(bindings, target) {
  for (const binding of bindings) {
    const root = bindingRoot(binding);
    if (root === null || root.length <= target.nodePath.length) {
      continue;
    }
    if (!isPrefix(target.nodePath, root)) {
      continue;
    }
    const innermost = root[root.length - 1];
    const innerScope = root.slice(target.nodePath.length, -1);
    const where = innerScope.length > 0 ? "（" + innerScope.join(SCOPE_SEPARATOR) + "）" : "";
    return "子图「" + target.name + "」内部包含已绑定的节点「" + innermost + "」" + where
      + "，被锁定不能释放到上一级";
  }
  return "";
}

// --- naming ----------------------------------------------------------------

/** First free `base_2`, `base_3`, ... not present in `occupied`. */
function freshName(base, occupied) {
  let counter = 2;
  while (occupied.has(base + "_" + counter)) {
    counter += 1;
  }
  return base + "_" + counter;
}

/**
 * Pick the first free suffix not occupied at the parent or declared below.
 * Nested scopes are included so a descendant shadow can never capture a port.
 * Occupied names are visible parent/ancestor/sibling-boundary names, direct originals, and chosen names.
 */
function safeVariableName(oldName, occupied, descendantVariables) {
  let counter = 2;
  while (true) {
    const candidate = oldName + "_" + counter;
    if (!occupied.has(candidate) && !descendantVariables.has(candidate)) {
      return candidate;
    }
    counter += 1;
  }
}

/** Every variable declared by a nested subgraph scope in this subtree. */
function subtreeDeclaredVariables(scope) {
  const names = new Set();
  for (const key of Object.keys(scope.modules)) {
    const node = scope.modules[key];
    if (!isSubgraph(node)) {
      continue;
    }
    for (const variableName of Object.keys(node.variables)) {
      names.add(variableName);
    }
    for (const variableName of subtreeDeclaredVariables(node)) {
      names.add(variableName);
    }
  }
  return names;
}

/**
 * Variable names a subgraph exposes to its parent by wiring, mirroring
 * graph.py: inputs are names read inside but never written inside; outputs are
 * names written inside but never read inside. Names both read and written,
 * and declarations never wired, stay private. Each nested layer is projected
 * before it is added to its parent. Declarations are ignored: an unnormalized
 * original may still declare a boundary name locally inside the child.
 */
function exposedBoundaryNames(scope) {
  const reads = new Set();
  const writes = new Set();
  for (const key of Object.keys(scope.modules)) {
    const node = scope.modules[key];
    if (isSubgraph(node)) {
      const boundary = exposedBoundaryNames(node);
      for (const variableName of boundary.inputs) {
        reads.add(variableName);
      }
      for (const variableName of boundary.outputs) {
        writes.add(variableName);
      }
      continue;
    }
    for (const kind of PORT_KEYS) {
      const ports = node[kind];
      if (!Array.isArray(ports)) {
        continue;
      }
      for (const port of ports) {
        if (typeof port !== "string") {
          continue;
        }
        if (kind === "inputs") {
          reads.add(port);
        } else {
          writes.add(port);
        }
      }
    }
  }
  const inputs = new Set();
  const outputs = new Set();
  for (const variableName of reads) {
    if (!writes.has(variableName)) {
      inputs.add(variableName);
    }
  }
  for (const variableName of writes) {
    if (!reads.has(variableName)) {
      outputs.add(variableName);
    }
  }
  return { inputs, outputs };
}

/** Rewrite oldName ports in scope, skipping a subtree shadowing oldName. */
function rewriteVariableReferences(scope, oldName, newName) {
  for (const key of Object.keys(scope.modules)) {
    const node = scope.modules[key];
    if (isSubgraph(node)) {
      if (Object.hasOwn(node.variables, oldName)) {
        continue;
      }
      rewriteVariableReferences(node, oldName, newName);
      continue;
    }
    for (const kind of PORT_KEYS) {
      const ports = node[kind];
      if (!Array.isArray(ports)) {
        continue;
      }
      for (let index = 0; index < ports.length; index += 1) {
        if (ports[index] === oldName) {
          ports[index] = newName;
        }
      }
    }
  }
}

// --- bindings and drafts ---------------------------------------------------

function normalizeBindings(bindings) {
  return Array.isArray(bindings) ? bindings : [];
}

function bindingRoot(binding) {
  if (!isPlainObject(binding) || typeof binding.name !== "string" || binding.name === "") {
    return null;
  }
  const rawPath = Object.hasOwn(binding, "path") ? binding.path : undefined;
  const bindingPath = rawPath === undefined ? [] : rawPath;
  if (!isValidPath(bindingPath)) {
    return null;
  }
  return [...bindingPath, binding.name];
}

function normalizeDraftKeys(drafts) {
  const raw = drafts instanceof Set ? [...drafts] : Array.isArray(drafts) ? drafts : [];
  return raw.filter((key) => typeof key === "string");
}

function draftSegments(key) {
  let segments;
  try {
    segments = JSON.parse(key);
  } catch {
    return null;
  }
  return isValidPath(segments) ? segments : null;
}

/** First draft path equal to or under the released subtree, else null. */
function firstDraftUnder(keys, rootPath) {
  for (const key of keys) {
    const segments = draftSegments(key);
    if (segments !== null && segments.length >= rootPath.length && isPrefix(rootPath, segments)) {
      return segments;
    }
  }
  return null;
}

// --- clones and paths ------------------------------------------------------

function scopeAt(doc, path) {
  let scope = doc;
  for (const segment of path) {
    scope = scope.modules[segment];
  }
  return scope;
}

function cloneValue(value) {
  if (Array.isArray(value)) {
    return value.map((item) => cloneValue(item));
  }
  if (value !== null && typeof value === "object") {
    const copy = {};
    for (const key of Object.keys(value)) {
      defineOwn(copy, key, cloneValue(value[key]));
    }
    return copy;
  }
  return value;
}

function defineOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return target;
}

// --- shared predicates -----------------------------------------------------

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isScope(node) {
  return isPlainObject(node) && isPlainObject(node.variables) && isPlainObject(node.modules);
}

function isSubgraph(node) {
  return isScope(node) && !Object.hasOwn(node, "op");
}

function isValidPath(segments) {
  return Array.isArray(segments)
    && segments.every((segment) => typeof segment === "string" && segment.length > 0);
}

function isPrefix(prefix, full) {
  return prefix.length <= full.length
    && prefix.every((segment, index) => segment === full[index]);
}

function label(path) {
  return ["top", ...path].join(SCOPE_SEPARATOR);
}