/**
 * Pure in-page clipboard and copy semantics for the VariAI canvas.
 *
 * DOM-free and dependency-free so every rule runs under `node --test`. The
 * clipboard is a private JSON snapshot: capture and paste never mutate their
 * inputs, and every result owns fresh nested objects. Scope and variable
 * names follow the same lexical shadowing rules as `doc.mjs`; names that look
 * like Object.prototype keys (`__proto__`, `constructor`) are handled as own
 * data properties with `Object.defineProperty`, never through assignment.
 */

const CLIPBOARD_VERSION = 1;
const KINDS = ["variable", "module", "subgraph"];
const ORIGIN_FIELDS = ["moduleId", "version", "definitionDigest", "moduleName"];
const SCOPE_SEPARATOR = " › ";

/**
 * The first free `name_copy`, then `name_copy_2`, `name_copy_3`, ...
 * `occupied` is a Set or an array of already used names.
 */
export function copyName(name, occupied) {
  const taken = occupied instanceof Set
    ? occupied
    : new Set(Array.isArray(occupied) ? occupied : []);
  const base = String(name) + "_copy";
  if (!taken.has(base)) {
    return base;
  }
  let counter = 2;
  while (taken.has(base + "_" + counter)) {
    counter += 1;
  }
  return base + "_" + counter;
}

/**
 * Validate a selection and snapshot it as an independent clipboard object.
 * A selection item is `{kind, name}` with an optional `path` equal to the
 * scope path. Nodes are deep copied at the moment of capture; bindings only
 * contribute relative origin hints and drafts only relative module paths.
 * `shapes` is the optional same-scope inferred shape table; it pins only
 * independent selected variable declarations (never copied writers' outputs).
 */
