import test from "node:test";
import { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import {
  loadLayout,
  saveLayout,
  layoutKey,
  setLayoutSupport,
} from "../../src/vari_ai/app/static/layout-store.mjs";
import {
  emptyDoc,
  addVariable,
  addModule,
  addSubgraph,
} from "../../src/vari_ai/app/static/doc.mjs";
import { positionKey } from "../../src/vari_ai/app/static/positions.mjs";
import { edgeKey } from "../../src/vari_ai/app/static/edge-edit.mjs";

const LAYOUT_URL = "/api/layout";
const originalFetch = globalThis.fetch;

beforeEach(() => {
  setLayoutSupport(false);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  setLayoutSupport(false);
});

function makeDoc() {
  const doc = emptyDoc();
  addVariable(doc, [], "x", { dtype: "float32" });
  addVariable(doc, [], "y", { dtype: "float32" });
  addVariable(doc, [], "父变量", { dtype: "float32" });
  // Two inputs both named x: distinct indices on purpose (duplicate ports).
  addModule(doc, [], "a", "op", ["x", "x"], ["y"], {});
  addSubgraph(doc, [], "g1");
  addVariable(doc, ["g1"], "inner", { dtype: "float32" });
  // n reads its own inner variable and the inherited root 父变量.
  addModule(doc, ["g1"], "n", "op", ["inner", "父变量"], [], {});
  return doc;
}

function mockJson(data, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    headers: { get: () => null },
    json: async () => data,
    text: async () => JSON.stringify(data),
  };
}

// Replace global fetch; returns the recorded calls. impl receives (url, options).
function installFetch(impl) {
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return impl(url, options);
  };
  return calls;
}

const keyA = positionKey([], "module", "a");
const keyX = positionKey([], "variable", "x");
const keyG1 = positionKey([], "subgraph", "g1");
const keyN = positionKey(["g1"], "module", "n");
const keyInner = positionKey(["g1"], "variable", "inner");
const keyParent = positionKey(["g1"], "variable", "父变量");
const keyGhost = positionKey([], "module", "ghost");

const edgeA0 = edgeKey([], { module: "a", kind: "inputs", index: 0, variable: "x" });
const edgeA1 = edgeKey([], { module: "a", kind: "inputs", index: 1, variable: "x" });
const edgeN0 = edgeKey(["g1"], { module: "n", kind: "inputs", index: 0, variable: "inner" });
const edgeN1 = edgeKey(["g1"], { module: "n", kind: "inputs", index: 1, variable: "父变量" });
const edgeStale = edgeKey([], { module: "a", kind: "inputs", index: 9, variable: "x" });

test("old/unsupported server: loadLayout does not fetch and returns empty", async () => {
  setLayoutSupport(false);
  const calls = installFetch(async () => {
    throw new Error("layout API must not be called on an unsupported server");
  });
  const result = await loadLayout(makeDoc());
  assert.equal(calls.length, 0);
  assert.ok(result.positions instanceof Map);
  assert.ok(result.edgeStyles instanceof Map);
  assert.equal(result.positions.size, 0);
  assert.equal(result.edgeStyles.size, 0);
  assert.equal(result.warning, "");
});

test("unsupported server with dirty layout prompts restart but never fetches", async () => {
  setLayoutSupport(false);
  const calls = installFetch(async () => {
    throw new Error("layout save must not be called on an unsupported server");
  });
  const doc = makeDoc();
  const dirty = await saveLayout(
    doc, new Map([[keyA, { x: 1, y: 2 }]]), new Map(),
  );
  assert.equal(calls.length, 0);
  assert.match(dirty.warning, /重启|服务|布局/);
  const clean = await saveLayout(doc, new Map(), new Map());
  assert.equal(calls.length, 0);
  assert.equal(clean.warning, "");
});

