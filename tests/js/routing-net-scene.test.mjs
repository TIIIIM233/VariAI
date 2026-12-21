/**
 * Independent synthetic acceptance for variable-network routing on the two
 * 53-edge flow-scene layouts (auto placement and fixed manual-style columns).
 *
 * This file is a regression test only. It imports the public planner and then
 * re-measures the final drawn geometry with its own math; it never asks the
 * router conflict helper whether the result is valid, so a broken product
 * oracle cannot validate itself. Coverage:
 *   - 53/53 logical connections drawn on both layouts, exact port/chip ends
 *   - zero positive-length collinear overlap between different variables,
 *     including reversed, partial, rounded-to-0.1 and identical cubic runs
 *   - complete input chevrons and no chevron on output routes
 *   - no unrelated node interior traversal
 *   - all-negative drawing coordinates and deterministic repeated planning
 *   - real one-variable fan-out (a same-network overlap is allowed)
 *   - fixed manual paths: one shared same-network trunk stays legal, while two
 *     fixed foreign paths with one run cannot both be drawn and keep anchors
 *
 * Geometry self-checks at the bottom prove the independent detector itself
 * catches reversed/rounded/identical-curve overlaps and does not flag a plain
 * crossing or a 0.2px parallel gap. Synthetic only: no model files, no example
 * graph, no executable, no browser.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFlowScene } from '../bench/flow-scene.mjs';
import {
  planEdgeRoutes,
  arrowForRoute,
  PORT_RADIUS,
  ARROW_GAP,
  ARROW_SPAN,
  ARROW_HALF,
} from '../../src/vari_ai/app/static/routing.mjs';
import { emptyDoc, addVariable, addModule, getScope } from '../../src/vari_ai/app/static/doc.mjs';
import { layoutScope } from '../../src/vari_ai/app/static/layout.mjs';

// SVG edgePathData rounds every drawn coordinate to 0.1 px. The independent
// detector therefore also works on the rounded path, so a 0.04 px offset that
// disappears after drawing is still a positive-length overlap.
const DRAW_PRECISION = 10;
const DRAW_TOLERANCE_PX = 0.051;
const EPS = 1e-7;

// ---- independent drawn-geometry detector ----

function drawnCoordinate(value) { return Math.round(value * DRAW_PRECISION) / DRAW_PRECISION; }
function roundPoint(point) { return { x: drawnCoordinate(point.x), y: drawnCoordinate(point.y) }; }
function distance(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }
function midpoint(a, b) { return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; }
function pointLineDistance(point, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = Math.hypot(dx, dy);
  if (length < 1e-12) return distance(point, a);
  return Math.abs((point.x - a.x) * dy - (point.y - a.y) * dx) / length;
}
function flattenCubic(p0, p1, p2, p3, tolerance) {
  const points = [p0];
  const visit = (a, b, c, d, depth) => {
    const flat = Math.max(pointLineDistance(b, a, d), pointLineDistance(c, a, d));
    if (depth >= 16 || flat <= tolerance) { points.push(d); return; }
    const ab = midpoint(a, b);
    const bc = midpoint(b, c);
    const cd = midpoint(c, d);
    const abc = midpoint(ab, bc);
    const bcd = midpoint(bc, cd);
    const center = midpoint(abc, bcd);
    visit(a, ab, abc, center, depth + 1);
    visit(center, bcd, cd, d, depth + 1);
  };
  visit(p0, p1, p2, p3, 0);
  return points;
}
function roundedPiece(segment) {
  if (segment.type === 'cubic') {
    const cubic = {
      p0: roundPoint(segment.p0),
      p1: roundPoint(segment.p1),
      p2: roundPoint(segment.p2),
      p3: roundPoint(segment.p3),
    };
    return { kind: 'cubic', cubic, points: flattenCubic(cubic.p0, cubic.p1, cubic.p2, cubic.p3, 0.01) };
  }
  return { kind: 'line', cubic: null, points: [roundPoint(segment.p0), roundPoint(segment.p1)] };
}
function rawPolyline(segment) {
  if (segment.type === 'cubic') return flattenCubic(segment.p0, segment.p1, segment.p2, segment.p3, 0.05);
  return [segment.p0, segment.p1];
}
function polylineLength(points) {
  let length = 0;
  for (let index = 1; index < points.length; index += 1) length += distance(points[index - 1], points[index]);
  return length;
}
function lineOverlap(pointsA, pointsB) {
  const a0 = pointsA[0];
  const a1 = pointsA[1];
  const b0 = pointsB[0];
  const b1 = pointsB[1];
  const rx = a1.x - a0.x;
  const ry = a1.y - a0.y;
  const lengthA = Math.hypot(rx, ry);
  if (lengthA < EPS || distance(b0, b1) < EPS) return null;
  const cross = (point) => (point.x - a0.x) * ry - (point.y - a0.y) * rx;
  if (Math.abs(cross(b0)) > 1e-6 || Math.abs(cross(b1)) > 1e-6) return null;
  const project = (point) => ((point.x - a0.x) * rx + (point.y - a0.y) * ry) / (lengthA * lengthA);
  const lo = Math.max(0, Math.min(project(b0), project(b1)));
  const hi = Math.min(1, Math.max(project(b0), project(b1)));
  if (hi - lo <= 1e-9) return null;
  return {
    length: (hi - lo) * lengthA,
    at: { x: a0.x + rx * (lo + hi) / 2, y: a0.y + ry * (lo + hi) / 2 },
  };
}
function cubicOnLine(cubic, linePoints) {
  const b0 = linePoints[0];
  const b1 = linePoints[1];
  const rx = b1.x - b0.x;
  const ry = b1.y - b0.y;
  const lineLength = Math.hypot(rx, ry);
  if (lineLength < EPS) return null;
  const controls = [cubic.p0, cubic.p1, cubic.p2, cubic.p3];
  for (const point of controls) {
    if (Math.abs((point.x - b0.x) * ry - (point.y - b0.y) * rx) > 1e-6 * lineLength) return null;
  }
  const project = (point) => ((point.x - b0.x) * rx + (point.y - b0.y) * ry) / (lineLength * lineLength);
  const values = controls.map(project);
  const lo = Math.max(0, Math.min(...values));
  const hi = Math.min(1, Math.max(...values));
  if (hi - lo <= 1e-9) return null;
  return {
    length: (hi - lo) * lineLength,
    at: { x: b0.x + rx * (lo + hi) / 2, y: b0.y + ry * (lo + hi) / 2 },
  };
}
function sameRoundedCubic(a, b) {
  return a.p0.x === b.p0.x && a.p0.y === b.p0.y
    && a.p1.x === b.p1.x && a.p1.y === b.p1.y
    && a.p2.x === b.p2.x && a.p2.y === b.p2.y
    && a.p3.x === b.p3.x && a.p3.y === b.p3.y;
}
function segmentOverlap(pieceA, pieceB) {
  if (pieceA.kind === 'line' && pieceB.kind === 'line') return lineOverlap(pieceA.points, pieceB.points);
  if (pieceA.kind === 'cubic' && pieceB.kind === 'cubic') {
    if (!sameRoundedCubic(pieceA.cubic, pieceB.cubic)) return null;
    return { length: polylineLength(pieceA.points), at: pieceA.points[0] };
  }
  const cubic = pieceA.kind === 'cubic' ? pieceA : pieceB;
  const line = pieceA.kind === 'line' ? pieceA : pieceB;
  return cubicOnLine(cubic.cubic, line.points);
}
function routeKey(route) {
  const moduleName = route.module ? route.module.name : '?';
  const variableName = route.variable ? route.variable.name : '?';
  return moduleName + ':' + route.side + route.index + ':' + variableName;
}
function collectOverlaps(drawnRoutes) {
  const foreignOverlaps = [];
  let sameNetOverlapPx = 0;
  for (let i = 0; i < drawnRoutes.length; i += 1) {
    for (let j = i + 1; j < drawnRoutes.length; j += 1) {
      const a = drawnRoutes[i];
      const b = drawnRoutes[j];
      const sameNet = a.varName !== null && a.varName === b.varName;
      for (const pieceA of a.pieces) {
        for (const pieceB of b.pieces) {
          const overlap = segmentOverlap(pieceA, pieceB);
          if (!overlap) continue;
          if (sameNet) {
            sameNetOverlapPx += overlap.length;
          } else if (foreignOverlaps.length < 24) {
            foreignOverlaps.push({
              a: a.key,
              b: b.key,
              kind: pieceA.kind + '/' + pieceB.kind,
              length: Number(overlap.length.toFixed(3)),
              at: overlap.at,
            });
          }
        }
      }
    }
  }
  return { foreignOverlaps, sameNetOverlapPx: Number(sameNetOverlapPx.toFixed(2)) };
}
function overlapsOf(routes) {
  return collectOverlaps(routes.map((route) => ({
    key: routeKey(route),
    varName: route.variable ? route.variable.name : null,
    pieces: route.segments.map(roundedPiece),
  })));
}
function finalTangent(segments) {
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index];
    if (!segment) continue;
    const from = segment.type === 'cubic' ? segment.p2 : segment.p0;
    const to = segment.type === 'cubic' ? segment.p3 : segment.p1;
    if (!from || !to) continue;
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const length = Math.hypot(dx, dy);
    if (length > 1e-9) return { x: dx / length, y: dy / length };
  }
  return null;
}
function chordHitsInterior(a, b, box) {
  const left = box.x + 1;
  const right = box.x + box.w - 1;
  const top = box.y + 1;
  const bottom = box.y + box.h - 1;
  if (right <= left || bottom <= top) return false;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  let t0 = 0;
  let t1 = 1;
  const clip = (p, q) => {
    if (Math.abs(p) < EPS) return q >= 0;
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
  return clip(-dx, a.x - left) && clip(dx, right - a.x)
    && clip(-dy, a.y - top) && clip(dy, bottom - a.y)
    && t1 > t0 + 1e-9;
}
function auditDrawnPaths(routes, layout, label) {
  const moduleNames = new Set(layout.modules.map((box) => box.name));
  const variableNames = new Set(layout.variables.map((box) => box.name));
  const report = {
    label,
    routeCount: routes.length,
    inputCount: routes.filter((route) => route.fromVariable === true).length,
    outputCount: routes.filter((route) => route.fromVariable === false).length,
    netIssues: [],
    emptyRoutes: [],
    nonFinite: [],
    unknownRefs: [],
    duplicateRoutes: [],
    endpointErrorPx: 0,
    endpointProblems: [],
    arrowProblems: [],
    nodeHits: [],
    foreignOverlaps: [],
    sameNetOverlapPx: 0,
  };
  const seenKeys = new Set();
  const drawn = [];
  for (const route of routes) {
    const key = routeKey(route);
    if (seenKeys.has(key)) report.duplicateRoutes.push(key);
    seenKeys.add(key);
    if (!route.module || !moduleNames.has(route.module.name)
      || !route.variable || !variableNames.has(route.variable.name)) {
      report.unknownRefs.push(key);
    }
    if (route.netIssue) report.netIssues.push({ key, issue: route.netIssue });
    const segments = Array.isArray(route.segments) ? route.segments : [];
    if (segments.length === 0) {
      report.emptyRoutes.push(key);
      drawn.push({ key, varName: route.variable ? route.variable.name : null, pieces: [] });
      continue;
    }
    const valid = [];
    for (const segment of segments) {
      if (!segment || (segment.type !== 'line' && segment.type !== 'cubic')) {
        report.nonFinite.push(key + ':bad-segment');
        continue;
      }
      const points = [segment.p0, segment.p1, segment.p2, segment.p3].filter(Boolean);
      if (points.length < 2 || points.some((point) => !Number.isFinite(point.x) || !Number.isFinite(point.y))) {
        report.nonFinite.push(key + ':non-finite');
        continue;
      }
      valid.push(segment);
    }
    drawn.push({ key, varName: route.variable ? route.variable.name : null, pieces: valid.map(roundedPiece) });
    if (valid.length !== segments.length) continue;
    const first = valid[0];
    const last = valid[valid.length - 1];
    const start = first.p0;
    const end = last.type === 'cubic' ? last.p3 : last.p1;
    const port = route.port;
    if (!port || !Number.isFinite(port.x) || !Number.isFinite(port.y)) {
      report.nonFinite.push(key + ':port');
    } else if (route.variable) {
      const chipX = port.x >= route.variable.x + route.variable.w / 2
        ? route.variable.x + route.variable.w
        : route.variable.x;
      const chip = { x: chipX, y: route.variable.y + route.variable.h / 2 };
      const wantStart = route.fromVariable === true ? chip : port;
      const wantEnd = route.fromVariable === true ? port : chip;
      const error = Math.max(distance(start, wantStart), distance(end, wantEnd));
      if (error > DRAW_TOLERANCE_PX) report.endpointProblems.push({ key, error: Number(error.toFixed(4)) });
      if (error > report.endpointErrorPx) report.endpointErrorPx = Number(error.toFixed(4));
    }
    const tangent = finalTangent(valid);
    const arrow = arrowForRoute(route);
    if (route.fromVariable === true) {
      if (!port) {
        report.arrowProblems.push({ key, message: 'input route has no port' });
      } else if (!arrow || !Array.isArray(arrow.points) || arrow.points.length !== 3) {
        report.arrowProblems.push({ key, message: 'input route is missing its chevron' });
      } else if (!tangent) {
        report.arrowProblems.push({ key, message: 'input route has no non-degenerate tail tangent' });
      } else {
        const tip = arrow.points[1];
        const tipGap = distance(tip, port);
        const incoming = tipGap > EPS ? { x: (port.x - tip.x) / tipGap, y: (port.y - tip.y) / tipGap } : null;
        if (distance(tip, arrow.tip) > DRAW_TOLERANCE_PX) report.arrowProblems.push({ key, message: 'arrow.tip is not arrow.points[1]' });
        if (Math.abs(tipGap - (PORT_RADIUS + ARROW_GAP)) > DRAW_TOLERANCE_PX) report.arrowProblems.push({ key, message: 'chevron tip is not one gap outside the port' });
        if (!incoming || incoming.x * tangent.x + incoming.y * tangent.y < 0.9999) report.arrowProblems.push({ key, message: 'chevron points away from the port' });
        const wingCenter = {
          x: port.x - tangent.x * (PORT_RADIUS + ARROW_GAP + ARROW_SPAN),
          y: port.y - tangent.y * (PORT_RADIUS + ARROW_GAP + ARROW_SPAN),
        };
        if (distance(midpoint(arrow.points[0], arrow.points[2]), wingCenter) > DRAW_TOLERANCE_PX) report.arrowProblems.push({ key, message: 'chevron wings are not centred on the final lead' });
        if (Math.abs(distance(arrow.points[0], arrow.points[2]) / 2 - ARROW_HALF) > DRAW_TOLERANCE_PX) report.arrowProblems.push({ key, message: 'chevron half span changed' });
      }
    } else if (arrow !== null) {
      report.arrowProblems.push({ key, message: 'output route must not draw an arrow' });
    }
    for (const segment of valid) {
      const polyline = rawPolyline(segment);
      for (let index = 0; index < polyline.length - 1; index += 1) {
        const a = polyline[index];
        const b = polyline[index + 1];
        for (const box of layout.modules) {
          if (route.module && box.name === route.module.name) continue;
          if (report.nodeHits.length < 20 && chordHitsInterior(a, b, box)) report.nodeHits.push(key + ' crosses module ' + box.name);
        }
        for (const box of layout.variables) {
          if (route.variable && box.name === route.variable.name) continue;
          if (report.nodeHits.length < 20 && chordHitsInterior(a, b, box)) report.nodeHits.push(key + ' crosses variable ' + box.name);
        }
      }
    }
  }
  const overlaps = collectOverlaps(drawn);
  report.foreignOverlaps = overlaps.foreignOverlaps;
  report.sameNetOverlapPx = overlaps.sameNetOverlapPx;
  return report;
}

// ---- flow scene ----

const scene = buildFlowScene();
const autoRoutes = planEdgeRoutes(scene.autoLayout, scene.nodes, []);
const fixedRoutes = planEdgeRoutes(scene.fixedLayout, scene.nodes, []);
const autoReport = auditDrawnPaths(autoRoutes, scene.autoLayout, 'auto');
const fixedReport = auditDrawnPaths(fixedRoutes, scene.fixedLayout, 'fixed');

function assertCompleteScene(report, label) {
  assert.equal(report.routeCount, 53, label + ' must draw 53 logical connections, got ' + report.routeCount);
  assert.deepEqual(report.netIssues, [], label + ' has unrouted connections: ' + JSON.stringify(report.netIssues));
  assert.deepEqual(report.emptyRoutes, [], label + ' has empty routes');
  assert.deepEqual(report.nonFinite, [], label + ' has non-finite geometry');
  assert.deepEqual(report.unknownRefs, [], label + ' references missing boxes');
  assert.deepEqual(report.duplicateRoutes, [], label + ' repeats a logical port');
  assert.ok(report.endpointErrorPx <= DRAW_TOLERANCE_PX, label + ' endpoint error ' + report.endpointErrorPx);
  assert.deepEqual(report.endpointProblems, [], label + ' endpoint problems ' + JSON.stringify(report.endpointProblems));
  assert.deepEqual(report.arrowProblems, [], label + ' arrow problems ' + JSON.stringify(report.arrowProblems));
  assert.equal(report.inputCount, 38, label + ' input routes');
  assert.equal(report.outputCount, 15, label + ' output routes');
}

test('flow scene keeps 53/53 drawn routes with exact ends and chevrons on both layouts', () => {
  assert.equal(scene.autoLayout.edges.length, 53);
  assert.equal(scene.fixedLayout.edges.length, 53);
  assert.equal(autoRoutes.length, scene.autoLayout.edges.length);
  assert.equal(fixedRoutes.length, scene.fixedLayout.edges.length);
  const orientedInputs = scene.autoLayout.edges.filter((edge) => edge.from.kind === 'variable' && edge.to.kind === 'module').length;
  const orientedOutputs = scene.autoLayout.edges.filter((edge) => edge.from.kind === 'module' && edge.to.kind === 'variable').length;
  assert.equal(orientedInputs, 38);
  assert.equal(orientedOutputs, 15);
  assertCompleteScene(autoReport, 'auto layout');
  assertCompleteScene(fixedReport, 'fixed layout');
});

test('flow scene drawn paths have zero foreign-network collinear overlap', () => {
  assert.deepEqual(autoReport.foreignOverlaps, [], 'auto layout foreign overlap ' + JSON.stringify(autoReport.foreignOverlaps.slice(0, 8)));
  assert.deepEqual(fixedReport.foreignOverlaps, [], 'fixed layout foreign overlap ' + JSON.stringify(fixedReport.foreignOverlaps.slice(0, 8)));
});

test('flow scene routes never cross unrelated nodes', () => {
  assert.deepEqual(autoReport.nodeHits, [], 'auto node hits ' + JSON.stringify(autoReport.nodeHits.slice(0, 8)));
  assert.deepEqual(fixedReport.nodeHits, [], 'fixed node hits ' + JSON.stringify(fixedReport.nodeHits.slice(0, 8)));
});

function negativeLayout(layout) {
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const box of [...layout.modules, ...layout.variables]) {
    maxX = Math.max(maxX, box.x + box.w);
    maxY = Math.max(maxY, box.y + box.h);
  }
  const dx = -(maxX + 100);
  const dy = -(maxY + 100);
  return {
    ...layout,
    modules: layout.modules.map((box) => ({ ...box, x: box.x + dx, y: box.y + dy })),
    variables: layout.variables.map((box) => ({ ...box, x: box.x + dx, y: box.y + dy })),
  };
}

test('flow scene stays fully routed when every box sits at negative coordinates', () => {
  const shifted = negativeLayout(scene.autoLayout);
  const routes = planEdgeRoutes(shifted, scene.nodes, []);
  const report = auditDrawnPaths(routes, shifted, 'negative');
  assert.equal(routes.length, 53);
  assert.deepEqual(report.netIssues, [], 'negative layout issued ' + JSON.stringify(report.netIssues));
  assert.deepEqual(report.emptyRoutes, []);
  assert.deepEqual(report.nonFinite, []);
  assert.deepEqual(report.foreignOverlaps, [], 'negative layout foreign overlap ' + JSON.stringify(report.foreignOverlaps.slice(0, 8)));
  assert.deepEqual(report.arrowProblems, [], 'negative layout arrow problems ' + JSON.stringify(report.arrowProblems.slice(0, 8)));
  assert.ok(report.endpointErrorPx <= DRAW_TOLERANCE_PX, 'negative layout endpoint error ' + report.endpointErrorPx);
  const points = routes.flatMap((route) => route.segments.flatMap((segment) => [segment.p0, segment.p1, segment.p2, segment.p3].filter(Boolean)));
  assert.ok(points.length > 0);
  const escaped = points.find((point) => !(point.x < 0 && point.y < 0));
  assert.equal(escaped, undefined, 'negative layout point escaped into non-negative space ' + JSON.stringify(escaped));
});

function routeSignature(routes) {
  return routes.map((route) => ({
    module: route.module ? route.module.name : null,
    variable: route.variable ? route.variable.name : null,
    side: route.side,
    index: route.index,
    total: route.total,
    fromVariable: route.fromVariable,
    fixed: route.fixed === true,
    netIssue: route.netIssue || null,
    port: route.port,
    segments: route.segments.map((segment) => {
      if (segment.type === 'cubic') return [segment.type, segment.p0, segment.p1, segment.p2, segment.p3];
      return [segment.type, segment.p0, segment.p1];
    }),
  }));
}

test('flow scene planning is deterministic across repeated runs', () => {
  const againAuto = planEdgeRoutes(scene.autoLayout, scene.nodes, []);
  const againFixed = planEdgeRoutes(scene.fixedLayout, scene.nodes, []);
  assert.deepEqual(routeSignature(againAuto), routeSignature(autoRoutes), 'auto layout changed between runs');
  assert.deepEqual(routeSignature(againFixed), routeSignature(fixedRoutes), 'fixed layout changed between runs');
});

// ---- real one-variable fan-out ----

function buildFanoutLayout() {
  const doc = emptyDoc();
  addVariable(doc, [], 'fan', { dtype: 'float32' });
  const sinks = ['fan_sink_0', 'fan_sink_1', 'fan_sink_2', 'fan_sink_3'];
  for (const name of sinks) addModule(doc, [], name, 'add', ['fan'], []);
  const layout = layoutScope(doc, []);
  const nodes = getScope(doc, []).modules;
  const variable = layout.variables.find((box) => box.name === 'fan');
  variable.x = 80;
  variable.y = 220;
  sinks.forEach((name, index) => {
    const box = layout.modules.find((entry) => entry.name === name);
    box.x = 520;
    box.y = 70 + index * 90;
  });
  return { layout, nodes };
}

test('real one-variable fan-out routes every branch and may share same-network geometry', () => {
  const { layout, nodes } = buildFanoutLayout();
  assert.equal(layout.edges.length, 4);
  const routes = planEdgeRoutes(layout, nodes, []);
  const report = auditDrawnPaths(routes, layout, 'fanout');
  assert.equal(routes.length, 4);
  assert.deepEqual(report.netIssues, [], 'fan-out issued ' + JSON.stringify(report.netIssues));
  assert.deepEqual(report.nonFinite, []);
  assert.deepEqual(report.unknownRefs, []);
  assert.deepEqual(report.arrowProblems, [], 'fan-out arrow problems ' + JSON.stringify(report.arrowProblems));
  assert.ok(report.endpointErrorPx <= DRAW_TOLERANCE_PX, 'fan-out endpoint error ' + report.endpointErrorPx);
  assert.deepEqual(report.foreignOverlaps, [], 'fan-out foreign overlap ' + JSON.stringify(report.foreignOverlaps.slice(0, 8)));
  assert.ok(report.sameNetOverlapPx > 0, 'fan-out branches share their own port lead; allowed same-net overlap ' + report.sameNetOverlapPx + 'px');
});

// ---- geometry control cases for the independent detector ----

function controlLine(x0, y0, x1, y1) { return { type: 'line', p0: { x: x0, y: y0 }, p1: { x: x1, y: y1 } }; }
function controlCubic(p0, p1, p2, p3) { return { type: 'cubic', p0, p1, p2, p3 }; }
function controlRoute(variableName, moduleName, segments) {
  return {
    module: { name: moduleName, x: 0, y: 0, w: 10, h: 10 },
    variable: { name: variableName, x: 0, y: 0, w: 10, h: 10 },
    side: 'inputs',
    index: 0,
    total: 1,
    fromVariable: true,
    port: { x: 10, y: 10 },
    segments,
  };
}

test('independent detector catches a reversed partial overlap', () => {
  const report = overlapsOf([
    controlRoute('net_a', 'sink_a', [controlLine(0, 100, 200, 100)]),
    controlRoute('net_b', 'sink_b', [controlLine(150, 100, 50, 100)]),
  ]);
  assert.equal(report.foreignOverlaps.length, 1, JSON.stringify(report.foreignOverlaps));
  assert.ok(Math.abs(report.foreignOverlaps[0].length - 100) <= 1e-6, JSON.stringify(report.foreignOverlaps));
});

test('independent detector catches a rounding-only collision', () => {
  const report = overlapsOf([
    controlRoute('net_a', 'sink_a', [controlLine(0, 50.04, 120, 50.04)]),
    controlRoute('net_b', 'sink_b', [controlLine(20, 50, 80, 50)]),
  ]);
  assert.equal(report.foreignOverlaps.length, 1, JSON.stringify(report.foreignOverlaps));
  assert.ok(Math.abs(report.foreignOverlaps[0].length - 60) <= 1e-6, JSON.stringify(report.foreignOverlaps));
});

test('independent detector catches identical cubic curves', () => {
  const curve = () => controlCubic({ x: 0, y: 0 }, { x: 10, y: 40 }, { x: 30, y: 40 }, { x: 40, y: 0 });
  const report = overlapsOf([
    controlRoute('net_a', 'sink_a', [curve()]),
    controlRoute('net_b', 'sink_b', [curve()]),
  ]);
  assert.equal(report.foreignOverlaps.length, 1, JSON.stringify(report.foreignOverlaps));
  assert.ok(report.foreignOverlaps[0].length > 10, JSON.stringify(report.foreignOverlaps));
});

test('independent detector leaves a plain crossing and a 0.2px parallel alone', () => {
  const crossing = overlapsOf([
    controlRoute('net_a', 'sink_a', [controlLine(0, 100, 200, 100)]),
    controlRoute('net_b', 'sink_b', [controlLine(100, 0, 100, 200)]),
  ]);
  assert.deepEqual(crossing.foreignOverlaps, []);
  const parallel = overlapsOf([
    controlRoute('net_a', 'sink_a', [controlLine(0, 50, 200, 50)]),
    controlRoute('net_b', 'sink_b', [controlLine(0, 50.2, 200, 50.2)]),
  ]);
  assert.deepEqual(parallel.foreignOverlaps, []);
});

test('independent detector allows the same network to share a long trunk', () => {
  const report = overlapsOf([
    controlRoute('shared', 'sink_a', [controlLine(0, 100, 200, 100)]),
    controlRoute('shared', 'sink_b', [controlLine(50, 100, 250, 100)]),
  ]);
  assert.deepEqual(report.foreignOverlaps, []);
  assert.ok(Math.abs(report.sameNetOverlapPx - 150) <= 1e-6, JSON.stringify(report));
});

// ---- fixed manual paths through the public settlement entry point ----

async function loadSettleNetRoutes() {
  const module = await import(new URL('../../src/vari_ai/app/static/routing.mjs', import.meta.url).href);
  return module.settleNetRoutes;
}
function segmentsShape(routes) {
  return routes.map((route) => route.segments.map((segment) => {
    if (segment.type === 'cubic') return [segment.type, segment.p0, segment.p1, segment.p2, segment.p3];
    return [segment.type, segment.p0, segment.p1];
  }));
}
function manualLine(x0, y0, x1, y1) { return { type: 'line', p0: { x: x0, y: y0 }, p1: { x: x1, y: y1 } }; }
function manualRoute(variable, module, port, segments) {
  return {
    module,
    variable,
    side: 'inputs',
    index: 0,
    total: 1,
    fromVariable: true,
    port,
    segments,
    fixed: true,
    obstacles: { modules: [module], variables: [variable] },
  };
}

test('fixed manual paths may share one long same-network trunk', async () => {
  const settleNetRoutes = await loadSettleNetRoutes();
  assert.equal(typeof settleNetRoutes, 'function', 'routing.mjs must export settleNetRoutes(routes, options)');
  const variable = { name: 'shared', x: 0, y: 0, w: 80, h: 100 };
  const sinkA = { name: 'sink_a', x: 300, y: 30, w: 100, h: 40 };
  const sinkB = { name: 'sink_b', x: 500, y: 130, w: 100, h: 40 };
  const routeA = manualRoute(variable, sinkA, { x: 300, y: 50 }, [manualLine(80, 50, 300, 50)]);
  const routeB = manualRoute(variable, sinkB, { x: 500, y: 150 }, [
    manualLine(80, 50, 300, 50),
    manualLine(300, 50, 300, 150),
    manualLine(300, 150, 500, 150),
  ]);
  const routes = [routeA, routeB];
  const before = segmentsShape(routes);
  const settled = settleNetRoutes(routes, { quick: false, textBoxes: [] });
  assert.ok(Array.isArray(settled), 'settleNetRoutes must return routes');
  assert.equal(settled.length, 2);
  assert.deepEqual(settled.map((route) => route.module.name), ['sink_a', 'sink_b']);
  for (const route of settled) {
    assert.ok(!route.netIssue, 'same-network shared trunk must stay legal, got ' + JSON.stringify(route.netIssue));
  }
  assert.deepEqual(segmentsShape(settled), before, 'fixed same-network paths must keep their computed shape');
  assert.deepEqual(segmentsShape(routes), before, 'settleNetRoutes must not mutate its input routes');
});

test('fixed foreign paths with one shared run cannot both stay drawn', async () => {
  const settleNetRoutes = await loadSettleNetRoutes();
  assert.equal(typeof settleNetRoutes, 'function', 'routing.mjs must export settleNetRoutes(routes, options)');
  const netA = { name: 'net_a', x: 0, y: 0, w: 80, h: 100 };
  const netB = { name: 'net_b', x: 0, y: 0, w: 80, h: 100 };
  const sinkA = { name: 'sink_a', x: 300, y: 30, w: 100, h: 40 };
  const sinkB = { name: 'sink_b', x: 300, y: 30, w: 100, h: 40 };
  const routeA = manualRoute(netA, sinkA, { x: 300, y: 50 }, [manualLine(80, 50, 300, 50)]);
  const routeB = manualRoute(netB, sinkB, { x: 300, y: 50 }, [manualLine(80, 50, 300, 50)]);
  const routes = [routeA, routeB];
  const before = segmentsShape(routes);
  const settled = settleNetRoutes(routes, { quick: false, textBoxes: [] });
  assert.ok(Array.isArray(settled), 'settleNetRoutes must return routes');
  assert.equal(settled.length, 2);
  assert.deepEqual(settled.map((route) => route.module.name), ['sink_a', 'sink_b']);
  const conflicted = settled.filter((route) => route.netIssue);
  assert.ok(conflicted.length >= 1, 'two fixed foreign paths on one run must report an unroutable path');
  for (const route of conflicted) {
    assert.ok(['pending', 'fixed', 'blocked'].includes(route.netIssue.kind), JSON.stringify(route.netIssue));
    assert.equal(typeof route.netIssue.other, 'string');
    assert.ok(Number.isFinite(route.netIssue.x) && Number.isFinite(route.netIssue.y), JSON.stringify(route.netIssue));
  }
  for (let index = 0; index < settled.length; index += 1) {
    if (settled[index].netIssue) {
      assert.deepEqual(segmentsShape([settled[index]])[0], before[index], 'unrouted fixed path must keep its original segments as the edit anchor');
    }
  }
  assert.deepEqual(segmentsShape(routes), before, 'settleNetRoutes must not mutate its input routes');
});
