/**
 * Pure geometry and routing for the VariAI editor graph.
 *
 * `planEdgeRoutes(layout, nodes, textBoxes)` turns a laid-out scope into SVG
 * path segments. Every edge keeps a horizontal 24px lead at both ends: at the
 * module port and at the variable chip edge facing it. Local links are one
 * straight horizontal line or one gentle S curve (horizontal tangents, x
 * monotonic); blocked or multi-column links first try bounded channel routes
 * over free vertical bands and the top/bottom bus, then a local grid search
 * over inflated obstacles. Clean zero-clash routes skip the grid; every grid
 * candidate still keeps its horizontal port lead. `portY` is the one
 * source of truth for port geometry. `arrowForRoute` derives the open chevron
 * drawn 4px outside an input port, on its horizontal lead. Subgraph edges bind
 * to the read-only boundary ports that `layoutScope` derives on the layout
 * entry; ordered declarations (duplicates included) expand to one route per
 * real port slot and every route shares one `obstacles` reference. Nothing
 * here touches the DOM, so `node --test` can check it.
 */

export const PORT_RADIUS = 5;
export const PORT_ADD_RADIUS = 7;
// The arrow end of every input edge keeps a full 24px horizontal lead. The
// variable end (no arrow) and a module's output end only need a natural
// horizontal tangent, so they use short leads that leave the S arc room to
// breathe instead of collapsing it into a stiff little step.
export const PORT_APPROACH = 24;
export const VARIABLE_LEAD = 8;
export const MODULE_OUTPUT_LEAD = 10;
export const MIN_CURVE_SPAN = 12;
export const ARROW_GAP = 4;
export const ARROW_SPAN = 6;
export const ARROW_HALF = 3.4;

const ROUTE_MARGIN = 2;
const ROUTE_STEP = 1.5;
const ROUTE_CORNER = 10;
const CHANNEL_MARGIN = 3;
const BUS_CLEARANCE = 14;
const BAND_EDGE_INSET = 0.5;
// A channel is moved far enough from an anchor that the rounded corner still
// leaves the full PORT_APPROACH lead intact.
const LEAD = PORT_APPROACH + ROUTE_CORNER;
const CURVE_SCAN_LIMIT = 900;
const GRID_CLEARANCE = 3;
const GRID_PORT_PAD = 0;
const GRID_CORNER = 2;
const GRID_MAX_CELLS = 30000;
const GRID_BEND_COST = 24;
const CLASH_STEP = 4;
const CLASH_OVERLAP = 2.2;
const CLASH_CROSS = 110;
const PORT_INSET = 16;
// A clash-free detour may cost at most twice the score of a clean local
// straight/S route; beyond that budget a short local crossing beats looping
// around the graph. Long collinear runs beyond the natural shared endpoint
// lead are never introduced by this guard.
const DETOUR_BUDGET = 2;
const PARALLEL_TOLERANCE = 0.75;
const PARALLEL_RUN_LIMIT = 8;
// An edge whose chosen bus/loop is longer than this multiple (plus the same
// 45px pad the QA uses for its long-route metric) of its own endpoint distance
// is treated as an extreme graph-wide detour. Only those bad edges spend one
// bounded local grid rescue; ordinary routes never enter this path.
const EXTREME_DETOUR_RATIO = 1.8;
const EXTREME_DETOUR_PAD = 45;
// Shortest final arrow lead that still keeps tip (9px) and wings (15px) on
// the horizontal segment; 16-18px yields the 2px corner allowance in tight gaps.
const COMPACT_PORT_APPROACH = 17;

// --- port geometry --------------------------------------------------------

/** Center of the variable chip: used for wire drags and framing, not routing. */
export function variableCenter(variable) {
  return { x: variable.x + variable.w / 2, y: variable.y + variable.h / 2 };
}

/** Vertical center of port `index` out of `total` on a module edge. */
export function portY(box, index, total) {
  if (total <= 1) {
    return box.y + box.h / 2;
  }
  const span = Math.max(0, box.h - 2 * PORT_INSET);
  return box.y + PORT_INSET + (span * index) / (total - 1);
}

/**
 * The "+" hotspot: centred on an empty side, and just below the box when
 * ports already exist so it never covers a real port's hit area.
 */
export function appendY(box, portCount) {
  if (portCount === 0) {
    return box.y + box.h / 2;
  }
  return box.y + box.h + 10;
}

/**
 * Ordered port tables for every drawn module: `[name, inputs, outputs]`.
 * Order and duplicates are kept on purpose: the DOM renders one circle per
 * entry, and two inputs may read the same variable.
 */
export function orderedPorts(layout, nodes) {
  return layout.modules.map((module) => [
    module.name,
    [...declaredPorts(module, nodes, "inputs")],
    [...declaredPorts(module, nodes, "outputs")],
  ]);
}

/** Declared ports for one layout entry: derived for subgraphs, node ports for leaves. */
function declaredPorts(module, nodes, side) {
  if (module.kind === "subgraph") {
    const ports = side === "inputs" ? module.inputs : module.outputs;
    return Array.isArray(ports) ? ports : [];
  }
  const node = nodes[module.name];
  return node && Array.isArray(node[side]) ? node[side] : [];
}

/**
 * Open chevron for an input edge, or null for an output edge.
 *
 * The arrow sits on the final horizontal lead: its tip is 9px before the port
 * center (4px outside the 5px port circle), its wings span back to 15px and
 * half-way open by 3.4px. The route itself is never modified, so endpoints and
 * port hit tests do not move.
 */
export function arrowForRoute(route) {
  if (!route || route.fromVariable !== true || !route.port) {
    return null;
  }
  const tangent = finalTangent(route.segments);
  const normal = { x: -tangent.y, y: tangent.x };
  const port = route.port;
  const tip = {
    x: port.x - tangent.x * (PORT_RADIUS + ARROW_GAP),
    y: port.y - tangent.y * (PORT_RADIUS + ARROW_GAP),
  };
  const wing = {
    x: port.x - tangent.x * (PORT_RADIUS + ARROW_GAP + ARROW_SPAN),
    y: port.y - tangent.y * (PORT_RADIUS + ARROW_GAP + ARROW_SPAN),
  };
  const left = { x: wing.x + normal.x * ARROW_HALF, y: wing.y + normal.y * ARROW_HALF };
  const right = { x: wing.x - normal.x * ARROW_HALF, y: wing.y - normal.y * ARROW_HALF };
  return { tip, points: [left, tip, right] };
}

/** Unit tangent at the end of a route; degenerate tails fall back to earlier segments. */
function finalTangent(segments) {
  if (Array.isArray(segments)) {
    for (let index = segments.length - 1; index >= 0; index -= 1) {
      const segment = segments[index];
      if (!segment) {
        continue;
      }
      const from = segment.type === "cubic" ? segment.p2 : segment.p0;
      const to = segment.type === "cubic" ? segment.p3 : segment.p1;
      if (!from || !to) {
        continue;
      }
      const dx = to.x - from.x;
      const dy = to.y - from.y;
      const length = Math.hypot(dx, dy);
      if (length > 1e-9) {
        return { x: dx / length, y: dy / length };
      }
    }
  }
  return { x: 1, y: 0 };
}

/** Cache key for the drawn graph: everything that changes geometry or text, never selection. */
export function graphSignature({ path, layout, shapes, pinned, ports }) {
  if (!layout) {
    return "none";
  }
  return JSON.stringify([path, layout.modules, layout.variables, layout.edges, shapes, pinned, ports]);
}

// --- planning -------------------------------------------------------------

/**
 * Enumerate one routing spec per declared, wired port occurrence of one scope.
 * Order, duplicate declarations and the unmatched-edge fallback are part of
 * the exact planner's contract, so quick previews and the worker share them.
 * Each spec carries the real module/variable layout entries and port point.
 */
function edgeSpecs(layout, nodes) {
  const modules = new Map(layout.modules.map((module) => [module.name, module]));
  const variables = new Map(layout.variables.map((variable) => [variable.name, variable]));
  const inputTotals = new Map();
  const outputTotals = new Map();
  const wiredInputs = new Map();
  const wiredOutputs = new Map();
  const wire = (table, moduleName, portName, variableName) => {
    if (!table.has(moduleName)) {
      table.set(moduleName, new Map());
    }
    if (!table.get(moduleName).has(portName)) {
      table.get(moduleName).set(portName, variableName);
    }
  };
  for (const edge of layout.edges) {
    if (edge.from.kind === "variable" && edge.to.kind === "module") {
      inputTotals.set(edge.to.name, (inputTotals.get(edge.to.name) ?? 0) + 1);
      if (modules.has(edge.to.name) && variables.has(edge.from.name)) {
        wire(wiredInputs, edge.to.name, edge.to.port, edge.from.name);
      }
    }
    if (edge.from.kind === "module" && edge.to.kind === "variable") {
      outputTotals.set(edge.from.name, (outputTotals.get(edge.from.name) ?? 0) + 1);
      if (modules.has(edge.from.name) && variables.has(edge.to.name)) {
        wire(wiredOutputs, edge.from.name, edge.from.port, edge.to.name);
      }
    }
  }

  const devices = new Map(layout.modules.map((module) => [module.name, {
    inputs: declaredPorts(module, nodes, "inputs"),
    outputs: declaredPorts(module, nodes, "outputs"),
  }]));
  const outputSeen = new Map();
  const specs = [];
  const emitInput = (module, declared, index, variableName) => {
    const variable = variables.get(variableName);
    if (!variable) {
      return;
    }
    const total = Math.max(declared.length, inputTotals.get(module.name) ?? 0);
    specs.push({
      fromVariable: true,
      variable,
      module,
      side: "inputs",
      index,
      total,
      port: { x: module.x, y: portY(module, index, total) },
    });
  };
  const emitOutput = (module, declared, index, variableName) => {
    const variable = variables.get(variableName);
    if (!variable) {
      return;
    }
    const total = Math.max(declared.length, outputTotals.get(module.name) ?? 0);
    specs.push({
      fromVariable: false,
      variable,
      module,
      side: "outputs",
      index,
      total,
      port: { x: module.x + module.w, y: portY(module, index, total) },
    });
  };

  // Walk each module's ordered declaration once: every occurrence of x in
  // x*x (or x,b,x) becomes its own route at that occurrence's port index.
  // layout.edges stays logically deduplicated, and walking declarations (not
  // the edge list) means already-expanded edge lists are not expanded twice.
  for (const module of layout.modules) {
    const declared = devices.get(module.name);
    const inputs = wiredInputs.get(module.name);
    if (inputs) {
      declared.inputs.forEach((name, index) => {
        if (inputs.has(name)) {
          emitInput(module, declared.inputs, index, inputs.get(name));
        }
      });
    }
    const outputs = wiredOutputs.get(module.name);
    if (outputs) {
      declared.outputs.forEach((name, index) => {
        if (outputs.has(name)) {
          emitOutput(module, declared.outputs, index, outputs.get(name));
        }
      });
    }
  }

  // Preserve the old fallback for malformed/manual layouts whose edges do not
  // name a declared port: one route per unmatched edge using the next free
  // index. Normal layouts never reach this loop.
  const inputSeen = new Map();
  for (const edge of layout.edges) {
    if (edge.from.kind === "variable" && edge.to.kind === "module") {
      const variable = variables.get(edge.from.name);
      const module = modules.get(edge.to.name);
      if (!variable || !module) {
        continue;
      }
      const declared = devices.get(module.name).inputs;
      if (declared.includes(edge.to.port)) {
        continue;
      }
      emitInput(module, declared, takePort(inputSeen, module.name), edge.from.name);
    } else if (edge.from.kind === "module" && edge.to.kind === "variable") {
      const module = modules.get(edge.from.name);
      const variable = variables.get(edge.to.name);
      if (!module || !variable) {
        continue;
      }
      const declared = devices.get(module.name).outputs;
      if (declared.includes(edge.from.port)) {
        continue;
      }
      emitOutput(module, declared, takePort(outputSeen, module.name), edge.to.name);
    }
  }
  return specs;
}

/**
 * Second-pass lane separation for long collinear bus runs. Mutates
 * route.segments in place at the end of exact routing; preserves route
 * count/order/endpoints and the 8/10/24 port leads. Short shared-endpoint
 * leads are exempt; a conflicting straight run is nudged to a nearby free
 * independent lane (+/-6,12,18) with a short staircase. Lane choice minimizes
 * added crossings as well as overlap. No imports; module-scope helpers only.
 */
