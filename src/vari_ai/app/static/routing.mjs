/**
 * Pure geometry and routing for the VariAI editor graph.
 *
 * `planEdgeRoutes(layout, nodes, textBoxes)` turns a laid-out scope into SVG
 * path segments: short connections get gentle curves, long or blocked
 * connections use bounded-cost orthogonal channels that avoid labels, boxes,
 * circles and ports. Exact segment tests keep long channel routes cheap; only
 * short curves are sampled. `orderedPorts` and `graphSignature` describe the
 * drawn state so the shell can skip repaints that only move the selection.
 * `arrowForRoute` derives the small direction arrow drawn just outside an
 * input port; subgraph edges bind to the read-only boundary ports that
 * `layoutScope` derives on the layout entry.
 * Nothing here touches the DOM, so `node --test` can check the behaviour.
 */

export const VARIABLE_RADIUS = 12;
export const PORT_RADIUS = 6;
export const PORT_ADD_RADIUS = 7;

const ROUTE_MARGIN = 2;
const ROUTE_STEP = 1.5;
const ROUTE_CORNER = 10;
// Curves longer than this are never sampled: they take a channel route instead.
const CURVE_SCAN_LIMIT = 900;
const CHANNEL_GAP = 8;
const CHANNEL_MARGIN = 3;

// --- port geometry --------------------------------------------------------

/** Center of the 24px square a variable circle is drawn in. */
export function variableCenter(variable) {
  return { x: variable.x + VARIABLE_RADIUS, y: variable.y + VARIABLE_RADIUS };
}

/** Vertical center of port `index` out of `total` on a module edge. */
export function portY(box, index, total) {
  if (total <= 0) {
    return box.y + box.h / 2;
  }
  return box.y + (box.h * (index + 1)) / (total + 1);
}

/** The "+" hotspot sits at the side center when empty, below the ports otherwise. */
export function appendY(box, portCount) {
  return portCount === 0 ? box.y + box.h / 2 : portY(box, portCount, portCount);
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
 * Arrow polygon for an input edge, or null for an output edge.
 *
 * The arrow points along the final tangent of the route and stops 8px before
 * the port center (the port circle radius is 6, so every arrow point stays at
 * least 7px from the center). The route itself is never modified: segments
 * still end at the port center, so endpoints and port hit tests do not move.
 */
export function arrowForRoute(route) {
  if (!route || route.fromVariable !== true || !route.port) {
    return null;
  }
  const tangent = finalTangent(route.segments);
  const port = route.port;
  const tip = { x: port.x - tangent.x * 8, y: port.y - tangent.y * 8 };
  const base = { x: port.x - tangent.x * 18, y: port.y - tangent.y * 18 };
  const normal = { x: -tangent.y, y: tangent.x };
  const left = { x: base.x + normal.x * 4, y: base.y + normal.y * 4 };
  const right = { x: base.x - normal.x * 4, y: base.y - normal.y * 4 };
  const notch = { x: port.x - tangent.x * 15, y: port.y - tangent.y * 15 };
  return { tip, points: [tip, left, notch, right] };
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
    variables: layout.variables.map((variable) => {
      const center = variableCenter(variable);
      return { name: variable.name, x: center.x, y: center.y };
    }),
    ports,
  };
}

