import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  normalizeEmbeddedValue,
  normalizeEmbeddedMap,
  embeddedDefaults,
  embeddedFromNode,
  embeddedNames,
  embeddedRowsForInsert,
  embeddedRowsForInstance,
  readEmbeddedRows,
  embeddedRequestValues,
  embeddedShapeHint,
  embeddedShapeHints,
  embeddedShapeText,
  parseEmbeddedShapeText,
  embeddedBindingKey,
  mergePublishRows,
  embeddedInputsOf,
  publishPortsRequest,
  embeddedPublishNote,
  embeddedUpgradeChanges,
  embeddedUpgradeNotes,
} from "../../src/vari_ai/app/static/embedded-variables.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const STATIC = join(HERE, "../../src/vari_ai/app/static");

const VERSION = {
  embeddedVariables: {
    W: { dtype: "float32", shape: [64, 128] },
    b: { dtype: "float32", shape: [128] },
  },
};

const NODE = {
  variables: {
    W: { dtype: "float64", shape: [64, 256], embedded: "W", description: "权重" },
    b: { dtype: "float32", shape: [256], embedded: "b" },
    helper: { dtype: "int32", shape: [2] },
  },
  modules: {},
};

const CANDIDATES = [
  { key: "W", direction: "input", defaultName: "W", dtype: "float32", shape: [64, 128] },
  { key: "X", direction: "input", defaultName: "X", dtype: "float32", shape: [8, 64] },
  { key: "b", direction: "input", defaultName: "b", dtype: "float32", shape: [128] },
  { key: "Y", direction: "output", defaultName: "Y", dtype: "float32", shape: [8, 128] },
];

const PREVIOUS = {
  inputs: [
    { portId: "p_w", name: "W" },
    { portId: "p_x", name: "X" },
    { portId: "p_b", name: "b" },
  ],
  outputs: [{ portId: "p_y", name: "Y" }],
};

test("normalize embedded values: dtype trimmed, [] scalar kept, missing shape omitted, invalid rejected", () => {
  assert.deepEqual(
    normalizeEmbeddedValue({ dtype: " float32 ", shape: [64, 128] }),
    { dtype: "float32", shape: [64, 128] },
  );
  // [] is an explicit scalar pin and must not collapse into "no shape".
  assert.deepEqual(normalizeEmbeddedValue({ dtype: "float32", shape: [] }), { dtype: "float32", shape: [] });
  assert.deepEqual(normalizeEmbeddedValue({ dtype: "float32", shape: null }), { dtype: "float32" });
  assert.deepEqual(normalizeEmbeddedValue({ dtype: "float32" }), { dtype: "float32" });
  assert.deepEqual(normalizeEmbeddedValue({ dtype: "float32", shape: undefined }), { dtype: "float32" });
  assert.deepEqual(
    normalizeEmbeddedValue({ dtype: "float32", shape: ["N", 4] }),
    { dtype: "float32", shape: ["N", 4] },
  );
  assert.equal(normalizeEmbeddedValue({ dtype: "  " }), null);
  assert.equal(normalizeEmbeddedValue({}), null);
  assert.equal(normalizeEmbeddedValue(null), null);
  assert.equal(normalizeEmbeddedValue([1, 2]), null);
  // A malformed shape is dropped as "not declared" rather than half-copied.
  assert.deepEqual(normalizeEmbeddedValue({ dtype: "float32", shape: [64, null] }), { dtype: "float32" });
});

test("normalizeEmbeddedMap keeps only valid entries and is prototype-safe", () => {
  const raw = JSON.parse(
    '{"__proto__":{"dtype":"float32"},"W":{"dtype":"float32","shape":[2]},"bad":{"dtype":""}}',
  );
  const map = normalizeEmbeddedMap(raw);
  assert.deepEqual(Object.keys(map).sort(), ["W", "__proto__"]);
  assert.deepEqual(map["__proto__"], { dtype: "float32" });
  assert.equal(Object.getPrototypeOf(map), Object.prototype);
  assert.equal({}.dtype, undefined);
  assert.deepEqual(normalizeEmbeddedMap(null), {});
  assert.deepEqual(normalizeEmbeddedMap({ W: null }), {});
});

