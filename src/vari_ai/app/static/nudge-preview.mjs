/**
 * Lightweight SVG preview for arrow-key nudges.
 *
 * `createNudgePreview(svg, selection)` indexes the rendered scope once and
 * moves only the selected `.node`/`.variable` groups plus the `.edge`,`.edge-hit`
 * and `.edge-arrow` paths attached to them. It never re-routes or rebuilds the
 * DOM; the caller owns scheduling, the final committed render and undo.
 *
 * `move(dx, dy)` receives the absolute displacement from the start of the
 * preview in world units. Every result is derived from the original attribute
 * values captured during indexing, so repeated moves cannot accumulate drift.
 * `reset()` restores those original attributes exactly, including removing a
 * transform that did not exist before the preview started.
 *
 * A translated path may not run along, touch or crowd another variable's drawn
 * line. When that happens the moved `.edge`, its `.edge-hit` and its
 * `.edge-arrow` are hidden and marked `data-net-issue="pending"` until the
 * conflict clears or the preview resets. Paths of other networks are parsed
 * once during indexing and only locally compared on moves, so nothing that did
 * not move is ever written.
 */
import { netBounds, netConflict, netProfile } from './net-geometry.mjs';

const SEP = String.fromCharCode(0);
const START = 1;
const END = 2;
const ALL = 3;

// Paths written by routing.edgePathData are always absolute uppercase M/L/C:
// 'M x y L x y C x1 y1 x2 y2 x3 y3'. Anything else is left untouched.
const PATH_TOKEN = /[A-Za-z]|[-+]?(?:[0-9]+[.]?[0-9]*|[.][0-9]+)(?:[eE][-+]?[0-9]+)?/g;
const PATH_ARGS = { M: 2, L: 2, C: 6 };

const PENDING = 'pending';
const ISSUE_ATTRIBUTE = 'data-net-issue';
const HIDDEN_ATTRIBUTE = 'visibility';
const HIDDEN_VALUE = 'hidden';
const NEAR_PAD = 2; // same 2px broad phase as net-geometry's clearance check

function formatNumber(value) {
  if (value === 0) return '0';
  const rounded = Math.round(value * 1e9) / 1e9;
  return String(rounded === 0 ? 0 : rounded);
}

function readAttribute(element, name) {
  if (!element || typeof element.getAttribute !== 'function') return null;
  try {
    const value = element.getAttribute(name);
    return value === null || value === undefined ? null : String(value);
  } catch {
    return null;
  }
}

function writeAttribute(element, name, value) {
  if (!element || typeof element.setAttribute !== 'function') return;
  try {
    element.setAttribute(name, value);
  } catch {
    // A DOM replaced mid-session may reject writes; reset must stay safe.
  }
}

function eraseAttribute(element, name) {
  if (element && typeof element.removeAttribute === 'function') {
    try {
      element.removeAttribute(name);
      return;
    } catch {
      // Fall through to the attribute write so the helper never throws.
    }
  }
  writeAttribute(element, name, '');
}

function restoreAttribute(element, name, original) {
  if (original === null) eraseAttribute(element, name);
  else writeAttribute(element, name, original);
}

function readData(element, datasetKey, attributeName) {
  const dataset = element && element.dataset;
  if (dataset) {
    const value = dataset[datasetKey];
    if (value !== undefined && value !== null) return String(value);
  }
  const raw = readAttribute(element, attributeName);
  return raw === null ? '' : raw;
}

function queryAll(root, selector) {
  if (!root || typeof root.querySelectorAll !== 'function') return [];
  try {
    const found = root.querySelectorAll(selector);
    return found ? Array.from(found) : [];
  } catch {
    return [];
  }
}

function selectionItems(selection) {
  if (Array.isArray(selection)) return selection;
  if (selection && typeof selection !== 'string' && typeof selection[Symbol.iterator] === 'function') {
    try {
      return Array.from(selection);
    } catch {
      return [];
    }
  }
  if (selection && typeof selection === 'object') return [selection];
  return [];
}

