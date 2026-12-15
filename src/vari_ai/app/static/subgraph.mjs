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