test("embeddedDefaults reads version record first, then versionMeta", () => {
  assert.deepEqual(embeddedDefaults(VERSION), {
    W: { dtype: "float32", shape: [64, 128] },
    b: { dtype: "float32", shape: [128] },
  });
  assert.deepEqual(
    embeddedDefaults({ versionMeta: { embeddedVariables: { k: { dtype: "int32" } } } }),
    { k: { dtype: "int32" } },
  );
  assert.deepEqual(embeddedDefaults(null), {});
  assert.deepEqual(embeddedDefaults({ embeddedVariables: {} }), {});
  assert.deepEqual(
    embeddedDefaults({
      embeddedVariables: { W: { dtype: "float64" } },
      versionMeta: { embeddedVariables: { W: { dtype: "float32" } } },
    }),
    { W: { dtype: "float64" } },
  );
});

test("embeddedFromNode reads current values by stable key, skipping unmarked variables", () => {
  const before = JSON.stringify(NODE);
  const current = embeddedFromNode(NODE);
  assert.deepEqual(current, {
    W: { dtype: "float64", shape: [64, 256] },
    b: { dtype: "float32", shape: [256] },
  });
  assert.deepEqual(embeddedNames(NODE), { W: "W", b: "b" });
  assert.equal(JSON.stringify(NODE), before, "pure helper must not mutate the instance node");
  // Missing/empty/non-string embedded marks and duplicate stable keys are ignored.
  const weird = { variables: {
    a: { dtype: "float32", embedded: "" },
    b: { dtype: "float32", embedded: 7 },
    c: { dtype: "float32" },
    first: { dtype: "float32", shape: [], embedded: "K" },
    second: { dtype: "int32", shape: [9], embedded: "K" },
  } };
  assert.deepEqual(embeddedFromNode(weird), { K: { dtype: "float32", shape: [] } });
  assert.deepEqual(embeddedNames(weird), { K: "first" });
  assert.deepEqual(embeddedFromNode(null), {});
  assert.deepEqual(embeddedFromNode({}), {});
});

test("insert rows start from library defaults", () => {
  const rows = embeddedRowsForInsert(VERSION);
  assert.deepEqual(rows.map((r) => r.key), ["W", "b"]);
  assert.deepEqual(rows[0], {
    key: "W", actualName: "W", dtype: "float32", shapeText: "64, 128",
    defaultDtype: "float32", defaultShapeText: "64, 128", hasDefault: true,
  });
  assert.equal(rows[1].shapeText, "128");
  assert.deepEqual(embeddedRowsForInsert({}), []);
  assert.deepEqual(embeddedRowsForInsert({ embeddedVariables: { A: { dtype: "float32", shape: ["B", 7] } } })[0].shapeText, "B, 7");
  // A scalar default stays visible as [] (blank means missing, not scalar).
  const scalarRows = embeddedRowsForInsert({ embeddedVariables: { S: { dtype: "float32", shape: [] } } });
  assert.equal(scalarRows[0].shapeText, "[]");
  assert.equal(scalarRows[0].defaultShapeText, "[]");
});

