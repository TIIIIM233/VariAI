/**
 * Shared same-variable trunks for the routed canvas.
 *
 * `sharedTrunks(routes)` reports the straight stretches several routed
 * connections of one variable already travel along together, so the canvas can
 * paint that stretch once instead of stacking identical strokes, plus the real
 * branch points where a connection joins or leaves the trunk.
 *
 * Input is the final drawn route array (one entry per logical connection) with
 * `{ variable: { name }, segments }` and segments shaped as
 * `{ type: "line", p0, p1 }` or `{ type: "cubic", ... }` like routing.mjs
 * emits. The input is never mutated; only `variable.name`, `netIssue` and
 * `segments` are read.
 *
 * Output is `{ runs, dots }`:
 *   runs: [{ a: {x,y}, b: {x,y}, indices: number[] }]
 *   dots: [{ x, y, indices: number[] }]
 * `indices` are positions in the input array, ascending and deduplicated. A run
 * never names its variable: the UI can read it back as
 * `routes[run.indices[0]].variable.name`.
 *
 * Rules:
 * - A network is one variable name in one view. Identical geometry from two
 *   different variables is never merged (it lands in different buckets).
 * - Only routed, drawable connections count. A route carrying `netIssue`
 *   (pending, fixed or blocked) is ignored, and so are cubic, diagonal and
 *   zero-length pieces. Trunk intervals are therefore horizontal or vertical
 *   only, which is what the exact router and the manual elbow style emit;
 *   curves stay per-edge and the UI may deduplicate identical cubics itself.
 * - Coordinates snap to the 0.1 px drawing grid (the rounding routing.mjs
 *   applies to SVG output). Collinear pieces of one route are merged first
 *   (manual elbow style keeps flat bends as extra vertices), then an interval
 *   sweep per line finds every stretch covered by at least two distinct routes.
 *   Adjacent stretches with the same covering set (including a <= 0.1 px
 *   rounding seam) form one run; a change of covering set starts a new run, so a
 *   click on any point reports exactly the connections drawn there.
 * - A dot marks a real branch at either end of a run: the routes that leave
 *   there continue along at least two different geometries (one keeps along the
 *   line while another turns off, or two branches split apart, left or right).
 *   Routes that only start or end at that point, a common start or target and
 *   routes that follow the same bend (in either direction) produce no dot.
 *   `dot.indices` lists the routes whose shared coverage turns off there;
 *   pass-through trunk routes are reachable through the runs.
 *
 * Work is line-local: one bucket per (variable, axis, snapped coordinate) plus
 * one interval sweep and one continuation check per trunk end on that line, so
 * the graph is never compared route pair by route pair. Output order is
 * deterministic: runs by variable, axis, line coordinate and start; dots by x,
 * y and indices.
 *
 * @param {Array<object>|null|undefined} routes
 * @returns {{ runs: Array<{a: {x: number, y: number}, b: {x: number, y: number}, indices: number[]}>, dots: Array<{x: number, y: number, indices: number[]}> }}
 */
export function sharedTrunks(routes) {
  const runs = [];
  const dots = [];
  const buckets = collectBuckets(routes);
  for (const bucket of sortedBuckets(buckets)) {
    const intervals = mergedIntervals(bucket);
    const spans = sharedSpans(intervals);
    if (spans.length === 0) {
      continue;
    }
    const bucketRuns = [];
    mergeSpans(bucket, spans, bucketRuns);
    const checked = new Set();
    for (const run of bucketRuns) {
      runs.push(run);
      // Both ends can be the split point of a right-to-left shared run.
      for (const at of [run.lo, run.hi]) {
        if (checked.has(at)) {
          continue;
        }
        checked.add(at);
        forkDotAt(bucket, intervals, at, dots);
      }
    }
  }
  runs.sort(compareRuns);
  dots.sort(compareDots);
  return {
    runs: runs.map(runOutput),
    dots: dots.map((dot) => ({ x: dot.x, y: dot.y, indices: dot.indices })),
  };
}

/** Drawing grid of routing.mjs `round()`: SVG output is snapped to 0.1 px. */
const GRID = 10;

/** Largest seam absorbed when two shared stretches must read as one trunk. */
const SEAM = 0.1;
const SEAM_LIMIT = SEAM + 1e-9;

function snap(value) {
  const snapped = Math.round(value * GRID) / GRID;
  return snapped === 0 ? 0 : snapped;
}

function networkName(route) {
  const name = route.variable && route.variable.name;
  return typeof name === "string" && name.length > 0 ? name : null;
}

