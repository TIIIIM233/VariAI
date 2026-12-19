// flow-lens.mjs — 上下游依赖追踪、连线悬停提示、服务器错误映射与跨子图层级定位。
//
// 独立扩展层：不写业务、不发请求、不反向引用 app。业务通过注入的 api 进入：
// api = { svg, canvas, context, point, notify, act }；context() 只读，act('locate', item) 跨层定位。
// 纯图算法/DOM-free 函数具名导出，便于 node --test；createFlowLens 返回 { render, viewChanged, errors, toggle }。

import { getScope, visibleVariables, isSubgraph, formatShape } from './doc.mjs';
import { resolveErrorPath } from './paths.mjs';
import { soleSelection } from './selection.mjs';
import { bindingAt } from './subgraph.mjs';

const LENS_CLASSES = ['lens-up', 'lens-down', 'lens-dim', 'lens-focus', 'lens-error-source', 'lens-error-related'];
const TRACE_UP = 'upstream';
const TRACE_DOWN = 'downstream';

function samePath(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length
    && a.every((segment, i) => segment === b[i]);
}

/** Stable local identity of one variable<->module-port edge within the current scope. */
export function edgeKey(edge) {
  const e = edge || {};
  return JSON.stringify(['edge', e.module, e.kind, e.index, e.variable]);
}

/**
 * Normalise an edge descriptor from a plain dataset object. Accepts both the
 * visible edge data-edge-* fields and the arrow data-arrow-* fields. Returns
 * null when the dataset does not describe a complete module port edge.
 */
export function edgeFromDataset(ds) {
  const d = ds || {};
  const module = d.edgeModule !== undefined ? d.edgeModule : d.arrowModule;
  const kind = d.edgeKind !== undefined ? d.edgeKind : d.arrowKind;
  const rawIndex = d.edgeIndex !== undefined ? d.edgeIndex : d.arrowIndex;
  const variable = d.edgePort !== undefined ? d.edgePort : d.arrowPort;
  if (!module || !kind || !variable) return null;
  if (kind !== 'inputs' && kind !== 'outputs') return null;
  const index = Number(rawIndex);
  if (!Number.isInteger(index) || index < 0) return null;
  let fromVariable;
  if (d.edgeFrom !== undefined && d.edgeFrom !== null) {
    fromVariable = d.edgeFrom === 'variable';
  } else {
    // Arrows carry no from: an inputs-side wire runs variable -> module.
    fromVariable = kind === 'inputs';
  }
  return { module: String(module), kind, index, variable: String(variable), fromVariable };
}

/** Resolve an edge from an element; an arrow lacking its variable name falls back to the visible edge with the same module/kind/index. */
function edgeForElement(el, visibleEdges) {
  const direct = edgeFromDataset(el && el.dataset);
  if (direct) return direct;
  const ds = (el && el.dataset) || {};
  const module = ds.arrowModule;
  const kind = ds.arrowKind;
  const index = Number(ds.arrowIndex);
  if (!module || (kind !== 'inputs' && kind !== 'outputs') || !Number.isInteger(index) || index < 0) return null;
  const list = Array.isArray(visibleEdges) ? visibleEdges : [];
  return list.find((e) => e.module === String(module) && e.kind === kind && e.index === index) || null;
}

/**
 * Resolve where `name` is declared on the scope chain from `path`. Walks from
 * the leaf scope toward the root so a nearer private declaration shadows an
 * inherited/outer one. `inherited` is true when the declaration lives in an
 * ancestor scope (a subgraph boundary variable). Returns null when absent or
 * the path is invalid.
 */
export function findDeclaration(doc, path, name) {
  if (!doc || !doc.variables || !doc.modules || !name) return null;
  const p = Array.isArray(path) ? path : [];
  const chain = [{ scope: doc, scopePath: [] }];
  let scope = doc;
  for (let i = 0; i < p.length; i += 1) {
    const seg = p[i];
    const next = scope && scope.modules ? scope.modules[seg] : null;
    if (!next || typeof next !== 'object' || !next.variables || !next.modules) return null;
    scope = next;
    chain.push({ scope, scopePath: p.slice(0, i + 1) });
  }
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const vars = chain[i].scope.variables;
    if (vars && Object.prototype.hasOwnProperty.call(vars, name)) {
      const scopePath = chain[i].scopePath;
      return {
        scopePath: [...scopePath],
        body: vars[name],
        inherited: scopePath.length < p.length,
      };
    }
  }
  return null;
}