export function captureClipboard(doc, path, selection, drafts = new Set(), bindings = [], shapes = {}) {
  try {
    if (!isValidPath(path)) {
      return failure("copy-invalid", "作用域路径不合法：必须是数组，且每一段为非空字符串");
    }
    const chain = scopeChain(doc, path);
    if (chain === null) {
      return failure("copy-invalid", "作用域「" + label(path) + "」不存在或不是作用域");
    }
    if (!Array.isArray(selection) || selection.length === 0) {
      return failure("copy-invalid", "作用域「" + label(path) + "」中没有可复制的选中项");
    }
    const scope = chain[chain.length - 1];
    const visible = visibleVariableMap(chain);
    const issues = [];
    const normalized = [];
    const seen = new Set();

    for (const item of selection) {
      if (!isPlainObject(item)) {
        issues.push({ code: "copy-invalid", message: "作用域「" + label(path) + "」的选中项不合法：必须包含 kind 与 name" });
        continue;
      }
      const kind = ownGet(item, "kind");
      const name = ownGet(item, "name");
      if (!KINDS.includes(kind)) {
        issues.push({
          code: "copy-invalid",
          message: "作用域「" + label(path) + "」的选中项类型「" + String(kind) + "」不合法：必须是变量、模块或子图",
        });
        continue;
      }
      if (typeof name !== "string" || name.trim() === "") {
        issues.push({ code: "copy-invalid", message: "作用域「" + label(path) + "」的选中项名称必须是非空字符串" });
        continue;
      }
      if (Object.hasOwn(item, "path") && item.path !== undefined) {
        if (!isValidPath(item.path) || !samePath(item.path, path)) {
          issues.push({
            code: "copy-invalid",
            message: "选中项「" + name + "」的作用域路径与当前作用域「" + label(path) + "」不一致",
          });
          continue;
        }
      }
      const selectionKey = JSON.stringify([kind, name]);
      if (seen.has(selectionKey)) {
        issues.push({
          code: "copy-invalid",
          message: "作用域「" + label(path) + "」中重复选择了「" + name + "」",
        });
        continue;
      }
      if (kind === "variable") {
        if (!visible.has(name)) {
          issues.push({
            code: "copy-invalid",
            message: "变量「" + name + "」在作用域「" + label(path) + "」中不可见",
          });
          continue;
        }
        if (copyVariableBody(visible.get(name)) === null) {
          issues.push({
            code: "copy-invalid",
            message: "变量「" + name + "」在作用域「" + label(path) + "」中的声明不合法",
          });
          continue;
        }
      } else {
        if (!Object.hasOwn(scope.modules, name)) {
          issues.push({
            code: "copy-invalid",
            message: "节点「" + name + "」在作用域「" + label(path) + "」中不存在",
          });
          continue;
        }
        const node = ownGet(scope.modules, name);
        if (kind === "module") {
          if (isSubgraph(node)) {
            issues.push({
              code: "copy-invalid",
              message: "节点「" + name + "」在作用域「" + label(path) + "」中是子图，不能按模块复制",
            });
            continue;
          }
          if (!isPlainObject(node)) {
            issues.push({
              code: "copy-invalid",
              message: "节点「" + name + "」在作用域「" + label(path) + "」中不是有效的模块",
            });
            continue;
          }
        } else if (!isSubgraph(node)) {
          issues.push({
            code: "copy-invalid",
            message: "节点「" + name + "」在作用域「" + label(path) + "」中不是子图，不能按子图复制",
          });
          continue;
        }
      }
      seen.add(selectionKey);
      normalized.push({ kind, name });
    }
    if (issues.length > 0) {
      return { ok: false, issues };
    }

    const moduleRoots = normalized
      .filter((item) => item.kind !== "variable")
      .map((item) => item.name);
    const draftKeySet = new Set(listFromSet(drafts).filter((key) => typeof key === "string"));

    const relativeDrafts = [];
    const seenDrafts = new Set();
    for (const key of draftKeySet) {
      let segments;
      try {
        segments = JSON.parse(key);
      } catch {
        continue;
      }
      if (!isValidSegments(segments)) {
        continue;
      }
      for (const rootName of moduleRoots) {
        const absoluteRoot = [...path, rootName];
        if (segments.length >= absoluteRoot.length && isPrefix(absoluteRoot, segments)) {
          const relative = segments.slice(path.length);
          const relativeKey = JSON.stringify(relative);
          if (!seenDrafts.has(relativeKey)) {
            seenDrafts.add(relativeKey);
            relativeDrafts.push(relative);
          }
          break;
        }
      }
    }

    // A selected variable that is also produced by a co-selected non-draft
    // writer stays unpinned: the copied writer derives its shape in the target
    // graph. Every other selected variable becomes an independent input, so
    // an inferred shape from the same-scope table is materialised on the copy.
    const generatedByNonDraft = new Set();
    for (const rootName of moduleRoots) {
      const absoluteRoot = [...path, rootName];
      if (draftKeySet.has(JSON.stringify(absoluteRoot))) {
        continue;
      }
      collectNonDraftExternalOutputs(
        ownGet(scope.modules, rootName),
        absoluteRoot,
        draftKeySet,
        generatedByNonDraft,
      );
    }

    const variables = {};
    const nodes = {};
    for (const item of normalized) {
      if (item.kind === "variable") {
        const body = copyVariableBody(visible.get(item.name));
        if (!generatedByNonDraft.has(item.name) && !hasNonEmptyShape(body)) {
          const pin = inferredShapeFor(shapes, item.name);
          if (pin !== null) {
            setOwn(body, "shape", pin);
          }
        }
        setOwn(variables, item.name, body);
      } else {
        setOwn(nodes, item.name, clone(ownGet(scope.modules, item.name)));
      }
    }

    const origins = [];
    const seenOrigins = new Set();
    const bindingList = Array.isArray(bindings) ? bindings : [];
    for (const binding of bindingList) {
      if (!isPlainObject(binding)) {
        continue;
      }
      const bindingName = ownGet(binding, "name");
      const rawPath = ownGet(binding, "path");
      const bindingPath = rawPath === undefined ? [] : rawPath;
      if (typeof bindingName !== "string" || bindingName === ""
        || !Array.isArray(bindingPath) || !isValidSegments(bindingPath)) {
        continue;
      }
      const absoluteRoot = [...bindingPath, bindingName];
      let matched = null;
      for (const rootName of moduleRoots) {
        const selectedRoot = [...path, rootName];
        if (absoluteRoot.length >= selectedRoot.length && isPrefix(selectedRoot, absoluteRoot)) {
          matched = absoluteRoot.slice(path.length);
          break;
        }
      }
      if (matched === null) {
        continue;
      }
      const originKey = JSON.stringify(matched);
      if (seenOrigins.has(originKey)) {
        continue;
      }
      seenOrigins.add(originKey);
      const origin = {
        segments: matched.slice(0, -1).slice(),
        name: matched[matched.length - 1],
      };
      for (const field of ORIGIN_FIELDS) {
        setOwn(origin, field, clone(ownGet(binding, field)));
      }
      origins.push(origin);
    }

    const selectionSnapshot = normalized.map((item) => {
      const copy = {};
      setOwn(copy, "kind", item.kind);
      setOwn(copy, "name", item.name);
      return copy;
    });
    return {
      ok: true,
      clipboard: {
        version: CLIPBOARD_VERSION,
        sourcePath: [...path],
        selection: selectionSnapshot,
        variables,
        nodes,
        drafts: relativeDrafts,
        origins,
      },
    };
  } catch (error) {
    return failure("copy-invalid", "无法创建剪贴板快照：" + errorMessage(error));
  }
}