/** One horizontal or vertical piece of a line segment, or null when unusable. */
function straightPiece(segment, segIndex) {
  if (!segment || segment.type !== "line") {
    return null;
  }
  const p0 = segment.p0;
  const p1 = segment.p1;
  if (!p0 || !p1
    || !Number.isFinite(p0.x) || !Number.isFinite(p0.y)
    || !Number.isFinite(p1.x) || !Number.isFinite(p1.y)) {
    return null;
  }
  const x0 = snap(p0.x);
  const y0 = snap(p0.y);
  const x1 = snap(p1.x);
  const y1 = snap(p1.y);
  if (y0 === y1 && x0 !== x1) {
    return {
      axis: "h",
      at: y0,
      lo: Math.min(x0, x1),
      hi: Math.max(x0, x1),
      seg: segIndex,
      startIsLo: x0 < x1,
    };
  }
  if (x0 === x1 && y0 !== y1) {
    return {
      axis: "v",
      at: x0,
      lo: Math.min(y0, y1),
      hi: Math.max(y0, y1),
      seg: segIndex,
      startIsLo: y0 < y1,
    };
  }
  return null;
}

/** Bucket straight pieces by variable + axis + snapped line coordinate. */
function collectBuckets(routes) {
  const buckets = new Map();
  if (!Array.isArray(routes)) {
    return buckets;
  }
  for (let index = 0; index < routes.length; index += 1) {
    const route = routes[index];
    if (!route || route.netIssue || !Array.isArray(route.segments)) {
      continue;
    }
    const net = networkName(route);
    if (net === null) {
      continue;
    }
    for (let segIndex = 0; segIndex < route.segments.length; segIndex += 1) {
      const piece = straightPiece(route.segments[segIndex], segIndex);
      if (piece === null) {
        continue;
      }
      const key = JSON.stringify([net, piece.axis, piece.at]);
      let bucket = buckets.get(key);
      if (bucket === undefined) {
        bucket = {
          net,
          axis: piece.axis,
          at: piece.at,
          segments: new Map(),
          intervals: new Map(),
        };
        buckets.set(key, bucket);
      }
      if (!bucket.segments.has(index)) {
        bucket.segments.set(index, route.segments);
      }
      let intervals = bucket.intervals.get(index);
      if (intervals === undefined) {
        intervals = [];
        bucket.intervals.set(index, intervals);
      }
      intervals.push(piece);
    }
  }
  return buckets;
}

function sortedBuckets(buckets) {
  const list = [...buckets.values()];
  list.sort((a, b) => {
    if (a.net !== b.net) {
      return a.net < b.net ? -1 : 1;
    }
    if (a.axis !== b.axis) {
      return a.axis === "h" ? -1 : 1;
    }
    return a.at - b.at;
  });
  return list;
}

/** Merge each route's collinear pieces, keeping the boundary segment info. */
function mergedIntervals(bucket) {
  const merged = new Map();
  for (const [index, pieces] of bucket.intervals) {
    const sorted = pieces.slice().sort((a, b) => a.lo - b.lo || a.hi - b.hi);
    const list = [];
    let current = null;
    for (const piece of sorted) {
      if (current !== null && piece.lo <= current.hi + SEAM_LIMIT) {
        if (piece.hi > current.hi) {
          current.hi = piece.hi;
          current.hiSeg = piece.seg;
          current.hiAtP1 = piece.startIsLo;
        }
        continue;
      }
      current = {
        lo: piece.lo,
        hi: piece.hi,
        loSeg: piece.seg,
        loStartIsLo: piece.startIsLo,
        hiSeg: piece.seg,
        hiAtP1: piece.startIsLo,
      };
      list.push(current);
    }
    if (list.length > 0) {
      merged.set(index, list);
    }
  }
  return merged;
}

/** Sweep one line: every interval covered by at least two distinct routes. */
function sharedSpans(intervals) {
  const events = [];
  const routeIndices = [...intervals.keys()].sort((a, b) => a - b);
  for (const index of routeIndices) {
    for (const interval of intervals.get(index)) {
      events.push({ at: interval.lo, delta: 1, index });
      events.push({ at: interval.hi, delta: -1, index });
    }
  }
  events.sort((a, b) => a.at - b.at || a.delta - b.delta);
  const active = new Set();
  const spans = [];
  let previous = null;
  for (const event of events) {
    if (previous !== null && event.at > previous && active.size >= 2) {
      spans.push({ lo: previous, hi: event.at, indices: ascending(active) });
    }
    if (event.delta > 0) {
      active.add(event.index);
    } else {
      active.delete(event.index);
    }
    previous = event.at;
  }
  return spans;
}

/** Join touching spans with one covering set; a set change starts a new run. */
function mergeSpans(bucket, spans, bucketRuns) {
  let run = null;
  for (const span of spans) {
    if (run !== null
      && span.lo <= run.hi + SEAM_LIMIT
      && sameIndices(run.indices, span.indices)) {
      if (span.hi > run.hi) {
        run.hi = span.hi;
      }
      continue;
    }
    if (run !== null) {
      bucketRuns.push(run);
    }
    run = {
      net: bucket.net,
      axis: bucket.axis,
      at: bucket.at,
      lo: span.lo,
      hi: span.hi,
      indices: span.indices.slice(),
    };
  }
  if (run !== null) {
    bucketRuns.push(run);
  }
}

