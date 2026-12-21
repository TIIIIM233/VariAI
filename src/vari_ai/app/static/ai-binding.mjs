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
 *    external tile layout. A bound instance may move as a whole: group members,
 *    plain-ancestor renames and releases of an unbound plain ancestor migrate
 *    its path (and every nested binding path) with it; later steps are checked
 *    against that current path, never against a globally opened ancestor.
 *  - Binding records keep their identity (instanceId/moduleId/version/
 *    definitionDigest/portOrder/...); a group/release/ancestor move may change
 *    path/name, a direct rename may change name only for a root without a
 *    nested binding, a delete may remove the record, and only the dedicated
 *    single-step rebind may change ports. Everything else is rejected.
 *  - release may only dissolve an unbound plain ancestor. Its applied
 *    movedModules/renamedModules must be exactly the real same-name conflict
 *    renames; a variable conflict that would rewrite a binding port or an
 *    instance definition rejects the whole plan.
 *  - rebind rewrites the instance's external leaf port uses through an
 *    old -> new visible-variable mapping, respecting lexical shadowing; the
 *    resulting node must be exactly that rewrite.
 *  - A root renamed or deleted by a step is reserved for the rest of the plan:
 *    neither its old nor its new spelling may be touched again, including as a
 *    release migration target.
 *  - Layout may move the instance tile from its parent scope and style its
 *    external ports, never a position/style inside any root the plan visited.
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

// ---- layout checks ---------------------------------------------------------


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

// ---- ordered plan scan ------------------------------------------------------

const COMPARE_FIELDS = ['op', 'kind', 'name', 'to', 'scope', 'items', 'ports', 'members', 'private'];

function stepField(step, key) {
  const value = step[key];
  if (key === 'scope') return value === undefined ? [] : value;
  if (key === 'members' || key === 'private') return Array.isArray(value) ? value : [];
  return value;
}