test("supported loadLayout GETs /api/layout and prunes to valid finite entries", async () => {
  setLayoutSupport(true);
  const doc = makeDoc();
  const calls = installFetch(async () => mockJson({
    ok: true,
    version: 1,
    model: "sha256:abcdef",
    warning: "",
    positions: {
      [keyA]: { x: -20, y: -10 },
      [keyN]: { x: 5, y: 6 },
      [keyParent]: { x: 1, y: 2 },
      [keyInner]: { x: 3, y: 4 },
      [keyGhost]: { x: 1, y: 1 },
      [keyX + "broken"]: { x: 1, y: 1 },
      [keyG1]: { x: NaN, y: 2 },
    },
    edgeStyles: {
      [edgeA0]: { mode: "elbow" },
      [edgeA1]: { mode: "straight" },
      [edgeN0]: { mode: "curve" },
      [edgeN1]: { mode: "elbow" },
      [edgeStale]: { mode: "curve" },
    },
  }));

  const result = await loadLayout(doc);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, LAYOUT_URL);
  assert.equal(calls[0].options.method, "GET");
  assert.equal(result.warning, "");
  assert.ok(result.positions instanceof Map);
  assert.ok(result.edgeStyles instanceof Map);
  assert.deepEqual(result.positions.get(keyA), { x: -20, y: -10 });
  assert.deepEqual(result.positions.get(keyN), { x: 5, y: 6 });
  assert.ok(result.positions.has(keyParent), "inherited parent-variable position kept");
  assert.ok(result.positions.has(keyInner));
  assert.equal(result.positions.has(keyGhost), false);
  assert.equal(result.positions.has(keyX + "broken"), false);
  assert.equal(result.positions.has(keyG1), false, "non-finite entry dropped");
  assert.ok(result.edgeStyles.has(edgeA0));
  assert.ok(result.edgeStyles.has(edgeA1), "duplicate-port edge style kept by index");
  assert.ok(result.edgeStyles.has(edgeN0));
  assert.ok(result.edgeStyles.has(edgeN1), "inherited-variable edge style kept");
  assert.equal(result.edgeStyles.has(edgeStale), false);
});

test("loadLayout surfaces a server warning without throwing", async () => {
  setLayoutSupport(true);
  installFetch(async () => mockJson({
    ok: true,
    positions: {},
    edgeStyles: {},
    warning: "布局文件版本不兼容（仅支持 v1），已忽略保存的布局",
  }));
  const result = await loadLayout(makeDoc());
  assert.match(result.warning, /版本/);
  assert.equal(result.positions.size, 0);
  assert.equal(result.edgeStyles.size, 0);
});

test("loadLayout warns and returns empty maps when fetch rejects", async () => {
  setLayoutSupport(true);
  installFetch(async () => { throw new Error("network down"); });
  const result = await loadLayout(makeDoc());
  assert.ok(result.warning.length > 0);
  assert.ok(result.positions instanceof Map);
  assert.ok(result.edgeStyles instanceof Map);
});

test("supported saveLayout POSTs cleaned layout with header and no model data", async () => {
  setLayoutSupport(true);
  const doc = makeDoc();
  const calls = installFetch(async () => mockJson({ ok: true, saved: true }));
  const positions = new Map([
    [keyA, { x: -20, y: -10 }],
    [keyN, { x: 5, y: 6 }],
    [keyGhost, { x: 1, y: 1 }],
  ]);
  const edges = new Map([[edgeA0, { mode: "elbow", points: [{ x: 1, y: 2 }, { x: 3, y: 4 }] }]]);
  const result = await saveLayout(doc, positions, edges);
  assert.equal(result.warning, "");
  assert.equal(calls.length, 1);
  const options = calls[0].options;
  assert.equal(calls[0].url, LAYOUT_URL);
  assert.equal(options.method, "POST");
  assert.equal(options.headers["Content-Type"], "application/json");
  assert.equal(options.headers["X-VariAI-Request"], "1");
  const body = JSON.parse(options.body);
  assert.deepEqual(Object.keys(body).sort(), ["edgeStyles", "positions"]);
  assert.ok(body.positions[keyA]);
  assert.ok(body.positions[keyN]);
  assert.equal(body.positions[keyGhost], undefined, "stale entry not POSTed");
  assert.equal(body.edgeStyles[edgeA0].mode, "elbow");
  assert.deepEqual(body.edgeStyles[edgeA0].points, [{ x: 1, y: 2 }, { x: 3, y: 4 }]);
  for (const forbidden of ["doc", "drafts", "selection", "zoom", "bindings", "path", "model", "version"]) {
    assert.equal(body[forbidden], undefined, "layout body must not carry " + forbidden);
  }
});