function separateRouteLanes(routes, obstacles) {
  if (!Array.isArray(routes) || routes.length < 2 || !obstacles) return;

  const TRACK_TOL = 0.75;
  const SEVERE_LEN = 26;
  const INSET = 8;
  const MIN_MIDDLE = 12;
  const MAX_ADDED = 42;
  const LEAD_RADIUS = 2;
  const LANES = [6, -6, 12, -12, 18, -18, 3, -3];
  // Bounded work for very large graphs. These cap iterations/candidate tries;
  // they are NOT an edge-count skip: the pass stays active on every graph.
  const MAX_RECORDS = 32;
  const MAX_MOVES = 32;
  const MAX_TRIES = 80;

  const leadStart = (route) => (route.fromVariable ? VARIABLE_LEAD : MODULE_OUTPUT_LEAD);
  const leadEnd = (route) => (route.fromVariable ? PORT_APPROACH : VARIABLE_LEAD);

  function blockersFor(route) {
    const ownMod = route.module && route.module.name;
    const ownVar = route.variable && route.variable.name;
    const ownSide = route.side;
    const ownIndex = route.index;
    return {
      texts: obstacles.texts || [],
      modules: (obstacles.modules || []).filter((m) => m && m.name !== ownMod),
      variables: (obstacles.variables || []).filter((c) => c && c.name !== ownVar),
      ports: (obstacles.ports || []).filter((c) =>
        c && !(c.module === ownMod && c.kind === ownSide && c.index === ownIndex && !c.append)),
    };
  }

  function runsOfSegments(segs) {
    const out = [];
    if (!segs) return out;
    for (let idx = 0; idx < segs.length; idx += 1) {
      const s = segs[idx];
      if (!s || s.type !== "line" || !s.p0 || !s.p1) continue;
      const h = Math.abs(s.p0.y - s.p1.y) < 1e-6;
      const v = Math.abs(s.p0.x - s.p1.x) < 1e-6;
      if (!h && !v) continue;
      const axis = h ? "h" : "v";
      const fixed = h ? s.p0.y : s.p0.x;
      const lo = h ? Math.min(s.p0.x, s.p1.x) : Math.min(s.p0.y, s.p1.y);
      const hi = h ? Math.max(s.p0.x, s.p1.x) : Math.max(s.p0.y, s.p1.y);
      if (hi - lo > 1e-6) out.push({ axis, fixed, lo, hi, idx });
    }
    return out;
  }

  const runsOfRoute = (route) => runsOfSegments(route && route.segments);

  function overlapLen(a, b) {
    if (!a || !b || a.axis !== b.axis) return 0;
    if (Math.abs(a.fixed - b.fixed) > TRACK_TOL) return 0;
    const lo = Math.max(a.lo, b.lo);
    const hi = Math.min(a.hi, b.hi);
    return hi > lo ? hi - lo : 0;
  }

  // Sorted/sliding-window detection: group runs by axis, sort by fixed track,
  // compare only runs on the same/adjacent track. Avoids all-pairs scanning.
  function detectOverlaps(rs) {
    const perAxis = { h: [], v: [] };
    rs.forEach((route, ri) => {
      for (const run of runsOfRoute(route)) perAxis[run.axis].push({ ...run, ri });
    });
    const out = [];
    let coaxChecks = 0;
    const MAX_COAX_CHECKS = 30000;
    const MAX_ACCUM_RECORDS = 2048;
    scan: for (const axis of ["h", "v"]) {
      const arr = perAxis[axis].sort((p, q) => p.fixed - q.fixed);
      for (let a = 0; a < arr.length; a += 1) {
        for (let b = a + 1; b < arr.length; b += 1) {
          if (arr[b].fixed - arr[a].fixed > TRACK_TOL) break;
          coaxChecks += 1;
          if (coaxChecks > MAX_COAX_CHECKS) break scan;
          const ra = arr[a], rb = arr[b];
          if (ra.ri === rb.ri) continue;
          const len = overlapLen(ra, rb);
          if (len <= SEVERE_LEN) continue;
          let i, j, ai, bi;
          if (ra.ri < rb.ri) { i = ra.ri; ai = ra.idx; j = rb.ri; bi = rb.idx; }
          else { j = ra.ri; bi = ra.idx; i = rb.ri; ai = rb.idx; }
          out.push({ i, j, len, ai, bi });
          if (out.length >= MAX_ACCUM_RECORDS) break scan;
        }
      }
    }
    out.sort((p, q) => q.len - p.len);
    return out;
  }

  function totalOverlapAgainst(rs, moverIdx, candidateSegs) {
    const mine = runsOfSegments(candidateSegs);
    let total = 0;
    for (let k = 0; k < rs.length; k += 1) {
      if (k === moverIdx) continue;
      const other = runsOfRoute(rs[k]);
      for (let a = 0; a < mine.length; a += 1) {
        for (let b = 0; b < other.length; b += 1) total += overlapLen(mine[a], other[b]);
      }
    }
    return total;
  }

  function selfOverlap(segs) {
    const runs = runsOfSegments(segs);
    let total = 0;
    for (let i = 0; i < runs.length; i += 1) {
      for (let j = i + 1; j < runs.length; j += 1) {
        if (Math.abs(runs[i].idx - runs[j].idx) <= 1) continue;
        total += overlapLen(runs[i], runs[j]);
      }
    }
    return total;
  }

  const samePoint = (a, b) =>
    a && b && Math.abs(a.x - b.x) <= 0.01 && Math.abs(a.y - b.y) <= 0.01;

  // Proper interior H/V crossings of one segment against other route lines.
  // Shared endpoints and rounded-cubic corners are excluded by the inset margin.
  function hvCrossings(seg, otherLines) {
    if (!seg || seg.type !== "line" || !seg.p0 || !seg.p1) return 0;
    const isH = Math.abs(seg.p0.y - seg.p1.y) < 1e-6;
    const isV = Math.abs(seg.p0.x - seg.p1.x) < 1e-6;
    if (!isH && !isV) return 0;
    let count = 0;
    for (const o of otherLines) {
      if (!o || o.type !== "line" || !o.p0 || !o.p1) continue;
      const oh = Math.abs(o.p0.y - o.p1.y) < 1e-6;
      const ov = Math.abs(o.p0.x - o.p1.x) < 1e-6;
      if (isH && ov) {
        const hy = seg.p0.y;
        const hx0 = Math.min(seg.p0.x, seg.p1.x), hx1 = Math.max(seg.p0.x, seg.p1.x);
        const vx = o.p0.x;
        const vy0 = Math.min(o.p0.y, o.p1.y), vy1 = Math.max(o.p0.y, o.p1.y);
        if (vx > hx0 + 0.5 && vx < hx1 - 0.5 && hy > vy0 + 0.5 && hy < vy1 - 0.5) count += 1;
      } else if (isV && oh) {
        const vx = seg.p0.x;
        const vy0 = Math.min(seg.p0.y, seg.p1.y), vy1 = Math.max(seg.p0.y, seg.p1.y);
        const hy = o.p0.y;
        const hx0 = Math.min(o.p0.x, o.p1.x), hx1 = Math.max(o.p0.x, o.p1.x);
        if (hy > vy0 + 0.5 && hy < vy1 - 0.5 && vx > hx0 + 0.5 && vx < hx1 - 0.5) count += 1;
      }
    }
    return count;
  }

  function countAddedCrossings(detour, originalSeg, rs, moverIdx) {
    const otherLines = [];
    for (let k = 0; k < rs.length; k += 1) {
      if (k === moverIdx) continue;
      const segs = rs[k] && rs[k].segments;
      if (!segs) continue;
      for (const s of segs) if (s && s.type === "line") otherLines.push(s);
    }
    let detourCross = 0;
    for (const s of detour) detourCross += hvCrossings(s, otherLines);
    const originalCross = hvCrossings(originalSeg, otherLines);
    return detourCross - originalCross;
  }

  // Try to shift moverIdx's segment segIdx away from its overlap with otherIdx.
  // Evaluates all independent lanes and picks the valid one minimizing added
  // crossings, then added length. Returns true only after an in-place splice.
  function tryShift(rs, moverIdx, segIdx, otherIdx, oldPairLen, budget) {
    const route = rs[moverIdx];
    if (!route || !Array.isArray(route.segments)) return false;
    const segs = route.segments;
    const seg = segs[segIdx];
    if (!seg || seg.type !== "line" || !seg.p0 || !seg.p1) return false;

    const p0 = seg.p0, p1 = seg.p1;
    const dx = p1.x - p0.x, dy = p1.y - p0.y;
    const L = Math.hypot(dx, dy);
    if (!(L > SEVERE_LEN)) return false;

    const ux = dx / L, uy = dy / L;
    const nx = -uy, ny = ux;
    const isFirst = segIdx === 0;
    const isLast = segIdx === segs.length - 1;
    // Preserve the 8/10/24 leads: the rounded jog corner consumes LEAD_RADIUS
    // from the straight, so place the jog inset at lead + radius.
    const j0 = isFirst ? leadStart(route) + LEAD_RADIUS : INSET;
    const j1 = isLast ? leadEnd(route) + LEAD_RADIUS : INSET;
    if (L < j0 + j1 + MIN_MIDDLE) return false;

    const blockers = blockersFor(route);
    const beforeTotal = totalOverlapAgainst(rs, moverIdx, segs);
    const otherRuns = runsOfRoute(rs[otherIdx]);

    let best = null;
    for (let li = 0; li < LANES.length; li += 1) {
      const d = LANES[li];
      budget.tries += 1;
      if (budget.tries > MAX_TRIES) break;

      const A = { x: p0.x + ux * j0, y: p0.y + uy * j0 };
      const B = { x: p1.x - ux * j1, y: p1.y - uy * j1 };
      const ox = nx * d, oy = ny * d;
      const A2 = { x: A.x + ox, y: A.y + oy };
      const B2 = { x: B.x + ox, y: B.y + oy };
      const detour = orthoRoute([p0, A, A2, B2, B, p1], LEAD_RADIUS);
      if (!detour || detour.length < 3) continue;
      const dStart = detour[0], dEnd = detour[detour.length - 1];
      if (!samePoint(dStart.p0, p0) || !samePoint(dEnd.p1, p1)) continue;

      const candidate = segs.slice(0, segIdx).concat(detour, segs.slice(segIdx + 1));
      if (!candidate.length) continue;
      if (!samePoint(candidate[0].p0, segs[0].p0)) continue;
      if (!samePoint(candidate[candidate.length - 1].p1, segs[segs.length - 1].p1)) continue;

      const added = routeLength(detour) - L;
      if (added < -3 || added > MAX_ADDED) continue;
      if (routeHitsOwn(candidate, route)) continue;
      if (selfOverlap(candidate) > 1) continue;

      // Strict margin/port clearance. Tight edge-hugging bus runs are rejected
      // by ROUTE_MARGIN/ports even when a small parallel nudge clears every box
      // interior; mirror the relaxed grid rescue: interior-only routeEntersBoxes
      // re-check accepts when the offset does not enter any text/module/variable.
      if (orthoBlocked(candidate, blockers) && routeEntersBoxes(candidate, blockers)) continue;

      const detourRuns = runsOfSegments(detour);
      let pairAfter = 0;
      for (const a of detourRuns) for (const b of otherRuns) pairAfter += overlapLen(a, b);
      if (pairAfter > oldPairLen * 0.5 + 1) continue;

      const afterTotal = totalOverlapAgainst(rs, moverIdx, candidate);
      if (!(afterTotal < beforeTotal - 10)) continue;

      const crossDelta = countAddedCrossings(detour, seg, rs, moverIdx);
      const score = { detour, candidate, added, crossDelta, d };
      if (!best
        || crossDelta < best.crossDelta
        || (crossDelta === best.crossDelta && added < best.added)
        || (crossDelta === best.crossDelta && added === best.added && Math.abs(d) < Math.abs(best.d))) {
        best = score;
      }
      // No added crossings and valid: cannot improve on that, stop early.
      if (best && best.crossDelta <= 0) break;
    }

    if (!best) return false;
    const segs2 = best.candidate;
    segs.splice(0, segs.length);
    for (let ci = 0; ci < segs2.length; ci += 1) segs.push(segs2[ci]);
    return true;
  }

  // Iterative worst-first bounded local moves. No route-level moved lock: when
  // several edges share a bus, the other edge (and different segments of one
  // line) may still shift. Exact failed records are deduped; work is bounded.
  const budget = { moves: 0, tries: 0 };
  const tried = new Set();
  for (let iter = 0; iter < MAX_MOVES + 8; iter += 1) {
    if (budget.moves >= MAX_MOVES || budget.tries >= MAX_TRIES) break;
    const overlaps = detectOverlaps(routes).slice(0, MAX_RECORDS);
    if (!overlaps.length) break;
    let acted = false;
    for (const rec of overlaps) {
      if (budget.moves >= MAX_MOVES || budget.tries >= MAX_TRIES) break;
      const key = rec.i + ":" + rec.j + ":" + rec.ai + ":" + rec.bi;
      if (tried.has(key)) continue;
      tried.add(key);
      if (tryShift(routes, rec.i, rec.ai, rec.j, rec.len, budget)) { budget.moves += 1; acted = true; break; }
      if (tryShift(routes, rec.j, rec.bi, rec.i, rec.len, budget)) { budget.moves += 1; acted = true; break; }
    }
    if (!acted) break;
  }
}