function parsePathData(data) {
  if (typeof data !== 'string' || data.trim() === '') return null;
  const tokens = data.match(PATH_TOKEN);
  if (!tokens || tokens.length === 0) return null;
  const rawCommands = [];
  let command = null;
  let numbers = [];
  const flush = () => {
    if (command === null) return true;
    const expected = PATH_ARGS[command];
    if (!expected || numbers.length !== expected) return false;
    rawCommands.push({ cmd: command, nums: numbers });
    return true;
  };
  for (const token of tokens) {
    if (/^[A-Za-z]$/.test(token)) {
      if (!flush()) return null;
      command = token;
      numbers = [];
    } else {
      if (command === null) return null;
      const value = Number(token);
      if (!Number.isFinite(value)) return null;
      numbers.push(value);
    }
  }
  if (!flush()) return null;
  if (rawCommands.length === 0 || rawCommands[0].cmd !== 'M') return null;
  for (const entry of rawCommands) {
    if (!Object.hasOwn(PATH_ARGS, entry.cmd)) return null;
  }

  const values = [];
  const records = [];
  let pairCount = 0;
  for (const entry of rawCommands) {
    const pairs = [];
    for (let index = 0; index < entry.nums.length; index += 2) {
      values.push(entry.nums[index], entry.nums[index + 1]);
      pairs.push(pairCount);
      pairCount += 1;
    }
    records.push({ cmd: entry.cmd, pairs });
  }
  const allPairs = [];
  for (let pair = 0; pair < pairCount; pair += 1) allPairs.push(pair);

  // A single-end move drags the real endpoint and the cubic handle touching
  // it, preserving the departure/arrival tangent (and the arrow's lead). All
  // other points, including manual waypoints, stay exactly where they were.
  const startPairs = [records[0].pairs[0]];
  if (records.length > 1 && records[1].cmd === 'C') {
    startPairs.push(records[1].pairs[0]);
  }
  const last = records[records.length - 1];
  const endPairs = [];
  if (last.cmd === 'C') {
    endPairs.push(last.pairs[1], last.pairs[2]);
  } else {
    endPairs.push(last.pairs[last.pairs.length - 1]);
  }
  return { records, values, allPairs, startPairs, endPairs };
}

function translatedPath(parsed, mode, dx, dy) {
  const values = translatedValues(parsed, mode, dx, dy);
  return values ? pathDataFromValues(parsed, values) : null;
}

function translatedValues(parsed, mode, dx, dy) {
  if (!parsed) return null;
  let pairs = null;
  if (mode === ALL) pairs = parsed.allPairs;
  else if (mode === START) pairs = parsed.startPairs;
  else if (mode === END) pairs = parsed.endPairs;
  if (!pairs || pairs.length === 0) return null;

  const values = parsed.values.slice();
  for (const pair of pairs) {
    values[pair * 2] += dx;
    values[pair * 2 + 1] += dy;
  }
  return values;
}

function pathDataFromValues(parsed, values) {
  const parts = [];
  for (const record of parsed.records) {
    parts.push(record.cmd);
    for (const pair of record.pairs) {
      parts.push(formatNumber(values[pair * 2]));
      parts.push(formatNumber(values[pair * 2 + 1]));
    }
  }
  return parts.join(' ');
}

/** Rebuild routing line/cubic segments from parsed path values. */
function segmentsFromValues(parsed, values) {
  if (!parsed || !values || parsed.records.length < 2) return null;
  const point = (pair) => ({ x: values[pair * 2], y: values[pair * 2 + 1] });
  let p0 = point(parsed.records[0].pairs[0]);
  const segments = [];
  for (let index = 1; index < parsed.records.length; index += 1) {
    const record = parsed.records[index];
    if (record.cmd === 'L') {
      const p1 = point(record.pairs[0]);
      segments.push({ type: 'line', p0, p1 });
      p0 = p1;
    } else if (record.cmd === 'C') {
      const p1 = point(record.pairs[0]);
      const p2 = point(record.pairs[1]);
      const p3 = point(record.pairs[2]);
      segments.push({ type: 'cubic', p0, p1, p2, p3 });
      p0 = p3;
    }
  }
  return segments.length > 0 ? segments : null;
}

function profileOf(segments) {
  if (!segments) return null;
  try {
    const profile = netProfile(segments);
    return profile && Array.isArray(profile.pieces) && profile.pieces.length > 0 ? profile : null;
  } catch {
    return null;
  }
}

function nearBox(a, b) {
  return a.left <= b.right + NEAR_PAD && a.right >= b.left - NEAR_PAD
    && a.top <= b.bottom + NEAR_PAD && a.bottom >= b.top - NEAR_PAD;
}

function conflictOf(profileA, profileB) {
  if (!profileA || !profileB) return null;
  try {
    return netConflict(profileA, profileB);
  } catch {
    return null;
  }
}

function transformValue(dx, dy) {
  return 'translate(' + formatNumber(dx) + ' ' + formatNumber(dy) + ')';
}