test("saveLayout POSTs empty objects so the server can clear a saved layout", async () => {
  setLayoutSupport(true);
  const doc = makeDoc();
  const calls = installFetch(async () => mockJson({ ok: true, cleared: true }));
  await saveLayout(doc, new Map(), new Map());
  assert.equal(calls.length, 1);
  const body = JSON.parse(calls[0].options.body);
  assert.deepEqual(body.positions, {});
  assert.deepEqual(body.edgeStyles, {});
});

test("saveLayout returns a visible warning on server error or rejection, never throws", async () => {
  setLayoutSupport(true);
  const doc = makeDoc();
  const positions = new Map([[keyA, { x: 1, y: 2 }]]);
  installFetch(async () => mockJson(
    { ok: false, errors: [{ message: "boom" }] },
    { ok: false, status: 500 },
  ));
  const failed = await saveLayout(doc, positions, new Map());
  assert.ok(failed.warning.length > 0);
  installFetch(async () => { throw new Error("connection reset"); });
  const rejected = await saveLayout(doc, positions, new Map());
  assert.ok(rejected.warning.length > 0);
});

test("layoutKey is canonical, order-independent, and excludes stale entries", () => {
  const doc = makeDoc();
  const p1 = new Map([
    [keyA, { x: 1, y: 2 }],
    [keyN, { x: 3, y: 4 }],
  ]);
  const e1 = new Map([[edgeA0, { mode: "elbow" }]]);
  const k1 = layoutKey(doc, p1, e1);
  assert.equal(typeof k1, "string");
  assert.ok(k1.length > 0);
  const p2 = new Map([
    [keyN, { x: 3, y: 4 }],
    [keyA, { x: 1, y: 2 }],
  ]);
  const k2 = layoutKey(doc, p2, new Map([[edgeA0, { mode: "elbow" }]]));
  assert.equal(k1, k2);
  const p3 = new Map([
    [keyA, { x: 99, y: 2 }],
    [keyN, { x: 3, y: 4 }],
  ]);
  assert.notEqual(layoutKey(doc, p3, e1), k1);
  const withStale = new Map([
    ...p1,
    [keyGhost, { x: 1, y: 1 }],
    [keyX, { x: NaN, y: 2 }],
  ]);
  assert.equal(layoutKey(doc, withStale, e1), k1);
  assert.equal(
    layoutKey(doc, new Map(), new Map()),
    layoutKey(doc, new Map(), new Map()),
  );
});

test("loadLayout keeps subgraph, inherited-variable and boundary-edge layout entries", async () => {
  setLayoutSupport(true);
  const doc = makeDoc();
  const edgeG1 = edgeKey([], { module: "g1", kind: "inputs", index: 0, variable: "父变量" });
  const calls = installFetch(async () => mockJson({
    ok: true,
    positions: {
      [keyG1]: { x: 1, y: 2 },
      [keyParent]: { x: 3, y: 4 },
      [keyN]: { x: 5, y: 6 },
    },
    edgeStyles: {
      [edgeG1]: { mode: "elbow" },
      [edgeA1]: { mode: "curve", points: [{ x: 1, y: 2 }] },
      [edgeA0]: { mode: "bogus" },
    },
  }));
  const result = await loadLayout(doc);
  assert.equal(calls.length, 1);
  assert.equal(result.warning, "");
  assert.deepEqual(result.positions.get(keyG1), { x: 1, y: 2 });
  assert.deepEqual(result.positions.get(keyParent), { x: 3, y: 4 });
  assert.ok(result.edgeStyles.has(edgeG1), "subgraph boundary edge style kept");
  assert.deepEqual(result.edgeStyles.get(edgeA1), { mode: "curve", points: [{ x: 1, y: 2 }] });
  assert.equal(result.edgeStyles.has(edgeA0), false, "invalid style dropped");
});

