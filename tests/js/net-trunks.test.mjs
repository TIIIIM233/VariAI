import test from "node:test";
import assert from "node:assert/strict";
import { sharedTrunks } from "../../src/vari_ai/app/static/net-trunks.mjs";

const line = (x0, y0, x1, y1) => ({ type: "line", p0: { x: x0, y: y0 }, p1: { x: x1, y: y1 } });

const cubic = (x0, y0, c1x, c1y, c2x, c2y, x1, y1) => ({
  type: "cubic",
  p0: { x: x0, y: y0 },
  p1: { x: c1x, y: c1y },
  p2: { x: c2x, y: c2y },
  p3: { x: x1, y: y1 },
});

/** One routed edge in the shape routing.mjs emits. */
function route(name, segments, extra = {}) {
  return {
    variable: { name },
    module: { name: "mod" },
    side: "inputs",
    index: 0,
    total: 1,
    fromVariable: true,
    port: { x: 0, y: 0 },
    segments,
    obstacles: {},
    ...extra,
  };
}

test("merges a reversed partial overlap of one variable into a single run", () => {
  const routes = [
    route("x", [line(0, 0, 100, 0)]),
    route("x", [line(100, 0, 40, 0)]),
  ];
  assert.deepEqual(sharedTrunks(routes), {
    runs: [{ a: { x: 40, y: 0 }, b: { x: 100, y: 0 }, indices: [0, 1] }],
    dots: [],
  });
});

test("splits adjacent shared stretches when the covering set changes", () => {
  const routes = [
    route("x", [line(0, 0, 150, 0)]),
    route("x", [line(0, 0, 60, 0)]),
    route("x", [line(60, 0, 150, 0)]),
  ];
  assert.deepEqual(sharedTrunks(routes), {
    runs: [
      { a: { x: 0, y: 0 }, b: { x: 60, y: 0 }, indices: [0, 1] },
      { a: { x: 60, y: 0 }, b: { x: 150, y: 0 }, indices: [0, 2] },
    ],
    dots: [],
  });
});

test("does not mark a flat collinear bend or a shared bend as a junction", () => {
  const tail = () => [
    cubic(150, 0, 156, 0, 162, 6, 162, 12),
  ];
  const routes = [
    route("x", [line(0, 0, 70, 0), line(70, 0, 150, 0), ...tail()]),
    route("x", [line(20, 0, 150, 0), ...tail()]),
  ];
  assert.deepEqual(sharedTrunks(routes), {
    runs: [{ a: { x: 20, y: 0 }, b: { x: 150, y: 0 }, indices: [0, 1] }],
    dots: [],
  });
});

test("keeps a shared rounded corner continuous without a junction dot", () => {
  const corner = () => [
    line(0, 0, 90, 0),
    cubic(90, 0, 96, 0, 100, 6, 100, 10),
    line(100, 10, 100, 120),
  ];
  const routes = [route("x", corner()), route("x", corner())];
  assert.deepEqual(sharedTrunks(routes), {
    runs: [
      { a: { x: 0, y: 0 }, b: { x: 90, y: 0 }, indices: [0, 1] },
      { a: { x: 100, y: 10 }, b: { x: 100, y: 120 }, indices: [0, 1] },
    ],
    dots: [],
  });
});

test("never merges identical geometry that belongs to different variables", () => {
  const routes = [
    route("x", [line(0, 0, 100, 0)]),
    route("y", [line(0, 0, 100, 0)]),
    route("x", [line(0, 5, 100, 5)]),
  ];
  assert.deepEqual(sharedTrunks(routes), { runs: [], dots: [] });
});

test("dots the real split after a shared bend, not the bend itself", () => {
  const corner = () => [
    line(0, 0, 90, 0),
    cubic(90, 0, 96, 0, 100, 6, 100, 10),
    line(100, 10, 100, 40),
  ];
  const routes = [
    route("x", [...corner(), line(100, 40, 100, 120)]),
    route("x", [...corner(), line(100, 40, 200, 40)]),
  ];
  assert.deepEqual(sharedTrunks(routes), {
    runs: [
      { a: { x: 0, y: 0 }, b: { x: 90, y: 0 }, indices: [0, 1] },
      { a: { x: 100, y: 10 }, b: { x: 100, y: 40 }, indices: [0, 1] },
    ],
    dots: [{ x: 100, y: 40, indices: [1] }],
  });
});

