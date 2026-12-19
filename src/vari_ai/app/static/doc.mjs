/**
 * Pure document operations for the VariAI web editor.
 *
 * The document is the v2 JSON object the server accepts: a root scope with
 * `version`, `variables`, and `modules`, where a subgraph is a bare scope
 * object stored under `modules`. Every operation mutates the document in
 * place, returns it, and never touches the DOM, so the whole module runs
 * under `node --test`. Illegal operations throw an `Error` whose message
 * names the scope path and the offending variable or module.
 */

const DOC_VERSION = 2;
const PORT_KEYS = ["inputs", "outputs"];
const VARIABLE_KEYS = ["dtype", "shape", "description"];
const MAX_DESCRIPTION_CHARS = 4096;
const RESERVED_MODULE_KEYS = ["op", ...PORT_KEYS];
const SCOPE_SEPARATOR = " › ";

/** A fresh, empty v2 document. */
export function emptyDoc() {
  return { version: DOC_VERSION, variables: {}, modules: {} };
}

// --- scopes ---------------------------------------------------------------

/**
 * Return the scope at `path`, walking `modules[name]` one segment at a time.
 * A missing path or a node that is not a scope throws.
 */
export function getScope(doc, path) {
  const chain = scopeChain(doc, path);
  return chain[chain.length - 1];
}

/**
 * Merge every variable visible from `path`: the root scope first, then each
 * nested scope, so a nearer declaration shadows a farther one.
 */
export function visibleVariables(doc, path) {
  const visible = {};
  for (const scope of scopeChain(doc, path)) {
    for (const [name, body] of Object.entries(scope.variables)) {
      visible[name] = copyVariableBody(body);
    }
  }
  return visible;
}

/**
 * Every leaf module that reads or writes the declaration of `variable` visible
 * from `path`, in document order. The walk starts at that declaration's scope,
 * so it covers the current layer, its ancestors, sibling branches and its
 * descendants; a descendant scope that privately declares the same name
 * shadows the declaration and its whole subtree is skipped. Modules in the
 * current layer are reported by plain name, modules at other paths by their
 * located `top › ... › module` label. Each leaf is visited once, so repeated
 * ports of the same module produce one entry; display names may collide when
 * a current-layer module is literally named like another path's located label.
 * Returns empty lists when the name has no visible declaration.
 */
export function portUsers(doc, path, variable) {
  const chain = scopeChain(doc, path);
  let declaredAt = -1;
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    if (Object.hasOwn(chain[index].variables, variable)) {
      declaredAt = index;
      break;
    }
  }
  if (declaredAt < 0) {
    return { readers: [], writers: [] };
  }
  const readers = [];
  const writers = [];
  const walk = (scope, scopePath) => {
    const sameLayer = scopePath.length === path.length
      && scopePath.every((segment, index) => segment === path[index]);
    for (const [moduleName, node] of Object.entries(scope.modules)) {
      if (isSubgraph(node)) {
        continue;
      }
      const located = sameLayer
        ? moduleName
        : `${label(scopePath)}${SCOPE_SEPARATOR}${moduleName}`;
      const inputs = Array.isArray(node.inputs) ? node.inputs : [];
      if (inputs.includes(variable)) {
        readers.push(located);
      }
      const outputs = Array.isArray(node.outputs) ? node.outputs : [];
      if (outputs.includes(variable)) {
        writers.push(located);
      }
    }
    for (const [moduleName, node] of Object.entries(scope.modules)) {
      if (!isSubgraph(node) || Object.hasOwn(node.variables, variable)) {
        continue;
      }
      walk(node, [...scopePath, moduleName]);
    }
  };
  walk(chain[declaredAt], path.slice(0, declaredAt));
  return { readers, writers };
}

/** A scope node is a plain object carrying `variables` and `modules`. */
export function isSubgraph(node) {
  return isScope(node) && !Object.hasOwn(node, "op");
}

/** Render a scope path as `top`, `top › block`, and so on. */
export function scopeLabel(doc, path) {
  scopeChain(doc, path);
  return label(path);
}

/**
 * Whether a name is declared in the scope at a path itself rather than
 * inherited from an ancestor. Editing forms use this to keep inherited
 * variables read-only while still showing them.
 */
export function declaresVariable(doc, path, name) {
  return Object.hasOwn(getScope(doc, path).variables, name);
}

// --- variables ------------------------------------------------------------

/** Declare a variable in the scope at `path`. */
export function addVariable(doc, path, name, spec) {
  const scope = getScope(doc, path);
  requireName(name, path, "变量");
  if (Object.hasOwn(scope.variables, name)) {
    fail(path, `变量 "${name}" 已存在`);
  }
  setOwn(scope.variables, name, normalizeVariableSpec(spec, path, name));
  return doc;
}

/**
 * Patch a declared variable: `dtype` replaces the dtype, `shape` replaces the
 * pinned shape, and `shape: null` drops the declaration (shape unknown).
 * `description` replaces the optional plain-text note (an explicit `undefined`
 * drops it); editing dtype or shape never discards an existing description.
 */
