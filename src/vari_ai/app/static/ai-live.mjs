/**
 * ai-live.mjs — native AI live-canvas polling controller, revision and layout validation.
 *
 * The controller is DOM-light and dependency-injected so node --test can drive it
 * without a browser. It polls only while the native menu/status authorizes it and
 * the page has a loaded model; every write is a single-flight prepare -> validate
 * -> commit -> adopt -> reply transaction inside api.exclusive(). No request is
 * sent for empty polls, no model/layout file is written here, and the controller
 * never talks to a server or port of its own.
 */

import { isSubgraph } from './doc.mjs';
import { pruneEdgeStyles } from './edge-edit.mjs';
import { bindingsOfPayload, stableStringify, validateEditCandidate } from './ai-binding.mjs';

const AI_BASE = '/api/ai/';
const VISIBLE_POLL_MS = 400;
const HIDDEN_POLL_MS = 2000;
const MAX_UNCERTAIN = 32;

// ---- small pure helpers ----------------------------------------------------

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function samePath(left, right) {
  return Array.isArray(left) && Array.isArray(right)
    && left.length === right.length
    && left.every((segment, index) => segment === right[index]);
}

function isPrefixPath(prefix, full) {
  return Array.isArray(prefix) && Array.isArray(full)
    && prefix.length <= full.length
    && prefix.every((segment, index) => full[index] === segment);
}

function entriesOf(value) {
  if (value instanceof Map) return [...value.entries()];
  if (isPlainObject(value)) return Object.entries(value);
  return [];
}

function sortedObjectFromEntries(entries) {
  const sorted = [...entries].sort((left, right) => (left[0] < right[0] ? -1 : (left[0] > right[0] ? 1 : 0)));
  return Object.fromEntries(sorted);
}

function fnv1a64(text) {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = (1n << 64n) - 1n;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= BigInt(text.charCodeAt(index));
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

// ---- document and layout key helpers --------------------------------------

function isScopeNode(node) {
  return isPlainObject(node) && isPlainObject(node.variables) && isPlainObject(node.modules);
}

function isSubgraphNode(node) {
  return isScopeNode(node) && !Object.prototype.hasOwnProperty.call(node, 'op');
}

function scopeChainOf(doc, path) {
  if (!isScopeNode(doc) || !Array.isArray(path)) return null;
  const chain = [{ path: [], scope: doc }];
  let scope = doc;
  for (let index = 0; index < path.length; index += 1) {
    const segment = path[index];
    if (typeof segment !== 'string' || segment === '') return null;
    if (!Object.prototype.hasOwnProperty.call(scope.modules, segment)) return null;
    const node = scope.modules[segment];
    if (!isScopeNode(node)) return null;
    scope = node;
    chain.push({ path: path.slice(0, index + 1), scope });
  }
  return chain;
}

function scopeAt(doc, path) {
  const chain = scopeChainOf(doc, path);
  return chain === null ? null : chain[chain.length - 1].scope;
}

function nodeAtPath(doc, path) {
  if (!Array.isArray(path) || path.length === 0) return undefined;
  const parent = scopeAt(doc, path.slice(0, -1));
  if (!parent) return undefined;
  const name = path[path.length - 1];
  if (!Object.prototype.hasOwnProperty.call(parent.modules, name)) return undefined;
  return parent.modules[name];
}

function parsePositionKey(key) {
  if (typeof key !== 'string') return null;
  let parsed;
  try { parsed = JSON.parse(key); } catch { return null; }
  if (!Array.isArray(parsed) || parsed.length < 2) return null;
  const kind = parsed[parsed.length - 2];
  const name = parsed[parsed.length - 1];
  if (kind !== 'module' && kind !== 'subgraph' && kind !== 'variable') return null;
  if (typeof name !== 'string' || name === '') return null;
  const path = parsed.slice(0, -2);
  if (!path.every((segment) => typeof segment === 'string')) return null;
  return { path, kind, name };
}

function positionKey(path, kind, name) {
  return JSON.stringify([...path, kind, name]);
}

function parseEdgeStyleKey(key) {
  if (typeof key !== 'string') return null;
  let parsed;
  try { parsed = JSON.parse(key); } catch { return null; }
  if (!Array.isArray(parsed) || parsed.length !== 5) return null;
  const [path, module, kind, index, variable] = parsed;
  if (!Array.isArray(path) || !path.every((segment) => typeof segment === 'string')) return null;
  if (typeof module !== 'string' || module === '') return null;
  if (kind !== 'inputs' && kind !== 'outputs') return null;
  if (!Number.isInteger(index) || index < 0) return null;
  if (typeof variable !== 'string' || variable === '') return null;
  return { path, module, kind, index, variable };
}

function edgeStyleKey(path, module, kind, index, variable) {
  return JSON.stringify([path, module, kind, index, variable]);
}

function positionKeyValid(doc, key) {
  const parsed = parsePositionKey(key);
  if (parsed === null) return false;
  const chain = scopeChainOf(doc, parsed.path);
  if (chain === null) return false;
  const scope = chain[chain.length - 1].scope;
  if (parsed.kind === 'variable') {
    return chain.some((entry) => isPlainObject(entry.scope.variables)
      && Object.prototype.hasOwnProperty.call(entry.scope.variables, parsed.name));
  }
  if (!Object.prototype.hasOwnProperty.call(scope.modules, parsed.name)) return false;
  const node = scope.modules[parsed.name];
  if (parsed.kind === 'subgraph') return isSubgraphNode(node);
  return isPlainObject(node) && !isSubgraphNode(node);
}

function edgeStyleKeyValid(doc, key) {
  const parsed = parseEdgeStyleKey(key);
  if (parsed === null) return false;
  const scope = scopeAt(doc, parsed.path);
  if (!scope || !isPlainObject(scope.modules)) return false;
  if (!Object.prototype.hasOwnProperty.call(scope.modules, parsed.module)) return false;
  const node = scope.modules[parsed.module];
  if (isSubgraph(node)) return true;
  if (!Array.isArray(node[parsed.kind])) return false;
  return parsed.index < node[parsed.kind].length && node[parsed.kind][parsed.index] === parsed.variable;
}

function declaredAt(doc, path, name) {
  const chain = scopeChainOf(doc, path);
  if (chain === null) return null;
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const variables = chain[index].scope.variables;
    if (isPlainObject(variables) && Object.prototype.hasOwnProperty.call(variables, name)) {
      return chain[index].path;
    }
  }
  return null;
}

const STYLE_MODES = new Set(['straight', 'elbow', 'curve']);