test("excludes routes flagged with netIssue", () => {
  const blocked = route("x", [line(0, 0, 100, 0)], {
    netIssue: { kind: "blocked", other: "y", x: 0, y: 0 },
  });
  const pending = route("x", [line(0, 0, 100, 0)], {
    netIssue: { kind: "pending", other: "", x: 0, y: 0 },
  });
  const good = route("x", [line(0, 0, 100, 0)]);
  assert.deepEqual(sharedTrunks([blocked, good]), { runs: [], dots: [] });
  assert.deepEqual(sharedTrunks([pending, good]), { runs: [], dots: [] });
  assert.deepEqual(sharedTrunks([
    blocked,
    pending,
    route("z", [line(0, 0, 80, 0)]),
    route("z", [line(80, 0, 0, 0)]),
  ]), {
    runs: [{ a: { x: 0, y: 0 }, b: { x: 80, y: 0 }, indices: [2, 3] }],
    dots: [],
  });
});

test("merges a vertical trunk drawn in opposite directions", () => {
  const routes = [
    route("x", [line(10, 0, 10, 100)]),
    route("x", [line(10, 100, 10, 40)]),
  ];
  assert.deepEqual(sharedTrunks(routes), {
    runs: [{ a: { x: 10, y: 40 }, b: { x: 10, y: 100 }, indices: [0, 1] }],
    dots: [],
  });
});

test("snaps to the 0.1 drawing grid and absorbs rounding seams", () => {
  const seam = () => [
    line(0, 0, 100.04, 0),
    line(100.14, 0, 200, 0),
    line(0, 50, 50.04, 50),
    line(49.96, 50, 100, 50),
  ];
  const routes = [route("x", seam()), route("x", seam())];
  assert.deepEqual(sharedTrunks(routes), {
    runs: [
      { a: { x: 0, y: 0 }, b: { x: 200, y: 0 }, indices: [0, 1] },
      { a: { x: 0, y: 50 }, b: { x: 100, y: 50 }, indices: [0, 1] },
    ],
    dots: [],
  });
});

test("shares the common lead of a same-variable fan-out and marks the split", () => {
  const routes = [
    route("x", [line(0, 0, 24, 0), line(24, 0, 24, -60)]),
    route("x", [line(0, 0, 24, 0), line(24, 0, 24, 60)]),
    route("x", [line(0, 0, 24, 0), line(24, 0, 60, 0)]),
  ];
  assert.deepEqual(sharedTrunks(routes), {
    runs: [{ a: { x: 0, y: 0 }, b: { x: 24, y: 0 }, indices: [0, 1, 2] }],
    dots: [{ x: 24, y: 0, indices: [0, 1] }],
  });
});

test("marks the common Y fork where one branch continues and one turns", () => {
  const routes = [
    route("x", [line(0, 0, 200, 0)]),
    route("x", [
      line(0, 0, 60, 0),
      cubic(60, 0, 66, 0, 72, 6, 72, 12),
      line(72, 12, 72, 90),
    ]),
  ];
  assert.deepEqual(sharedTrunks(routes), {
    runs: [{ a: { x: 0, y: 0 }, b: { x: 60, y: 0 }, indices: [0, 1] }],
    dots: [{ x: 60, y: 0, indices: [1] }],
  });
});

test("marks a Y fork where both branches split up and down", () => {
  const routes = [
    route("x", [
      line(0, 0, 60, 0),
      cubic(60, 0, 66, 0, 72, -6, 72, -12),
      line(72, -12, 72, -90),
    ]),
    route("x", [
      line(0, 0, 60, 0),
      cubic(60, 0, 66, 0, 72, 6, 72, 12),
      line(72, 12, 72, 90),
    ]),
  ];
  assert.deepEqual(sharedTrunks(routes), {
    runs: [{ a: { x: 0, y: 0 }, b: { x: 60, y: 0 }, indices: [0, 1] }],
    dots: [{ x: 60, y: 0, indices: [0, 1] }],
  });
});