/** True when the subgraph scope at `chain` inherits `name` instead of declaring a shadow. */
function inheritedInside(doc, chain, name) {
  const decl = findDeclaration(doc, chain, name);
  return Boolean(decl && decl.inherited);
}

function pushMap(map, key, value) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(value);
}

/**
 * Build the current-scope data-flow adjacency from rendered edge descriptors.
 * writers: variable -> output edges (module writes the variable); readers:
 * variable -> input edges (module reads it). inputEdgesOf/outputEdgesOf index
 * the same edges by module. moduleKind marks subgraph boundary nodes.
 */
export function buildGraph(doc, path, rawEdges) {
  const p = Array.isArray(path) ? path : [];
  const list = Array.isArray(rawEdges) ? rawEdges : [];
  const edges = [];
  for (const item of list) {
    if (!item) continue;
    const norm = (item.module && (item.kind === 'inputs' || item.kind === 'outputs'))
      ? item
      : edgeFromDataset(item);
    if (norm) edges.push(norm);
  }
  const writers = new Map();
  const readers = new Map();
  const inputEdgesOf = new Map();
  const outputEdgesOf = new Map();
  for (const e of edges) {
    if (e.kind === 'outputs') {
      pushMap(writers, e.variable, e);
      pushMap(outputEdgesOf, e.module, e);
    } else {
      pushMap(readers, e.variable, e);
      pushMap(inputEdgesOf, e.module, e);
    }
  }
  const moduleKind = new Map();
  let scope = null;
  try { scope = getScope(doc, p); } catch { scope = null; }
  for (const e of edges) {
    if (moduleKind.has(e.module)) continue;
    let kind = 'unknown';
    const node = scope && scope.modules ? scope.modules[e.module] : null;
    if (node) kind = isSubgraph(node) ? 'subgraph' : 'module';
    moduleKind.set(e.module, kind);
  }
  return { ok: scope !== null, scope, path: p, edges, writers, readers, inputEdgesOf, outputEdgesOf, moduleKind };
}

function portText(module, kind, index) {
  return module + '.' + kind + '[' + index + ']';
}

// Cross from a parent scope into a subgraph instance through a boundary port.
function intoCross(direction, edge, path, variable) {
  const M = edge.module;
  const p = Array.isArray(path) ? path : [];
  const port = { module: M, kind: edge.kind, index: edge.index, variable };
  const target = { kind: 'subgraph', path: [...p], name: M };
  const chain = [...p, M];
  const id = 'into-' + direction + '-' + p.join('/') + '-' + M + '-' + edge.kind + '-' + edge.index;
  const label = direction === TRACE_UP
    ? '上游进入子图「' + M + '」查找内部来源：' + portText(M, 'outputs', edge.index) + ' → ' + variable
    : '下游进入子图「' + M + '」查找内部读者：' + variable + ' → ' + portText(M, 'inputs', edge.index);
  return { id, direction, rel: 'into', target, chain, port, label };
}

// Cross from inside a subgraph out to the outer scope that owns a boundary variable.
function outCross(direction, variable, path) {
  const p = Array.isArray(path) ? path : [];
  const subName = p[p.length - 1];
  const parentPath = p.slice(0, -1);
  const target = { kind: 'variable', path: parentPath, name: variable };
  const chain = [...p];
  const id = 'out-' + direction + '-' + p.join('/') + '-' + variable;
  const label = direction === TRACE_UP
    ? '变量 ' + variable + ' 是子图「' + subName + '」的输入端口，来源在外层作用域'
    : '变量 ' + variable + ' 是子图「' + subName + '」的输出端口，读者在外层作用域';
  return { id, direction, rel: 'out', target, chain, port: null, label };
}

const emptySets = () => ({ variables: [], modules: [], edges: [] });

function inactive(reason) {
  return { active: false, reason, focus: null, up: emptySets(), down: emptySets(), cross: [], cycle: false };
}

const EXT_VAR_PREFIX = 'ext:';

function internalVariableId(scopePath, name) {
  return JSON.stringify(['decl', ...scopePath, name]);
}