export function createNudgePreview(svg, selection) {
  const moduleNames = new Set();
  const variableNames = new Set();
  const groupKeys = new Set();
  for (const item of selectionItems(selection)) {
    if (!item || typeof item !== 'object') continue;
    let kind = item.kind;
    let name = item.name;
    if ((kind === undefined || name === undefined) && item.dataset) {
      kind = item.dataset.kind;
      name = item.dataset.name;
    }
    if (typeof kind !== 'string' || typeof name !== 'string' || kind === '' || name === '') continue;
    if (kind === 'module' || kind === 'subgraph') {
      moduleNames.add(name);
      groupKeys.add(kind + SEP + name);
    } else if (kind === 'variable') {
      variableNames.add(name);
      groupKeys.add('variable' + SEP + name);
    }
  }

  // One index pass over the drawn scope. Later moves/resets reuse these refs.
  const groupsByKey = new Map();
  for (const element of queryAll(svg, '.node, .variable')) {
    const kind = readData(element, 'kind', 'data-kind');
    const name = readData(element, 'name', 'data-name');
    if (kind === '' || name === '') continue;
    const key = kind + SEP + name;
    let bucket = groupsByKey.get(key);
    if (!bucket) {
      bucket = [];
      groupsByKey.set(key, bucket);
    }
    bucket.push(element);
  }
  const selectedGroups = [];
  const seenGroups = new Set();
  for (const key of groupKeys) {
    const bucket = groupsByKey.get(key);
    if (!bucket) continue;
    for (const element of bucket) {
      if (seenGroups.has(element)) continue;
      seenGroups.add(element);
      selectedGroups.push({ element, originalTransform: readAttribute(element, 'transform') });
    }
  }

  const modeFor = (info) => {
    const moduleSelected = moduleNames.has(info.moduleName);
    const variableSelected = variableNames.has(info.port);
    if (moduleSelected && variableSelected) return ALL;
    if (!moduleSelected && !variableSelected) return 0;
    let fromVariable;
    if (info.from === 'variable') fromVariable = true;
    else if (info.from === 'module') fromVariable = false;
    else fromVariable = info.kind !== 'outputs';
    if (moduleSelected) return fromVariable ? END : START;
    return fromVariable ? START : END;
  };

  const buckets = new Map();
  // Every drawn edge of another network is parsed exactly once here; moves
  // only compare the moved lines against these cached profiles.
  const staticWires = [];
  const indexPaths = (selector, role) => {
    for (const element of queryAll(svg, selector)) {
      const info = {
        moduleName: readData(element, 'edgeModule', 'data-edge-module'),
        kind: readData(element, 'edgeKind', 'data-edge-kind'),
        index: readData(element, 'edgeIndex', 'data-edge-index'),
        port: readData(element, 'edgePort', 'data-edge-port'),
        from: readData(element, 'edgeFrom', 'data-edge-from'),
      };
      if (!moduleNames.has(info.moduleName) && !variableNames.has(info.port)) {
        // Static edges are never written; keep their profile for the local
        // foreign-network check. Hits only mirror moved edges.
        if (role === 'edge' && info.port !== '') {
          const parsed = parsePathData(readAttribute(element, 'd'));
          const profile = parsed ? profileOf(segmentsFromValues(parsed, parsed.values)) : null;
          if (profile) staticWires.push({ net: info.port, profile, box: netBounds(profile) });
        }
        continue;
      }
      const key = [info.moduleName, info.kind, info.index, info.port].join(SEP);
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = { key, net: info.port, edges: [], hits: [] };
        buckets.set(key, bucket);
      }
      const originalD = readAttribute(element, 'd');
      const entry = {
        element,
        originalD,
        parsed: parsePathData(originalD),
        mode: modeFor(info),
        originalVisibility: readAttribute(element, HIDDEN_ATTRIBUTE),
        originalIssue: readAttribute(element, ISSUE_ATTRIBUTE),
        pending: false,
      };
      if (role === 'edge') bucket.edges.push(entry);
      else bucket.hits.push(entry);
    }
  };
  indexPaths('.edge', 'edge');
  indexPaths('.edge-hit', 'hit');
  const edgeBuckets = Array.from(buckets.values());

  const arrows = [];
  for (const element of queryAll(svg, '.edge-arrow')) {
    const moduleName = readData(element, 'arrowModule', 'data-arrow-module');
    if (moduleName === '') continue;
    const originalD = readAttribute(element, 'd');
    const move = moduleNames.has(moduleName);
    arrows.push({
      element,
      originalD,
      parsed: move ? parsePathData(originalD) : null,
      key: [
        moduleName,
        readData(element, 'arrowKind', 'data-arrow-kind'),
        readData(element, 'arrowIndex', 'data-arrow-index'),
        readData(element, 'arrowPort', 'data-arrow-port'),
      ].join(SEP),
      originalVisibility: readAttribute(element, HIDDEN_ATTRIBUTE),
      originalIssue: readAttribute(element, ISSUE_ATTRIBUTE),
      pending: false,
    });
  }

  let active = false;

  function setPending(entry, pending) {
    if (entry.pending === pending) return;
    entry.pending = pending;
    if (pending) {
      writeAttribute(entry.element, HIDDEN_ATTRIBUTE, HIDDEN_VALUE);
      writeAttribute(entry.element, ISSUE_ATTRIBUTE, PENDING);
    } else {
      restoreAttribute(entry.element, HIDDEN_ATTRIBUTE, entry.originalVisibility);
      restoreAttribute(entry.element, ISSUE_ATTRIBUTE, entry.originalIssue);
    }
  }

  function restorePath(entry) {
    setPending(entry, false);
    if (entry.originalD !== null) writeAttribute(entry.element, 'd', entry.originalD);
  }

  function restoreAll() {
    for (const entry of selectedGroups) {
      if (entry.originalTransform === null) eraseAttribute(entry.element, 'transform');
      else writeAttribute(entry.element, 'transform', entry.originalTransform);
    }
    for (const bucket of edgeBuckets) {
      for (const entry of bucket.edges) restorePath(entry);
      for (const entry of bucket.hits) restorePath(entry);
    }
    for (const arrow of arrows) {
      setPending(arrow, false);
      if (arrow.parsed && arrow.originalD !== null) writeAttribute(arrow.element, 'd', arrow.originalD);
    }
  }

  function reset() {
    if (!active) return;
    restoreAll();
    active = false;
  }

  function conflictKeys(movedWires) {
    const pendingKeys = new Set();
    for (const wire of movedWires) {
      let hit = null;
      for (const other of staticWires) {
        if (other.net === wire.net || !nearBox(wire.box, other.box)) continue;
        hit = conflictOf(wire.profile, other.profile);
        if (hit) break;
      }
      if (!hit) {
        for (const other of movedWires) {
          if (other === wire || other.net === wire.net || !nearBox(wire.box, other.box)) continue;
          hit = conflictOf(wire.profile, other.profile);
          if (hit) break;
        }
      }
      if (hit) pendingKeys.add(wire.key);
    }
    return pendingKeys;
  }

  function applyMove(dx, dy) {
    const translation = transformValue(dx, dy);
    for (const entry of selectedGroups) {
      const composed = entry.originalTransform === null
        ? translation
        : translation + ' ' + entry.originalTransform;
      writeAttribute(entry.element, 'transform', composed);
    }

    const movedWires = [];
    for (const bucket of edgeBuckets) {
      const edgeDs = [];
      let wire = null;
      for (const entry of bucket.edges) {
        const values = entry.parsed && entry.mode
          ? translatedValues(entry.parsed, entry.mode, dx, dy)
          : null;
        const nextD = values ? pathDataFromValues(entry.parsed, values) : null;
        if (nextD !== null) writeAttribute(entry.element, 'd', nextD);
        edgeDs.push(nextD);
        if (!wire && values) {
          const profile = profileOf(segmentsFromValues(entry.parsed, values));
          if (profile) wire = { key: bucket.key, net: bucket.net, profile, box: netBounds(profile) };
        }
      }
      if (wire) movedWires.push(wire);
      for (let index = 0; index < bucket.hits.length; index += 1) {
        const hit = bucket.hits[index];
        // Each hit mirrors the path for the same connection index. A hit with
        // no drawable edge falls back to transforming its own original path.
        let nextD = edgeDs.length > 0 ? edgeDs[Math.min(index, edgeDs.length - 1)] : null;
        if (nextD === null && hit.parsed && hit.mode) {
          nextD = translatedPath(hit.parsed, hit.mode, dx, dy);
        }
        if (nextD !== null) writeAttribute(hit.element, 'd', nextD);
      }
    }

    // Only locally nearby foreign profiles are compared; a moved line that
    // shares, touches or crowds another variable's line must not be painted.
    const pendingKeys = conflictKeys(movedWires);
    for (const bucket of edgeBuckets) {
      const pending = pendingKeys.has(bucket.key);
      for (const entry of bucket.edges) setPending(entry, pending);
      for (const entry of bucket.hits) setPending(entry, pending);
    }
    for (const arrow of arrows) {
      if (arrow.parsed) {
        const nextD = translatedPath(arrow.parsed, ALL, dx, dy);
        if (nextD !== null) writeAttribute(arrow.element, 'd', nextD);
      }
      setPending(arrow, pendingKeys.has(arrow.key));
    }
    active = true;
  }

  function move(dx, dy) {
    const x = Number(dx);
    const y = Number(dy);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x === 0 && y === 0) {
      reset();
      return;
    }
    applyMove(x, y);
  }

  return { move, reset };
}