/**
 * Paste a snapshot into the same scope path it was captured from.
 *
 * Selected variables are copied into the target scope under fresh names.
 * Every unshadowed external output written by a copied subtree also gets a
 * fresh target-scope declaration, so internal writers keep their wiring and
 * original readers never gain a second writer. Shared external inputs keep
 * their names and must still be visible at the target scope.
 */
export function pasteClipboard(doc, path, clipboard, drafts = new Set(), names = {}) {
  try {
    if (!isValidPath(path)) {
      return failure("copy-invalid", "作用域路径不合法：必须是数组，且每一段为非空字符串");
    }
    if (!isPlainObject(clipboard)) {
      return failure("copy-invalid", "剪贴板快照不合法");
    }
    const sourcePath = ownGet(clipboard, "sourcePath");
    if (!isValidPath(sourcePath)) {
      return failure("copy-invalid", "剪贴板快照的来源作用域路径不合法");
    }
    if (!samePath(path, sourcePath)) {
      return failure(
        "copy-scope",
        "剪贴板来自作用域「" + label(sourcePath) + "」，不能在作用域「" + label(path) + "」粘贴："
          + "跨作用域粘贴会把自由引用绑定到目标作用域的同名参数或变量，已显式拒绝",
      );
    }
    if (ownGet(clipboard, "version") !== CLIPBOARD_VERSION) {
      return failure("copy-invalid", "剪贴板快照版本不受支持");
    }
    const clipboardSelection = ownGet(clipboard, "selection");
    if (!Array.isArray(clipboardSelection) || clipboardSelection.length === 0) {
      return failure("copy-invalid", "作用域「" + label(path) + "」的剪贴板中没有可粘贴的选中项");
    }
    const clipboardVariables = ownGet(clipboard, "variables");
    const clipboardNodes = ownGet(clipboard, "nodes");
    if (!isPlainObject(clipboardVariables) || !isPlainObject(clipboardNodes)) {
      return failure("copy-invalid", "剪贴板快照缺少变量或节点数据");
    }
    const clipboardDrafts = ownGet(clipboard, "drafts");
    const clipboardOrigins = ownGet(clipboard, "origins");
    if (!Array.isArray(clipboardDrafts) || !Array.isArray(clipboardOrigins)) {
      return failure("copy-invalid", "剪贴板快照中的草稿或来源数据不合法");
    }

    const selection = [];
    const seenSelection = new Set();
    for (const item of clipboardSelection) {
      if (!isPlainObject(item)) {
        return failure("copy-invalid", "剪贴板快照中的选中项不合法");
      }
      const kind = ownGet(item, "kind");
      const name = ownGet(item, "name");
      if (!KINDS.includes(kind) || typeof name !== "string" || name.trim() === "") {
        return failure("copy-invalid", "剪贴板快照中的选中项不合法");
      }
      const selectionKey = JSON.stringify([kind, name]);
      if (seenSelection.has(selectionKey)) {
        return failure("copy-invalid", "剪贴板快照中「" + name + "」重复选择");
      }
      seenSelection.add(selectionKey);
      if (kind === "variable") {
        if (!Object.hasOwn(clipboardVariables, name)
          || copyVariableBody(ownGet(clipboardVariables, name)) === null) {
          return failure("copy-invalid", "剪贴板快照中的变量「" + name + "」不存在或不合法");
        }
      } else {
        if (!Object.hasOwn(clipboardNodes, name)) {
          return failure("copy-invalid", "剪贴板快照中的节点「" + name + "」不存在");
        }
        const node = ownGet(clipboardNodes, name);
        if (!isPlainObject(node)) {
          return failure("copy-invalid", "剪贴板快照中的节点「" + name + "」不合法");
        }
        if (kind === "module" && isSubgraph(node)) {
          return failure("copy-invalid", "剪贴板快照中的节点「" + name + "」是子图，不是模块");
        }
        if (kind === "subgraph" && !isSubgraph(node)) {
          return failure("copy-invalid", "剪贴板快照中的节点「" + name + "」不是子图");
        }
      }
      selection.push({ kind, name });
    }

    const normalizedClipboardDrafts = [];
    for (const relative of clipboardDrafts) {
      if (!Array.isArray(relative) || relative.length === 0 || !isValidSegments(relative)) {
        return failure("copy-invalid", "剪贴板快照中的草稿路径不合法");
      }
      normalizedClipboardDrafts.push([...relative]);
    }
    const normalizedClipboardOrigins = [];
    for (const origin of clipboardOrigins) {
      if (!isPlainObject(origin)) {
        return failure("copy-invalid", "剪贴板快照中的来源提示不合法");
      }
      const segments = ownGet(origin, "segments");
      const name = ownGet(origin, "name");
      if (!Array.isArray(segments) || !isValidSegments(segments)
        || typeof name !== "string" || name.trim() === "") {
        return failure("copy-invalid", "剪贴板快照中的来源提示不合法");
      }
      normalizedClipboardOrigins.push({ segments: [...segments], name, source: origin });
    }

    const targetChain = scopeChain(doc, path);
    if (targetChain === null) {
      return failure("copy-invalid", "作用域「" + label(path) + "」不存在或不是作用域");
    }
    const targetVisible = visibleVariableMap(targetChain);
    const next = clone(doc);
    const nextChain = scopeChain(next, path);
    const nextScope = nextChain[nextChain.length - 1];

    const inputDraftKeys = listFromSet(drafts);
    const targetDraftNames = draftNamesAtTarget(inputDraftKeys, path);
    const selectedVariables = selection.filter((item) => item.kind === "variable");
    const selectedRoots = selection.filter((item) => item.kind !== "variable");

    // A pasted node becomes a direct child of the target scope, so its own
    // params/axis references are resolved against that scope.  Check every
    // free reference before allocating names: a missing or changed target
    // parameter must be refused explicitly, never captured by a same-named
    // parameter.  References inside a copied subgraph resolve against that
    // subgraph's own copied params and are therefore self-contained.
    const targetScope = targetChain[targetChain.length - 1];
    const freeIssues = freeReferenceIssues(selectedRoots, clipboardNodes, path, targetScope);
    if (freeIssues.length > 0) {
      return { ok: false, issues: freeIssues };
    }

    const privateVariableNames = new Set();
    for (const item of selectedRoots) {
      collectPrivateVariableNames(ownGet(clipboardNodes, item.name), privateVariableNames);
    }
    const draftNameReservation = new Set(targetDraftNames);
    for (const relative of normalizedClipboardDrafts) {
      draftNameReservation.add(relative[relative.length - 1]);
    }
    const variableOccupied = new Set(targetVisible.keys());
    for (const name of privateVariableNames) {
      variableOccupied.add(name);
    }
    for (const name of draftNameReservation) {
      variableOccupied.add(name);
    }
    const moduleOccupied = new Set(Object.keys(nextScope.modules));
    for (const name of targetDraftNames) {
      moduleOccupied.add(name);
    }

    const providedNames = normalizeNames(names);
    const issues = [];
    const reservedVariables = new Map();
    for (const item of selectedVariables) {
      if (!Object.hasOwn(providedNames.variables, item.name)) {
        continue;
      }
      const value = ownGet(providedNames.variables, item.name);
      if (!isValidNewName(value)) {
        issues.push({
          code: "name-invalid",
          message: "变量「" + item.name + "」在作用域「" + label(path) + "」中的新名称不能为空",
        });
      } else if (variableOccupied.has(value)) {
        issues.push({
          code: "name-exists",
          message: "变量「" + item.name + "」的新名称「" + value + "」在当前作用域「" + label(path) + "」已被占用",
        });
      } else {
        variableOccupied.add(value);
        reservedVariables.set(item.name, value);
      }
    }
    const reservedModules = new Map();
    for (const item of selectedRoots) {
      if (!Object.hasOwn(providedNames.modules, item.name)) {
        continue;
      }
      const value = ownGet(providedNames.modules, item.name);
      if (!isValidNewName(value)) {
        issues.push({
          code: "name-invalid",
          message: "模块「" + item.name + "」在作用域「" + label(path) + "」中的新名称不能为空",
        });
      } else if (moduleOccupied.has(value)) {
        issues.push({
          code: "name-exists",
          message: "模块「" + item.name + "」的新名称「" + value + "」在当前作用域「" + label(path) + "」已被占用",
        });
      } else {
        moduleOccupied.add(value);
        reservedModules.set(item.name, value);
      }
    }
    if (issues.length > 0) {
      return { ok: false, issues };
    }

    const variableMap = new Map();
    const selectedVariableDecls = [];
    for (const item of selectedVariables) {
      let newName = reservedVariables.get(item.name);
      if (newName === undefined) {
        newName = copyName(item.name, variableOccupied);
        variableOccupied.add(newName);
      }
      variableMap.set(item.name, newName);
      const body = copyVariableBody(ownGet(clipboardVariables, item.name));
      selectedVariableDecls.push({ oldName: item.name, newName, body: clone(body) });
    }
    const moduleMap = new Map();
    for (const item of selectedRoots) {
      let newName = reservedModules.get(item.name);
      if (newName === undefined) {
        newName = copyName(item.name, moduleOccupied);
        moduleOccupied.add(newName);
      }
      moduleMap.set(item.name, newName);
    }

    const workingNodes = new Map();
    for (const item of selectedRoots) {
      workingNodes.set(item.name, clone(ownGet(clipboardNodes, item.name)));
    }

    const runtimeIssues = [];
    const reportedMissing = new Set();
    const outputDecls = [];
    function reportMissing(variableName) {
      if (reportedMissing.has(variableName)) {
        return;
      }
      reportedMissing.add(variableName);
      runtimeIssues.push({
        code: "external-missing",
        message: "共享外部变量「" + variableName + "」在当前作用域「" + label(path) + "」已不可见",
      });
    }
    function allocateOutputVariable(oldName) {
      if (variableMap.has(oldName)) {
        return;
      }
      const rawBody = targetVisible.get(oldName);
      if (rawBody === undefined) {
        reportMissing(oldName);
        return;
      }
      const body = copyVariableBody(rawBody);
      if (body === null) {
        reportMissing(oldName);
        return;
      }
      const newName = copyName(oldName, variableOccupied);
      variableOccupied.add(newName);
      variableMap.set(oldName, newName);
      outputDecls.push({ oldName, newName, body });
    }
    function scanOutputs(node, shadowed) {
      if (isSubgraph(node)) {
        const own = new Set(shadowed);
        for (const name of Object.keys(node.variables)) {
          own.add(name);
        }
        for (const childName of Object.keys(node.modules)) {
          scanOutputs(ownGet(node.modules, childName), own);
        }
        return;
      }
      if (!isPlainObject(node)) {
        return;
      }
      const outputs = Array.isArray(node.outputs) ? node.outputs : [];
      for (const port of outputs) {
        if (typeof port !== "string" || shadowed.has(port)) {
          continue;
        }
        allocateOutputVariable(port);
      }
    }
    function rewritePorts(node, shadowed) {
      if (isSubgraph(node)) {
        const own = new Set(shadowed);
        for (const name of Object.keys(node.variables)) {
          own.add(name);
        }
        for (const childName of Object.keys(node.modules)) {
          rewritePorts(ownGet(node.modules, childName), own);
        }
        return;
      }
      if (!isPlainObject(node)) {
        return;
      }
      for (const kind of ["inputs", "outputs"]) {
        const ports = ownGet(node, kind);
        if (!Array.isArray(ports)) {
          continue;
        }
        for (let index = 0; index < ports.length; index += 1) {
          const port = ports[index];
          if (typeof port !== "string" || shadowed.has(port)) {
            continue;
          }
          if (variableMap.has(port)) {
            ports[index] = variableMap.get(port);
          } else if (!targetVisible.has(port)) {
            reportMissing(port);
          }
        }
      }
    }
    for (const item of selectedRoots) {
      scanOutputs(workingNodes.get(item.name), new Set());
    }
    for (const item of selectedRoots) {
      rewritePorts(workingNodes.get(item.name), new Set());
    }
    if (runtimeIssues.length > 0) {
      return { ok: false, issues: runtimeIssues };
    }

    const nextDrafts = drafts instanceof Set
      ? new Set(drafts)
      : new Set(Array.isArray(drafts) ? drafts : []);
    const createdDrafts = [];
    for (const relative of normalizedClipboardDrafts) {
      if (!moduleMap.has(relative[0])) {
        return failure("copy-invalid", "剪贴板快照中的草稿路径不在复制的节点下");
      }
      const mapped = [moduleMap.get(relative[0]), ...relative.slice(1)];
      const key = JSON.stringify([...path, ...mapped]);
      nextDrafts.add(key);
      if (!createdDrafts.includes(key)) {
        createdDrafts.push(key);
      }
    }
    const resultOrigins = [];
    for (const origin of normalizedClipboardOrigins) {
      const relativeFull = [...origin.segments, origin.name];
      if (!moduleMap.has(relativeFull[0])) {
        return failure("copy-invalid", "剪贴板快照中的来源节点不在复制的节点下");
      }
      const mapped = [moduleMap.get(relativeFull[0]), ...relativeFull.slice(1)];
      const resultOrigin = {
        path: [...path, ...mapped.slice(0, -1)],
        name: mapped[mapped.length - 1],
      };
      for (const field of ORIGIN_FIELDS) {
        setOwn(resultOrigin, field, clone(ownGet(origin.source, field)));
      }
      resultOrigins.push(resultOrigin);
    }

    for (const declaration of selectedVariableDecls) {
      setOwn(nextScope.variables, declaration.newName, declaration.body);
    }
    for (const declaration of outputDecls) {
      setOwn(nextScope.variables, declaration.newName, declaration.body);
    }
    for (const item of selectedRoots) {
      setOwn(nextScope.modules, moduleMap.get(item.name), workingNodes.get(item.name));
    }

    const resultSelection = selection.map((item) => {
      const newName = item.kind === "variable"
        ? variableMap.get(item.name)
        : moduleMap.get(item.name);
      return { kind: item.kind, name: newName, path: [...path] };
    });
    const created = {
      modules: selectedRoots.map((item) => moduleMap.get(item.name)),
      variables: [
        ...selectedVariableDecls.map((declaration) => declaration.newName),
        ...outputDecls.map((declaration) => declaration.newName),
      ],
      drafts: createdDrafts,
    };
    const draftRootNames = new Set(
      normalizedClipboardDrafts.filter((relative) => relative.length === 1).map((relative) => relative[0]),
    );
    const hasNonDraftRoot = selectedRoots.some((item) => !draftRootNames.has(item.name));
    const needsPut = created.variables.length > 0 || hasNonDraftRoot;
    return {
      ok: true,
      doc: next,
      drafts: nextDrafts,
      selection: resultSelection,
      origins: resultOrigins,
      created,
      variableMap: new Map(variableMap),
      needsPut,
    };
  } catch (error) {
    return failure("copy-invalid", "无法粘贴剪贴板快照：" + errorMessage(error));
  }
}