/**
 * Dot at a trunk end where the routes branch away differently. A route that
 * merely starts or ends there is not a branch, and common starts, common
 * targets and routes that all follow the same bend stay undotted.
 */
function forkDotAt(bucket, intervals, at, dots) {
  const signatures = new Set();
  const branches = [];
  for (const [index, list] of intervals) {
    let kind = null;
    let interval = null;
    for (const candidate of list) {
      if (candidate.lo > at) {
        break;
      }
      if (candidate.hi < at) {
        continue;
      }
      if (candidate.lo < at && candidate.hi > at) {
        kind = "through";
        break;
      }
      if (candidate.hi === at) {
        kind = "leaver";
        interval = candidate;
        break;
      }
      if (candidate.lo === at) {
        kind = "joiner";
        interval = candidate;
        break;
      }
    }
    if (kind === "through") {
      signatures.add("line");
      continue;
    }
    if (kind === null) {
      continue;
    }
    const signature = boundarySignature(bucket, index, interval, kind, at);
    if (signature === "end") {
      continue;
    }
    signatures.add(signature);
    branches.push(index);
  }
  if (signatures.size < 2) {
    return;
  }
  branches.sort((a, b) => a - b);
  dots.push(dotRecord(bucket, at, branches));
}

/** Signature of the route geometry directly after one trunk-end boundary. */
function boundarySignature(bucket, index, interval, kind, at) {
  const segments = bucket.segments.get(index);
  if (!Array.isArray(segments)) {
    return "end";
  }
  const forward = kind === "leaver" ? interval.hiAtP1 : !interval.loStartIsLo;
  const segIndex = kind === "leaver" ? interval.hiSeg : interval.loSeg;
  const neighbor = forward ? segments[segIndex + 1] : segments[segIndex - 1];
  if (!neighbor) {
    return "end";
  }
  const point = bucket.axis === "h" ? { x: at, y: bucket.at } : { x: bucket.at, y: at };
  return segmentSignature(neighbor, point, forward);
}

function segmentSignature(segment, point, forward) {
  if (segment.type === "cubic" || segment.p3 !== undefined) {
    return cubicSignature(segment);
  }
  const far = forward ? segment.p1 : segment.p0;
  if (!far || !Number.isFinite(far.x) || !Number.isFinite(far.y)) {
    return "end";
  }
  const dx = Math.sign(snap(far.x - point.x));
  const dy = Math.sign(snap(far.y - point.y));
  if (dx === 0 && dy === 0) {
    return "end";
  }
  return "line:" + dx + "," + dy;
}

/** Orientation-independent signature so a same bend counts as one path. */
function cubicSignature(segment) {
  const points = [segment.p0, segment.p1, segment.p2, segment.p3];
  for (const point of points) {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
      return "end";
    }
  }
  const snapped = points.map(snappedPoint);
  const ordered = comparePoints(snapped[3], snapped[0]) < 0
    ? [snapped[3], snapped[2], snapped[1], snapped[0]]
    : snapped;
  return "cubic:" + ordered.map((point) => point.x + "," + point.y).join(";");
}

function snappedPoint(point) {
  return { x: snap(point.x), y: snap(point.y) };
}

function comparePoints(a, b) {
  if (a.x !== b.x) {
    return a.x - b.x;
  }
  return a.y - b.y;
}

function dotRecord(bucket, at, indices) {
  return bucket.axis === "h"
    ? { x: at, y: bucket.at, indices }
    : { x: bucket.at, y: at, indices };
}

function runOutput(run) {
  return run.axis === "h"
    ? { a: { x: run.lo, y: run.at }, b: { x: run.hi, y: run.at }, indices: run.indices }
    : { a: { x: run.at, y: run.lo }, b: { x: run.at, y: run.hi }, indices: run.indices };
}

function compareRuns(a, b) {
  if (a.net !== b.net) {
    return a.net < b.net ? -1 : 1;
  }
  if (a.axis !== b.axis) {
    return a.axis === "h" ? -1 : 1;
  }
  if (a.at !== b.at) {
    return a.at - b.at;
  }
  return a.lo - b.lo;
}

function compareDots(a, b) {
  if (a.x !== b.x) {
    return a.x - b.x;
  }
  if (a.y !== b.y) {
    return a.y - b.y;
  }
  return compareIndexLists(a.indices, b.indices);
}

function compareIndexLists(a, b) {
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    if (a[index] !== b[index]) {
      return a[index] - b[index];
    }
  }
  return a.length - b.length;
}

function ascending(values) {
  return [...values].sort((a, b) => a - b);
}

function sameIndices(a, b) {
  if (a.length !== b.length) {
    return false;
  }
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) {
      return false;
    }
  }
  return true;
}
