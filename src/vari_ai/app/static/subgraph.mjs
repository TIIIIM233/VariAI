/**
 * Pure helpers for versioned shared subgraphs (composition modules).
 *
 * DOM-free so the binding, library, naming, port-row and boundary-hint
 * rules can be unit tested with node --test. The browser shell (app.mjs)
 * owns fetch, rendering and dialog state; everything here takes plain
 * data and returns plain data.
 */

function samePath(left, right) {
  return Array.isArray(left) && Array.isArray(right)
    && left.length === right.length
    && left.every((segment, index) => segment === right[index]);
}

function rootOf(binding) {
  return [...(Array.isArray(binding.path) ? binding.path : []), binding.name];
}

function isPrefix(prefix, full) {
  return prefix.length <= full.length
    && prefix.every((segment, index) => full[index] === segment);
}

/** The binding whose instance node lives exactly at parent path + name. */
export function bindingAt(bindings, path, name) {
  const target = Array.isArray(path) ? path : [];
  for (const binding of bindings || []) {
    if (binding && binding.name === name && samePath(binding.path || [], target)) {
      return binding;
    }
  }
  return null;
}

/**
 * Deepest binding whose instance scope contains targetPath. A root equal to
 * the target counts unless 'strict' asks for a strict ancestor only.
 * 'excludeInstanceId' skips the operating instance (upgrade/detach/copy).
 */
export function enclosingBinding(bindings, targetPath, options = {}) {
  const target = Array.isArray(targetPath) ? targetPath : [];
  const excludeId = options.excludeInstanceId || null;
  const strict = options.strict === true;
  let best = null;
  let bestLength = -1;
  for (const binding of bindings || []) {
    if (!binding || !binding.name) {
      continue;
    }
    if (excludeId && binding.instanceId === excludeId) {
      continue;
    }
    const root = rootOf(binding);
    if (root.length > target.length || !isPrefix(root, target)) {
      continue;
    }
    if (strict && root.length === target.length) {
      continue;
    }
    if (root.length > bestLength) {
      best = binding;
      bestLength = root.length;
    }
  }
  return best;
}

/**
 * The locking binding when a node is itself a bound instance or sits inside
 * one; null for an ordinary, unlocked subgraph.
 */
export function isSubgraphLocked(bindings, path, name) {
  const own = bindingAt(bindings, path, name);
  if (own) {
    return own;
  }
  const nodePath = [...(Array.isArray(path) ? path : []), name];
  return enclosingBinding(bindings, nodePath, { strict: true });
}

/** Quiet version badge text, e.g. 'ResidualBlock · v1'. */
export function bindingBadge(binding) {
  if (!binding) {
    return "";
  }
  const name = binding.moduleName || "组合模块";
  return Number.isInteger(binding.version) ? name + " · v" + binding.version : name;
}

/**
 * A fresh, valid instance node name for a module display name: sanitise to
 * an identifier, then avoid names already occupied in the current scope.
 * Mirrors the server default_instance_name so the dialog prefills validly.
 */
export function nextInstanceName(modules, moduleName) {
  const occupied = new Set();
  if (modules) {
    if (Array.isArray(modules) || modules instanceof Set) {
      for (const name of modules) {
        occupied.add(name);
      }
    } else if (typeof modules === "object") {
      for (const name of Object.keys(modules)) {
        occupied.add(name);
      }
    }
  }
  const text = typeof moduleName === "string" ? moduleName : "";
  let base = text.replace(/[^A-Za-z0-9_]/g, "_").replace(/^_+|_+$/g, "");
  if (!base) {
    base = "module";
  }
  if (/^[0-9]/.test(base)) {
    base = "m_" + base;
  }
  let candidate = base;
  let counter = 2;
  while (occupied.has(candidate)) {
    candidate = base + "_" + counter;
    counter += 1;
  }
  return candidate;
}

/** Sorted unique non-empty categories of library modules. */
export function categoriesOf(modules) {
  const categories = new Set();
  for (const module of modules || []) {
    const category = module && module.category;
    if (typeof category === "string" && category.trim()) {
      categories.add(category);
    }
  }
  return [...categories].sort();
}

/** Stable per-node key for the publish-origin hint map. */
export function originKey(path, name) {
  return JSON.stringify([...(Array.isArray(path) ? path : []), name]);
}