// --- helpers --------------------------------------------------------------

function failure(code, message) {
  return { ok: false, issues: [{ code, message }] };
}

function errorMessage(error) {
  return error && typeof error.message === "string" ? error.message : String(error);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function setOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return target;
}

function ownGet(target, key) {
  return isPlainObject(target) && Object.hasOwn(target, key) ? target[key] : undefined;
}

function clone(value) {
  if (Array.isArray(value)) {
    return value.map((item) => clone(item));
  }
  if (value !== null && typeof value === "object") {
    const copy = {};
    for (const key of Object.keys(value)) {
      setOwn(copy, key, clone(value[key]));
    }
    return copy;
  }
  return value;
}

function isValidSegments(segments) {
  return Array.isArray(segments)
    && segments.every((segment) => typeof segment === "string" && segment.length > 0);
}

function isValidPath(path) {
  return isValidSegments(path);
}

function samePath(left, right) {
  return Array.isArray(left) && Array.isArray(right)
    && left.length === right.length
    && left.every((segment, index) => segment === right[index]);
}

function isPrefix(prefix, full) {
  return prefix.length <= full.length
    && prefix.every((segment, index) => full[index] === segment);
}

function label(path) {
  const parts = ["top"];
  if (Array.isArray(path)) {
    for (const segment of path) {
      parts.push(typeof segment === "string" ? segment : String(segment));
    }
  }
  return parts.join(SCOPE_SEPARATOR);
}