export function setVariable(doc, path, name, patch) {
  const scope = getScope(doc, path);
  const body = localVariable(scope, path, name);
  if (!isPlainObject(patch)) {
    fail(path, `变量 "${name}" 的修改必须是对象`);
  }
  const unknown = Object.keys(patch).filter((key) => !VARIABLE_KEYS.includes(key));
  if (unknown.length > 0) {
    fail(path, `变量 "${name}" 不支持字段: ${unknown.join(", ")}`);
  }
  // Validate the whole patch before touching the body: a rejected shape must
  // not leave an already-applied dtype behind.
  const hasDtype = Object.hasOwn(patch, "dtype");
  const hasShape = Object.hasOwn(patch, "shape");
  const hasDescription = Object.hasOwn(patch, "description");
  const clearsShape = hasShape && (patch.shape === null || patch.shape === undefined);
  const clearsDescription = hasDescription && patch.description === undefined;
  const nextDtype = hasDtype ? requireDtype(patch.dtype, path, name) : null;
  const nextShape = hasShape && !clearsShape
    ? normalizeShape(patch.shape, path, name)
    : null;
  const nextDescription = hasDescription && !clearsDescription
    ? requireDescription(patch.description, path, name, "description")
    : null;
  if (hasDtype) {
    body.dtype = nextDtype;
  }
  if (hasShape) {
    if (clearsShape) {
      delete body.shape;
    } else {
      body.shape = nextShape;
    }
  }
  if (hasDescription) {
    if (clearsDescription) {
      delete body.description;
    } else {
      body.description = nextDescription;
    }
  }
  return doc;
}

/**
 * Delete a declaration. A variable still wired anywhere keeps the document
 * valid only if nothing reads or writes it, so every reference is checked:
 * first in this scope, then in descendant scopes, stopping where a same-name
 * private declaration shadows this one.
 */
export function removeVariable(doc, path, name) {
  const scope = getScope(doc, path);
  removeLocalVariable(scope, path, name);
  return doc;
}

/** Delete one locally declared variable after the shared reference guard. */
function removeLocalVariable(scope, path, name) {
  localVariable(scope, path, name);
  const reference = findVariableReference(scope, name);
  if (reference !== null) {
    fail(path, `变量 "${name}" 仍被${reference}引用`);
  }
  delete scope.variables[name];
}

/**
 * Rename a declaration and every port reference that resolves to it. The
 * declaration is the nearest one visible from `path`, so a variable
 * inherited from an ancestor scope can be renamed from a nested scope. A
 * same-name private declaration in a descendant scope is a different
 * variable: it and everything under it are left untouched.
 *
 * Renaming must never silently rebind a wire, so the whole operation is
 * validated before anything mutates: the new name may not already be visible
 * at the declaration scope (an added declaration would shadow an ancestor and
 * capture its references), and a descendant scope that privately declares the
 * new name may not have a reachable old-name reference (rewriting it would
 * bind that wire to the private new name instead of the renamed variable).
 */
export function renameVariable(doc, path, oldName, newName) {
  const chain = scopeChain(doc, path);
  let declaredAt = -1;
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    if (Object.hasOwn(chain[index].variables, oldName)) {
      declaredAt = index;
      break;
    }
  }
  if (declaredAt < 0) {
    fail(path, `变量 "${oldName}" 不存在`);
  }
  requireName(newName, path, "变量");
  if (newName === oldName) {
    return doc;
  }
  // A new name already visible from the declaration scope (itself or an
  // ancestor) would be shadowed by the new declaration, rebinding every
  // reference that used to resolve to the ancestor.
  for (let index = 0; index <= declaredAt; index += 1) {
    if (Object.hasOwn(chain[index].variables, newName)) {
      fail(path, `变量 "${newName}" 已存在`);
    }
  }
  const scope = chain[declaredAt];
  const conflictPath = findRenameConflict(scope, oldName, newName, path.slice(0, declaredAt));
  if (conflictPath !== null) {
    fail(
      conflictPath,
      `改名会把变量 "${oldName}" 的引用重绑到私有变量 "${newName}"`,
    );
  }
  renameInScope(scope, oldName, newName);
  return doc;
}

// --- modules --------------------------------------------------------------

/**
 * Add a module node to the scope at `path`. Ports must name variables visible
 * in that scope, and `fields` become the op configuration the server checks.
 */
export function addModule(doc, path, name, op, inputs, outputs, fields = {}) {
  const scope = getScope(doc, path);
  requireModuleName(scope, path, name);
  if (typeof op !== "string" || op.trim() === "") {
    fail(path, `模块 "${name}" 的 op 必须是非空字符串`);
  }
  const inputNames = normalizePorts(inputs, "inputs", path, name);
  const outputNames = normalizePorts(outputs, "outputs", path, name);
  rejectDuplicateOutputs(outputNames, path, name);
  for (const port of outputNames) {
    if (inputNames.includes(port)) {
      fail(path, `模块 "${name}" 的输出 "${port}" 同时是输入`);
    }
  }
  const visible = visibleVariables(doc, path);
  for (const port of [...inputNames, ...outputNames]) {
    if (!Object.hasOwn(visible, port)) {
      fail(path, `模块 "${name}" 引用了不可见变量 "${port}"`);
    }
  }
  if (!isPlainObject(fields)) {
    fail(path, `模块 "${name}" 的字段必须是对象`);
  }
  const reserved = Object.keys(fields).filter((key) => RESERVED_MODULE_KEYS.includes(key));
  if (reserved.length > 0) {
    fail(path, `模块 "${name}" 的字段不能使用保留名: ${reserved.join(", ")}`);
  }
  setOwn(scope.modules, name, { op, inputs: inputNames, outputs: outputNames, ...fields });
  return doc;
}

/** Add an empty subgraph scope under the scope at `path`. */
export function addSubgraph(doc, path, name) {
  const scope = getScope(doc, path);
  requireModuleName(scope, path, name);
  setOwn(scope.modules, name, { variables: {}, modules: {} });
  return doc;
}