/** Shared channels for one repaint: obstacle boxes, free vertical gaps, top/bottom bus rows. */
function routeChannels(obstacles) {
  const boxes = obstacleBoxes(obstacles);
  if (boxes.length === 0) {
    return { boxes, gaps: [], top: 0, bottom: 0 };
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
  const gaps = freeGaps(obstacleIntervals(boxes, CHANNEL_MARGIN), minX - 40, maxX + 40);
  return { boxes, gaps, top: minY - CHANNEL_GAP, bottom: maxY + CHANNEL_GAP };
}

/** Route one edge: short curves first, channel routes for long or blocked wires. */
function routeForEdge(spec, obstacles, channels) {
  const center = variableCenter(spec.variable);
  const port = spec.port;
  const dx = port.x - center.x;
  const far = Math.hypot(port.x - center.x, port.y - center.y) > CURVE_SCAN_LIMIT;
  const blockers = {
    texts: obstacles.texts,
    modules: obstacles.modules.filter((module) => module.name !== spec.module.name),
    variables: obstacles.variables.filter((variable) => variable.name !== spec.variable.name),
    ports: obstacles.ports.filter((candidate) => !(
      candidate.module === spec.module.name
      && candidate.kind === spec.side
      && candidate.index === spec.index
      && !candidate.append
    )),
  };
  const clean = (candidate) => {
    if (candidate.exact) {
      return !orthoBlocked(candidate.segments, blockers);
    }
    if (routeLength(candidate.segments) > CURVE_SCAN_LIMIT) {
      return false;
    }
    return !routeBlocked(candidate.segments, blockers);
  };

  // 1. Direct curve: horizontal at the port, meeting the variable rim facing it.
  let direct = null;
  if (spec.fromVariable && dx > 24) {
    const rim = pointOnCircle(center, port, VARIABLE_RADIUS);
    const span = controlSpan(port.x - rim.x);
    direct = [cubicSeg(rim, { x: rim.x + span, y: rim.y }, { x: port.x - span, y: port.y }, port)];
  } else if (!spec.fromVariable && dx < -24) {
    const rim = pointOnCircle(center, port, VARIABLE_RADIUS);
    const span = controlSpan(rim.x - port.x);
    direct = [cubicSeg(port, { x: port.x + span, y: port.y }, { x: rim.x - span, y: rim.y }, rim)];
  }

  // 2. Loops around the left/right rim for ports beside the variable column.
  const ownTexts = obstacles.texts.filter((text) => text.owner === spec.variable.name);
  const left = leftLoopRoute(spec, center, port, ownTexts);
  const right = rightLoopRoute(spec, center, port);

  // 3. A long name reaching far left of the circle gets a squared loop around
  // the label rather than a curve that cuts across it.
  const ownLeft = Math.min(...ownTexts.map((text) => text.x), center.x - VARIABLE_RADIUS);
  let wide = null;
  if (ownLeft < center.x - VARIABLE_RADIUS - 12) {
    const rim = { x: center.x - VARIABLE_RADIUS, y: center.y };
    const channel = ownLeft - 10;
    wide = orthoRoute([
      rim,
      { x: channel, y: rim.y },
      { x: channel, y: port.y },
      port,
    ]);
  }

  // 4. Back edge: a writer's output reaching a variable to its left exits right,
  // climbs in a clear channel and comes back to the variable's right rim.
  const back = [];
  if (!spec.fromVariable && dx > 24) {
    const rim = { x: center.x + VARIABLE_RADIUS, y: center.y };
    for (const gap of [18, 34, 50, 66]) {
      const channel = port.x + gap;
      if (channel <= rim.x + 8) {
        continue;
      }
      back.push(orthoRoute([
        port,
        { x: channel, y: port.y },
        { x: channel, y: center.y },
        rim,
      ]));
    }
  }

  // 5. Orthogonal detours over/under the marks blocking a variable above/below
  // its input port, then a free channel beside the target.
  const detours = detourRoutes(spec, center, port, channels);
  let approach = null;
  if (spec.fromVariable && dx > 24) {
    const rim = { x: center.x + VARIABLE_RADIUS, y: center.y };
    const channel = port.x - 14;
    if (channel > rim.x + 10) {
      approach = orthoRoute([
        rim,
        { x: channel, y: center.y },
        { x: channel, y: port.y },
        port,
      ]);
    }
  }

  // 6. Bounded channel routes along a free bus row above/below the content.
  const bus = busRoutes(spec, center, port, channels).map((segments) => ({ segments, exact: true }));

  const curves = [];
  if (direct) {
    curves.push({ segments: direct, exact: false });
  }
  curves.push({ segments: left, exact: false });
  if (wide) {
    curves.push({ segments: wide, exact: true });
  }
  curves.push({ segments: right, exact: false });
  for (const route of back) {
    curves.push({ segments: route, exact: true });
  }
  for (const route of detours) {
    curves.push({ segments: route, exact: true });
  }
  if (approach) {
    curves.push({ segments: approach, exact: true });
  }

  // Far edges try the bus first; everything else keeps the local preference.
  const ordered = far ? [...bus, ...curves] : [...curves, ...bus];
  for (const candidate of ordered) {
    if (clean(candidate)) {
      return candidate.segments;
    }
  }
  // Only when every checked candidate collides: prefer a bounded orthogonal
  // route over an unchecked long curve.
  const fallback = ordered.find((candidate) => candidate.exact) ?? ordered[0];
  return fallback ? fallback.segments : [lineSeg(pointOnCircle(center, port, VARIABLE_RADIUS), port)];
}

/**
 * Channel routes along a free horizontal bus row and globally free vertical
 * channels: the cost is independent of wire length because the straight
 * segments are tested exactly instead of sampled.
 */
function busRoutes(spec, center, port, channels) {
  const gaps = channels.gaps;
  if (gaps.length === 0) {
    return [];
  }
  const buses = [channels.top, channels.bottom];
  const routes = [];
  if (spec.fromVariable) {
    const direction = port.x >= center.x ? 1 : -1;
    const rim = { x: center.x + direction * VARIABLE_RADIUS, y: center.y };
    const sourceGaps = gaps
      .filter((gap) => (direction > 0 ? gap > rim.x + 6 : gap < rim.x - 6))
      .sort((a, b) => Math.abs(a - rim.x) - Math.abs(b - rim.x))
      .slice(0, 2);
    const targetGaps = gaps
      .filter((gap) => gap < port.x - 6)
      .sort((a, b) => b - a)
      .slice(0, 2);
    for (const source of sourceGaps) {
      for (const target of targetGaps) {
        if (source === target) {
          routes.push(orthoRoute([
            rim,
            { x: source, y: rim.y },
            { x: source, y: port.y },
            port,
          ]));
          continue;
        }
        for (const busY of buses) {
          routes.push(orthoRoute([
            rim,
            { x: source, y: rim.y },
            { x: source, y: busY },
            { x: target, y: busY },
            { x: target, y: port.y },
            port,
          ]));
        }
      }
    }
  } else {
    const rim = { x: center.x - VARIABLE_RADIUS, y: center.y };
    const sourceGaps = gaps.filter((gap) => gap > port.x + 6).sort((a, b) => a - b).slice(0, 2);
    const targetGaps = gaps.filter((gap) => gap < rim.x - 6).sort((a, b) => b - a).slice(0, 2);
    for (const source of sourceGaps) {
      for (const target of targetGaps) {
        if (source === target) {
          routes.push(orthoRoute([
            port,
            { x: source, y: port.y },
            { x: source, y: rim.y },
            rim,
          ]));
          continue;
        }
        for (const busY of buses) {
          routes.push(orthoRoute([
            port,
            { x: source, y: port.y },
            { x: source, y: busY },
            { x: target, y: busY },
            { x: target, y: rim.y },
            rim,
          ]));
        }
      }
    }
  }
  return routes.sort((left, right) => routeLength(left) - routeLength(right));
}

/**
 * Cubic that leaves the variable's left rim and enters an input port from the
 * left. A long name can reach past the circle, so the loop widens until it
 * clears the variable's own labels.
 */
function leftLoopRoute(spec, center, port, ownTexts) {
  const rim = { x: center.x - VARIABLE_RADIUS, y: center.y };
  let reach = spec.fromVariable ? 28 : 36;
  for (const text of ownTexts) {
    reach = Math.max(reach, (rim.x - (text.x - 8)) / 0.75);
  }
  if (spec.fromVariable) {
    return [cubicSeg(rim, { x: rim.x - reach, y: rim.y }, { x: port.x - reach, y: port.y }, port)];
  }
  return [cubicSeg(port, { x: port.x + reach, y: port.y }, { x: rim.x - reach, y: rim.y }, rim)];
}

/** Cubic that leaves the variable's right rim; used when the left side is blocked. */
function rightLoopRoute(spec, center, port) {
  const rim = { x: center.x + VARIABLE_RADIUS, y: center.y };
  const reach = spec.fromVariable ? 28 : 36;
  if (spec.fromVariable) {
    return [cubicSeg(rim, { x: rim.x + reach, y: rim.y }, { x: port.x - reach, y: port.y }, port)];
  }
  return [cubicSeg(port, { x: port.x + reach, y: port.y }, { x: rim.x + reach, y: rim.y }, rim)];
}

/**
 * Detour candidates for a variable well above or below its input port: leave
 * the rim to the right, climb in a free vertical gap between marks, run across
 * above (or below) the blocking marks, then drop beside the target module into
 * the port. Every gap midpoint is tried; the collision check decides.
 */
function detourRoutes(spec, center, port, channels) {
  if (!spec.fromVariable || port.x - center.x <= 24) {
    return [];
  }
  const below = center.y > port.y + 40;
  const above = center.y < port.y - 40;
  if (!below && !above) {
    return [];
  }
  const rim = { x: center.x + VARIABLE_RADIUS, y: center.y };
  const approach = port.x - 14;
  if (approach <= rim.x + 16) {
    return [];
  }
  const boxes = channels.boxes;
  const gaps = channels.gaps.filter((gap) => gap > rim.x + 8 && gap < approach - 6);
  const routes = [];
  for (const x1 of gaps) {
    const crossing = boxes.filter((box) => box.x < approach + 2 && box.x + box.w > x1 - 2);
    if (crossing.length === 0) {
      continue;
    }
    const channel = below
      ? Math.min(...crossing.map((box) => box.y)) - CHANNEL_GAP
      : Math.max(...crossing.map((box) => box.y + box.h)) + CHANNEL_GAP;
    if (below && channel >= Math.min(center.y, port.y) - CHANNEL_GAP) {
      continue;
    }
    if (above && channel <= Math.max(center.y, port.y) + CHANNEL_GAP) {
      continue;
    }
    routes.push(orthoRoute([
      rim,
      { x: x1, y: center.y },
      { x: x1, y: channel },
      { x: approach, y: channel },
      { x: approach, y: port.y },
      port,
    ]));
  }
  return routes;
}

// --- obstacle geometry ----------------------------------------------------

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
    boxes.push({
      x: variable.x - VARIABLE_RADIUS,
      y: variable.y - VARIABLE_RADIUS,
      w: 2 * VARIABLE_RADIUS,
      h: 2 * VARIABLE_RADIUS,
    });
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

/** Midpoints of gaps at least 16px wide inside [min, max]. */
function freeGaps(intervals, min, max) {
  const gaps = [];
  let cursor = min;
  for (const [start, end] of intervals) {
    if (start > cursor + 16) {
      gaps.push((cursor + start) / 2);
    }
    cursor = Math.max(cursor, end);
  }
  if (max > cursor + 16) {
    gaps.push((cursor + max) / 2);
  }
  return gaps;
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
  const variableReach = VARIABLE_RADIUS + ROUTE_MARGIN;
  const variables = blockers.variables.filter((variable) => variable.x + variableReach > box.left
    && variable.x - variableReach < box.right && variable.y + variableReach > box.top
    && variable.y - variableReach < box.bottom);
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
    if (Math.hypot(x - variable.x, y - variable.y) < VARIABLE_RADIUS + ROUTE_MARGIN) {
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
      if (segmentHitsCircle(a, b, variable, VARIABLE_RADIUS + ROUTE_MARGIN)) {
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

function pointOnCircle(center, toward, radius) {
  const dx = toward.x - center.x;
  const dy = toward.y - center.y;
  const length = Math.hypot(dx, dy);
  if (length === 0) {
    return { x: center.x, y: center.y };
  }
  return {
    x: center.x + (dx / length) * radius,
    y: center.y + (dy / length) * radius,
  };
}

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

/** How far a port's horizontal tangent reaches toward its source. */
function controlSpan(distance) {
  return Math.max(14, Math.min(36, Math.abs(distance) * 0.38));
}

function round(value) {
  return Math.round(value * 10) / 10;
}
