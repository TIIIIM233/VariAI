/**
 * route-request.mjs: background exact edge-routing request wrapper.
 *
 * All fixtures are synthetic and in memory. One test additionally loads the
 * real route-worker.mjs entry in a Node worker thread through a tiny
 * browser-like message-scope bootstrap, so the module loader path is exercised.
 * No example model, repository data or real service is touched.
 *
 * Run: node --test tests/js/route-request.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Worker as ThreadWorker } from "node:worker_threads";
import { createRouteRequest } from "../../src/vari_ai/app/static/route-request.mjs";
import { planEdgeRoutes } from "../../src/vari_ai/app/static/routing.mjs";

const WORKER_URL = new URL("../../src/vari_ai/app/static/route-worker.mjs", import.meta.url);

/** A small, deliberately hand-built scope: two variables feed one module. */
function fixture() {
  return {
    layout: {
      width: 400,
      height: 200,
      modules: [{ name: "add", kind: "module", x: 220, y: 40, w: 140, h: 80 }],
      variables: [
        { name: "a", x: 20, y: 50, w: 96, h: 30 },
        { name: "b", x: 20, y: 110, w: 96, h: 30 },
      ],
      edges: [
        { from: { kind: "variable", name: "a" }, to: { kind: "module", name: "add", port: "a" } },
        { from: { kind: "variable", name: "b" }, to: { kind: "module", name: "add", port: "b" } },
      ],
    },
    nodes: { add: { op: "add", inputs: ["a", "b"], outputs: ["out"] } },
    textBoxes: [],
  };
}

function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** Install a global Worker fake for one test and restore the previous value. */
function withGlobalWorker(t, value) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, "Worker");
  const previous = globalThis.Worker;
  if (value === undefined) delete globalThis.Worker;
  else globalThis.Worker = value;
  t.after(() => {
    if (had) globalThis.Worker = previous;
    else delete globalThis.Worker;
  });
}

/** Browser-Worker-shaped fake: records construction, posts, termination. */
function makeFakeWorker({ failPost = false } = {}) {
  class FakeWorker {
    constructor(url, options) {
      this.url = url;
      this.options = options;
      this.onmessage = null;
      this.onerror = null;
      this.onmessageerror = null;
      this.posted = [];
      this.terminated = 0;
      FakeWorker.instances.push(this);
    }

    postMessage(payload) {
      if (failPost) throw new Error("DataCloneError: payload is not cloneable");
      this.posted.push(payload);
    }

    terminate() {
      this.terminated += 1;
    }

    receive(data) {
      this.onmessage?.({ data });
    }

    fail(error) {
      this.onerror?.({ error, message: error.message, preventDefault() {} });
    }

    failMessage(error) {
      this.onmessageerror?.({ error });
    }
  }
  FakeWorker.instances = [];
  return FakeWorker;
}

/**
 * Node worker_threads bootstrap that gives route-worker.mjs the browser worker
 * shape it uses: a `self` message scope with addEventListener/postMessage.
 * window and document are intentionally absent, so touching them would throw.
 */
const BOOTSTRAP = [
  'const { parentPort, workerData } = require("node:worker_threads");',
  "const pending = [];",
  "globalThis.self = {",
  "  onmessage: null,",
  "  addEventListener(type, fn) { if (type === 'message') this.onmessage = fn; },",
  "  postMessage(data) { parentPort.postMessage(data); },",
  "};",
  "parentPort.on('message', (data) => {",
  "  if (typeof globalThis.self.onmessage === 'function') globalThis.self.onmessage({ data });",
  "  else pending.push(data);",
  "});",
  "import(workerData.moduleUrl).then(() => {",
  "  for (const data of pending.splice(0)) globalThis.self.onmessage({ data });",
  "}, (error) => {",
  "  parentPort.postMessage({ error: { name: error.name, message: String(error.message || error) } });",
  "});",
].join("\n");