/**
 * Route every edge of one scope. Returns one entry per drawable edge with its
 * port (`index`, `total`, `port` point) and `segments`; the shell paints the
 * segments as one `<path class="edge">`.
 */
function planExactRoutesFromSpecs(layout, nodes, textBoxes, specs) {
  // Shared obstacle references for the manual-path avoidance pass: one object
  // per repaint, the exact layout arrays, never copies.
  const sharedObstacles = { modules: layout.modules, variables: layout.variables };
  const obstacles = edgeObstacles(layout, nodes, textBoxes);
  const channels = routeChannels(obstacles);
  const planned = [];
  const routes = [];
  const routeProfiles = new WeakMap();
  for (const spec of specs) {
    const segments = routeForEdge(spec, obstacles, channels, planned, routeProfiles);
    const route = {
      ...spec,
      obstacles: sharedObstacles,
      segments,
    };
    routes.push(route);
    planned.push(route);
  }
  separateRouteLanes(routes, obstacles);
  return routes;
}

export function planEdgeRoutes(layout, nodes, textBoxes) {
  return planExactRoutesFromSpecs(layout, nodes, textBoxes, edgeSpecs(layout, nodes));
}


// --- quick previews and deferred exact settlement -------------------------

/** Graphs with at least this many drawable edges route exactly in a worker. */
export const BACKGROUND_ROUTE_MIN_EDGES = 64;

/** Whether a scope with `routeCount` drawable edges should use the worker. */
export function shouldRouteInBackground(routeCount) {
  return Number.isFinite(routeCount) && routeCount >= BACKGROUND_ROUTE_MIN_EDGES;
}

const QUICK_ROUTE_SEP = String.fromCharCode(0);

/** Stable identity of one route: module side + port slot + variable. */
function quickRouteKey(route) {
  return [route.module.name, route.side, route.index, route.variable.name].join(QUICK_ROUTE_SEP);
}

/** First and last points of an existing route, or null when unusable. */
function routeEndPoints(route) {
  if (!route || !Array.isArray(route.segments) || route.segments.length === 0) {
    return null;
  }
  const first = route.segments[0];
  const last = route.segments[route.segments.length - 1];
  if (!first || !first.p0 || !last) {
    return null;
  }
  const end = last.type === "cubic" ? last.p3 : last.p1;
  if (!end
    || !Number.isFinite(first.p0.x) || !Number.isFinite(first.p0.y)
    || !Number.isFinite(end.x) || !Number.isFinite(end.y)) {
    return null;
  }
  return { start: first.p0, end };
}

/** Copy one route shifted rigidly by (dx, dy); used when both ends move together. */
function shiftedSegments(segments, dx, dy) {
  const move = (point) => ({ x: point.x + dx, y: point.y + dy });
  return segments.map((segment) => {
    if (segment.type === "cubic") {
      return {
        type: "cubic",
        p0: move(segment.p0),
        p1: move(segment.p1),
        p2: move(segment.p2),
        p3: move(segment.p3),
      };
    }
    return { type: "line", p0: move(segment.p0), p1: move(segment.p1) };
  });
}

/**
 * Keep an already-drawn exact route for the cheap pass while its endpoints
 * still describe the same edge. Unchanged edges reuse the array untouched;
 * both-ends nudges translate the old segments rigidly (preserving shape and
 * waypoint tangents). A one-end move returns null so a fresh chip-to-port path
 * is cheaply built from the new anchors.
 */
function reuseQuickSegments(route, start, end) {
  const ends = routeEndPoints(route);
  if (!ends) {
    return null;
  }
  const tolerance = 1e-6;
  const startDx = start.x - ends.start.x;
  const startDy = start.y - ends.start.y;
  const endDx = end.x - ends.end.x;
  const endDy = end.y - ends.end.y;
  if (Math.abs(startDx - endDx) > tolerance || Math.abs(startDy - endDy) > tolerance) {
    return null;
  }
  if (Math.abs(startDx) <= tolerance && Math.abs(startDy) <= tolerance) {
    return route.segments;
  }
  return shiftedSegments(route.segments, startDx, startDy);
}

/** Exact path endpoints of one spec: chip side facing the port and the port. */
function quickEndpoints(spec) {
  const anchor = chipAnchor(spec.variable, spec.port);
  return spec.fromVariable
    ? { start: anchor, end: spec.port }
    : { start: spec.port, end: anchor };
}

/**
 * Cheap, obstacle-unaware chip-to-port path for immediate feedback. It keeps
 * the exact planner's endpoints and horizontal leads (so arrows, clicks,
 * selection handles and manual styles line up), but skips obstacles, channels,
 * grid search and clash scoring; that work belongs only to the exact plan.
 */
function quickSegments(spec, start, end) {
  const startLead = spec.fromVariable ? VARIABLE_LEAD : MODULE_OUTPUT_LEAD;
  const endLead = spec.fromVariable ? PORT_APPROACH : VARIABLE_LEAD;
  const straightMin = spec.fromVariable ? PORT_APPROACH : Math.max(startLead, endLead);
  if (Math.abs(end.y - start.y) < 0.6 && end.x - start.x >= straightMin - 1e-6) {
    return [lineSeg(start, end)];
  }
  return smoothRoute(start, end, startLead, endLead);
}

/**
 * One immediate route per exact spec without any exact-routing work. Optional
 * `previousRoutes` (the last applied exact plan for the same scope path) is
 * consulted first so unchanged and rigidly nudged edges keep their drawn shape.
 */
function planQuickRoutesFromSpecs(layout, specs, previousRoutes = []) {
  // Same shared obstacle references as planEdgeRoutes: styledRoute needs the
  // current module/variable boxes for manual elbow avoidance.
  const sharedObstacles = { modules: layout.modules, variables: layout.variables };
  const previousByKey = new Map();
  if (Array.isArray(previousRoutes)) {
    for (const route of previousRoutes) {
      if (!route || !route.module || !route.variable
          || route.module.name == null || route.variable.name == null) {
        continue;
      }
      const key = quickRouteKey(route);
      if (!previousByKey.has(key)) {
        previousByKey.set(key, route);
      }
    }
  }
  return specs.map((spec) => {
    const { start, end } = quickEndpoints(spec);
    const previous = previousByKey.get(quickRouteKey(spec));
    const segments = (previous && reuseQuickSegments(previous, start, end))
      || quickSegments(spec, start, end);
    return { ...spec, obstacles: sharedObstacles, segments };
  });
}

export function planQuickEdgeRoutes(layout, nodes, previousRoutes = []) {
  return planQuickRoutesFromSpecs(layout, edgeSpecs(layout, nodes), previousRoutes);
}

/** Plan exactly one canvas paint: quick routes for a worker settlement, or exact routes otherwise. */
export function planCanvasRoutes(layout, nodes, textBoxes, previousRoutes = [], backgroundAvailable = false) {
  const specs = edgeSpecs(layout, nodes);
  const background = Boolean(backgroundAvailable) && shouldRouteInBackground(specs.length);
  return {
    background,
    routes: background
      ? planQuickRoutesFromSpecs(layout, specs, previousRoutes)
      : planExactRoutesFromSpecs(layout, nodes, textBoxes, specs),
  };
}

/**
 * Coordinate one background exact-route request with deferred delivery.
 * DOM-free: the caller supplies the request wrapper, the blocker predicate and
 * callbacks. Only the newest job may apply; cancel() and every newer start()
 * drop the previous worker, timers and callbacks. A result that arrives while
 * a nudge preview or pointer gesture owns the DOM is kept pending and retried
 * by a single timer until delivery is safe. A worker that cannot start, errors
 * or returns a non-array result falls back to planEdgeRoutes exactly once.
 * `onPendingChange` stays true until onApply has finished (or the job is
 * cancelled), so the SVG can advertise `data-routing-pending`.
 */
export function createRouteSettlement(options = {}) {
  const request = options.request;
  if (!request || typeof request.start !== "function" || typeof request.cancel !== "function") {
    throw new TypeError("createRouteSettlement requires a route request");
  }
  const planExact = typeof options.planExact === "function" ? options.planExact : planEdgeRoutes;
  const isBlocked = typeof options.isBlocked === "function" ? options.isBlocked : () => false;
  const onApply = typeof options.onApply === "function" ? options.onApply : () => {};
  const onPendingChange = typeof options.onPendingChange === "function" ? options.onPendingChange : () => {};
  const setTimer = typeof options.setTimer === "function"
    ? options.setTimer
    : (callback, ms) => setTimeout(callback, ms);
  const clearTimer = typeof options.clearTimer === "function"
    ? options.clearTimer
    : (id) => clearTimeout(id);
  const retryMs = Number.isFinite(options.retryMs) && options.retryMs >= 0 ? options.retryMs : 32;

  let current = null;
  let timer = null;

  function clearRetry() {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  }

  function setPending(value) {
    try {
      onPendingChange(value);
    } catch {
      // A presentation hook must never break routing or command input.
    }
  }

  function cancel() {
    const had = current !== null;
    clearRetry();
    current = null;
    try {
      request.cancel();
    } catch {
      // The wrapper already detached its callbacks; nothing else to release.
    }
    if (had) {
      setPending(false);
    }
  }

  function armRetry(job) {
    if (timer !== null) {
      return;
    }
    timer = setTimer(() => {
      timer = null;
      if (current === job) {
        deliver(job);
      }
    }, retryMs);
  }

  function deliver(job) {
    if (current !== job || !job.routes) {
      return;
    }
    if (isBlocked()) {
      armRetry(job);
      return;
    }
    clearRetry();
    current = null;
    try {
      onApply(job.routes, job.payload);
    } finally {
      // onApply normally leaves no job current. If it synchronously started a
      // newer job, that job owns the pending flag now.
      if (current === null) {
        setPending(false);
      }
    }
  }

  function fallback(job) {
    if (current !== job || job.fallback) {
      return;
    }
    job.fallback = true;
    let routes;
    try {
      routes = planExact(job.payload.layout, job.payload.nodes, job.payload.textBoxes);
    } catch (error) {
      if (current === job) {
        clearRetry();
        current = null;
        setPending(false);
      }
      throw error;
    }
    if (current !== job) {
      return;
    }
    job.routes = routes;
    deliver(job);
  }

  function start(payload) {
    cancel();
    const job = { payload, routes: null, fallback: false };
    current = job;
    setPending(true);
    let accepted = false;
    try {
      accepted = Boolean(request.start(
        payload,
        (routes) => {
          if (current !== job) {
            return;
          }
          if (!Array.isArray(routes)) {
            fallback(job);
            return;
          }
          job.routes = routes;
          deliver(job);
        },
        () => fallback(job),
      ));
    } catch {
      accepted = false;
    }
    if (!accepted && current === job) {
      fallback(job);
    }
    return accepted;
  }

  return { start, cancel, pending: () => current !== null };
}
/** Everything a route must avoid, gathered once per repaint. */
function edgeObstacles(layout, nodes, textBoxes) {
  const ports = [];
  for (const module of layout.modules) {
    if (module.kind === "subgraph") {
      // Derived boundary ports are read-only obstacles, with no append hotspot.
      const inputs = Array.isArray(module.inputs) ? module.inputs : [];
      const outputs = Array.isArray(module.outputs) ? module.outputs : [];
      inputs.forEach((name, index) => ports.push({
        module: module.name,
        kind: "inputs",
        index,
        append: false,
        x: module.x,
        y: portY(module, index, inputs.length),
        r: PORT_RADIUS,
      }));
      outputs.forEach((name, index) => ports.push({
        module: module.name,
        kind: "outputs",
        index,
        append: false,
        x: module.x + module.w,
        y: portY(module, index, outputs.length),
        r: PORT_RADIUS,
      }));
      continue;
    }
    const node = nodes[module.name];
    if (!node) {
      continue;
    }
    const inputs = Array.isArray(node.inputs) ? node.inputs : [];
    const outputs = Array.isArray(node.outputs) ? node.outputs : [];
    inputs.forEach((name, index) => ports.push({
      module: module.name,
      kind: "inputs",
      index,
      append: false,
      x: module.x,
      y: portY(module, index, inputs.length),
      r: PORT_RADIUS,
    }));
    outputs.forEach((name, index) => ports.push({
      module: module.name,
      kind: "outputs",
      index,
      append: false,
      x: module.x + module.w,
      y: portY(module, index, outputs.length),
      r: PORT_RADIUS,
    }));
    ports.push({
      module: module.name,
      kind: "inputs",
      index: inputs.length,
      append: true,
      x: module.x,
      y: appendY(module, inputs.length),
      r: PORT_ADD_RADIUS,
    });
    ports.push({
      module: module.name,
      kind: "outputs",
      index: outputs.length,
      append: true,
      x: module.x + module.w,
      y: appendY(module, outputs.length),
      r: PORT_ADD_RADIUS,
    });
  }
  return {
    texts: textBoxes,
    modules: layout.modules,
    variables: layout.variables.map((variable) => ({
      name: variable.name,
      x: variable.x,
      y: variable.y,
      w: variable.w,
      h: variable.h,
    })),
    ports,
  };
}