/**
 * Point one port of a module at a visible variable. `kind` is "inputs" or
 * "outputs"; an `index` equal to the current port count appends a port,
 * which is how a fresh draft node (empty ports) starts getting wired. Any
 * other out-of-range index is an error.
 *
 * Setting the same value is a no-op. Writing an output also guards the whole
 * visible declaration: replacing an old output is refused while any leaf
 * module still reads the old variable, and any output write is refused when
 * another leaf already writes the new variable (so a second writer cannot be
 * created across layers or by appending). `transfer` skips only these two
 * global checks, for the atomic output exchange edge-edit has already
 * validated; visibility, self-read and same-module duplicate checks still run.
 */
export function setPort(doc, path, moduleName, kind, index, variableName, { transfer = false } = {}) {
  const scope = getScope(doc, path);
  if (!PORT_KEYS.includes(kind)) {
    fail(path, `模块 "${moduleName}" 的端口类型必须是 inputs 或 outputs`);
  }
  if (!Object.hasOwn(scope.modules, moduleName)) {
    fail(path, `模块 "${moduleName}" 不存在`);
  }
  const node = scope.modules[moduleName];
  if (isSubgraph(node)) {
    fail(path, `节点 "${moduleName}" 不是模块`);
  }
  const ports = Array.isArray(node[kind]) ? node[kind] : [];
  if (!Number.isInteger(index) || index < 0 || index > ports.length) {
    fail(path, `模块 "${moduleName}" 的 ${kind} 端口下标 ${index} 越界`);
  }
  requireName(variableName, path, "变量");
  if (!Object.hasOwn(visibleVariables(doc, path), variableName)) {
    fail(path, `模块 "${moduleName}" 引用了不可见变量 "${variableName}"`);
  }
  if (kind === "inputs") {
    const outputs = Array.isArray(node.outputs) ? node.outputs : [];
    if (outputs.includes(variableName)) {
      fail(path, `模块 "${moduleName}" 的输出 "${variableName}" 同时是输入`);
    }
  } else {
    for (const [otherIndex, output] of ports.entries()) {
      if (otherIndex !== index && output === variableName) {
        fail(path, `模块 "${moduleName}" 的输出重复: "${variableName}"`);
      }
    }
    const inputs = Array.isArray(node.inputs) ? node.inputs : [];
    if (inputs.includes(variableName)) {
      fail(path, `模块 "${moduleName}" 的输出 "${variableName}" 同时是输入`);
    }
  }
  if (kind === "outputs") {
    const replaced = index < ports.length ? ports[index] : undefined;
    if (index < ports.length && replaced === variableName) {
      return doc;
    }
    if (!transfer) {
      if (index < ports.length && typeof replaced === "string") {
        const readers = portUsers(doc, path, replaced).readers;
        if (readers.length > 0) {
          const list = readers.map((name) => `"${name}"`).join("、");
          fail(path, `变量 "${replaced}" 仍被模块 ${list} 读取，不能替换输出端口`);
        }
      }
      const writers = portUsers(doc, path, variableName).writers;
      if (writers.length > 0) {
        const list = writers.map((name) => `"${name}"`).join("、");
        fail(path, `变量 "${variableName}" 已有写入者（模块 ${list}），不能重复写入`);
      }
    }
  }
  if (index === ports.length) {
    ports.push(variableName);
  } else {
    ports[index] = variableName;
  }
  // A node loaded without the key has no array to mutate in place, so the
  // new array is attached back; assigning an existing array is a no-op.
  node[kind] = ports;
  return doc;
}

/**
 * Remove one port from a module. `kind` is "inputs" or "outputs" and
 * `index` must address an existing port. Removing an output is refused while
 * any visible leaf module still reads that variable, in this scope or in an
 * ancestor, sibling or descendant scope that resolves the name to the same
 * declaration: this operation detaches only the output port, so its readers
 * would lose that connection while the variable and the module stay. Rewire
 * those readers first, or delete the whole leaf module with `removeModule`,
 * which keeps both the variable and every downstream connection. Ports after
 * the removed one shift down, so an index is never silently reused.
 */
export function removePort(doc, path, moduleName, kind, index) {
  const scope = getScope(doc, path);
  if (!PORT_KEYS.includes(kind)) {
    fail(path, `模块 "${moduleName}" 的端口类型必须是 inputs 或 outputs`);
  }
  if (!Object.hasOwn(scope.modules, moduleName)) {
    fail(path, `模块 "${moduleName}" 不存在`);
  }
  const node = scope.modules[moduleName];
  if (isSubgraph(node)) {
    fail(path, `节点 "${moduleName}" 不是模块`);
  }
  const ports = node[kind];
  if (!Array.isArray(ports)) {
    fail(path, `模块 "${moduleName}" 没有 ${kind} 端口可移除`);
  }
  if (!Number.isInteger(index) || index < 0 || index >= ports.length) {
    fail(path, `模块 "${moduleName}" 的 ${kind} 端口下标 ${index} 越界`);
  }
  const removed = ports[index];
  if (kind === "outputs" && typeof removed === "string") {
    const readers = portUsers(doc, path, removed).readers;
    if (readers.length > 0) {
      const list = readers.map((name) => `"${name}"`).join("、");
      fail(path, `变量 "${removed}" 仍被模块 ${list} 读取，不能移除输出端口`);
    }
  }
  ports.splice(index, 1);
  return doc;
}