/**
 * Session-only publish-origin hint from a successful copy/detach response.
 * The module id comes from the response; the current library record (looked up
 * strictly by id) supplies the freshest display name. No source is guessed.
 */
export function originHintFrom(origin, modules, fallbackName = "来源模块") {
  if (!origin || typeof origin.moduleId !== "string" || !origin.moduleId) {
    return null;
  }
  const moduleRecord = (modules || []).find(
    (m) => m && m.moduleId === origin.moduleId,
  ) || null;
  const fallback = typeof fallbackName === "string" && fallbackName ? fallbackName : "来源模块";
  return {
    moduleId: origin.moduleId,
    moduleName: moduleRecord && typeof moduleRecord.name === "string" && moduleRecord.name
      ? moduleRecord.name
      : fallback,
    version: origin.version,
    definitionDigest: origin.definitionDigest,
  };
}

/**
 * Drop every stored origin hint at (or below) a deleted subgraph path. Used
 * after an accepted delete so a same-path rebuild cannot inherit a stale
 * "next version" target from a deleted copy or parent scope.
 */
export function pruneOriginHints(hints, rootPath) {
  if (!(hints instanceof Map)) {
    return 0;
  }
  const root = Array.isArray(rootPath) ? rootPath : [];
  if (root.length === 0) {
    return 0;
  }
  let removed = 0;
  for (const key of [...hints.keys()]) {
    let path = null;
    try {
      path = JSON.parse(key);
    } catch {
      continue;
    }
    if (!Array.isArray(path) || path.length < root.length) {
      continue;
    }
    if (root.every((segment, index) => path[index] === segment)) {
      hints.delete(key);
      removed += 1;
    }
  }
  return removed;
}

/**
 * Publish target options: always a fresh module, plus (only when this node has
 * a session origin hint) that exact module id. The label prefers the current
 * library record found by id rather than trusting a stale cached name.
 */
export function publishTargetOptions(hint, modules) {
  const options = [{ value: "", label: "发布为新模块" }];
  if (!hint || typeof hint.moduleId !== "string" || !hint.moduleId) {
    return options;
  }
  const moduleRecord = (modules || []).find(
    (m) => m && m.moduleId === hint.moduleId,
  ) || null;
  const name = moduleRecord && typeof moduleRecord.name === "string" && moduleRecord.name
    ? moduleRecord.name
    : (hint.moduleName || "来源模块");
  options.push({ value: hint.moduleId, label: "作为 " + name + " 的下一版" });
  return options;
}

/**
 * Metadata for a selected publish target. An empty module id means a fresh
 * module and returns the supplied non-destructive default; an existing id is
 * filled strictly from that library record (never from the subgraph/copy name
 * or another module that merely shares the display name).
 */
export function publishTargetMeta(modules, moduleId, fallbackName = "") {
  const fallback = {
    name: typeof fallbackName === "string" ? fallbackName : "",
    category: "",
  };
  if (!moduleId) {
    return fallback;
  }
  const moduleRecord = (modules || []).find(
    (m) => m && m.moduleId === moduleId,
  );
  if (!moduleRecord) {
    return fallback;
  }
  return {
    name: typeof moduleRecord.name === "string" ? moduleRecord.name : fallback.name,
    category: typeof moduleRecord.category === "string" ? moduleRecord.category : "",
  };
}

function latestTargetInterface(modules, moduleId) {
  if (!moduleId) {
    return null;
  }
  const moduleRecord = (modules || []).find(
    (m) => m && m.moduleId === moduleId,
  ) || null;
  const versions = moduleRecord && Array.isArray(moduleRecord.versions)
    ? moduleRecord.versions
    : [];
  const latest = versions.length ? versions[versions.length - 1] : null;
  return latest && latest.interface && typeof latest.interface === "object"
    ? latest.interface
    : null;
}

/**
 * Rebase port rows for a newly selected publish target. Keep the user's row
 * order and display names, but clear every old inheritance choice and rebuild
 * the options from the new target's latest interface. A new-module target
 * (empty id) has no previous interface, so no inheritance is offered. Even a
 * coincidentally identical historical portId is never auto-selected: the user
 * must explicitly pick inheritance for this target.
 */