/** Shared channels for one repaint: free full-height bands and the bus rows. */
function routeChannels(obstacles) {
  const boxes = obstacleBoxes(obstacles);
  if (boxes.length === 0) {
    return { bands: [], top: 0, bottom: 0 };
  }
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const box of boxes) {
    minX = Math.min(minX, box.x);
    maxX = Math.max(maxX, box.x + box.w);
    minY = Math.min(minY, box.y);
    maxY = Math.max(maxY, box.y + box.h);
  }
  const bands = freeBands(
    obstacleIntervals(boxes, CHANNEL_MARGIN),
    minX - 80,
    maxX + 80,
  );
  return {
    bands,
    top: minY - BUS_CLEARANCE,
    bottom: maxY + BUS_CLEARANCE,
  };
}

function leadDirections(start, end, fromVariable, variable, port) {
  const rightHalf = port.x >= variable.x + variable.w / 2;
  const startLead = fromVariable ? (rightHalf ? 1 : -1) : 1;
  const endLead = fromVariable ? 1 : (rightHalf ? -1 : 1);
  const startDistance = (fromVariable ? VARIABLE_LEAD : MODULE_OUTPUT_LEAD) + GRID_CORNER;
  const endDistance = (fromVariable ? PORT_APPROACH : VARIABLE_LEAD) + GRID_CORNER;
  return { start: startLead, end: endLead, startDistance: startDistance, endDistance: endDistance };
}

function planningRects(blockers, extras = [], pad = GRID_CLEARANCE) {
  const rects = [];
  const add = (box) => rects.push({ x: box.x - pad, y: box.y - pad, w: box.w + 2 * pad, h: box.h + 2 * pad });
  for (const text of blockers.texts) add(text);
  for (const module of blockers.modules) add(module);
  for (const variable of blockers.variables) add(variable);
  for (const extra of extras) add(extra);
  return rects;
}

function portPlanRect(port) {
  const half = port.r + ROUTE_MARGIN + GRID_PORT_PAD;
  return { x: port.x - half, y: port.y - half, w: 2 * half, h: 2 * half };
}

function strictlyInside(x, y, rects) {
  for (const rect of rects) {
    if (x <= rect.x + 1e-6) continue;
    if (x >= rect.x + rect.w - 1e-6) continue;
    if (y <= rect.y + 1e-6) continue;
    if (y >= rect.y + rect.h - 1e-6) continue;
    return true;
  }
  return false;
}

/**
 * Mark every horizontal/vertical grid edge whose sample point is strictly
 * inside at least one rectangle. The grid coordinates are sorted and unique,
 * so each rectangle only needs binary-searched index ranges instead of testing
 * all `nx * ny` cells against every rectangle. Comparisons stay exactly the
 * original strict 1e-6-inset predicate, evaluated on the same midpoints.
 */
function blockedGrid(xs, ys, rects) {
  const nx = xs.length;
  const ny = ys.length;
  const hBlocked = new Uint8Array((nx - 1) * ny);
  const vBlocked = new Uint8Array(nx * (ny - 1));
  const firstGreater = (values, limit) => {
    let low = 0;
    let high = values.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (values[mid] > limit) high = mid;
      else low = mid + 1;
    }
    return low;
  };
  const firstAtLeast = (values, limit) => {
    let low = 0;
    let high = values.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (values[mid] >= limit) high = mid;
      else low = mid + 1;
    }
    return low;
  };
  const firstMiddleGreater = (values, limit) => {
    let low = 0;
    let high = values.length - 1;
    while (low < high) {
      const mid = (low + high) >> 1;
      if ((values[mid] + values[mid + 1]) / 2 > limit) high = mid;
      else low = mid + 1;
    }
    return low;
  };
  const firstMiddleAtLeast = (values, limit) => {
    let low = 0;
    let high = values.length - 1;
    while (low < high) {
      const mid = (low + high) >> 1;
      if ((values[mid] + values[mid + 1]) / 2 >= limit) high = mid;
      else low = mid + 1;
    }
    return low;
  };
  for (const rect of rects) {
    const left = rect.x + 1e-6;
    const right = rect.x + rect.w - 1e-6;
    const top = rect.y + 1e-6;
    const bottom = rect.y + rect.h - 1e-6;
    if (left >= right || top >= bottom) continue;
    // Horizontal grid edges: midpoint X, grid-point Y.
    const hx0 = firstMiddleGreater(xs, left);
    const hx1 = firstMiddleAtLeast(xs, right);
    const hy0 = firstGreater(ys, top);
    const hy1 = firstAtLeast(ys, bottom);
    for (let ix = hx0; ix < hx1; ix += 1) {
      hBlocked.fill(1, ix * ny + hy0, ix * ny + hy1);
    }
    // Vertical grid edges: grid-point X, midpoint Y.
    const vx0 = firstGreater(xs, left);
    const vx1 = firstAtLeast(xs, right);
    const vy0 = firstMiddleGreater(ys, top);
    const vy1 = firstMiddleAtLeast(ys, bottom);
    const row = ny - 1;
    for (let ix = vx0; ix < vx1; ix += 1) {
      vBlocked.fill(1, ix * row + vy0, ix * row + vy1);
    }
  }
  return { hBlocked, vBlocked };
}

function uniqueSorted(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const out = [];
  for (const value of sorted) {
    if (out.length === 0 || value - out[out.length - 1] > 1e-9) out.push(value);
  }
  return out;
}

function nearestIndex(values, target) {
  let low = 0;
  let high = values.length - 1;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (values[mid] < target) low = mid + 1;
    else high = mid;
  }
  if (low > 0 && Math.abs(values[low - 1] - target) < Math.abs(values[low] - target)) return low - 1;
  return low;
}

function astarPath(a, b, leads, rects) {
  const samePoint = Math.abs(a.x - b.x) < 0.01 && Math.abs(a.y - b.y) < 0.01;
  if (samePoint) {
    if (leads.start === -leads.end) return null;
    return [{ x: a.x, y: a.y }];
  }
  const xs = uniqueSorted([a.x, b.x].concat(rects.map((r) => r.x), rects.map((r) => r.x + r.w)));
  const ys = uniqueSorted([a.y, b.y].concat(rects.map((r) => r.y), rects.map((r) => r.y + r.h)));
  const nx = xs.length;
  const ny = ys.length;
  if (nx * ny > GRID_MAX_CELLS) return null;
  const ia = nearestIndex(xs, a.x);
  const ja = nearestIndex(ys, a.y);
  const ib = nearestIndex(xs, b.x);
  const jb = nearestIndex(ys, b.y);
  if (strictlyInside(xs[ia], ys[ja], rects)) return null;
  if (strictlyInside(xs[ib], ys[jb], rects)) return null;
  const { hBlocked, vBlocked } = blockedGrid(xs, ys, rects);
  const dirs = [[1, 0], [0, 1], [-1, 0], [0, -1]];
  const startDir = leads.start > 0 ? 0 : 2;
  const endDir = leads.end > 0 ? 0 : 2;
  const startId = ((ia * ny + ja) * 4) + startDir;
  const dist = new Float64Array(nx * ny * 4);
  dist.fill(Infinity);
  const prev = new Int32Array(nx * ny * 4);
  prev.fill(-1);
  dist[startId] = 0;
  const heap = [];
  const less = (a, b) => a[0] < b[0] - 1e-9 || (Math.abs(a[0] - b[0]) <= 1e-9 && a[1] < b[1]);
  const push = (f, id) => {
    let i = heap.length;
    heap.push([f, id]);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!less(heap[i], heap[p])) break;
      const tmp = heap[p];
      heap[p] = heap[i];
      heap[i] = tmp;
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && less(heap[l], heap[m])) m = l;
        if (r < heap.length && less(heap[r], heap[m])) m = r;
        if (m === i) break;
        const tmp = heap[i];
        heap[i] = heap[m];
        heap[m] = tmp;
        i = m;
      }
    }
    return top;
  };
  const heuristic = (ix, iy) => Math.abs(xs[ix] - b.x) + Math.abs(ys[iy] - b.y);
  push(heuristic(ia, ja), startId);
  let explored = 0;
  const limit = Math.min(400000, nx * ny * 8);
  while (heap.length > 0) {
    const top = pop();
    const state = top[1];
    const cell = state >> 2;
    const dir = state & 3;
    const ix = Math.floor(cell / ny);
    const iy = cell - ix * ny;
    if (top[0] > dist[state] + heuristic(ix, iy) + 1e-6) continue;
    if (ix === ib && iy === jb) {
      const nodes = [];
      let cursor = state;
      while (cursor !== -1) {
        const c = cursor >> 2;
        const cx = Math.floor(c / ny);
        const cy = c - cx * ny;
        nodes.push({ x: xs[cx], y: ys[cy] });
        cursor = prev[cursor];
      }
      nodes.reverse();
      return simplifyPath(nodes);
    }
    explored += 1;
    if (explored > limit) return null;
    for (let d = 0; d < 4; d += 1) {
      if (d === (dir + 2) % 4) continue;
      const dx = dirs[d][0];
      const dy = dirs[d][1];
      const nix = ix + dx;
      const niy = iy + dy;
      if (nix < 0 || nix >= nx || niy < 0 || niy >= ny) continue;
      let blocked = 0;
      if (dx === 1) blocked = hBlocked[ix * ny + iy];
      else if (dx === -1) blocked = hBlocked[(ix - 1) * ny + iy];
      else if (dy === 1) blocked = vBlocked[ix * (ny - 1) + iy];
      else blocked = vBlocked[ix * (ny - 1) + (iy - 1)];
      if (blocked) continue;
      let step = 0;
      if (dx !== 0) step = Math.abs(xs[nix] - xs[ix]);
      else step = Math.abs(ys[niy] - ys[iy]);
      let cost = dist[state] + step;
      if (d !== dir) cost += GRID_BEND_COST;
      const goal = nix === ib && niy === jb;
      if (goal) {
        if (d === (endDir + 2) % 4) continue;
        if (d !== endDir) cost += GRID_BEND_COST;
      }
      const nextState = ((nix * ny + niy) * 4) + d;
      if (cost < dist[nextState] - 1e-9) {
        dist[nextState] = cost;
        prev[nextState] = state;
        push(cost + heuristic(nix, niy), nextState);
      }
    }
  }
  return null;
}