function isScope(node) {
  return isPlainObject(node)
    && isPlainObject(node.variables)
    && isPlainObject(node.modules);
}

function isSubgraph(node) {
  return isScope(node) && !Object.hasOwn(node, "op");
}

function scopeChain(doc, path) {
  if (!isValidPath(path) || !isScope(doc)) {
    return null;
  }
  const chain = [doc];
  let current = doc;
  for (const segment of path) {
    if (!Object.hasOwn(current.modules, segment)) {
      return null;
    }
    const child = current.modules[segment];
    if (!isScope(child)) {
      return null;
    }
    chain.push(child);
    current = child;
  }
  return chain;
}

function visibleVariableMap(chain) {
  const visible = new Map();
  for (const scope of chain) {
    for (const name of Object.keys(scope.variables)) {
      visible.set(name, ownGet(scope.variables, name));
    }
  }
  return visible;
}

function copyVariableBody(body) {
  if (!isPlainObject(body) || typeof ownGet(body, "dtype") !== "string"
    || ownGet(body, "dtype").trim() === "") {
    return null;
  }
  const copy = { dtype: ownGet(body, "dtype") };
  if (Object.hasOwn(body, "shape") && body.shape !== null && body.shape !== undefined) {
    setOwn(copy, "shape", clone(body.shape));
  }
  if (Object.hasOwn(body, "description") && body.description !== undefined) {
    if (!isValidDescription(body.description)) {
      return null;
    }
    setOwn(copy, "description", body.description);
  }
  return copy;
}

