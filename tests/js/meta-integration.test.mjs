import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createParamValuesForm,
  descriptionIssue,
  isPlainObject,
  validateAxisControl,
  validateDefs,
  validateParams,
} from "../../src/vari_ai/app/static/param-schema.mjs";
import { createMetaEditor } from "../../src/vari_ai/app/static/meta-editor.mjs";
import {
  getScope,
  renameVariable,
  setPort,
} from "../../src/vari_ai/app/static/doc.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STATIC_DIR = path.join(HERE, "../../src/vari_ai/app/static");
const appSource = fs.readFileSync(path.join(STATIC_DIR, "app.mjs"), "utf8");
const indexHtml = fs.readFileSync(path.join(STATIC_DIR, "index.html"), "utf8");

function extractFunction(source, name) {
  const pattern = new RegExp("(?:^|\\n)(?:async )?function " + name + "\\(");
  const found = pattern.exec(source);
  assert.ok(found, "function " + name + " must exist in app.mjs");
  const start = found.index + (source[found.index] === "\n" ? 1 : 0);
  const signature = /\)\s*\{/.exec(source.slice(found.index));
  assert.ok(signature, "function " + name + " must have a body");
  let index = found.index + signature.index + signature[0].length - 1;
  let depth = 0;
  let quote = null;
  let lineComment = false;
  let blockComment = false;
  for (; index < source.length; index += 1) {
    const ch = source[index];
    const next = source[index + 1];
    if (lineComment) {
      if (ch === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      if (ch === "*" && next === "/") {
        blockComment = false;
        index += 1;
      }
      continue;
    }
    if (quote !== null) {
      if (ch === "\\") {
        index += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      lineComment = true;
      index += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      blockComment = true;
      index += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "{") depth += 1;
    if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(start, index + 1);
      }
    }
  }
  throw new Error("unterminated function " + name);
}

function functionBody(source, name) {
  const whole = extractFunction(source, name);
  return whole.slice(whole.indexOf("{") + 1, whole.lastIndexOf("}"));
}

function makeCatalog() {
  return new Map([
    ["scale", { op: "scale", fields: [{ name: "factor", type: "float", default: 1 }] }],
    ["Project", {
      op: "Project",
      fields: [],
      description: "投影到参数宽度",
      paramDefs: {
        width: { type: "int", min: 1, default: 64, description: "宽" },
        hidden: { type: "int" },
        flag: { type: "bool", default: true },
      },
    }],
  ]);
}

/** Load the real metaCleanPatch and its exact shared-validation dependencies. */
function loadMetaCleanPatch(doc, catalog = makeCatalog()) {
  const names = [
    "metaOwn",
    "metaSchemaErrors",
    "metaCheckDescription",
    "metaValidateAxisPatch",
    "metaCleanPatch",
  ];
  const bodies = names.map((name) => extractFunction(appSource, name)).join("\n");
  const state = { doc };
  const factory = new Function(
    "state",
    "isPlainObject",
    "descriptionIssue",
    "validateSchemaDefs",
    "validateSchemaParams",
    "validateAxisControl",
    "getScope",
    "catalogEntry",
    "isDraft",
    "issue",
    bodies + "\nreturn { metaCleanPatch, metaValidateAxisPatch };",
  );
  return factory(
    state,
    isPlainObject,
    descriptionIssue,
    validateDefs,
    validateParams,
    validateAxisControl,
    getScope,
    (op) => catalog.get(op) || null,
    () => false,
    (issuePath, message) => ({ path: issuePath, message }),
  );
}

function metadataDoc() {
  return {
    version: 2,
    variables: {
      x: { dtype: "float32", description: "输入说明" },
      y: { dtype: "float32" },
    },
    modules: {
      scale: {
        op: "scale",
        inputs: ["x"],
        outputs: ["y"],
        description: "缩放说明",
        params: { width: 128 },
      },
      block: {
        variables: { inner: { dtype: "float32", description: "私有变量说明" } },
        modules: {
          leaf: {
            op: "Project",
            inputs: ["inner"],
            outputs: ["y"],
            description: "叶说明",
            params: { width: { $param: "hidden" }, hidden: 32 },
          },
        },
        description: "子图说明",
        paramDefs: { hidden: { type: "int", default: 16 } },
        params: {},
      },
    },
  };
}