function simplifyPath(points) {
  const clean = [];
  for (const point of points) {
    const last = clean[clean.length - 1];
    if (last && Math.abs(last.x - point.x) < 1e-6 && Math.abs(last.y - point.y) < 1e-6) {
      continue;
    }
    clean.push({ x: point.x, y: point.y });
  }
  const out = [];
  for (const point of clean) {
    while (out.length >= 2) {
      const prev = out[out.length - 2];
      const last = out[out.length - 1];
      const sameX = Math.abs(prev.x - last.x) < 1e-6 && Math.abs(last.x - point.x) < 1e-6;
      const sameY = Math.abs(prev.y - last.y) < 1e-6 && Math.abs(last.y - point.y) < 1e-6;
      if (!sameX && !sameY) break;
      out.pop();
    }
    out.push({ x: point.x, y: point.y });
  }
  return out;
}

function gridRouteFor(start, end, leads, blockers, extras = [], relaxed = false) {
  const first = { x: start.x + leads.start * leads.startDistance, y: start.y };
  const last = { x: end.x - leads.end * leads.endDistance, y: end.y };
  const baseRects = planningRects(blockers, extras, relaxed ? 0 : GRID_CLEARANCE);
  const extraRects = [];
  const added = new Set();
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const rects = extraRects.length === 0 ? baseRects : baseRects.concat(extraRects);
    const path = astarPath(first, last, leads, rects);
    if (path === null) return null;
    const cornerRadius = relaxed ? 0 : GRID_CORNER;
    const segments = orthoRoute([start, ...path, end], cornerRadius);
    if (relaxed) {
      return routeEntersBoxes(segments, blockers) ? null : segments;
    }
    const portHits = blockers.ports.filter((port) => {
      const onlyPort = { texts: [], modules: [], variables: [], ports: [port] };
      return orthoBlocked(segments, onlyPort);
    });
    const onlyBoxes = { texts: blockers.texts, modules: blockers.modules, variables: blockers.variables, ports: [] };
    const boxHit = orthoBlocked(segments, onlyBoxes);
    if (!boxHit && portHits.length === 0) return segments;
    if (boxHit) return null;
    let progress = false;
    for (const port of portHits) {
      const key = [port.module, port.kind, port.index, port.append].join("|");
      if (!added.has(key)) {
        added.add(key);
        extraRects.push(portPlanRect(port));
        progress = true;
      }
    }
    if (!progress) return null;
  }
  return null;
}

function sideOf(point, a, b) {
  return (b.x - a.x) * (point.y - a.y) - (b.y - a.y) * (point.x - a.x);
}

function properCross(a, b, c, d) {
  const d1 = sideOf(c, a, b);
  const d2 = sideOf(d, a, b);
  const d3 = sideOf(a, c, d);
  const d4 = sideOf(b, c, d);
  const first = (d1 > 1e-6 && d2 < -1e-6) || (d1 < -1e-6 && d2 > 1e-6);
  const second = (d3 > 1e-6 && d4 < -1e-6) || (d3 < -1e-6 && d4 > 1e-6);
  return first && second;
}
// A selected wire's clash profile is built lazily once and shared by every
// later candidate: sampled points plus numeric grids of its points (for the
// <= CLASH_OVERLAP test) and of its non-degenerate sampled pieces (for proper
// crossings). A candidate samples itself once and only queries the cells its
// own points/pieces touch -- no string keys, no re-sampling, no full O(n*m)
// pair sweep. Grid cells are exact Math.floor buckets (negative-safe), each
// piece is registered in every cell its AABB covers and each candidate/other
// piece pair is tested at most once, so a proper crossing (whose AABBs must
// overlap) can never be missed. The other route's padded bounds are an exact
// first filter: a candidate point beyond CLASH_OVERLAP of those bounds cannot
// be near any of its sampled points, and a candidate piece whose AABB is
// outside the bounds cannot cross any of its sampled pieces.
const CLASH_LOOKUP = Math.ceil(CLASH_OVERLAP / CLASH_STEP);
const CLASH_SEG_CELL = 8;

function makeClashProfile(segments) {
  return {
    segments,
    bounds: routeBounds(segments),
    points: null,
    ends: null,
    segStarts: null,
    segMinX: null,
    segMaxX: null,
    segMinY: null,
    segMaxY: null,
    pointGrid: null,
    segGrid: null,
    segStamp: null,
    segToken: 0,
    envMinY: null,
    envMaxY: null,
    envMinCx: 0,
  };
}

function ensureClashPoints(profile) {
  if (profile.points === null) {
    const points = sampleRoute(profile.segments, CLASH_STEP);
    profile.points = points;
    if (points.length >= 2) profile.ends = [points[0], points[points.length - 1]];
  }
  return profile.points.length;
}

function addGridValue(grid, cx, cy, value) {
  let column = grid.get(cx);
  if (column === undefined) {
    column = new Map();
    grid.set(cx, column);
  }
  let bucket = column.get(cy);
  if (bucket === undefined) {
    bucket = [];
    column.set(cy, bucket);
  }
  bucket.push(value);
}

function ensureClashSegments(profile) {
  if (profile.segStarts !== null) return;
  const points = profile.points;
  const starts = [];
  const minXs = [];
  const maxXs = [];
  const minYs = [];
  const maxYs = [];
  for (let index = 0; index < points.length - 1; index += 1) {
    const a = points[index];
    const b = points[index + 1];
    if (Math.hypot(a.x - b.x, a.y - b.y) < 1e-6) continue;
    starts.push(index);
    minXs.push(a.x < b.x ? a.x : b.x);
    maxXs.push(a.x > b.x ? a.x : b.x);
    minYs.push(a.y < b.y ? a.y : b.y);
    maxYs.push(a.y > b.y ? a.y : b.y);
  }
  profile.segStarts = starts;
  profile.segMinX = minXs;
  profile.segMaxX = maxXs;
  profile.segMinY = minYs;
  profile.segMaxY = maxYs;
}

function ensureClashIndex(profile) {
  if (profile.pointGrid !== null) return;
  const points = profile.points;
  const pointGrid = new Map();
  for (let index = 0; index < points.length; index += 1) {
    const point = points[index];
    addGridValue(pointGrid, Math.floor(point.x / CLASH_STEP), Math.floor(point.y / CLASH_STEP), index);
  }
  ensureClashSegments(profile);
  const segGrid = new Map();
  for (let index = 0; index < profile.segStarts.length; index += 1) {
    const cx0 = Math.floor(profile.segMinX[index] / CLASH_SEG_CELL);
    const cx1 = Math.floor(profile.segMaxX[index] / CLASH_SEG_CELL);
    const cy0 = Math.floor(profile.segMinY[index] / CLASH_SEG_CELL);
    const cy1 = Math.floor(profile.segMaxY[index] / CLASH_SEG_CELL);
    for (let cx = cx0; cx <= cx1; cx += 1) {
      for (let cy = cy0; cy <= cy1; cy += 1) {
        addGridValue(segGrid, cx, cy, index);
      }
    }
  }
  // Per-column y envelope of the sampled points, widened to both neighbouring
  // CLASH_STEP columns. A candidate point can only overlap points in its own
  // or an adjacent column, so a point outside this envelope (plus
  // CLASH_OVERLAP) cannot contribute a point overlap and can skip the grid
  // lookup. The epsilon keeps exact boundary touches on the looked-up side.
  let minCx = Infinity;
  let maxCx = -Infinity;
  for (const point of points) {
    const cx = Math.floor(point.x / CLASH_STEP);
    if (cx < minCx) minCx = cx;
    if (cx > maxCx) maxCx = cx;
  }
  const envMinY = new Float64Array(maxCx - minCx + 3).fill(Infinity);
  const envMaxY = new Float64Array(maxCx - minCx + 3).fill(-Infinity);
  for (const point of points) {
    const slot = Math.floor(point.x / CLASH_STEP) - minCx + 1;
    for (let index = slot - 1; index <= slot + 1; index += 1) {
      if (point.y < envMinY[index]) envMinY[index] = point.y;
      if (point.y > envMaxY[index]) envMaxY[index] = point.y;
    }
  }
  profile.pointGrid = pointGrid;
  profile.segGrid = segGrid;
  profile.segStamp = new Int32Array(profile.segStarts.length);
  profile.segToken = 0;
  profile.envMinY = envMinY;
  profile.envMaxY = envMaxY;
  profile.envMinCx = minCx;
}

// Reject outside the square, keeping the exact distance test at its boundary.
function withinClashRadius(dx, dy, radius) {
  return Math.abs(dx) <= radius && Math.abs(dy) <= radius && Math.hypot(dx, dy) <= radius;
}

function nearSharedPoint(x, y, shared) {
  for (let index = 0; index < shared.length; index += 1) {
    const point = shared[index];
    if (withinClashRadius(x - point.x, y - point.y, 16)) return true;
  }
  return false;
}

/** Penalty between one candidate profile and one indexed planned profile. */
function clashWithProfile(self, other, shared) {
  const selfPoints = self.points;
  const otherPoints = other.points;
  const pointGrid = other.pointGrid;
  const bounds = other.bounds;
  const pointLeft = bounds.left - CLASH_OVERLAP;
  const pointTop = bounds.top - CLASH_OVERLAP;
  const pointRight = bounds.right + CLASH_OVERLAP;
  const pointBottom = bounds.bottom + CLASH_OVERLAP;
  const envMinY = other.envMinY;
  const envMaxY = other.envMaxY;
  const envMinCx = other.envMinCx;
  let penalty = 0;

  for (let index = 0; index < selfPoints.length; index += 1) {
    const p = selfPoints[index];
    if (shared !== null && nearSharedPoint(p.x, p.y, shared)) continue;
    if (p.x < pointLeft || p.x > pointRight || p.y < pointTop || p.y > pointBottom) continue;
    const cx = Math.floor(p.x / CLASH_STEP);
    const envIndex = cx - envMinCx + 1;
    if (envIndex < 0 || envIndex >= envMinY.length) continue;
    if (p.y < envMinY[envIndex] - CLASH_OVERLAP - 1e-9
      || p.y > envMaxY[envIndex] + CLASH_OVERLAP + 1e-9) continue;
    const cy = Math.floor(p.y / CLASH_STEP);
    let found = false;
    for (let dx = -CLASH_LOOKUP; dx <= CLASH_LOOKUP && !found; dx += 1) {
      const column = pointGrid.get(cx + dx);
      if (column === undefined) continue;
      for (let dy = -CLASH_LOOKUP; dy <= CLASH_LOOKUP && !found; dy += 1) {
        const bucket = column.get(cy + dy);
        if (bucket === undefined) continue;
        for (let k = 0; k < bucket.length; k += 1) {
          const q = otherPoints[bucket[k]];
          if (withinClashRadius(p.x - q.x, p.y - q.y, CLASH_OVERLAP)) {
            found = true;
            break;
          }
        }
      }
    }
    if (found) penalty += CLASH_STEP;
  }

  const starts = self.segStarts;
  const otherStarts = other.segStarts;
  const otherMinX = other.segMinX;
  const otherMaxX = other.segMaxX;
  const otherMinY = other.segMinY;
  const otherMaxY = other.segMaxY;
  const segGrid = other.segGrid;
  const stamp = other.segStamp;
  let token = other.segToken;
  for (let si = 0; si < starts.length; si += 1) {
    if (token === 0x7fffffff) {
      stamp.fill(0);
      token = 1;
    } else {
      token += 1;
    }
    const a = selfPoints[starts[si]];
    const b = selfPoints[starts[si] + 1];
    const minX = self.segMinX[si];
    const maxX = self.segMaxX[si];
    const minY = self.segMinY[si];
    const maxY = self.segMaxY[si];
    if (maxX < bounds.left || minX > bounds.right || maxY < bounds.top || minY > bounds.bottom) continue;
    const cx0 = Math.floor(minX / CLASH_SEG_CELL);
    const cx1 = Math.floor(maxX / CLASH_SEG_CELL);
    const cy0 = Math.floor(minY / CLASH_SEG_CELL);
    const cy1 = Math.floor(maxY / CLASH_SEG_CELL);
    for (let cx = cx0; cx <= cx1; cx += 1) {
      const column = segGrid.get(cx);
      if (column === undefined) continue;
      for (let cy = cy0; cy <= cy1; cy += 1) {
        const bucket = column.get(cy);
        if (bucket === undefined) continue;
        for (let bi = 0; bi < bucket.length; bi += 1) {
          const oi = bucket[bi];
          if (stamp[oi] === token) continue;
          stamp[oi] = token;
          if (otherMaxX[oi] < minX || otherMinX[oi] > maxX
            || otherMaxY[oi] < minY || otherMinY[oi] > maxY) continue;
          const c = otherPoints[otherStarts[oi]];
          const d = otherPoints[otherStarts[oi] + 1];
          if (!properCross(a, b, c, d)) continue;
          const mx = (a.x + b.x + c.x + d.x) / 4;
          const my = (a.y + b.y + c.y + d.y) / 4;
          if (shared !== null && nearSharedPoint(mx, my, shared)) continue;
          penalty += CLASH_CROSS;
        }
      }
    }
  }
  other.segToken = token;
  return penalty;
}