function cleanStyle(value) {
  if (!isPlainObject(value)) return null;
  if (typeof value.mode !== 'string' || !STYLE_MODES.has(value.mode)) return null;
  const cleaned = { mode: value.mode };
  if (Object.prototype.hasOwnProperty.call(value, 'points')) {
    if (!Array.isArray(value.points)) return null;
    const points = [];
    for (const point of value.points) {
      if (!isPlainObject(point) || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
      points.push({ x: point.x, y: point.y });
    }
    cleaned.points = points;
  }
  return cleaned;
}

/**
 * Canonical layout for a document: sorted plain objects with only entries whose
 * target exists in doc and whose value is a valid position/style. The revision
 * and every snapshot/reply use the same normalized form.
 */
export function normalizeLayout(layout, doc) {
  const source = isPlainObject(layout) ? layout : {};
  const positions = new Map();
  for (const [key, value] of entriesOf(source.positions)) {
    if (typeof key !== 'string' || !positionKeyValid(doc, key) || !isPlainObject(value)) continue;
    if (!Number.isFinite(value.x) || !Number.isFinite(value.y)) continue;
    positions.set(key, { x: value.x, y: value.y });
  }
  const styleCandidates = new Map();
  for (const [key, value] of entriesOf(source.edgeStyles)) {
    if (typeof key === 'string') styleCandidates.set(key, value);
  }
  const validStyles = doc ? pruneEdgeStyles(styleCandidates, doc) : new Map();
  const edgeStyles = new Map();
  for (const [key, value] of validStyles) {
    const cleaned = cleanStyle(value);
    if (cleaned !== null) edgeStyles.set(key, cleaned);
  }
  return {
    positions: sortedObjectFromEntries(positions.entries()),
    edgeStyles: sortedObjectFromEntries(edgeStyles.entries()),
  };
}

function layoutMaps(layout, doc) {
  const normalized = normalizeLayout(layout, doc);
  return {
    positions: new Map(Object.entries(normalized.positions)),
    edgeStyles: new Map(Object.entries(normalized.edgeStyles)),
  };
}

function moveEntry(map, oldKey, newKey) {
  if (!map.has(oldKey) || oldKey === newKey) return;
  const value = map.get(oldKey);
  map.delete(oldKey);
  if (!map.has(newKey)) map.set(newKey, value);
}

function appliedEntries(applied) {
  return Array.isArray(applied) ? applied.filter((entry) => isPlainObject(entry)) : [];
}

function migrateVariableRename(positions, edgeStyles, oldDoc, scope, name, to) {
  const source = Array.isArray(scope) ? scope : [];
  if (typeof name !== 'string' || typeof to !== 'string') return;
  for (const key of [...positions.keys()]) {
    const parsed = parsePositionKey(key);
    if (!parsed || parsed.kind !== 'variable' || parsed.name !== name) continue;
    const matches = samePath(parsed.path, source)
      || (isPrefixPath(source, parsed.path) && samePath(declaredAt(oldDoc, parsed.path, name), source));
    if (!matches) continue;
    moveEntry(positions, key, positionKey(parsed.path, 'variable', to));
  }
  for (const key of [...edgeStyles.keys()]) {
    const parsed = parseEdgeStyleKey(key);
    if (!parsed || parsed.variable !== name) continue;
    const matches = samePath(parsed.path, source)
      || (isPrefixPath(source, parsed.path) && samePath(declaredAt(oldDoc, parsed.path, name), source));
    if (!matches) continue;
    moveEntry(edgeStyles, key, edgeStyleKey(parsed.path, parsed.module, parsed.kind, parsed.index, to));
  }
}

function migrateModuleRename(positions, edgeStyles, scope, name, to) {
  const source = Array.isArray(scope) ? scope : [];
  if (typeof name !== 'string' || typeof to !== 'string') return;
  const oldRoot = [...source, name];
  // Intermediate groups may exist in neither snapshot. Only scopes have
  // descendants, so always migrate the prefix and let final pruning validate it.
  const newRoot = [...source, to];
  for (const key of [...positions.keys()]) {
    const parsed = parsePositionKey(key);
    if (!parsed) continue;
    if (samePath(parsed.path, source)
        && (parsed.kind === 'module' || parsed.kind === 'subgraph') && parsed.name === name) {
      moveEntry(positions, key, positionKey(parsed.path, parsed.kind, to));
      continue;
    }
    if (isPrefixPath(oldRoot, parsed.path)) {
      const nextPath = [...newRoot, ...parsed.path.slice(oldRoot.length)];
      moveEntry(positions, key, positionKey(nextPath, parsed.kind, parsed.name));
    }
  }
  for (const key of [...edgeStyles.keys()]) {
    const parsed = parseEdgeStyleKey(key);
    if (!parsed) continue;
    if (isPrefixPath(oldRoot, parsed.path)) {
      const nextPath = [...newRoot, ...parsed.path.slice(oldRoot.length)];
      moveEntry(edgeStyles, key, edgeStyleKey(nextPath, parsed.module, parsed.kind, parsed.index, parsed.variable));
      continue;
    }
    if (samePath(parsed.path, source) && parsed.module === name) {
      moveEntry(edgeStyles, key, edgeStyleKey(parsed.path, to, parsed.kind, parsed.index, parsed.variable));
    }
  }
}

function migrateGroup(positions, edgeStyles, entry) {
  const source = Array.isArray(entry.scope) ? entry.scope : [];
  const name = entry.name;
  if (typeof name !== 'string' || name === '') return;
  const members = new Set(Array.isArray(entry.members) ? entry.members.filter((m) => typeof m === 'string') : []);
  const privates = new Set(Array.isArray(entry.private) ? entry.private.filter((m) => typeof m === 'string') : []);
  const targetScope = [...source, name];
  for (const key of [...positions.keys()]) {
    const parsed = parsePositionKey(key);
    if (!parsed) continue;
    if (samePath(parsed.path, source)) {
      if ((parsed.kind === 'module' || parsed.kind === 'subgraph') && members.has(parsed.name)) {
        moveEntry(positions, key, positionKey(targetScope, parsed.kind, parsed.name));
      } else if (parsed.kind === 'variable' && privates.has(parsed.name)) {
        moveEntry(positions, key, positionKey(targetScope, 'variable', parsed.name));
      }
      continue;
    }
    if (parsed.path.length > source.length && isPrefixPath(source, parsed.path)
        && members.has(parsed.path[source.length])) {
      const nextPath = [...targetScope, ...parsed.path.slice(source.length)];
      moveEntry(positions, key, positionKey(nextPath, parsed.kind, parsed.name));
    }
  }
  for (const key of [...edgeStyles.keys()]) {
    const parsed = parseEdgeStyleKey(key);
    if (!parsed) continue;
    if (samePath(parsed.path, source) && members.has(parsed.module)) {
      moveEntry(edgeStyles, key, edgeStyleKey(targetScope, parsed.module, parsed.kind, parsed.index, parsed.variable));
      continue;
    }
    if (parsed.path.length > source.length && isPrefixPath(source, parsed.path)
        && members.has(parsed.path[source.length])) {
      const nextPath = [...targetScope, ...parsed.path.slice(source.length)];
      moveEntry(edgeStyles, key, edgeStyleKey(nextPath, parsed.module, parsed.kind, parsed.index, parsed.variable));
    }
  }
}

function migrateRelease(positions, edgeStyles, entry) {
  const source = Array.isArray(entry.scope) ? entry.scope : [];
  const name = entry.name;
  if (typeof name !== 'string' || name === '') return;
  const oldScope = [...source, name];
  const moduleMap = new Map();
  for (const item of Array.isArray(entry.movedModules) ? entry.movedModules : []) {
    if (typeof item === 'string') moduleMap.set(item, item);
  }
  for (const item of Array.isArray(entry.renamedModules) ? entry.renamedModules : []) {
    if (isPlainObject(item) && typeof item.from === 'string' && typeof item.to === 'string') moduleMap.set(item.from, item.to);
  }
  const variableMap = new Map();
  for (const item of Array.isArray(entry.movedVariables) ? entry.movedVariables : []) {
    if (typeof item === 'string') variableMap.set(item, item);
  }
  for (const item of Array.isArray(entry.renamedVariables) ? entry.renamedVariables : []) {
    if (isPlainObject(item) && typeof item.from === 'string' && typeof item.to === 'string') variableMap.set(item.from, item.to);
  }
  const mappedPath = (path) => {
    if (!isPrefixPath(oldScope, path)) return null;
    if (path.length === oldScope.length) return [...source];
    const first = path[oldScope.length];
    if (!moduleMap.has(first)) return null;
    return [...source, moduleMap.get(first), ...path.slice(oldScope.length + 1)];
  };
  for (const key of [...positions.keys()]) {
    const parsed = parsePositionKey(key);
    if (!parsed) continue;
    const nextPath = mappedPath(parsed.path);
    if (nextPath === null) continue;
    if (nextPath.length === source.length) {
      if ((parsed.kind === 'module' || parsed.kind === 'subgraph') && moduleMap.has(parsed.name)) {
        moveEntry(positions, key, positionKey(nextPath, parsed.kind, moduleMap.get(parsed.name)));
      } else if (parsed.kind === 'variable' && variableMap.has(parsed.name)) {
        moveEntry(positions, key, positionKey(nextPath, 'variable', variableMap.get(parsed.name)));
      }
      continue;
    }
    moveEntry(positions, key, positionKey(nextPath, parsed.kind, parsed.name));
  }
  for (const key of [...edgeStyles.keys()]) {
    const parsed = parseEdgeStyleKey(key);
    if (!parsed) continue;
    const nextPath = mappedPath(parsed.path);
    if (nextPath === null) continue;
    const nextModule = nextPath.length === source.length && moduleMap.has(parsed.module)
      ? moduleMap.get(parsed.module) : parsed.module;
    const nextVariable = variableMap.has(parsed.variable) ? variableMap.get(parsed.variable) : parsed.variable;
    moveEntry(edgeStyles, key, edgeStyleKey(nextPath, nextModule, parsed.kind, parsed.index, nextVariable));
  }
}

/**
 * Migrate page layout keys across an applied edit plan, then prune everything
 * that no longer exists in newDoc. Old -> new rename paths, nested scopes,
 * group/release moves and variable renames are followed; entries the AI never
 * touched remain when still valid, and deleted targets disappear.
 */
export function migrateLayout(options) {
  const opts = isPlainObject(options) ? options : {};
  const oldDoc = opts.oldDoc;
  const newDoc = opts.newDoc;
  const maps = layoutMaps(opts.layout, oldDoc);
  for (const entry of appliedEntries(opts.applied)) {
    const scope = Array.isArray(entry.scope) ? entry.scope : [];
    if (entry.op === 'rename' && entry.kind === 'variable') {
      migrateVariableRename(maps.positions, maps.edgeStyles, oldDoc, scope, entry.name, entry.to);
    } else if (entry.op === 'rename' && entry.kind === 'module') {
      migrateModuleRename(maps.positions, maps.edgeStyles, scope, entry.name, entry.to);
    } else if (entry.op === 'group') {
      migrateGroup(maps.positions, maps.edgeStyles, entry);
    } else if (entry.op === 'release') {
      migrateRelease(maps.positions, maps.edgeStyles, entry);
    }
  }
  return normalizeLayout({
    positions: sortedObjectFromEntries(maps.positions.entries()),
    edgeStyles: sortedObjectFromEntries(maps.edgeStyles.entries()),
  }, newDoc);
}

/**
 * Validate and apply an AI layout patch against the candidate document. Non-null
 * entries must name a real layout target in afterDoc; null entries delete the
 * key (even when absent). Only positions/edgeStyles are accepted.
 */
export function applyLayoutPatch(layout, patch, afterDoc) {
  const maps = layoutMaps(layout, afterDoc);
  const errors = [];
  if (patch === undefined || patch === null) {
    return { ok: true, layout: normalizeLayout({ positions: sortedObjectFromEntries(maps.positions.entries()), edgeStyles: sortedObjectFromEntries(maps.edgeStyles.entries()) }, afterDoc) };
  }
  if (!isPlainObject(patch)) {
    return { ok: false, errors: [{ path: 'layout', code: 'layout-invalid', message: 'layout 必须是对象' }] };
  }
  for (const field of Object.keys(patch)) {
    if (field !== 'positions' && field !== 'edgeStyles') {
      errors.push({ path: 'layout.' + field, code: 'layout-field', message: 'layout 只支持 positions 与 edgeStyles' });
    }
  }
  const applyPositionsPatch = (section) => {
    if (section === undefined || section === null) return;
    if (!isPlainObject(section)) {
      errors.push({ path: 'layout.positions', code: 'layout-invalid', message: 'layout.positions 必须是对象' });
      return;
    }
    for (const [key, value] of Object.entries(section)) {
      if (value === null) { maps.positions.delete(key); continue; }
      if (!positionKeyValid(afterDoc, key)) {
        errors.push({ path: 'layout.positions', code: 'layout-key', message: '布局位置键在采纳后文档中不存在: ' + key });
        continue;
      }
      if (!isPlainObject(value) || !Number.isFinite(value.x) || !Number.isFinite(value.y)) {
        errors.push({ path: 'layout.positions', code: 'layout-value', message: '位置必须是 {x,y} 数值: ' + key });
        continue;
      }
      maps.positions.set(key, { x: value.x, y: value.y });
    }
  };
  const applyStylesPatch = (section) => {
    if (section === undefined || section === null) return;
    if (!isPlainObject(section)) {
      errors.push({ path: 'layout.edgeStyles', code: 'layout-invalid', message: 'layout.edgeStyles 必须是对象' });
      return;
    }
    for (const [key, value] of Object.entries(section)) {
      if (value === null) { maps.edgeStyles.delete(key); continue; }
      if (!edgeStyleKeyValid(afterDoc, key)) {
        errors.push({ path: 'layout.edgeStyles', code: 'layout-key', message: '边线样式键在采纳后文档中不存在: ' + key });
        continue;
      }
      const cleaned = cleanStyle(value);
      if (cleaned === null) {
        errors.push({ path: 'layout.edgeStyles', code: 'layout-style', message: '边线样式无效: ' + key });
        continue;
      }
      maps.edgeStyles.set(key, cleaned);
    }
  };
  applyPositionsPatch(patch.positions);
  applyStylesPatch(patch.edgeStyles);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, layout: normalizeLayout({ positions: sortedObjectFromEntries(maps.positions.entries()), edgeStyles: sortedObjectFromEntries(maps.edgeStyles.entries()) }, afterDoc) };
}