test("unreliable load then empty fallback save skips POST with an explicit preserve warning", async () => {
  const badJson = {
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => { throw new SyntaxError("not json"); },
  };
  const cases = [
    ["HTTP 503", () => mockJson({ ok: false, errors: [{ message: "layout unavailable" }] }, { ok: false, status: 503 })],
    ["network failure", () => { throw new Error("network down"); }],
    ["invalid JSON response", () => badJson],
    ["protocol failure", () => mockJson({ ok: false, errors: [{ message: "not ready" }] })],
    ["missing layout fields", () => mockJson({ ok: true, warning: "", positions: {} })],
    ["server warning", () => mockJson({ ok: true, warning: "布局文件版本不兼容，已忽略保存的布局", positions: {}, edgeStyles: {} })],
  ];
  for (const [name, makeResponse] of cases) {
    setLayoutSupport(false);
    setLayoutSupport(true);
    const doc = makeDoc();
    const calls = installFetch(async (url, options) => {
      if (options && options.method === "GET") {
        return makeResponse();
      }
      throw new Error("unexpected POST during " + name);
    });
    const loaded = await loadLayout(doc);
    assert.ok(loaded.warning.length > 0, name + " warns on load");
    const saved = await saveLayout(doc, new Map(), new Map());
    assert.match(saved.warning, /保留/, name + " preserves existing layout");
    assert.match(saved.warning, /跳过|未保存/, name + " does not claim success");
    assert.equal(calls.length, 1, name + " must not POST");
  }
});


test("after an unreliable load, an actively changed non-empty layout still saves", async () => {
  setLayoutSupport(true);
  const doc = makeDoc();
  const calls = installFetch(async (url, options) => {
    if (options && options.method === "GET") {
      return mockJson({ ok: false, errors: [{ message: "layout unavailable" }] }, { ok: false, status: 503 });
    }
    return mockJson({ ok: true, saved: true });
  });
  const loaded = await loadLayout(doc);
  assert.ok(loaded.warning.length > 0);
  const positions = new Map([[keyA, { x: 12, y: -34 }]]);
  const edges = new Map([[edgeA0, { mode: "elbow", points: [{ x: 1, y: 2 }] }]]);
  const saved = await saveLayout(doc, positions, edges);
  assert.equal(saved.warning, "");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].options.method, "POST");
  const body = JSON.parse(calls[1].options.body);
  assert.deepEqual(body.positions[keyA], { x: 12, y: -34 });
  assert.deepEqual(body.edgeStyles[edgeA0], { mode: "elbow", points: [{ x: 1, y: 2 }] });
});


test("a successful reload restores trusted state so an explicit empty clear POSTs again", async () => {
  setLayoutSupport(true);
  const doc = makeDoc();
  let failGet = true;
  const calls = installFetch(async (url, options) => {
    if (options && options.method === "GET") {
      if (failGet) {
        return mockJson({ ok: false, errors: [{ message: "down" }] }, { ok: false, status: 503 });
      }
      return mockJson({ ok: true, positions: {}, edgeStyles: {}, warning: "" });
    }
    return mockJson({ ok: true, cleared: true });
  });
  const failed = await loadLayout(doc);
  assert.ok(failed.warning.length > 0);
  const blocked = await saveLayout(doc, new Map(), new Map());
  assert.match(blocked.warning, /保留/);
  assert.equal(calls.length, 1);
  failGet = false;
  const reloaded = await loadLayout(doc);
  assert.equal(reloaded.warning, "");
  assert.equal(reloaded.positions.size, 0);
  assert.equal(calls.length, 2);
  const cleared = await saveLayout(doc, new Map(), new Map());
  assert.equal(cleared.warning, "");
  assert.equal(calls.length, 3);
  assert.equal(calls[2].options.method, "POST");
  assert.deepEqual(JSON.parse(calls[2].options.body), { positions: {}, edgeStyles: {} });
});

test("a normal successful empty load still allows an explicit empty clear POST", async () => {
  setLayoutSupport(true);
  const doc = makeDoc();
  const calls = installFetch(async (url, options) => {
    if (options && options.method === "GET") {
      return mockJson({ ok: true, positions: {}, edgeStyles: {}, warning: "" });
    }
    return mockJson({ ok: true, cleared: true });
  });
  const loaded = await loadLayout(doc);
  assert.equal(loaded.warning, "");
  const cleared = await saveLayout(doc, new Map(), new Map());
  assert.equal(cleared.warning, "");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].options.method, "POST");
  assert.deepEqual(JSON.parse(calls[1].options.body), { positions: {}, edgeStyles: {} });
});