function clashPenalty(segments, planned, routeProfiles = null, candidateProfiles = null, base = 0, limit = Infinity) {
  if (!segments || segments.length === 0) return 0;
  if (!planned || planned.length === 0) return 0;
  let self = candidateProfiles === null ? undefined : candidateProfiles.get(segments);
  if (self === undefined) {
    self = makeClashProfile(segments);
    if (candidateProfiles !== null) candidateProfiles.set(segments, self);
  }
  if (ensureClashPoints(self) < 2) return 0;
  ensureClashSegments(self);
  const box = self.bounds;
  const selfEnds = self.ends;
  let penalty = 0;
  for (const other of planned) {
    if (!other.segments || other.segments.length === 0) continue;
    let otherProfile = routeProfiles === null ? undefined : routeProfiles.get(other);
    if (otherProfile === undefined) {
      otherProfile = makeClashProfile(other.segments);
      if (routeProfiles !== null) routeProfiles.set(other, otherProfile);
    }
    const otherBox = otherProfile.bounds;
    if (otherBox.right < box.left || otherBox.left > box.right) continue;
    if (otherBox.bottom < box.top || otherBox.top > box.bottom) continue;
    if (ensureClashPoints(otherProfile) < 2) continue;
    let shared = null;
    for (const p of selfEnds) {
      for (const q of otherProfile.ends) {
        if (Math.hypot(p.x - q.x, p.y - q.y) < 0.5) {
          if (shared === null) shared = [];
          shared.push(p);
        }
      }
    }
    ensureClashIndex(otherProfile);
    penalty += clashWithProfile(self, otherProfile, shared);
    // A zero-penalty candidate is never rejected on cost here, however
    // expensive; the DETOUR_BUDGET trade-off belongs to the caller. Only after
    // a positive penalty is base + penalty a safe early rejection test.
    if (penalty > 0 && base + penalty >= limit) return Infinity;
  }
  return penalty;
}

/** Per-edge scorer: candidate samples and penalties are memoized by array. */
function createClashScorer(planned, routeProfiles = new WeakMap()) {
  const candidateProfiles = new WeakMap();
  const scores = new WeakMap();
  return (segments, base = 0, limit = Infinity) => {
    const cached = scores.get(segments);
    if (cached !== undefined) return cached;
    const score = clashPenalty(segments, planned, routeProfiles, candidateProfiles, base, limit);
    if (score !== Infinity) scores.set(segments, score);
    return score;
  };
}

function routeHitsOwn(segments, spec) {
  const points = sampleRoute(segments, ROUTE_STEP);
  const module = spec.module;
  const variable = spec.variable;
  for (const point of points) {
    if (point.x > module.x + 1 && point.x < module.x + module.w - 1
      && point.y > module.y + 1 && point.y < module.y + module.h - 1) return true;
    if (point.x > variable.x + 1 && point.x < variable.x + variable.w - 1
      && point.y > variable.y + 1 && point.y < variable.y + variable.h - 1) return true;
  }
  return false;
}

function insideBoxBy(point, box, inset) {
  return point.x > box.x + inset && point.x < box.x + box.w - inset
    && point.y > box.y + inset && point.y < box.y + box.h - inset;
}

function routeEntersBoxes(segments, blockers) {
  for (const point of sampleRoute(segments, ROUTE_STEP)) {
    for (const text of blockers.texts) if (insideBoxBy(point, text, 0.02)) return true;
    for (const module of blockers.modules) if (insideBoxBy(point, module, 0.02)) return true;
    for (const variable of blockers.variables) if (insideBoxBy(point, variable, 0.02)) return true;
  }
  return false;
}

function candidateBaseScore(segments) {
  let bends = 0;
  for (const segment of segments) {
    if (segment.type === "cubic") bends += 1;
  }
  return routeLength(segments) + bends * GRID_BEND_COST;
}


/**
 * Whether a local straight/S candidate shares a horizontal collinear run
 * longer than the natural 8px lead at a shared endpoint. Local candidates only
 * have rightward horizontal leads (near-horizontal direct lines stay out of
 * this check, as before); the other wire may run either direction. A short
 * shared lead is ordinary fan-out; anything longer would stack wires on the
 * same line.
 */
function sharesLongParallelRun(segments, planned) {
  for (const other of planned) {
    if (!other || !Array.isArray(other.segments)) continue;
    for (const a of segments) {
      if (a.type !== "line" || Math.abs(a.p1.y - a.p0.y) > 1e-6) continue;
      for (const b of other.segments) {
        if (b.type !== "line"
          || Math.abs(b.p1.y - b.p0.y) > 1e-6
          || Math.abs(a.p0.y - b.p0.y) > PARALLEL_TOLERANCE) continue;
        const overlap = Math.min(Math.max(a.p0.x, a.p1.x), Math.max(b.p0.x, b.p1.x))
          - Math.max(Math.min(a.p0.x, a.p1.x), Math.min(b.p0.x, b.p1.x));
        if (overlap > PARALLEL_RUN_LIMIT + 1e-6) return true;
      }
    }
  }
  return false;
}

/**
 * Last-resort short local grid for an extremely tight arrow port. A compact
 * 16-18px final lead keeps tip (9) and wings (15) on the segment with endpoints
 * fixed and the 2px corner yielded, so a hard 24/26px lead that would enter a
 * neighbouring box can thread the gap. The relaxed grid already rejects box
 * entry; also keep own-box and the graph-wide detour bound. The fallback caller
 * accepts an occasional crossing (painted as a bridge) rather than a box-crossing
 * thousand-px loop. Global lane separation is a separate pass integrated later.
 */
function compactArrowGrid(start, end, leads, startDistance, blockers, spec, endpointDistance) {
  if (spec.fromVariable !== true) return null;
  const compactLeads = { ...leads, startDistance, endDistance: COMPACT_PORT_APPROACH };
  const grid = gridRouteFor(start, end, compactLeads, blockers, [spec.module, spec.variable], true);
  if (grid === null || routeHitsOwn(grid, spec) || routeEntersBoxes(grid, blockers)) return null;
  if (routeLength(grid) > endpointDistance * EXTREME_DETOUR_RATIO + EXTREME_DETOUR_PAD) return null;
  return grid;
}

/** Route one edge: straight or soft S first, then bounded channel routes. */
function routeForEdge(spec, obstacles, channels, planned = [], routeProfiles) {
  const { variable, port, fromVariable } = spec;
  const clashOf = createClashScorer(planned, routeProfiles);
  const anchor = chipAnchor(variable, port);
  // Path direction: variable -> module for inputs, module -> variable for outputs.
  const start = fromVariable ? anchor : port;
  const end = fromVariable ? port : anchor;
  const blockers = {
    texts: obstacles.texts,
    modules: obstacles.modules.filter((module) => module.name !== spec.module.name),
    variables: obstacles.variables.filter((candidate) => candidate.name !== spec.variable.name),
    ports: obstacles.ports.filter((candidate) => !(
      candidate.module === spec.module.name
      && candidate.kind === spec.side
      && candidate.index === spec.index
      && !candidate.append
    )),
  };
  const cleanCurve = (segments) => routeLength(segments) <= CURVE_SCAN_LIMIT
    && !routeBlocked(segments, blockers) && !routeHitsOwn(segments, spec);

  // 1. Horizontal straight line, or one gentle S with horizontal tangents.
  //    Only the arrow (input port) end is pinned to 24px; the variable end and
  //    the non-arrow module output end use short natural leads, so the cubic
  //    gets the rest of the gap as arc width.
  const startLead = fromVariable ? VARIABLE_LEAD : MODULE_OUTPUT_LEAD;
  const endLead = fromVariable ? PORT_APPROACH : VARIABLE_LEAD;
  const straightMin = fromVariable ? PORT_APPROACH : Math.max(startLead, endLead);
  const dx = end.x - start.x;
  let smooth = null;
  if (Math.abs(end.y - start.y) < 0.6 && dx >= straightMin - 1e-6) {
    smooth = [lineSeg(start, end)];
  } else if (dx >= startLead + endLead + MIN_CURVE_SPAN) {
    smooth = smoothRoute(start, end, startLead, endLead);
  }
  let smoothBest = null;
  let smoothBestScore = Infinity;
  if (smooth !== null && cleanCurve(smooth)) {
    const smoothClash = clashOf(smooth);
    if (smoothClash <= 0) {
      return smooth;
    }
    const smoothScore = candidateBaseScore(smooth) + smoothClash;
    if (smoothScore < smoothBestScore - 1e-9) {
      smoothBest = smooth;
      smoothBestScore = smoothScore;
    }
  }

  // 2. Bounded orthogonal routes: shared free bands remain the simplest
  //    option; the local grid search covers staggered obstacles that leave
  //    no global corridor. Choose by bends plus clashes with planned routes.
  //    A clean fast route with no clash skips the grid search entirely.
  const leads = leadDirections(start, end, fromVariable, variable, port);
  const candidates = busCandidates(spec, start, end, fromVariable, channels, 3, leads);
  let best = null;
  let bestScore = Infinity;
  let safeBus = null;
  let safeBusScore = Infinity;
  for (const candidate of candidates) {
    if (orthoBlocked(candidate, blockers) || routeHitsOwn(candidate, spec)) continue;
    const base = candidateBaseScore(candidate);
    if (safeBus !== null && base >= safeBusScore) continue;
    const clash = clashOf(candidate, base, safeBus === null ? bestScore - 1e-9 : 0);
    const score = base + clash;
    if (best === null || score < bestScore - 1e-9) {
      best = candidate;
      bestScore = score;
    }
    if (clash <= 0 && (safeBus === null || score < safeBusScore)) {
      safeBus = candidate;
      safeBusScore = score;
    }
  }
  // Zero-clash bus and grid routes are measured against DETOUR_BUDGET times
  // the clean local score; a missing local route keeps the old detour path.
  // The grid keeps its inclusive 1e-9 tie window; the bus keeps the strict cut.
  const detourBudget = (slack = 0) => DETOUR_BUDGET * smoothBestScore + slack;
  if (safeBus !== null) {
    if (smoothBest !== null && safeBusScore > detourBudget()
      && !sharesLongParallelRun(smoothBest, planned)) {
      return smoothBest;
    }
    // Bounded local rescue for an extreme graph-wide bus. With no clean local
    // S (smoothBest === null) the detour budget above is open-ended, so a
    // zero-clash top/bottom bus can return before the bounded local grid and
    // replace a short clear rail with a graph-spanning loop. Spend one local
    // grid search only on this bad edge; keep the bus unless the rescue is
    // clear of boxes/own-port and is itself inside the same non-detour length
    // bound. Ordinary edges and the clash-free-bus beats a cheap crossing
    // contract are unchanged.
    if (smoothBest === null) {
      const busLength = routeLength(safeBus);
      const endpointDistance = Math.hypot(end.x - start.x, end.y - start.y);
      const extremeLimit = endpointDistance * EXTREME_DETOUR_RATIO + EXTREME_DETOUR_PAD;
      if (busLength > extremeLimit) {
        // Strict local grid. Geometric clearance (no box/own/port hit) is
        // enough: an occasional crossing (clash>0) is drawn as a bridge and
        // must not preserve a graph-wide bus.
        const rescueGrid = gridRouteFor(start, end, leads, blockers, [spec.module, spec.variable], false);
        if (rescueGrid !== null
          && !orthoBlocked(rescueGrid, blockers)
          && !routeHitsOwn(rescueGrid, spec)
          && routeLength(rescueGrid) <= extremeLimit) {
          return rescueGrid;
        }
        // Strict infeasible (null/blocked/own/over-long): zero-pad relaxed
        // grid; accept when it enters no node or own box even with a small
        // clash.
        const relaxedRescue = gridRouteFor(start, end, leads, blockers, [spec.module, spec.variable], true);
        if (relaxedRescue !== null
          && !routeHitsOwn(relaxedRescue, spec)
          && !routeEntersBoxes(relaxedRescue, blockers)
          && routeLength(relaxedRescue) <= extremeLimit) {
          return relaxedRescue;
        }
      }
    }
    return safeBus;
  }
  if (smoothBest !== null && (best === null || smoothBestScore < bestScore - 1e-9)) {
    best = smoothBest;
    bestScore = smoothBestScore;
  }
  const grid = gridRouteFor(start, end, leads, blockers, [spec.module, spec.variable]);
  if (grid !== null) {
    candidates.push(grid);
    if (!orthoBlocked(grid, blockers) && !routeHitsOwn(grid, spec)) {
      const clash = clashOf(grid);
      const score = candidateBaseScore(grid) + clash;
      if (clash <= 0 && (smoothBest === null
        || score <= detourBudget(1e-9)
        || sharesLongParallelRun(smoothBest, planned))) {
        return grid;
      }
      if (best === null || score < bestScore - 1e-9) {
        best = grid;
        bestScore = score;
      }
    }
  }
  if (best !== null) {
    return best;
  }



  // 3. A long, unblocked soft S (only reached when every channel failed).
  if (smooth !== null && !routeBlocked(smooth, blockers) && !routeHitsOwn(smooth, spec)) {
    return smooth;
  }
  // 4. No clean candidate. First try the relaxed grid: boxes (including our own)
  //    are hard with zero padding, while small port dots may be grazed; touching
  //    a port is better than crossing a node. Otherwise score the pool by box
  //    collisions first, then port collisions, own-box hits and bends.
  const relaxedGrid = gridRouteFor(start, end, leads, blockers, [spec.module, spec.variable], true);
  if (relaxedGrid !== null && !routeHitsOwn(relaxedGrid, spec)) {
    return relaxedGrid;
  }
  // A close obstacle can leave a valid orthogonal path while the grid's corner
  // allowance puts its first/last point just inside a box. Retry only after the
  // strict and relaxed grids fail, removing that allowance from both endpoints
  // while retaining their normal 24/8/10px lead lengths.
  const shortenedLeads = {
    ...leads,
    startDistance: startLead,
    endDistance: endLead,
  };
  const shortenedGrid = gridRouteFor(start, end, shortenedLeads, blockers, [spec.module, spec.variable], true);
  if (shortenedGrid !== null && !routeHitsOwn(shortenedGrid, spec)) {
    return shortenedGrid;
  }
  // All regular avoidance (straight/S, bus, strict/relaxed/shortened grids)
  // failed. Last short-local attempt before the graph-wide widened fallback:
  // a compact 16-18px arrow lead threads an extremely tight port gap without
  // entering the neighbouring box; an occasional crossing is left as a bridge.
  if (fromVariable === true) {
    const compactFallback = compactArrowGrid(start, end, leads, startLead, blockers, spec, Math.hypot(end.x - start.x, end.y - start.y));
    if (compactFallback !== null) return compactFallback;
  }
  const widened = busCandidates(spec, start, end, fromVariable, channels, 8, leads);
  let fallback = null;
  let fallbackPenalty = Infinity;
  let fallbackScore = Infinity;
  const noPorts = { texts: blockers.texts, modules: blockers.modules, variables: blockers.variables, ports: [] };
  const onlyPorts = { texts: [], modules: [], variables: [], ports: blockers.ports };
  for (const candidate of [...candidates, ...widened]) {
    const selfHit = routeHitsOwn(candidate, spec) ? 1000000 : 0;
    const boxPenalty = routePenalty(candidate, noPorts) * 1000;
    // Box collisions alone already lose; the port and self-hit terms are
    // non-negative, so the remaining scoring cannot change the winner.
    if (boxPenalty > fallbackPenalty + 1e-9) {
      continue;
    }
    const portPenalty = routePenalty(candidate, onlyPorts);
    const penalty = boxPenalty + portPenalty + selfHit;
    // A strictly worse collision count can never win; skip its expensive clash
    // score. The strict tie window below is unchanged, so equal-penalty
    // candidates are still ordered by bends plus clashes.
    if (penalty > fallbackPenalty + 1e-9) {
      continue;
    }
    const score = candidateBaseScore(candidate) + clashOf(candidate);
    if (penalty < fallbackPenalty - 1e-9
      || (Math.abs(penalty - fallbackPenalty) <= 1e-9 && score < fallbackScore - 1e-9)) {
      fallback = candidate;
      fallbackPenalty = penalty;
      fallbackScore = score;
    }
  }

  if (fallback !== null) {
    return fallback;
  }
  const direct = [lineSeg(start, end)];
  return routeBlocked(direct, blockers) ? [] : direct;
}