// ---- revision --------------------------------------------------------------

function normalizedSnapshotParts(snapshot) {
  const source = isPlainObject(snapshot) ? snapshot : {};
  const doc = isPlainObject(source.doc) ? source.doc : null;
  const bindings = Array.isArray(source.bindings) ? source.bindings : [];
  const draftSource = source.drafts instanceof Set ? [...source.drafts] : (Array.isArray(source.drafts) ? source.drafts : []);
  const drafts = draftSource.filter((key) => typeof key === 'string').sort();
  return { doc, bindings, docs: drafts, layout: normalizeLayout(source.layout, doc) };
}

/**
 * Canonical revision over the accepted document, bindings, layout and local
 * draft key set. Selection, view, busy and shape tables are deliberately absent.
 */
export function computeRevision(snapshot) {
  const parts = normalizedSnapshotParts(snapshot);
  const text = stableStringify({ doc: parts.doc, bindings: parts.bindings, layout: parts.layout, drafts: parts.docs });
  return 'r1-' + fnv1a64(text) + '-' + text.length.toString(36);
}

function snapshotFields(snapshot) {
  const source = isPlainObject(snapshot) ? snapshot : {};
  const parts = normalizedSnapshotParts(source);
  const revision = computeRevision({ doc: parts.doc, bindings: parts.bindings, layout: parts.layout, drafts: parts.docs });
  return {
    revision,
    doc: parts.doc,
    shapes: isPlainObject(source.shapes) ? source.shapes : {},
    scope_shapes: isPlainObject(source.scope_shapes) ? source.scope_shapes : {},
    bindings: parts.bindings,
    layout: parts.layout,
    busy: Boolean(source.busy),
    pending: source.pending === undefined ? null : source.pending,
    dirty: Boolean(source.dirty),
  };
}

// ---- candidate validation and rename reports -------------------------------

function bindingKey(binding) {
  if (!isPlainObject(binding)) return null;
  const path = Array.isArray(binding.path) ? binding.path : null;
  if (path === null || typeof binding.name !== 'string') return null;
  return JSON.stringify([path, binding.name]);
}

function moduleNameOf(raw) {
  if (typeof raw === 'string') return raw === '' ? null : raw;
  if (isPlainObject(raw) && typeof raw.name === 'string' && raw.name !== '') return raw.name;
  return null;
}

function structuralStep(entry, scope, name) {
  const steps = [];
  if (entry.op === 'group') {
    for (const raw of Array.isArray(entry.members) ? entry.members : []) {
      const member = moduleNameOf(raw);
      if (member !== null) steps.push({ op: 'move', from: [...scope, member], to: [...scope, name, member] });
    }
  } else if (entry.op === 'release') {
    // Variable conflict renames belong to the released group scope, so a parent
    // selection with the same name is never renamed; then descendants move out,
    // and finally the group shell itself disappears.
    for (const item of Array.isArray(entry.renamedVariables) ? entry.renamedVariables : []) {
      if (isPlainObject(item) && typeof item.from === 'string' && typeof item.to === 'string') {
        steps.push({ op: 'variable', scope: [...scope, name], name: item.from, to: item.to });
      }
    }
    const oldName = new Map();
    for (const item of Array.isArray(entry.renamedModules) ? entry.renamedModules : []) {
      if (isPlainObject(item) && typeof item.from === 'string' && typeof item.to === 'string') {
        oldName.set(item.to, item.from);
      }
    }
    const moved = new Set();
    for (const raw of Array.isArray(entry.movedModules) ? entry.movedModules : []) {
      if (typeof raw !== 'string' || raw === '') continue;
      moved.add(raw);
      steps.push({ op: 'move', from: [...scope, name, oldName.has(raw) ? oldName.get(raw) : raw], to: [...scope, raw] });
    }
    for (const item of Array.isArray(entry.renamedModules) ? entry.renamedModules : []) {
      if (!isPlainObject(item) || typeof item.from !== 'string' || typeof item.to !== 'string') continue;
      if (moved.has(item.to)) continue;
      steps.push({ op: 'move', from: [...scope, name, item.from], to: [...scope, item.to] });
    }
    steps.push({ op: 'move', from: [...scope, name], to: [...scope] });
  }
  return steps;
}

/**
 * Rename report for navigation convergence. `paths`/`variables` keep the
 * historical rename-step-only shape. Group and release are structural moves
 * without a rename step, so when either appears the applied plan also reports
 * an ordered `moves` list the page replays step by step (a later release can
 * undo an earlier group, which no single-stage from/to table can express).
 */
