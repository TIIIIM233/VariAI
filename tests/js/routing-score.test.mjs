import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { arrowForRoute, planEdgeRoutes } from "../../src/vari_ai/app/static/routing.mjs";

function fanout(count) {
  const variables = [{ name: "shared", x: 0, y: -16, w: 96, h: 32 }];
  const modules = Array.from({ length: count }, (_, i) => ({
    name: `sink${i}`, x: 320, y: 140 * i - 300, w: 100, h: 64,
  }));
  const edges = modules.map(({ name }) => ({
    from: { kind: "variable", name: "shared" },
    to: { kind: "module", name, port: "shared" },
  }));
  const nodes = Object.fromEntries(modules.map(({ name }) => [name, { inputs: ["shared"] }]));
  return planEdgeRoutes({ variables, modules, edges }, nodes, []);
}

test("dense fanout skips losing clash work without changing any segment or arrow", () => {
  const hypot = Math.hypot;
  let calls = 0;
  let routes;
  try {
    Math.hypot = (...args) => { calls += 1; return hypot(...args); };
    routes = fanout(12);
  } finally {
    Math.hypot = hypot;
  }
  // Frozen exhaustive scorer: raw (unrounded) geometry and 289,883 distance checks.
  const geometry = routes.map((route) => [route.segments, arrowForRoute(route)]);
  const digest = createHash("sha256").update(JSON.stringify(geometry)).digest("hex");
  assert.equal(digest, "cce259ea47b8f87c70789529332dc839d19a502957a7ef75b59ae5681a18fb5b");
  assert.ok(calls < 130_000, `excessive fanout work: ${calls} distance checks`);
});

test("a bounded clash scan never hides a clean route or caches a partial penalty", async () => {
  // Test-only export, as in routing-clash.test.mjs.
  const source = readFileSync(new URL("../../src/vari_ai/app/static/routing.mjs", import.meta.url), "utf8");
  const code = Buffer.from(source + "\nexport { createClashScorer };").toString("base64");
  const { createClashScorer } = await import(`data:text/javascript;base64,${code}`);
  const line = (y) => [{ type: "line", p0: { x: 0, y }, p1: { x: 100, y } }];
  const score = createClashScorer([{ segments: line(0) }, { segments: line(0) }]);
  const candidate = line(0);
  // Samples x=20..80 count after excluding the shared 16px ends: 16 * 4 per wire.
  assert.equal(score(candidate, 100, 164), Infinity);
  assert.equal(score(candidate), 128);
  assert.equal(score(line(3), 200, 164), 0);
});

test("a longer clash-free bus still beats a cheaper crossing", () => {
  const variables = [0, 110].map((x, i) => ({ name: `v${i}`, x, y: 170, w: 84, h: 30 }));
  const modules = [{ name: "sink", x: 740, y: 450, w: 134, h: 84 }];
  const edges = variables.map(({ name }) => ({
    from: { kind: "variable", name }, to: { kind: "module", name: "sink", port: name },
  }));
  const nodes = { sink: { inputs: ["v0", "v1"] } };
  const [, second] = planEdgeRoutes({ variables, modules, edges }, nodes, []);
  // The second wire must pass to the right of the sink, then return below it.
  assert.deepEqual(second.segments.filter((s) => s.type === "line").map((s) => [s.p1.x, s.p1.y]), [
    [874.5, 185], [884.5, 555], [716, 565], [706, 528], [740, 518],
  ]);
});