/** A browser-Worker-like facade backed by a real Node worker thread. */
function makeThreadWorker() {
  class ThreadBackedWorker {
    constructor(url, options) {
      this.url = url;
      this.options = options;
      this.onmessage = null;
      this.onerror = null;
      this.onmessageerror = null;
      this.terminated = 0;
      ThreadBackedWorker.instances.push(this);
      this.thread = new ThreadWorker(BOOTSTRAP, {
        eval: true,
        workerData: { moduleUrl: String(url) },
      });
      this.thread.on("message", (data) => this.onmessage?.({ data }));
      this.thread.on("error", (error) => this.onerror?.({
        error, message: error.message, preventDefault() {},
      }));
      this.thread.on("messageerror", (error) => this.onmessageerror?.({ error }));
    }

    postMessage(data) {
      this.thread.postMessage(data);
    }

    terminate() {
      this.terminated += 1;
      return this.thread.terminate();
    }
  }
  ThreadBackedWorker.instances = [];
  return ThreadBackedWorker;
}

// --- synchronous fallback ---------------------------------------------------

test("start returns false when Worker is unavailable and never calls onError", async (t) => {
  withGlobalWorker(t, undefined);
  const request = createRouteRequest();
  const calls = [];
  const started = request.start(
    fixture(),
    (routes) => calls.push(["result", routes]),
    (error) => calls.push(["error", error]),
  );
  assert.equal(started, false);
  await tick();
  assert.deepEqual(calls, []);
});

test("a throwing Worker constructor returns false, reports no error, then recovers", async (t) => {
  withGlobalWorker(t, class {
    constructor() {
      throw new Error("module workers unsupported");
    }
  });
  const request = createRouteRequest();
  const calls = [];
  assert.equal(request.start(
    fixture(),
    (routes) => calls.push(["result", routes]),
    (error) => calls.push(["error", error]),
  ), false);
  await tick();
  assert.deepEqual(calls, []);

  const FakeWorker = makeFakeWorker();
  globalThis.Worker = FakeWorker;
  const done = deferred();
  assert.equal(request.start(fixture(), done.resolve, (error) => calls.push(["error", error])), true);
  const worker = FakeWorker.instances[0];
  worker.receive([{ id: "recovered" }]);
  assert.deepEqual(await done.promise, [{ id: "recovered" }]);
  assert.deepEqual(calls, []);
  assert.equal(worker.terminated, 1);
});

test("a synchronous postMessage failure returns false, terminates that worker, and recovers", async (t) => {
  const FailingWorker = makeFakeWorker({ failPost: true });
  withGlobalWorker(t, FailingWorker);
  const request = createRouteRequest();
  const calls = [];
  assert.equal(request.start(
    fixture(),
    (routes) => calls.push(["result", routes]),
    (error) => calls.push(["error", error]),
  ), false);
  const failed = FailingWorker.instances[0];
  assert.equal(failed.terminated, 1);
  failed.receive([]);
  failed.fail(new Error("late"));
  await tick();
  assert.deepEqual(calls, []);

  const FakeWorker = makeFakeWorker();
  globalThis.Worker = FakeWorker;
  const done = deferred();
  assert.equal(request.start(fixture(), done.resolve, (error) => calls.push(["error", error])), true);
  FakeWorker.instances[0].receive([{ id: "recovered" }]);
  assert.deepEqual(await done.promise, [{ id: "recovered" }]);
  assert.deepEqual(calls, []);
});

// --- worker contract --------------------------------------------------------

test("start launches route-worker.mjs from import.meta.url as a module worker", (t) => {
  const FakeWorker = makeFakeWorker();
  withGlobalWorker(t, FakeWorker);
  const request = createRouteRequest();
  const payload = fixture();
  const result = deferred();
  assert.equal(request.start(payload, result.resolve, result.reject), true);
  assert.equal(FakeWorker.instances.length, 1);
  const worker = FakeWorker.instances[0];
  assert.ok(worker.url instanceof URL);
  assert.equal(worker.url.href, WORKER_URL.href);
  assert.deepEqual(worker.options, { type: "module" });
  assert.equal(worker.posted.length, 1);
  assert.deepEqual(worker.posted[0], payload);
  assert.equal(worker.terminated, 0);
  request.cancel();
  assert.equal(worker.terminated, 1);
});