function collectRenames(applied) {
  const renames = { paths: [], variables: [] };
  const moves = [];
  let structural = false;
  for (const entry of appliedEntries(applied)) {
    const scope = Array.isArray(entry.scope) ? [...entry.scope] : [];
    const name = typeof entry.name === 'string' && entry.name !== '' ? entry.name : null;
    if (entry.op === 'rename' && entry.kind === 'module'
        && typeof entry.name === 'string' && typeof entry.to === 'string') {
      renames.paths.push({ from: [...scope, entry.name], to: [...scope, entry.to] });
      moves.push({ op: 'move', from: [...scope, entry.name], to: [...scope, entry.to] });
    } else if (entry.op === 'rename' && entry.kind === 'variable'
        && typeof entry.name === 'string' && typeof entry.to === 'string') {
      renames.variables.push({ scope: [...scope], name: entry.name, to: entry.to });
      moves.push({ op: 'variable', scope: [...scope], name: entry.name, to: entry.to });
    } else if (entry.op === 'group' || entry.op === 'release') {
      structural = true;
      if (name !== null) moves.push(...structuralStep(entry, scope, name));
    }
  }
  if (structural) renames.moves = moves;
  return renames;
}


function appliedFromPlan(plan) {
  if (!Array.isArray(plan)) return [];
  return plan.filter((step) => isPlainObject(step)).map((step) => {
    const copy = { ...step };
    if (!Array.isArray(copy.scope)) copy.scope = [];
    return copy;
  });
}

function appliedFor(op, req, payload) {
  if (isPlainObject(payload) && Array.isArray(payload.applied)) return payload.applied;
  if (op === 'edit') return appliedFromPlan(req && isPlainObject(req.args) ? req.args.plan : null);
  return [];
}

function pathInsideOrAtLock(targetPath, roots) {
  return roots.some((root) => isPrefixPath(root, targetPath));
}

function appliedLockedViolation(applied, roots) {
  if (roots.length === 0) return null;
  for (const entry of appliedEntries(applied)) {
    const scope = Array.isArray(entry.scope) ? entry.scope : [];
    // Every step whose target scope is at/inside a locked root is refused.
    if (pathInsideOrAtLock(scope, roots)) return entry.op + ' at locked scope';
    const targets = [];
    if (entry.op === 'put') {
      if ((entry.kind === 'module' || entry.kind === 'subgraph') && typeof entry.name === 'string') targets.push([...scope, entry.name]);
    } else if (entry.op === 'rename') {
      if (entry.kind === 'module') {
        if (typeof entry.name === 'string') targets.push([...scope, entry.name]);
        if (typeof entry.to === 'string') targets.push([...scope, entry.to]);
      }
    } else if (entry.op === 'delete_selection') {
      for (const item of Array.isArray(entry.items) ? entry.items : []) {
        if (isPlainObject(item) && (item.kind === 'module' || item.kind === 'subgraph') && typeof item.name === 'string') {
          targets.push([...scope, item.name]);
        }
      }
    } else if (entry.op === 'group') {
      if (typeof entry.name === 'string') targets.push([...scope, entry.name]);
      for (const member of Array.isArray(entry.members) ? entry.members : []) {
        if (typeof member === 'string') targets.push([...scope, member]);
      }
    } else if (entry.op === 'release') {
      if (typeof entry.name === 'string') targets.push([...scope, entry.name]);
    } else if (entry.op === 'describe' || entry.op === 'params') {
      if (entry.kind === 'module' && typeof entry.name === 'string') targets.push([...scope, entry.name]);
      else if (entry.op === 'params' && entry.kind === 'scope') targets.push(scope);
    } else if (entry.op === 'axis') {
      if (typeof entry.name === 'string') targets.push([...scope, entry.name]);
    } else if (entry.op === 'param_defs') {
      targets.push(scope);
    }
    for (const target of targets) {
      if (pathInsideOrAtLock(target, roots)) return entry.op + ' ' + target.join('.');
      // Any strict ancestor target (replacement, rename, params/paramDefs/description
      // edit, group/release/delete) can alter how the locked instance resolves.
      if (roots.some((root) => isPrefixPath(target, root))) return entry.op + ' ancestor ' + target.join('.');
    }
  }
  return null;
}

/**
 * Insert may append its own binding but cannot touch existing instances.
 * Edits may change individual instances as authorized by the plan.
 */
function validateCandidate(op, args, oldSnapshot, payload, applied, layoutPatches) {
  const docErrors = validateCandidateDoc(payload);
  if (docErrors.length > 0) return docErrors;
  if (op === 'edit') {
    const plan = isPlainObject(args) && Array.isArray(args.plan) ? args.plan : null;
    return validateEditCandidate({
      oldSnapshot,
      payload,
      plan,
      applied,
      layoutPatches: Array.isArray(layoutPatches) ? layoutPatches : [],
    });
  }
  return validateInsertCandidate(args, oldSnapshot, payload, applied);
}

function validateCandidateDoc(payload) {
  const errors = [];
  if (!isPlainObject(payload) || !isPlainObject(payload.doc)
      || !isPlainObject(payload.doc.variables) || !isPlainObject(payload.doc.modules)) {
    return [{ path: '', code: 'candidate-doc', message: '候选缺少有效文档' }];
  }
  return errors;
}

function validateInsertCandidate(args, oldSnapshot, payload, applied) {
  const errors = [];
  const oldDoc = isPlainObject(oldSnapshot) ? oldSnapshot.doc : null;
  const oldBindings = isPlainObject(oldSnapshot) && Array.isArray(oldSnapshot.bindings) ? oldSnapshot.bindings : [];
  const newDoc = payload.doc;
  const newBindings = bindingsOfPayload(payload);
  const oldByKey = new Map();
  for (const binding of oldBindings) {
    const key = bindingKey(binding);
    if (key !== null) oldByKey.set(key, binding);
  }
  const newByKey = new Map();
  for (const binding of newBindings) {
    const key = bindingKey(binding);
    if (key !== null) newByKey.set(key, binding);
  }
  const allowed = new Set();
  const addAllowed = (path, name) => {
    if (Array.isArray(path) && typeof name === 'string' && name !== '') allowed.add(JSON.stringify([path, name]));
  };
  if (isPlainObject(args)) {
    addAllowed(Array.isArray(args.path) ? args.path : [], args.name);
  }
  if (isPlainObject(payload.applied)) {
    addAllowed(Array.isArray(payload.applied.path) ? payload.applied.path : [], payload.applied.name);
  } else if (Array.isArray(payload.applied)) {
    for (const entry of payload.applied) {
      if (isPlainObject(entry)) addAllowed(Array.isArray(entry.path) ? entry.path : [], entry.name);
    }
  }
  let extras = 0;
  for (const [key, binding] of newByKey) {
    if (!oldByKey.has(key)) {
      extras += 1;
      if (!allowed.has(key)) {
        errors.push({ path: 'subgraphs.bindings', code: 'bindings-changed', message: 'insert 只允许新增本次插入实例的绑定: ' + String(binding && binding.name) });
      }
    } else if (stableStringify(oldByKey.get(key)) !== stableStringify(binding)) {
      errors.push({ path: 'subgraphs.bindings', code: 'bindings-changed', message: '既有绑定记录必须原样保留: ' + String(binding && binding.name) });
    }
  }
  for (const key of oldByKey.keys()) {
    if (!newByKey.has(key)) {
      errors.push({ path: 'subgraphs.bindings', code: 'bindings-changed', message: '既有绑定记录不得被移除' });
    }
  }
  if (extras > allowed.size) {
    errors.push({ path: 'subgraphs.bindings', code: 'bindings-changed', message: 'insert 新增的绑定记录数量超过本次插入实例' });
  }
  const roots = [];
  for (const binding of oldBindings) {
    const key = bindingKey(binding);
    if (key === null) continue;
    const rootPath = [...binding.path, binding.name];
    roots.push(rootPath);
    const oldNode = nodeAtPath(oldDoc, rootPath);
    const newNode = nodeAtPath(newDoc, rootPath);
    if (oldNode === undefined) continue;
    if (newNode === undefined || stableStringify(oldNode) !== stableStringify(newNode)) {
      errors.push({ path: 'modules.' + rootPath.join('.'), code: 'binding-locked', message: '已有绑定实例的锁定子树被改动: ' + rootPath.join(' › ') });
    }
  }
  if (oldDoc !== null) {
    const violation = appliedLockedViolation(applied, roots);
    if (violation !== null) {
      errors.push({ path: '', code: 'binding-locked', message: '计划目标触及锁定绑定实例或其祖先: ' + violation });
    }
  }
  return errors;
}

// ---- controller ------------------------------------------------------------

/**
 * Create the live-canvas controller. api is supplied by app.mjs:
 *   snapshot(), canWrite(), exclusive(async (tx) => ...), applyEdit(input),
 *   applyInsert(input), plus optional fetch/document/window/timers/hasNativeMenu/
 *   ready/refreshCatalog.
 * Returns {start, stop, restore, pollNow, getState}.
 */
