import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as doc from "../../src/vari_ai/app/static/doc.mjs";
import * as ports from "../../src/vari_ai/app/static/dynamic-ports.mjs";
import * as history from "../../src/vari_ai/app/static/history.mjs";
import * as hints from "../../src/vari_ai/app/static/wire-hints.mjs";
import { wireEdgeStyles } from "../../src/vari_ai/app/static/edge-style-move.mjs";
import { nextNodeName } from "../../src/vari_ai/app/static/palette.mjs";

// Run the actual SVG handlers and edit transaction, without starting a server.
const app = readFileSync(new URL("../../src/vari_ai/app/static/app.mjs", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const functions = new Map([...app.matchAll(/^(?:async )?function (\w+)\([^]*?^}/gm)].map(m => [m[1], m[0]]));
const noop = () => {};
function surface() {
  const handlers = new Map();
  return { children: [], classList: { add: noop, remove: noop }, remove: noop, setAttribute: noop,
    append(...items) { this.children.push(...items); },
    addEventListener: (key, fn) => handlers.set(key, fn), removeEventListener: key => handlers.delete(key),
    fire: (key, extras = {}) => handlers.get(key)?.({ button: 0, pointerId: 1, clientX: 8, clientY: 9,
      stopPropagation: noop, preventDefault: noop, ...extras }),
  };
}

function canvas({ append = false, drafts = [], reject = false, locked = false, catalog = {} } = {}) {
  const model = doc.emptyDoc();
  for (const v of ["x", "y", "z", "a_out"]) doc.addVariable(model, [], v, { dtype: "float32" });
  doc.addModule(model, [], "a", "A", ["x"], append ? [] : ["y"], {});
  doc.addModule(model, [], "b", "B", ["x"], ["z"], {});
  const state = { doc: model, path: [], drafts: new Set(drafts.map(n => JSON.stringify([n]))),
    docVersion: 1, history: { epoch: 1 }, edgeStyles: new Map(), positions: new Map(), originHints: new Map(),
    portStage: null, fieldTimer: null, editBase: null, putInFlight: 0 };
  const calls = { undo: [], puts: [], errors: [], drop: { kind: "none" } };
  const win = surface();
  const env = { ...doc, ...ports, ...history, ...hints, nextNodeName, wireEdgeStyles, state, window: win,
    svg: surface(), svgEl: surface, svgText: surface, svgPoint: () => ({x: 1, y: 2}),
    graphCache: {}, edgeEditor: null,
    pruneEdgeStyles: styles => styles, renderPortStageHint: noop,
    PORT_HIT_RADIUS: 10, PORT_HALO_RADIUS: 9, PORT_RADIUS: 5, PORT_ADD_RADIUS: 7,
    wireHints: { targetFromPoint: () => calls.drop, clear: noop, show: p => { calls.hover = p; } },
    editBlocked: () => locked || !!state.portStage, isLockedView: () => locked,
    render: noop, renderBusy: noop, renderErrors: errors => { calls.errors = errors; },
    catalogEntry: op => catalog[op], catalogFields: () => [], adoptShapes: noop,
    recordUndo: (_, snapshot) => calls.undo.push(snapshot), selectedVariable: () => ({name: "x"}),
    putModel: async build => { const body = build(); calls.puts.push(body); return reject ? {ok: false} : {ok: true, doc: body}; },
  };
  const names = `portHotspot portAppend bindOutputDrag startWireDrag onWireDragMove onWireDragEnd
    onWireDragCancel onWireDragKey cancelWireDrag connectSelectedVariable wireVariable
    wireDraftReady appendWireOutput promoteDraft withoutOtherDrafts omitFactoryNulls
    cloneDoc currentScope samePath draftKey draftRefsFrom isDraft portPlanAt portIssuesNow portIssuesDetail
    portStageAllowsModule portStageCanContinue portStageAllowsWireDrag portStageAllowsKey portStageBlockedMessage
    beginPortStage cancelPortStage commitPortStage portScopeLabel withDrafts withoutDrafts snapshotLocal restoreLocal restoreAfterFailedWire
    undoSnapshot accepted issue payloadErrors messageOf round`.split(/\s+/);
  const body = names.map(n => functions.get(n)).join("\n");
  const api = new Function(...Object.keys(env), body + "\nreturn {portHotspot, portAppend, startWireDrag, cancelPortStage};")(...Object.values(env));
  const source = (append ? api.portAppend : api.portHotspot)({name:"a"}, 10, 20, "outputs", 0, append ? "" : "y").children.at(-1);
  async function drop(target) {
    source.fire("pointerdown");
    assert.ok(state.wireDrag, "output port did not start a wire");
    calls.drop = target;
    win.fire("pointermove");
    assert.equal(calls.hover.output.module, "a");
    await win.fire("pointerup");
    assert.equal(state.wireDrag, null);
  }
  return { state, calls, source, win, drop, api };
}

const input = (index = 0) => ({kind:"port", module:"b", portKind:"inputs", index, append:index === 1});
const variable = name => ({kind:"variable", name});

test("drag output or output + to a chip, preserving the variable declaration", async () => {
  for (const append of [false, true]) {
    const {drop, state, calls} = canvas({append});
    await drop(variable("a_out"));
    assert.deepEqual(state.doc.modules.a.outputs, ["a_out"]);
    assert.equal(calls.puts.length, 1);
    assert.equal(calls.undo.length, 1);
    assert.deepEqual(history.restoreSnapshot(calls.undo[0]).doc.modules.a.outputs, append ? [] : ["y"]);
  }
});

test("an existing output fans out to an input or input + without another variable", async () => {
  for (const i of [0,1]) {
    const {drop, state, calls} = canvas();
    await drop(input(i));
    assert.deepEqual(state.doc.modules.b.inputs, i ? ["x","y"] : ["y"]);
    assert.equal(Object.keys(state.doc.variables).length, 4);
    assert.equal(calls.puts.length, 1);
  }
});

test("output + creates one fresh intermediate, commits both ports together and undoes as one", async () => {
  const {drop, state, calls} = canvas({append:true});
  const original = state.doc;
  await drop(input(1));
  assert.equal(calls.puts.length, 1);
  const [name] = state.doc.modules.a.outputs;
  assert.ok(name && !Object.hasOwn(original.variables, name));
  assert.equal(state.doc.modules.b.inputs[1], name);
  assert.deepEqual(state.doc.variables[name], {dtype:"float32"});
  assert.deepEqual(calls.puts[0], state.doc);
  assert.equal(calls.undo.length, 1);
  assert.deepEqual(history.restoreSnapshot(calls.undo[0]).doc, original);
});

test("rejection cannot leave a dangling variable, partial port or undo entry", async () => {
  for (const drafts of [[], ["a"], ["b"]]) {
    const {drop, state, calls} = canvas({append:true, reject:true, drafts});
    const original = state.doc;
    await drop(input());
    assert.deepEqual(state.doc, original);
    assert.equal(calls.undo.length, 0);
    assert.ok(calls.errors.length);
  }
});

test("a filled output cannot grow past its builtin limit or replace a variable still in use", async () => {
  const {drop, state, calls, api, win} = canvas();
  state.doc.modules.a = {op:"add", inputs:["x","x"], outputs:["y"]};
  state.doc.modules.b.inputs = ["y"];
  const original = state.doc;
  await drop(variable("a_out"));
  assert.ok(calls.errors.length);
  calls.errors = [];
  const plus = api.portAppend({name:"a"}, 10, 20, "outputs", 1).children.at(-1);
  plus.fire("pointerdown");
  calls.drop = input(1);
  await win.fire("pointerup");
  assert.match(calls.errors[0].message, /已满/);
  assert.equal(calls.puts.length + calls.undo.length, 0);
  assert.deepEqual(state.doc, original);
});

test("cancelled output drags cannot accidentally connect the selected variable on release", () => {
  for (const end of ["keydown", "pointerup", "blur", "pointercancel"]) {
    const {source, win, calls} = canvas();
    source.fire("pointerdown");
    win.fire(end, {key:"Escape"});
    source.fire("click");
    assert.equal(calls.puts.length + calls.errors.length, 0, end);
  }
});

test("a regular click on an output still binds the selected variable; a variable socket still starts wires", async () => {
  const {source, win, calls, state, api} = canvas();
  state.doc.modules.a.inputs = [];
  source.fire("pointerdown");
  calls.drop = {kind:"port", module:"a", portKind:"outputs", index:0, append:false};
  win.fire("pointerup");
  assert.equal(calls.puts.length, 0);
  source.fire("click");
  await Promise.resolve();
  assert.deepEqual(calls.puts[0].modules.a.outputs, ["x"]);
  api.startWireDrag("y", {x:0,y:0}, {pointerId:1});
  calls.drop = input();
  await win.fire("pointerup");
  assert.deepEqual(calls.puts[1].modules.b.inputs, ["y"]);
});

test("drag inside a child scope avoids outer declarations and leaves the parent alone", async () => {
  const {drop, state} = canvas({append:true});
  const modules = state.doc.modules;
  state.doc.modules = {box: {variables:{}, modules}};
  state.path = ["box"];
  await drop(input(1));
  const box = state.doc.modules.box;
  const [name] = box.modules.a.outputs;
  assert.equal(name, "a_out_2");
  assert.ok(Object.hasOwn(box.variables, name));
  assert.equal(box.modules.b.inputs[1], name);
  assert.ok(!Object.hasOwn(state.doc.variables, name));
});

test("a coupled port repair can be cancelled together with its automatic variable", async () => {
  const B = {op:"B", ports:{inputs:{mode:"dynamic",min:1,max:null},outputs:{mode:"matchInputs"}}};
  const {drop, state, calls, api} = canvas({append:true, catalog:{B}});
  const original = state.doc;
  await drop(input(1));
  assert.ok(state.portStage);
  assert.equal(calls.puts.length, 0);
  assert.ok(api.cancelPortStage());
  assert.deepEqual(state.doc, original);
  assert.equal(calls.undo.length, 0);
});

test("an imported zero-input source and zero-output sink defer arity checks to the backend", async () => {
  const {drop, state, calls} = canvas({append:true, drafts:["a","b"]});
  state.doc.modules.a.inputs = [];
  state.doc.modules.b.outputs = [];
  await drop(input());
  assert.equal(calls.puts.length, 1);
  assert.equal(state.drafts.size, 0);
  assert.deepEqual(calls.puts[0].modules.a.outputs, calls.puts[0].modules.b.inputs);
});

test("unfinished legacy draft pairs keep both local ends when their arity is not yet accepted", async () => {
  const {drop, state, calls} = canvas({append:true, drafts:["a","b"], reject:true});
  state.doc.modules.a.inputs = [];
  state.doc.modules.b.outputs = [];
  await drop(input());
  assert.equal(state.drafts.size, 2);
  assert.equal(calls.undo.length, 1);
  const [name] = state.doc.modules.a.outputs;
  assert.ok(name && state.doc.variables[name]);
  assert.deepEqual(state.doc.modules.b.inputs, [name]);
});

test("the final staged edit includes the newly complete draft in the same submission", async () => {
  const {drop, state, calls} = canvas({append:true, drafts:["a"]});
  state.portStage = {involved:new Set(["a","b"].map(n => JSON.stringify([n]))), undoPath:[], undoEpoch:1};
  await drop(input());
  assert.equal(calls.puts.length, 1);
  assert.deepEqual(Object.keys(calls.puts[0].modules).sort(), ["a","b"]);
  assert.equal(state.drafts.size, 0);
  assert.equal(state.portStage, null);
  assert.equal(calls.undo.length, 1);
});

test("self-wires, another writer, read-only boundary and invalid drops never change the model", async () => {
  for (const t of [{...input(),module:"a"},{...input(),portKind:"outputs"},variable("z"),variable("x"),
      {kind:"none"},{kind:"subgraph"}]) {
    const {drop, state, calls} = canvas({append:true});
    const original = state.doc;
    await drop(t);
    assert.deepEqual(state.doc, original);
    assert.equal(calls.puts.length + calls.undo.length, 0);
  }
});

test("right button, lock, cancel and ordinary clicks do not spuriously rewire", () => {
  const locked = canvas({locked:true});
  locked.source.fire("pointerdown");
  assert.ok(!locked.state.wireDrag);
  const {source, win, state, calls} = canvas();
  source.fire("pointerdown", {button:2});
  assert.ok(!state.wireDrag);
  for (const key of ["blur", "pointercancel", "keydown"]) {
    source.fire("pointerdown");
    assert.ok(state.wireDrag);
    win.fire(key, {key:"Escape"});
    assert.equal(state.wireDrag, null);
  }
  assert.equal(calls.puts.length, 0);
});

test("two new operators can be joined before their other ports are complete", async () => {
  const {drop, state, calls} = canvas({append:true, drafts:["a","b"]});
  state.doc.modules.a = {op:"mul", inputs:[], outputs:[]};
  state.doc.modules.b = {op:"add", inputs:[], outputs:[]};
  await drop(input());
  assert.equal(calls.puts.length, 0);
  assert.equal(calls.undo.length, 1);
  assert.equal(state.drafts.size, 2);
  const [name] = state.doc.modules.a.outputs;
  assert.ok(name && state.doc.variables[name]);
  assert.deepEqual(state.doc.modules.b.inputs, [name]);
});

test("a single PUT promotes only completed drafts including a newly filled source", async () => {
  for (const drafts of [["a"], ["b"], ["a","b"]]) {
    const {drop, state, calls} = canvas({append:true, drafts});
    state.doc.modules.a = {op:"add", inputs:["x","x"], outputs:[]};
    state.doc.modules.b = {op:"mul", inputs:["x"], outputs:["z"]};
    state.doc.variables.x.dtype = "float64";
    await drop(input(1));
    assert.equal(calls.puts.length, 1);
    assert.equal(state.drafts.size, 0);
    assert.equal(calls.undo.length, 1);
    const [name] = calls.puts[0].modules.a.outputs;
    assert.deepEqual(calls.puts[0].modules.b.inputs, ["x",name]);
    assert.deepEqual(state.doc.variables[name], {dtype:"float64"});
  }
});

test("refuse full output and input before creating any intermediate", async () => {
  for (const module of ["a", "b"]) {
    const {drop, state, calls} = canvas({append:true});
    if (module === "a") state.doc.modules.a = {op:"add", inputs:["x","x"], outputs:["y"]};
    else state.doc.modules.b = {op:"mul", inputs:["x","x"], outputs:["z"]};
    const original = state.doc;
    await drop({...input(1), index:state.doc.modules.b.inputs.length});
    assert.equal(state.doc, original);
    assert.equal(calls.undo.length + calls.puts.length, 0);
    assert.ok(calls.errors.length);
  }
});