/**
 * Replace one configuration field on an existing module. The field must
 * already exist on the node (created from the op catalog): a form typo is an
 * error, not a new unknown key the server would silently reject later.
 */
export function setModuleField(doc, path, name, field, value) {
  const scope = getScope(doc, path);
  if (!Object.hasOwn(scope.modules, name)) {
    fail(path, `模块 "${name}" 不存在`);
  }
  const node = scope.modules[name];
  if (isSubgraph(node)) {
    fail(path, `节点 "${name}" 不是模块`);
  }
  if (typeof field !== "string" || RESERVED_MODULE_KEYS.includes(field)) {
    fail(path, `模块 "${name}" 不支持字段 "${field}"`);
  }
  if (!Object.hasOwn(node, field)) {
    fail(path, `模块 "${name}" 没有字段 "${field}"`);
  }
  node[field] = value;
  return doc;
}

/**
 * The default the catalog reports for one field, copied for the document.
 * A field the catalog could not carry as JSON (a factory default) reports
 * `null`, so seeding is always JSON-safe.
 */
export function catalogFieldDefault(field) {
  if (!isPlainObject(field)) {
    return null;
  }
  const value = Object.hasOwn(field, "default") ? field.default : null;
  return value === undefined ? null : cloneJson(value);
}

/**
 * Whether a catalog field's default was degraded to `null` because the wire
 * cannot carry it (a factory default, or another non-JSON default). Such a
 * field is optional and non-nullable, so a strict module may reject `null`.
 */
export function isFactoryField(field) {
  if (!isPlainObject(field)) {
    return false;
  }
  if (field.required !== false || field.nullable !== false) {
    return false;
  }
  return field.default === null || field.default === undefined;
}

const EMPTY_FIELD_VALUES = { bool: false, int: 0, float: 0, str: "", json: [] };

/**
 * A type-appropriate empty value for a factory field whose `null` default
 * the server rejected; unknown catalog types fall back to `null`.
 */
export function emptyFieldValue(type) {
  return Object.hasOwn(EMPTY_FIELD_VALUES, type)
    ? cloneJson(EMPTY_FIELD_VALUES[type])
    : null;
}

/**
 * Seed the catalog fields missing from a module node so `setModuleField` can
 * stay strict while a node loaded without optional fields is still editable.
 *
 * Without a `target`, every missing non-factory field gets its catalog
 * default; factory defaults are omitted because the wire cannot carry them
 * and the server must apply the real factory value itself (R8). With a
 * `target` naming the field the user is editing, only that field is seeded,
 * and a factory field gets a type-appropriate empty until the typed value
 * arrives.
 */
export function seedModuleFields(doc, path, name, fields, target = null) {
  const scope = getScope(doc, path);
  if (!Object.hasOwn(scope.modules, name)) {
    fail(path, `模块 "${name}" 不存在`);
  }
  const node = scope.modules[name];
  if (isSubgraph(node)) {
    fail(path, `节点 "${name}" 不是模块`);
  }
  if (!Array.isArray(fields)) {
    fail(path, `模块 "${name}" 的字段描述必须是数组`);
  }
  for (const field of fields) {
    if (!isPlainObject(field) || typeof field.name !== "string" || field.name === "") {
      continue;
    }
    if (RESERVED_MODULE_KEYS.includes(field.name)) {
      continue;
    }
    if (Object.hasOwn(node, field.name)) {
      continue;
    }
    // A factory default is not callable here, and materialising an empty
    // value would silently replace the real default, so it is omitted unless
    // the user is editing exactly that field: then a type-appropriate empty
    // stands in until the typed value arrives.
    if (target === null) {
      if (isFactoryField(field)) {
        continue;
      }
      node[field.name] = catalogFieldDefault(field);
      continue;
    }
    if (field.name !== target) {
      continue;
    }
    node[field.name] = isFactoryField(field)
      ? emptyFieldValue(field.type)
      : catalogFieldDefault(field);
  }
  return doc;
}

/**
 * Delete a module or a whole subgraph. Deleting a leaf removes only that
 * module node: outputs name independently declared variables, so the variable
 * declarations stay and every downstream reader keeps its connections exactly
 * as written, including repeated inputs, extra metadata and readers in nested
 * scopes. Reading an output therefore never blocks operator deletion; only
 * `removePort` guards the output port itself. A subgraph is one node and
 * always goes as a whole.
 */
export function removeModule(doc, path, name) {
  const scope = getScope(doc, path);
  if (!Object.hasOwn(scope.modules, name)) {
    fail(path, `模块 "${name}" 不存在`);
  }
  delete scope.modules[name];
  return doc;
}

/**
 * Atomically delete selected modules, subgraphs and variables in the scope at
 * `path`. Items are `{kind, name, path}`; only this scope is touched, so an
 * inherited outer variable or an item from another layer is refused, and a
 * variable still referenced by a remaining node (including descendants) is
 * protected. Modules/subgraphs are removed before variables so selected
 * producer ports do not block their selected output; the two scope dictionaries
 * are staged on shallow copies and committed once, so any failure leaves `doc`
 * unchanged. Reuses removeModule/removeVariable existence and reference rules.
 */