test("cancel terminates the worker and suppresses late callbacks; later starts work", async (t) => {
  const FakeWorker = makeFakeWorker();
  withGlobalWorker(t, FakeWorker);
  const request = createRouteRequest();
  const calls = [];
  assert.equal(request.start(
    fixture(),
    (routes) => calls.push(["result", routes]),
    (error) => calls.push(["error", error]),
  ), true);
  const first = FakeWorker.instances[0];
  request.cancel();
  request.cancel();
  assert.equal(first.terminated, 1);
  first.receive([]);
  first.fail(new Error("late"));
  first.failMessage(new Error("late"));
  await tick();
  assert.deepEqual(calls, []);

  const done = deferred();
  assert.equal(request.start(fixture(), done.resolve, done.reject), true);
  const second = FakeWorker.instances[1];
  assert.notEqual(second, first);
  second.receive([{ id: "fresh" }]);
  assert.deepEqual(await done.promise, [{ id: "fresh" }]);
  assert.equal(calls.length, 0);
});

test("a consecutive start terminates the old worker and never fires its callbacks", async (t) => {
  const FakeWorker = makeFakeWorker();
  withGlobalWorker(t, FakeWorker);
  const request = createRouteRequest();
  const oldCalls = [];
  const current = deferred();
  assert.equal(request.start(
    fixture(),
    (routes) => oldCalls.push(["result", routes]),
    (error) => oldCalls.push(["error", error]),
  ), true);
  assert.equal(request.start(
    fixture(),
    current.resolve,
    (error) => oldCalls.push(["error", error]),
  ), true);
  const [oldWorker, newWorker] = FakeWorker.instances;
  assert.equal(oldWorker.terminated, 1);
  assert.equal(newWorker.terminated, 0);
  oldWorker.receive([{ stale: true }]);
  oldWorker.fail(new Error("stale"));
  oldWorker.failMessage(new Error("stale"));
  await tick();
  assert.deepEqual(oldCalls, []);

  newWorker.receive([{ current: true }]);
  assert.deepEqual(await current.promise, [{ current: true }]);
  assert.equal(newWorker.terminated, 1);
  newWorker.receive([{ after: "success" }]);
  await tick();
  assert.deepEqual(oldCalls, []);
});

// --- asynchronous failures and recovery ------------------------------------

test("an async worker error calls onError once, ignores later events, and the request recovers", async (t) => {
  const FakeWorker = makeFakeWorker();
  withGlobalWorker(t, FakeWorker);
  const request = createRouteRequest();
  const errors = [];
  const results = [];
  const failed = deferred();
  assert.equal(request.start(
    fixture(),
    (routes) => results.push(routes),
    (error) => {
      errors.push(error);
      failed.resolve(error);
    },
  ), true);
  const worker = FakeWorker.instances[0];
  worker.fail(new Error("route crashed"));
  worker.fail(new Error("route crashed again"));
  worker.receive([]);
  worker.failMessage(new Error("undecodable"));
  await failed.promise;
  await tick();
  assert.equal(results.length, 0);
  assert.equal(errors.length, 1);
  assert.ok(errors[0] instanceof Error);
  assert.match(errors[0].message, /route crashed/);
  assert.equal(worker.terminated, 1);

  const done = deferred();
  assert.equal(request.start(fixture(), done.resolve, (error) => errors.push(error)), true);
  FakeWorker.instances[1].receive([{ id: "recovered" }]);
  assert.deepEqual(await done.promise, [{ id: "recovered" }]);
  assert.equal(errors.length, 1);
});

test("a worker messageerror is reported through onError", async (t) => {
  const FakeWorker = makeFakeWorker();
  withGlobalWorker(t, FakeWorker);
  const request = createRouteRequest();
  const errors = [];
  const failed = deferred();
  assert.equal(request.start(
    fixture(),
    () => {},
    (error) => {
      errors.push(error);
      failed.resolve();
    },
  ), true);
  const worker = FakeWorker.instances[0];
  worker.failMessage(new Error("cannot deserialize worker reply"));
  await failed.promise;
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /cannot deserialize/);
  assert.equal(worker.terminated, 1);
});