export function createAiLive(api) {
  const deps = isPlainObject(api) ? api : {};
  const fetchImpl = typeof deps.fetch === 'function'
    ? deps.fetch
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  const docRef = deps.document !== undefined ? deps.document
    : (typeof document !== 'undefined' ? document : null);
  const winRef = deps.window !== undefined ? deps.window
    : (typeof window !== 'undefined' ? window : null);
  const timerApi = isPlainObject(deps.timers) ? deps.timers : {};
  const timers = {
    setTimeout: typeof timerApi.setTimeout === 'function'
      ? (fn, ms) => timerApi.setTimeout(fn, ms)
      : (fn, ms) => setTimeout(fn, ms),
    clearTimeout: typeof timerApi.clearTimeout === 'function'
      ? (id) => timerApi.clearTimeout(id)
      : (id) => clearTimeout(id),
    now: typeof timerApi.now === 'function' ? () => timerApi.now() : () => Date.now(),
  };

  let started = false;
  let enabled = false;
  let bootId = null;
  let generation = 0;
  let timer = null;
  let polling = false;
  let pollPromise = null;
  let wakeQueued = false;
  let listenersAttached = false;
  let lastError = null;
  const unreplied = new Map();
  const pendingCommits = new Map();

  function hasNativeMenu() {
    if (typeof deps.hasNativeMenu === 'function') {
      try { return Boolean(deps.hasNativeMenu()); } catch { return false; }
    }
    if (docRef && typeof docRef.getElementById === 'function') {
      try { return Boolean(docRef.getElementById('vai-ai-live')); } catch { return false; }
    }
    return false;
  }

  function isVisible() {
    if (!docRef) return true;
    if (typeof docRef.visibilityState === 'string') return docRef.visibilityState !== 'hidden';
    if (typeof docRef.hidden === 'boolean') return !docRef.hidden;
    return true;
  }

  function pollDelay() {
    return isVisible() ? VISIBLE_POLL_MS : HIDDEN_POLL_MS;
  }

  function alive(gen) {
    return started && enabled && generation === gen;
  }

  function errorItem(code, message, path) {
    return { path: typeof path === 'string' ? path : '', code, message };
  }

  function clearTimer() {
    if (timer !== null) {
      timers.clearTimeout(timer);
      timer = null;
    }
  }

  function schedule(ms) {
    clearTimer();
    if (!started || !enabled || !bootId) return;
    timer = timers.setTimeout(() => {
      timer = null;
      pollOnce().catch((error) => { lastError = error; });
    }, Math.max(0, Number(ms) || 0));
  }

  function trimMap(map) {
    while (map.size > MAX_UNCERTAIN) map.delete(map.keys().next().value);
  }

  function rememberUnreplied(reqId, boot, result) {
    if (typeof reqId !== 'string' || !reqId || !boot) return;
    unreplied.delete(reqId);
    unreplied.set(reqId, { boot, result });
    trimMap(unreplied);
  }

  function clearSessionCaches() {
    unreplied.clear();
    pendingCommits.clear();
  }

  async function fetchStatus() {
    if (!fetchImpl) return null;
    try {
      const response = await fetchImpl('/api/ai/status', { method: 'GET', headers: { Accept: 'application/json' } });
      if (!response || typeof response.json !== 'function') return null;
      const data = await response.json();
      return isPlainObject(data) && data.ok === true ? data : null;
    } catch (error) {
      lastError = error;
      return null;
    }
  }

  async function post(suffix, payload, bootOverride) {
    if (!fetchImpl) throw Object.assign(new Error('AI 实时协作通道不可用'), { transport: true });
    const body = { ...(isPlainObject(payload) ? payload : {}) };
    if (bootOverride !== undefined && bootOverride !== null) body.bootId = bootOverride;
    const response = await fetchImpl(AI_BASE + suffix, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-VariAI-Request': '1' },
      body: JSON.stringify(body),
    });
    const httpStatus = response && response.status !== undefined ? Number(response.status) : 0;
    if (httpStatus === 413) {
      // A too-large reply is an explicit, terminal transport answer: do not turn it
      // into a generic network retry that would resend the same huge receipt forever.
      throw Object.assign(new Error('AI 路由负载过大（HTTP 413）'), { transport: true, httpStatus: 413 });
    }
    let data = null;
    try {
      if (response && typeof response.json === 'function') data = await response.json();
    } catch { data = null; }
    if (!isPlainObject(data)) {
      throw Object.assign(new Error('AI 路由响应无效'), { transport: true });
    }
    return data;
  }

  function applyStatus(detail) {
    if (!isPlainObject(detail) || detail.ok !== true) return;
    const nextBoot = typeof detail.bootId === 'string' && detail.bootId ? detail.bootId : bootId;
    const nextEnabled = detail.enabled === true;
    const bootChanged = nextBoot !== bootId;
    if (bootChanged) {
      bootId = nextBoot;
      clearSessionCaches();
      generation += 1;
    }
    const wasEnabled = enabled;
    enabled = nextEnabled;
    if (!enabled) {
      clearTimer();
      return;
    }
    if (!started || !bootId) return;
    if (!wasEnabled || bootChanged) {
      generation += 1;
      schedule(0);
    }
  }

  function onStatusEvent(event) {
    const detail = event && event.detail;
    if (isPlainObject(detail) && detail.ok === true) applyStatus(detail);
  }

  function onVisibility() {
    if (!started) return;
    if (isVisible()) {
      if (enabled && bootId) schedule(0);
    } else if (enabled && bootId && timer !== null) {
      clearTimer();
      schedule(HIDDEN_POLL_MS);
    }
  }

  function onFocus() {
    if (started && enabled && bootId && isVisible()) schedule(0);
  }

  function attachListeners() {
    if (listenersAttached) return;
    listenersAttached = true;
    try { if (docRef && typeof docRef.addEventListener === 'function') {
      docRef.addEventListener('variai-ai-status', onStatusEvent);
      docRef.addEventListener('visibilitychange', onVisibility);
      docRef.addEventListener('focus', onFocus);
    } } catch { /* non-DOM document */ }
    try { if (winRef && typeof winRef.addEventListener === 'function') winRef.addEventListener('focus', onFocus); } catch { /* optional */ }
  }

  function detachListeners() {
    if (!listenersAttached) return;
    listenersAttached = false;
    try { if (docRef && typeof docRef.removeEventListener === 'function') {
      docRef.removeEventListener('variai-ai-status', onStatusEvent);
      docRef.removeEventListener('visibilitychange', onVisibility);
      docRef.removeEventListener('focus', onFocus);
    } } catch { /* optional */ }
    try { if (winRef && typeof winRef.removeEventListener === 'function') winRef.removeEventListener('focus', onFocus); } catch { /* optional */ }
  }

  async function start() {
    if (started) return getState();
    started = true;
    enabled = false;
    generation += 1;
    attachListeners();
    if (!hasNativeMenu()) {
      return getState();
    }
    const status = await fetchStatus();
    if (status !== null) applyStatus(status);
    return getState();
  }

  function stop() {
    started = false;
    enabled = false;
    generation += 1;
    clearTimer();
    detachListeners();
    // bootId is deliberately retained so history restore still works while the
    // authorization switch is off (callers can stop polling without losing it).
  }

  function isExpired(request) {
    if (!isPlainObject(request)) return true;
    if (typeof request.expiresAt !== 'number' || !Number.isFinite(request.expiresAt)) return true;
    return timers.now() >= request.expiresAt;
  }

  function staleResult(snapshot, message) {
    const fields = snapshotFields(snapshot);
    return {
      status: 'stale',
      ...fields,
      errors: [errorItem('stale', message || '画布已变化，请重新读取快照后再计划', 'ifRevision')],
    };
  }

  function failedResult(data, snapshot, fallbackMessage) {
    const status = data && typeof data.status === 'string' && data.status
      ? data.status : 'rejected';
    const errors = Array.isArray(data && data.errors) && data.errors.length
      ? data.errors : [errorItem(status, (data && data.message) || fallbackMessage || 'AI 请求被拒绝', '')];
    const result = { status, errors };
    let revision = null;
    try { revision = snapshot ? snapshotFields(snapshot).revision : null; } catch { revision = null; }
    if (revision !== null) result.revision = revision;
    if (status === 'stale' && snapshot) Object.assign(result, snapshotFields(snapshot));
    return result;
  }

  /** Normalize the page write gate (busy/blocks) into a reply result without changing state. */
  function gateFailureResult(failure, snapshot) {
    const source = isPlainObject(failure) ? failure : {};
    const currentSnapshot = isPlainObject(snapshot) ? snapshot : runSafeSnapshot();
    let revision = null;
    try { revision = currentSnapshot ? snapshotFields(currentSnapshot).revision : null; } catch { revision = null; }
    const raw = Array.isArray(source.errors) ? source.errors : [];
    const errors = raw.length > 0
      ? raw.map((item) => (isPlainObject(item)
        ? { path: typeof item.path === 'string' ? item.path : '', code: typeof item.code === 'string' && item.code ? item.code : 'busy', message: typeof item.message === 'string' ? item.message : '画布正忙' }
        : errorItem('busy', '画布正忙', '')))
      : [errorItem('busy', '画布正忙', '')];
    return { status: typeof source.status === 'string' && source.status ? source.status : 'busy', revision, errors };
  }

  function tooLargeReplyResult() {
    return {
      status: 'rejected',
      errors: [errorItem('too-large', '回执过大，无法写入信箱（HTTP 413）；请缩小请求或重新读取较小的快照', '')],
    };
  }

  /**
   * The native reply route now writes its own small terminal too-large receipt
   * for oversized snapshots (HTTP 200 with a rejected/too-large error). That
   * receipt is already final: never cache the original big result in unreplied.
   */
  function isTerminalTooLarge(data) {
    if (!isPlainObject(data) || data.ok === true) return false;
    const errors = Array.isArray(data.errors) ? data.errors : [];
    return errors.some((item) => isPlainObject(item) && item.code === 'too-large');
  }

  async function sendReply(reqId, result, boot) {
    if (typeof reqId !== 'string' || !reqId || !boot) return false;
    try {
      const data = await post('reply', { reqId, result }, boot);
      if (data && data.ok === true) {
        unreplied.delete(reqId);
        return true;
      }
      lastError = data;
      if (isTerminalTooLarge(data)) {
        // Native already finished the request with its own small too-large receipt.
        unreplied.delete(reqId);
        return true;
      }
      rememberUnreplied(reqId, boot, result);
      return false;
    } catch (error) {
      lastError = error;
      if (error && error.httpStatus === 413) {
        // Same reqId, tiny rejected receipt: the original big result is never
        // cached or resent, so one oversized snapshot cannot block the mailbox.
        const fallback = tooLargeReplyResult();
        try {
          const data = await post('reply', { reqId, result: fallback }, boot);
          if (data && data.ok === true) {
            unreplied.delete(reqId);
            return true;
          }
          lastError = data;
          if (isTerminalTooLarge(data)) {
            unreplied.delete(reqId);
            return true;
          }
          rememberUnreplied(reqId, boot, fallback);
          return false;
        } catch (fallbackError) {
          lastError = fallbackError;
          rememberUnreplied(reqId, boot, fallback);
          return false;
        }
      }
      rememberUnreplied(reqId, boot, result);
      return false;
    }
  }

  async function sendReplySafely(reqId, result, boot) {
    return sendReply(reqId, result, boot);
  }

  async function prepareWithRetry(req, epoch, boot) {
    let lastFailure = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const data = await post('plan/prepare', { reqId: req.reqId, epoch }, boot);
        return { kind: 'response', data };
      } catch (error) {
        lastFailure = error;
      }
    }
    lastError = lastFailure;
    return { kind: 'transport' };
  }

  async function commitWithRetry(req, prepareId, revision, boot) {
    let lastFailure = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const data = await post('plan/commit', { reqId: req.reqId, prepareId, revision }, boot);
        if (isPlainObject(data) && data.ok === true) return { kind: 'response', data };
        if (isPlainObject(data) && data.transport === true) { lastFailure = data; continue; }
        return { kind: 'response', data };
      } catch (error) {
        lastFailure = error;
      }
    }
    lastError = lastFailure;
    return { kind: 'transport' };
  }

  function buildSnapshotReplyResult(snapshot) {
    return { status: 'ok', ...snapshotFields(snapshot) };
  }

  function resultForAdopt(op, data, revision) {
    const result = { status: 'applied', revision };
    const payload = isPlainObject(data) ? data.payload : null;
    if (isPlainObject(payload) && payload.applied !== undefined) result.applied = payload.applied;
    return result;
  }

  async function adoptAndFinish(op, data, stored) {
    const payload = isPlainObject(data) && isPlainObject(data.payload) ? data.payload : null;
    if (!payload) {
      return { outcome: 'reply', result: failedResult({ ok: false, status: 'rejected', errors: [errorItem('commit-failed', '提交回包缺少候选文档', '')] }, null) };
    }
    const handle = isPlainObject(data) && typeof data.handle === 'string' ? data.handle : '';
    const needsHandle = op === 'insert.apply' || (op === 'edit' && stored.bindingChanged === true);
    if (needsHandle && !handle) {
      const label = op === 'edit' ? 'AI 编辑' : 'AI 插入';
      return { outcome: 'reply', result: failedResult({ ok: false, status: 'rejected', errors: [errorItem('commit-failed', label + '回包缺少可信句柄', '')] }, null) };
    }
    const revision = stored.revision;
    let applyResult = null;
    try {
      if (op === 'edit') {
        const input = { payload, layout: stored.layout, undo: stored.undo, renames: stored.renames };
        // A binding-changing commit carries the same trusted native handle as an
        // insert: the page keeps only the opaque handle plus both layout halves.
        if (stored.bindingChanged === true) input.handle = handle;
        applyResult = deps.applyEdit(input);
      } else {
        applyResult = deps.applyInsert({ payload, layout: stored.layout, undo: stored.undo, handle, renames: stored.renames });
      }
    } catch (error) {
      lastError = error;
      return { outcome: 'reply', result: { status: 'applied', revision, errors: [errorItem('apply-failed', '本地采纳失败: ' + (error && error.message ? error.message : String(error)), '')] } };
    }
    if (isPlainObject(applyResult) && applyResult.ok === false) {
      return { outcome: 'reply', result: { status: 'applied', revision, errors: Array.isArray(applyResult.errors) ? applyResult.errors : [errorItem('apply-failed', '本地采纳被拒绝', '')] } };
    }
    return { outcome: 'reply', result: resultForAdopt(op, data, revision) };
  }

  /**
   * Run one write transaction inside api.exclusive(). Returns either a reply
   * result to send after releasing the exclusive lock, or a retry/no-reply signal.
   */
  async function runWrite(req, tx, gen, boot) {
    const op = req.op;
    let snapshot;
    try { snapshot = deps.snapshot(); } catch (error) { lastError = error; snapshot = null; }
    if (!isPlainObject(snapshot) || !isPlainObject(snapshot.doc)) {
      return { outcome: 'reply', result: failedResult({ ok: false, status: 'busy', errors: [errorItem('busy', '模型尚未加载', '')] }, snapshot) };
    }
    const revisionNow = snapshotFields(snapshot).revision;
    if (!alive(gen) || bootId !== boot) return { outcome: 'abort' };
    if (typeof req.ifRevision !== 'string' || req.ifRevision === '' || req.ifRevision !== revisionNow) {
      return { outcome: 'reply', result: staleResult(snapshot, 'revision 已变化，请重新读取快照后重试') };
    }
    if (isExpired(req)) {
      return { outcome: 'reply', result: { status: 'expired', revision: revisionNow, errors: [errorItem('expired', '请求已过期，未执行', 'reqId')] } };
    }
    const epoch = isPlainObject(tx) && isPlainObject(tx.undo) && Number.isInteger(tx.undo.epoch)
      ? tx.undo.epoch : (Number.isInteger(snapshot.epoch) ? snapshot.epoch : 0);
    if (isPlainObject(tx) && isPlainObject(tx.undo) && Number.isInteger(tx.undo.epoch) && Number.isInteger(snapshot.epoch)
        && tx.undo.epoch !== snapshot.epoch) {
      return { outcome: 'reply', result: staleResult(snapshot, '历史 epoch 已变化，请重新读取快照后重试') };
    }
    const prepared = await prepareWithRetry(req, epoch, boot);
    if (prepared.kind === 'transport') return { outcome: 'none' };
    if (!alive(gen) || bootId !== boot) return { outcome: 'abort' };
    const res = prepared.data;
    if (!isPlainObject(res) || res.ok !== true) {
      let fresh = null; try { fresh = deps.snapshot(); } catch { fresh = null; }
      return { outcome: 'reply', result: failedResult(res, fresh, 'AI 预检失败') };
    }
    if (typeof res.prepareId !== 'string' || res.prepareId === '') {
      return { outcome: 'reply', result: failedResult({ ok: false, status: 'rejected', errors: [errorItem('prepare-failed', '预检未返回 prepareId', '')] }, snapshot) };
    }
    // Prepare yielded: re-check accepted revision, history epoch and pending human
    // work against the live page. busy here is our own aiApplying lock and is ignored;
    // only pending (drafts/field/portStage/gesture/dialog/nudge) can block.
    let afterPrepare = null;
    try { afterPrepare = deps.snapshot(); } catch (error) { lastError = error; afterPrepare = null; }
    if (!isPlainObject(afterPrepare) || !isPlainObject(afterPrepare.doc)) {
      return { outcome: 'reply', result: failedResult({ ok: false, status: 'busy', errors: [errorItem('busy', '模型尚未加载', '')] }, afterPrepare) };
    }
    const afterPrepareRevision = snapshotFields(afterPrepare).revision;
    if (afterPrepareRevision !== revisionNow) {
      return { outcome: 'reply', result: staleResult(afterPrepare, '预检期间画布 revision 已变化，请重新读取快照后重试') };
    }
    const afterPrepareEpoch = Number.isInteger(afterPrepare.epoch) ? afterPrepare.epoch : epoch;
    if (afterPrepareEpoch !== epoch) {
      return { outcome: 'reply', result: staleResult(afterPrepare, '预检期间历史 epoch 已变化，请重新读取快照后重试') };
    }
    if (afterPrepare.pending) {
      return { outcome: 'reply', result: { status: 'busy', revision: afterPrepareRevision, errors: [errorItem('busy', '画布上有未完成的编辑或操作，请先完成或取消', '')] } };
    }
    const payload = res.payload;
    const applied = appliedFor(op, req, payload);
    const args = isPlainObject(req.args) ? req.args : {};
    const replyLayout = res.layout;
    const requestLayout = args.layout;
    const layoutPatches = [];
    if (replyLayout !== undefined) layoutPatches.push(replyLayout);
    if (requestLayout !== undefined && stableStringify(requestLayout) !== stableStringify(replyLayout)) {
      layoutPatches.push(requestLayout);
    }
    const validationErrors = validateCandidate(op, args, snapshot, payload, applied, layoutPatches);
    const migrated = migrateLayout({
      oldDoc: snapshot.doc, newDoc: isPlainObject(payload) ? payload.doc : null,
      layout: snapshot.layout, applied,
    });
    const patch = replyLayout !== undefined ? replyLayout : requestLayout;
    const patched = validationErrors.length === 0
      ? applyLayoutPatch(migrated, patch === undefined ? {} : patch, payload.doc)
      : { ok: false, errors: [] };
    const errors = [...validationErrors, ...(patched.ok ? [] : patched.errors)];
    const newBindings = bindingsOfPayload(payload);
    if (errors.length === 0) {
      const newLayout = patched.layout;
      const oldLayout = normalizeLayout(snapshot.layout, snapshot.doc);
      const unchangedDoc = stableStringify(snapshot.doc) === stableStringify(payload.doc);
      const unchangedBindings = stableStringify(Array.isArray(snapshot.bindings) ? snapshot.bindings : []) === stableStringify(newBindings);
      const unchangedLayout = stableStringify(oldLayout) === stableStringify(newLayout);
      if (unchangedDoc && unchangedBindings && unchangedLayout) {
        errors.push({ path: '', code: 'noop', message: 'AI 修改没有产生任何变化' });
      } else {
        const newRevision = computeRevision({ doc: payload.doc, bindings: newBindings, layout: newLayout, drafts: [] });
        const oldBindings = Array.isArray(snapshot.bindings) ? snapshot.bindings : [];
        const bindingChanged = stableStringify(oldBindings) !== stableStringify(newBindings);
        if (isExpired(req)) {
          return { outcome: 'reply', result: { status: 'expired', revision: revisionNow, errors: [errorItem('expired', '请求已过期，未执行', 'reqId')] } };
        }
        if (!alive(gen) || bootId !== boot) return { outcome: 'abort' };
        const stored = {
          op, reqId: req.reqId, prepareId: res.prepareId, revision: newRevision,
          undo: isPlainObject(tx) ? tx.undo : null,
          layout: newLayout,
          renames: collectRenames(applied),
          bindingChanged,
          boot,
          oldRevision: revisionNow,
          epoch,
        };
        const committed = await commitWithRetry(req, res.prepareId, newRevision, boot);
        if (committed.kind === 'transport') {
          pendingCommits.delete(req.reqId);
          pendingCommits.set(req.reqId, stored);
          trimMap(pendingCommits);
          return { outcome: 'none' };
        }
        const data = committed.data;
        if (!isPlainObject(data) || data.ok !== true) {
          let fresh = null; try { fresh = deps.snapshot(); } catch { fresh = null; }
          return { outcome: 'reply', result: failedResult(data, fresh, 'AI 提交失败') };
        }
        pendingCommits.delete(req.reqId);
        return adoptAndFinish(op, data, stored);
      }
    }
    if (errors.length > 0) {
      return { outcome: 'reply', result: { status: 'rejected', revision: revisionNow, errors } };
    }
    return { outcome: 'reply', result: failedResult({ ok: false, status: 'rejected', errors: [errorItem('rejected', 'AI 请求被拒绝', '')] }, snapshot) };
  }

  async function handleRequest(req, gen, boot) {
    if (!isPlainObject(req) || typeof req.reqId !== 'string' || !req.reqId) return;
    const reqId = req.reqId;
    // A lost reply is retried verbatim from memory before any work is repeated.
    if (unreplied.has(reqId)) {
      const item = unreplied.get(reqId);
      if (item.boot === boot) {
        await sendReply(reqId, item.result, item.boot);
        return;
      }
      unreplied.delete(reqId);
    }
    if (isExpired(req)) {
      pendingCommits.delete(reqId);
      const result = { status: 'expired', revision: null, errors: [errorItem('expired', '请求已过期，未执行', 'reqId')] };
      await sendReplySafely(reqId, result, boot);
      return;
    }
    const op = req.op;
    if (op === 'snapshot') {
      let snapshot = null;
      try { snapshot = deps.snapshot(); } catch (error) { lastError = error; snapshot = null; }
      if (!isPlainObject(snapshot) || !isPlainObject(snapshot.doc)) {
        await sendReplySafely(reqId, failedResult({ ok: false, status: 'busy', errors: [errorItem('busy', '模型尚未加载', '')] }, snapshot), boot);
        return;
      }
      await sendReplySafely(reqId, buildSnapshotReplyResult(snapshot), boot);
      return;
    }
    if (op === 'insert.preview') {
      let snapshot = null;
      try { snapshot = deps.snapshot(); } catch (error) { lastError = error; snapshot = null; }
      if (!isPlainObject(snapshot) || !isPlainObject(snapshot.doc)) {
        await sendReplySafely(reqId, failedResult({ ok: false, status: 'busy', errors: [errorItem('busy', '模型尚未加载', '')] }, snapshot), boot);
        return;
      }
      const currentRevision = snapshotFields(snapshot).revision;
      if (typeof req.ifRevision === 'string' && req.ifRevision !== '' && req.ifRevision !== currentRevision) {
        await sendReplySafely(reqId, staleResult(snapshot, 'revision 已变化，请重新读取快照后再预览'), boot);
        return;
      }
      // A matched pending commit must be retried with the same commit, never re-prepared.
      let prepared;
      if (pendingCommits.has(reqId)) {
        // Preview requests never commit; this is defensive only.
        pendingCommits.delete(reqId);
      }
      prepared = await prepareWithRetry(req, Number.isInteger(snapshot.epoch) ? snapshot.epoch : 0, boot);
      if (prepared.kind === 'transport') return;
      if (!alive(gen) || bootId !== boot) {
        if (!started) return;
        await sendReplySafely(reqId, { status: 'expired', revision: currentRevision, errors: [errorItem('cancelled', 'AI 实时协作已取消', '')] }, boot);
        return;
      }
      const res = prepared.data;
      if (!isPlainObject(res) || res.ok !== true) {
        let fresh = null; try { fresh = deps.snapshot(); } catch { fresh = null; }
        await sendReplySafely(reqId, failedResult(res, fresh, 'AI 插入预览失败'), boot);
        return;
      }
      if (!isPlainObject(res.preview)) {
        await sendReplySafely(reqId, failedResult({ ok: false, status: 'rejected', errors: [errorItem('prepare-failed', '插入预览没有返回 preview', '')] }, snapshot), boot);
        return;
      }
      await sendReplySafely(reqId, { status: 'ok', revision: currentRevision, preview: res.preview }, boot);
      return;
    }
    if (op === 'edit' || op === 'insert.apply') {
      // A previously interrupted commit is retried with exactly the same prepareId/revision.
      if (pendingCommits.has(reqId)) {
        const stored = pendingCommits.get(reqId);
        if (stored.boot !== boot) { pendingCommits.delete(reqId); await sendReplySafely(reqId, staleResult(runSafeSnapshot(), '页面会话已变化'), boot); return; }
        // The page may have become busy/locked while the commit result was uncertain;
        // re-enter only when the normal human-work gate is open again.
        let pendingGate = null;
        try { pendingGate = deps.canWrite(); } catch (error) { lastError = error; pendingGate = null; }
        if (!isPlainObject(pendingGate) || pendingGate.ok !== true) {
          pendingCommits.delete(reqId);
          await sendReplySafely(reqId, gateFailureResult(pendingGate, runSafeSnapshot()), boot);
          return;
        }
        let result = null;
        try {
          result = await deps.exclusive(async (tx) => {
            const liveSnapshot = deps.snapshot();
            if (!isPlainObject(liveSnapshot) || !isPlainObject(liveSnapshot.doc)) {
              pendingCommits.delete(reqId);
              return { outcome: 'reply', result: failedResult({ ok: false, status: 'busy', errors: [errorItem('busy', '模型尚未加载', '')] }, liveSnapshot) };
            }
            const currentRev = snapshotFields(liveSnapshot).revision;
            // Do not overwrite edits/state that appeared after the lost commit attempt.
            const expectedRev = typeof stored.oldRevision === 'string' ? stored.oldRevision : req.ifRevision;
            if (currentRev !== expectedRev) {
              pendingCommits.delete(reqId);
              return { outcome: 'reply', result: staleResult(liveSnapshot, '提交结果待核实时画布已被编辑，未覆盖本地修改；请重新读取快照') };
            }
            if (Number.isInteger(stored.epoch) && Number.isInteger(liveSnapshot.epoch) && liveSnapshot.epoch !== stored.epoch) {
              pendingCommits.delete(reqId);
              return { outcome: 'reply', result: staleResult(liveSnapshot, '提交结果待核实时历史 epoch 已变化；请重新读取快照') };
            }
            if (liveSnapshot.pending) {
              pendingCommits.delete(reqId);
              return { outcome: 'reply', result: { status: 'busy', revision: currentRev, errors: [errorItem('busy', '画布上有未完成的编辑或操作，请先完成或取消', '')] } };
            }
            const committed = await commitWithRetry(req, stored.prepareId, stored.revision, boot);
            if (committed.kind === 'transport') return { outcome: 'none' };
            const data = committed.data;
            if (!isPlainObject(data) || data.ok !== true) {
              pendingCommits.delete(reqId);
              return { outcome: 'reply', result: failedResult(data, liveSnapshot, 'AI 提交失败') };
            }
            pendingCommits.delete(reqId);
            return adoptAndFinish(req.op, data, { ...stored, undo: isPlainObject(tx) ? tx.undo : stored.undo });
          });
        } catch (error) { lastError = error; result = null; }
        if (result && result.outcome === 'reply') await sendReplySafely(reqId, result.result, boot);
        return;
      }
      let snapshot = null;
      try { snapshot = deps.snapshot(); } catch (error) { lastError = error; snapshot = null; }
      let gate = null;
      try { gate = deps.canWrite(); } catch (error) { lastError = error; gate = null; }
      if (!isPlainObject(gate) || gate.ok !== true) {
        await sendReplySafely(reqId, gateFailureResult(gate, snapshot), boot);
        return;
      }
      if (!isPlainObject(snapshot) || !isPlainObject(snapshot.doc)) {
        await sendReplySafely(reqId, failedResult({ ok: false, status: 'busy', errors: [errorItem('busy', '模型尚未加载', '')] }, snapshot), boot);
        return;
      }
      const currentRevision = snapshotFields(snapshot).revision;
      if (typeof req.ifRevision !== 'string' || req.ifRevision === '' || req.ifRevision !== currentRevision) {
        await sendReplySafely(reqId, staleResult(snapshot, 'revision 已变化，请重新读取快照后重试'), boot);
        return;
      }
      let outcome = null;
      try {
        outcome = await deps.exclusive(async (tx) => runWrite(req, tx, gen, boot));
      } catch (error) {
        lastError = error;
        let fresh = null; try { fresh = deps.snapshot(); } catch { fresh = null; }
        outcome = { outcome: 'reply', result: failedResult({ ok: false, status: 'rejected', errors: [errorItem('apply-failed', 'AI 应用失败: ' + (error && error.message ? error.message : String(error)), '')] }, fresh) };
      }
      if (!outcome || !isPlainObject(outcome)) return;
      if (outcome.outcome === 'reply') {
        await sendReplySafely(reqId, outcome.result, boot);
      } else if (outcome.outcome === 'abort') {
        let fresh = null; try { fresh = deps.snapshot(); } catch { fresh = null; }
        if (started && bootId === boot) {
          await sendReplySafely(reqId, { status: 'expired', revision: fresh ? snapshotFields(fresh).revision : null, errors: [errorItem('cancelled', 'AI 实时协作已取消', '')] }, boot);
        }
      }
      return;
    }
    // Unknown operation: reject without executing anything.
    await sendReplySafely(reqId, { status: 'rejected', revision: null, errors: [errorItem('op', '不支持的 AI 操作: ' + String(op), 'op')] }, boot);
  }

  function runSafeSnapshot() {
    try {
      const snapshot = deps.snapshot();
      return isPlainObject(snapshot) ? snapshot : null;
    } catch { return null; }
  }

  async function pollOnce() {
    if (polling) {
      wakeQueued = true;
      return pollPromise;
    }
    if (!started || !enabled || !bootId) return undefined;
    const gen = generation;
    const boot = bootId;
    polling = true;
    pollPromise = (async () => {
      try {
        // Prefer the app's lightweight readiness callback: an idle 400ms poll must
        // not clone the whole document, shapes, layout, inputs and DOM. Without the
        // callback, keep the old snapshot.doc readiness check for compatibility.
        let ready = false;
        try {
          if (typeof deps.ready === 'function') {
            ready = Boolean(deps.ready());
          } else {
            const snapshot = runSafeSnapshot();
            ready = isPlainObject(snapshot) && isPlainObject(snapshot.doc);
          }
        } catch (error) { lastError = error; ready = false; }
        if (!ready) return; // no model yet: no next call and no snapshot copy
        let data = null;
        try { data = await post('next', {}, boot); } catch (error) { lastError = error; return; }
        if (!alive(gen) || bootId !== boot) return;
        if (!isPlainObject(data) || data.ok !== true) {
          lastError = data;
          return;
        }
        const req = data.request;
        if (isPlainObject(req)) {
          await handleRequest(req, gen, boot);
        } else if (req === null && data.refreshNeeded === true
            && typeof deps.refreshCatalog === 'function') {
          // The guard above proved this poll is alive (started, enabled, same
          // boot); only a strict idle reply may refresh. Awaiting it keeps the
          // single flight, and a throw stays contained in the catch below.
          await deps.refreshCatalog();
        }
      } catch (error) {
        lastError = error;
      }
    })();
    try {
      await pollPromise;
    } finally {
      polling = false;
      pollPromise = null;
      if (started && enabled && bootId) {
        if (wakeQueued) { wakeQueued = false; schedule(0); }
        else schedule(pollDelay());
      }
    }
    return undefined;
  }

  function pollNow() {
    return pollOnce();
  }

  async function restore(handle, direction, epoch) {
    if (typeof handle !== 'string' || handle === ''
        || (direction !== 'undo' && direction !== 'redo')
        || !Number.isInteger(epoch)) {
      return { ok: false, status: 'rejected', errors: [errorItem('restore', '恢复参数无效', '')] };
    }
    if (!bootId) {
      return { ok: false, status: 'busy', errors: [errorItem('busy', '尚未连接到 AI 实时会话', '')] };
    }
    const boot = bootId;
    let data;
    try {
      data = await post('history/restore', { handle, direction, epoch }, boot);
    } catch (error) {
      lastError = error;
      return { ok: false, status: 'busy', errors: [errorItem('busy', '无法连接 AI 实时会话: ' + (error && error.message ? error.message : String(error)), '')] };
    }
    if (isPlainObject(data) && data.ok === true) {
      if (!isPlainObject(data.payload)) {
        return { ok: false, status: 'busy', errors: [errorItem('restore-failed', '恢复回包缺少文档', '')] };
      }
      return { ok: true, payload: data.payload };
    }
    const status = isPlainObject(data) && typeof data.status === 'string' && data.status
      ? data.status : 'stale';
    const errors = isPlainObject(data) && Array.isArray(data.errors) && data.errors.length
      ? data.errors : [errorItem(status, '无法恢复 AI 插入', '')];
    return { ok: false, status, errors };
  }

  function getState() {
    return {
      started, enabled, bootId, polling,
      unreplied: unreplied.size, pendingCommits: pendingCommits.size,
      lastError: lastError ? String(lastError.message || lastError) : null,
    };
  }

  return { start, stop, restore, pollNow, getState };
}