export function publishRowsForTarget(rows, modules, moduleId) {
  const iface = latestTargetInterface(modules, moduleId) || {};
  const oldInputs = Array.isArray(iface.inputs) ? iface.inputs : [];
  const oldOutputs = Array.isArray(iface.outputs) ? iface.outputs : [];
  return (Array.isArray(rows) ? rows : []).map((row) => {
    const direction = row.direction === "output" ? "output" : "input";
    const sameDirection = direction === "input" ? oldInputs : oldOutputs;
    return {
      ...row,
      direction,
      inherit: "",
      options: sameDirection
        .filter((port) => port && port.portId)
        .map((port) => ({ portId: port.portId, name: port.name || port.portId })),
    };
  });
}

/**
 * One target switch in the publish dialog. Moving from the fresh-module target
 * saves its field values as the new-module draft; choosing an existing target
 * refills name/category from its current library record and refreshes rows;
 * choosing the fresh target again restores that draft. Any preview token/body
 * from the old target is discarded and the dialog becomes dirty for a new
 * preview.
 */
export function switchPublishTarget(current, modules, nextTargetId, fallbackName = "") {
  const cur = current && typeof current === "object" ? current : {};
  const prevId = typeof cur.targetId === "string" ? cur.targetId : "";
  const nextId = typeof nextTargetId === "string" ? nextTargetId : "";
  const fallback = typeof fallbackName === "string" ? fallbackName : "";
  const savedDraft = cur.newDraft && typeof cur.newDraft === "object" ? cur.newDraft : null;
  let newDraft = savedDraft
    ? {
        name: typeof savedDraft.name === "string" ? savedDraft.name : fallback,
        category: typeof savedDraft.category === "string" ? savedDraft.category : "",
      }
    : { name: fallback, category: "" };
  if (prevId === "" && nextId !== "") {
    newDraft = {
      name: typeof cur.name === "string" ? cur.name : fallback,
      category: typeof cur.category === "string" ? cur.category : "",
    };
  }
  let name;
  let category;
  if (nextId === "") {
    name = newDraft.name || fallback;
    category = newDraft.category || "";
  } else {
    const meta = publishTargetMeta(modules, nextId, fallback);
    name = meta.name;
    category = meta.category;
  }
  return {
    targetId: nextId,
    newDraft,
    name,
    category,
    rows: publishRowsForTarget(cur.rows, modules, nextId),
    token: null,
    body: null,
    preview: null,
    canApply: false,
    dirty: true,
  };
}

const EMPTY_METADATA_LABEL = "（空）";