/**
 * Flatten the actual document of one bound instance into variable-level reachability.
 * Leaf modules keep the original all-inputs -> all-outputs semantics; nested plain
 * subgraphs are laid out with lexical resolution so ancestor declarations and the
 * nearest same-name shadow win over a boundary actual. External names have no local
 * declaration on the chain and are keyed by their actual parent variable name. Only
 * the current-scope instance's rendered boundary edges decide which external names
 * are input/output endpoints, so internal names can never leak into the parent sets.
 */
function buildThroughRelation(graph, name) {
  const scope = graph && graph.scope;
  const node = scope && scope.modules && typeof scope.modules === 'object' ? scope.modules[name] : null;
  if (!node || typeof node !== 'object' || !isSubgraph(node)) return null;
  const inputs = new Set((graph.inputEdgesOf.get(name) || []).map((edge) => edge.variable));
  const outputs = new Set((graph.outputEdgesOf.get(name) || []).map((edge) => edge.variable));
  const next = new Map();
  const prev = new Map();
  const addArc = (from, to) => {
    if (!next.has(from)) next.set(from, new Set());
    next.get(from).add(to);
    if (!prev.has(to)) prev.set(to, new Set());
    prev.get(to).add(from);
  };
  const visit = (scopeNode, scopePath, chain) => {
    if (!scopeNode || typeof scopeNode !== 'object' || !scopeNode.modules || typeof scopeNode.modules !== 'object') return;
    const own = scopeNode.variables && typeof scopeNode.variables === 'object' ? scopeNode.variables : {};
    const nextChain = chain.concat([{ path: scopePath, vars: own }]);
    const resolve = (variable) => {
      if (typeof variable !== 'string') return null;
      for (let i = nextChain.length - 1; i >= 0; i -= 1) {
        const entry = nextChain[i];
        if (Object.prototype.hasOwnProperty.call(entry.vars, variable)) {
          return internalVariableId(entry.path, variable);
        }
      }
      return EXT_VAR_PREFIX + variable;
    };
    for (const moduleName of Object.keys(scopeNode.modules)) {
      const child = scopeNode.modules[moduleName];
      if (!child || typeof child !== 'object') continue;
      if (isSubgraph(child)) {
        visit(child, [...scopePath, moduleName], nextChain);
        continue;
      }
      const leafInputs = Array.isArray(child.inputs) ? child.inputs : [];
      const leafOutputs = Array.isArray(child.outputs) ? child.outputs : [];
      const inIds = leafInputs.map(resolve).filter((id) => id !== null);
      const outIds = leafOutputs.map(resolve).filter((id) => id !== null);
      for (const from of inIds) {
        for (const to of outIds) addArc(from, to);
      }
    }
  };
  visit(node, [], []);
  return { inputs, outputs, next, prev };
}

/** Walk one flattened instance relation from a boundary actual; report reachable peers and any cycle. */
function reachThrough(relation, variable, direction) {
  const adj = direction === TRACE_UP ? relation.prev : relation.next;
  const endpoints = direction === TRACE_UP ? relation.inputs : relation.outputs;
  const peers = new Set();
  const visited = new Set();
  const active = new Set();
  let cycle = false;
  const walk = (id) => {
    if (active.has(id)) { cycle = true; return; }
    if (visited.has(id)) return;
    active.add(id);
    const targets = adj.get(id);
    if (targets) {
      for (const target of targets) {
        if (typeof target === 'string' && target.startsWith(EXT_VAR_PREFIX)) {
          const peer = target.slice(EXT_VAR_PREFIX.length);
          if (endpoints.has(peer)) peers.add(peer);
        }
        walk(target);
      }
    }
    active.delete(id);
    visited.add(id);
  };
  walk(EXT_VAR_PREFIX + variable);
  return { peers, cycle };
}

/**
 * Multi-hop dependency trace from one selected variable in the current scope.
 * Upstream follows a variable's writer module and its inputs; downstream follows
 * readers and their outputs. Cycles terminate via a DFS stack and set cycle=true.
 * Repeated input ports dedupe variables but keep every edge key. Subgraph boundary
 * nodes and inherited boundary variables produce cross-level locate targets; a
 * bound instance hit by bindingAt at this exact scope is followed through its real
 * internal document instead and produces no into cross.
 */