/** Plain-text description: string, at most 4096 Unicode characters, no lone surrogates. */
function isValidDescription(value) {
  if (typeof value !== "string") {
    return false;
  }
  let count = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1;
      } else {
        return false;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
    count += 1;
  }
  return count <= 4096;
}

function hasNonEmptyShape(body) {
  return Boolean(body) && Array.isArray(body.shape) && body.shape.length > 0;
}

function isValidShape(shape) {
  return Array.isArray(shape) && shape.length > 0 && shape.every((dim) => (
    typeof dim === "number" && Number.isInteger(dim) && dim >= 0
  ) || (typeof dim === "string" && dim.trim() !== ""));
}

/** The same-scope inferred shape for one selected variable, if usable. */
function inferredShapeFor(shapes, name) {
  if (!isPlainObject(shapes) || !Object.hasOwn(shapes, name)) {
    return null;
  }
  const shape = ownGet(shapes, name);
  return isValidShape(shape) ? clone(shape) : null;
}

/**
 * Names written to the selected root scope by copied non-draft leaf writers.
 * A draft leaf (or a draft nested scope) never pins, so its external outputs
 * are not counted. Private variables shadowing an outer name are not external
 * outputs either.
 */
function collectNonDraftExternalOutputs(node, absolutePath, draftKeys, outputs, shadowed = new Set()) {
  if (!isPlainObject(node)) {
    return;
  }
  if (draftKeys.has(JSON.stringify(absolutePath))) {
    return;
  }
  if (isSubgraph(node)) {
    const own = new Set(shadowed);
    for (const name of Object.keys(node.variables)) {
      own.add(name);
    }
    for (const childName of Object.keys(node.modules)) {
      collectNonDraftExternalOutputs(
        ownGet(node.modules, childName),
        [...absolutePath, childName],
        draftKeys,
        outputs,
        own,
      );
    }
    return;
  }
  const ports = Array.isArray(node.outputs) ? node.outputs : [];
  for (const port of ports) {
    if (typeof port === "string" && !shadowed.has(port)) {
      outputs.add(port);
    }
  }
}