export function removeSelection(doc, path, items) {
  const scope = getScope(doc, path);
  if (!Array.isArray(items)) {
    fail(path, "选区必须是数组");
  }
  if (items.length === 0) {
    return doc;
  }

  const normalized = [];
  const seen = new Set();
  for (const item of items) {
    if (!isPlainObject(item)) {
      fail(path, "选区项必须是对象");
    }
    const { kind, name } = item;
    if (kind !== "module" && kind !== "subgraph" && kind !== "variable") {
      fail(path, "选区项类型必须是 module、subgraph 或 variable");
    }
    if (typeof name !== "string" || name.trim() === "") {
      fail(path, "选区项名称必须是非空字符串");
    }
    if (!Array.isArray(item.path)) {
      fail(path, "选区项的作用域路径必须是数组");
    }
    for (const segment of item.path) {
      if (typeof segment !== "string" || segment.length === 0) {
        fail(path, "选区项作用域路径的每一段必须是非空字符串");
      }
    }
    const sameLayer = item.path.length === path.length
      && item.path.every((segment, index) => segment === path[index]);
    if (!sameLayer) {
      fail(path, "批量删除只处理当前作用域，不能删除其他作用域的选区项");
    }
    const key = JSON.stringify([kind, ...item.path, name]);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    normalized.push({ kind, name });
  }

  const moduleItems = normalized.filter((item) => item.kind !== "variable");
  const variableItems = normalized.filter((item) => item.kind === "variable");

  // Stage on copies; the real scope is reassigned only at commit.
  const modules = { ...scope.modules };
  const variables = { ...scope.variables };
  const staged = { ...scope, modules, variables };

  // Modules/subgraphs first; verify actual node kind matches the item.
  for (const item of moduleItems) {
    if (!Object.hasOwn(modules, item.name)) {
      fail(path, `模块 "${item.name}" 不存在`);
    }
    const node = modules[item.name];
    const nodeIsSubgraph = isSubgraph(node);
    if (item.kind === "module" && nodeIsSubgraph) {
      fail(path, `节点 "${item.name}" 是子图，不是模块`);
    }
    if (item.kind === "subgraph" && !nodeIsSubgraph) {
      fail(path, `节点 "${item.name}" 是模块，不是子图`);
    }
    delete modules[item.name];
  }

  for (const item of variableItems) {
    removeLocalVariable(staged, path, item.name);
  }

  scope.modules = modules;
  scope.variables = variables;
  return doc;
}

/**
 * Copy `doc` without the modules named by `refs` (each `{path, name}`).
 * The web editor sends non-draft documents to the server this way: a local
 * draft node must never ride along in a whole-document PUT.
 */
export function withoutModules(doc, refs) {
  const copy = cloneJson(doc);
  for (const ref of normalizeModuleRefs(refs)) {
    const scope = scopeAt(copy, ref.path);
    if (scope !== null) {
      delete scope.modules[ref.name];
    }
  }
  return copy;
}

/**
 * Copy `doc` and overlay the modules named by `refs` from `source`. Used to
 * re-merge local draft nodes after the server accepted a PUT reply; a ref
 * missing from either side is skipped.
 */
export function withModules(doc, source, refs) {
  const copy = cloneJson(doc);
  for (const ref of normalizeModuleRefs(refs)) {
    const from = scopeAt(source, ref.path);
    const to = scopeAt(copy, ref.path);
    if (from === null || to === null || !Object.hasOwn(from.modules, ref.name)) {
      continue;
    }
    setOwn(to.modules, ref.name, cloneJson(from.modules[ref.name]));
  }
  return copy;
}

/**
 * Move selected leaf modules of the scope at `path` into a new subgraph.
 *
 * Non-mutating: the input document is never changed, and a fresh document is
 * returned. Boundary inference follows the v2 scope rules:
 *
 * - A variable only written inside is an output: its declaration stays where
 *   it is (the parent graph derives a read-only output port).
 * - A variable only read inside is an input, including a shared input read
 *   both inside and outside (the parent graph derives an input port).
 * - A variable written and read inside becomes private to the new subgraph:
 *   its declaration moves in verbatim (no shape is derived). This is refused
 *   when an unselected module still reads it (fan-out), when the declaration
 *   is inherited from an outer scope, or when a descendant scope still
 *   resolves the name to this declaration.
 *
 * `drafts` names local draft modules in the current scope; selecting one is
 * refused because a draft has no stable ports yet. Every validation runs
 * before anything is copied, so a rejected call leaves the document as it was.
 */