test("a partial warning load records its own baseline and is not overwritten unchanged", async () => {
  setLayoutSupport(true);
  const doc = makeDoc();
  let loadCount = 0;
  const calls = installFetch(async (url, options) => {
    if (options && options.method === "GET") {
      loadCount += 1;
      if (loadCount === 1) {
        return mockJson({ ok: true, positions: { [keyA]: { x: 5, y: 6 } }, edgeStyles: {}, warning: "" });
      }
      return mockJson({ ok: true, warning: "布局部分读取", positions: { [keyA]: { x: 1, y: 2 } }, edgeStyles: {} });
    }
    return mockJson({ ok: true, saved: true });
  });
  const first = await loadLayout(doc);
  assert.equal(first.warning, "");
  const partial = await loadLayout(doc);
  assert.ok(partial.warning.length > 0);
  assert.deepEqual(partial.positions.get(keyA), { x: 1, y: 2 });
  const skipped = await saveLayout(doc, partial.positions, partial.edgeStyles);
  assert.match(skipped.warning, /保留/);
  assert.equal(calls.filter((call) => call.options.method === "POST").length, 0);
  const changed = new Map([[keyA, { x: 9, y: 9 }]]);
  const saved = await saveLayout(doc, changed, new Map());
  assert.equal(saved.warning, "");
  const posts = calls.filter((call) => call.options.method === "POST");
  assert.equal(posts.length, 1);
  assert.deepEqual(JSON.parse(posts[0].options.body).positions, { [keyA]: { x: 9, y: 9 } });
});


test("a failed load without data resets the previous success baseline", async () => {
  setLayoutSupport(true);
  const doc = makeDoc();
  let fail = false;
  const calls = installFetch(async (url, options) => {
    if (options && options.method === "GET") {
      if (!fail) {
        return mockJson({ ok: true, positions: { [keyA]: { x: 1, y: 2 } }, edgeStyles: {}, warning: "" });
      }
      return mockJson({ ok: false, errors: [{ message: "down" }] }, { ok: false, status: 503 });
    }
    return mockJson({ ok: true, saved: true });
  });
  const first = await loadLayout(doc);
  assert.equal(first.warning, "");
  fail = true;
  const failed = await loadLayout(doc);
  assert.ok(failed.warning.length > 0);
  const result = await saveLayout(doc, first.positions, first.edgeStyles);
  assert.equal(result.warning, "");
  const posts = calls.filter((call) => call.options.method === "POST");
  assert.equal(posts.length, 1);
  assert.deepEqual(JSON.parse(posts[0].options.body).positions, { [keyA]: { x: 1, y: 2 } });
});


test("a failed save is not poisoned and the next save retries the POST", async () => {
  setLayoutSupport(true);
  const doc = makeDoc();
  let postCount = 0;
  const calls = installFetch(async (url, options) => {
    if (options && options.method === "GET") {
      return mockJson({ ok: false, errors: [{ message: "down" }] }, { ok: false, status: 503 });
    }
    postCount += 1;
    if (postCount === 1) {
      return mockJson({ ok: false, errors: [{ message: "post failed" }] }, { ok: false, status: 503 });
    }
    return mockJson({ ok: true, saved: true });
  });
  const loaded = await loadLayout(doc);
  assert.ok(loaded.warning.length > 0);
  const positions = new Map([[keyA, { x: 3, y: 4 }]]);
  const first = await saveLayout(doc, positions, new Map());
  assert.ok(first.warning.length > 0);
  const retry = await saveLayout(doc, positions, new Map());
  assert.equal(retry.warning, "");
  assert.equal(calls.filter((call) => call.options.method === "POST").length, 2);
});


test("setLayoutSupport resets failure tracking only when support is disabled", async () => {
  setLayoutSupport(true);
  const doc = makeDoc();
  const calls = installFetch(async (url, options) => {
    if (options && options.method === "GET") {
      return mockJson({ ok: false, errors: [{ message: "down" }] }, { ok: false, status: 503 });
    }
    return mockJson({ ok: true, saved: true });
  });
  await loadLayout(doc);
  const blocked = await saveLayout(doc, new Map(), new Map());
  assert.match(blocked.warning, /保留/);
  setLayoutSupport(true);
  const stillBlocked = await saveLayout(doc, new Map(), new Map());
  assert.match(stillBlocked.warning, /保留/);
  assert.equal(calls.filter((call) => call.options.method === "POST").length, 0);
  setLayoutSupport(false);
  setLayoutSupport(true);
  const allowed = await saveLayout(doc, new Map(), new Map());
  assert.equal(allowed.warning, "");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].options.method, "POST");
});