test("instance rows start from current values, keep defaults and actual names", () => {
  const rows = embeddedRowsForInstance(VERSION, NODE);
  assert.deepEqual(rows.map((r) => r.key), ["W", "b"]);
  assert.deepEqual(rows[0], {
    key: "W", actualName: "W", dtype: "float64", shapeText: "64, 256",
    defaultDtype: "float32", defaultShapeText: "64, 128", hasDefault: true,
  });
  assert.equal(rows[1].dtype, "float32");
  assert.equal(rows[1].shapeText, "256");
  // An embedded variable currently without a shape is a meaningful empty shape.
  const unpinned = embeddedRowsForInstance(VERSION, {
    variables: { W: { dtype: "float64", embedded: "W" }, b: { dtype: "float32", shape: [128], embedded: "b" } },
  });
  assert.equal(unpinned[0].shapeText, "");
  assert.equal(unpinned[0].defaultShapeText, "64, 128");
  // Explicit scalar shape [] is displayed as [] and survives rows.
  const scalar = embeddedRowsForInstance({}, {
    variables: { S: { dtype: "float64", shape: [], embedded: "S" } },
  });
  assert.equal(scalar[0].shapeText, "[]");
  assert.deepEqual(embeddedFromNode({ variables: { S: { dtype: "float64", shape: [], embedded: "S" } } }), {
    S: { dtype: "float64", shape: [] },
  });
  // Actual local names may differ from the stable key after conflict renaming.
  const renamed = embeddedRowsForInstance(VERSION, {
    variables: { W_2: { dtype: "float64", shape: [64, 256], embedded: "W" }, b: { dtype: "float32", shape: [128], embedded: "b" } },
  });
  assert.equal(renamed[0].actualName, "W_2");
  // Current-only keys remain editable after the library source disappeared.
  const extra = embeddedRowsForInstance({}, {
    variables: { Q: { dtype: "int32", shape: [3], embedded: "Q" } },
  });
  assert.deepEqual(extra, [{
    key: "Q", actualName: "Q", dtype: "int32", shapeText: "3",
    defaultDtype: "", defaultShapeText: "", hasDefault: false,
  }]);
  assert.deepEqual(embeddedRowsForInstance(VERSION, { variables: {} }), [
    { key: "W", actualName: "W", dtype: "float32", shapeText: "64, 128",
      defaultDtype: "float32", defaultShapeText: "64, 128", hasDefault: true },
    { key: "b", actualName: "b", dtype: "float32", shapeText: "128",
      defaultDtype: "float32", defaultShapeText: "128", hasDefault: true },
  ]);
});

test("readEmbeddedRows parses text fields and reports local errors by key", () => {
  const rows = embeddedRowsForInsert(VERSION);
  const ok = readEmbeddedRows(rows);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.values, {
    W: { dtype: "float32", shape: [64, 128] },
    b: { dtype: "float32", shape: [128] },
  });
  rows[0].dtype = "  ";
  rows[1].shapeText = "8, B, 2";
  const bad = readEmbeddedRows(rows);
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.errors.map((e) => [e.key, e.field]), [["W", "dtype"]]);
  assert.match(bad.errors[0].message, /dtype/);
  assert.deepEqual(bad.values.b, { dtype: "float32", shape: [8, "B", 2] });
  rows[0].dtype = "float64";
  rows[0].shapeText = "";
  assert.deepEqual(readEmbeddedRows(rows).values.W, { dtype: "float64" });
  // [] / [ ] is an explicit scalar; blank stays "no shape".
  rows[0].shapeText = "[]";
  assert.deepEqual(readEmbeddedRows(rows).values.W, { dtype: "float64", shape: [] });
  rows[0].shapeText = " [ ] ";
  assert.deepEqual(readEmbeddedRows(rows).values.W, { dtype: "float64", shape: [] });
  rows[0].shapeText = "64, 128";
  assert.deepEqual(readEmbeddedRows(rows).values.W, { dtype: "float64", shape: [64, 128] });
  assert.equal(embeddedShapeText([]), "[]");
  assert.equal(embeddedShapeText([8, 64]), "8, 64");
  assert.equal(embeddedShapeText(null), "");
  assert.deepEqual(parseEmbeddedShapeText(""), { ok: true, shape: null });
  assert.deepEqual(parseEmbeddedShapeText("[]"), { ok: true, shape: [] });
  assert.deepEqual(parseEmbeddedShapeText(" 8, N "), { ok: true, shape: [8, "N"] });
});