export function traceFlow(options) {
  const opts = options || {};
  const { doc, item, edges, enabled } = opts;
  const path = Array.isArray(opts.path) ? opts.path : [];
  const bindings = Array.isArray(opts.bindings) ? opts.bindings : [];
  if (enabled === false) return inactive('disabled');
  if (!item || item.kind !== 'variable' || !item.name || !Array.isArray(item.path)
    || !samePath(item.path, path)) {
    return inactive('selection');
  }
  const graph = buildGraph(doc, path, edges);
  if (!graph.ok) return inactive('scope');

  const V = item.name;
  const upVars = new Set(), upMods = new Set(), upEdges = new Set();
  const downVars = new Set(), downMods = new Set(), downEdges = new Set();
  const cross = [];
  let cycle = false;

  const upDone = new Set(), upStack = new Set();
  const downDone = new Set(), downStack = new Set();
  const bindingCache = new Map();
  const throughCache = new Map();

  function bindingFor(moduleName) {
    if (bindingCache.has(moduleName)) return bindingCache.get(moduleName);
    let found = null;
    try {
      if (bindings.length > 0) found = bindingAt(bindings, path, moduleName);
    } catch { found = null; }
    bindingCache.set(moduleName, found || null);
    return found || null;
  }

  function throughFor(moduleName) {
    if (throughCache.has(moduleName)) return throughCache.get(moduleName);
    let relation = null;
    try { relation = buildThroughRelation(graph, moduleName); } catch { relation = null; }
    throughCache.set(moduleName, relation);
    return relation;
  }

  function walkUp(v) {
    if (upStack.has(v)) { cycle = true; return; }
    if (upDone.has(v)) return;
    upStack.add(v);
    const ws = graph.writers.get(v) || [];
    if (ws.length === 0 && path.length > 0) {
      const decl = findDeclaration(doc, path, v);
      if (decl && decl.inherited) cross.push(outCross(TRACE_UP, v, path));
    }
    for (const w of ws) {
      upEdges.add(edgeKey(w));
      const M = w.module;
      upMods.add(M);
      if (graph.moduleKind.get(M) === 'subgraph') {
        if (bindingFor(M)) {
          const relation = throughFor(M);
          if (relation) {
            const reached = reachThrough(relation, v, TRACE_UP);
            if (reached.cycle) cycle = true;
            for (const peer of reached.peers) {
              for (const ie of graph.inputEdgesOf.get(M) || []) {
                if (ie.variable === peer) upEdges.add(edgeKey(ie));
              }
              upVars.add(peer);
              walkUp(peer);
            }
            continue;
          }
        }
        if (inheritedInside(doc, [...path, M], v)) cross.push(intoCross(TRACE_UP, w, path, v));
        continue;
      }
      const ins = graph.inputEdgesOf.get(M) || [];
      for (const ie of ins) {
        upEdges.add(edgeKey(ie));
        upVars.add(ie.variable);
        walkUp(ie.variable);
      }
    }
    upStack.delete(v);
    upDone.add(v);
  }

  function walkDown(v) {
    if (downStack.has(v)) { cycle = true; return; }
    if (downDone.has(v)) return;
    downStack.add(v);
    const rs = graph.readers.get(v) || [];
    if (rs.length === 0 && path.length > 0) {
      const decl = findDeclaration(doc, path, v);
      if (decl && decl.inherited) cross.push(outCross(TRACE_DOWN, v, path));
    }
    for (const r of rs) {
      downEdges.add(edgeKey(r));
      const M = r.module;
      downMods.add(M);
      if (graph.moduleKind.get(M) === 'subgraph') {
        if (bindingFor(M)) {
          const relation = throughFor(M);
          if (relation) {
            const reached = reachThrough(relation, v, TRACE_DOWN);
            if (reached.cycle) cycle = true;
            for (const peer of reached.peers) {
              for (const oe of graph.outputEdgesOf.get(M) || []) {
                if (oe.variable === peer) downEdges.add(edgeKey(oe));
              }
              downVars.add(peer);
              walkDown(peer);
            }
            continue;
          }
        }
        if (inheritedInside(doc, [...path, M], v)) cross.push(intoCross(TRACE_DOWN, r, path, v));
        continue;
      }
      const outs = graph.outputEdgesOf.get(M) || [];
      for (const oe of outs) {
        downEdges.add(edgeKey(oe));
        downVars.add(oe.variable);
        walkDown(oe.variable);
      }
    }
    downStack.delete(v);
    downDone.add(v);
  }

  walkUp(V);
  walkDown(V);

  const sortSet = (s) => [...s].sort();
  return {
    active: true,
    focus: { kind: 'variable', path: [...path], name: V },
    up: { variables: sortSet(upVars), modules: sortSet(upMods), edges: sortSet(upEdges) },
    down: { variables: sortSet(downVars), modules: sortSet(downMods), edges: sortSet(downEdges) },
    cross: cross.sort((a, b) => a.id.localeCompare(b.id)),
    cycle,
  };
}