/**
 * Candidate orthogonal routes for a blocked/back edge. Both leads are vertical
 * channel moves hidden behind a rounded corner; `LEAD` keeps the visible
 * horizontal tail at least PORT_APPROACH long.
 */
function busCandidates(spec, start, end, fromVariable, channels, channelLimit = 3, leadInfo = null) {
  if (channels.bands.length === 0) {
    return [];
  }
  const forward = end.x >= start.x;
  // Input edges enter their port from the left; output edges leave their port
  // to the right; chip leads leave/arrive on the chip side facing the port.
  const startLead = leadInfo ? leadInfo.start : (fromVariable ? (forward ? 1 : -1) : 1);
  const endLead = leadInfo ? leadInfo.end : (fromVariable ? 1 : (forward ? 1 : -1));
  const sourceXs = pickChannelXs(channels.bands, start.x, startLead, channelLimit);
  const targetXs = pickChannelXs(channels.bands, end.x, -endLead, channelLimit);
  const candidates = [];
  const seen = new Set();
  const add = (segments) => {
    const key = segments.map((segment) => `${segment.type}:${round(segment.p0.x)},${round(segment.p0.y)}>${round(segment.p1.x ?? segment.p3.x)},${round(segment.p1.y ?? segment.p3.y)}`).join("|");
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    candidates.push(segments);
  };

  // Z route: both leads meet one free vertical band. Not used when there is
  // no vertical travel to make (a same-y back edge must loop around).
  if (Math.abs(end.y - start.y) > 0.6) {
    for (const xSrc of sourceXs) {
      const fitsTarget = endLead === 1
        ? xSrc <= end.x - LEAD + 1e-6
        : xSrc >= end.x + LEAD - 1e-6;
      if (!fitsTarget) {
        continue;
      }
      add(orthoRoute([
        start,
        { x: xSrc, y: start.y },
        { x: xSrc, y: end.y },
        end,
      ]));
    }
  }

  for (const xSrc of sourceXs) {
    for (const xTgt of targetXs) {
      for (const busY of [channels.top, channels.bottom]) {
        if (Math.abs(xSrc - xTgt) < 0.01) {
          // A U-turn at the bus would fold onto itself; use the Z form.
          if (Math.abs(end.y - start.y) > 0.6) {
            add(orthoRoute([
              start,
              { x: xSrc, y: start.y },
              { x: xSrc, y: end.y },
              end,
            ]));
          }
          continue;
        }
        add(orthoRoute([
          start,
          { x: xSrc, y: start.y },
          { x: xSrc, y: busY },
          { x: xTgt, y: busY },
          { x: xTgt, y: end.y },
          end,
        ]));
      }
    }
  }
  return candidates;
}

/** Nearest usable x positions inside free vertical bands on one side of `origin`. */
function pickChannelXs(bands, origin, direction, limit) {
  const wanted = origin + direction * LEAD;
  const picks = [];
  for (const [low, high] of bands) {
    const start = low + BAND_EDGE_INSET;
    const finish = high - BAND_EDGE_INSET;
    if (finish <= start) {
      continue;
    }
    if (direction > 0) {
      if (finish < wanted) {
        continue;
      }
      picks.push(Math.max(start, wanted));
    } else {
      if (start > wanted) {
        continue;
      }
      picks.push(Math.min(finish, wanted));
    }
  }
  picks.sort((left, right) => Math.abs(left - origin) - Math.abs(right - origin) || left - right);
  const unique = [];
  for (const value of picks) {
    if (unique.every((existing) => Math.abs(existing - value) > 0.01)) {
      unique.push(value);
    }
  }
  return unique.slice(0, limit);
}

/** One gentle S between two anchors, with horizontal leads sized per endpoint. */
function smoothRoute(start, end, startLead, endLead) {
  const x1 = start.x + startLead;
  const x2 = end.x - endLead;
  const mid = (x1 + x2) / 2;
  return [
    lineSeg(start, { x: x1, y: start.y }),
    cubicSeg(
      { x: x1, y: start.y },
      { x: mid, y: start.y },
      { x: mid, y: end.y },
      { x: x2, y: end.y },
    ),
    lineSeg({ x: x2, y: end.y }, end),
  ];
}

/** The chip edge midpoint facing the port: right edge normally, left when the port is left. */
function chipAnchor(variable, port) {
  const right = port.x >= variable.x + variable.w / 2;
  return {
    x: right ? variable.x + variable.w : variable.x,
    y: variable.y + variable.h / 2,
  };
}

// --- channels -------------------------------------------------------------

/** Axis-aligned boxes for every mark a route should keep clear of. */
function obstacleBoxes(obstacles) {
  const boxes = [];
  for (const text of obstacles.texts) {
    boxes.push({ x: text.x, y: text.y, w: text.w, h: text.h });
  }
  for (const module of obstacles.modules) {
    boxes.push({ x: module.x, y: module.y, w: module.w, h: module.h });
  }
  for (const variable of obstacles.variables) {
    boxes.push({ x: variable.x, y: variable.y, w: variable.w, h: variable.h });
  }
  for (const port of obstacles.ports) {
    boxes.push({ x: port.x - port.r, y: port.y - port.r, w: 2 * port.r, h: 2 * port.r });
  }
  return boxes;
}