test("does not mark a common start or a common target", () => {
  const routes = [
    route("x", [line(0, 0, 100, 0)]),
    route("x", [line(0, 0, 100, 0)]),
  ];
  assert.deepEqual(sharedTrunks(routes), {
    runs: [{ a: { x: 0, y: 0 }, b: { x: 100, y: 0 }, indices: [0, 1] }],
    dots: [],
  });
});

test("a dot lists only the routes that branch away, not the passing trunk", () => {
  const routes = [
    route("x", [line(0, 0, 200, 0)]),
    route("x", [line(0, 0, 100, 0), line(100, 0, 100, -40)]),
    route("x", [line(100, 40, 100, 0), line(100, 0, 200, 0)]),
  ];
  assert.deepEqual(sharedTrunks(routes), {
    runs: [
      { a: { x: 0, y: 0 }, b: { x: 100, y: 0 }, indices: [0, 1] },
      { a: { x: 100, y: 0 }, b: { x: 200, y: 0 }, indices: [0, 2] },
    ],
    dots: [{ x: 100, y: 0, indices: [1, 2] }],
  });
});

test("a route turning onto an already shared trunk marks one dot", () => {
  const routes = [
    route("x", [line(0, 0, 200, 0)]),
    route("x", [line(0, 0, 200, 0)]),
    route("x", [line(100, -30, 100, 0), line(100, 0, 200, 0)]),
  ];
  assert.deepEqual(sharedTrunks(routes), {
    runs: [
      { a: { x: 0, y: 0 }, b: { x: 100, y: 0 }, indices: [0, 1] },
      { a: { x: 100, y: 0 }, b: { x: 200, y: 0 }, indices: [0, 1, 2] },
    ],
    dots: [{ x: 100, y: 0, indices: [2] }],
  });
});

test("a route leaving and returning to the same line keeps separate shared runs", () => {
  const detour = () => [
    line(0, 0, 40, 0),
    line(40, 0, 40, 20),
    line(40, 20, 60, 20),
    line(60, 20, 60, 0),
    line(60, 0, 100, 0),
  ];
  const routes = [route("x", detour()), route("x", [line(0, 0, 100, 0)])];
  assert.deepEqual(sharedTrunks(routes), {
    runs: [
      { a: { x: 0, y: 0 }, b: { x: 40, y: 0 }, indices: [0, 1] },
      { a: { x: 60, y: 0 }, b: { x: 100, y: 0 }, indices: [0, 1] },
    ],
    dots: [
      { x: 40, y: 0, indices: [0] },
      { x: 60, y: 0, indices: [0] },
    ],
  });
});

test("marks a Y fork at the left end of a right-to-left shared run", () => {
  const routes = [
    route("x", [
      line(100, 0, 60, 0),
      cubic(60, 0, 54, 0, 50, -6, 50, -12),
      line(50, -12, 50, -60),
    ]),
    route("x", [
      line(100, 0, 60, 0),
      cubic(60, 0, 66, 0, 70, 6, 70, 12),
      line(70, 12, 70, 60),
    ]),
  ];
  assert.deepEqual(sharedTrunks(routes), {
    runs: [{ a: { x: 60, y: 0 }, b: { x: 100, y: 0 }, indices: [0, 1] }],
    dots: [{ x: 60, y: 0, indices: [0, 1] }],
  });
});

test("marks a left-end Y fork when one route keeps going and one turns", () => {
  const routes = [
    route("x", [line(100, 0, 0, 0)]),
    route("x", [
      line(100, 0, 60, 0),
      cubic(60, 0, 66, 0, 70, 6, 70, 12),
      line(70, 12, 70, 60),
    ]),
  ];
  assert.deepEqual(sharedTrunks(routes), {
    runs: [{ a: { x: 60, y: 0 }, b: { x: 100, y: 0 }, indices: [0, 1] }],
    dots: [{ x: 60, y: 0, indices: [1] }],
  });
});

test("does not mark the same bend traversed in opposite directions", () => {
  const forward = [
    line(0, 0, 90, 0),
    cubic(90, 0, 96, 0, 100, 6, 100, 10),
    line(100, 10, 100, 60),
  ];
  const backward = [
    line(100, 60, 100, 10),
    cubic(100, 10, 100, 6, 96, 0, 90, 0),
    line(90, 0, 0, 0),
  ];
  const routes = [route("x", forward), route("x", backward)];
  assert.deepEqual(sharedTrunks(routes), {
    runs: [
      { a: { x: 0, y: 0 }, b: { x: 90, y: 0 }, indices: [0, 1] },
      { a: { x: 100, y: 10 }, b: { x: 100, y: 60 }, indices: [0, 1] },
    ],
    dots: [],
  });
});