export function groupModulesIntoSubgraph(doc, path, moduleNames, name, drafts = []) {
  const scope = getScope(doc, path);
  if (!Array.isArray(moduleNames)) {
    fail(path, "至少选择一个模块");
  }
  const selected = [];
  const selectedSet = new Set();
  for (const moduleName of moduleNames) {
    if (typeof moduleName !== "string" || moduleName.trim() === "") {
      fail(path, "模块名必须是非空字符串");
    }
    if (selectedSet.has(moduleName)) {
      fail(path, `模块 "${moduleName}" 重复选择`);
    }
    selectedSet.add(moduleName);
    selected.push(moduleName);
  }
  if (selected.length === 0) {
    fail(path, "至少选择一个模块");
  }
  const draftSet = drafts instanceof Set
    ? drafts
    : new Set(Array.isArray(drafts) ? drafts : []);
  for (const moduleName of selected) {
    if (!Object.hasOwn(scope.modules, moduleName)) {
      fail(path, `模块 "${moduleName}" 不存在`);
    }
    if (isSubgraph(scope.modules[moduleName])) {
      fail(path, `节点 "${moduleName}" 是子图，不是模块`);
    }
    if (draftSet.has(moduleName)) {
      fail(path, `模块 "${moduleName}" 是草稿节点，请先完成连线后再建子图`);
    }
  }
  if (typeof name !== "string" || name.trim() === "") {
    fail(path, "子图名称必须是非空字符串");
  }
  if (Object.hasOwn(scope.modules, name)) {
    fail(path, `名称 "${name}" 已存在，请换一个子图名称`);
  }

  const writtenInside = new Set();
  const readInside = new Set();
  const outsideReaders = new Map();
  for (const [moduleName, node] of Object.entries(scope.modules)) {
    if (isSubgraph(node)) {
      continue;
    }
    const inputs = Array.isArray(node.inputs) ? node.inputs : [];
    const outputs = Array.isArray(node.outputs) ? node.outputs : [];
    if (selectedSet.has(moduleName)) {
      for (const port of inputs) {
        readInside.add(port);
      }
      for (const port of outputs) {
        writtenInside.add(port);
      }
      continue;
    }
    for (const port of inputs) {
      if (!outsideReaders.has(port)) {
        outsideReaders.set(port, []);
      }
      const readers = outsideReaders.get(port);
      if (!readers.includes(moduleName)) {
        readers.push(moduleName);
      }
    }
  }

  const privateSet = new Set();
  for (const variable of writtenInside) {
    if (readInside.has(variable)) {
      privateSet.add(variable);
    }
  }
  const orderedPrivate = [];
  for (const variable of Object.keys(scope.variables)) {
    if (privateSet.has(variable)) {
      orderedPrivate.push(variable);
    }
  }
  for (const variable of privateSet) {
    if (!orderedPrivate.includes(variable)) {
      orderedPrivate.push(variable);
    }
  }
  for (const variable of orderedPrivate) {
    const readers = outsideReaders.get(variable) ?? [];
    if (readers.length > 0) {
      const list = readers.map((reader) => `"${reader}"`).join("、");
      fail(
        path,
        `变量 "${variable}" 既被选入模块写入和读取，又仍被未选入的模块 ${list} 读取；请把读取它的外部模块一并选入子图`,
      );
    }
    if (!Object.hasOwn(scope.variables, variable)) {
      fail(
        path,
        `变量 "${variable}" 不是当前作用域的声明（来自外层作用域），不能移入新子图；请先在当前作用域声明它`,
      );
    }
    const reference = descendantReference(scope, variable, [...path]);
    if (reference !== null) {
      fail(
        path,
        `变量 "${variable}" 仍被子作用域 "${label(reference)}" 引用，移入新子图后会悬空；请先处理该子作用域的引用`,
      );
    }
  }

  // Moving direct leaf modules under a new subgraph gives their params/axis
  // references a new direct parent. Bridge only the keys those leaves really
  // reference: the new subgraph declares the parent's definitions and forwards
  // each value with {"$param": key}, so nothing is materialised.
  const referencedParams = new Set();
  for (const moduleName of selected) {
    const node = scope.modules[moduleName];
    if (Object.hasOwn(node, "params") && node.params !== undefined) {
      if (!isPlainObject(node.params)) {
        fail(path, `模块 "${moduleName}" 的 params 必须是对象`);
      }
      for (const [paramName, value] of Object.entries(node.params)) {
        if (!isPlainObject(value)) {
          continue;
        }
        const refName = exactParamRefName(value);
        if (refName === null) {
          fail(path, `模块 "${moduleName}" 的参数 "${paramName}" 引用不合法：必须是 {"$param": 参数名}`);
        }
        referencedParams.add(refName);
      }
    }
    if (isPlainObject(node.axis)) {
      const refName = exactParamRefName(node.axis);
      if (refName === null) {
        fail(path, `模块 "${moduleName}" 的 axis 引用不合法：必须是 {"$param": 参数名}`);
      }
      referencedParams.add(refName);
    }
  }
  let bridgeDefs = null;
  let bridgeParams = null;
  if (referencedParams.size > 0) {
    const sourceDefs = path.length > 0 && isPlainObject(scope.paramDefs) ? scope.paramDefs : null;
    if (Object.hasOwn(scope, "params") && scope.params !== undefined && !isPlainObject(scope.params)) {
      fail(path, "当前作用域的 params 必须是对象");
    }
    const sourceParams = isPlainObject(scope.params) ? scope.params : {};
    for (const key of referencedParams) {
      if (sourceDefs === null || !Object.hasOwn(sourceDefs, key)) {
        fail(path, `模块引用的参数 "${key}" 不在当前作用域的 paramDefs 中`);
      }
      const def = sourceDefs[key];
      const sourceOk = Object.hasOwn(sourceParams, key)
        ? sourceParams[key] !== null && sourceParams[key] !== undefined
        : isPlainObject(def) && Object.hasOwn(def, "default");
      if (!sourceOk) {
        fail(path, `模块引用的参数 "${key}" 在当前作用域没有可解析的值或默认值`);
      }
    }
    bridgeDefs = {};
    bridgeParams = {};
    for (const key of Object.keys(sourceDefs)) {
      if (!referencedParams.has(key)) {
        continue;
      }
      setOwn(bridgeDefs, key, cloneJson(sourceDefs[key]));
      setOwn(bridgeParams, key, { $param: key });
    }
  }

  const next = cloneJson(doc);
  const nextScope = getScope(next, path);
  const privateVariables = {};
  for (const [variable, body] of Object.entries(nextScope.variables)) {
    if (privateSet.has(variable)) {
      setOwn(privateVariables, variable, body);
    }
  }
  const movedModules = {};
  for (const [moduleName, node] of Object.entries(nextScope.modules)) {
    if (selectedSet.has(moduleName)) {
      setOwn(movedModules, moduleName, node);
    }
  }
  for (const variable of Object.keys(privateVariables)) {
    delete nextScope.variables[variable];
  }
  for (const moduleName of Object.keys(movedModules)) {
    delete nextScope.modules[moduleName];
  }
  const newSubgraph = { variables: privateVariables, modules: movedModules };
  if (bridgeDefs !== null) {
    newSubgraph.paramDefs = bridgeDefs;
    newSubgraph.params = bridgeParams;
  }
  setOwn(nextScope.modules, name, newSubgraph);
  return next;
}

