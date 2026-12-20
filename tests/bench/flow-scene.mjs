/**
 * Dense synthetic flow-scene routing benchmark and fixed-position geometry control.
 *
 * Builds the multi-branch ego/other attention graph from the flow-scene regression using
 * only the public layoutScope -> planEdgeRoutes API. Reports total path length, max detour,
 * proper crossings, continuous collinear overlap (short leads at a genuinely shared port are
 * exempt) and node traversal for both the auto layout and a fixed manual-style arrangement.
 *
 * Synthetic geometry only: never reads examples/model.json or a user model and never launches
 * a VariAI executable. Run from the worktree root:
 *   node tests/bench/flow-scene.mjs
 * The single stdout line is a parseable JSON report. The regression test imports the exported
 * builders and pure geometry helpers; the main guard keeps import side-effect free.
 */
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { emptyDoc, addVariable, addModule, getScope } from "../../src/vari_ai/app/static/doc.mjs";
import { layoutScope } from "../../src/vari_ai/app/static/layout.mjs";
import { planEdgeRoutes, sampleRoute, arrowForRoute } from "../../src/vari_ai/app/static/routing.mjs";

const BASELINE_REVISION = "5d541ee3f89155a33768ef5be3e232a121c166b7";
const EPS = 1e-6;
const PORT_LEAD_LIMIT_PX = 16;
const END_EPS_PX = 2;
const VERTICAL_GAP_PX = 20;
const LAYER_GAP_PX = 24;
const TOP_PX = 40;
const SCORE_WEIGHTS = { crossings: 1, independentOverlapPx: 0.1, detourExcessPx: 0.02, nodeHitPairs: 100, badArrows: 100, endpointErrorPx: 20 };

const SOURCES = ["ego_init","ego_pos_valid_1","ego_active_valid","other_init","pos_p_1","active_valid","event_ok","event_rows","map_tokens"];
const MIDDLE_ORDER = ["ego_time","ego_event","ego_map","ego_space","other_time","other_space","other_event","other_map","event_tokens"];
const TAIL_VARIABLES = ["ego_fused","other_fused","ego_read_out","pair_out","fuse_dead_out"];
const MODULES = [
  ["reshape_other_init","copy",["other_init"],["other_init_t"]],
  ["time_branch","add",["ego_init","ego_active_valid","other_init_t","active_valid"],["ego_time","other_time"]],
  ["spatial_branch","add",["ego_pos_valid_1","ego_init","pos_p_1","other_init_t"],["ego_space","other_space"]],
  ["event_branch","add",["event_ok","event_rows","ego_active_valid","active_valid"],["ego_event","other_event","event_tokens"]],
  ["map_attn_branch","add",["map_tokens","ego_init","other_init"],["ego_map","other_map"]],
  ["integration","add",MIDDLE_ORDER,["ego_fused","other_fused"]],
  ["ego_read","add",["ego_fused","ego_time","ego_event","ego_map","ego_space"],["ego_read_out"]],
  ["pair_relation","mul",["ego_fused","other_fused"],["pair_out"]],
  ["export_ego","add",["ego_read_out","pair_out"],[]],
  ["export_other","add",["other_fused","pair_out"],[]],
  ["fuse_other","add",["other_init","pos_p_1"],["fuse_dead_out"]],
];
const FIXED_ANCHOR_COLUMNS = [76,430,648,808,991,1162,1334,1465,1630];
const FIXED_LAYERS = [
  { x:76, names: SOURCES },
  { x:250, names: ["reshape_other_init","fuse_other"] },
  { x:430, names: ["other_init_t","fuse_dead_out"] },
  { x:648, names: ["time_branch","spatial_branch","event_branch","map_attn_branch"] },
  { x:808, names: MIDDLE_ORDER },
  { x:991, names: ["integration"] },
  { x:1162, names: ["ego_fused","other_fused"] },
  { x:1334, names: ["ego_read","pair_relation"] },
  { x:1465, names: ["ego_read_out","pair_out"] },
  { x:1630, names: ["export_ego","export_other"] },
];
const FIXED_PREFERRED_X = FIXED_LAYERS.map((layer) => layer.x);

