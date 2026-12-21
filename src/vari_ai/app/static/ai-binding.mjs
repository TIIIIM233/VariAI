/**
 * ai-binding.mjs — pure, DOM-free validation for bound composite-module
 * instances in the AI live-canvas channel.
 *
 * Native prepare/commit is authoritative (desktop/ai_commands.py); this module
 * is the page's independent defence-in-depth copy. It validates both the
 * requested plan and the applied summary, and never mutates its inputs.
 *
 * Contract:
 *  - The definition subtree of a bound root is frozen. Only a top-level root
 *    (not contained by another binding root) accepts parent-layer instance
 *    operations: describe/params kind=module, params kind=scope pointing at
 *    the instance, rename kind=module, delete_selection items kind=subgraph and
 *    external tile layout.
 *  - Binding records keep their identity (instanceId/moduleId/version/
 *    definitionDigest/path/portOrder/...); a rename may change name, a delete
 *    may remove the record, and only the dedicated single-step rebind may
 *    change ports. Everything else is rejected.
 *  - rebind rewrites the instance's external leaf port uses through an
 *    old -> new visible-variable mapping, respecting lexical shadowing; the
 *    resulting node must be exactly that rewrite.
 *  - A root renamed or deleted by a step is reserved for the rest of the plan:
 *    neither its old nor its new spelling may be touched again.
 *  - Layout may move the instance tile from its parent scope and style its
 *    external ports, never a position/style inside the locked subtree.
 */

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function pathEqual(left, right) {
  return Array.isArray(left) && Array.isArray(right)
    && left.length === right.length
    && left.every((segment, index) => segment === right[index]);
}

function isPrefixPath(prefix, full) {
  return Array.isArray(prefix) && Array.isArray(full)
    && prefix.length <= full.length
    && prefix.every((segment, index) => full[index] === segment);
}

function pathKey(path) {
  return JSON.stringify(Array.isArray(path) ? path : []);
}

export function stableStringify(value) {
  if (Array.isArray(value)) return '[' + value.map((item) => stableStringify(item)).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort()
      .map((key) => JSON.stringify(key) + ':' + stableStringify(value[key])).join(',') + '}';
  }
  if (value === undefined) return 'null';
  return JSON.stringify(value);
}