// --- shape text -----------------------------------------------------------

/**
 * Parse one shape input: split on commas, trim, drop empties, and turn each
 * purely numeric token into a number. Nothing left means "shape unknown".
 */
export function parseShapeInput(text) {
  if (text === null || text === undefined) {
    return null;
  }
  const tokens = String(text)
    .split(",")
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
  if (tokens.length === 0) {
    return null;
  }
  return tokens.map((token) => (/^\d+$/.test(token) ? Number(token) : token));
}

/** Render a shape as the comma-separated text its editor input shows. */
export function formatShape(shape) {
  if (!Array.isArray(shape)) {
    return "";
  }
  return shape.map((dim) => String(dim)).join(", ");
}

// --- helpers --------------------------------------------------------------

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isScope(node) {
  return isPlainObject(node) && isPlainObject(node.variables) && isPlainObject(node.modules);
}

/** Throw one located error; every message names its scope path. */
function fail(path, message) {
  throw new Error(`${label(path)}: ${message}`);
}

function label(path) {
  return ["top", ...path].join(SCOPE_SEPARATOR);
}

function assertPath(path) {
  if (!Array.isArray(path)) {
    throw new Error("作用域路径必须是数组");
  }
  for (const segment of path) {
    if (typeof segment !== "string" || segment.length === 0) {
      throw new Error("作用域路径的每一段必须是非空字符串");
    }
  }
}

function scopeChain(doc, path) {
  assertPath(path);
  if (!isScope(doc)) {
    throw new Error("文档根不是作用域");
  }
  const scopes = [doc];
  const walked = [];
  for (const segment of path) {
    const parent = scopes[scopes.length - 1];
    if (!Object.hasOwn(parent.modules, segment)) {
      fail(walked, `作用域 "${segment}" 不存在`);
    }
    const node = parent.modules[segment];
    if (!isScope(node)) {
      fail(walked, `节点 "${segment}" 不是作用域`);
    }
    scopes.push(node);
    walked.push(segment);
  }
  return scopes;
}

function copyVariableBody(body) {
  const copy = { ...body };
  if (Array.isArray(body.shape)) {
    copy.shape = [...body.shape];
  }
  return copy;
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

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

/** Define an own data property so special names never touch a prototype. */
function setOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return target;
}

function scopeAt(doc, path) {
  if (!isScope(doc) || !Array.isArray(path)) {
    return null;
  }
  let scope = doc;
  for (const segment of path) {
    if (typeof segment !== "string" || !Object.hasOwn(scope.modules, segment)) {
      return null;
    }
    const node = scope.modules[segment];
    if (!isScope(node)) {
      return null;
    }
    scope = node;
  }
  return scope;
}

function normalizeModuleRefs(refs) {
  if (!Array.isArray(refs)) {
    throw new Error("模块引用必须是数组");
  }
  return refs.map((ref) => {
    if (!isPlainObject(ref) || typeof ref.name !== "string" || ref.name === "") {
      throw new Error("模块引用必须包含非空 name");
    }
    if (!Array.isArray(ref.path)) {
      throw new Error("模块引用的 path 必须是数组");
    }
    for (const segment of ref.path) {
      if (typeof segment !== "string" || segment.length === 0) {
        throw new Error("模块引用路径的每一段必须是非空字符串");
      }
    }
    return { path: ref.path, name: ref.name };
  });
}

function requireName(name, path, kind) {
  if (typeof name !== "string" || name.trim() === "") {
    fail(path, `${kind}名必须是非空字符串`);
  }
}

function requireDtype(dtype, path, name) {
  if (typeof dtype !== "string" || dtype.trim() === "") {
    fail(path, `变量 "${name}" 的 dtype 必须是非空字符串`);
  }
  return dtype;
}

/** Plain-text description: multi-line string, at most 4096 Unicode characters. */
function requireDescription(raw, path, name, field) {
  if (typeof raw !== "string") {
    fail(path, `${name} 的 ${field} 必须是字符串`);
  }
  let count = 0;
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < raw.length ? raw.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1;
      } else {
        fail(path, `${name} 的 ${field} 包含非法的 Unicode 代理项字符`);
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      fail(path, `${name} 的 ${field} 包含非法的 Unicode 代理项字符`);
    }
    count += 1;
  }
  if (count > MAX_DESCRIPTION_CHARS) {
    fail(path, `${name} 的 ${field} 最多 ${MAX_DESCRIPTION_CHARS} 个字符`);
  }
  return raw;
}

function normalizeVariableSpec(spec, path, name) {
  if (!isPlainObject(spec)) {
    fail(path, `变量 "${name}" 的定义必须是对象`);
  }
  const unknown = Object.keys(spec).filter((key) => !VARIABLE_KEYS.includes(key));
  if (unknown.length > 0) {
    fail(path, `变量 "${name}" 不支持字段: ${unknown.join(", ")}`);
  }
  const body = { dtype: requireDtype(spec.dtype, path, name) };
  if (spec.shape !== null && spec.shape !== undefined) {
    body.shape = normalizeShape(spec.shape, path, name);
  }
  if (spec.description !== undefined) {
    body.description = requireDescription(spec.description, path, name, "description");
  }
  return body;
}

