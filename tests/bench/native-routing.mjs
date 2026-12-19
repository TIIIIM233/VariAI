import { performance } from "node:perf_hooks";
import { layoutScope } from "../../src/vari_ai/app/static/layout.mjs";
import {
  arrowForRoute, orderedPorts, planEdgeRoutes, planQuickEdgeRoutes, sampleRoute,
} from "../../src/vari_ai/app/static/routing.mjs";

const WARMUPS = 1;
const REPEATS = 3;
const SCHEMA = 1;

function variable(name) { return { dtype: "float32", shape: ["B", name.length % 3 === 0 ? "N" : "M"] }; }
function makeDoc(variables, modules) { return { version: 2, variables, modules }; }

function chainDoc(length = 8) {
  const variables = {}; const modules = {};
  for (let i = 0; i <= length; i += 1) {
    const name = i === 0 ? "input" : i === length ? "output" : `v${i}`;
    variables[name] = variable(`v${i}`);
  }
  for (let i = 0; i < length; i += 1) {
    const input = i === 0 ? "input" : `v${i}`; const output = i === length - 1 ? "output" : `v${i + 1}`;
    modules[`stage${i}`] = { op: i % 2 ? "mul" : "add", inputs: [input, input], outputs: [output] };
  }
  return makeDoc(variables, modules);
}

function fanoutMergeDoc(branches = 8) {
  const variables = { input: variable("input"), gain: variable("gain"), output: variable("output") };
  const modules = { source: { op: "scale", inputs: ["input", "gain"], outputs: ["shared"] } };
  variables.shared = variable("shared");
  const merged = [];
  for (let i = 0; i < branches; i += 1) {
    const name = `branch${i}`; const value = `b${i}`; variables[value] = variable(value);
    modules[name] = {
      op: i % 2 ? "mul" : "add",
      inputs: ["shared", i % 2 ? "gain" : "input"], outputs: [value],
    };
    merged.push(value);
  }
  modules.merge = { op: "concat", inputs: merged, outputs: ["output"], axis: 0 };
  return makeDoc(variables, modules);
}

function nestedDoc() {
  const variables = {
    input: variable("input"), gain: variable("gain"), early: variable("early"),
    output: variable("output"), result: variable("result"),
  };
  const deep = {
    variables: {},
    modules: {
      deepSource: { op: "scale", inputs: ["input", "gain"], outputs: ["mid"] },
      deepJoin: { op: "concat", inputs: ["mid", "private"], outputs: ["output"], axis: 1 },
    },
  };
  const block = { variables: { mid: variable("mid"), private: variable("private") }, modules: { deep } };
  return makeDoc(variables, {
    earlySource: { op: "copy", inputs: ["input"], outputs: ["early"] },
    block,
    post: { op: "copy", inputs: ["output"], outputs: ["result"] },
  });
}

function obstacleDoc() {
  const variables = { source: variable("source"), target: variable("target"), output: variable("output") };
  const modules = { sink: { op: "concat", inputs: ["source", "target"], outputs: ["output"] } };
  for (let i = 0; i < 18; i += 1) {
    const name = `guard${i}`; const out = `guardOut${i}`; variables[out] = variable(out);
    modules[name] = { op: "mul", inputs: [i % 2 ? "source" : "target", i % 2 ? "target" : "source"], outputs: [out] };
  }
  return makeDoc(variables, modules);
}

function largeDoc(layers = 8, width = 5) {
  const variables = {}; const modules = {}; let previous = [];
  for (let i = 0; i < width; i += 1) {
    const name = `input${i}`; variables[name] = variable(name); previous.push(name);
  }
  for (let layer = 0; layer < layers; layer += 1) {
    const next = [];
    for (let i = 0; i < width; i += 1) {
      const out = `l${layer}_${i}`; variables[out] = variable(out);
      modules[`l${layer}_${i}`] = {
        op: i % 2 ? "mul" : "add",
        inputs: [previous[i], previous[(i + 1) % width]], outputs: [out],
      };
      next.push(out);
    }
    previous = next;
  }
  variables.result = variable("result");
  modules.final = { op: "concat", inputs: previous, outputs: ["result"], axis: 0 };
  return makeDoc(variables, modules);
}