function deepEqual(left, right) {
  return stableStringify(left) === stableStringify(right);
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function issue(path, code, message) {
  return { path: typeof path === 'string' ? path : '', code, message };
}

function scopeOf(step) {
  if (!isPlainObject(step)) return null;
  const raw = step.scope === undefined ? [] : step.scope;
  if (!Array.isArray(raw) || raw.some((segment) => typeof segment !== 'string')) return null;
  return [...raw];
}

function rootOf(scope, name) {
  return [...scope, name];
}

function nodeLabel(path) {
  return 'modules.' + (Array.isArray(path) ? path.join('.modules.') : '');
}

function bindingLabel(binding) {
  const path = Array.isArray(binding && binding.path) ? binding.path : [];
  const name = binding && binding.name;
  return '实例 ' + [...path, String(name)].join(' > ');
}

// ---- document helpers -------------------------------------------------------

function scopeAt(doc, path) {
  if (!isPlainObject(doc) || !Array.isArray(path)) return null;
  let scope = doc;
  for (const segment of path) {
    if (typeof segment !== 'string' || segment === '') return null;
    if (!isPlainObject(scope.modules) || !Object.prototype.hasOwnProperty.call(scope.modules, segment)) return null;
    scope = scope.modules[segment];
    if (!isPlainObject(scope)) return null;
  }
  return scope;
}

function nodeAt(doc, root) {
  if (!Array.isArray(root) || root.length === 0) return undefined;
  const parent = scopeAt(doc, root.slice(0, -1));
  if (!parent || !isPlainObject(parent.modules)) return undefined;
  const name = root[root.length - 1];
  if (!Object.prototype.hasOwnProperty.call(parent.modules, name)) return undefined;
  return parent.modules[name];
}

function declaredAt(doc, path, name) {
  if (!Array.isArray(path) || typeof name !== 'string') return null;
  const scopes = [doc];
  let scope = doc;
  for (const segment of path) {
    if (!isPlainObject(scope) || typeof segment !== 'string'
        || !isPlainObject(scope.modules)
        || !Object.prototype.hasOwnProperty.call(scope.modules, segment)) {
      return null;
    }
    scope = scope.modules[segment];
    scopes.push(scope);
  }
  for (let index = scopes.length - 1; index >= 0; index -= 1) {
    const entry = scopes[index];
    if (isPlainObject(entry) && isPlainObject(entry.variables)
        && Object.prototype.hasOwnProperty.call(entry.variables, name)) {
      return true;
    }
  }
  return false;
}

/** Walk a private copy once. Only external references are eligible for remapping. */
function rewriteExternalUses(node, mapping, errors) {
  const expected = clone(node);
  const seen = new Set();
  function walk(scope, inherited) {
    const local = new Set(inherited);
    for (const name of Object.keys(scope.variables || {})) local.add(name);
    for (const child of Object.values(scope.modules || {})) {
      if (!Object.prototype.hasOwnProperty.call(child, 'op')) {
        walk(child, local);
        continue;
      }
      for (const kind of ['inputs', 'outputs']) {
        if (!Array.isArray(child[kind])) continue;
        child[kind] = child[kind].map((from) => {
          if (local.has(from) || !mapping.has(from)) return from;
          const to = mapping.get(from);
          seen.add(from);
          if (local.has(to)) {
            errors.push(issue('plan[0].ports', 'invalid-rebind', '新变量在实例内部被遮蔽: ' + to));
          }
          return to;
        });
      }
    }
  }
  walk(expected, []);
  for (const from of mapping.keys()) {
    if (!seen.has(from)) {
      errors.push(issue('plan[0].ports', 'invalid-rebind', '旧端口变量没有真实使用位置: ' + from));
    }
  }
  return expected;
}

// ---- binding records --------------------------------------------------------

export function bindingsOfPayload(payload) {
  if (isPlainObject(payload) && isPlainObject(payload.subgraphs) && Array.isArray(payload.subgraphs.bindings)) {
    return payload.subgraphs.bindings;
  }
  if (isPlainObject(payload) && Array.isArray(payload.bindings)) return payload.bindings;
  return [];
}

function bindingRoot(binding) {
  if (!isPlainObject(binding)) return null;
  const path = binding.path;
  const name = binding.name;
  if (!Array.isArray(path) || path.some((segment) => typeof segment !== 'string')) return null;
  if (typeof name !== 'string' || name === '') return null;
  return [...path, name];
}

function bindingEntries(bindings) {
  return bindings.map((binding) => {
    const root = bindingRoot(binding);
    return { binding, root, key: root === null ? null : pathKey(root) };
  });
}

function duplicateBindingIssues(bindings) {
  const errors = [];
  const roots = new Map();
  const ids = new Map();
  for (const binding of Array.isArray(bindings) ? bindings : []) {
    const root = bindingRoot(binding);
    if (root !== null) {
      const key = pathKey(root);
      if (roots.has(key)) errors.push(issue(nodeLabel(root), 'bindings-changed', '绑定记录的路径与实例名重复: ' + root.join(' > ')));
      roots.set(key, root);
    }
    if (isPlainObject(binding) && typeof binding.instanceId === 'string' && binding.instanceId !== '') {
      if (ids.has(binding.instanceId)) errors.push(issue('bindings', 'bindings-changed', '绑定记录 instanceId 重复: ' + binding.instanceId));
      ids.set(binding.instanceId, binding);
    }
  }
  return errors;
}

// ---- locked step and layout checks -----------------------------------------

function sameTarget(scope, name, root) {
  return typeof name === 'string' && pathEqual(rootOf(scope, name), root);
}

function allowedRootStep(step, scope, root) {
  const op = step.op;
  if (op === 'rebind') return sameTarget(scope, step.name, root);
  if (op === 'params' && step.kind === 'scope') return pathEqual(scope, root);
  if (op === 'delete_selection') {
    const items = Array.isArray(step.items) ? step.items : [];
    return items.some((item) => isPlainObject(item) && item.kind === 'subgraph'
      && sameTarget(scope, item.name, root));
  }
  return (op === 'describe' || op === 'params' || op === 'rename')
    && step.kind === 'module' && sameTarget(scope, step.name, root);
}

function stepTargets(step, scope) {
  const targets = [];
  const name = step.name;
  if (step.op === 'params') {
    if (step.kind === 'module' && typeof name === 'string') targets.push(rootOf(scope, name));
    else if (step.kind === 'scope') targets.push([...scope]);
  } else if (step.op === 'put' || step.op === 'describe') {
    if (step.kind === 'module' && typeof name === 'string') targets.push(rootOf(scope, name));
  } else if (step.op === 'axis' || step.op === 'rebind') {
    if (typeof name === 'string') targets.push(rootOf(scope, name));
  } else if (step.op === 'rename' && step.kind === 'module') {
    if (typeof name === 'string') targets.push(rootOf(scope, name));
    if (typeof step.to === 'string') targets.push(rootOf(scope, step.to));
  } else if (step.op === 'group') {
    if (typeof name === 'string') targets.push(rootOf(scope, name));
    for (const member of Array.isArray(step.members) ? step.members : []) {
      if (typeof member === 'string') targets.push(rootOf(scope, member));
    }
  } else if (step.op === 'release') {
    if (typeof name === 'string') targets.push(rootOf(scope, name));
  } else if (step.op === 'delete_selection') {
    for (const item of Array.isArray(step.items) ? step.items : []) {
      if (isPlainObject(item) && (item.kind === 'module' || item.kind === 'subgraph')
          && typeof item.name === 'string') {
        targets.push(rootOf(scope, item.name));
      }
    }
  } else if (step.op === 'param_defs') {
    targets.push([...scope]);
  }
  return targets;
}

/**
 * Reject every applied/requested step that enters a locked definition subtree,
 * replaces/renames an ancestor, or reuses a root already renamed/deleted by an
 * earlier step of the same plan.
 */
export function lockedPlanIssues(steps, roots) {
  const issues = [];
  const rootList = (Array.isArray(roots) ? roots : []).filter((root) => Array.isArray(root) && root.length > 0);
  if (rootList.length === 0) return { issues, reserved: [] };
  const reserved = [];
  const reservedKeys = new Set();
  const list = Array.isArray(steps) ? steps : [];
  list.forEach((step, index) => {
    if (!isPlainObject(step)) return;
    const scope = scopeOf(step);
    if (scope === null) return;
    const where = 'plan[' + index + ']';
    const inside = [...rootList, ...reserved].find((root) => isPrefixPath(root, scope));
    if (inside) {
      const isTargetParams = step.op === 'params' && step.kind === 'scope';
      if (!isTargetParams) {
        issues.push(issue(where, 'binding-locked',
          '实时编辑不能进入绑定实例内部修改定义；请从父层操作实例'));
        return;
      }
    }
    const protectedRoots = [...rootList, ...reserved];
    for (const target of stepTargets(step, scope)) {
      for (const root of protectedRoots) {
        if (!isPrefixPath(root, target) && !isPrefixPath(target, root)) continue;
        const rootKey = pathKey(root);
        if (!reservedKeys.has(rootKey) && pathEqual(root, target)
            && allowedRootStep(step, scope, root)) {
          if (step.op === 'delete_selection' || step.op === 'rename') {
            if (!reservedKeys.has(rootKey)) { reservedKeys.add(rootKey); reserved.push(root); }
            if (step.op === 'rename' && typeof step.to === 'string') {
              const next = rootOf(scope, step.to);
              const nextKey = pathKey(next);
              if (!reservedKeys.has(nextKey)) { reservedKeys.add(nextKey); reserved.push(next); }
            }
          }
          continue;
        }
        issues.push(issue(where, 'binding-locked',
          '不能改动绑定实例的内部、整体定义或祖先，亦不能在同一计划中复用已改名/删除的实例'));
        break;
      }
    }
  });
  return { issues, reserved };
}

function layoutEntries(layoutPatch) {
  const out = [];
  if (!isPlainObject(layoutPatch)) return out;
  for (const table of ['positions', 'edgeStyles']) {
    const section = layoutPatch[table];
    if (!isPlainObject(section)) continue;
    for (const key of Object.keys(section)) out.push({ table, key });
  }
  return out;
}

/** The instance tile/port styles belong to the parent; anything deeper is frozen. */
export function layoutLockIssues(layoutPatch, roots, reserved) {
  const issues = [];
  const locked = [...(Array.isArray(roots) ? roots : []), ...(Array.isArray(reserved) ? reserved : [])]
    .filter((root) => Array.isArray(root) && root.length > 0);
  if (locked.length === 0) return issues;
  for (const { table, key } of layoutEntries(layoutPatch)) {
    let parts;
    try { parts = JSON.parse(key); } catch { continue; }
    if (!Array.isArray(parts) || parts.length === 0) continue;
    const path = table === 'positions' ? parts.slice(0, -2) : parts[0];
    if (!Array.isArray(path)) continue;
    if (locked.some((root) => isPrefixPath(root, path))) {
      issues.push(issue('layout.' + table, 'binding-locked', '不能编辑锁定实例内部的布局'));
    }
  }
  return issues;
}

// ---- edit binding derivation -------------------------------------------------

function deriveChanges(steps) {
  const changes = { removed: new Map(), renamed: new Map(), mutable: new Map(), rebound: new Map() };
  const list = Array.isArray(steps) ? steps : [];
  for (const step of list) {
    if (!isPlainObject(step)) continue;
    const scope = scopeOf(step);
    if (scope === null) continue;
    if (step.op === 'delete_selection') {
      for (const item of Array.isArray(step.items) ? step.items : []) {
        if (isPlainObject(item) && item.kind === 'subgraph' && typeof item.name === 'string') {
          const root = rootOf(scope, item.name);
          changes.removed.set(pathKey(root), { root });
        }
      }
    } else if (step.op === 'rename' && step.kind === 'module'
        && typeof step.name === 'string' && typeof step.to === 'string') {
      const root = rootOf(scope, step.name);
      changes.renamed.set(pathKey(root), { root, to: step.to });
    } else if ((step.op === 'params' || step.op === 'describe')
        && (step.kind === 'module' || step.kind === 'scope')) {
      const root = step.kind === 'scope' ? [...scope] : rootOf(scope, step.name);
      if (root.length === 0) continue;
      const key = pathKey(root);
      if (!changes.mutable.has(key)) changes.mutable.set(key, { root, fields: new Map() });
      changes.mutable.get(key).fields.set(step.op === 'describe' ? 'description' : 'params', step);
    } else if (step.op === 'rebind' && typeof step.name === 'string') {
      const root = rootOf(scope, step.name);
      changes.rebound.set(pathKey(root), { root, ports: isPlainObject(step.ports) ? step.ports : null });
    }
  }
  return changes;
}

const COMPARE_FIELDS = ['op', 'kind', 'name', 'to', 'scope', 'items', 'ports'];

function stepMatchesPlan(appliedStep, planStep) {
  if (!isPlainObject(planStep)) return false;
  const fieldValue = (step, key) => key === 'scope' && step.scope === undefined ? [] : step[key];
  return COMPARE_FIELDS.every((key) => deepEqual(fieldValue(appliedStep, key), fieldValue(planStep, key)));
}

function bindingFieldIssues(expected, actual, nodeChanged) {
  const issues = [];
  const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
  for (const key of keys) {
    if (key === 'snapshotDigest') continue;
    if (stableStringify(expected[key]) !== stableStringify(actual[key])) {
      issues.push(issue('bindings', 'bindings-changed',
        '绑定记录必须保持身份与端口不变（除显式改名/删除/重绑外）: ' + String(actual && actual.name)));
      return issues;
    }
  }
  const oldDigest = expected.snapshotDigest;
  const newDigest = actual.snapshotDigest;
  if (nodeChanged) {
    if (typeof newDigest !== 'string' || newDigest === oldDigest) {
      issues.push(issue('bindings', 'bindings-changed', '绑定实例内容变化后快照摘要必须更新'));
    }
  } else if (newDigest !== oldDigest) {
    issues.push(issue('bindings', 'bindings-changed', '绑定实例内容未变化时快照摘要不得改动'));
  }
  return issues;
}

function validateRebind(options) {
  const errors = [];
  const { binding, oldNode, newDoc, ports } = options;
  if (!isPlainObject(ports) || Object.keys(ports).length === 0) {
    return { errors: [issue('plan[0].ports', 'invalid-rebind', 'rebind 需要一个或多个 portId -> 变量名')] };
  }
  const oldPorts = isPlainObject(binding.ports) ? binding.ports : null;
  if (oldPorts === null) {
    return { errors: [issue('plan[0].ports', 'invalid-rebind', '绑定记录缺少端口映射')] };
  }
  const newPorts = { ...oldPorts };
  for (const portId of Object.keys(ports)) {
    if (!Object.prototype.hasOwnProperty.call(oldPorts, portId)) {
      errors.push(issue('plan[0].ports.' + portId, 'invalid-rebind', '未知端口: ' + portId));
      continue;
    }
    const value = ports[portId];
    // Python str.isidentifier() accepts Unicode names, so accept any nonempty
    // name; the visibility check below proves it really is a live variable.
    if (typeof value !== 'string' || value === '') {
      errors.push(issue('plan[0].ports.' + portId, 'invalid-rebind', '端口变量名不合法: ' + String(value)));
      continue;
    }
    newPorts[portId] = value;
  }
  const values = Object.values(newPorts);
  if (new Set(values).size !== values.length) {
    errors.push(issue('plan[0].ports', 'invalid-rebind', '多个端口不能共用同一变量'));
  }
  if (errors.length > 0) return { errors };
  const mapping = new Map();
  for (const portId of Object.keys(ports)) {
    const from = oldPorts[portId];
    const to = newPorts[portId];
    if (from === to) continue;
    if (!declaredAt(newDoc, binding.path, to)) {
      errors.push(issue('plan[0].ports', 'invalid-rebind', '新变量在父作用域不可见: ' + to));
    }
    mapping.set(from, to);
  }
  if (mapping.size === 0) {
    return { errors: [issue('plan[0].ports', 'invalid-rebind', 'rebind 没有实际改变任何端口映射')] };
  }
  const expected = rewriteExternalUses(oldNode, mapping, errors);
  return { errors, newPorts, expected };
}

/**
 * Independently validate one AI edit candidate. Returns an array of
 * {path, code, message} issues; an empty array means the page may adopt it.
 */
export function validateEditCandidate(options) {
  const opts = isPlainObject(options) ? options : {};
  const oldSnapshot = isPlainObject(opts.oldSnapshot) ? opts.oldSnapshot : {};
  const payload = isPlainObject(opts.payload) ? opts.payload : {};
  const oldDoc = isPlainObject(oldSnapshot.doc) ? oldSnapshot.doc : null;
  const newDoc = isPlainObject(payload.doc) ? payload.doc : null;
  const oldBindings = Array.isArray(oldSnapshot.bindings) ? oldSnapshot.bindings : [];
  const newBindings = bindingsOfPayload(payload);
  const plan = Array.isArray(opts.plan) ? opts.plan : null;
  const applied = Array.isArray(opts.applied) ? opts.applied.filter((step) => isPlainObject(step)) : [];
  const errors = [];
  if (newDoc === null) return [issue('', 'candidate-doc', '候选缺少有效文档')];

  const entries = bindingEntries(oldBindings);
  for (const entry of entries) {
    if (entry.root === null) errors.push(issue('bindings', 'binding-invalid', '绑定记录缺少有效路径或实例名'));
  }
  errors.push(...duplicateBindingIssues(newBindings));
  const roots = entries.filter((entry) => entry.root !== null).map((entry) => entry.root);

  // 1. Both the requested plan and the applied summary must respect the locks.
  const reserved = [];
  for (const steps of [plan, applied]) {
    if (!Array.isArray(steps)) continue;
    const checked = lockedPlanIssues(steps, roots);
    for (const item of checked.issues) errors.push(item);
    for (const root of checked.reserved) reserved.push(root);
  }

  // 2. The applied summary must correspond to the requested plan step by step.
  // No request plan means no root-level authorization at all: a layout-only
  // edit may not smuggle instance operations in through the reply.
  let changes = deriveChanges([]);
  if (plan === null) {
    if (applied.length > 0) {
      errors.push(issue('plan', 'applied-mismatch', '没有请求计划时不能只凭 applied 授权绑定或实例变更'));
    }
  } else if (applied.length !== plan.length) {
    errors.push(issue('plan', 'applied-mismatch', 'applied 与请求计划步数不一致'));
  } else {
    for (let index = 0; index < plan.length; index += 1) {
      if (!stepMatchesPlan(applied[index], plan[index])) {
        errors.push(issue('plan[' + index + ']', 'applied-mismatch', 'applied 与请求计划不一致'));
      }
    }
    // The request owns the authoritative values (applied carries no
    // description/params value); it must still match applied structurally.
    changes = deriveChanges(plan);
  }

  // 3. Rebind cannot share its plan with another operation.
  const hasRebind = applied.some((step) => step.op === 'rebind')
    || (plan !== null && plan.some((step) => isPlainObject(step) && step.op === 'rebind'));
  if (hasRebind) {
    if (applied.length !== 1 || (plan !== null && plan.length !== 1)) {
      errors.push(issue('plan', 'invalid-rebind', 'rebind 必须作为单独一步提交'));
    } else if (plan !== null && applied[0].op !== 'rebind') {
      errors.push(issue('plan[0]', 'invalid-rebind', 'rebind 必须作为单独一步提交'));
    }
  }

  // 4. Every old binding root keeps its identity; its definition stays frozen
  // except for an accepted root-metadata edit or the dedicated rebind rewrite.
  const newById = new Map();
  for (const binding of newBindings) {
    const id = isPlainObject(binding) ? binding.instanceId : null;
    if (typeof id === 'string' && id !== '') newById.set(id, binding);
  }
  const seenIds = new Set();
  for (const entry of entries) {
    if (entry.root === null) continue;
    const binding = entry.binding;
    const id = typeof binding.instanceId === 'string' ? binding.instanceId : '';
    if (id === '') {
      errors.push(issue('bindings', 'binding-invalid', '绑定记录缺少 instanceId'));
      continue;
    }
    seenIds.add(id);
    const key = entry.key;
    const renamed = changes.renamed.get(key);
    const removed = changes.removed.get(key);
    const rebound = changes.rebound.get(key);
    const mutable = changes.mutable.get(key);
    const newName = renamed ? renamed.to : binding.name;
    const oldRoot = entry.root;
    const newRoot = [...binding.path, newName];
    const oldNode = nodeAt(oldDoc, oldRoot);
    const node = nodeAt(newDoc, newRoot);
    const actual = newById.get(id);

    if (removed) {
      if (node !== undefined) {
        errors.push(issue(nodeLabel(oldRoot), 'binding-locked', '删除绑定实例时旧节点必须真正移除'));
      }
      if (actual !== undefined) {
        errors.push(issue('bindings', 'bindings-changed', '删除绑定实例后不得保留其绑定记录'));
      }
      continue;
    }
    if (!isPlainObject(node) || Object.prototype.hasOwnProperty.call(node, 'op')) {
      errors.push(issue(nodeLabel(newRoot), 'binding-locked', '不能替换、移动或删除绑定实例: ' + bindingLabel(binding)));
      continue;
    }
    if (newName !== binding.name && nodeAt(newDoc, binding.path.concat([binding.name])) !== undefined) {
      errors.push(issue(nodeLabel(oldRoot), 'binding-locked', '改名后旧实例名必须消失'));
    }
    if (actual === undefined) {
      errors.push(issue('bindings', 'bindings-changed', '既有绑定记录不得被移除: ' + String(binding.name)));
      continue;
    }

    let expectedNode;
    let expectedPorts = binding.ports;
    if (rebound) {
      if (mutable) {
        errors.push(issue('plan', 'invalid-rebind', 'rebind 不能与实例元数据编辑合并'));
      }
      const checked = validateRebind({ binding, oldNode, newDoc, ports: rebound.ports });
      for (const item of checked.errors) errors.push(item);
      if (checked.errors.length === 0) {
        expectedNode = checked.expected;
        expectedPorts = checked.newPorts;
      }
    } else if (mutable) {
      expectedNode = clone(oldNode);
      for (const [field, step] of mutable.fields) {
        // Verify against the requested value, never against the candidate.
        const value = field === 'description' ? step.description : step.value;
        if (value === null || value === undefined) delete expectedNode[field];
        else expectedNode[field] = clone(value);
      }
      if (Object.prototype.hasOwnProperty.call(node, 'description')
          && typeof node.description !== 'string') {
        errors.push(issue(nodeLabel(newRoot), 'binding-locked', '实例注释必须是字符串'));
      }
      if (Object.prototype.hasOwnProperty.call(node, 'params') && !isPlainObject(node.params)) {
        errors.push(issue(nodeLabel(newRoot), 'binding-locked', '实例 params 必须是对象'));
      }
    } else {
      expectedNode = clone(oldNode);
    }
    if (expectedNode !== undefined && !deepEqual(node, expectedNode)) {
      const code = rebound ? 'invalid-rebind' : 'binding-locked';
      const message = rebound
        ? '实例内容必须恰好是旧节点按端口旧→新外部变量映射改写的等价结果'
        : '计划改动了绑定实例内部；更换外部变量请使用单步 rebind';
      errors.push(issue(nodeLabel(newRoot), code, message));
    }
    const nodeChanged = expectedNode !== undefined && !deepEqual(node, oldNode);
    const expectedBinding = { ...clone(binding), name: newName };
    if (rebound && expectedPorts !== undefined) expectedBinding.ports = clone(expectedPorts);
    for (const fieldIssue of bindingFieldIssues(expectedBinding, actual, nodeChanged)) errors.push(fieldIssue);
  }
  for (const binding of newBindings) {
    const id = isPlainObject(binding) ? binding.instanceId : null;
    if (typeof id !== 'string' || id === '' || !seenIds.has(id)) {
      errors.push(issue('bindings', 'bindings-changed', '编辑不得新增绑定记录: ' + String(binding && binding.name)));
    }
  }

  // 5. Layout may move the tile from its parent scope but never enter a root.
  for (const patch of Array.isArray(opts.layoutPatches) ? opts.layoutPatches : []) {
    for (const item of layoutLockIssues(patch, roots, reserved)) errors.push(item);
  }
  return dedupeIssues(errors);
}

function dedupeIssues(errors) {
  const seen = new Set();
  const out = [];
  for (const item of errors) {
    const key = item.path + '\u0000' + item.code + '\u0000' + item.message;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}