function normalizeShape(shape, path, name) {
  if (!Array.isArray(shape)) {
    fail(path, `变量 "${name}" 的 shape 必须是数组或 null`);
  }
  return shape.map((dim, index) => {
    if (typeof dim === "number") {
      if (!Number.isInteger(dim) || dim < 0) {
        fail(path, `变量 "${name}" 的 shape[${index}] 必须是非负整数或表达式`);
      }
      return dim;
    }
    if (typeof dim === "string" && dim.trim() !== "") {
      return dim.trim();
    }
    fail(path, `变量 "${name}" 的 shape[${index}] 必须是非负整数或表达式`);
  });
}

function localVariable(scope, path, name) {
  if (!Object.hasOwn(scope.variables, name)) {
    fail(path, `变量 "${name}" 不存在`);
  }
  return scope.variables[name];
}

function requireModuleName(scope, path, name) {
  requireName(name, path, "模块");
  if (Object.hasOwn(scope.modules, name)) {
    fail(path, `模块 "${name}" 已存在`);
  }
}

function normalizePorts(ports, kind, path, name) {
  if (!Array.isArray(ports)) {
    fail(path, `模块 "${name}" 的 ${kind} 必须是变量名数组`);
  }
  return ports.map((port, index) => {
    if (typeof port !== "string" || port.trim() === "") {
      fail(path, `模块 "${name}" 的 ${kind}[${index}] 必须是变量名`);
    }
    return port;
  });
}

function rejectDuplicateOutputs(outputs, path, name) {
  const seen = new Set();
  for (const output of outputs) {
    if (seen.has(output)) {
      fail(path, `模块 "${name}" 的输出重复: "${output}"`);
    }
    seen.add(output);
  }
}

function findVariableReference(scope, name) {
  for (const [moduleName, node] of Object.entries(scope.modules)) {
    if (isSubgraph(node)) {
      continue;
    }
    for (const kind of PORT_KEYS) {
      const ports = Array.isArray(node[kind]) ? node[kind] : [];
      if (ports.includes(name)) {
        return `模块 "${moduleName}" 的 ${kind} 端口`;
      }
    }
  }
  for (const [moduleName, node] of Object.entries(scope.modules)) {
    if (!isSubgraph(node) || Object.hasOwn(node.variables, name)) {
      continue;
    }
    const reference = findVariableReference(node, name);
    if (reference !== null) {
      return reference;
    }
  }
  return null;
}

/**
 * Rename in one scope: the local declaration first, then every port that
 * still resolves here. A descendant scope that declares the old name itself
 * is shadowing, so neither it nor its subtree is touched.
 */
function renameInScope(scope, oldName, newName) {
  if (Object.hasOwn(scope.variables, oldName)) {
    setOwn(scope.variables, newName, scope.variables[oldName]);
    delete scope.variables[oldName];
  }
  for (const node of Object.values(scope.modules)) {
    if (isSubgraph(node)) {
      if (!Object.hasOwn(node.variables, oldName)) {
        renameInScope(node, oldName, newName);
      }
      continue;
    }
    for (const kind of PORT_KEYS) {
      const ports = Array.isArray(node[kind]) ? node[kind] : [];
      for (let index = 0; index < ports.length; index += 1) {
        if (ports[index] === oldName) {
          ports[index] = newName;
        }
      }
    }
  }
}

/**
 * Find a descendant scope where renaming would rebind a wire: the scope
 * privately declares `newName`, so rewriting an old-name reference under it
 * would make that port resolve to the private new name. Returns the located
 * scope path, or null when the rename is safe. `findVariableReference` walks
 * exactly the references that would be rewritten (it already stops at scopes
 * privately declaring the old name), so validation and mutation agree.
 */
function findRenameConflict(scope, oldName, newName, path) {
  for (const [name, node] of Object.entries(scope.modules)) {
    if (!isSubgraph(node)) {
      continue;
    }
    if (Object.hasOwn(node.variables, oldName)) {
      // The subtree resolves the old name privately: nothing there is rewritten.
      continue;
    }
    if (Object.hasOwn(node.variables, newName)) {
      if (findVariableReference(node, oldName) !== null) {
        return [...path, name];
      }
      continue;
    }
    const conflict = findRenameConflict(node, oldName, newName, [...path, name]);
    if (conflict !== null) {
      return conflict;
    }
  }
  return null;
}

/**
 * First descendant scope path whose modules still resolve `variable` to a
 * declaration outside that descendant (shadowing stops the walk), or null.
 */
function descendantReference(scope, variable, path) {
  for (const moduleName of Object.keys(scope.modules).sort()) {
    const node = scope.modules[moduleName];
    if (!isSubgraph(node)) {
      continue;
    }
    const childPath = [...path, moduleName];
    if (Object.hasOwn(node.variables, variable)) {
      // Shadowed: everything below resolves to this private declaration.
      continue;
    }
    for (const leaf of Object.values(node.modules)) {
      if (isSubgraph(leaf)) {
        continue;
      }
      const ports = [
        ...(Array.isArray(leaf.inputs) ? leaf.inputs : []),
        ...(Array.isArray(leaf.outputs) ? leaf.outputs : []),
      ];
      if (ports.includes(variable)) {
        return childPath;
      }
    }
    const deeper = descendantReference(node, variable, childPath);
    if (deeper !== null) {
      return deeper;
    }
  }
  return null;
}