test("insert request omits untouched rows and sends full replacement objects", () => {
  const rows = embeddedRowsForInsert(VERSION);
  const unchanged = embeddedRequestValues(rows, { baseline: embeddedDefaults(VERSION), defaults: embeddedDefaults(VERSION) });
  assert.equal(unchanged.ok, true);
  assert.equal(unchanged.hasChanges, false);
  assert.deepEqual(unchanged.values, {});
  rows[0].dtype = "float64";
  rows[0].shapeText = "64, 256";
  const changed = embeddedRequestValues(rows, { baseline: embeddedDefaults(VERSION), defaults: embeddedDefaults(VERSION) });
  assert.equal(changed.hasChanges, true);
  assert.deepEqual(changed.values, { W: { dtype: "float64", shape: [64, 256] } });
  // Omitting shape is a full replacement that removes the declaration.
  rows[0].dtype = "float32";
  rows[0].shapeText = "";
  assert.deepEqual(
    embeddedRequestValues(rows, { baseline: embeddedDefaults(VERSION), defaults: embeddedDefaults(VERSION) }).values,
    { W: { dtype: "float32" } },
  );
  // Back to the default is simply "unchanged" on insert (no null needed).
  rows[0].dtype = "float32";
  rows[0].shapeText = "64, 128";
  assert.deepEqual(
    embeddedRequestValues(rows, { baseline: embeddedDefaults(VERSION), defaults: embeddedDefaults(VERSION) }).values,
    {},
  );
  // An explicit scalar default stays untouched; clearing the box replaces it with
  // a no-shape declaration (without a shape key at all).
  const scalarDefs = { S: { dtype: "float32", shape: [] } };
  const scalarRows = embeddedRowsForInsert({ embeddedVariables: scalarDefs });
  assert.equal(embeddedRequestValues(scalarRows, { baseline: scalarDefs, defaults: scalarDefs }).hasChanges, false);
  scalarRows[0].shapeText = "";
  let scalarReq = embeddedRequestValues(scalarRows, { baseline: scalarDefs, defaults: scalarDefs });
  assert.deepEqual(scalarReq.values, { S: { dtype: "float32" } });
  assert.equal(Object.hasOwn(scalarReq.values.S, "shape"), false);
  scalarRows[0].shapeText = "[]";
  assert.equal(embeddedRequestValues(scalarRows, { baseline: scalarDefs, defaults: scalarDefs }).hasChanges, false);
});