/** Merge box x-ranges so free gaps can host a vertical channel. */
function obstacleIntervals(boxes, margin) {
  const intervals = boxes
    .map((box) => [box.x - margin, box.x + box.w + margin])
    .sort((left, right) => left[0] - right[0]);
  const merged = [];
  for (const [start, end] of intervals) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) {
      last[1] = Math.max(last[1], end);
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

/** Gaps between merged obstacle intervals within [min, max]. */
function freeBands(intervals, min, max) {
  const bands = [];
  let cursor = min;
  for (const [start, end] of intervals) {
    if (start > cursor) {
      const high = Math.min(start, max);
      if (high - cursor > 0.01) {
        bands.push([cursor, high]);
      }
    }
    cursor = Math.max(cursor, end);
    if (cursor >= max) {
      break;
    }
  }
  if (max > cursor + 0.01) {
    bands.push([cursor, max]);
  }
  return bands;
}

// --- route shapes ---------------------------------------------------------

/** A Manhattan path with rounded corners, returned as line/cubic segments. */
function orthoRoute(points, radius = ROUTE_CORNER) {
  const clean = [points[0]];
  for (let index = 1; index < points.length; index += 1) {
    const previous = clean[clean.length - 1];
    const point = points[index];
    if (Math.abs(point.x - previous.x) < 0.01 && Math.abs(point.y - previous.y) < 0.01) {
      continue;
    }
    // Drop a collinear midpoint so a straight run stays one segment.
    if (clean.length >= 2) {
      const before = clean[clean.length - 2];
      const sameX = Math.abs(before.x - previous.x) < 0.01 && Math.abs(previous.x - point.x) < 0.01;
      const sameY = Math.abs(before.y - previous.y) < 0.01 && Math.abs(previous.y - point.y) < 0.01;
      if (sameX || sameY) {
        clean[clean.length - 1] = point;
        continue;
      }
    }
    clean.push(point);
  }
  const segments = [];
  let cursor = clean[0];
  for (let index = 1; index < clean.length - 1; index += 1) {
    const corner = clean[index];
    const previous = clean[index - 1];
    const next = clean[index + 1];
    const inLength = Math.hypot(corner.x - previous.x, corner.y - previous.y);
    const outLength = Math.hypot(next.x - corner.x, next.y - corner.y);
    const bend = Math.min(radius, inLength / 2, outLength / 2);
    const inUnit = { x: (corner.x - previous.x) / inLength, y: (corner.y - previous.y) / inLength };
    const outUnit = { x: (next.x - corner.x) / outLength, y: (next.y - corner.y) / outLength };
    const start = { x: corner.x - inUnit.x * bend, y: corner.y - inUnit.y * bend };
    const end = { x: corner.x + outUnit.x * bend, y: corner.y + outUnit.y * bend };
    if (Math.hypot(start.x - cursor.x, start.y - cursor.y) > 0.01) {
      segments.push(lineSeg(cursor, start));
    }
    segments.push(quadToCubic(start, corner, end));
    cursor = end;
  }
  const last = clean[clean.length - 1];
  if (Math.hypot(last.x - cursor.x, last.y - cursor.y) > 0.01) {
    segments.push(lineSeg(cursor, last));
  }
  return segments;
}

/** SVG path data for a list of line/cubic segments. */
export function edgePathData(segments) {
  const start = segments[0].p0;
  let d = `M ${round(start.x)} ${round(start.y)}`;
  for (const segment of segments) {
    if (segment.type === "line") {
      d += ` L ${round(segment.p1.x)} ${round(segment.p1.y)}`;
    } else {
      d += ` C ${round(segment.p1.x)} ${round(segment.p1.y)} ${round(segment.p2.x)} ${round(segment.p2.y)} ${round(segment.p3.x)} ${round(segment.p3.y)}`;
    }
  }
  return d;
}

/** Sample a route at a fixed step; used by tests and geometry checks. */
export function sampleRoute(segments, step = 2) {
  const points = [];
  for (const segment of segments) {
    if (segment.type === "line") {
      const length = Math.hypot(segment.p1.x - segment.p0.x, segment.p1.y - segment.p0.y);
      const steps = Math.max(1, Math.ceil(length / step));
      for (let index = 0; index <= steps; index += 1) {
        const t = index / steps;
        points.push({
          x: segment.p0.x + (segment.p1.x - segment.p0.x) * t,
          y: segment.p0.y + (segment.p1.y - segment.p0.y) * t,
        });
      }
    } else {
      const { p0, p1, p2, p3 } = segment;
      const span = Math.hypot(p1.x - p0.x, p1.y - p0.y)
        + Math.hypot(p2.x - p1.x, p2.y - p1.y)
        + Math.hypot(p3.x - p2.x, p3.y - p2.y);
      const steps = Math.max(8, Math.ceil(span / step));
      for (let index = 0; index <= steps; index += 1) {
        const t = index / steps;
        const u = 1 - t;
        const a = u * u * u;
        const b = 3 * u * u * t;
        const c = 3 * u * t * t;
        const d = t * t * t;
        points.push({
          x: a * p0.x + b * p1.x + c * p2.x + d * p3.x,
          y: a * p0.y + b * p1.y + c * p2.y + d * p3.y,
        });
      }
    }
  }
  return points;
}

// --- collision checks -----------------------------------------------------

/** How many sampled route points land inside an obstacle; used only to rank fallbacks. */
function routePenalty(segments, blockers) {
  // Narrow to the whole route once; if nothing is nearby keep the fast exit.
  const nearAll = narrowBlockers(segments, blockers);
  if (isEmptyNear(nearAll)) {
    return 0;
  }
  let penalty = 0;
  for (const segment of segments) {
    const near = narrowBlockers([segment], nearAll);
    if (isEmptyNear(near)) {
      continue;
    }
    // Keep the original per-segment sampler: its endpoints and the duplicate
    // boundary point shared with the next segment are part of the count.
    for (const point of sampleRoute([segment], ROUTE_STEP)) {
      if (pointBlocked(point.x, point.y, near)) {
        penalty += 1;
      }
    }
  }
  return penalty;
}

/** Approximate length of a route from its control polygons (an upper bound). */
function routeLength(segments) {
  let length = 0;
  for (const segment of segments) {
    const { p0, p1, p2, p3 } = segment;
    if (segment.type === "cubic") {
      length += Math.hypot(p1.x - p0.x, p1.y - p0.y)
        + Math.hypot(p2.x - p1.x, p2.y - p1.y)
        + Math.hypot(p3.x - p2.x, p3.y - p2.y);
    } else {
      length += Math.hypot(p1.x - p0.x, p1.y - p0.y);
    }
  }
  return length;
}

/** Bounding box of a route's control polygon, widened by the routing margin. */
function routeBounds(segments) {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  const include = (point) => {
    if (point.x < left) left = point.x;
    if (point.x > right) right = point.x;
    if (point.y < top) top = point.y;
    if (point.y > bottom) bottom = point.y;
  };
  for (const segment of segments) {
    include(segment.p0);
    if (segment.type === "cubic") {
      include(segment.p1);
      include(segment.p2);
      include(segment.p3);
    } else {
      include(segment.p1);
    }
  }
  return {
    left: left - ROUTE_MARGIN,
    top: top - ROUTE_MARGIN,
    right: right + ROUTE_MARGIN,
    bottom: bottom + ROUTE_MARGIN,
  };
}

/** Narrow the blocker lists to obstacles near the route bounds. */
function narrowBlockers(segments, blockers) {
  const box = routeBounds(segments);
  const texts = blockers.texts.filter((text) => text.x < box.right && text.x + text.w > box.left
    && text.y < box.bottom && text.y + text.h > box.top);
  const modules = blockers.modules.filter((module) => module.x < box.right
    && module.x + module.w > box.left && module.y < box.bottom
    && module.y + module.h > box.top);
  const variables = blockers.variables.filter((variable) => variable.x < box.right
    && variable.x + variable.w > box.left && variable.y < box.bottom
    && variable.y + variable.h > box.top);
  const ports = blockers.ports.filter((port) => {
    const reach = port.r + ROUTE_MARGIN;
    return port.x + reach > box.left && port.x - reach < box.right
      && port.y + reach > box.top && port.y - reach < box.bottom;
  });
  return { texts, modules, variables, ports };
}

function isEmptyNear(near) {
  return near.texts.length === 0 && near.modules.length === 0
    && near.variables.length === 0 && near.ports.length === 0;
}

function pointBlocked(x, y, near) {
  for (const text of near.texts) {
    if (x > text.x - ROUTE_MARGIN && x < text.x + text.w + ROUTE_MARGIN
      && y > text.y - ROUTE_MARGIN && y < text.y + text.h + ROUTE_MARGIN) {
      return true;
    }
  }
  for (const module of near.modules) {
    if (x > module.x - ROUTE_MARGIN && x < module.x + module.w + ROUTE_MARGIN
      && y > module.y - ROUTE_MARGIN && y < module.y + module.h + ROUTE_MARGIN) {
      return true;
    }
  }
  for (const variable of near.variables) {
    if (x > variable.x - ROUTE_MARGIN && x < variable.x + variable.w + ROUTE_MARGIN
      && y > variable.y - ROUTE_MARGIN && y < variable.y + variable.h + ROUTE_MARGIN) {
      return true;
    }
  }
  for (const port of near.ports) {
    if (Math.hypot(x - port.x, y - port.y) < port.r + ROUTE_MARGIN) {
      return true;
    }
  }
  return false;
}

function cubicBlocked(segment, near) {
  const { p0, p1, p2, p3 } = segment;
  const span = Math.hypot(p1.x - p0.x, p1.y - p0.y)
    + Math.hypot(p2.x - p1.x, p2.y - p1.y)
    + Math.hypot(p3.x - p2.x, p3.y - p2.y);
  const steps = Math.max(8, Math.ceil(span / ROUTE_STEP));
  for (let index = 0; index <= steps; index += 1) {
    const t = index / steps;
    const u = 1 - t;
    const a = u * u * u;
    const b = 3 * u * u * t;
    const c = 3 * u * t * t;
    const d = t * t * t;
    if (pointBlocked(
      a * p0.x + b * p1.x + c * p2.x + d * p3.x,
      a * p0.y + b * p1.y + c * p2.y + d * p3.y,
      near,
    )) {
      return true;
    }
  }
  return false;
}

/** Whether a line segment enters an axis-aligned rectangle (Liang-Barsky). */
function segmentHitsRect(a, b, rect) {
  let t0 = 0;
  let t1 = 1;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const clip = (p, q) => {
    if (Math.abs(p) < 1e-9) {
      return q >= 0;
    }
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  return clip(-dx, a.x - rect.left)
    && clip(dx, rect.right - a.x)
    && clip(-dy, a.y - rect.top)
    && clip(dy, rect.bottom - a.y);
}

/** Whether a line segment enters a circle. */
function segmentHitsCircle(a, b, center, radius) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSquared = dx * dx + dy * dy;
  let t = 0;
  if (lengthSquared > 0) {
    t = Math.max(0, Math.min(1, ((center.x - a.x) * dx + (center.y - a.y) * dy) / lengthSquared));
  }
  const x = a.x + dx * t;
  const y = a.y + dy * t;
  return Math.hypot(x - center.x, y - center.y) < radius - 1e-6;
}

/**
 * Sampled check for short curves: obstacles are narrowed to the route bounds,
 * then the curve is walked at a fixed step and stops on the first collision.
 */
function routeBlocked(segments, blockers) {
  const near = narrowBlockers(segments, blockers);
  if (isEmptyNear(near)) {
    return false;
  }
  for (const segment of segments) {
    if (segment.type === "line") {
      const length = Math.hypot(segment.p1.x - segment.p0.x, segment.p1.y - segment.p0.y);
      const steps = Math.max(1, Math.ceil(length / ROUTE_STEP));
      for (let index = 0; index <= steps; index += 1) {
        const t = index / steps;
        if (pointBlocked(
          segment.p0.x + (segment.p1.x - segment.p0.x) * t,
          segment.p0.y + (segment.p1.y - segment.p0.y) * t,
          near,
        )) {
          return true;
        }
      }
    } else if (cubicBlocked(segment, near)) {
      return true;
    }
  }
  return false;
}

/**
 * Exact check for channel routes: straight segments are tested against the
 * narrowed obstacles in O(1) each, so a multi-column wire costs the same as a
 * short one; only the tiny rounded corners are sampled.
 */
function orthoBlocked(segments, blockers) {
  const near = narrowBlockers(segments, blockers);
  if (isEmptyNear(near)) {
    return false;
  }
  for (const segment of segments) {
    if (segment.type === "cubic") {
      if (cubicBlocked(segment, near)) {
        return true;
      }
      continue;
    }
    const a = segment.p0;
    const b = segment.p1;
    for (const text of near.texts) {
      if (segmentHitsRect(a, b, {
        left: text.x - ROUTE_MARGIN,
        top: text.y - ROUTE_MARGIN,
        right: text.x + text.w + ROUTE_MARGIN,
        bottom: text.y + text.h + ROUTE_MARGIN,
      })) {
        return true;
      }
    }
    for (const module of near.modules) {
      if (segmentHitsRect(a, b, {
        left: module.x - ROUTE_MARGIN,
        top: module.y - ROUTE_MARGIN,
        right: module.x + module.w + ROUTE_MARGIN,
        bottom: module.y + module.h + ROUTE_MARGIN,
      })) {
        return true;
      }
    }
    for (const variable of near.variables) {
      if (segmentHitsRect(a, b, {
        left: variable.x - ROUTE_MARGIN,
        top: variable.y - ROUTE_MARGIN,
        right: variable.x + variable.w + ROUTE_MARGIN,
        bottom: variable.y + variable.h + ROUTE_MARGIN,
      })) {
        return true;
      }
    }
    for (const port of near.ports) {
      if (segmentHitsCircle(a, b, port, port.r + ROUTE_MARGIN)) {
        return true;
      }
    }
  }
  return false;
}

// --- small helpers --------------------------------------------------------

function takePort(seen, name) {
  const index = seen.get(name) ?? 0;
  seen.set(name, index + 1);
  return index;
}

function lineSeg(p0, p1) {
  return { type: "line", p0, p1 };
}

function cubicSeg(p0, p1, p2, p3) {
  return { type: "cubic", p0, p1, p2, p3 };
}

/** Exact cubic form of a quadratic corner (start, control, end). */
function quadToCubic(p0, control, p1) {
  return cubicSeg(
    p0,
    { x: p0.x + (2 / 3) * (control.x - p0.x), y: p0.y + (2 / 3) * (control.y - p0.y) },
    { x: p1.x + (2 / 3) * (control.x - p1.x), y: p1.y + (2 / 3) * (control.y - p1.y) },
    p1,
  );
}

function round(value) {
  return Math.round(value * 10) / 10;
}