test("index.html loads metadata layers and provides stable parent containers", () => {
  const links = [...indexHtml.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map((match) => match[1]);
  assert.ok(links.includes("/meta-editor.css"));
  assert.ok(links.includes("/note-tips.css"));
  assert.ok(links.indexOf("/meta-editor.css") > links.indexOf("/subgraph-actions.css"));
  assert.ok(links.indexOf("/note-tips.css") > links.indexOf("/meta-editor.css"));

  for (const id of ["meta-editor-slot", "op-registration-slot", "insert-params-slot", "operator-params-slot"]) {
    assert.ok(indexHtml.includes('id="' + id + '"'), id + " is missing");
  }
  const inspector = indexHtml.slice(indexHtml.indexOf('id="inspector"'), indexHtml.indexOf("</aside>", indexHtml.indexOf('id="inspector"')));
  assert.ok(inspector.includes('id="meta-editor-slot"'), "metadata editor must sit inside the inspector");
  assert.ok(inspector.indexOf('id="meta-editor-slot"') < inspector.indexOf('id="selection-panel"'));
  const opDialog = indexHtml.slice(indexHtml.indexOf('id="op-dialog"'), indexHtml.indexOf("</dialog>", indexHtml.indexOf('id="op-dialog"')));
  assert.ok(opDialog.includes('id="op-registration-slot"'));
  assert.ok(opDialog.indexOf('id="op-registration-slot"') > opDialog.indexOf('id="op-source"'));
  const insertDialog = indexHtml.slice(indexHtml.indexOf('id="insert-dialog"'), indexHtml.indexOf("</dialog>", indexHtml.indexOf('id="insert-dialog"')));
  assert.ok(insertDialog.includes('id="insert-params-slot"'));
  assert.ok(insertDialog.indexOf('id="insert-params-slot"') > insertDialog.indexOf('id="insert-name"'));
  const operatorDialog = indexHtml.slice(indexHtml.indexOf('id="operator-dialog"'), indexHtml.indexOf("</dialog>", indexHtml.indexOf('id="operator-dialog"')));
  assert.ok(operatorDialog.includes('id="operator-params-slot"'));
  assert.ok(indexHtml.indexOf('id="release-dialog"') < indexHtml.indexOf('src="/app.mjs"'));
  // Existing DOM ids and the one-module script entry are untouched.
  for (const id of ["var-name", "node-op", "op-source", "op-preview", "op-submit", "insert-preview", "publish-submit"]) {
    assert.ok(indexHtml.includes('id="' + id + '"'), id + " must be preserved");
  }
  assert.equal((indexHtml.match(/src="\/app\.mjs"/g) || []).length, 1);
});

test("app.mjs imports the named companions and installs both layers on stable containers", () => {
  assert.match(appSource, /import \{\s*createMetaEditor\s*\} from "\.\/meta-editor\.mjs";/);
  assert.match(appSource, /import \{[\s\S]*?createParamValuesForm[\s\S]*?\} from "\.\/param-schema\.mjs";/);
  assert.match(appSource, /import \{ installNoteTips \} from "\.\/note-tips\.mjs";/);
  assert.match(appSource, /createMetaEditor\(\{ onApply: applyMetaPatch \}\)/);
  assert.match(appSource, /installNoteTips\(\{ root: els\.canvas, getContext: notesContext \}\)/);
  const notesContext = functionBody(appSource, "notesContext");
  for (const field of ["doc", "path", "ops", "shapes", "scopeShapes"]) {
    assert.ok(notesContext.includes(field + ":"), "notesContext must expose " + field);
  }
  assert.ok(notesContext.includes("state.doc"));
  assert.ok(notesContext.includes("state.path"));
  assert.ok(notesContext.includes("state.ops"));
  // A stable container per panel, not a rebuilt one.
  assert.ok(appSource.includes('metaEditorSlot: document.getElementById("meta-editor-slot")'));
  assert.ok(appSource.includes('opRegistrationSlot: document.getElementById("op-registration-slot")'));
  assert.ok(appSource.includes('insertParamsSlot: document.getElementById("insert-params-slot")'));
  assert.ok(appSource.includes('operatorParamsSlot: document.getElementById("operator-params-slot")'));
  const renderInspector = functionBody(appSource, "renderInspector");
  assert.ok(renderInspector.indexOf("renderMetaEditor();") < renderInspector.indexOf("mode === \"closed\""));
});

test("graph groups carry data-note attributes for variables, leaf modules and subgraphs", () => {
  const moduleNode = functionBody(appSource, "moduleNode");
  assert.ok(moduleNode.includes('"data-note-kind": isSubgraph ? "subgraph" : "module"'));
  assert.ok(moduleNode.includes('"data-note-name": module.name'));
  assert.ok(moduleNode.includes('"data-note-path": JSON.stringify(state.path)'));
  assert.ok(moduleNode.includes('"data-kind": module.kind'));
  assert.ok(moduleNode.includes('"data-name": module.name'));
  const variableNode = functionBody(appSource, "variableNode");
  assert.ok(variableNode.includes('"data-note-kind": "variable"'));
  assert.ok(variableNode.includes('"data-note-name": variable.name'));
  assert.ok(variableNode.includes('"data-note-path": JSON.stringify(state.path)'));
  assert.ok(variableNode.includes('"data-kind": "variable"'));
  // Description changes never enter the graph signature (no re-routing).
  const signature = functionBody(appSource, "currentGraphSignature");
  assert.ok(!signature.includes("description"));
  assert.ok(!signature.includes("paramDefs"));
  assert.ok(!signature.includes(".params"));
  // The editor's own cache key is metadata-based, so saving/field edits do not rebuild it.
  const metaSignature = functionBody(appSource, "metaEditorSignature");
  assert.ok(metaSignature.includes("node.description"));
  assert.ok(metaSignature.includes("node.params"));
  assert.ok(metaSignature.includes("node.paramDefs"));
  assert.ok(!metaSignature.includes("state.docVersion"));
});

test("metadata apply is the single PUT path with undo, draft locality and save lock", () => {
  const apply = functionBody(appSource, "applyMetaPatch");
  assert.ok(apply.includes("isLockedView()"));
  assert.ok(apply.includes("state.saving"));
  assert.ok(apply.includes("documentBusy()"));
  assert.ok(apply.includes("flushFieldEdits()"));
  assert.ok(apply.includes('putModel(() => {'));
  assert.ok(apply.includes('}, "meta")'));
  assert.ok(apply.includes("state.metaSaving = true"));
  assert.ok(apply.includes('recordUndo("编辑属性"'));
  assert.ok(apply.includes("isDraft(target.path, target.name)"));
  assert.ok(apply.includes("state.doc = local"));
  assert.ok(apply.includes("metaMergeIntoDoc(body, target, clean)"));
  const busy = functionBody(appSource, "documentBusy");
  assert.ok(busy.includes("state.metaSaving"));
  const dirty = functionBody(appSource, "isDirty");
  assert.ok(dirty.includes("state.metaSaving"));
  const busyMessage = functionBody(appSource, "busyMessage");
  assert.ok(busyMessage.includes("state.metaSaving"));
  // Undo/redo snapshots already capture the whole document, so metadata rides along.
  const snapshot = functionBody(appSource, "undoSnapshot");
  assert.ok(snapshot.includes("doc: state.doc"));
});

test("metadata patch whitelist rejects unknown keys and instanceOnly blocks definition edits", () => {
  const { metaCleanPatch } = loadMetaCleanPatch(metadataDoc());
  const variableTarget = {
    kind: "variable", name: "x", path: [],
    node: metadataDoc().variables.x,
  };
  assert.deepEqual(metaCleanPatch({ description: "新的\n说明" }, variableTarget, false), {
    description: "新的\n说明",
  });
  assert.throws(() => metaCleanPatch({ description: "x", dtype: "int32" }, variableTarget, false), /只支持修改描述/);
  assert.throws(() => metaCleanPatch({ params: {} }, variableTarget, false), /只支持修改描述/);
  assert.throws(() => metaCleanPatch("nope", variableTarget, false), /必须是对象/);
  assert.throws(() => metaCleanPatch({ description: 4 }, variableTarget, false), /必须是字符串/);

  const subgraphNode = metadataDoc().modules.block;
  const subgraphTarget = { kind: "subgraph", name: "block", path: [], node: subgraphNode };
  assert.deepEqual(
    metaCleanPatch({ paramDefs: { hidden: { type: "int", default: 8 } }, params: {}, description: "新子图" }, subgraphTarget, false),
    {
      paramDefs: { hidden: { type: "int", default: 8 } },
      params: {},
      description: "新子图",
    },
  );
  assert.throws(
    () => metaCleanPatch({ paramDefs: {} }, subgraphTarget, true),
    /绑定实例只允许修改描述和实例参数/,
  );
  // The bound instance root may still change its own explicit values and description.
  assert.deepEqual(
    metaCleanPatch({ description: "实例描述", params: { hidden: 3 } }, subgraphTarget, true),
    { description: "实例描述", params: { hidden: 3 } },
  );
  // Unknown keys nested in params are rejected by the shared param schema.
  assert.throws(
    () => metaCleanPatch({ params: { unknown: 1 } }, subgraphTarget, false),
    /未知参数/,
  );
  // Deleting a key with undefined is how the editor clears a body field.
  assert.deepEqual(metaCleanPatch({ description: undefined, params: undefined }, subgraphTarget, false), {
    description: undefined,
    params: undefined,
  });
});

test("shared parameter validation handles defaults, ranges, references and required values", () => {
  const doc = metadataDoc();
  const { metaCleanPatch } = loadMetaCleanPatch(doc);
  const block = doc.modules.block;
  const blockTarget = { kind: "subgraph", name: "block", path: [], node: block };

  // A default is never written by the app; only the explicit value is kept.
  assert.deepEqual(
    metaCleanPatch({ params: {} }, blockTarget, false),
    { params: {} },
  );
  assert.throws(
    () => metaCleanPatch({ params: { hidden: null } }, blockTarget, false),
    /不能为空|不能为 null/,
  );

  // A leaf module inside a subgraph may reference the direct parent's int param.
  const leaf = block.modules.leaf;
  const leafTarget = { kind: "module", name: "leaf", path: ["block"], node: leaf };
  assert.deepEqual(
    metaCleanPatch({ params: { width: { $param: "hidden" }, hidden: 32 } }, leafTarget, false),
    { params: { width: { $param: "hidden" }, hidden: 32 } },
  );
  assert.throws(
    () => metaCleanPatch({ params: { width: { $param: "missing" }, hidden: 32 } }, leafTarget, false),
    /未声明/,
  );
  assert.throws(
    () => metaCleanPatch({ params: { width: 0, hidden: 32 } }, leafTarget, false),
    /小于最小值/,
  );
  assert.throws(
    () => metaCleanPatch({ params: { width: 5 } }, leafTarget, false),
    /缺少必填参数值/,
  );
  // At the root scope a reference is never allowed (no parent subgraph).
  const rootLeaf = { ...leaf, op: "Project", params: { width: 64, hidden: 32 } };
  doc.modules.rootLeaf = rootLeaf;
  const rootTarget = { kind: "module", name: "rootLeaf", path: [], node: rootLeaf };
  assert.throws(
    () => metaCleanPatch({ params: { width: { $param: "hidden" }, hidden: 32 } }, rootTarget, false),
    /未声明|根/,
  );
});

test("module patch accepts literal axis, direct-parent int refs and unset deletion", () => {
  const doc = metadataDoc();
  doc.variables.input = { dtype: "float32" };
  doc.modules.cat = {
    op: "concat",
    inputs: ["x", "y"],
    outputs: ["y"],
    axis: { $param: "axisParam" },
    description: "拼接",
  };
  doc.modules.block.modules.cat = {
    op: "concat",
    inputs: ["inner", "inner"],
    outputs: ["y"],
    axis: 1,
    description: "内部拼接",
  };
  doc.modules.block.paramDefs.axisParam = { type: "int", default: 0 };
  const { metaCleanPatch } = loadMetaCleanPatch(doc);
  const rootCat = { kind: "module", name: "cat", path: [], node: doc.modules.cat };
  assert.deepEqual(metaCleanPatch({ axis: 2 }, rootCat, false), { axis: 2 });
  assert.deepEqual(metaCleanPatch({ axis: undefined }, rootCat, false), { axis: undefined });
  assert.throws(() => metaCleanPatch({ axis: { $param: "axisParam" } }, rootCat, false), /未声明/);
  assert.throws(() => metaCleanPatch({ axis: "1" }, rootCat, false), /安全整数/);

  const nestedCat = { kind: "module", name: "cat", path: ["block"], node: doc.modules.block.modules.cat };
  assert.deepEqual(
    metaCleanPatch({ axis: { $param: "axisParam" } }, nestedCat, false),
    { axis: { $param: "axisParam" } },
  );
  // A ref to a non-int declaration is refused before any PUT.
  doc.modules.block.paramDefs.labels = { type: "string", default: "a" };
  assert.throws(
    () => metaCleanPatch({ axis: { $param: "labels" } }, nestedCat, false),
    /只能引用 int/,
  );
});

test("existing axis field form preserves a saved parameter reference", () => {
  const detect = extractFunction(appSource, "isParamReferenceValue");
  const factory = new Function("isPlainObject", "metaOwn", detect + "\nreturn isParamReferenceValue;")(isPlainObject, (o, k) => Object.prototype.hasOwnProperty.call(o, k));
  assert.equal(factory({ $param: "axisParam" }), true);
  assert.equal(factory({ $param: "axisParam", extra: 1 }), false);
  assert.equal(factory({ $param: "" }), false);
  assert.equal(factory(2), false);
  assert.equal(factory([1]), false);

  const row = functionBody(appSource, "fieldRow");
  assert.ok(row.includes("isParamReferenceValue(value)"));
  assert.ok(row.includes('refInput.dataset.type = "reference"'));
  assert.ok(row.includes("readOnly = true"));
  assert.ok(row.includes("field-reference-restore"));
  assert.ok(row.includes("改为字面量"));
  const applyInput = functionBody(appSource, "applyFieldInput");
  assert.ok(applyInput.includes('input.dataset.type === "reference"'));
  assert.ok(applyInput.includes("recordDraftFieldUndo(fieldName, selected.name,"));
  const restore = functionBody(appSource, "restoreFieldReference");
  assert.ok(restore.includes("catalogFieldDefault(field)"));
  assert.ok(restore.includes("emptyFieldValue(type)"));
  assert.ok(restore.includes("commitModuleFieldValue(selected, fieldName, literal)"));
  assert.ok(appSource.includes('restoreFieldReference(target)'));
});

test("operator preview and register send definitions, description and preview values", () => {
  const helper = functionBody(appSource, "opMetadataBody");
  assert.ok(helper.includes("paramDefs: registration.paramDefs"));
  assert.ok(helper.includes("description: registration.description"));
  assert.ok(helper.includes("if (Object.keys(registration.params).length > 0)"));
  assert.ok(helper.includes("body.params = registration.params"));
  const preview = functionBody(appSource, "previewShapeOp");
  assert.ok(preview.includes("readOperatorRegistration()"));
  assert.ok(preview.includes('opMetadataBody(registration, { source, inputs })'));
  assert.ok(preview.includes("registration.valid === false"));
  assert.ok(preview.includes("showOpErrors(registration.errors"));
  const register = functionBody(appSource, "registerShapeOp");
  assert.ok(register.includes("readOperatorRegistration()"));
  assert.ok(register.includes('opMetadataBody(registration, { source })'));
  assert.ok(register.includes("resetRegistration()"));
  assert.ok(register.includes("metaEditor.focus()"));
  const open = functionBody(appSource, "openOpDialog");
  assert.ok(open.includes("metaEditor.registration(els.opRegistrationSlot)"));
  const read = functionBody(appSource, "readOperatorRegistration");
  assert.ok(read.includes("valid: raw.valid !== false") || read.includes("const valid = raw.valid !== false"));
  assert.ok(read.includes("errors"));
});

test("add-operator and insert dialogs reuse the shared parameter form for required values", () => {
  const operatorOpen = functionBody(appSource, "openOperatorDialog");
  assert.ok(operatorOpen.includes("createParamValuesForm({"));
  assert.ok(operatorOpen.includes("container: els.operatorParamsSlot"));
  assert.ok(operatorOpen.includes("defs: paramDefs"));
  assert.ok(operatorOpen.includes("outerDefs: paramFormOuterDefs()"));
  assert.ok(operatorOpen.includes("showDescription: false"));
  assert.ok(operatorOpen.includes("operatorUI.paramForm.render()"));
  const operatorSubmit = functionBody(appSource, "submitOperatorDialog");
  assert.ok(operatorSubmit.includes("operatorUI.paramForm.read()"));
  assert.ok(operatorSubmit.includes("read.valid === false"));
  assert.ok(operatorSubmit.includes("normalizeFormIssues"));
  assert.ok(operatorSubmit.includes('Object.defineProperty(added, "params"'));
  assert.ok(operatorSubmit.includes("addModule(draft, state.path, name, ctx.op, [], [], result.values)"));

  const insertBody = functionBody(appSource, "insertRequestBody");
  assert.ok(insertBody.includes("if (parameters && Object.keys(parameters.params).length > 0)"));
  assert.ok(insertBody.includes("body.params = parameters.params"));
  assert.ok(insertBody.includes("if (parameters && parameters.description !== \"\")"));
  assert.ok(insertBody.includes("body.description = parameters.description"));
  // The same insert request carries the shared parameter form values AND the
  // embedded-row replacements, so both features submit together rather than
  // one silently winning.
  assert.ok(appSource.includes("function insertRequestBody(parameters, embeddedValues = null) {"));
  assert.ok(insertBody.includes("if (embeddedValues && Object.keys(embeddedValues).length > 0)"));
  assert.ok(insertBody.includes("body.embeddedValues = embeddedValues"));
  const insertPreview = functionBody(appSource, "requestInsertPreview");
  assert.ok(insertPreview.includes("readInsertParams()"));
  assert.ok(insertPreview.includes("showInsertErrors(parameters.errors)"));
  assert.ok(insertPreview.includes("const embedded = readInsertEmbedded();"));
  assert.ok(insertPreview.includes("showInsertErrors(embedded.errors)"));
  assert.ok(insertPreview.includes("insertRequestBody(parameters, embedded.values)"));
  const insertBodyCall = insertPreview.indexOf("insertRequestBody(parameters, embedded.values)");
  assert.ok(insertPreview.indexOf("readInsertParams()") < insertBodyCall);
  assert.ok(insertPreview.indexOf("readInsertEmbedded()") < insertBodyCall);
  const readInsertEmbedded = functionBody(appSource, "readInsertEmbedded");
  assert.ok(readInsertEmbedded.includes("ctx.embeddedRows"));
  assert.ok(readInsertEmbedded.includes("embeddedRequestValues(ctx.embeddedRows"));
  const insertOpen = functionBody(appSource, "openInsertDialog");
  assert.ok(insertOpen.includes("mod.versionMeta"));
  assert.ok(insertOpen.includes("versionMeta.paramDefs"));
  assert.ok(insertOpen.includes("versionMeta.description"));
  assert.ok(insertOpen.includes("createParamValuesForm({"));
  assert.ok(insertOpen.includes("container: els.insertParamsSlot"));
  assert.ok(insertOpen.includes("outerDefs: paramFormOuterDefs()"));
  assert.ok(insertOpen.includes("showDescription: true"));
  assert.ok(insertOpen.includes("markInsertDirty();"));
  assert.ok(insertOpen.includes("scheduleInsertPreview();"));
});

test("shared parameter form helpers are exposed and default values are not materialised", () => {
  // Pure state path of the shared form (render needs a DOM, read does not).
  const form = createParamValuesForm({
    container: null,
    defs: {
      width: { type: "int", min: 1, default: 64 },
      label: { type: "string" },
    },
    values: {},
    outerDefs: null,
  });
  const empty = form.read();
  assert.equal(empty.valid, false);
  assert.deepEqual(empty.params, {});
  assert.ok(empty.errors.some((message) => message.includes("label")));
  const filled = createParamValuesForm({
    container: null,
    defs: {
      width: { type: "int", min: 1, default: 64 },
      label: { type: "string" },
    },
    values: { label: "hello" },
    outerDefs: null,
  });
  const read = filled.read();
  assert.equal(read.valid, true);
  assert.deepEqual(read.params, { label: "hello" });

  const editor = createMetaEditor({ onApply: async () => undefined });
  for (const method of ["render", "registration", "readRegistration", "resetRegistration", "focus"]) {
    assert.equal(typeof editor[method], "function", method);
  }
  assert.deepEqual(editor.readRegistration(), {
    paramDefs: {}, description: "", params: {}, valid: true, errors: [],
  });
});

test("rename and reconnect keep descriptions, params and paramDefs on every node", () => {
  const doc = {
    version: 2,
    variables: {
      x: { dtype: "float32", description: "x 的说明" },
      y: { dtype: "float32", description: "y 的说明" },
      w: { dtype: "float32", description: "w 的说明" },
    },
    modules: {
      scale: {
        op: "scale",
        inputs: ["x"],
        outputs: ["y"],
        description: "缩放说明",
        params: { width: 128 },
        paramDefs: { width: { type: "int", default: 64 } },
      },
      block: {
        variables: { inner: { dtype: "float32", description: "私有说明" } },
        modules: {
          leaf: {
            op: "Project",
            inputs: ["inner", "x"],
            outputs: ["y"],
            description: "叶说明",
            params: { width: { $param: "hidden" }, hidden: 8 },
          },
        },
        description: "块说明",
        paramDefs: { hidden: { type: "int", default: 4 } },
        params: { hidden: { $param: "x" } },
      },
    },
  };
  renameVariable(doc, [], "x", "renamed");
  assert.equal(doc.variables.renamed.description, "x 的说明");
  assert.equal(doc.variables.x, undefined);
  assert.equal(doc.modules.scale.description, "缩放说明");
  assert.deepEqual(doc.modules.scale.params, { width: 128 });
  assert.deepEqual(doc.modules.scale.paramDefs, { width: { type: "int", default: 64 } });
  assert.equal(doc.modules.scale.inputs[0], "renamed");
  assert.equal(doc.modules.block.description, "块说明");
  assert.deepEqual(doc.modules.block.paramDefs, { hidden: { type: "int", default: 4 } });
  assert.deepEqual(doc.modules.block.modules.leaf.params, { width: { $param: "hidden" }, hidden: 8 });
  assert.equal(doc.modules.block.modules.leaf.description, "叶说明");
  assert.equal(doc.modules.block.modules.leaf.inputs[1], "renamed");

  // Reconnecting an input port replaces only that port name; all metadata survives.
  setPort(doc, [], "scale", "inputs", 0, "w");
  assert.equal(doc.modules.scale.inputs[0], "w");
  assert.equal(doc.modules.scale.description, "缩放说明");
  assert.deepEqual(doc.modules.scale.params, { width: 128 });
  assert.deepEqual(doc.modules.scale.paramDefs, { width: { type: "int", default: 64 } });
});

test("validation rules used by the app match the shared schema contract", () => {
  assert.equal(validateDefs({ width: { type: "int", min: 1, default: 64 } }).ok, true);
  assert.equal(validateDefs({ width: { type: "int", min: 1 } }).ok, true);
  assert.equal(validateDefs({ width: { type: "int", min: 1, required: false } }).ok, false);
  assert.equal(validateDefs({ width: { type: "int", default: 1, required: true } }).ok, false);
  assert.equal(validateDefs({ bad: { type: "int", default: 1, min: 0, max: 64, extra: 1 } }).ok, false);
  assert.equal(validateDefs({ __proto__: { type: "int", default: 1 } }).ok, false);
  assert.equal(validateParams({ width: { type: "int", default: 1 } }, {}).ok, true);
  assert.equal(validateParams({ width: { type: "int" } }, {}).ok, false);
  assert.equal(validateParams({ width: { type: "int", default: 1 } }, { width: 2 }).ok, true);
  assert.equal(validateParams({ width: { type: "int", default: 1 } }, { width: 2.5 }).ok, false);
  assert.equal(validateParams({ width: { type: "int", default: 1 } }, { width: { $param: "hidden" } }, { refDefs: { hidden: { type: "int" } } }).ok, true);
  assert.equal(validateParams({ width: { type: "int", default: 1 } }, { width: { $param: "hidden" } }, { refDefs: {} }).ok, false);
  assert.equal(validateAxisControl({ mode: "literal", text: "2" }, {}).value, 2);
  assert.equal(validateAxisControl({ mode: "ref", ref: "hidden" }, { hidden: { type: "int" } }).value.$param, "hidden");
  assert.equal(validateAxisControl({ mode: "ref", ref: "label" }, { label: { type: "string" } }).ok, false);
});

// --- tiny DOM shim for the metadata inspector -------------------------------

function createMetaDom() {
  class Elem {
    constructor(tag) {
      this.tagName = String(tag || "").toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.listeners = {};
      this.attrs = {};
      this.dataset = {};
      this.className = "";
      this.id = "";
      this.value = "";
      this.disabled = false;
      this.hidden = false;
      this.isConnected = false;
      this._text = "";
    }
    get textContent() { return this._text + this.children.map((child) => child.textContent).join(""); }
    set textContent(value) { this._text = String(value); this.children = []; }
    markConnected(connected) {
      this.isConnected = connected;
      for (const child of this.children) child.markConnected(connected);
    }
    append(...nodes) {
      for (const node of nodes) {
        if (node === null || node === undefined) continue;
        if (node.parentNode) node.parentNode.children = node.parentNode.children.filter((child) => child !== node);
        node.parentNode = this;
        this.children.push(node);
        node.markConnected(this.isConnected);
      }
    }
    replaceChildren(...nodes) {
      for (const child of this.children) { child.parentNode = null; child.markConnected(false); }
      this.children = [];
      this.append(...nodes);
    }
    remove() {
      if (!this.parentNode) return;
      this.parentNode.children = this.parentNode.children.filter((child) => child !== this);
      this.parentNode = null;
      this.markConnected(false);
    }
    addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
    dispatch(name) { for (const fn of this.listeners[name] || []) fn({ target: this, preventDefault() {}, stopPropagation() {} }); }
    setAttribute(name, value) { this.attrs[name] = String(value); }
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; }
    get classList() {
      const self = this;
      const names = () => self.className.split(/\s+/).filter(Boolean);
      return {
        toggle(name, force) {
          const list = names();
          const has = list.includes(name);
          const on = force === undefined ? !has : Boolean(force);
          if (on && !has) list.push(name);
          if (!on && has) list.splice(list.indexOf(name), 1);
          self.className = list.join(" ");
          return on;
        },
        add(name) { if (!names().includes(name)) self.className = [...names(), name].join(" "); },
        remove(name) { self.className = names().filter((n) => n !== name).join(" "); },
        contains(name) { return names().includes(name); },
      };
    }
    focus() { document.activeElement = this; }
    getClientRects() { return this.isConnected ? [{}] : []; }
    closest() { return null; }
    matches(selector) {
      if (selector.startsWith("#")) return this.id === selector.slice(1);
      if (selector.startsWith(".")) return this.className.split(/\s+/).includes(selector.slice(1));
      return false;
    }
    querySelector(selector) {
      for (const child of this.children) {
        if (!child.tagName) continue;
        if (child.matches(selector)) return child;
        const found = child.querySelector(selector);
        if (found) return found;
      }
      return null;
    }
    querySelectorAll() { return []; }
  }
  const document = {
    activeElement: null,
    createElement: (tag) => new Elem(tag),
    createTextNode: (text) => ({ textContent: String(text), children: [], parentNode: null, markConnected() {} }),
  };
  const container = document.createElement("div");
  container.isConnected = true;
  return { document, container };
}