test("instance request sends null to clear an override and keeps real overrides", () => {
  const defaults = embeddedDefaults(VERSION);
  const baseline = embeddedFromNode(NODE);
  const rows = embeddedRowsForInstance(VERSION, NODE);
  assert.equal(
    embeddedRequestValues(rows, { baseline, defaults, restoreWithNull: true }).hasChanges,
    false,
  );
  // Changing only b keeps W untouched; b is a full replacement with a new shape.
  rows[1].shapeText = "512";
  let result = embeddedRequestValues(rows, { baseline, defaults, restoreWithNull: true });
  assert.deepEqual(result.values, { b: { dtype: "float32", shape: [512] } });
  // Resetting W to its library default sends null so the engine clears the override.
  rows[0].dtype = "float32";
  rows[0].shapeText = "64, 128";
  result = embeddedRequestValues(rows, { baseline, defaults, restoreWithNull: true });
  assert.deepEqual(result.values, { W: null, b: { dtype: "float32", shape: [512] } });
  // An instance whose current values already equal the library defaults has
  // no real override: editing and restoring the same text changes nothing.
  const equalNode = { variables: {
    W: { dtype: "float32", shape: [64, 128], embedded: "W" },
    b: { dtype: "float32", shape: [128], embedded: "b" },
  } };
  const equalRows = embeddedRowsForInstance(VERSION, equalNode);
  const equalBaseline = embeddedFromNode(equalNode);
  assert.equal(
    embeddedRequestValues(equalRows, { baseline: equalBaseline, defaults, restoreWithNull: true }).hasChanges,
    false,
  );
  equalRows[1].shapeText = "256";
  assert.deepEqual(
    embeddedRequestValues(equalRows, { baseline: equalBaseline, defaults, restoreWithNull: true }).values,
    { b: { dtype: "float32", shape: [256] } },
  );
  equalRows[1].shapeText = "128";
  assert.equal(
    embeddedRequestValues(equalRows, { baseline: equalBaseline, defaults, restoreWithNull: true }).hasChanges,
    false,
  );
  // A default-only row (the instance currently lacks that declaration) is
  // already at its default and must not look dirty or send a spurious null.
  const missingRows = embeddedRowsForInstance(VERSION, { variables: {} });
  assert.equal(
    embeddedRequestValues(missingRows, { baseline: {}, defaults, restoreWithNull: true }).hasChanges,
    false,
  );
  // Explicit scalar [] and a missing shape are distinct states: clearing a
  // scalar pin sends a shape-less replacement, and resetting a missing shape
  // to a scalar default sends null.
  const scalarDefaults = { S: { dtype: "float32", shape: [] } };
  const scalarNode = { variables: { S: { dtype: "float32", shape: [], embedded: "S" } } };
  const scalarRows = embeddedRowsForInstance({ embeddedVariables: scalarDefaults }, scalarNode);
  assert.equal(scalarRows[0].shapeText, "[]");
  assert.equal(
    embeddedRequestValues(scalarRows, { baseline: embeddedFromNode(scalarNode), defaults: scalarDefaults, restoreWithNull: true }).hasChanges,
    false,
  );
  scalarRows[0].shapeText = "";
  let scalarResult = embeddedRequestValues(scalarRows, { baseline: embeddedFromNode(scalarNode), defaults: scalarDefaults, restoreWithNull: true });
  assert.deepEqual(scalarResult.values, { S: { dtype: "float32" } });
  assert.equal(Object.hasOwn(scalarResult.values.S, "shape"), false);
  scalarRows[0].shapeText = "[]";
  assert.equal(
    embeddedRequestValues(scalarRows, { baseline: embeddedFromNode(scalarNode), defaults: scalarDefaults, restoreWithNull: true }).hasChanges,
    false,
  );
  // Current has no shape (blank), the scalar default is []: resetting it is a
  // real change and sends null so the engine restores the scalar pin.
  const missingScalarNode = { variables: { S: { dtype: "float32", embedded: "S" } } };
  const missingScalarRows = embeddedRowsForInstance({ embeddedVariables: scalarDefaults }, missingScalarNode);
  assert.equal(missingScalarRows[0].shapeText, "");
  assert.equal(
    embeddedRequestValues(missingScalarRows, { baseline: embeddedFromNode(missingScalarNode), defaults: scalarDefaults, restoreWithNull: true }).hasChanges,
    false,
  );
  missingScalarRows[0].shapeText = "[]";
  const missingScalarReq = embeddedRequestValues(missingScalarRows, {
    baseline: embeddedFromNode(missingScalarNode), defaults: scalarDefaults, restoreWithNull: true,
  });
  assert.deepEqual(missingScalarReq.values, { S: null });
  // A declaration absent from the instance is already at its scalar default.
  const defaultOnlyRows = embeddedRowsForInstance({ embeddedVariables: scalarDefaults }, { variables: {} });
  assert.equal(defaultOnlyRows[0].shapeText, "[]");
  assert.equal(
    embeddedRequestValues(defaultOnlyRows, { baseline: {}, defaults: scalarDefaults, restoreWithNull: true }).hasChanges,
    false,
  );
  // Invalid input produces errors and never a partial request body.
  rows[0].dtype = "";
  const invalid = embeddedRequestValues(rows, { baseline, defaults, restoreWithNull: true });
  assert.equal(invalid.ok, false);
  assert.deepEqual(invalid.errors.map((e) => e.key), ["W"]);
});

