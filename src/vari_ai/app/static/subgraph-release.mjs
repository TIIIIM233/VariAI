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
  // Direct params/axis references are resolved when the shell is removed.
  // Refuse bad or cross-layer references before anything could be rewritten.
  try {
    parameterBindingsForRelease(target);
  } catch (error) {
    return error && typeof error.message === "string" ? error.message : String(error);
  }
  return embeddedReleaseBlockReason(target);
}

const EMBEDDED_VARIABLE_FIELDS = ["dtype", "shape", "description", "embedded"];

/**
 * Lossless gates for dissolving a released shell's direct embedded input
 * declarations into its parent. Embedded markers are published library
 * identity, not ordinary wiring: moving one into a nested (non-root) parent
 * would expose it as a new external input port of that parent module, and a
 * malformed marker, a duplicated stable key or an unknown declaration field
 * cannot be migrated without dropping or guessing data. Returns a Chinese
 * reason string, or "" when the direct embedded declarations may become
 * ordinary parent variables (the root/top-level ungroup case). Read-only.
 */
function embeddedReleaseBlockReason(target) {
  const shell = target && target.node;
  const parentPath = target && Array.isArray(target.path) ? target.path : [];
  const shellName = target && typeof target.name === "string" ? target.name : "";
  const directVariables = isPlainObject(shell) && isPlainObject(shell.variables) ? shell.variables : {};
  const embeddedActualNames = [];
  const seenKeys = new Map();
  for (const actualName of Object.keys(directVariables)) {
    const body = directVariables[actualName];
    if (!isPlainObject(body) || !Object.hasOwn(body, "embedded")) {
      continue;
    }
    embeddedActualNames.push(actualName);
    const marker = body.embedded;
    if (typeof marker !== "string" || marker.trim() === "") {
      return "子图「" + shellName + "」的内嵌声明不合法：变量「" + actualName
        + "」的 embedded 必须是非空字符串稳定标识，无法无损迁移，不能释放到上一级";
    }
    const unknownFields = Object.keys(body)
      .filter((key) => !EMBEDDED_VARIABLE_FIELDS.includes(key));
    if (unknownFields.length > 0) {
      return "子图「" + shellName + "」的内嵌变量「" + actualName
        + "」含有无法无损迁移的字段「" + unknownFields.join("、")
        + "」：释放为普通变量只保留 dtype、shape、description 并移除直属 embedded 标识，"
        + "未知字段不能自动处理，不能释放到上一级";
    }
    if (seenKeys.has(marker)) {
      return "子图「" + shellName + "」的内嵌稳定标识「" + marker + "」被变量「"
        + seenKeys.get(marker) + "」和「" + actualName
        + "」重复标记，同一作用域内标识必须唯一，无法无损迁移，不能释放到上一级";
    }
    seenKeys.set(marker, actualName);
  }
  if (parentPath.length > 0 && embeddedActualNames.length > 0) {
    return "子图「" + shellName + "」含有直属内嵌变量（" + embeddedActualNames.join("、")
      + "），释放到非根父作用域会把内嵌输入暴露为该父层的对外输入端口、改变上层模块接口，"
      + "无法无损迁移，不能释放到上一级；请在最外层解除该组合，或先移除内嵌标记";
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
  // Resolve the removed layer's direct parameter references before cloning
  // anything; a bad reference throws and the input document stays untouched.
  const paramBindings = parameterBindingsForRelease(target);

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

  // Rewrite the direct children's params/axis references to the values the
  // removed layer supplied (literal override, parent reference or default).
  // Descendants are deliberately not visited: their own direct parent stays
  // intact, so a same-named parameter never leaks across layers.
  rewriteReleaseParamReferences(nextScope, paramBindings);

  // Rewrite every port that still resolves to a renamed private variable,
  // including ports inside nested subgraphs; a nested private declaration of
  // the old name shadows it and its whole subtree is left alone.
  for (const [oldName, newName] of variableNames) {
    if (newName !== oldName) {
      rewriteVariableReferences(nextScope, oldName, newName);
    }
  }

  for (const oldName of variableOldNames) {
    const movedBody = nextScope.variables[oldName];
    // Dissolving this shell turns its direct embedded input declarations into
    // ordinary parent variables: drop the stable library marker at this layer
    // only. Nested subgraph declarations move with their own nodes and keep
    // their markers; releaseBlockReason already refused anything non-lossless.
    if (isPlainObject(movedBody) && Object.hasOwn(movedBody, "embedded")) {
      delete movedBody.embedded;
    }
    defineOwn(nextParent.variables, variableNames.get(oldName), movedBody);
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
  // beta.3 scope metadata is understood: paramDefs/params are dissolved by
  // substituting direct references, and an empty description carries nothing.
  // Unknown fields and a non-empty description still have no lossless target.
  const knownFields = ["variables", "modules", "description", "paramDefs", "params"];
  const lossyFields = Object.keys(node).filter((key) => !knownFields.includes(key));
  if (Object.hasOwn(node, "description") && node.description !== "") {
    lossyFields.push("description");
  }
  if (lossyFields.length > 0) {
    return {
      reason: "子图「" + name + "」含有无法无损合并的字段：" + lossyFields.join("、") + "，不能释放",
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

// --- parameter references --------------------------------------------------

/** The parameter name of an exact {"$param": name} reference, else null. */
function exactParamRefName(value) {
  if (!isPlainObject(value)) {
    return null;
  }
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== "$param") {
    return null;
  }
  const name = value.$param;
  return typeof name === "string" && name !== "" ? name : null;
}

/**
 * Validate every direct params/axis reference that would change meaning when
 * this shell is removed, and return the substitution for each referenced shell
 * parameter.  Bindings are read-only: the document is never mutated here.
 *
 * A shell parameter becomes one of:
 * - its literal instance override (copied as-is, including 0/false/"");
 * - {"$param": parentKey} when the shell itself forwarded a parent parameter;
 * - the definition default literal when no instance value was written.
 * Missing declarations, required values without a value/default, malformed
 * references and parent references that are not declared and resolvable in the
 * direct parent are all rejected before any rewrite happens.
 */
function parameterBindingsForRelease(target) {
  const shell = target.node;
  if (Object.hasOwn(shell, "paramDefs") && !isPlainObject(shell.paramDefs)) {
    throw new Error("子图「" + target.name + "」的 paramDefs 必须是对象");
  }
  if (Object.hasOwn(shell, "params") && !isPlainObject(shell.params)) {
    throw new Error("子图「" + target.name + "」的 params 必须是对象");
  }
  const defs = isPlainObject(shell.paramDefs) ? shell.paramDefs : {};
  const rawParams = isPlainObject(shell.params) ? shell.params : {};
  const hasParentScope = target.path.length > 0;
  const parentScope = target.parent;
  if (hasParentScope && Object.hasOwn(parentScope, "paramDefs") && !isPlainObject(parentScope.paramDefs)) {
    throw new Error("父作用域「" + label(target.path) + "」的 paramDefs 必须是对象");
  }
  if (hasParentScope && Object.hasOwn(parentScope, "params") && !isPlainObject(parentScope.params)) {
    throw new Error("父作用域「" + label(target.path) + "」的 params 必须是对象");
  }
  const parentDefs = hasParentScope && isPlainObject(parentScope.paramDefs) ? parentScope.paramDefs : null;
  const parentParams = hasParentScope && isPlainObject(parentScope.params) ? parentScope.params : {};
  const bindings = new Map();

  function resolveShellParam(key) {
    if (bindings.has(key)) {
      return bindings.get(key);
    }
    if (!Object.hasOwn(defs, key)) {
      throw new Error("参数引用「" + key + "」不在子图「" + target.name + "」的 paramDefs 中，不能释放");
    }
    const def = defs[key];
    let binding;
    if (Object.hasOwn(rawParams, key)) {
      const raw = rawParams[key];
      if (raw === null || raw === undefined) {
        throw new Error("子图「" + target.name + "」的参数「" + key + "」不能为 null");
      }
      if (isPlainObject(raw)) {
        const parentKey = exactParamRefName(raw);
        if (parentKey === null) {
          throw new Error("子图「" + target.name + "」的参数「" + key + "」引用不合法：必须是 {\"$param\": 参数名}");
        }
        let parentOk = parentDefs !== null && Object.hasOwn(parentDefs, parentKey);
        if (parentOk) {
          if (Object.hasOwn(parentParams, parentKey)) {
            parentOk = parentParams[parentKey] !== null && parentParams[parentKey] !== undefined;
          } else {
            const parentDef = parentDefs[parentKey];
            parentOk = isPlainObject(parentDef) && Object.hasOwn(parentDef, "default");
          }
        }
        if (!parentOk) {
          throw new Error("子图「" + target.name + "」的参数「" + key + "」引用了父级未声明或无值的参数「" + parentKey
            + "」：不可越级引用，也不能释放为坏引用");
        }
        binding = { kind: "ref", name: parentKey };
      } else {
        binding = { kind: "literal", value: cloneValue(raw) };
      }
    } else if (isPlainObject(def) && Object.hasOwn(def, "default")) {
      binding = { kind: "literal", value: cloneValue(def.default) };
    } else {
      throw new Error("子图「" + target.name + "」的参数「" + key + "」没有实例值也没有默认值，无法代入直系引用");
    }
    bindings.set(key, binding);
    return binding;
  }

  // Validate the shell's own instance params even when no child references
  // them: the shell is about to disappear, so a malformed or unresolvable
  // reference must not be silently dropped (nor allowed to skip a level).
  for (const key of Object.keys(rawParams)) {
    if (!Object.hasOwn(defs, key)) {
      throw new Error("子图「" + target.name + "」的参数「" + key + "」不在 paramDefs 中，不能释放");
    }
    const raw = rawParams[key];
    if (raw === null || raw === undefined) {
      throw new Error("子图「" + target.name + "」的参数「" + key + "」不能为 null");
    }
    if (isPlainObject(raw)) {
      resolveShellParam(key);
    }
  }
  for (const key of Object.keys(defs)) {
    if (Object.hasOwn(rawParams, key)) {
      continue;
    }
    const def = defs[key];
    if (!(isPlainObject(def) && Object.hasOwn(def, "default"))) {
      throw new Error("子图「" + target.name + "」的参数「" + key + "」缺少必填参数值且没有默认值，不能释放");
    }
  }

  function scanParams(raw, where) {
    if (!isPlainObject(raw)) {
      throw new Error(where + " 的 params 必须是对象");
    }
    for (const paramKey of Object.keys(raw)) {
      const value = raw[paramKey];
      if (value === null || value === undefined) {
        throw new Error(where + " 的参数「" + paramKey + "」不能为 null");
      }
      if (!isPlainObject(value)) {
        continue;
      }
      const refName = exactParamRefName(value);
      if (refName === null) {
        throw new Error(where + " 的参数「" + paramKey + "」引用不合法：必须是 {\"$param\": 参数名}");
      }
      resolveShellParam(refName);
    }
  }

  for (const [childName, child] of Object.entries(shell.modules)) {
    if (!isPlainObject(child)) {
      continue;
    }
    if (isSubgraph(child)) {
      if (Object.hasOwn(child, "params")) {
        scanParams(child.params, "子图「" + childName + "」");
      }
      continue;
    }
    const where = "模块「" + childName + "」";
    if (Object.hasOwn(child, "params")) {
      scanParams(child.params, where);
    }
    if (isPlainObject(child.axis)) {
      const refName = exactParamRefName(child.axis);
      if (refName === null) {
        throw new Error(where + " 的 axis 引用不合法：必须是 {\"$param\": 参数名}");
      }
      resolveShellParam(refName);
    }
  }
  return bindings;
}

/**
 * Apply pre-validated bindings to the direct children of the cloned shell.
 * Only the shell's direct children change: nested scopes keep referencing
 * their own direct parent, so nothing is rewritten across layers.
 */
function rewriteReleaseParamReferences(scope, bindings) {
  function replacement(value, where) {
    const refName = exactParamRefName(value);
    if (refName === null) {
      throw new Error(where + " 的引用不合法：必须是 {\"$param\": 参数名}");
    }
    const binding = bindings.get(refName);
    if (binding === undefined) {
      throw new Error(where + " 引用的参数「" + refName + "」没有可代入的值");
    }
    return binding.kind === "ref"
      ? { $param: binding.name }
      : cloneValue(binding.value);
  }
  function rewriteParams(params, where) {
    for (const paramKey of Object.keys(params)) {
      if (isPlainObject(params[paramKey])) {
        defineOwn(params, paramKey, replacement(params[paramKey], where + " 的参数「" + paramKey + "」"));
      }
    }
  }
  for (const [childName, child] of Object.entries(scope.modules)) {
    if (!isPlainObject(child)) {
      continue;
    }
    if (isSubgraph(child)) {
      if (isPlainObject(child.params)) {
        rewriteParams(child.params, "子图「" + childName + "」");
      }
      continue;
    }
    const where = "模块「" + childName + "」";
    if (isPlainObject(child.params)) {
      rewriteParams(child.params, where);
    }
    if (isPlainObject(child.axis)) {
      defineOwn(child, "axis", replacement(child.axis, where + " 的 axis"));
    }
  }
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
  // Embedded input declarations are internal library parameters, not external
  // ports: exclude this scope's own embedded actual names from the boundary it
  // exposes to its parent, mirroring layout.subgraphBoundary. A renamed embedded
  // variable is keyed here by its actual local name (ports use that name); the
  // stable embedded value is library identity only. Nested embedded names were
  // already removed when each child boundary was recursively projected.
  if (isPlainObject(scope.variables)) {
    for (const actualName of Object.keys(scope.variables)) {
      const body = scope.variables[actualName];
      if (isPlainObject(body) && typeof body.embedded === "string" && body.embedded !== "") {
        inputs.delete(actualName);
      }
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