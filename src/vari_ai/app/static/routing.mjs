/**
 * Pure geometry and routing for the VariAI editor graph.
 *
 * `planEdgeRoutes(layout, nodes, textBoxes)` turns a laid-out scope into SVG
 * path segments. Every edge keeps a horizontal 24px lead at both ends: at the
 * module port and at the variable chip edge facing it. Local links are one
 * straight horizontal line or one gentle S curve (horizontal tangents, x
 * monotonic); blocked or multi-column links use a bounded orthogonal channel
 * route over a free vertical band and the top/bottom bus. `portY` is the one
 * source of truth for port geometry. `arrowForRoute` derives the open chevron
 * drawn 4px outside an input port, on its horizontal lead. Subgraph edges bind
 * to the read-only boundary ports that `layoutScope` derives on the layout
 * entry. Nothing here touches the DOM, so `node --test` can check it.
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
const PORT_INSET = 16;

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
 * Route every edge of one scope. Returns one entry per drawable edge with its
 * port (`index`, `total`, `port` point) and `segments`; the shell paints the
 * segments as one `<path class="edge">`.
 */
export function planEdgeRoutes(layout, nodes, textBoxes) {
  const modules = new Map(layout.modules.map((module) => [module.name, module]));
  const variables = new Map(layout.variables.map((variable) => [variable.name, variable]));
  const inputTotals = new Map();
  const outputTotals = new Map();
  for (const edge of layout.edges) {
    if (edge.to.kind === "module") {
      inputTotals.set(edge.to.name, (inputTotals.get(edge.to.name) ?? 0) + 1);
    }
    if (edge.from.kind === "module") {
      outputTotals.set(edge.from.name, (outputTotals.get(edge.from.name) ?? 0) + 1);
    }
  }

  // A wire lands on the first declared port with its variable name: duplicate
  // inputs (for example two x inputs) are still two circles, so totals and
  // indices come from the declared port list rather than the deduplicated
  // edge list.
  const inputSeen = new Map();
  const outputSeen = new Map();
  const specs = [];
  for (const edge of layout.edges) {
    if (edge.from.kind === "variable" && edge.to.kind === "module") {
      const variable = variables.get(edge.from.name);
      const module = modules.get(edge.to.name);
      if (!variable || !module) {
        continue;
      }
      const declared = declaredPorts(module, nodes, "inputs");
      let index = declared.indexOf(edge.to.port);
      if (index < 0) {
        index = takePort(inputSeen, edge.to.name);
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
    } else if (edge.from.kind === "module" && edge.to.kind === "variable") {
      const module = modules.get(edge.from.name);
      const variable = variables.get(edge.to.name);
      if (!module || !variable) {
        continue;
      }
      const declared = declaredPorts(module, nodes, "outputs");
      let index = declared.indexOf(edge.from.port);
      if (index < 0) {
        index = takePort(outputSeen, edge.from.name);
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
    }
  }

  const obstacles = edgeObstacles(layout, nodes, textBoxes);
  const channels = routeChannels(obstacles);
  return specs.map((spec) => ({
    ...spec,
    segments: routeForEdge(spec, obstacles, channels),
  }));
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

/** Route one edge: straight or soft S first, then bounded channel routes. */
function routeForEdge(spec, obstacles, channels) {
  const { variable, port, fromVariable } = spec;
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
    && !routeBlocked(segments, blockers);

  // 1. Horizontal straight line, or one gentle S with horizontal tangents.
  //    Only the arrow (input port) end is pinned to 24px; the variable end and
  //    the non-arrow module output end use short natural leads, so the cubic
  //    gets the rest of the gap as arc width.
  const startLead = fromVariable ? VARIABLE_LEAD : MODULE_OUTPUT_LEAD;
  const endLead = fromVariable ? PORT_APPROACH : VARIABLE_LEAD;
  const straightMin = fromVariable ? PORT_APPROACH : Math.max(startLead, endLead);
  const dx = end.x - start.x;
  const smooth = [];
  if (Math.abs(end.y - start.y) < 0.6 && dx >= straightMin - 1e-6) {
    smooth.push([lineSeg(start, end)]);
  } else if (dx >= startLead + endLead + MIN_CURVE_SPAN) {
    smooth.push(smoothRoute(start, end, startLead, endLead));
  }
  for (const segments of smooth) {
    if (cleanCurve(segments)) {
      return segments;
    }
  }

  // 2. Bounded orthogonal routes: one shared free vertical band (a Z), or the
  //    top/bottom bus through two free bands. Cost does not depend on length.
  const candidates = busCandidates(spec, start, end, fromVariable, channels);
  let best = null;
  for (const candidate of candidates) {
    if (!orthoBlocked(candidate, blockers)) {
      if (best === null || routeLength(candidate) < routeLength(best) - 1e-6) {
        best = candidate;
      }
    }
  }
  if (best !== null) {
    return best;
  }

  // 3. A long, unblocked soft S (only reached when every channel failed).
  for (const segments of smooth) {
    if (!routeBlocked(segments, blockers)) {
      return segments;
    }
  }
  // 4. No clean candidate: never fall back to "shortest" blindly (that could
  //    cut straight through a node or chip). Widen the channel search, score
  //    every candidate by how many obstacle samples it hits, and keep the
  //    least-colliding route; length only breaks ties.
  const widened = busCandidates(spec, start, end, fromVariable, channels, 8);
  let fallback = null;
  let fallbackPenalty = Infinity;
  let fallbackLength = Infinity;
  for (const candidate of [...candidates, ...widened]) {
    const penalty = routePenalty(candidate, blockers);
    const length = routeLength(candidate);
    if (penalty < fallbackPenalty - 1e-9
      || (Math.abs(penalty - fallbackPenalty) <= 1e-9 && length < fallbackLength)) {
      fallback = candidate;
      fallbackPenalty = penalty;
      fallbackLength = length;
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
function busCandidates(spec, start, end, fromVariable, channels, channelLimit = 3) {
  if (channels.bands.length === 0) {
    return [];
  }
  const forward = end.x >= start.x;
  // Input edges enter their port from the left; output edges leave their port
  // to the right; chip leads leave/arrive on the chip side facing the port.
  const startLead = fromVariable ? (forward ? 1 : -1) : 1;
  const endLead = fromVariable ? 1 : (forward ? 1 : -1);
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
  const near = narrowBlockers(segments, blockers);
  if (isEmptyNear(near)) {
    return 0;
  }
  let penalty = 0;
  for (const point of sampleRoute(segments, ROUTE_STEP)) {
    if (pointBlocked(point.x, point.y, near)) {
      penalty += 1;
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