/** Hover tooltip model for one edge: name, dtype, shape, source and destination with port indices. */
export function describeEdge(options) {
  const opts = options || {};
  const edge = opts.edge && opts.edge.module ? opts.edge : edgeFromDataset(opts.edge);
  if (!edge) return null;
  const p = Array.isArray(opts.path) ? opts.path : [];
  const graph = buildGraph(opts.doc, p, opts.edges);
  const V = edge.variable;
  let body = null;
  try {
    const vis = visibleVariables(opts.doc, p);
    body = vis[V] || null;
  } catch { body = null; }
  const dtype = body && body.dtype ? String(body.dtype) : '';
  const serverShape = opts.shapes && Array.isArray(opts.shapes[V]) ? opts.shapes[V] : null;
  const bodyShape = body && Array.isArray(body.shape) ? body.shape : null;
  const shapeArr = serverShape || bodyShape;
  const shape = shapeArr && shapeArr.length ? formatShape(shapeArr) : '?';

  const M = edge.module;
  const mk = graph.moduleKind.get(M) || 'unknown';
  const boundary = mk === 'subgraph';
  const port = portText(M, edge.kind, edge.index);
  let sourceText = '';
  let destinationText = '';
  let sourcePort = null;
  let destPort = null;
  let cross = null;

  if (edge.kind === 'outputs') {
    sourcePort = { module: M, kind: 'outputs', index: edge.index, variable: V };
    sourceText = boundary ? port + '（子图边界端口，内部来源在子图内）' : port;
    if (boundary && inheritedInside(opts.doc, [...p, M], V)) cross = intoCross(TRACE_UP, edge, p, V);
    const rs = graph.readers.get(V) || [];
    destinationText = rs.length
      ? V + ' → ' + rs.map((r) => portText(r.module, 'inputs', r.index)).join('，')
      : V;
    if (rs[0]) destPort = { module: rs[0].module, kind: 'inputs', index: rs[0].index, variable: V };
  } else {
    destPort = { module: M, kind: 'inputs', index: edge.index, variable: V };
    destinationText = boundary ? port + '（子图边界端口，内部读者在子图内）' : port;
    if (boundary && inheritedInside(opts.doc, [...p, M], V)) cross = intoCross(TRACE_DOWN, edge, p, V);
    const ws = graph.writers.get(V) || [];
    sourceText = ws.length
      ? ws.map((w) => portText(w.module, 'outputs', w.index)).join('，') + ' → ' + V
      : V + '（变量）';
    if (ws[0]) sourcePort = { module: ws[0].module, kind: 'outputs', index: ws[0].index, variable: V };
  }

  return { variable: V, dtype, shape, sourceText, destinationText, sourcePort, destPort, cross, boundary, moduleKind: mk };
}

/** Parse renderErrors issues into located targets via the shared paths.mjs resolver. */
export function parseIssues(issues) {
  const list = Array.isArray(issues) ? issues : [];
  return list.map((it) => {
    const path = it && typeof it.path === 'string' ? it.path : '';
    const message = it && typeof it.message === 'string' ? it.message : '';
    let target = null;
    try { target = resolveErrorPath(path); } catch { target = null; }
    return { path, message, target };
  });
}

/**
 * Map server issues onto the current scope. Current-scope variable/module errors
 * become source + related-chain sets; errors inside other scopes (subgraphs) are
 * returned as cross-level locate targets. Empty issues clear every highlight.
 */