test("shape hints follow actual local names and never borrow a root shadow", () => {
  const preview = {
    shapes: { W: [999, 999], b: [1] },
    scope_shapes: {
      "": { W: [1, 2], b: [3] },
      "inst": { W_2: [64, 128], b: [128], internal: [5] },
      "outer/inst": { W: [64, 64] },
    },
  };
  assert.deepEqual(embeddedShapeHint(preview, "W", "W_2", ["inst"]), [64, 128]);
  assert.deepEqual(embeddedShapeHint(preview, "W", "W_2", "inst"), [64, 128]);
  assert.deepEqual(embeddedShapeHint(preview, "W", "W_2", ["outer", "inst"]), [64, 64]);
  // The instance scope table is authoritative: no fallback to the root W.
  assert.equal(embeddedShapeHint(preview, "W", "W", ["inst"]), null);
  // A missing instance table is unknown, not a borrowed root shape.
  assert.equal(embeddedShapeHint(preview, "W", "W_2", ["elsewhere"]), null);
  const rows = [{ key: "W", actualName: "W_2" }, { key: "b", actualName: "b" }, { key: "Q", actualName: "Q" }];
  assert.deepEqual(embeddedShapeHints(preview, rows, { path: [], name: "inst" }), {
    W: [64, 128], b: [128],
  });
  assert.deepEqual(
    embeddedShapeHints({ shapes: { A: [2, 3] } }, [{ key: "A", actualName: "A" }], { path: [], name: "n" }),
    { A: [2, 3] },
  );
  // insert preview supplies embeddedNames when a local was renamed on conflict;
  // it wins over the row's placeholder actualName.
  const insertPreview = {
    embeddedNames: { W: "W_3" },
    scope_shapes: { "outer/inst": { W_3: [64, 256], b: [256] } },
  };
  assert.deepEqual(
    embeddedShapeHints(insertPreview, [{ key: "W", actualName: "W" }, { key: "b", actualName: "b" }],
      { path: ["outer"], name: "inst" }),
    { W: [64, 256], b: [256] },
  );
  // A scalar ([]) inferred in the instance scope is a known hint, not unknown.
  const scalarPreview = { scope_shapes: { inst: { S: [], T: [2] } } };
  assert.deepEqual(embeddedShapeHint(scalarPreview, "S", "S", ["inst"]), []);
  assert.deepEqual(
    embeddedShapeHints(scalarPreview, [{ key: "S", actualName: "S" }, { key: "T", actualName: "T" }], { path: [], name: "inst" }),
    { S: [], T: [2] },
  );
});

test("publish rows keep names, order, inheritance and embedded flags across previews", () => {
  let rows = mergePublishRows([], CANDIDATES, PREVIOUS);
  assert.deepEqual(rows.map((r) => r.key), ["W", "X", "b", "Y"]);
  assert.deepEqual(rows[0].options, [
    { portId: "p_w", name: "W" }, { portId: "p_x", name: "X" }, { portId: "p_b", name: "b" },
  ]);
  assert.equal(rows[0].embedded, false);
  assert.equal(rows[3].embedded, false);
  // User reorders to b, W, X, Y, renames and maybe inherits, then embeds W and b.
  rows = [rows[2], rows[0], rows[1], rows[3]];
  rows[0].name = "偏置 b"; rows[0].inherit = "p_b"; rows[0].embedded = true;
  rows[1].name = "权重 W"; rows[1].inherit = "p_w"; rows[1].embedded = true;
  rows[2].name = "输入 X";
  rows[3].name = "输出 Y";
  const sent = publishPortsRequest(rows);
  assert.deepEqual(sent.embeddedInputs, ["b", "W"]);
  assert.deepEqual(sent.ports, {
    inputs: [{ key: "X", name: "输入 X" }],
    outputs: [{ key: "Y", name: "输出 Y" }],
  });
  // Embedded rows never enter portMap, even when an old inheritance was chosen.
  assert.deepEqual(sent.portMap, {});
  // The next preview omits embedded candidates; rows and their order must survive.
  const remaining = CANDIDATES.filter((c) => c.key === "X" || c.key === "Y");
  rows = mergePublishRows(rows, remaining, PREVIOUS);
  assert.deepEqual(rows.map((r) => r.key), ["b", "W", "X", "Y"]);
  assert.deepEqual(rows.map((r) => r.name), ["偏置 b", "权重 W", "输入 X", "输出 Y"]);
  assert.deepEqual(rows.map((r) => r.embedded), [true, true, false, false]);
  assert.equal(rows[0].inherit, "p_b");
  assert.equal(rows[1].inherit, "p_w");
  // Unchecking b puts it back as an external input in its row position.
  rows[0].embedded = false;
  const again = publishPortsRequest(rows);
  assert.deepEqual(again.embeddedInputs, ["W"]);
  assert.deepEqual(again.ports.inputs.map((e) => e.key), ["b", "X"]);
  assert.deepEqual(again.portMap, { b: "p_b" });
  // A full candidate list after another preview still keeps the user order/names.
  rows = mergePublishRows(rows, CANDIDATES, PREVIOUS);
  assert.deepEqual(rows.map((r) => r.key), ["b", "W", "X", "Y"]);
  assert.deepEqual(rows.map((r) => r.name), ["偏置 b", "权重 W", "输入 X", "输出 Y"]);
  // Stale inheritance that no longer exists on the target falls back to new port.
  rows[0].inherit = "p_gone";
  rows = mergePublishRows(rows, CANDIDATES, { inputs: [{ portId: "p_x", name: "X" }], outputs: [] });
  assert.equal(rows[0].inherit, "");
  assert.deepEqual(rows[0].options, [{ portId: "p_x", name: "X" }]);
  // Existing non-embedded rows whose candidate truly vanished are dropped.
  rows = mergePublishRows(rows, [CANDIDATES[0], CANDIDATES[2], CANDIDATES[3]], PREVIOUS);
  assert.deepEqual(rows.map((r) => r.key), ["b", "W", "Y"]);
});