test("same-key variable render refreshes dtype/shape summary and preserves the unsaved description", async () => {
  const { document, container } = createMetaDom();
  globalThis.document = document;
  try {
    const applied = [];
    const editor = createMetaEditor({ onApply: async (patch) => { applied.push(patch); } });
    let variable = { dtype: "float32", shape: ["B", "N"], description: "原说明" };
    const ctx = { container, doc: { version: 2, variables: { x: variable }, modules: {} }, path: [], kind: "variable", name: "x", node: variable, ops: [], locked: false, instanceOnly: false };
    editor.render(ctx);
    const info = () => container.querySelector(".meta-var-info").textContent;
    assert.equal(info(), "float32 · B × N（由原有属性表单编辑）");

    const desc = container.querySelector("#meta-description-input");
    desc.value = "未提交的说明";
    desc.dispatch("input");
    desc.focus();
    assert.equal(container.querySelector("#meta-editor-apply").disabled, false);

    // Same variable and same committed description: only the shape changed.
    variable = { dtype: "float32", shape: ["B", "2 * N"], description: "原说明" };
    ctx.doc.variables.x = variable;
    editor.render({ ...ctx, node: variable });
    assert.equal(container.querySelector("#meta-description-input"), desc, "draft textarea must not be rebuilt");
    assert.equal(desc.value, "未提交的说明");
    assert.equal(info(), "float32 · B × 2 * N（由原有属性表单编辑）");
    assert.equal(document.activeElement, desc);
    assert.equal(container.querySelector("#meta-editor-apply").disabled, false);

    // dtype-only changes and missing shape/dtype fallbacks refresh in place too.
    variable = { dtype: "int32", description: "原说明" };
    ctx.doc.variables.x = variable;
    editor.render({ ...ctx, node: variable });
    assert.equal(container.querySelector("#meta-description-input"), desc);
    assert.equal(desc.value, "未提交的说明");
    assert.equal(info(), "int32 · 未固定形状（由原有属性表单编辑）");
    assert.equal(document.activeElement, desc);

    variable = { shape: [], description: "原说明" };
    ctx.doc.variables.x = variable;
    editor.render({ ...ctx, node: variable });
    assert.equal(info(), "未知 dtype · （由原有属性表单编辑）");
    assert.equal(desc.value, "未提交的说明");

    // Applying after the shape-only refresh still saves only the draft description.
    container.querySelector("#meta-editor-apply").dispatch("click");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(applied, [{ description: "未提交的说明" }]);
  } finally {
    delete globalThis.document;
  }
});