export function mapErrors(options) {
  const opts = options || {};
  const p = Array.isArray(opts.path) ? opts.path : [];
  const rawIssues = Array.isArray(opts.issues) ? opts.issues : [];
  const cleared = rawIssues.length === 0;
  const parsed = parseIssues(rawIssues);
  const graph = buildGraph(opts.doc, p, opts.edges);

  const srcVars = new Set(), srcMods = new Set();
  const relVars = new Set(), relMods = new Set(), relEdges = new Set();
  const cross = [];

  for (const iss of parsed) {
    const t = iss.target;
    if (!t) continue;
    if (!samePath(t.scope, p)) {
      cross.push({
        scope: [...t.scope], kind: t.kind, name: t.name, rawPath: iss.path, message: iss.message,
        target: { kind: t.kind, path: [...t.scope], name: t.name },
      });
      continue;
    }
    if (t.kind === 'variable') {
      srcVars.add(t.name);
      const tr = traceFlow({ doc: opts.doc, path: p, item: { kind: 'variable', path: [...p], name: t.name }, edges: opts.edges, enabled: true, bindings: opts.bindings });
      if (tr.active) {
        tr.up.variables.forEach((x) => relVars.add(x));
        tr.down.variables.forEach((x) => relVars.add(x));
        tr.up.modules.forEach((x) => relMods.add(x));
        tr.down.modules.forEach((x) => relMods.add(x));
        tr.up.edges.forEach((x) => relEdges.add(x));
        tr.down.edges.forEach((x) => relEdges.add(x));
      }
    } else if (t.kind === 'module') {
      srcMods.add(t.name);
      for (const e of graph.edges.filter((x) => x.module === t.name)) {
        relEdges.add(edgeKey(e));
        relVars.add(e.variable);
      }
      relMods.add(t.name);
    }
  }

  const sortSet = (s) => [...s].sort();
  return {
    cleared,
    sources: { variables: sortSet(srcVars), modules: sortSet(srcMods) },
    related: { variables: sortSet(relVars), modules: sortSet(relMods), edges: sortSet(relEdges) },
    cross: cross.sort((a, b) => a.rawPath.localeCompare(b.rawPath)),
    parsed,
  };
}

// ---- browser factory -------------------------------------------------------