const CASES = [
  { name: "deep-chain", doc: chainDoc(10) },
  { name: "fanout-merge", doc: fanoutMergeDoc(8) },
  { name: "nested-cross-layer", doc: nestedDoc() },
  { name: "staggered-obstacles", doc: obstacleDoc() },
  { name: "large-layered", doc: largeDoc(8, 5) },
];

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}
function measure(fn) {
  for (let i = 0; i < WARMUPS; i += 1) fn();
  const samples = []; let result;
  for (let i = 0; i < REPEATS; i += 1) {
    const started = performance.now(); result = fn();
    samples.push(performance.now() - started);
  }
  return { result, samplesMs: samples, medianMs: median(samples) };
}
function routePoints(route) { return sampleRoute(route.segments, 4); }
function routeEndpoints(route) {
  const first = route.segments?.[0];
  const last = route.segments?.at(-1);
  if (!first || !last) throw new Error("route has no segments");
  return { start: first.p0, end: last.type === "cubic" ? last.p3 : last.p1 };
}
function polylineLength(points) {
  let total = 0;
  for (let i = 1; i < points.length; i += 1) {
    total += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  }
  return total;
}
function routeKey(route, portName = "") {
  return [route.module.name, route.side, route.index, route.variable.name, portName].join("\0");
}
function inside(point, box) {
  return point.x > box.x + 1 && point.x < box.x + box.w - 1
    && point.y > box.y + 1 && point.y < box.y + box.h - 1;
}
function expectedEndpoints(route) {
  const variable = route.variable;
  const chip = { x: route.fromVariable ? variable.x + variable.w : variable.x,
    y: variable.y + variable.h / 2 };
  return route.fromVariable ? { start: chip, end: route.port }
    : { start: route.port, end: chip };
}
function portNames(module, nodes, side) {
  const node = nodes[module.name];
  return Array.isArray(node?.[side]) ? node[side] : (module[side] ?? []);
}
function expectedRouteKeys(layout, nodes) {
  const keys = [];
  for (const edge of layout.edges) {
    const input = edge.from.kind === "variable" && edge.to.kind === "module";
    const output = edge.from.kind === "module" && edge.to.kind === "variable";
    if (!input && !output) throw new Error("layout edge has invalid endpoints");
    const moduleName = input ? edge.to.name : edge.from.name;
    const variableName = input ? edge.from.name : edge.to.name;
    const module = layout.modules.find((entry) => entry.name === moduleName);
    const variable = layout.variables.find((entry) => entry.name === variableName);
    const side = input ? "inputs" : "outputs";
    if (!module || !variable) throw new Error(`layout edge references missing ${moduleName}/${variableName}`);
    const ports = portNames(module, nodes, side);
    const portName = input ? edge.to.port : edge.from.port;
    const indexes = ports.map((name, index) => name === portName ? index : -1)
      .filter((index) => index >= 0);
    if (indexes.length === 0) throw new Error(`edge port ${moduleName}.${side}.${portName} is undeclared`);
    for (const index of indexes) keys.push(routeKey({ module, side, index, variable }, portName));
  }
  return keys;
}
function countKeys(keys) {
  const counts = new Map();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return counts;
}
function validateRoutes(layout, nodes, routes) {
  const expected = countKeys(expectedRouteKeys(layout, nodes));
  const actualKeys = [];
  let endpointError = 0;
  for (const route of routes) {
    const module = layout.modules.find((entry) => entry.name === route.module?.name);
    if (!module || !route.variable) throw new Error("route references missing module or variable");
    const ports = portNames(module, nodes, route.side);
    const portName = ports[route.index];
    if (!portName) throw new Error(`route has invalid ${route.side} port index ${route.index}`);
    actualKeys.push(routeKey(route, portName));
    const actual = routeEndpoints(route);
    const wanted = expectedEndpoints(route);
    endpointError = Math.max(endpointError,
      Math.hypot(actual.start.x - wanted.start.x, actual.start.y - wanted.start.y),
      Math.hypot(actual.end.x - wanted.end.x, actual.end.y - wanted.end.y));
  }
  const actual = countKeys(actualKeys);
  if (expected.size !== actual.size || [...expected].some(([key, count]) => actual.get(key) !== count)) {
    throw new Error(`route coverage mismatch: expected ${expected.size}, got ${actual.size}`);
  }
  if (endpointError > 1e-6) throw new Error(`route endpoint error ${endpointError}`);
  return { endpointError };
}
function summarizeRoutes(routes, layout, endpointError = 0) {
  const modules = layout.modules;
  const variables = layout.variables;
  let total = 0; let longest = 0; let horizontal = 0; let moduleHits = 0;
  let variableHits = 0; const hitPairs = new Set();
  for (const route of routes) {
    const points = routePoints(route); const length = polylineLength(points);
    const ends = routeEndpoints(route);
    total += length; longest = Math.max(longest, length);
    horizontal += Math.abs(ends.end.x - ends.start.x);
    for (const point of points) {
      for (const box of modules) if (box.name !== route.module.name && inside(point, box)) {
        moduleHits += 1; hitPairs.add(`module:${routeKey(route)}:${box.name}`);
      }
      for (const box of variables) if (box.name !== route.variable.name && inside(point, box)) {
        variableHits += 1; hitPairs.add(`variable:${routeKey(route)}:${box.name}`);
      }
    }
  }
  return { routeCount: routes.length, totalPathPx: Number(total.toFixed(3)),
    horizontalNetDistancePx: Number(horizontal.toFixed(3)),
    longestPathPx: Number(longest.toFixed(3)),
    maxEndpointErrorPx: Number(endpointError.toFixed(6)),
    nonRelatedModuleHits: moduleHits, nonRelatedVariableHits: variableHits,
    nonRelatedObstaclePairs: hitPairs.size };
}
function semanticCheck(layout, nodes, routes) {
  const rows = orderedPorts(layout, nodes);
  let badArrows = 0; let inputArrows = 0; let outputArrows = 0;
  for (const route of routes) {
    const arrow = arrowForRoute(route);
    if (route.fromVariable) {
      if (arrow === null) badArrows += 1; else inputArrows += 1;
    } else if (arrow !== null) badArrows += 1; else outputArrows += 1;
  }
  const orderOk = rows.every(([name, inputs, outputs]) => {
    const module = layout.modules.find((entry) => entry.name === name);
    const node = nodes[name];
    const expectedInputs = Array.isArray(node?.inputs) ? node.inputs : module?.inputs ?? [];
    const expectedOutputs = Array.isArray(node?.outputs) ? node.outputs : module?.outputs ?? [];
    return module !== undefined && expectedInputs.length === inputs.length && expectedOutputs.length === outputs.length;
  });
  if (badArrows !== 0 || !orderOk) {
    throw new Error(`UI semantic mismatch: arrows=${badArrows}, orderedPorts=${orderOk}`);
  }
  return {
    orderedPortRows: rows.length, inputRoutesWithArrow: inputArrows,
    outputRoutesWithoutArrow: outputArrows, badArrowSemantics: badArrows,
    orderedPortsShapeOk: orderOk, passed: badArrows === 0 && orderOk,
  };
}
function compareRoutes(quick, exact) {
  const exactByKey = new Map(exact.map((route) => [routeKey(route), route]));
  let endpointDistance = 0; let lengthDelta = 0;
  if (quick.length !== exact.length) throw new Error("quick/exact route count mismatch");
  for (const route of quick) {
    const other = exactByKey.get(routeKey(route));
    if (!other) throw new Error(`quick/exact route missing ${routeKey(route)}`);
    const a = routePoints(route); const b = routePoints(other);
    endpointDistance += Math.hypot(a[0].x - b[0].x, a[0].y - b[0].y);
    endpointDistance += Math.hypot(a.at(-1).x - b.at(-1).x, a.at(-1).y - b.at(-1).y);
    lengthDelta += Math.abs(polylineLength(a) - polylineLength(b));
  }
  return {
    sameConnectionDistancePx: Number(endpointDistance.toFixed(3)),
    totalPathLengthDeltaPx: Number(lengthDelta.toFixed(3)),
    routeCountDelta: quick.length - exact.length,
  };
}
function runCase(spec) {
  const layoutRun = measure(() => layoutScope(spec.doc, []));
  const layout = layoutRun.result;
  const quickRun = measure(() => planQuickEdgeRoutes(layout, spec.doc.modules));
  const exactRun = measure(() => planEdgeRoutes(layout, spec.doc.modules, []));
  const quick = quickRun.result; const exact = exactRun.result;
  const quickValidation = validateRoutes(layout, spec.doc.modules, quick);
  const exactValidation = validateRoutes(layout, spec.doc.modules, exact);
  return {
    name: spec.name,
    graph: { modules: layout.modules.length, variables: layout.variables.length,
      edges: layout.edges.length, width: layout.width, height: layout.height },
    timingMs: { layout: Number(layoutRun.medianMs.toFixed(3)),
      quick: Number(quickRun.medianMs.toFixed(3)), exact: Number(exactRun.medianMs.toFixed(3)),
      warmups: WARMUPS, repeats: REPEATS },
    quality: {
      quick: summarizeRoutes(quick, layout, quickValidation.endpointError),
      exact: summarizeRoutes(exact, layout, exactValidation.endpointError),
      quickVsExact: compareRoutes(quick, exact),
    },
    uiSemantics: semanticCheck(layout, spec.doc.modules, exact),
  };
}

const started = performance.now();
const cases = CASES.map(runCase);
const report = {
  schema: SCHEMA, benchmark: "native-routing", source: "public-pure-functions",
  totalMs: Number((performance.now() - started).toFixed(3)), cases,
};
console.log(JSON.stringify(report));