function listFromSet(value) {
  if (value instanceof Set || Array.isArray(value)) {
    return [...value];
  }
  return [];
}

function draftNamesAtTarget(draftKeys, path) {
  const names = new Set();
  for (const key of draftKeys) {
    if (typeof key !== "string") {
      continue;
    }
    let segments;
    try {
      segments = JSON.parse(key);
    } catch {
      continue;
    }
    if (!isValidSegments(segments) || segments.length !== path.length + 1) {
      continue;
    }
    if (isPrefix(path, segments)) {
      names.add(segments[segments.length - 1]);
    }
  }
  return names;
}

function collectPrivateVariableNames(node, names) {
  if (!isSubgraph(node)) {
    return;
  }
  for (const name of Object.keys(node.variables)) {
    names.add(name);
  }
  for (const childName of Object.keys(node.modules)) {
    collectPrivateVariableNames(ownGet(node.modules, childName), names);
  }
}

function exactParamRef(value) {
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
 * Issues for free parameter references among the selected root nodes.  A
 * reference is free when it resolves against the target scope rather than a
 * copied subgraph's own carried params/paramDefs.  Returns [] when every such
 * reference names a parameter the target scope declares and can resolve.
 */
function freeReferenceIssues(selectedRoots, clipboardNodes, path, targetScope) {
  const issues = [];
  const defs = path.length > 0 && isPlainObject(targetScope.paramDefs)
    ? targetScope.paramDefs
    : null;
  const rawParams = isPlainObject(targetScope.params) ? targetScope.params : {};
  function canResolve(name) {
    if (defs === null || !Object.hasOwn(defs, name)) {
      return false;
    }
    if (Object.hasOwn(rawParams, name)) {
      return rawParams[name] !== null && rawParams[name] !== undefined;
    }
    const def = defs[name];
    return isPlainObject(def) && Object.hasOwn(def, "default");
  }
  function checkRef(value, where, key) {
    const name = exactParamRef(value);
    const what = key === null ? where : where + " 的参数「" + key + "」";
    if (name === null) {
      issues.push({
        code: "param-ref",
        message: what + " 引用不合法：必须是 {\"$param\": 参数名}",
      });
      return;
    }
    if (!canResolve(name)) {
      issues.push({
        code: "param-ref",
        message: "自由引用参数「" + name + "」在目标作用域「" + label(path)
          + "」不存在或不可解析（" + what + "），已拒绝粘贴以避免同名捕获",
      });
    }
  }
  function scanParams(raw, where) {
    if (!isPlainObject(raw)) {
      issues.push({ code: "param-ref", message: where + " 的 params 必须是对象" });
      return;
    }
    for (const key of Object.keys(raw)) {
      const value = raw[key];
      if (isPlainObject(value)) {
        checkRef(value, where, key);
      } else if (value === null || value === undefined) {
        issues.push({
          code: "param-ref",
          message: where + " 的参数「" + key + "」不能为 null",
        });
      }
    }
  }
  for (const item of selectedRoots) {
    const node = ownGet(clipboardNodes, item.name);
    if (!isPlainObject(node)) {
      continue;
    }
    if (item.kind === "module") {
      const where = "模块「" + item.name + "」";
      if (Object.hasOwn(node, "params")) {
        scanParams(node.params, where);
      }
      if (isPlainObject(node.axis)) {
        checkRef(node.axis, where + " 的 axis", null);
      }
    } else if (item.kind === "subgraph") {
      const where = "子图「" + item.name + "」";
      if (Object.hasOwn(node, "params")) {
        scanParams(node.params, where);
      }
    }
  }
  return issues;
}

function normalizeNames(names) {
  if (!isPlainObject(names)) {
    return { modules: {}, variables: {} };
  }
  const modules = ownGet(names, "modules");
  const variables = ownGet(names, "variables");
  return {
    modules: isPlainObject(modules) ? modules : {},
    variables: isPlainObject(variables) ? variables : {},
  };
}

function isValidNewName(value) {
  return typeof value === "string" && value.trim() !== "";
}