export function createFlowLens(api) {
  const deps = api || {};
  let enabled = true;
  let issues = [];
  let tooltipEl = null;
  let crossBarEl = null;
  let listenersAttached = false;

  function safeContext() {
    try { return (typeof deps.context === 'function' && deps.context()) || {}; } catch { return {}; }
  }

  function canvasArea() {
    try {
      if (typeof document !== 'undefined' && document && typeof document.getElementById === 'function') {
        const area = document.getElementById('canvas-area');
        if (area) return area;
      }
    } catch { /* fall through to canvas parent */ }
    return deps.canvas && deps.canvas.parentElement ? deps.canvas.parentElement : null;
  }

  function syncButton() {
    try {
      if (typeof document === 'undefined' || !document || typeof document.getElementById !== 'function') return;
      const btn = document.getElementById('trace-toggle');
      if (btn) btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    } catch { /* button may be created later by the menu group */ }
  }

  function stopBubble(el) {
    if (!el) return;
    el.addEventListener('pointerdown', (ev) => ev.stopPropagation());
    el.addEventListener('click', (ev) => ev.stopPropagation());
  }

  function clearLensClasses(svg) {
    if (!svg || typeof svg.querySelectorAll !== 'function') return;
    const found = svg.querySelectorAll('.' + LENS_CLASSES.join(',.'));
    found.forEach((el) => { if (el.classList) el.classList.remove(...LENS_CLASSES); });
  }

  function isProtectedEdge(el) {
    return el && el.classList && (el.classList.contains('is-selected') || el.classList.contains('selected'));
  }

  function collectEdges(svg) {
    const out = [];
    if (!svg || typeof svg.querySelectorAll !== 'function') return out;
    svg.querySelectorAll('path.edge[data-edge-module]').forEach((el) => {
      const e = edgeFromDataset(el.dataset);
      if (e) out.push(e);
    });
    return out;
  }

  function applyTrace(svg, trace) {
    const upE = new Set(trace.up.edges), downE = new Set(trace.down.edges);
    const upV = new Set(trace.up.variables), downV = new Set(trace.down.variables);
    const upM = new Set(trace.up.modules), downM = new Set(trace.down.modules);
    const focus = trace.focus ? trace.focus.name : null;

    const visibleEdges = collectEdges(svg);
    const selectedKeys = new Set();
    svg.querySelectorAll('path.edge.is-selected, path.edge.selected').forEach((el) => {
      const e = edgeFromDataset(el.dataset);
      if (e) selectedKeys.add(edgeKey(e));
    });

    svg.querySelectorAll('path.edge[data-edge-module], path.edge-arrow[data-arrow-module]').forEach((el) => {
      if (isProtectedEdge(el)) return;
      const e = edgeForElement(el, visibleEdges);
      if (!e) return;
      const k = edgeKey(e);
      if (selectedKeys.has(k)) return;
      if (upE.has(k)) el.classList.add('lens-up');
      else if (downE.has(k)) el.classList.add('lens-down');
      else el.classList.add('lens-dim');
    });

    svg.querySelectorAll('g.variable[data-name]').forEach((el) => {
      const name = el.dataset.name;
      if (name === focus || el.classList.contains('selected')) return;
      if (upV.has(name)) el.classList.add('lens-up');
      else if (downV.has(name)) el.classList.add('lens-down');
      else el.classList.add('lens-dim');
    });

    svg.querySelectorAll('g.node[data-name]').forEach((el) => {
      const name = el.dataset.name;
      if (el.classList.contains('selected')) return;
      if (upM.has(name)) el.classList.add('lens-up');
      else if (downM.has(name)) el.classList.add('lens-down');
      else el.classList.add('lens-dim');
    });
  }

  function applyErrors(svg, em) {
    if (!em || em.cleared) return;
    const srcV = new Set(em.sources.variables), srcM = new Set(em.sources.modules);
    const relV = new Set(em.related.variables), relM = new Set(em.related.modules), relE = new Set(em.related.edges);

    svg.querySelectorAll('g.variable[data-name]').forEach((el) => {
      const name = el.dataset.name;
      if (srcV.has(name)) { el.classList.remove('lens-dim'); el.classList.add('lens-error-source'); }
      else if (relV.has(name)) { el.classList.remove('lens-dim'); el.classList.add('lens-error-related'); }
    });
    svg.querySelectorAll('g.node[data-name]').forEach((el) => {
      const name = el.dataset.name;
      if (srcM.has(name)) { el.classList.remove('lens-dim'); el.classList.add('lens-error-source'); }
      else if (relM.has(name)) { el.classList.remove('lens-dim'); el.classList.add('lens-error-related'); }
    });
    const visibleEdges = collectEdges(svg);
    svg.querySelectorAll('path.edge[data-edge-module], path.edge-arrow[data-arrow-module]').forEach((el) => {
      // Error-related edges are resolved through the same visible edge fallback as trace marks.
      const e = edgeForElement(el, visibleEdges);
      if (e && relE.has(edgeKey(e))) {
        el.classList.remove('lens-dim');
        el.classList.add('lens-error-related');
      }
    });
  }

  function updateCrossBar(cross) {
    const area = canvasArea();
    if (!area || typeof document === 'undefined') return;
    const list = Array.isArray(cross) ? cross : [];
    if (list.length === 0) {
      if (crossBarEl) { crossBarEl.hidden = true; crossBarEl.replaceChildren(); }
      return;
    }
    if (!crossBarEl) {
      crossBarEl = document.createElement('div');
      crossBarEl.className = 'lens-cross-bar';
      crossBarEl.setAttribute('role', 'group');
      crossBarEl.setAttribute('aria-label', '跨层追踪');
      area.appendChild(crossBarEl);
      stopBubble(crossBarEl);
    }
    crossBarEl.replaceChildren();
    list.slice(0, 4).forEach((c) => {
      const item = document.createElement('div');
      item.className = 'lens-cross-item';
      const text = document.createElement('span');
      text.className = 'lens-cross-text';
      text.textContent = c.label;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'lens-cross-btn';
      btn.textContent = c.rel === 'into' ? '进入' : '定位外层';
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const target = c.rel === 'into' && c.port
          ? { kind: 'variable', path: [...c.chain], name: c.port.variable }
          : c.target;
        try { if (typeof deps.act === 'function') deps.act('locate', target); } catch { /* integration handles locate */ }
      });
      item.append(text, btn);
      crossBarEl.appendChild(item);
    });
    crossBarEl.hidden = false;
  }

  function ensureTooltip() {
    const area = canvasArea();
    if (!area || typeof document === 'undefined') return null;
    if (!tooltipEl) {
      tooltipEl = document.createElement('div');
      tooltipEl.className = 'lens-tooltip';
      tooltipEl.setAttribute('role', 'tooltip');
      tooltipEl.hidden = true;
      area.appendChild(tooltipEl);
    }
    return tooltipEl;
  }

  function hideTooltip() {
    if (tooltipEl) { tooltipEl.hidden = true; tooltipEl.replaceChildren(); }
  }

  function tipRow(label, value, title) {
    const row = document.createElement('div');
    row.className = title ? 'lens-tip-title' : 'lens-tip-row';
    if (title) {
      row.textContent = value;
      return row;
    }
    const lab = document.createElement('span');
    lab.className = 'lens-tip-label';
    lab.textContent = label;
    const val = document.createElement('span');
    val.className = 'lens-tip-value';
    val.textContent = value;
    row.append(lab, val);
    return row;
  }

  function showTooltip(model, clientX, clientY) {
    const tip = ensureTooltip();
    const area = canvasArea();
    if (!tip || !area || !model) return;
    tip.replaceChildren();
    tip.appendChild(tipRow(null, model.variable + (model.dtype ? ' · ' + model.dtype : ''), true));
    tip.appendChild(tipRow('形状', model.shape));
    tip.appendChild(tipRow('来源', model.sourceText));
    tip.appendChild(tipRow('去向', model.destinationText));
    tip.hidden = false;
    const rect = area.getBoundingClientRect();
    let left = clientX - rect.left + 14;
    let top = clientY - rect.top + 14;
    tip.style.left = left + 'px';
    tip.style.top = top + 'px';
    const tw = tip.offsetWidth || 200;
    const th = tip.offsetHeight || 120;
    if (left + tw > rect.width - 8) left = clientX - rect.left - tw - 14;
    if (top + th > rect.height - 8) top = clientY - rect.top - th - 14;
    left = Math.max(8, left);
    top = Math.max(8, top);
    tip.style.left = left + 'px';
    tip.style.top = top + 'px';
  }

  function onOver(event) {
    const svg = deps.svg;
    const target = event.target;
    if (!svg || !target || typeof target.closest !== 'function') return;
    const el = target.closest('.edge-hit, path.edge, path.edge-arrow');
    if (!el || !svg.contains(el)) return;
    const ctx = safeContext();
    if (ctx.blocked) { hideTooltip(); return; }
    if (ctx.selectedEdge) { hideTooltip(); return; }
    const visibleEdges = collectEdges(svg);
    const edge = edgeForElement(el, visibleEdges);
    if (!edge) { hideTooltip(); return; }
    const model = describeEdge({
      edge, doc: ctx.doc, path: Array.isArray(ctx.path) ? ctx.path : [],
      edges: visibleEdges, shapes: ctx.shapes,
    });
    if (!model) { hideTooltip(); return; }
    showTooltip(model, event.clientX, event.clientY);
  }

  function onOut() { hideTooltip(); }

  function attach(svg) {
    if (!svg || listenersAttached) return;
    listenersAttached = true;
    try {
      svg.addEventListener('pointerover', onOver);
      svg.addEventListener('pointerout', onOut);
      svg.addEventListener('pointerdown', hideTooltip);
    } catch { /* non-DOM svg in tests */ }
  }

  function render() {
    syncButton();
    const ctx = safeContext();
    const svg = deps.svg;
    if (!svg || typeof svg.querySelectorAll !== 'function') { hideTooltip(); return; }
    attach(svg);
    const doc = ctx.doc;
    const path = Array.isArray(ctx.path) ? ctx.path : [];
    clearLensClasses(svg);
    hideTooltip();
    const edges = collectEdges(svg);
    const bindings = Array.isArray(ctx.bindings) ? ctx.bindings : [];
    const errorModel = mapErrors({ doc, path, issues, edges, bindings });
    let trace = { active: false, cross: [], up: emptySets(), down: emptySets(), focus: null };
    if (enabled) {
      const sel = soleSelection(Array.isArray(ctx.selection) ? ctx.selection : [], 'variable');
      if (doc && sel && samePath(sel.path, path)) {
        trace = traceFlow({ doc, path, item: sel, edges, enabled: true, bindings });
      }
    }
    if (trace.active) applyTrace(svg, trace);
    applyErrors(svg, errorModel);
    updateCrossBar(enabled && trace.active ? trace.cross : []);
  }

  function viewChanged() { hideTooltip(); }

  function errors(list) {
    issues = Array.isArray(list) ? list : [];
    render();
  }

  function toggle() {
    enabled = !enabled;
    syncButton();
    render();
    return enabled;
  }

  return { render, viewChanged, errors, toggle };
}