function trimmedText(value) {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Metadata changes the user would make to an already existing module, as plain
 * {field,label,from,to}. A fresh-module target never produces a warning. Used
 * only for preview messaging; the server independently rechecks freshness in
 * its lock before accepting any write.
 */
export function publishMetadataChanges(preview, request) {
  const target = preview && preview.target;
  if (!target || target.existing !== true || typeof target.name !== "string") {
    return [];
  }
  const oldName = target.name;
  const oldCategory = typeof target.category === "string" ? target.category : "";
  const newName = trimmedText(request && request.moduleName);
  const newCategory = trimmedText(request && request.category);
  const changes = [];
  if (newName !== oldName) {
    changes.push({
      field: "name", label: "模块名称", from: oldName,
      to: newName || EMPTY_METADATA_LABEL,
    });
  }
  if (newCategory !== oldCategory) {
    changes.push({
      field: "category", label: "分类", from: oldCategory || EMPTY_METADATA_LABEL,
      to: newCategory || EMPTY_METADATA_LABEL,
    });
  }
  return changes;
}

/**
 * Explicit notice shown in publish preview when the request changes an existing
 * module's name or category. Clicking publish is the confirmation; no extra
 * modal is added. Historical version content is not affected.
 */
export function publishMetadataWarning(preview, request) {
  const changes = publishMetadataChanges(preview, request);
  if (!changes.length) {
    return "";
  }
  const descriptions = changes
    .map((item) => item.label + "“" + item.from + "”→“" + item.to + "”")
    .join("、");
  return "注意：您正在修改共享图库中该模块的" + descriptions
    + "；已有版本的内容与历史快照不会改变。这些修改将在发布后生效，点击“发布”即确认此修改。";
}

/**
 * Build publish port rows from preview candidates. Each row carries the
 * editable display name and the old same-direction ports it may inherit by
 * stable id. Inheritance defaults to a new port (empty inherit); the user
 * maps explicitly and the UI never guesses by name or index.
 */
export function defaultPortRows(candidates, previousPorts) {
  const previous = previousPorts && typeof previousPorts === "object" ? previousPorts : {};
  const oldInputs = Array.isArray(previous.inputs) ? previous.inputs : [];
  const oldOutputs = Array.isArray(previous.outputs) ? previous.outputs : [];
  return (Array.isArray(candidates) ? candidates : []).map((candidate) => {
    const direction = candidate.direction === "output" ? "output" : "input";
    const sameDirection = direction === "input" ? oldInputs : oldOutputs;
    return {
      key: candidate.key,
      direction,
      name: candidate.defaultName || candidate.name || candidate.key,
      dtype: candidate.dtype || "",
      shape: Array.isArray(candidate.shape) ? candidate.shape : null,
      inherit: "",
      options: sameDirection.map((port) => ({ portId: port.portId, name: port.name })),
    };
  });
}

/**
 * Convert edited rows into the publish request port overrides and portMap.
 * ports carries ordered {key,name} display overrides; portMap maps a
 * candidate key to the inherited old portId only for inherited rows.
 */
export function portsRequest(rows) {
  const inputs = [];
  const outputs = [];
  const portMap = {};
  for (const row of rows || []) {
    const entry = { key: row.key, name: row.name };
    if (row.direction === "output") {
      outputs.push(entry);
    } else {
      inputs.push(entry);
    }
    if (row.inherit) {
      portMap[row.key] = row.inherit;
    }
  }
  return { ports: { inputs, outputs }, portMap };
}

/**
 * Layout port hints for the current scope, built from bindings cached
 * portOrder + ports map. Keyed by subgraph instance name; layout.mjs only
 * applies a hint when its variable set matches the derived boundary.
 */
export function boundaryHints(bindings, path) {
  const target = Array.isArray(path) ? path : [];
  const hints = {};
  for (const binding of bindings || []) {
    if (!binding || !binding.name || !samePath(binding.path || [], target)) {
      continue;
    }
    const inputs = [];
    const outputs = [];
    const order = Array.isArray(binding.portOrder) ? binding.portOrder : [];
    const ports = binding.ports && typeof binding.ports === "object" ? binding.ports : {};
    for (const port of order) {
      if (!port || !port.portId) {
        continue;
      }
      const variable = ports[port.portId];
      if (typeof variable !== "string" || !variable) {
        continue;
      }
      const row = { variable, label: port.name || variable };
      if (port.direction === "output") {
        outputs.push(row);
      } else {
        inputs.push(row);
      }
    }
    if (inputs.length || outputs.length) {
      hints[binding.name] = { inputs, outputs };
    }
  }
  return hints;
}

/**
 * Resolve one binding against the library. A source is recovered only when
 * a version record matches moduleId + version + definitionDigest. Missing
 * sources use the cached display name and report latestVersion null; a
 * recovered source is outdated when a newer version exists.
 */
export function resolveBinding(binding, modules) {
  const b = binding || {};
  const cachedName = typeof b.moduleName === "string" && b.moduleName ? b.moduleName : "组合模块";
  const cachedCategory = typeof b.category === "string" ? b.category : "";
  const version = b.version ?? null;
  const moduleId = b.moduleId;

  const moduleRecord = (modules || []).find((m) => m && m.moduleId === moduleId) || null;
  let pinned = null;
  let latest = null;
  if (moduleRecord) {
    const versions = Array.isArray(moduleRecord.versions) ? moduleRecord.versions : [];
    latest = versions.length ? versions[versions.length - 1] : null;
    pinned = versions.find(
      (v) => v && v.version === b.version && v.definitionDigest === b.definitionDigest,
    ) || null;
  }

  if (!moduleRecord || !pinned) {
    return {
      status: "source-missing",
      displayName: cachedName,
      category: cachedCategory,
      version,
      latestVersion: null,
      pinned: null,
      latest: null,
      dependencies: [],
    };
  }

  const latestVersion = latest ? latest.version : pinned.version;
  const status = latestVersion > b.version ? "outdated" : "up-to-date";
  return {
    status,
    displayName: moduleRecord.name || cachedName,
    category: moduleRecord.category ?? cachedCategory,
    version: b.version,
    latestVersion,
    pinned,
    latest,
    dependencies: Array.isArray(pinned.dependencies) ? pinned.dependencies : [],
  };
}