test("does not dot a route that only starts or ends on a shared run", () => {
  const routes = [
    route("x", [line(0, 0, 100, 0)]),
    route("x", [line(60, 0, 100, 0)]),
    route("y", [line(0, 0, 100, 0)]),
    route("y", [line(0, 0, 60, 0)]),
  ];
  assert.deepEqual(sharedTrunks(routes), {
    runs: [
      { a: { x: 60, y: 0 }, b: { x: 100, y: 0 }, indices: [0, 1] },
      { a: { x: 0, y: 0 }, b: { x: 60, y: 0 }, indices: [2, 3] },
    ],
    dots: [],
  });
});

test("a route that only crosses a trunk contributes neither coverage nor a dot", () => {
  const routes = [
    route("x", [line(0, 0, 200, 0)]),
    route("x", [line(0, 0, 200, 0)]),
    route("x", [line(100, -50, 100, 50)]),
  ];
  assert.deepEqual(sharedTrunks(routes), {
    runs: [{ a: { x: 0, y: 0 }, b: { x: 200, y: 0 }, indices: [0, 1] }],
    dots: [],
  });
});

test("keeps separate shared stretches as separate runs", () => {
  const routes = [
    route("x", [line(0, 0, 200, 0)]),
    route("x", [line(0, 0, 60, 0)]),
    route("x", [line(140, 0, 200, 0)]),
  ];
  assert.deepEqual(sharedTrunks(routes), {
    runs: [
      { a: { x: 0, y: 0 }, b: { x: 60, y: 0 }, indices: [0, 1] },
      { a: { x: 140, y: 0 }, b: { x: 200, y: 0 }, indices: [0, 2] },
    ],
    dots: [],
  });
});

test("skips unusable routes but keeps input indices", () => {
  const routes = [
    null,
    route("x", []),
    { segments: [line(0, 0, 100, 0)] },
    route("x", [line(0, 0, 100, 0)]),
    route("x", [line(100, 0, 0, 0)]),
  ];
  assert.deepEqual(sharedTrunks(routes), {
    runs: [{ a: { x: 0, y: 0 }, b: { x: 100, y: 0 }, indices: [3, 4] }],
    dots: [],
  });
  assert.deepEqual(sharedTrunks(), { runs: [], dots: [] });
  assert.deepEqual(sharedTrunks(null), { runs: [], dots: [] });
});

test("only horizontal and vertical straight pieces are trunk intervals", () => {
  const routes = [
    route("x", [line(0, 0, 30, 40)]),
    route("x", [line(0, 0, 30, 40)]),
    route("y", [line(5, 5, 5, 5)]),
    route("y", [line(5, 5, 5, 5)]),
  ];
  assert.deepEqual(sharedTrunks(routes), { runs: [], dots: [] });
});

test("a lone route is not a shared trunk", () => {
  assert.deepEqual(sharedTrunks([route("x", [line(0, 0, 100, 0)])]), { runs: [], dots: [] });
});

test("is repeatable and never mutates its input", () => {
  const routes = [
    route("x", [line(0, 0, 150, 0), line(150, 0, 150, 80)]),
    route("x", [line(0, 0, 70, 0)]),
    route("x", [line(70, 0, 150, 0)]),
  ];
  const snapshot = JSON.stringify(routes);
  const first = sharedTrunks(routes);
  const second = sharedTrunks(routes);
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(routes), snapshot);
});

test("scans per line bucket for many routes", () => {
  const routes = [];
  for (let k = 0; k < 1200; k += 1) {
    routes.push(route("x", [line(0, k, 120, k)]));
    routes.push(route("x", [line(120, k, 40, k)]));
  }
  const { runs, dots } = sharedTrunks(routes);
  assert.equal(runs.length, 1200);
  assert.deepEqual(dots, []);
  assert.deepEqual(runs[0], { a: { x: 40, y: 0 }, b: { x: 120, y: 0 }, indices: [0, 1] });
});