function stepMatchesPlan(appliedStep, planStep) {
  if (!isPlainObject(planStep) || !isPlainObject(appliedStep)) return false;
  return COMPARE_FIELDS.every((key) => deepEqual(stepField(appliedStep, key), stepField(planStep, key)));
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

function trackStepTargets(step, scope) {
  const out = [];
  const push = (path, role, extra) => {
    if (Array.isArray(path)) out.push(Object.assign({ path, role }, extra || {}));
  };
  const name = step.name;
  if (step.op === 'params') {
    if (step.kind === 'module' && typeof name === 'string') push(rootOf(scope, name), 'module');
    else if (step.kind === 'scope') push([...scope], 'scope');
  } else if (step.op === 'put') {
    if (step.kind === 'module' && typeof name === 'string') push(rootOf(scope, name), 'module');
  } else if (step.op === 'describe') {
    if (step.kind === 'module' && typeof name === 'string') push(rootOf(scope, name), 'module');
  } else if (step.op === 'axis') {
    if (typeof name === 'string') push(rootOf(scope, name), 'module');
  } else if (step.op === 'rebind') {
    if (typeof name === 'string') push(rootOf(scope, name), 'rebind');
  } else if (step.op === 'rename' && step.kind === 'module') {
    if (typeof name === 'string') push(rootOf(scope, name), 'rename');
    if (typeof step.to === 'string') push(rootOf(scope, step.to), 'rename-to');
  } else if (step.op === 'group') {
    if (typeof name === 'string') push(rootOf(scope, name), 'group');
    for (const member of Array.isArray(step.members) ? step.members : []) {
      if (typeof member === 'string') push(rootOf(scope, member), 'group-member');
    }
  } else if (step.op === 'release') {
    if (typeof name === 'string') push(rootOf(scope, name), 'release');
  } else if (step.op === 'delete_selection') {
    for (const item of Array.isArray(step.items) ? step.items : []) {
      if (isPlainObject(item) && (item.kind === 'module' || item.kind === 'subgraph')
          && typeof item.name === 'string') {
        push(rootOf(scope, item.name), 'delete', { itemKind: item.kind });
      }
    }
  } else if (step.op === 'param_defs') {
    push([...scope], 'scope');
  }
  return out;
}

function allowedExactTarget(step, target) {
  if (target.role === 'rebind') return step.op === 'rebind';
  if (target.role === 'scope') return step.op === 'params' && step.kind === 'scope';
  if (target.role === 'delete') return step.op === 'delete_selection' && target.itemKind === 'subgraph';
  if (target.role === 'group-member') return step.op === 'group';
  if (target.role === 'rename') return step.op === 'rename' && step.kind === 'module';
  if (target.role === 'module') return (step.op === 'describe' || step.op === 'params') && step.kind === 'module';
  return false;
}

function allowedAncestorTarget(step, target) {
  if (step.op === 'group' && target.role === 'group-member') return true;
  if (step.op === 'rename' && step.kind === 'module' && target.role === 'rename') return true;
  if (step.op === 'release' && target.role === 'release') return true;
  return false;
}

// Replay names only: native code owns wiring, parameter forwarding and shape
// validation. The page needs the module namespaces to verify release aliases.
function namesOf(node) {
  if (!isPlainObject(node) || Object.hasOwn(node, 'op')) return null;
  return {
    modules: new Map(Object.entries(node.modules || {}).map(([name, child]) => [name, namesOf(child)])),
    variables: new Set(Object.keys(node.variables || {})),
  };
}

function namesAt(tree, scope) {
  for (const name of scope) tree = tree?.modules.get(name);
  return tree;
}

// A local variable with the same spelling in a deeper ordinary subgroup does
// not refer to the declaration being released.
function shadowsBelow(tree, segments, variable) {
  for (const segment of segments) {
    tree = tree?.modules.get(segment);
    if (tree?.variables.has(variable)) return true;
  }
  return false;
}

function sameMembers(actual, expected) {
  return Array.isArray(actual) && actual.length === expected.size
    && new Set(actual).size === actual.length && actual.every((item) => expected.has(item));
}

function releaseChildren(parent, block, context) {
  const { step, appliedStep, scope, trackers, errors, where, touchesReserved } = context;
  const reject = (message) => errors.push(issue(where, 'invalid-release', message));
  if (!block) return reject('解组对象必须是普通子图');
  const taken = new Set([...parent.modules.keys(), ...block.modules.keys()]);
  const names = new Map();
  const renamed = new Set();
  for (const child of block.modules.keys()) {
    let name = child;
    if (parent.modules.has(name)) {
      let suffix = 2;
      while (taken.has(`${child}_${suffix}`)) suffix++;
      name = `${child}_${suffix}`;
      taken.add(name);
      renamed.add(stableStringify({ from: child, to: name }));
    }
    if (touchesReserved([...scope, name])) {
      errors.push(issue(where, 'binding-locked', '解组不能复用已改名或删除的实例路径'));
      return;
    }
    names.set(child, name);
  }
  const { movedModules, renamedModules, movedVariables, renamedVariables } = appliedStep;
  // Native rename preserves key order; Map.delete/set need not. Compare pairs, not slots.
  if (!sameMembers(movedModules, new Set(names.values())) || !Array.isArray(renamedModules)
      || !sameMembers(renamedModules.map(stableStringify), renamed)) {
    return reject('解组回执的模块路径与实际重名冲突不符');
  }
  if (!Array.isArray(renamedVariables)) return reject('缺少解组变量改名清单');
  const aliases = new Map();
  for (const item of renamedVariables) {
    if (!item || !block.variables.has(item.from) || aliases.has(item.from)
        || typeof item.to !== 'string' || block.variables.has(item.to) || parent.variables.has(item.to)) {
      return reject('解组变量改名清单无效');
    }
    aliases.set(item.from, item.to);
  }
  const outputs = new Set([...block.variables].map((name) => aliases.get(name) ?? name));
  if (outputs.size !== block.variables.size || !sameMembers(movedVariables, outputs)) {
    return reject('解组回执的变量清单与改名不符');
  }
  const prefix = [...scope, step.name];
  for (const tracker of trackers) {
    if (tracker.removed || !isPrefixPath(prefix, tracker.path)) continue;
    const [child, ...tail] = tracker.path.slice(prefix.length);
    if (!names.has(child)) return reject('绑定路径不在解组清单中');
    for (const name of Object.values(tracker.binding.ports || {})) {
      if (aliases.has(name) && !shadowsBelow(block, tracker.path.slice(prefix.length, -1), name)) {
        return reject('解组会改写绑定端口引用');
      }
    }
    tracker.path = [...scope, names.get(child), ...tail];
  }
  parent.modules.delete(step.name);
  for (const [oldName, name] of names) parent.modules.set(name, block.modules.get(oldName));
  for (const name of outputs) parent.variables.add(name);
}

function applyPlannedStep(context) {
  const { step, scope, structure, trackers, errors, where } = context;
  const { op, kind, name, to } = step;
  const current = trackers.filter((tracker) => !tracker.removed);
  if (op === 'describe' || op === 'params' || op === 'rebind') {
    const path = kind === 'scope' ? scope : [...scope, name];
    const tracker = current.find((t) => pathEqual(t.path, path));
    if (!tracker || kind === 'variable') return;
    if (op === 'rebind') tracker.rebound = step;
    else tracker.mutable.set(op === 'describe' ? 'description' : 'params', step);
    return;
  }
  const group = namesAt(structure, scope);
  if (!group) return;
  const { modules, variables } = group;
  if (op === 'group') {
    if (!Array.isArray(step.members) || (step.private !== undefined && !Array.isArray(step.private))) {
      errors.push(issue(where, 'invalid-group', '分组成员和私有变量必须是数组'));
      return;
    }
    const members = new Set(step.members);
    const privates = new Set(step.private || []);
    if (modules.has(name) || members.size === 0 || !sameMembers(step.members, members)
        || [...members].some((member) => !modules.has(member))
        || [...privates].some((variable) => !variables.has(variable))) {
      errors.push(issue(where, 'invalid-group', '分组成员、私有变量或组名不符合当前作用域'));
      return;
    }
    const child = { modules: new Map(), variables: privates };
    for (const member of members) {
      child.modules.set(member, modules.get(member));
      modules.delete(member);
    }
    modules.set(name, child);
    for (const variable of privates) variables.delete(variable);
    for (const tracker of current) {
      if (isPrefixPath(scope, tracker.path) && members.has(tracker.path[scope.length])) {
        tracker.path = [...scope, name, ...tracker.path.slice(scope.length)];
      }
    }
  } else if (op === 'release') {
    releaseChildren(group, modules.get(name), context);
  } else if (op === 'rename' && kind === 'module') {
    if (!modules.has(name) || modules.has(to)) {
      errors.push(issue(where, 'invalid-rename', '改名目标与当前模块不一致'));
      return;
    }
    modules.set(to, modules.get(name));
    modules.delete(name);
    for (const tracker of current) {
      if (isPrefixPath([...scope, name], tracker.path)) tracker.path[scope.length] = to;
    }
  } else if (op === 'rename' && kind === 'variable') {
    variables.delete(name);
    variables.add(to);
  } else if (op === 'put') {
    if (kind === 'module') modules.set(name, namesOf(step.value));
    if (kind === 'variable') variables.add(name);
  } else if (op === 'delete_selection' && Array.isArray(step.items)) {
    for (const item of step.items) {
      if (item) (item.kind === 'variable' ? variables : modules).delete(item.name);
    }
  }
}

function scanBindingPlan(pairs, oldDoc, entries) {
  const errors = [];
  const structure = namesOf(oldDoc);
  const trackers = entries.map((entry) => ({
    binding: entry.binding,
    initial: [...entry.root],
    path: [...entry.root],
    removed: false,
    mutable: new Map(),
    rebound: null,
  }));
  const reserved = [];
  const visited = new Map();
  const reserve = (path) => reserved.push([...path]);
  const insideReserved = (path) => reserved.some((root) => isPrefixPath(root, path));
  const touchesReserved = (path) => insideReserved(path) || reserved.some((root) => isPrefixPath(path, root));
  const remember = (path) => visited.set(pathKey(path), [...path]);
  for (const tracker of trackers) remember(tracker.path);
  for (const pair of pairs) {
    const step = pair.planStep;
    if (!isPlainObject(step)) continue;
    const appliedStep = isPlainObject(pair.appliedStep) ? pair.appliedStep : {};
    const scope = scopeOf(step);
    if (scope === null) continue;
    const where = 'plan[' + pair.index + ']';
    const active = trackers.filter((tracker) => !tracker.removed);
    const inside = active.find((tracker) => isPrefixPath(tracker.path, scope));
    if (inside && !(step.op === 'params' && step.kind === 'scope')) {
      errors.push(issue(where, 'binding-locked', '实时编辑不能进入绑定实例内部修改定义；请从父层操作实例'));
      continue;
    }
    if (insideReserved(scope)) {
      errors.push(issue(where, 'binding-locked', '不能在同一计划中复用已改名/删除的实例路径'));
      continue;
    }
    const targets = trackStepTargets(step, scope);
    let blocked = false;
    for (const target of targets) {
      if (touchesReserved(target.path)) {
        errors.push(issue(where, 'binding-locked', '不能在同一计划中复用已改名/删除的实例路径'));
        blocked = true;
        break;
      }
      for (const tracker of active) {
        if (pathEqual(tracker.path, target.path)) {
          const nestedRootRename = step.op === 'rename' && step.kind === 'module'
            && target.role === 'rename'
            && active.some((other) => other !== tracker
              && isPrefixPath(tracker.path, other.path) && !pathEqual(tracker.path, other.path));
          if (nestedRootRename || !allowedExactTarget(step, target)) {
            errors.push(issue(where, 'binding-locked', '不能改动绑定实例的内部、整体定义或祖先，也不能直接改名含嵌套绑定的外层根'));
            blocked = true;
            break;
          }
        } else if (isPrefixPath(tracker.path, target.path)) {
          errors.push(issue(where, 'binding-locked', '实时编辑不能进入绑定实例内部修改定义；请从父层操作实例'));
          blocked = true;
          break;
        } else if (isPrefixPath(target.path, tracker.path)) {
          if (!allowedAncestorTarget(step, target)) {
            errors.push(issue(where, 'binding-locked', '不能改动绑定实例的祖先或整体定义'));
            blocked = true;
            break;
          }
        }
      }
      if (blocked) break;
    }
    if (blocked) continue;
    if (step.op === 'rename' && step.kind === 'module' && typeof step.name === 'string') {
      const sourcePath = rootOf(scope, step.name);
      if (active.some((tracker) => pathEqual(tracker.path, sourcePath))) {
        reserve(sourcePath);
        if (typeof step.to === 'string') reserve(rootOf(scope, step.to));
      }
    }
    if (step.op === 'delete_selection') {
      for (const tracker of active) {
        for (const item of Array.isArray(step.items) ? step.items : []) {
          if (isPlainObject(item) && item.kind === 'subgraph'
              && pathEqual(tracker.path, rootOf(scope, item.name))) {
            reserve(tracker.path);
            tracker.removed = true;
          }
        }
      }
    }
    applyPlannedStep({
      step, appliedStep, scope, structure, trackers, errors, where, touchesReserved,
    });
    for (const tracker of trackers) if (!tracker.removed) remember(tracker.path);
  }
  return { errors, trackers, structure, visited: [...visited.values()] };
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

  // 1. The applied summary must correspond to the requested plan step by step.
  // No request plan means no root-level authorization at all: a layout-only
  // edit may not smuggle instance operations in through the reply.
  const pairs = [];
  if (plan === null) {
    if (applied.length > 0) {
      errors.push(issue('plan', 'applied-mismatch', '没有请求计划时不能只凭 applied 授权绑定或实例变更'));
    }
  } else {
    if (applied.length !== plan.length) {
      errors.push(issue('plan', 'applied-mismatch', 'applied 与请求计划步数不一致'));
    }
    for (let index = 0; index < plan.length; index += 1) {
      if (!stepMatchesPlan(applied[index], plan[index])) {
        errors.push(issue('plan[' + index + ']', 'applied-mismatch', 'applied 与请求计划不一致'));
      }
      pairs.push({ index, planStep: plan[index], appliedStep: applied[index] });
    }
  }

  // 2. Rebind cannot share its plan with another operation.
  const hasRebind = applied.some((step) => step.op === 'rebind')
    || (plan !== null && plan.some((step) => isPlainObject(step) && step.op === 'rebind'));
  if (hasRebind) {
    if (applied.length !== 1 || (plan !== null && plan.length !== 1)) {
      errors.push(issue('plan', 'invalid-rebind', 'rebind 必须作为单独一步提交'));
    } else if (plan !== null && applied[0].op !== 'rebind') {
      errors.push(issue('plan[0]', 'invalid-rebind', 'rebind 必须作为单独一步提交'));
    }
  }

  // 3. Walk the plan in order: lock checks use each binding's current path and
  // group/release/ancestor-rename steps migrate those paths like the native plan.
  const liveEntries = entries.filter((entry) => entry.root !== null);
  const scan = scanBindingPlan(pairs, oldDoc, liveEntries);
  for (const item of scan.errors) errors.push(item);
  // Moving a subtree can free a name for another planned module. A reply may
  // not fill a vacated address unless the plan actually put something there.
  for (const path of scan.visited) {
    const parent = namesAt(scan.structure, path.slice(0, -1));
    if (!parent?.modules.has(path[path.length - 1]) && nodeAt(newDoc, path) !== undefined) {
      errors.push(issue(nodeLabel(path), 'binding-locked', '回包在已迁出的绑定路径保留了未授权的节点'));
    }
  }

  // 4. Every old binding keeps its identity; its definition stays frozen except
  // for an accepted root-metadata edit or the dedicated rebind rewrite.
  const newById = new Map();
  for (const binding of newBindings) {
    const id = isPlainObject(binding) ? binding.instanceId : null;
    if (typeof id === 'string' && id !== '') newById.set(id, binding);
  }
  const seenIds = new Set();
  for (const tracker of scan.trackers) {
    const binding = tracker.binding;
    const id = typeof binding.instanceId === 'string' ? binding.instanceId : '';
    if (id === '') {
      errors.push(issue('bindings', 'binding-invalid', '绑定记录缺少 instanceId'));
      continue;
    }
    seenIds.add(id);
    const expectedRoot = tracker.path;
    const oldRoot = tracker.initial;
    const newName = expectedRoot[expectedRoot.length - 1];
    const oldNode = nodeAt(oldDoc, oldRoot);
    const node = nodeAt(newDoc, expectedRoot);
    const actual = newById.get(id);

    if (tracker.removed) {
      if (node !== undefined) {
        errors.push(issue(nodeLabel(expectedRoot), 'binding-locked', '删除绑定实例时旧节点必须真正移除'));
      }
      if (actual !== undefined) {
        errors.push(issue('bindings', 'bindings-changed', '删除绑定实例后不得保留其绑定记录'));
      }
      continue;
    }
    if (!isPlainObject(node) || Object.prototype.hasOwnProperty.call(node, 'op')) {
      errors.push(issue(nodeLabel(expectedRoot), 'binding-locked', '不能替换、移动或删除绑定实例: ' + bindingLabel(binding)));
      continue;
    }
    if (actual === undefined) {
      errors.push(issue('bindings', 'bindings-changed', '既有绑定记录不得被移除: ' + String(binding.name)));
      continue;
    }

    let expectedNode = clone(oldNode);
    let expectedPorts = binding.ports;
    if (tracker.rebound) {
      if (tracker.mutable.size > 0) {
        errors.push(issue('plan', 'invalid-rebind', 'rebind 不能与实例元数据编辑合并'));
      }
      const checked = validateRebind({ binding, oldNode, newDoc, ports: tracker.rebound.ports });
      for (const item of checked.errors) errors.push(item);
      if (checked.errors.length === 0) {
        expectedNode = checked.expected;
        expectedPorts = checked.newPorts;
      }
    } else {
      for (const [field, step] of tracker.mutable) {
        // Verify against the requested value, never against the candidate.
        const value = field === 'description' ? step.description : step.value;
        if (value === null || value === undefined) delete expectedNode[field];
        else expectedNode[field] = clone(value);
      }
      if (Object.prototype.hasOwnProperty.call(node, 'description')
          && typeof node.description !== 'string') {
        errors.push(issue(nodeLabel(expectedRoot), 'binding-locked', '实例注释必须是字符串'));
      }
      if (Object.prototype.hasOwnProperty.call(node, 'params') && !isPlainObject(node.params)) {
        errors.push(issue(nodeLabel(expectedRoot), 'binding-locked', '实例 params 必须是对象'));
      }
    }
    if (expectedNode !== undefined && !deepEqual(node, expectedNode)) {
      const code = tracker.rebound ? 'invalid-rebind' : 'binding-locked';
      const message = tracker.rebound
        ? '实例内容必须恰好是旧节点按端口旧→新外部变量映射改写的等价结果'
        : '计划改动了绑定实例内部；更换外部变量请使用单步 rebind';
      errors.push(issue(nodeLabel(expectedRoot), code, message));
    }
    const nodeChanged = expectedNode !== undefined && !deepEqual(node, oldNode);
    const expectedBinding = { ...clone(binding), path: expectedRoot.slice(0, -1), name: newName };
    if (tracker.rebound && expectedPorts !== undefined) expectedBinding.ports = clone(expectedPorts);
    for (const fieldIssue of bindingFieldIssues(expectedBinding, actual, nodeChanged)) errors.push(fieldIssue);
  }
  for (const binding of newBindings) {
    const id = isPlainObject(binding) ? binding.instanceId : null;
    if (typeof id !== 'string' || id === '' || !seenIds.has(id)) {
      errors.push(issue('bindings', 'bindings-changed', '编辑不得新增绑定记录: ' + String(binding && binding.name)));
    }
  }

  // 5. Layout may move the tile from its parent scope but never enter a root;
  // every path a binding root passed through during the plan stays protected.
  for (const patch of Array.isArray(opts.layoutPatches) ? opts.layoutPatches : []) {
    errors.push(...layoutLockIssues(patch, scan.visited));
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