test("embeddedInputsOf ignores output rows and embeddedPublishNote names the selected inputs", () => {
  const rows = [{ key: "W", direction: "input", embedded: true }, { key: "Y", direction: "output", embedded: true }];
  assert.deepEqual(embeddedInputsOf(rows), ["W"]);
  const request = { embeddedInputs: ["b", "W"] };
  const preview = { embeddedVariables: {
    W: { dtype: "float64", shape: [64, 128] },
    b: { dtype: "float32", shape: [128] },
  } };
  const note = embeddedPublishNote(preview, request);
  assert.match(note, /内嵌/);
  assert.match(note, /W/);
  assert.match(note, /b/);
  assert.match(note, /float64/);
  assert.match(note, /64, 128/);
  assert.equal(embeddedPublishNote(preview, { embeddedInputs: [] }), "");
  assert.equal(embeddedPublishNote(null, {}), "");
});

test("embeddedBindingKey distinguishes bindings and is stable for the same instance", () => {
  const a = { instanceId: "i1", path: [], name: "W", version: 1, definitionDigest: "d1" };
  const same = { instanceId: "i1", path: [], name: "W", version: 1, definitionDigest: "d1", ports: { x: "y" } };
  assert.equal(embeddedBindingKey(a), embeddedBindingKey(same));
  assert.notEqual(embeddedBindingKey(a), embeddedBindingKey({ ...a, version: 2 }));
  assert.notEqual(embeddedBindingKey(a), embeddedBindingKey({ ...a, path: ["outer"] }));
  assert.notEqual(embeddedBindingKey(a), embeddedBindingKey({ ...a, instanceId: "i2" }));
  assert.equal(embeddedBindingKey(null), "");
});