function buildDocFromApi(api) {
  const doc = api.emptyDoc();
  for (const name of SOURCES) api.addVariable(doc, [], name, { dtype:"float32" });
  api.addVariable(doc, [], "other_init_t", { dtype:"float32" });
  for (const name of MIDDLE_ORDER) api.addVariable(doc, [], name, { dtype:"float32" });
  for (const name of TAIL_VARIABLES) api.addVariable(doc, [], name, { dtype:"float32" });
  for (const [name, op, inputs, outputs] of MODULES) api.addModule(doc, [], name, op, inputs, outputs, {});
  return doc;
}
function buildFlowSceneDoc() { return buildDocFromApi({ emptyDoc, addVariable, addModule }); }

function pushPoint(points, p) {
  const last = points[points.length - 1];
  if (!last || Math.hypot(last.x - p.x, last.y - p.y) > EPS) points.push({ x:p.x, y:p.y });
}
function routePolyline(route) {
  const points = [];
  for (const seg of route.segments) {
    if (seg.type === "cubic") {
      for (const p of sampleRoute([seg], 4)) pushPoint(points, p);
    } else {
      pushPoint(points, seg.p0);
      pushPoint(points, seg.p1);
    }
  }
  return points;
}
function segmentIntersection(p1, p2, p3, p4) {
  const rx = p2.x - p1.x, ry = p2.y - p1.y;
  const sx = p4.x - p3.x, sy = p4.y - p3.y;
  const den = rx * sy - ry * sx;
  const qx = p3.x - p1.x, qy = p3.y - p1.y;
  if (Math.abs(den) < EPS) {
    if (Math.abs(qx * ry - qy * rx) > EPS) return { type:"none" };
    const rl2 = rx * rx + ry * ry;
    if (rl2 < EPS) return { type:"none" };
    const t0 = ((p3.x - p1.x) * rx + (p3.y - p1.y) * ry) / rl2;
    const t1 = ((p4.x - p1.x) * rx + (p4.y - p1.y) * ry) / rl2;
    const lo = Math.max(0, Math.min(t0, t1));
    const hi = Math.min(1, Math.max(t0, t1));
    if (hi <= lo + EPS) return { type:"none" };
    const a = { x:p1.x + rx * lo, y:p1.y + ry * lo };
    const b = { x:p1.x + rx * hi, y:p1.y + ry * hi };
    const horiz = Math.abs(ry) < EPS;
    return { type:"overlap", len:(hi - lo) * Math.sqrt(rl2), horiz, constCoord: horiz ? a.y : a.x, lo: horiz ? Math.min(a.x,b.x) : Math.min(a.y,b.y), hi: horiz ? Math.max(a.x,b.x) : Math.max(a.y,b.y), a, b };
  }
  const t = (qx * sy - qy * sx) / den;
  const u = (qx * ry - qy * rx) / den;
  if (t < -EPS || t > 1 + EPS || u < -EPS || u > 1 + EPS) return { type:"none" };
  return { type:"point", point:{ x:p1.x + rx * t, y:p1.y + ry * t } };
}
function nearRouteEnd(point, points) {
  const ends = [points[0], points[1], points[points.length - 2], points[points.length - 1]].filter(Boolean);
  return ends.some((end) => Math.hypot(end.x - point.x, end.y - point.y) <= END_EPS_PX);
}
function segmentHitsInterior(x1, y1, x2, y2, box) {
  const left = box.x + 1, right = box.x + box.w - 1, top = box.y + 1, bottom = box.y + box.h - 1;
  const dx = x2 - x1, dy = y2 - y1;
  let t0 = 0, t1 = 1;
  const checks = [[-dx, x1 - left], [dx, right - x1], [-dy, y1 - top], [dy, bottom - y1]];
  for (const [p, q] of checks) {
    if (Math.abs(p) < EPS) { if (q < 0) return false; }
    else {
      const r = q / p;
      if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; }
      else { if (r < t0) return false; if (r < t1) t1 = r; }
    }
  }
  return t1 > t0 + 1e-9 && t1 > 0 && t0 < 1;
}
function routeKey(route) { return route.module.name + ":" + route.side + route.index + ":" + route.variable.name; }
function sharedTerminal(a, b) {
  if (a.variable && b.variable && a.variable.name === b.variable.name) return "variable:" + a.variable.name;
  if (a.module && b.module && a.module.name === b.module.name && a.side === b.side && a.index === b.index) return "port:" + a.module.name;
  return null;
}
function mergeRuns(runs) {
  const groups = new Map();
  for (const run of runs) {
    if (run.horiz === undefined) { groups.set("d" + groups.size, { axis:"d", runs:[run] }); continue; }
    const key = (run.horiz ? "h" : "v") + "@" + Math.round(run.constCoord * 1000) / 1000;
    if (!groups.has(key)) groups.set(key, { axis: run.horiz ? "h" : "v", constCoord: run.constCoord, runs: [] });
    groups.get(key).runs.push(run);
  }
  const merged = [];
  for (const group of groups.values()) {
    if (group.axis === "d") { for (const r of group.runs) merged.push({ len:r.len, a:r.a, b:r.b }); continue; }
    const sorted = [...group.runs].sort((p, q) => p.lo - q.lo);
    let cur = null;
    for (const r of sorted) {
      if (!cur) { cur = { ...r }; continue; }
      if (r.lo <= cur.hi + END_EPS_PX) { cur.hi = Math.max(cur.hi, r.hi); cur.len = cur.hi - cur.lo; cur.b = r.b; }
      else { merged.push({ len: cur.len, a: cur.a, b: cur.b }); cur = { ...r }; }
    }
    if (cur) merged.push({ len: cur.len, a: cur.a, b: cur.b });
  }
  return merged;
}
function geometryMetrics(routes, layout) {
  const polys = routes.map((route) => ({ route, points: routePolyline(route) }));
  let totalLengthPx = 0, maxDetourExcessPx = 0, maxDetourRatio = 1, worstRoute = null;
  let nodeHitSegments = 0;
  const hitPairs = new Set(); const hitExamples = [];
  for (const { route, points } of polys) {
    let length = 0;
    for (let i = 1; i < points.length; i += 1) length += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
    totalLengthPx += length;
    const s = points[0], e = points[points.length - 1];
    const man = Math.abs(e.x - s.x) + Math.abs(e.y - s.y);
    const excess = Math.max(0, length - man), ratio = man > EPS ? length / man : 1;
    if (excess > maxDetourExcessPx) { maxDetourExcessPx = excess; worstRoute = routeKey(route); }
    if (ratio > maxDetourRatio) maxDetourRatio = ratio;
    for (let i = 0; i < points.length - 1; i += 1) {
      const a = points[i], b = points[i + 1];
      for (const box of layout.modules || []) {
        if (box.name === route.module.name) continue;
        if (segmentHitsInterior(a.x, a.y, b.x, b.y, box)) {
          nodeHitSegments += 1; const key = "M:" + routeKey(route) + ":" + box.name;
          if (!hitPairs.has(key)) { hitPairs.add(key); if (hitExamples.length < 8) hitExamples.push(key); }
        }
      }
      for (const box of layout.variables || []) {
        if (box.name === route.variable.name) continue;
        if (segmentHitsInterior(a.x, a.y, b.x, b.y, box)) {
          nodeHitSegments += 1; const key = "V:" + routeKey(route) + ":" + box.name;
          if (!hitPairs.has(key)) { hitPairs.add(key); if (hitExamples.length < 8) hitExamples.push(key); }
        }
      }
    }
  }
  let crossings = 0; const crossingSet = new Set(); const crossExamples = [];
  let independentOverlapPx = 0, exemptPortLeadPx = 0, longOverlapRuns = 0, longOverlapPairs = 0, maxOverlapRunPx = 0;
  const overlapExamples = [];
  // Collinearity is measured per unordered route pair. mergeRuns must only receive one pair's
  // pieces: merging across pairs that share an axis/interval would count several coincident
  // independent lines as a single run and lose which terminal/endpoints belong to which pair.
  for (let i = 0; i < polys.length; i += 1) {
    for (let j = i + 1; j < polys.length; j += 1) {
      const A = polys[i], B = polys[j];
      const terminal = sharedTerminal(A.route, B.route);
      const pairPieces = [];
      for (let ai = 0; ai < A.points.length - 1; ai += 1) {
        for (let bi = 0; bi < B.points.length - 1; bi += 1) {
          const hit = segmentIntersection(A.points[ai], A.points[ai + 1], B.points[bi], B.points[bi + 1]);
          if (hit.type === "point") {
            if (nearRouteEnd(hit.point, A.points) || nearRouteEnd(hit.point, B.points)) continue;
            const key = routeKey(A.route) + "|" + routeKey(B.route) + "@" + Math.round(hit.point.x) + "," + Math.round(hit.point.y);
            if (!crossingSet.has(key)) { crossingSet.add(key); crossings += 1; if (crossExamples.length < 10) crossExamples.push(key); }
          } else if (hit.type === "overlap") {
            pairPieces.push(hit);
          }
        }
      }
      if (pairPieces.length === 0) continue;
      const runs = mergeRuns(pairPieces);
      let pairHasLong = false;
      for (const run of runs) {
        // Ends are recomputed from this pair merged outer endpoints, never looked up by equal
        // length across pairs. A short run is an exempt port lead only when THIS pair shares a
        // terminal and both run ends sit at that terminal route endpoints.
        const endA = nearRouteEnd(run.a, A.points) || nearRouteEnd(run.b, A.points);
        const endB = nearRouteEnd(run.a, B.points) || nearRouteEnd(run.b, B.points);
        const exempt = run.len <= PORT_LEAD_LIMIT_PX && terminal && endA && endB;
        if (exempt) { exemptPortLeadPx += run.len; continue; }
        independentOverlapPx += run.len;
        if (run.len > PORT_LEAD_LIMIT_PX) {
          longOverlapRuns += 1; pairHasLong = true;
          maxOverlapRunPx = Math.max(maxOverlapRunPx, run.len);
          if (overlapExamples.length < 10) overlapExamples.push((terminal || "independent") + " len=" + run.len.toFixed(1));
        }
      }
      if (pairHasLong) longOverlapPairs += 1;
    }
  }
  // Joint point+overlap conflict. Separating one long overlap pair opens at most its two overlap
  // ends as point crossings, so a crossing rise up to 2 per removed overlap pair is the expected
  // overlap->crossing conversion rather than a geometry regression.
  const jointWeighted = crossings + 2 * longOverlapPairs;
  return { routeCount: routes.length, totalLengthPx: Number(totalLengthPx.toFixed(2)), maxDetourExcessPx: Number(maxDetourExcessPx.toFixed(2)), maxDetourRatio: Number(maxDetourRatio.toFixed(3)), worstRoute, nodeHitSegments, nodeHitPairs: hitPairs.size, hitExamples, crossings, crossingPairs: crossingSet.size, crossExamples, independentOverlapPx: Number(independentOverlapPx.toFixed(2)), longOverlapRuns, longOverlapPairs, jointWeighted, maxOverlapRunPx: Number(maxOverlapRunPx.toFixed(2)), exemptPortLeadPx: Number(exemptPortLeadPx.toFixed(2)), overlapExamples };
}
function measureScene(layout, nodes) {
  const routes = planEdgeRoutes(layout, nodes, []);
  const geo = geometryMetrics(routes, layout);
  let endpointErrorPx = 0, badArrows = 0, inputRoutesWithArrow = 0, outputRoutesWithoutArrow = 0, outputRoutesWithArrow = 0;
  for (const route of routes) {
    const first = route.segments[0], last = route.segments[route.segments.length - 1];
    const segStart = first.p0, segEnd = last.type === "cubic" ? last.p3 : last.p1;
    const chip = { x: route.fromVariable ? route.variable.x + route.variable.w : route.variable.x, y: route.variable.y + route.variable.h / 2 };
    const wantStart = route.fromVariable ? chip : route.port, wantEnd = route.fromVariable ? route.port : chip;
    endpointErrorPx = Math.max(endpointErrorPx, Math.hypot(segStart.x - wantStart.x, segStart.y - wantStart.y), Math.hypot(segEnd.x - wantEnd.x, segEnd.y - wantEnd.y));
    const arrow = arrowForRoute(route);
    if (route.fromVariable) { if (arrow === null) badArrows += 1; else inputRoutesWithArrow += 1; }
    else { if (arrow === null) outputRoutesWithoutArrow += 1; else { badArrows += 1; outputRoutesWithArrow += 1; } }
  }
  const score = scoreOf({ ...geo, badArrows, endpointErrorPx });
  return { ...geo, edgeCount: layout.edges.length, endpointErrorPx: Number(endpointErrorPx.toFixed(4)), badArrows, inputRoutesWithArrow, outputRoutesWithoutArrow, outputRoutesWithArrow, score: Number(score.toFixed(2)) };
}
function scoreOf(m) {
  return (m.crossings || 0) * SCORE_WEIGHTS.crossings + (m.independentOverlapPx || 0) * SCORE_WEIGHTS.independentOverlapPx + (m.maxDetourExcessPx || 0) * SCORE_WEIGHTS.detourExcessPx + (m.nodeHitPairs || 0) * SCORE_WEIGHTS.nodeHitPairs + (m.badArrows || 0) * SCORE_WEIGHTS.badArrows + (m.endpointErrorPx || 0) * SCORE_WEIGHTS.endpointErrorPx;
}
function cloneLayout(layout) { return { ...layout, modules: layout.modules.map((m) => ({ ...m })), variables: layout.variables.map((v) => ({ ...v })), edges: layout.edges }; }
function applyFixedPositions(layout) {
  const byName = new Map();
  for (const box of layout.modules) byName.set(box.name, box);
  for (const box of layout.variables) byName.set(box.name, box);
  const cursors = FIXED_LAYERS.map(() => TOP_PX); const actualX = []; let previousRight = -Infinity;
  FIXED_LAYERS.forEach((layer, li) => {
    let x = layer.x; if (li > 0) x = Math.max(x, previousRight + LAYER_GAP_PX);
    let layerRight = 0;
    for (const name of layer.names) {
      const box = byName.get(name); if (!box) throw new Error("fixed layer missing box " + name);
      box.x = x; box.y = cursors[li]; cursors[li] += box.h + VERTICAL_GAP_PX; layerRight = Math.max(layerRight, x + box.w);
    }
    actualX.push(x); previousRight = layerRight;
  });
  let width = 0, height = 0;
  for (const box of [...layout.modules, ...layout.variables]) { width = Math.max(width, box.x + box.w); height = Math.max(height, box.y + box.h); }
  layout.width = width + 40; layout.height = height + 40;
  return actualX;
}
function buildFlowScene() {
  const doc = buildFlowSceneDoc();
  const autoLayout = layoutScope(doc, []);
  const nodes = getScope(doc, []).modules;
  const auto = measureScene(autoLayout, nodes);
  const fixedLayout = cloneLayout(autoLayout);
  const fixedActualX = applyFixedPositions(fixedLayout);
  const fixed = measureScene(fixedLayout, nodes);
  return { doc, nodes, autoLayout, fixedLayout, auto, fixed, fixedAnchors: FIXED_ANCHOR_COLUMNS, fixedPreferredX: FIXED_PREFERRED_X, fixedActualX };
}
function main() {
  const started = performance.now();
  const scene = buildFlowScene();
  const report = { schema: 2, benchmark: "flow-scene", baselineRevision: BASELINE_REVISION, totalMs: Number((performance.now() - started).toFixed(3)), graph: { modules: scene.autoLayout.modules.length, variables: scene.autoLayout.variables.length, edges: scene.autoLayout.edges.length, routes: scene.auto.routeCount }, fixedAnchors: scene.fixedAnchors, fixedLayerPreferredX: scene.fixedPreferredX, fixedLayerActualX: scene.fixedActualX, auto: scene.auto, fixed: scene.fixed };
  console.log(JSON.stringify(report));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
// Evidenced old-version baseline: read-only flow-base/static copy of revision 5d541ee, measured
// with the same per-route-pair segment metric. These are the no-regression / improvement reference
// for the current worktree router, not hand-tuned pass targets.
const BASELINE_AUTO = { crossings: 112, independentOverlapPx: 998.86, longOverlapRuns: 8, longOverlapPairs: 7, jointWeighted: 126, maxOverlapRunPx: 289, maxDetourExcessPx: 742.82, maxDetourRatio: 2.136, totalLengthPx: 18173.66, nodeHitPairs: 0, endpointErrorPx: 0, badArrows: 0, inputRoutesWithArrow: 38, outputRoutesWithoutArrow: 15, outputRoutesWithArrow: 0, score: 226.74 };
const BASELINE_FIXED = { crossings: 173, independentOverlapPx: 2303.39, longOverlapRuns: 33, longOverlapPairs: 30, jointWeighted: 233, maxOverlapRunPx: 362.5, maxDetourExcessPx: 742.82, maxDetourRatio: 2.857, totalLengthPx: 15139.17, nodeHitPairs: 0, endpointErrorPx: 0, badArrows: 0, score: 418.2 };

export { buildFlowScene, buildFlowSceneDoc, buildDocFromApi, measureScene, geometryMetrics, routePolyline, segmentIntersection, scoreOf, FIXED_ANCHOR_COLUMNS, FIXED_PREFERRED_X, FIXED_LAYERS, SOURCES, MIDDLE_ORDER, TAIL_VARIABLES, MODULES, PORT_LEAD_LIMIT_PX, BASELINE_AUTO, BASELINE_FIXED };