test("a non-array worker message is an async error, not a result", async (t) => {
  const FakeWorker = makeFakeWorker();
  withGlobalWorker(t, FakeWorker);
  const request = createRouteRequest();
  const errors = [];
  const results = [];
  const failed = deferred();
  assert.equal(request.start(
    fixture(),
    (routes) => results.push(routes),
    (error) => {
      errors.push(error);
      failed.resolve();
    },
  ), true);
  const worker = FakeWorker.instances[0];
  worker.receive({ error: { name: "TypeError", message: "layout.edges is not iterable" } });
  await failed.promise;
  await tick();
  assert.equal(results.length, 0);
  assert.equal(errors.length, 1);
  assert.ok(errors[0] instanceof Error);
  assert.equal(errors[0].name, "TypeError");
  assert.match(errors[0].message, /not iterable/);
  assert.equal(worker.terminated, 1);
});

// --- real module worker ------------------------------------------------------

test("a real module worker loads route-worker.mjs and returns planEdgeRoutes routes", async (t) => {
  const RealWorker = makeThreadWorker();
  withGlobalWorker(t, RealWorker);
  const request = createRouteRequest();
  t.after(() => request.cancel());
  const payload = fixture();
  const expected = planEdgeRoutes(payload.layout, payload.nodes, payload.textBoxes);
  assert.equal(expected.length, 2);

  const routes = await new Promise((resolve, reject) => {
    assert.equal(request.start(payload, resolve, reject), true);
  });
  assert.ok(Array.isArray(routes));
  assert.equal(routes.length, 2);
  assert.deepEqual(routes, expected);
  assert.equal(routes[0].variable.name, "a");
  assert.equal(routes[1].variable.name, "b");
  assert.ok(routes.every((route) => route.obstacles.modules.length === 1));
  assert.equal(RealWorker.instances.length, 1);
  assert.equal(RealWorker.instances[0].url.href, WORKER_URL.href);
  assert.equal(RealWorker.instances[0].options.type, "module");
  assert.equal(RealWorker.instances[0].terminated, 1);

  // The request object is reusable after a successful pass.
  const second = await new Promise((resolve, reject) => {
    assert.equal(request.start(fixture(), resolve, reject), true);
  });
  assert.equal(second.length, 2);
  assert.equal(RealWorker.instances.length, 2);
});

test("a real worker reports planning errors asynchronously and recovers", async (t) => {
  const RealWorker = makeThreadWorker();
  withGlobalWorker(t, RealWorker);
  const request = createRouteRequest();
  t.after(() => request.cancel());
  const broken = {
    layout: { width: 10, height: 10, modules: [], variables: [], edges: null },
    nodes: {},
    textBoxes: [],
  };
  const results = [];
  const error = await new Promise((resolve) => {
    assert.equal(request.start(
      broken,
      (routes) => {
        results.push(routes);
        resolve(null);
      },
      resolve,
    ), true);
  });
  assert.ok(error instanceof Error, "onError must receive an Error");
  assert.match(error.message, /edges|iterable/i);
  assert.equal(results.length, 0);
  assert.equal(RealWorker.instances.length, 1);
  assert.equal(RealWorker.instances[0].terminated, 1);

  const payload = fixture();
  const routes = await new Promise((resolve, reject) => {
    assert.equal(request.start(payload, resolve, reject), true);
  });
  assert.equal(routes.length, 2);
  assert.deepEqual(routes, planEdgeRoutes(payload.layout, payload.nodes, payload.textBoxes));
  assert.equal(RealWorker.instances.length, 2);
});

test("route-worker.mjs is a DOM-free module worker entry", () => {
  const source = readFileSync(WORKER_URL, "utf8");
  assert.doesNotMatch(source, /\bwindow\b|\bdocument\b/);
  assert.match(source, /from\s+["']\.\/routing\.mjs["']/);
});