test("upgrade preview embedded changes are listed briefly and old UI stays empty", () => {
  const changes = [
    { key: "W", status: "override-kept", overridden: true, from: { dtype: "float32", shape: [64, 128] }, to: { dtype: "float64", shape: [64, 128] }, default: { dtype: "float32", shape: [64, 128] } },
    { key: "b", status: "removed", overridden: true, from: null, to: { dtype: "float32", shape: [128] }, default: null },
    { key: "Q", status: "default-changed", overridden: false, from: { dtype: "float32", shape: [4] }, to: { dtype: "float32", shape: [8] }, default: { dtype: "float32", shape: [8] } },
    { key: "Z", status: "added", overridden: false, from: null, to: { dtype: "int32", shape: [2] }, default: { dtype: "int32", shape: [2] } },
    { key: "S", status: "added", overridden: false, from: null, to: { dtype: "float32", shape: [] }, default: { dtype: "float32", shape: [] } },
    { key: "K", status: "unchanged", overridden: false, from: { dtype: "float32" }, to: { dtype: "float32" }, default: { dtype: "float32" } },
  ];
  assert.deepEqual(embeddedUpgradeChanges({ embeddedChanges: changes }).map((c) => c.key), ["W", "b", "Q", "Z", "S", "K"]);
  assert.deepEqual(embeddedUpgradeChanges({ diff: { embedded: changes } }).map((c) => c.key), ["W", "b", "Q", "Z", "S", "K"]);
  assert.deepEqual(embeddedUpgradeChanges({}), []);
  const notes = embeddedUpgradeNotes({ embeddedChanges: changes });
  assert.equal(notes.length, 5);
  assert.match(notes[0], /W/);
  assert.match(notes[0], /保留实例覆盖/);
  assert.match(notes[0], /float64/);
  assert.match(notes[1], /移除内嵌 b/);
  assert.match(notes[1], /覆盖/);
  assert.match(notes[2], /默认值/);
  assert.match(notes[2], /→/);
  assert.match(notes[3], /新增内嵌 Z/);
  assert.match(notes[4], /新增内嵌 S/);
  assert.match(notes[4], /\[\]/);
  // No embedded data anywhere -> no extra diff lines, so old versions render as before.
  assert.deepEqual(embeddedUpgradeNotes({ diff: { added: [], removed: [] } }), []);
  assert.deepEqual(embeddedUpgradeNotes(null), []);
});


test("embedded frontend wiring: ids, els mapping, endpoints and pure module imports", () => {
  const app = readFileSync(join(STATIC, "app.mjs"), "utf8");
  const html = readFileSync(join(STATIC, "index.html"), "utf8");
  const css = readFileSync(join(STATIC, "style.css"), "utf8");
  for (const [id, key] of [
    ["insert-embedded-rows", "insertEmbeddedRows"],
    ["embedded-panel", "embeddedPanel"],
    ["embedded-rows", "embeddedRows"],
    ["embedded-hint", "embeddedHint"],
    ["embedded-errors", "embeddedErrors"],
    ["embedded-preview", "embeddedPreview"],
    ["embedded-apply", "embeddedApply"],
    ["embedded-count", "embeddedCount"],
  ]) {
    assert.ok(html.includes('id="' + id + '"'), "missing HTML id " + id);
    assert.ok(app.includes(key + ': document.getElementById("' + id + '")'), "els mapping missing " + key + " -> " + id);
  }
  // Every els.* reference must be bound and every new binding must exist in HTML.
  const mapped = new Set([...app.matchAll(/^\s*([A-Za-z0-9_]+):\s*document\.getElementById/gm)].map((m) => m[1]));
  const used = new Set([...app.matchAll(/\bels\.([A-Za-z0-9_]+)/g)].map((m) => m[1]));
  assert.deepEqual([...used].filter((name) => !mapped.has(name)), []);
  for (const f of ["/api/subgraphs/embedded/preview", "/api/subgraphs/embedded"]) {
    assert.ok(app.includes('"' + f + '"'), "missing endpoint " + f);
  }
  assert.ok(app.includes('from "./embedded-variables.mjs"'), "app must import the pure helper module");
  assert.ok(app.includes("embeddedInputs"), "publish body must send embeddedInputs");
  assert.ok(app.includes("embeddedValues"), "insert/embedded body must send embeddedValues");
  assert.ok(html.includes('id="insert-embedded-rows"') && html.indexOf('id="insert-embedded-rows"') > html.indexOf('id="insert-dialog"'), "insert embedded editor must live in the insert dialog");
  assert.ok(html.indexOf('id="embedded-panel"') > html.indexOf('id="version-panel"'), "embedded panel lives after the version panel in the inspector");
  assert.ok(html.indexOf('id="embedded-panel"') < html.indexOf('id="publish-subgraph"'), "embedded panel lives inside the inspector");
  assert.ok(css.includes(".embedded-row"), "embedded rows need shared styling");
});
