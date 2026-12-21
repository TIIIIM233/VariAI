/**
 * Browser shell for the VariAI model editor.
 *
 * The shell loads the model and the op catalog in parallel, lays the current
 * scope out with `layoutScope`, and repaints one SVG from scratch. Selecting
 * a variable opens the inspector, where its dtype and pinned shape can be
 * edited; selecting a module opens a parameter form generated from the op
 * catalog. Variables can be created and renamed, ports can be wired by
 * dragging a variable onto a module port (or by clicking a variable and then
 * a port), modules can be created from catalog defaults and deleted, and
 * every edit is validated by the server and redrawn from its reply. A module
 * created locally (a draft) is promoted to the server as soon as wiring makes
 * it valid. Double-clicking a subgraph box enters its scope; the breadcrumb,
 * Escape, and #add-subgraph navigate the scope tree. The header tracks whether
 * the in-memory document differs from the saved file; #save writes it out and
 * located errors jump to the node they belong to. Ctrl/Cmd+S saves and Delete
 * removes the selected item (a subgraph box included: one click selects it).
 * Right-clicking an existing port circle removes that port. #solve-toggle edits
 * the document's own `solve` switch, so the checkbox is server state, not UI
 * state.
 *
 * Data-flow arrows are painted outside input ports only (see
 * ./routing.mjs `arrowForRoute`). Subgraphs show read-only boundary ports
 * derived from the reads and writes inside them, so the parent graph keeps its
 * wires after grouping without writing any boundary field to the document.
 * Dragging on blank canvas selects fully covered leaf modules; the scope
 * panel can then group the selection into a new subgraph with inferred
 * inputs, outputs and private variables. A compact disclosure in the nodes
 * panel explains that custom ops are registered with `--import` before start.
 * inputs, outputs and private variables. A prominent button in the nodes
 * panel opens a native dialog for registering a restricted Python shape
 * function (not general Python): it previews output shapes, locates errors by
 * line, and updates both op selects from the server catalog without reloading
 * the document or dropping local drafts and selection. Full Python `Module`s
 * still use `--import` before start.
 *
 * Graph marks: variable name/shape labels sit under their circle; wires are
 * routed in ./routing.mjs (horizontal-tangent curves for local links, bounded
 * channel routes for long or blocked links) around labels, unrelated
 * boxes/circles and ports; the SVG is framed symmetrically around the boxes
 * and labels so the graph is centered while large graphs still scroll from
 * the top-left.
 */

import {
  addModule,
  addSubgraph,
  addVariable,
  catalogFieldDefault,
  declaresVariable,
  emptyFieldValue,
  formatShape,
  getScope,
  groupModulesIntoSubgraph,
  isFactoryField,
  isSubgraph,
  parseShapeInput,
  renameVariable,
  removeModule,
  removePort,
  removeSelection,
  removeVariable,
  seedModuleFields,
  setModuleField,
  setPort,
  setVariable,
  visibleVariables,
  withModules,
  withoutModules,
} from "./doc.mjs";
import {
  draftKeysInSubtree,
  prunePositionsForDelete,
  restoreLocalAfterFailedDelete,
  withoutDraftSubtree,
} from "./delete-state.mjs";
import { chipLabels, layoutScope } from "./layout.mjs";
import { resolveErrorPath } from "./paths.mjs";
import {
  PORT_ADD_RADIUS,
  PORT_RADIUS,
  appendY,
  arrowForRoute,
  createRouteSettlement,
  edgePathData,
  graphSignature,
  orderedPorts,
  planCanvasRoutes,
  planQuickEdgeRoutes,
  planEdgeRoutes,
  portY,
  variableCenter,
} from "./routing.mjs";
import { createRouteRequest } from "./route-request.mjs";
import {
  isSubgraphLocked,
  enclosingBinding,
  bindingAt,
  bindingBadge,
  boundaryHints,
  resolveBinding,
  nextInstanceName,
  originKey,
  originHintFrom,
  pruneOriginHints,
  publishTargetOptions,
  switchPublishTarget,
  publishMetadataWarning,
} from "./subgraph.mjs";
import {
  embeddedBindingKey,
  embeddedDefaults,
  embeddedFromNode,
  embeddedPublishNote,
  embeddedRequestValues,
  embeddedRowsForInsert,
  embeddedRowsForInstance,
  embeddedShapeHints,
  embeddedShapeText,
  embeddedUpgradeNotes,
  mergePublishRows,
  publishPortsRequest,
} from "./embedded-variables.mjs";
import { captureClipboard, copyName, pasteClipboard } from "./clipboard.mjs";
import {
  emptySelection,
  groupSelectionInfo,
  itemInSelection,
  itemsInRect,
  normalizeSelection,
  pruneSelection,
  selectionKey,
  soleSelection,
  singleSelection,
  toggleSelection,
} from "./selection.mjs";
import {
  applyPositions,
  clearScopePositions,
  groupCenterPosition,
  offsetVariablePositions,
  positionKey,
  pruneScopePositions,
  stableFrame,
  withMovedItems,
} from "./positions.mjs";
import {
  nextNodeName,
  operatorFieldValues,
  paletteView,
} from "./palette.mjs";
import {
  detailsOpenForSelection,
  panelMode,
  panelSummary,
  panelTitle,
  subgraphNameEnterAction,
} from "./panel.mjs";
import {
  ZOOM_MAX,
  ZOOM_MIN,
  ZOOM_STEP,
  fitView,
  initialView,
  panBy,
  resetView,
  viewBoxFor,
  viewSize,
  zoomAt,
  zoomPercent,
} from "./viewport.mjs";
import {
  captureSnapshot,
  captureLayoutSnapshot,
  createHistory,
  isAiInsertEntry,
  moveRedoToUndo,
  popRedo,
  popUndo,
  pushRedo,
  pushUndo,
  pushUndoCoalesced,
  rebaseTopAfter,
  resetHistory,
  restoreLayoutSnapshot,
  restoreSnapshot,
  sameSnapshot,
  serverDocOf,
  topRedo,
  topUndo,
  validateRedo,
  validateUndo,
} from "./history.mjs";
import { createAiLive } from "./ai-live.mjs";
import { createEdgeEditor } from "./edge-ui.mjs";
import { reconnectConflict } from "./net-ui.mjs";
import { edgeKey, planReconnect, pruneEdgeStyles } from "./edge-edit.mjs";
import { reconnectEdgeStyles, removePortStyles, wireEdgeStyles } from "./edge-style-move.mjs";
import { createAlignment } from "./alignment.mjs";
import { createNudgePreview } from "./nudge-preview.mjs";
import {
  NUDGE_SETTLE_MS,
  createNudgeScheduler,
  nudgeAnchors,
  translateNudgePositions,
} from "./nudge-session.mjs";
import { builtinLimits, createWireHints } from "./wire-hints.mjs";
import { createFlowLens } from "./flow-lens.mjs";
import { createGraphNav } from "./graph-nav.mjs";
import { createCanvasMenu } from "./canvas-menu.mjs";
import {
  previewLayout,
  setPreviewExpanded as computePreviewExpanded,
} from "./subgraph-preview.mjs";
import { appendSubgraphView } from "./subgraph-view.mjs";
import { confirmRelease } from "./subgraph-actions.mjs";
import { releaseBlockReason, planReleaseSubgraph, releaseOriginHints } from "./subgraph-release.mjs";
import { releasePlacement } from "./subgraph-placement.mjs";
import { createMetaEditor } from "./meta-editor.mjs";
import {
  createParamValuesForm,
  descriptionIssue,
  isPlainObject,
  validateDefs as validateSchemaDefs,
  validateParams as validateSchemaParams,
  validateAxisControl,
} from "./param-schema.mjs";
import { installNoteTips } from "./note-tips.mjs";
import { createDynamicRegister } from "./dynamic-register.mjs";
import { PORT_HARD_LIMIT, collectPortIssues, portPlan } from "./dynamic-ports.mjs";
import { findDefaultDropPoint, placementSearchDistance } from "./default-placement.mjs";

const SVG_NS = "http://www.w3.org/2000/svg";

// Field edits coalesce for this long before one whole-document PUT is sent.
const FIELD_DEBOUNCE_MS = 200;

// Ports draw a 5px circle but hit-test a 10px transparent circle, so the target
// stays generous without looking heavy. The append "+" is 7px and only painted
// on hover / while wiring; its hit circle stays live.
const PORT_HIT_RADIUS = 10;
const PORT_HALO_RADIUS = 9;
const SUBGRAPH_PORT_RADIUS = 4.6;

// Persistent wire handles at each variable chip edge: a small accent ring
// and core paint above the chip, while a larger transparent hit circle is
// the only part that receives pointer events.
const WIRE_HANDLE_HIT_RADIUS = 11;
const WIRE_HANDLE_RADIUS = 5.4;
const WIRE_HANDLE_CORE_RADIUS = 2.4;

// The graph is framed by its real boxes and label bounds: the frame is
// centered on the boxes/text union and padded symmetrically on all sides.
const GRAPH_PADDING = 24;
// #canvas has 12px padding on each side (24px total) and clientWidth already
// excludes scrollbars, so the visible content inset is exactly this gutter.
const CANVAS_GUTTER = 24;

// A blank-canvas press becomes a marquee only after the pointer moves past
// this many CSS pixels, so a plain click stays a click.
const MARQUEE_THRESHOLD = 5;
// Node/variable presses become move or copy drags after the same threshold.
const POINTER_DRAG_THRESHOLD = 5;

// The registration dialog manages 1..8 ordered input-shape rows.
const MAX_OP_CASES = 8;

const state = {
  doc: null,
  shapes: {},
  // Per-scope shape tables keyed by the scope path ("" is the root), so a
  // variable inside a subgraph shows its own shape instead of the root one.
  scopeShapes: {},
  ops: [],
  path: [],
  selection: [],
  pendingOp: "",
  // Server-relevant local edits since the last accepted PUT. Draft-only
  // changes (create/edit/delete of a local draft) do not bump this because
  // drafts are never part of a PUT payload (R7).
  docVersion: 0,
  // Modules created locally (R6/R7) that no PUT has persisted: set of keys
  // `JSON.stringify([...path, name])`.
  drafts: new Set(),
  fieldTimer: null,
  fieldPromise: null,
  fieldSaving: false,
  fieldQueued: false,
  fieldPending: false,
  // R9: while any PUT is in flight or a field debounce is pending, all other
  // document mutations are refused; `putKind` names the in-flight mutation.
  putInFlight: 0,
  putKind: null,
  // True only while the AI live controller owns the serialized mutation chain:
  // included in documentBusy so human edits cannot race an in-flight AI apply.
  aiApplying: false,
  // True only while POST /api/desktop/refresh owns the mutation gate. Not part
  // of dirty/isDirty: a catalog refresh never changes the document.
  catalogRefreshing: false,
  // Last catalog-refresh feedback, shown in the shared #busy slot when idle.
  refreshNotice: "",
  refreshNoticeKind: "",
  // True only while an AI insert history restore holds that same chain; unlike
  // an apply this must read busy to the controller too (it is not its own work).
  aiRestoring: false,
  // Save state: `dirty` means an accepted PUT changed the in-memory document
  // since the last successful file save. `serverVersion` counts accepted PUTs
  // so a save can detect a mutation that raced its POST; `savedAt` is the time
  // of the last clean save and `saving` guards re-entrant saves.
  dirty: false,
  savedAt: null,
  saving: false,
  serverVersion: 0,
  // An error jump requested while the mutation chain was busy: replayed once
  // the chain settles instead of being silently dropped.
  pendingJump: null,
  varSaving: false,
  fieldTarget: null,
  editBase: null,
  putChain: Promise.resolve(),
  // Active wire from a variable socket or a leaf output port.
  wireDrag: null,
  // Expanded subgraph previews are page-only, keyed by the full path as
  // JSON.stringify([...path, name]). Reloading clears them; previews never
  // enter the model, manual positions, undo snapshots or the saved layout.
  expandedSubgraphs: new Set(),
  // True only while edit-only alignment math runs against the raw layout.
  previewRawLayout: false,
  // True while a confirmed release owns the single PUT and its adoption.
  releasePending: false,
  ignorePortClick: false,
  // Blank-canvas marquee gesture.
  marqueeDrag: null,
  // Interaction state kept out of the model: multi-selection, manual positions
  // and edge routing (saved only through the independent layout), stable frame,
  // in-page clipboard and active drag. Positions are never written to the model.
  positions: new Map(),
  // Independent-layout edge routing overrides keyed by edgeKey(path, E); never
  // sent to the v2 model. An absent key means automatic routing.
  edgeStyles: new Map(),
  // Independent layout persistence: canonical key of the last loaded/saved
  // layout and the latest warning. Kept apart from model dirty/save state.
  layoutSavedKey: "",
  layoutWarning: "",
  frame: null,
  // Items raised above overlapping marks (last moved/placed/copied), in paint order.
  front: [],
  clipboard: null,
  pointerDrag: null,
  ignoreClick: false,
  // Page-only canvas viewport (zoom/pan), Space/middle panning and the click
  // suppression that follows a pan. Never written to the model or positions.
  view: initialView(),
  spaceHeld: false,
  panDrag: null,
  panSuppressClick: false,
  // Versioned shared subgraphs: bindings adopted from model payloads, the
  // shared library catalog, and per-node publish-origin hints (Task 5).
  bindings: [],
  library: { available: false, modules: [], warning: null },
  originHints: new Map(),
  // Bounded whole-graph undo stack (page-only, never persisted). The epoch
  // bumps on hard external boundaries so stale in-flight completions cannot push.
  history: createHistory(),
  // Held-arrow nudge coalescing: one fresh token per continuous keydown run,
  // reused only by that same key's event.repeat events until release, blur
  // or undo. Never persisted and never shared with other undo operations.
  arrowHold: null,
  arrowHoldSeq: 0,
  // Arrow-key preview baseline: the selected anchors and cached start
  // positions from the first keydown of a preview. Repeats only translate
  // these; the scheduler owns the frame merge and quiet exact repaint.
  nudge: null,
  // Left component palette and drop-dialog state (page-only, never in the doc).
  paletteOpen: true,
  paletteQuery: "",
  paletteCollapsed: { builtin: false, shape: false, subgraphs: false, library: false },
  // Collapse decisions made while a search query is active; kept apart so the
  // pre-search paletteCollapsed flags are restored untouched when the query clears.
  paletteSearchCollapsed: { builtin: false, shape: false, subgraphs: false, library: false },
  // Module ids whose older library versions are expanded; search leaves it alone.
  paletteVersionExpanded: new Set(),
  paletteDrag: null,
  paletteSuppressClick: false,
  // The one pending drop waiting to be confirmed by its dialog (or cancelled).
  pendingDrop: null,
  // On-demand details: closed at load, opened by any non-empty selection or
  // the toolbar toggle. `groupDetailsOpen` is the single-module disclosure.
  detailsOpen: false,
  groupDetailsOpen: false,
  // Cache key for the module field list so unrelated repaints never rebuild
  // (and blur) inputs that are currently being edited.
  fieldRenderKey: null,
  // Metadata edits (description/params) take the same serialized PUT path
  // as every other document change: while one is in flight every mutation and
  // save waits, and the editor is refreshed after the accepted reply.
  metaSaving: false,
  // Bumps on every metadata edit (including local draft edits) so the meta
  // editor refreshes without making descriptions part of the graph signature.
  metaRevision: 0,
  // Every successful metadata render/apply keyed by context and document
  // revision so unrelated repaints never rebuild the editor's inputs.
  metaRenderKey: null,
  // The op catalog changed (load or a new registration): refresh metadata
  // forms that read operator paramDefs/description.
  opsRevision: 0,
  // Dynamic custom ports: an incomplete local transition of committed module
  // ports (matchInputs pair, param-driven output count) waiting for the other
  // side. While set, all unrelated document requests/saves are refused by the
  // single request gate; only completing this transition or cancelling does a
  // PUT. The stage is never persisted and never becomes a draft key.
  portStage: null,
  // True only while commitPortStage is sending its own completion PUT.
  portStageSubmitting: false,
};

const els = {
  shell: document.getElementById("shell"),
  canvas: document.getElementById("canvas"),
  zoomOut: document.getElementById("zoom-out"),
  zoomReset: document.getElementById("zoom-reset"),
  zoomIn: document.getElementById("zoom-in"),
  zoomFit: document.getElementById("zoom-fit"),
  errors: document.getElementById("errors"),
  errorList: document.getElementById("error-list"),
  breadcrumb: document.getElementById("breadcrumb"),
  busy: document.getElementById("busy"),
  dirty: document.getElementById("dirty"),
  layoutStatus: document.getElementById("layout-status"),
  save: document.getElementById("save"),
  refreshCatalog: document.getElementById("refresh-catalog"),
  undo: document.getElementById("undo"),
  redo: document.getElementById("redo"),
  traceToggle: document.getElementById("trace-toggle"),
  graphSearch: document.getElementById("graph-search"),
  minimapToggle: document.getElementById("minimap-toggle"),
  arrange: document.getElementById("arrange"),
  solveToggle: document.getElementById("solve-toggle"),
  opPicker: document.getElementById("op-picker"),
  addNode: document.getElementById("add-node"),
  removeNode: document.getElementById("remove-node"),
  detailsToggle: document.getElementById("details-toggle"),
  inspector: document.getElementById("inspector"),
  detailsClose: document.getElementById("details-close"),
  detailsTitle: document.getElementById("details-title"),
  selectionPanel: document.getElementById("selection-panel"),
  selectionSummary: document.getElementById("selection-summary"),
  groupDetails: document.getElementById("group-details"),
  groupSlot: document.getElementById("group-slot"),
  singleGroupSlot: document.getElementById("single-group-slot"),
  subgraphCreate: document.getElementById("subgraph-create"),
  variablesGroup: document.getElementById("group-variables"),
  nodesGroup: document.getElementById("group-nodes"),
  scopeGroup: document.getElementById("group-scope"),
  variableForm: document.getElementById("variable-form"),
  variableCreate: document.getElementById("variable-create"),
  varName: document.getElementById("var-name"),
  varDtype: document.getElementById("var-dtype"),
  varShape: document.getElementById("var-shape"),
  varNewName: document.getElementById("var-new-name"),
  varHint: document.getElementById("var-hint"),
  varRename: document.getElementById("var-rename"),
  newVarName: document.getElementById("new-var-name"),
  addVar: document.getElementById("add-var"),
  varApply: document.getElementById("var-apply"),
  moduleForm: document.getElementById("module-form"),
  nodeName: document.getElementById("node-name"),
  nodeOp: document.getElementById("node-op"),
  nodeCreate: document.getElementById("node-create"),
  nodeDelete: document.getElementById("node-delete"),
  fieldList: document.getElementById("field-list"),
  subgraphForm: document.getElementById("subgraph-form"),
  subgraphName: document.getElementById("subgraph-name"),
  addSubgraph: document.getElementById("add-subgraph"),
  groupSelection: document.getElementById("group-selection"),
  groupCount: document.getElementById("group-count"),
  groupHint: document.getElementById("group-hint"),
  opRegisterOpen: document.getElementById("op-register-open"),
  opStatus: document.getElementById("op-status"),
  opDialog: document.getElementById("op-dialog"),
  opForm: document.getElementById("op-form"),
  opExamples: document.getElementById("op-examples"),
  opSource: document.getElementById("op-source"),
  opCases: document.getElementById("op-cases"),
  opAddCase: document.getElementById("op-add-case"),
  opPreview: document.getElementById("op-preview"),
  opPreviewResult: document.getElementById("op-preview-result"),
  opErrors: document.getElementById("op-errors"),
  opBusy: document.getElementById("op-busy"),
  opCancel: document.getElementById("op-cancel"),
  opClose: document.getElementById("op-close"),
  opSubmit: document.getElementById("op-submit"),
  varCount: document.getElementById("variable-count"),
  nodeCount: document.getElementById("node-count"),
  publishSubgraph: document.getElementById("publish-subgraph"),
  toggleSubgraph: document.getElementById("toggle-subgraph"),
  releaseSubgraph: document.getElementById("release-subgraph"),
  releaseDialog: document.getElementById("release-dialog"),
  palette: document.getElementById("palette"),
  paletteToggle: document.getElementById("palette-toggle"),
  paletteSearch: document.getElementById("palette-search"),
  paletteClear: document.getElementById("palette-clear"),
  paletteStatus: document.getElementById("palette-status"),
  paletteEmpty: document.getElementById("palette-empty"),
  builtinToggle: document.getElementById("builtin-toggle"),
  builtinOpList: document.getElementById("builtin-op-list"),
  shapeToggle: document.getElementById("shape-toggle"),
  shapeOpList: document.getElementById("shape-op-list"),
  subgraphToggle: document.getElementById("subgraph-toggle"),
  paletteSubgraphList: document.getElementById("palette-subgraph-list"),
  libraryToggle: document.getElementById("library-toggle"),
  paletteLibraryList: document.getElementById("palette-library-list"),
  operatorDialog: document.getElementById("operator-dialog"),
  operatorDialogTitle: document.getElementById("operator-dialog-title"),
  operatorForm: document.getElementById("operator-form"),
  operatorOpName: document.getElementById("operator-op-name"),
  operatorName: document.getElementById("operator-name"),
  operatorFields: document.getElementById("operator-fields"),
  operatorParamsSlot: document.getElementById("operator-params-slot"),
  operatorErrors: document.getElementById("operator-errors"),
  operatorSubmit: document.getElementById("operator-submit"),
  operatorCancel: document.getElementById("operator-cancel"),
  operatorClose: document.getElementById("operator-close"),
  subgraphCopyDialog: document.getElementById("subgraph-copy-dialog"),
  subgraphCopyTitle: document.getElementById("subgraph-copy-title"),
  subgraphCopyForm: document.getElementById("subgraph-copy-form"),
  subgraphCopyName: document.getElementById("subgraph-copy-name"),
  subgraphCopyContent: document.getElementById("subgraph-copy-content"),
  subgraphCopySummary: document.getElementById("subgraph-copy-summary"),
  subgraphCopyErrors: document.getElementById("subgraph-copy-errors"),
  subgraphCopySubmit: document.getElementById("subgraph-copy-submit"),
  subgraphCopyCancel: document.getElementById("subgraph-copy-cancel"),
  subgraphCopyClose: document.getElementById("subgraph-copy-close"),
  publishDialog: document.getElementById("publish-dialog"),
  publishForm: document.getElementById("publish-form"),
  publishName: document.getElementById("publish-name"),
  publishCategory: document.getElementById("publish-category"),
  publishTarget: document.getElementById("publish-target"),
  publishRows: document.getElementById("publish-rows"),
  publishPreview: document.getElementById("publish-preview"),
  publishDiff: document.getElementById("publish-diff"),
  publishErrors: document.getElementById("publish-errors"),
  publishSubmit: document.getElementById("publish-submit"),
  publishCancel: document.getElementById("publish-cancel"),
  publishClose: document.getElementById("publish-close"),
  insertDialog: document.getElementById("insert-dialog"),
  insertForm: document.getElementById("insert-form"),
  insertModule: document.getElementById("insert-module"),
  insertVersion: document.getElementById("insert-version"),
  insertName: document.getElementById("insert-name"),
  insertRows: document.getElementById("insert-rows"),
  insertPreview: document.getElementById("insert-preview"),
  insertErrors: document.getElementById("insert-errors"),
  insertSubmit: document.getElementById("insert-submit"),
  insertCancel: document.getElementById("insert-cancel"),
  insertClose: document.getElementById("insert-close"),
  versionPanel: document.getElementById("version-panel"),
  versionName: document.getElementById("version-name"),
  versionStatus: document.getElementById("version-status"),
  versionSource: document.getElementById("version-source"),
  versionBoundary: document.getElementById("version-boundary"),
  versionDeps: document.getElementById("version-deps"),
  versionUpgrade: document.getElementById("version-upgrade"),
  versionCopy: document.getElementById("version-copy"),
  versionDetach: document.getElementById("version-detach"),
  upgradeDialog: document.getElementById("upgrade-dialog"),
  upgradeTitle: document.getElementById("upgrade-dialog-title"),
  upgradeDiff: document.getElementById("upgrade-diff"),
  upgradeImpacts: document.getElementById("upgrade-impacts"),
  upgradeBindings: document.getElementById("upgrade-bindings"),
  upgradeRows: document.getElementById("upgrade-rows"),
  upgradeTarget: document.getElementById("upgrade-target"),
  upgradeReuse: document.getElementById("upgrade-reuse"),
  upgradePreview: document.getElementById("upgrade-preview"),
  upgradeSubmit: document.getElementById("upgrade-submit"),
  upgradeCancel: document.getElementById("upgrade-cancel"),
  upgradeClose: document.getElementById("upgrade-close"),
  upgradeErrors: document.getElementById("upgrade-errors"),
  outerVariableWrap: document.getElementById("outer-variable-wrap"),
  outerVariable: document.getElementById("outer-variable"),
  outerVariableHint: document.getElementById("outer-variable-hint"),
  metaEditorSlot: document.getElementById("meta-editor-slot"),
  opRegistrationSlot: document.getElementById("op-registration-slot"),
  insertParamsSlot: document.getElementById("insert-params-slot"),
  insertEmbedded: document.getElementById("insert-embedded"),
  insertEmbeddedRows: document.getElementById("insert-embedded-rows"),
  embeddedPanel: document.getElementById("embedded-panel"),
  embeddedCount: document.getElementById("embedded-count"),
  embeddedRows: document.getElementById("embedded-rows"),
  embeddedHint: document.getElementById("embedded-hint"),
  embeddedErrors: document.getElementById("embedded-errors"),
  embeddedPreview: document.getElementById("embedded-preview"),
  embeddedApply: document.getElementById("embedded-apply"),
};

// The inspector's stable metadata editor. `onApply` is a hoisted declaration
// below; the factory only builds DOM when render(ctx) is called.
const metaEditor = createMetaEditor({ onApply: applyMetaPatch });

const svg = document.createElementNS(SVG_NS, "svg");
svg.setAttribute("class", "graph");
svg.setAttribute("role", "presentation");
els.canvas.replaceChildren(svg);

// The last drawn graph, keyed by everything except selection. A click that
// only moves the selection flips classes in place instead of re-routing.
const graphCache = { signature: null };
// The last effective layout of the visible scope; placement uses it to pin
// existing items at their on-screen coordinates before adding a new one.
let lastScopeLayout = null;

// --- dynamic ports: local staging, limits and hints -------------------------

// Load the small stylesheet for the port summary and staging banner. The page
// body is not edited for this feature; the module injects its own stylesheet.
const portStyleLink = document.createElement("link");
portStyleLink.rel = "stylesheet";
portStyleLink.href = "/dynamic-ports.css";
document.head.append(portStyleLink);

let portStageHintEl = null;
let portStageMessageEl = null;
let portStageCancelEl = null;
let portModeHintEl = null;

/** Whether the current staging can still accept local completion actions. */
function portStageCanContinue() {
  return Boolean(state.portStage)
    && state.putInFlight === 0
    && state.fieldTimer === null
    && state.editBase === null
    && !state.varSaving
    && !state.metaSaving
    && !state.saving
    && !state.portStageSubmitting
    && !isLockedView();
}

function portScopeLabel(path, name) {
  return Array.isArray(path) && path.length > 0 ? `${path.join(" / ")} / ${name}` : name;
}

/** Plan for one leaf module of a document without throwing on stale paths. */
function portPlanAt(doc, at, name) {
  if (!doc) {
    return null;
  }
  try {
    const scope = getScope(doc, Array.isArray(at) ? at : state.path);
    const node = scope && scope.modules ? scope.modules[name] : null;
    if (!node || typeof node !== "object" || isSubgraph(node)) {
      return null;
    }
    return portPlan(doc, Array.isArray(at) ? at : state.path, name, catalogEntry(node.op));
  } catch {
    return null;
  }
}

/** Non-draft modules whose port counts currently need completion or fixing. */
function portIssuesNow(doc) {
  if (!doc) {
    return [];
  }
  try {
    return collectPortIssues(doc, (op) => catalogEntry(op))
      .filter((item) => !isDraft(item.path, item.name));
  } catch {
    return [];
  }
}

function portIssuesDetail(issues) {
  return (Array.isArray(issues) ? issues : [])
    .map((item) => `${portScopeLabel(item.path, item.name)}：${item.plan.message}`)
    .join("；");
}

function portStageDetail() {
  const issues = portIssuesNow(state.doc);
  if (issues.length === 0) {
    return "端口数量已补齐，但服务端校验尚未通过；请查看错误信息，或按「取消暂存」（Esc）恢复原端口与连线。";
  }
  const count = issues.length;
  return `端口待补齐（${count} 个模块）：${portIssuesDetail(issues)}。补齐后自动提交；按 Esc 或「取消暂存」可恢复原端口与连线。`;
}

function portStageBlockedMessage() {
  return "端口待补齐：请先完成当前模块的端口修改，或按 Esc 取消暂存。";
}

/** Keys of modules this local staged transition is allowed to touch. */
function portStageAllowsKey(key) {
  if (!state.portStage) {
    return false;
  }
  if (state.portStage.involved.has(key)) {
    return true;
  }
  return portIssuesNow(state.doc).some((item) => item.key === key);
}

function portStageAllowsModule(path, name) {
  if (!portStageCanContinue()) {
    return false;
  }
  return portStageAllowsKey(JSON.stringify([...(Array.isArray(path) ? path : state.path), name]));
}

/** Allow metadata edits that belong to the staged repair only. */
function portStageAllowsMeta(target) {
  if (!target || !portStageCanContinue()) {
    return false;
  }
  if (target.kind === "variable") {
    return false;
  }
  const base = [...(Array.isArray(target.path) ? target.path : []), target.name];
  if (portStageAllowsKey(JSON.stringify(base))) {
    return true;
  }
  if (target.kind !== "subgraph") {
    return false;
  }
  const keys = [...state.portStage.involved, ...portIssuesNow(state.doc).map((item) => item.key)];
  for (const key of keys) {
    let segments;
    try {
      segments = JSON.parse(key);
    } catch {
      continue;
    }
    if (Array.isArray(segments) && segments.length > base.length
        && base.every((part, index) => segments[index] === part)) {
      return true;
    }
  }
  return false;
}

function portStageAllowsWireDrag() {
  return Boolean(state.portStage) && portStageCanContinue();
}

/** Begin or extend one local port transition without touching draft keys. */
function beginPortStage({ undoBefore, undoPath, undoEpoch, label, target }) {
  if (!state.portStage) {
    state.portStage = {
      undoBefore,
      undoPath: [...(Array.isArray(undoPath) ? undoPath : state.path)],
      undoEpoch,
      label: label || "补齐端口",
      involved: new Set(),
    };
  }
  if (target && typeof target.name === "string") {
    const targetPath = Array.isArray(target.path) ? target.path : state.path;
    state.portStage.involved.add(JSON.stringify([...targetPath, target.name]));
  }
  for (const item of portIssuesNow(state.doc)) {
    state.portStage.involved.add(item.key);
  }
  return state.portStage;
}

/** Escape/undo/button: restore the pre-stage document and edge styles. */
function cancelPortStage(reason = "cancel") {
  const stage = state.portStage;
  if (!stage) {
    return false;
  }
  if (state.portStageSubmitting || state.putInFlight > 0) {
    renderErrors([issue("", "正在提交端口修改，请稍候…")]);
    return false;
  }
  const restored = restoreSnapshot(stage.undoBefore);
  state.doc = restored.doc;
  state.drafts = restored.drafts;
  state.positions = restored.positions;
  state.originHints = restored.originHints;
  state.edgeStyles = restored.edgeStyles instanceof Map ? restored.edgeStyles : new Map();
  state.portStage = null;
  state.portStageSubmitting = false;
  state.docVersion += 1;
  state.metaRevision += 1;
  graphCache.signature = null;
  if (edgeEditor && typeof edgeEditor.clear === "function") edgeEditor.clear();
  renderErrors([]);
  render();
  renderBusy();
  return true;
}

/**
 * Send the one whole-document PUT that completes the staged transition. A
 * rejected reply keeps the local staged state and its banner so the user can
 * adjust the ports (or cancel) instead of losing the half-completed edit.
 */
async function commitPortStage(kind = "port-stage") {
  const stage = state.portStage;
  if (!stage) {
    return false;
  }
  // A parent parameter can drive several leaf operators. Completing one leaf
  // must not PUT while another non-draft leaf still needs ports: keep the
  // local stage alive and explain what remains until every module agrees.
  const remainingBeforeCommit = portIssuesNow(state.doc);
  if (remainingBeforeCommit.length > 0) {
    for (const item of remainingBeforeCommit) {
      stage.involved.add(item.key);
    }
    render();
    renderErrors([]);
    renderBusy();
    return false;
  }
  const commitVersion = state.docVersion;
  state.portStageSubmitting = true;
  try {
    const payload = await putModel(() => withoutDrafts(state.doc), "port-stage");
    if (!accepted(payload)) {
      renderErrors(payloadErrors(payload, "无法补齐端口"));
      render();
      renderBusy();
      return false;
    }
    adoptShapes(payload);
    if (state.docVersion === commitVersion) {
      state.doc = withDrafts(payload.doc, state.doc);
      state.docVersion += 1;
    }
    state.portStage = null;
    state.edgeStyles = pruneEdgeStyles(state.edgeStyles, state.doc);
    renderErrors([]);
    render();
    renderBusy();
    recordUndo(stage.label, stage.undoBefore, stage.undoPath, stage.undoEpoch);
    return true;
  } catch (error) {
    renderErrors([issue("", `无法补齐端口: ${messageOf(error)}`)]);
    render();
    renderBusy();
    return false;
  } finally {
    state.portStageSubmitting = false;
    // Always refresh after the flag drops so a failed commit re-enables the
    // cancel button / Escape cancellation and the busy hint is truthful.
    renderBusy();
    renderPortStageHint();
  }
}

function ensurePortStageHint() {
  if (portStageHintEl && portStageHintEl.isConnected) {
    return portStageHintEl;
  }
  const banner = document.createElement("div");
  banner.id = "port-stage-hint";
  banner.className = "port-stage-hint";
  banner.hidden = true;
  banner.setAttribute("role", "status");
  banner.setAttribute("aria-live", "polite");
  banner.dataset.portStage = "true";
  const message = document.createElement("span");
  message.className = "port-stage-message";
  message.dataset.portStageMessage = "";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.id = "port-stage-cancel";
  cancel.className = "port-stage-cancel";
  cancel.textContent = "取消暂存（Esc）";
  cancel.title = "取消本次端口暂存并恢复原端口与连线样式（Esc / Ctrl+Z）";
  cancel.addEventListener("click", () => cancelPortStage("button"));
  banner.append(message, cancel);
  els.canvas.parentNode.append(banner);
  portStageHintEl = banner;
  portStageMessageEl = message;
  portStageCancelEl = cancel;
  return banner;
}

/** Paint the persistent local staging banner (hidden whenever no stage). */
function renderPortStageHint() {
  const banner = ensurePortStageHint();
  const active = Boolean(state.portStage);
  banner.hidden = !active;
  if (!active) {
    portStageMessageEl.textContent = "";
    delete banner.dataset.portStageModules;
    return;
  }
  const issues = portIssuesNow(state.doc);
  const submitting = Boolean(state.portStageSubmitting || state.putInFlight > 0);
  banner.dataset.portStageModules = JSON.stringify(issues.map((item) => item.key));
  banner.dataset.portStageBlocked = issues.length === 0 ? "true" : "false";
  banner.dataset.portStageSubmitting = submitting ? "true" : "false";
  if (portStageCancelEl) {
    portStageCancelEl.disabled = submitting;
    portStageCancelEl.title = submitting
      ? "正在提交端口修改，请稍候…"
      : "取消本次端口暂存并恢复原端口与连线样式（Esc / Ctrl+Z）";
  }
  portStageMessageEl.textContent = submitting ? "正在提交端口修改…" : portStageDetail();
}

function ensurePortModeHint() {
  if (portModeHintEl && portModeHintEl.isConnected) {
    return portModeHintEl;
  }
  const hint = document.createElement("p");
  hint.id = "port-mode-hint";
  hint.className = "field-hint port-mode-hint";
  hint.hidden = true;
  els.fieldList.insertAdjacentElement("afterend", hint);
  portModeHintEl = hint;
  return hint;
}

function portRuleLabel(side, plan) {
  const data = plan[side];
  if (!data || data.mode === "legacy") {
    return "";
  }
  if (data.mode === "fixed") {
    return `固定 ${data.spec.count} 个`;
  }
  if (data.mode === "dynamic") {
    const min = Number.isInteger(data.spec.min) ? data.spec.min : 1;
    const max = data.spec.max === null || data.spec.max === undefined
      ? `${PORT_HARD_LIMIT}（安全上限）` : data.spec.max;
    return `动态 ${min}..${max} 个`;
  }
  if (data.mode === "matchInputs") {
    return "随输入数量（必须相等）";
  }
  if (data.mode === "param") {
    return data.target === null || data.target === undefined
      ? `随参数 ${data.param}（待解析）` : `随参数 ${data.param}=${data.target} 个`;
  }
  return String(data.mode || "");
}

/** Inspector summary of the selected leaf's port contract and current counts. */
function renderPortSummary() {
  const hint = ensurePortModeHint();
  const selected = selectedModule();
  if (!state.doc || !selected) {
    hint.hidden = true;
    hint.textContent = "";
    for (const key of ["portInputMode", "portOutputMode", "portInputs", "portOutputs", "portState"]) {
      delete hint.dataset[key];
    }
    return;
  }
  let plan = null;
  try {
    plan = portPlan(state.doc, state.path, selected.name, catalogEntry(selected.node.op));
  } catch {
    plan = null;
  }
  if (!plan || !plan.constrained) {
    hint.hidden = true;
    hint.textContent = "";
    for (const key of ["portInputMode", "portOutputMode", "portInputs", "portOutputs", "portState"]) {
      delete hint.dataset[key];
    }
    return;
  }
  hint.hidden = false;
  hint.dataset.portInputMode = plan.inputs.mode;
  hint.dataset.portOutputMode = plan.outputs.mode;
  hint.dataset.portInputs = String(plan.inputs.count);
  hint.dataset.portOutputs = String(plan.outputs.count);
  hint.dataset.portState = plan.blocked ? "blocked" : (plan.pending ? "pending" : "ready");
  const rules = `端口规则：输入 ${portRuleLabel("inputs", plan)}；输出 ${portRuleLabel("outputs", plan)}。`;
  const counts = `当前输入 ${plan.inputs.count} 个、输出 ${plan.outputs.count} 个。`;
  const status = plan.blocked
    ? `参数需先修正：${plan.message}`
    : plan.pending
      ? `待补齐：${plan.message}`
      : "数量符合要求";
  const text = rules + counts + status;
  hint.textContent = text;
  hint.title = text;
}

// The canvas tools share one read-only context and action dispatcher. The
// factory bindings stay null until the tail constructs them, so helpers and
// event wiring never read a temporal-dead-zone binding.
let alignment = null;
let nudgeScheduler = null;
let routeSettlement = null;
let lastExactRoutes = [];
let lastExactPathKey = null;
let routePointerDown = false;
let flowLens = null;
let graphNav = null;
let canvasMenu = null;
const api = {
  svg,
  canvas: els.canvas,
  context,
  point,
  notify,
  act,
};
const wireHints = createWireHints(api);

// --- PPT-like edge editor: independent-layout styles, drag reconnect, removal ---

// App-level pointer gestures that own the canvas. The internal edge-ui drag is
// not an app state.* drag, so it stays out of this list and out of context.blocked.
function edgeOtherGesturesActive() {
  return Boolean(
    state.wireDrag || state.pointerDrag || state.marqueeDrag
      || state.panDrag || state.paletteDrag,
  );
}

function edgeActive() {
  return Boolean(edgeEditor && typeof edgeEditor.active === "function" && edgeEditor.active());
}

function edgeNotify(message) {
  renderErrors([issue("", message)]);
}

function edgePoint(clientX, clientY) {
  return canvasPointFromClient(clientX, clientY);
}

function edgeContext() {
  // blocked = other app gestures or an open modal only. It must exclude the edge
  // editor own active drag or edge-ui would block its own gesture (recursion).
  return {
    path: state.path,
    styles: state.edgeStyles,
    busy: documentBusy(),
    locked: Boolean(isLockedView()),
    blocked: edgeOtherGesturesActive() || anyDialogOpen(),
    spaceHeld: Boolean(state.spaceHeld),
  };
}

// Insert the real .edge path and arrows under the node layer, exactly as the
// old inline draw loop did, and return the visible path for edge-ui.
function edgePaint(route, anchor) {
  const pathEl = edgeEl(route);
  svg.insertBefore(pathEl, anchor);
  const arrow = arrowForRoute(route);
  if (arrow) {
    svg.insertBefore(arrowEl(route, arrow), anchor);
  }
  return pathEl;
}

// edge-ui asks the app to drop its normal node/variable selection when an edge
// is pressed. Clear only that selection and repaint; never call edgeEditor.clear(),
// which would immediately deselect the edge just clicked and recurse.
function edgeClearItems() {
  if (state.selection.length) {
    applySelectionState([], "edge-items");
    render();
  }
}

function edgeChangeStyle(edge, style) {
  if (!state.doc) {
    return;
  }
  const before = undoSnapshot();
  const epoch = state.history.epoch;
  const path = [...state.path];
  const key = edgeKey(state.path, edge);
  const isAuto = !style || style.mode === "auto";
  if (isAuto) {
    state.edgeStyles.delete(key);
  } else {
    state.edgeStyles.set(key, style);
  }
  // Styles live in the independent layout and stay absent from the graph
  // signature; force a route repaint while edge-ui keeps the edge selected.
  graphCache.signature = null;
  redrawGraph();
  recordUndo(isAuto ? "恢复自动走线" : "修改连线线型", before, path, epoch);
  // Edge styles live in the independent layout, so this local-only change must
  // refresh its dirty badge now (restoring auto clears it) without a model PUT.
  renderLayoutStatus();
}

async function edgeReconnect(edge, drop) {
  if (!state.doc || editBlocked()) {
    renderBusy();
    return;
  }
  if (isLockedView()) {
    renderErrors([issue("", "锁定视图只读，不能改接连线")]);
    return;
  }
  const before = undoSnapshot();
  const epoch = state.history.epoch;
  const path = [...state.path];
  const previous = snapshotLocal();
  let planned;
  try {
    planned = planReconnect(state.doc, state.path, edge, drop, state.drafts);
  } catch (error) {
    renderErrors([issue("", messageOf(error))]);
    return;
  }
  if (!planned) {
    return; // identical target: no document change, no PUT or history step
  }
  const { doc: nextDoc, edge: newEdge, changed } = planned;
  const previousStyles = state.edgeStyles;
  const nextStyles = reconnectEdgeStyles(previousStyles, state.path, edge, drop, newEdge, state.doc);
  if (nextStyles.size > 1) {
    try {
      const layout = effectiveLayout(nextDoc);
      const routes = planQuickEdgeRoutes(layout, getScope(nextDoc, path).modules);
      const hit = reconnectConflict(routes, path, previousStyles, nextStyles);
      if (hit) {
        edgeNotify(`改接后「${hit.variable}」与「${hit.other}」的固定路径冲突（${Math.round(hit.x)}, ${Math.round(hit.y)}），已保留原连接`);
        return;
      }
    } catch (error) {
      edgeNotify("无法验证改接后的固定路径：" + messageOf(error));
      return;
    }
  }
  const rollbackStyleMigration = () => {
    state.edgeStyles = previousStyles;
  };
  // Optimistic local document plus whole-Map style migration; rolled back on failure.
  state.doc = nextDoc;
  state.edgeStyles = nextStyles;
  renderErrors([]);
  const draftNames = (changed || []).filter((name) => isDraft(state.path, name));
  if (draftNames.length > 0) {
    // planReconnect never splits one change across the draft/formal divide.
    render();
    for (const name of draftNames) {
      try {
        await promoteDraft(name);
      } catch (error) {
        rollbackStyleMigration();
        restoreAfterFailedWire(previous, state.docVersion, [issue("", `无法改接连线: ${messageOf(error)}`)]);
        return;
      }
    }
    state.edgeStyles = pruneEdgeStyles(state.edgeStyles, state.doc);
    recordUndo("改接连线", before, path, epoch);
    render();
    return;
  }
  state.docVersion += 1;
  const wireVersion = state.docVersion;
  render();
  try {
    const payload = await putModel(() => withoutDrafts(state.doc), "wire");
    if (!accepted(payload)) {
      rollbackStyleMigration();
      restoreAfterFailedWire(previous, wireVersion, payloadErrors(payload, "无法改接连线"));
      return;
    }
    adoptShapes(payload);
    if (state.docVersion === wireVersion) {
      state.doc = withDrafts(payload.doc, state.doc);
      state.docVersion += 1;
    }
    render();
    state.edgeStyles = pruneEdgeStyles(state.edgeStyles, state.doc);
    recordUndo("改接连线", before, path, epoch);
  } catch (error) {
    rollbackStyleMigration();
    restoreAfterFailedWire(previous, wireVersion, [issue("", `无法改接连线: ${messageOf(error)}`)]);
  }
}

async function edgeRemove(edge) {
  if (!edge) {
    return;
  }
  // All port removals enter the shared action, keeping the existing undo,
  // serialized PUT, rollback and guard behavior.
  await act("remove-port", {
    module: edge.module,
    kind: edge.kind,
    index: edge.index,
  });
}

const edgeEditor = createEdgeEditor({
  svg,
  canvas: els.canvas,
  point: edgePoint,
  context: edgeContext,
  clearItems: edgeClearItems,
  paint: edgePaint,
  changeStyle: edgeChangeStyle,
  reconnect: edgeReconnect,
  remove: edgeRemove,
  notify: edgeNotify,
  hints: wireHints,
}, wireHints);

// --- independent layout persistence ----------------------------------------

// The layout storage module is loaded lazily so an older static bundle never
// breaks app startup. Layout support is advertised by GET /api/model via a
// response header; an old server without it never receives layout requests.
let layoutStoreApi = null;
let layoutStoreLoading = null;
let layoutServerSupported = false;

function loadLayoutStore() {
  if (layoutStoreApi) {
    return Promise.resolve(layoutStoreApi);
  }
  if (!layoutStoreLoading) {
    layoutStoreLoading = import("./layout-store.mjs")
      .then((api) => {
        layoutStoreApi = api;
        return api;
      })
      .catch(() => null);
  }
  return layoutStoreLoading;
}

// --- loading --------------------------------------------------------------

/**
 * Fetch the model and the op catalog together. The catalog is optional chrome:
 * its failure is reported but never stops the graph from rendering.
 */
async function load() {
  const [modelResult, opsResult, libraryResult] = await Promise.allSettled([
    fetchJson("/api/model"),
    fetchJson("/api/ops"),
    fetchJson("/api/library"),
  ]);
  const errors = [];

  if (modelResult.status === "fulfilled") {
    const payload = modelResult.value;
    errors.push(...payloadErrors(payload, "无法加载模型"));
    if (payload && payload.ok && payload.doc) {
      // Origin hints live only for this editing session; a reloaded model
      // starts with none, so same-path nodes never reuse an old source hint.
      state.originHints.clear();
      state.doc = payload.doc;
      adoptShapes(payload);
      // A freshly loaded model is a hard boundary: old undo steps refer to a
      // different document and binding set, so drop the stack and bump epoch.
      resetUndo();
      const subWarnings = payload && payload.subgraphs && payload.subgraphs.warnings;
      if (Array.isArray(subWarnings)) {
        for (const warning of subWarnings) {
          if (warning && typeof warning.message === "string") {
            errors.push(warning);
          } else {
            errors.push(issue("", "组合模块绑定索引已忽略"));
          }
        }
      }
    }
  } else {
    errors.push(issue("", `无法加载模型: ${messageOf(modelResult.reason)}`));
  }

  if (opsResult.status === "fulfilled") {
    const payload = opsResult.value;
    errors.push(...payloadErrors(payload, "无法加载算子目录"));
    if (payload && Array.isArray(payload.ops)) {
      const ops = payload.ops.filter(
        (entry) => entry && typeof entry.op === "string",
      );
      rememberKnownShapeOps(ops);
      state.ops = annotateOpOrigins(ops);
      state.opsRevision += 1;
    }
  } else {
    errors.push(issue("", `无法加载算子目录: ${messageOf(opsResult.reason)}`));
  }

  if (libraryResult.status === "fulfilled") {
    const libraryPayload = libraryResult.value;
    if (libraryPayload && libraryPayload.ok === true) {
      state.library = {
        available: libraryPayload.available !== false,
        modules: Array.isArray(libraryPayload.modules) ? libraryPayload.modules : [],
        warning: libraryPayload.warning || null,
      };
    } else {
      state.library = { available: false, modules: [], warning: { message: "组合模块库不可用" } };
    }
  } else {
    state.library = {
      available: false,
      modules: [],
      warning: { message: "无法加载组合模块库: " + messageOf(libraryResult.reason) },
    };
  }

  if (!state.ops.some((entry) => entry.op === state.pendingOp)) {
    state.pendingOp = "";
  }
  renderOpPicker();
  state.positions = new Map();
  state.expandedSubgraphs = new Set();
  state.edgeStyles = new Map();
  state.layoutSavedKey = "";
  state.layoutWarning = "";
  state.frame = null;
  state.view = resetView();
  state.front = [];
  state.clipboard = null;
  await loadInitialLayout();
  if (state.layoutWarning) {
    errors.push(issue("", state.layoutWarning));
  }
  setSelection(emptySelection(), "load");
  renderErrors(errors);
}

/**
 * Load the independent layout for the freshly loaded document. Runs after
 * state.positions is reset and before the first render, never blocks model
 * loading on failure and only passes the draft-stripped document.
 */
async function loadInitialLayout() {
  state.layoutSavedKey = "";
  state.layoutWarning = "";
  if (!state.doc) {
    renderLayoutStatus();
    return;
  }
  const doc = withoutDrafts(state.doc);
  const store = await loadLayoutStore();
  if (!store) {
    state.layoutWarning = "布局模块不可用，布局不会保存";
    renderLayoutStatus();
    return;
  }
  try {
    const loaded = await store.loadLayout(doc);
    state.positions = loaded && loaded.positions instanceof Map
      ? loaded.positions
      : new Map();
    state.edgeStyles = loaded && loaded.edgeStyles instanceof Map
      ? loaded.edgeStyles
      : new Map();
    state.layoutWarning = loaded && typeof loaded.warning === "string" ? loaded.warning : "";
    state.layoutSavedKey = store.layoutKey(doc, state.positions, state.edgeStyles);
    state.frame = null;
  } catch (error) {
    state.positions = new Map();
    state.edgeStyles = new Map();
    state.layoutWarning = `无法加载布局: ${messageOf(error)}`;
  }
  renderLayoutStatus();
}


// --- catalog refresh (toolbar / native AI idle hint) ----------------------

/** Whether this native page may offer refresh (old HTML lacks the button). */
function catalogRefreshAvailable() {
  return Boolean(els.refreshCatalog)
    && Boolean(document.getElementById("vai-ai-live"));
}

/** True while the selected bound instance has unapplied embedded-variable edits. */
function embeddedRefreshPending() {
  const ctx = embeddedUI && embeddedUI.ctx;
  if (!ctx) return false;
  if (embeddedUI.busy || ctx.inFlight) return true;
  return embeddedPreviewTimer !== null || ctx.dirty === true || embeddedHasPending(ctx);
}

/** Why a catalog refresh must wait right now, or "" when it may start. */
function refreshBlockReason() {
  if (state.catalogRefreshing) return "正在刷新算子与组合模块…";
  if (documentBusy()) return busyMessage();
  const pending = aiPendingState(true);
  if (pending) {
    if (pending.reasons.includes("drafts")) return "当前有未完成的草稿，请先完成或连线后再刷新";
    if (pending.reasons.includes("dialog")) return "请先关闭当前弹窗，再刷新算子与组合模块";
    if (pending.reasons.includes("input")) {
      if (metaDraftPending()) return "详情里有未应用的属性修改，请先打开详情应用或清空后再刷新";
      if (nodeRenamePending()) return "详情里有未提交的模块名称，请先打开详情应用或清空后再刷新";
      return "还有未提交的输入或属性，请先应用或清空后再刷新";
    }
    if (pending.reasons.includes("loading")) return "模型尚未加载";
    return "画布上有未完成的编辑或操作，请先完成或取消后再刷新";
  }
  if (embeddedRefreshPending()) return "实例内嵌变量还有未应用的修改，请先应用或还原后再刷新";
  return "";
}

/** Store neutral refresh feedback in the shared #busy slot; only errors are red. */
function setRefreshStatus(text, kind = "ok") {
  state.refreshNotice = text;
  state.refreshNoticeKind = kind;
  renderBusy();
}

/**
 * Validate one refresh reply and derive the complete next catalog before any
 * state is written, so a partial or malformed reply can never pollute the page.
 */
function planCatalogRefresh(payload) {
  if (!payload || payload.ok !== true) {
    return { ok: false, errors: payloadErrors(payload, "无法刷新算子与组合模块") };
  }
  if (!Array.isArray(payload.ops)) {
    return { ok: false, errors: [issue("", "刷新回包缺少算子目录")] };
  }
  if (!isPlainObject(payload.shapes) || !isPlainObject(payload.scope_shapes)) {
    return { ok: false, errors: [issue("", "刷新回包缺少形状推断")] };
  }
  const ops = payload.ops.filter((entry) => entry && typeof entry.op === "string");
  const library = payload.library;
  let nextLibrary = null;
  let libraryWarning = "";
  if (library && library.ok === true && library.available !== false && Array.isArray(library.modules)) {
    nextLibrary = { available: true, modules: library.modules, warning: library.warning || null };
  } else {
    const raw = library && library.warning;
    const detail = typeof raw === "string" ? raw
      : raw && typeof raw.message === "string" ? raw.message : "";
    libraryWarning = "图库保留原有" + (detail ? "（" + detail + "）" : "");
  }
  return {
    ok: true,
    ops,
    shapes: payload.shapes,
    scopeShapes: payload.scope_shapes,
    library: nextLibrary,
    libraryWarning,
  };
}

/**
 * Reload the model-owned operator catalog, shared library and inference from
 * the native route and repaint the panels. Never reloads or writes the model,
 * never adopts bindings/layout/undo, and leaves dirty/saved state untouched.
 */
async function refreshCatalog(automatic = false) {
  if (state.catalogRefreshing) return false;
  const blocked = refreshBlockReason();
  if (blocked) {
    if (!automatic) setRefreshStatus(blocked, "busy");
    return false;
  }
  state.catalogRefreshing = true;
  state.refreshNotice = "";
  state.refreshNoticeKind = "";
  renderBusy();
  let failure = null;
  let plan = null;
  try {
    let payload;
    try {
      payload = await fetchJson("/api/desktop/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-VariAI-Request": "1" },
        body: "{}",
      });
    } catch (error) {
      failure = [issue("", `无法刷新算子与组合模块: ${messageOf(error)}`)];
    }
    if (!failure) {
      plan = planCatalogRefresh(payload);
      if (!plan.ok) {
        failure = plan.errors.length > 0 ? plan.errors : [issue("", "无法刷新算子与组合模块")];
      }
    }
  } finally {
    state.catalogRefreshing = false;
    renderBusy();
  }
  if (failure) {
    const first = failure.find((entry) => entry && typeof entry.message === "string" && entry.message);
    setRefreshStatus("刷新失败：" + (first ? first.message : "无法刷新算子与图库"), "error");
    return false;
  }
  rememberKnownShapeOps(plan.ops);
  state.ops = annotateOpOrigins(plan.ops);
  state.opsRevision += 1;
  state.shapes = shapeTable(plan.shapes);
  state.scopeShapes = scopeTable(plan.scopeShapes);
  if (plan.library) state.library = plan.library;
  if (!state.ops.some((entry) => entry.op === state.pendingOp)) state.pendingOp = "";
  // Derived-only invalidation: the document, bindings, layout, history and
  // selection are deliberately untouched (never clone the graph for undo).
  graphCache.signature = null;
  state.fieldRenderKey = null;
  state.metaRenderKey = null;
  lastExactRoutes = [];
  lastExactPathKey = null;
  embeddedUI.ctx = null;
  renderOpPicker();
  render();
  setRefreshStatus(
    plan.libraryWarning ? "算子与推断已刷新；" + plan.libraryWarning : "算子与图库已刷新",
    "ok",
  );
  return true;
}

function onRefreshClick() {
  if (!catalogRefreshAvailable()) return;
  refreshCatalog(false);
}

/** Native F5 refreshes the catalog instead of dropping unsaved canvas work. */
function handleRefreshKey(event) {
  if (!event || event.defaultPrevented || event.key !== "F5" || !catalogRefreshAvailable()) return false;
  if (typeof event.preventDefault === "function") event.preventDefault();
  if (!event.repeat) refreshCatalog(false);
  return true;
}

import { initReopenCurrent, REOPEN_ACTION } from "./reopen-current.mjs";
// Native File-menu reopen: guard unsaved work with the existing dirty/save
// state and in-flight write flags. Local pending edits stay owned by isDirty
// and the save flush; only real async work blocks the reload as busy.
function reopenHasUnsavedLayout() {
  try {
    if (state.layoutWarning) return true;
    if (!state.doc || !layoutStoreApi || typeof layoutStoreApi.layoutKey !== "function" || !state.layoutSavedKey) return false;
    const key = layoutStoreApi.layoutKey(withoutDrafts(state.doc), state.positions, state.edgeStyles);
    return key !== state.layoutSavedKey;
  } catch (err) {
    // Conservative: a failed layout-dirty check must not silently reopen over
    // possibly unsaved canvas/layout work; prompt Save / Don't-save instead.
    return true;
  }
}
initReopenCurrent({
  isDirty: () => isDirty() || reopenHasUnsavedLayout(),
  isBusy: () => Boolean(state.saving || state.catalogRefreshing || state.aiApplying || state.putInFlight > 0 || state.varSaving === true || state.metaSaving === true),
  saveModel: () => saveModel(),
  postReopen: async () => {
    let res;
    try {
      res = await fetch("/api/desktop/action", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-VariAI-Request": "1" },
        body: JSON.stringify({ action: REOPEN_ACTION }),
        credentials: "same-origin",
      });
    } catch (err) {
      throw new Error("无法连接本地桌面服务");
    }
    let payload = null;
    try { payload = await res.json(); } catch (err) { payload = null; }
    if (!res.ok || !payload || payload.ok !== true) {
      const msg = (payload && payload.errors && payload.errors[0] && payload.errors[0].message)
        || ("桌面未确认重开动作（HTTP " + res.status + "）");
      throw new Error(msg);
    }
  },
});

/** One JSON request; a non-JSON body (or a bare non-JSON error) is a failure. */
async function fetchJson(url, options) {
  const method = options && typeof options.method === "string"
    ? options.method.toUpperCase()
    : "GET";
  // One gate for every mutating request: while a local port stage is waiting
  // for its missing side, unrelated PUT/POST/save requests are refused. Only
  // commitPortStage sets portStageSubmitting around its own completion PUT.
  const stageCompletion = state.portStageSubmitting && method === "PUT" && url === "/api/model";
  if (method !== "GET" && state.portStage && !stageCompletion) {
    return { ok: false, errors: [issue("", portStageBlockedMessage())] };
  }
  const response = await fetch(url, options);
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error(`HTTP ${response.status}`);
  }
  if (!response.ok && !(payload && Array.isArray(payload.errors))) {
    throw new Error(`HTTP ${response.status}`);
  }
  // The model GET advertises whether this server persists layout sidecars.
  // Detection is limited to GET so a later PUT reply can never flip it off.
  if (method === "GET" && url === "/api/model" && response.headers) {
    layoutServerSupported = response.headers.get("X-VariAI-Layout") === "1";
    const store = await loadLayoutStore();
    if (store && typeof store.setLayoutSupport === "function") {
      store.setLayoutSupport(layoutServerSupported);
    }
  }
  return payload;
}

/**
 * Collect located issues from a response envelope. A failed response without
 * an `errors` list still yields one readable error instead of silence.
 */
function payloadErrors(payload, fallback) {
  const raw = payload && Array.isArray(payload.errors) ? payload.errors : [];
  if (raw.length > 0) {
    return raw.map((error) => ({
      path: typeof error?.path === "string" ? error.path : "",
      message: typeof error?.message === "string" ? error.message : fallback,
    }));
  }
  if (payload && payload.ok === false) {
    return [issue("", fallback)];
  }
  return [];
}

function issue(path, message) {
  return { path, message };
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/** Fill both op selects with the catalog, placeholder first, and sync them. */
function renderOpPicker() {
  const placeholderText = state.ops.length === 0 ? "无可用算子" : "选择算子…";
  const options = state.ops.map((entry) => {
    const option = document.createElement("option");
    option.value = entry.op;
    option.textContent = entry.op;
    return option;
  });
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = placeholderText;
  els.opPicker.replaceChildren(placeholder, ...options);
  els.nodeOp.replaceChildren(
    placeholder.cloneNode(true),
    ...options.map((option) => option.cloneNode(true)),
  );
  els.opPicker.value = state.pendingOp;
  els.nodeOp.value = state.pendingOp;
  renderModuleControls();
}

/** Pick the op a new node will be created with; both selects stay in step. */
function setPendingOp(value) {
  const known = state.ops.some((entry) => entry.op === value);
  state.pendingOp = known ? value : "";
  els.opPicker.value = state.pendingOp;
  els.nodeOp.value = state.pendingOp;
}

/** The catalog entry for `op`, or null when the catalog does not know it. */
function catalogEntry(op) {
  return state.ops.find((entry) => entry.op === op) || null;
}

/** Editable field descriptors for `op`, in catalog order. */
function catalogFields(op) {
  const entry = catalogEntry(op);
  if (!entry || !Array.isArray(entry.fields)) {
    return [];
  }
  return entry.fields.filter(
    (field) => field && typeof field.name === "string",
  );
}

/** Default configuration for a new node: every catalog field at its default. */
function catalogDefaults(op) {
  const fields = {};
  for (const field of catalogFields(op)) {
    // R8: the catalog reports a factory default as null because calling the
    // factory would run user code. Omit it so the server applies the class's
    // real default instead of a seeded substitute.
    if (isFactoryField(field)) {
      continue;
    }
    fields[field.name] = catalogFieldDefault(field);
  }
  return fields;
}

// --- restricted Python shape op registration -------------------------------

// One-click examples fill both the source editor and the ordered input rows.
const OP_EXAMPLES = {
  rowsum: {
    source: "def RowSum(x):\n    return x[:-1]",
    inputs: ["B, N"],
  },
  transpose: {
    source: "def Transpose(x):\n    return (x[1], x[0])",
    inputs: ["N, B"],
  },
  keep: {
    source: "def Keep(x):\n    return x",
    inputs: ["B, N"],
  },
  adddim: {
    source: "def AddDim(x):\n    return x + (1,)",
    inputs: ["B, N"],
  },
  joindims: {
    source: "def JoinDims(x, y):\n    return x + y",
    inputs: ["B, N", "M"],
  },
  flatten: {
    source: "def Flatten(x):\n    if len(x) <= 2:\n        return x\n    size = 1\n    for dim in x[1:]:\n        size *= dim\n    return (x[0], size)",
    inputs: ["B, N, M"],
  },
  broadcast: {
    source: "def BroadcastPair(x, y):\n    return broadcast(x, y)",
    inputs: ["B, 1, 256", "1, 128, 256"],
  },
};

// Local state of the registration dialog only: never part of the document.
const opDialog = { busy: false };

function opDialogOpen() {
  return Boolean(els.opDialog && els.opDialog.open);
}

/** Headers required by the bounded JSON ops endpoints (same-origin only). */
function opHeaders() {
  return {
    "Content-Type": "application/json",
    "X-VariAI-Request": "1",
  };
}

function opCaseCount() {
  return els.opCases.querySelectorAll(".op-case").length;
}

/** Renumber case rows and keep the add/remove disabled states in sync. */
function syncOpCases() {
  const rows = [...els.opCases.querySelectorAll(".op-case")];
  const allowEmpty = dynamicRegister.isEnabled();
  const maxRows = dynamicRegister.maxInputRows();
  rows.forEach((row, index) => {
    const label = row.querySelector(".op-case-label");
    const input = row.querySelector(".op-case-input");
    const remove = row.querySelector(".op-case-remove");
    if (label) {
      label.textContent = `输入 ${index + 1}`;
    }
    if (input) {
      input.setAttribute("aria-label", `输入 ${index + 1} 形状`);
      input.disabled = opDialog.busy;
    }
    if (remove) {
      remove.setAttribute("aria-label", `移除输入 ${index + 1}`);
      remove.disabled = opDialog.busy || (!allowEmpty && rows.length <= 1);
    }
  });
  els.opAddCase.disabled = opDialog.busy || rows.length >= maxRows;
}

function addOpCase(value, force = false) {
  const rowLimit = dynamicRegister.isEnabled()
    ? dynamicRegister.maxInputRows()
    : MAX_OP_CASES;
  if (!force && opCaseCount() >= rowLimit) {
    return;
  }
  const row = document.createElement("div");
  row.className = "op-case";
  const label = document.createElement("span");
  label.className = "op-case-label";
  label.setAttribute("aria-hidden", "true");
  const input = document.createElement("input");
  input.className = "op-case-input";
  input.type = "text";
  input.placeholder = "例如 B, N（留空 = 标量）";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.value = value;
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "op-case-remove";
  remove.textContent = "×";
  row.append(label, input, remove);
  els.opCases.append(row);
  syncOpCases();
}

/**
 * Replace all case rows. The old mode keeps at least one row; with custom
 * ports enabled, zero rows are allowed when the inputs config permits it.
 * Nothing is sliced away silently: out-of-range row counts surface as errors.
 */
function setOpCases(values) {
  const list = Array.isArray(values) ? values : [];
  const effective = list.length === 0 && !dynamicRegister.isEnabled() ? [""] : list;
  els.opCases.replaceChildren();
  for (const value of effective) {
    addOpCase(String(value), true);
  }
  syncOpCases();
}

function removeOpCase(button) {
  const row = button.closest(".op-case");
  if (!row || (opCaseCount() <= 1 && !dynamicRegister.isEnabled())) {
    return;
  }
  row.remove();
  syncOpCases();
}

function collectOpCaseInputs() {
  return [...els.opCases.querySelectorAll(".op-case-input")].map(
    (input) => input.value.trim(),
  );
}

function clearOpErrors() {
  els.opErrors.replaceChildren();
}

/** Pull a 1-based line out of a located path such as 第 2 行第 12 列. */
function parseOpLine(path) {
  const match = /第\s*(\d+)\s*行/.exec(typeof path === "string" ? path : "");
  return match ? Number(match[1]) : null;
}

/** Render located errors; errors with a line become buttons that jump there. */
function showOpErrors(errors) {
  const items = errors.map((error) => {
    const item = document.createElement("li");
    item.className = "error";
    const path = typeof error?.path === "string" ? error.path : "";
    const message = typeof error?.message === "string"
      ? error.message
      : "无法完成操作";
    const line = Number.isInteger(error?.line)
      ? error.line
      : parseOpLine(path);
    const parts = [];
    if (path) {
      const location = document.createElement("span");
      location.className = "error-path";
      location.textContent = path;
      parts.push(location);
    }
    const text = document.createElement("span");
    text.className = "error-message";
    text.textContent = message;
    parts.push(text);
    if (line !== null) {
      item.classList.add("error-locatable");
      const jump = document.createElement("button");
      jump.type = "button";
      jump.className = "error-jump";
      jump.dataset.opLine = String(line);
      jump.title = `定位到第 ${line} 行`;
      jump.append(...parts);
      item.append(jump);
    } else {
      item.append(...parts);
    }
    return item;
  });
  els.opErrors.replaceChildren(...items);
}

/** Focus the editor and select one 1-based source line. */
function locateOpLine(line) {
  const lines = els.opSource.value.split("\n");
  const target = Math.min(
    Math.max(Number(line) || 1, 1),
    Math.max(lines.length, 1),
  );
  let start = 0;
  for (let index = 0; index < target - 1; index += 1) {
    start += lines[index].length + 1;
  }
  const end = start + (lines[target - 1]?.length ?? 0);
  els.opSource.focus();
  els.opSource.setSelectionRange(start, end);
  els.opSource.scrollTop = Math.max(0, (target - 2) * 20);
}

function setOpBusy(busy, label) {
  opDialog.busy = busy;
  els.opSource.disabled = busy;
  setContainerControlsBusy(els.opRegistrationSlot, busy);
  dynamicRegister.setBusy(busy);
  for (const button of [
    els.opPreview,
    els.opSubmit,
    els.opCancel,
    els.opClose,
    ...els.opExamples.querySelectorAll("button"),
  ]) {
    button.disabled = busy;
  }
  els.opBusy.hidden = !busy;
  els.opBusy.textContent = busy ? label : "";
  syncOpCases();
}

function resetOpDialogTransient() {
  setOpBusy(false, "");
  clearOpErrors();
  clearOpPreviewResult();
  if (metaEditor && typeof metaEditor.resetRegistration === "function") {
    try {
      metaEditor.resetRegistration();
    } catch {
      // A stale registration form must never prevent the dialog from closing.
    }
  }
  dynamicRegister.reset();
}

function showOpStatus(text) {
  els.opStatus.textContent = text;
  els.opStatus.hidden = !text;
}

/**
 * Read the registration form owned by the metadata editor. The result never
 * mutates the dialog: preview and register both send the definitions, the
 * plain-text description and the explicit preview instance values, and omit
 * `params` while it is empty so no default is materialised on the wire.
 */
function readOperatorRegistration() {
  let registration = null;
  try {
    registration = metaEditor && typeof metaEditor.readRegistration === "function"
      ? metaEditor.readRegistration()
      : null;
  } catch (error) {
    renderErrors([issue("", `无法读取算子参数表单: ${messageOf(error)}`)]);
    return null;
  }
  const raw = registration && typeof registration === "object" ? registration : {};
  const paramDefs = raw.paramDefs && typeof raw.paramDefs === "object" && !Array.isArray(raw.paramDefs)
    ? raw.paramDefs
    : {};
  const description = typeof raw.description === "string" ? raw.description : "";
  const params = raw.params && typeof raw.params === "object" && !Array.isArray(raw.params)
    ? raw.params
    : {};
  const valid = raw.valid !== false;
  const errors = (Array.isArray(raw.errors) ? raw.errors : [])
    .map((entry) => (typeof entry === "string"
      ? issue("", entry)
      : issue(typeof entry?.path === "string" ? entry.path : "",
        typeof entry?.message === "string" ? entry.message : String(entry))))
    .filter((entry) => entry.message !== "");
  return { paramDefs, description, params, valid, errors };
}

/** The bounded POST body shared by preview and register. */
function opMetadataBody(registration, extra = {}) {
  const body = {
    ...extra,
    paramDefs: registration.paramDefs,
    description: registration.description,
  };
  if (Object.keys(registration.params).length > 0) {
    body.params = registration.params;
  }
  return body;
}

// Port configuration / multi-output preview lives in its own module; the dialog
// passes its metadata editor state in for positive-integer output parameters.
const dynamicRegister = createDynamicRegister({
  dialog: els.opDialog,
  readParamContext: () => {
    try {
      return metaEditor && typeof metaEditor.readRegistration === "function"
        ? metaEditor.readRegistration()
        : null;
    } catch {
      return null;
    }
  },
  onChange: () => {
    syncOpCases();
    clearOpPreviewResult();
  },
});
dynamicRegister.reset();

/** Open the modal: focus the editor and clear any previous errors. */
function openOpDialog() {
  if (anyDialogOpen() || state.releasePending) {
    return;
  }
  resetOpDialogTransient();
  els.opStatus.hidden = true;
  els.opStatus.textContent = "";
  if (els.opRegistrationSlot && metaEditor && typeof metaEditor.registration === "function") {
    try {
      metaEditor.registration(els.opRegistrationSlot);
    } catch (error) {
      renderErrors([issue("", `无法显示算子参数表单: ${messageOf(error)}`)]);
    }
  }
  dynamicRegister.refresh();
  if (opCaseCount() === 0) {
    addOpCase("");
  }
  syncOpCases();
  els.opDialog.showModal();
  els.opSource.focus();
}

/** Close the modal; no request is sent and no document state is touched. */
function closeOpDialog() {
  if (!opDialogOpen() || opDialog.busy) {
    return;
  }
  els.opDialog.close();
}

/** Fill the editor and ordered input rows from one built-in example. */
function applyOpExample(key) {
  const example = OP_EXAMPLES[key] || dynamicRegister.example(key);
  if (!example || opDialog.busy) {
    return;
  }
  els.opSource.value = example.source;
  // Switching examples must not inherit a previous error jump's scroll or
  // selection: show the new source from its first line. Focus stays on the
  // example button the user clicked; there is no surprise focus grab.
  els.opSource.setSelectionRange(0, 0);
  els.opSource.scrollTop = 0;
  els.opSource.scrollLeft = 0;
  dynamicRegister.applyExample(example);
  setOpCases(example.inputs);
  clearOpErrors();
  clearOpPreviewResult();
}

function formatOpOutput(output) {
  if (!Array.isArray(output)) {
    return "[]";
  }
  return "[" + output.map((dim) => JSON.stringify(dim)).join(", ") + "]";
}

/** Clear both old text and the new all-outputs markup/attributes. */
function clearOpPreviewResult() {
  els.opPreviewResult.textContent = "";
  delete els.opPreviewResult.dataset.outputs;
  delete els.opPreviewResult.dataset.outputCount;
}

/** Ask the server for the output shape only; nothing is written or registered. */
async function previewShapeOp() {
  if (opDialog.busy || !opDialogOpen()) {
    return;
  }
  const source = els.opSource.value;
  const inputs = collectOpCaseInputs();
  const registration = readOperatorRegistration();
  if (registration === null) {
    return;
  }
  if (registration.valid === false) {
    showOpErrors(registration.errors.length > 0
      ? registration.errors
      : [issue("", "算子参数表单尚未通过校验，请先修正后预览")]);
    return;
  }
  const portPlan = dynamicRegister.plan(registration, {
    inputCount: inputs.length,
    forPreview: true,
  });
  if (!portPlan.ok) {
    showOpErrors(portPlan.errors.map((entry) => issue(entry.path, entry.message)));
    return;
  }
  clearOpErrors();
  clearOpPreviewResult();
  setOpBusy(true, "正在预览形状…");
  let payload = null;
  let failure = null;
  const requestBody = portPlan.enabled
    ? opMetadataBody(registration, { source, inputs, ...portPlan.extra })
    : opMetadataBody(registration, { source, inputs });
  try {
    payload = await fetchJson("/api/ops/preview", {
      method: "POST",
      headers: opHeaders(),
      body: JSON.stringify(requestBody),
    });
  } catch (error) {
    failure = [issue("", `无法预览形状: ${messageOf(error)}`)];
  }
  setOpBusy(false, "");
  if (failure !== null) {
    showOpErrors(failure);
    return;
  }
  if (!payload || payload.ok !== true) {
    showOpErrors(payloadErrors(payload, "无法预览形状"));
    return;
  }
  if (portPlan.enabled) {
    if (!dynamicRegister.showPreview(payload)) {
      showOpErrors([issue("", "无法预览形状: 服务未返回 outputs 形状数组")]);
    }
    return;
  }
  els.opPreviewResult.textContent = `输出形状：${formatOpOutput(payload.output)}`;
}

/**
 * Register the source, adopt the returned catalog, and refresh both op selects.
 * The document, drafts, selection and pending op stay exactly as they were:
 * this never PUTs /api/model, never adopts shapes and never reloads the graph.
 */
async function registerShapeOp(event) {
  if (event) {
    event.preventDefault();
  }
  if (opDialog.busy) {
    return;
  }
  const source = els.opSource.value;
  const registration = readOperatorRegistration();
  if (registration === null) {
    return;
  }
  if (registration.valid === false) {
    showOpErrors(registration.errors.length > 0
      ? registration.errors
      : [issue("", "算子参数表单尚未通过校验，请先修正后注册")]);
    return;
  }
  const portPlan = dynamicRegister.plan(registration, { forPreview: false });
  if (!portPlan.ok) {
    showOpErrors(portPlan.errors.map((entry) => issue(entry.path, entry.message)));
    return;
  }
  clearOpErrors();
  setOpBusy(true, "正在注册算子…");
  let payload = null;
  let failure = null;
  const requestBody = portPlan.enabled
    ? opMetadataBody(registration, { source, ...portPlan.extra })
    : opMetadataBody(registration, { source });
  try {
    payload = await fetchJson("/api/ops", {
      method: "POST",
      headers: opHeaders(),
      body: JSON.stringify(requestBody),
    });
  } catch (error) {
    failure = [issue("", `无法注册算子: ${messageOf(error)}`)];
  }
  setOpBusy(false, "");
  if (failure !== null) {
    showOpErrors(failure);
    return;
  }
  if (!payload || payload.ok !== true) {
    showOpErrors(payloadErrors(payload, "无法注册算子"));
    return;
  }
  const name = typeof payload.op === "string" ? payload.op : "";
  const listed = Array.isArray(payload.ops)
    ? payload.ops.filter((entry) => entry && typeof entry.op === "string")
    : [];
  if (name) {
    knownShapeOps.add(name);
  }
  // An older server omits origin; the page still knows what it registered here,
  // so a freshly registered op lands in the shape group without a restart.
  const ops = listed.length > 0
    ? listed
    : [
      ...state.ops,
      ...(name && !state.ops.some((entry) => entry.op === name)
        ? [{ op: name, fields: [] }]
        : []),
    ];
  state.ops = annotateOpOrigins(ops);
  state.opsRevision += 1;
  renderOpPicker();
  renderPalette();
  if (metaEditor && typeof metaEditor.resetRegistration === "function") {
    try {
      metaEditor.resetRegistration();
    } catch {
      // The dialog is closing; a reset problem must not hide the registration.
    }
  }
  closeOpDialog();
  resetUndo();
  if (metaEditor && typeof metaEditor.focus === "function") {
    try {
      metaEditor.focus();
    } catch {
      // Focus is a convenience; a stale selection must not undo registration.
    }
  }
  showOpStatus(
    name
      ? `已注册算子 ${name}，可直接在算子下拉中使用。`
      : "算子已注册，可直接在算子下拉中使用。",
  );
}


// --- errors ---------------------------------------------------------------

/**
 * Replace the error list with the located issues from the last request. An
 * issue whose JSON path maps onto a scope and node becomes one full-width
 * button carrying `data-path`; every other issue stays plain text (a file
 * path, `version`, or an unknown top-level field has nowhere to jump to).
 */
let subgraphPortHintEl = null;

function renderErrors(errors) {
  // A full error-list render replaces any transient boundary hint button.
  subgraphPortHintEl = null;
  const items = errors.map((error) => {
    const item = document.createElement("li");
    item.className = "error";
    const parts = [];
    if (error.path) {
      const location = document.createElement("span");
      location.className = "error-path";
      location.textContent = error.path;
      parts.push(location);
    }
    const message = document.createElement("span");
    message.className = "error-message";
    message.textContent = error.message;
    parts.push(message);
    if (resolveErrorPath(error.path) !== null) {
      item.classList.add("error-locatable");
      const jump = document.createElement("button");
      jump.type = "button";
      jump.className = "error-jump";
      jump.dataset.path = error.path;
      jump.title = `定位到 ${error.path}`;
      jump.append(...parts);
      item.append(jump);
    } else {
      item.append(...parts);
    }
    return item;
  });
  els.errors.replaceChildren(...items);
  els.errorList.hidden = items.length === 0;
  if (flowLens) flowLens.errors(errors);
}

/**
 * Click on a located issue: move to the owning scope and select the variable
 * or module it names. An issue inside a subgraph enters that subgraph's scope.
 * While the mutation chain is busy the jump is queued (and the busy hint says
 * so) so a typed field edit is never thrown away by a repaint; a jump that
 * already matches the current selection does not repaint either.
 */
function jumpToError(path) {
  const target = resolveErrorPath(path);
  if (target === null || !state.doc) {
    return false;
  }
  if (documentBusy()) {
    state.pendingJump = target;
    renderBusy();
    els.busy.hidden = false;
    els.busy.textContent = "正在同步修改，稍后再定位…";
    return false;
  }
  return applyErrorJump(target);
}

/** Replay an error jump queued while the mutation chain was busy. */
function flushPendingJump() {
  const target = state.pendingJump;
  if (target === null || documentBusy()) {
    return;
  }
  state.pendingJump = null;
  applyErrorJump(target);
}

/** Move to the scope and selection one resolved error path names. */
function applyErrorJump(target) {
  if (state.releasePending) {
    return false;
  }
  if (!state.doc) {
    return false;
  }
  if (target.kind === "variable") {
    let visible;
    try {
      visible = visibleVariables(state.doc, target.scope);
    } catch {
      return false;
    }
    if (!Object.hasOwn(visible, target.name)) {
      return false;
    }
    if (selectionIs("variable", target.scope, target.name)) {
      if (!state.detailsOpen) {
        setDetailsOpen(true);
      }
      return true;
    }
    if (!samePath(state.path, target.scope)) {
      state.path = [...target.scope];
      state.frame = null;
    }
    setSelection([{ kind: "variable", path: [...target.scope], name: target.name }], "error");
    return true;
  } else {
    let scope;
    try {
      scope = getScope(state.doc, target.scope);
    } catch {
      return false;
    }
    if (!Object.hasOwn(scope.modules, target.name)) {
      return false;
    }
    if (isSubgraph(scope.modules[target.name])) {
      // An issue about a subgraph scope itself: show the scope it describes.
      const path = [...target.scope, target.name];
      if (state.selection.length === 0 && samePath(state.path, path)) {
        return true;
      }
      state.path = path;
      state.frame = null;
      setSelection(emptySelection(), "error");
      return true;
    } else {
      if (selectionIs("module", target.scope, target.name)) {
        if (!state.detailsOpen) {
          setDetailsOpen(true);
        }
        return true;
      }
      if (!samePath(state.path, target.scope)) {
        state.path = [...target.scope];
        state.frame = null;
      }
      setPendingOp(typeof scope.modules[target.name].op === "string" ? scope.modules[target.name].op : "");
      setSelection([{ kind: "module", path: [...target.scope], name: target.name }], "error");
      return true;
    }
  }
}

/** Whether the current selection is exactly this node at this scope. */
function selectionIs(kind, path, name) {
  const item = soleSelection(state.selection, kind);
  return item !== null
    && item.name === name
    && samePath(item.path, path)
    && samePath(state.path, path);
}

// --- saving ---------------------------------------------------------------

/**
 * An accepted PUT changed the in-memory document. The file on disk is now
 * behind it, so the header turns unsaved until #save writes it out.
 */
function markServerChanged() {
  state.serverVersion += 1;
  state.dirty = true;
  state.savedAt = null;
  renderHeader();
}

/**
 * Save the server document to its file.
 *
 * R12 serializes the save against every document mutation: `state.saving` is
 * part of `documentBusy()`, so no new PUT can start while the POST is pending;
 * pending field edits are flushed first; any PUT that was already in flight is
 * awaited through the shared chain; and the save itself is appended to that
 * same chain. The reply is adopted only when no accepted PUT landed while the
 * POST ran (`serverVersion` still matches): a stale reply must never clobber
 * newer local state. On a mismatch the local document is kept and a visible
 * "save again" warning is shown instead.
 *
 * Draft nodes never ride in a PUT (R7), so when any remain the save still runs
 * but the header and error list keep saying that local work is unsaved until
 * wiring promotes the drafts. A repeated save while one is already running is
 * answered with a visible message instead of being silently swallowed.
 */
async function saveModel() {
  if (!state.doc) {
    return;
  }
  if (state.releasePending) {
    renderErrors([issue("", "正在释放子图，请稍候…")]);
    return;
  }
  if (state.portStage) {
    renderErrors([issue("", "端口尚未补齐：请完成当前模块的端口修改，或按 Esc 取消暂存后再保存。")]);
    return;
  }
  // An AI apply is a serialized transaction of its own: never wait for it and
  // silently save its result. Ask the user to save again once it has settled.
  if (state.aiApplying) {
    renderErrors([issue("", "AI 正在应用修改，请稍候再保存")]);
    return;
  }
  if (state.catalogRefreshing === true) {
    renderErrors([issue("", "正在刷新算子与组合模块，请稍候再保存")]);
    return;
  }
  if (state.saving) {
    renderErrors([issue("", "正在保存模型，请稍候…")]);
    return;
  }
  // The nudge has already committed state.positions and its undo entries;
  // converge the painted DOM exactly before capturing/saving the layout.
  finishNudgePreview();
  // Disabling a focused field for the save blurs it; remember it so the caret
  // returns after the busy state ends (Ctrl/Cmd+S must not steal typing focus).
  const focusedField = document.activeElement instanceof HTMLElement
    && (els.fieldList.contains(document.activeElement) || els.inspector.contains(document.activeElement))
    ? document.activeElement
    : null;
  // Saving repaints the shell and can overwrite variable fields from the doc.
  // Snapshot every inspector input (value plus checkbox state) so saving never
  // modifies pending text the user typed, even in sibling fields of the one
  // that held focus.
  const inspectorValues = [...els.inspector.querySelectorAll("input, textarea, select")].map((control) => ({
    control,
    value: control.value,
    checked: control instanceof HTMLInputElement
      && (control.type === "checkbox" || control.type === "radio") ? control.checked : null,
  }));
  const focusedContext = JSON.stringify({
    path: state.path,
    selection: normalizeSelection(state.selection).map((item) => [item.kind, item.name]),
  });
  // Claim the busy state synchronously: every mutation entry point checks
  // documentBusy(), so nothing can start while the save is pending.
  state.saving = true;
  renderBusy();
  let modelSaveWarnings = null;
  try {
    // A typed field edit is local-only until its debounce; flush it first.
    if (state.editBase !== null || state.fieldTimer !== null) {
      const flushed = await flushFieldEdits();
      if (!flushed) {
        // The rejected field edit already rendered its own located error.
        return;
      }
    }
    // Mutations that started before this save may still be settling; the chain
    // runs to completion even when one of them failed.
    await state.putChain;
    if (state.putInFlight > 0) {
      renderErrors([issue("", "正在同步其他修改，请稍后再保存")]);
      return;
    }
    const version = state.serverVersion;
    const saveRun = state.putChain.then(async () => {
      try {
        return await fetchJson("/api/model/save", { method: "POST" });
      } catch (error) {
        return { ok: false, thrown: messageOf(error) };
      }
    });
    state.putChain = saveRun.then(() => undefined, () => undefined);
    const payload = await saveRun;
    if (!payload || payload.ok !== true) {
      const failure = payload && payload.thrown
        ? [issue("", `无法保存模型: ${payload.thrown}`)]
        : payloadErrors(payload, "无法保存模型");
      renderErrors(failure);
      return;
    }
    if (state.serverVersion !== version) {
      // An accepted PUT landed while the POST ran: the reply is stale. Keep
      // the newer local document and ask for a second save.
      renderErrors([issue("", "保存期间又有新的修改，请再次保存")]);
      return;
    }
    // Only now is the reply known to describe the current document.
    adoptShapes(payload);
    state.doc = withDrafts(payload.doc, state.doc);
    state.docVersion += 1;
    // Save normalizes the document server-side; rebase the top undo after-state
    // to this canonical snapshot so validation does not go stale. No step is
    // added and saving never clears the history stack.
    state.history = rebaseTopAfter(state.history, undoSnapshot());
    state.dirty = false;
    state.savedAt = new Date();
    const warnings = [];
    modelSaveWarnings = warnings;
    if (state.drafts.size > 0) {
      const count = state.drafts.size;
      warnings.push(issue("", `${count} 个草稿节点尚未保存：连线提升后才能写入文件`));
    }
    await saveLayoutAfterModelSave(warnings);
    renderErrors(warnings);
    render();
  } finally {
    state.saving = false;
    renderBusy();
    const currentContext = JSON.stringify({
      path: state.path,
      selection: normalizeSelection(state.selection).map((item) => [item.kind, item.name]),
    });
    if (currentContext === focusedContext) {
      for (const entry of inspectorValues) {
        if (!entry.control.isConnected) {
          continue;
        }
        if (entry.checked !== null) {
          entry.control.checked = entry.checked;
        } else {
          entry.control.value = entry.value;
        }
      }
    }
    if (focusedField && focusedField.isConnected && !focusedField.disabled
        && currentContext === focusedContext
        && (document.activeElement === document.body || document.activeElement === null)) {
      focusedField.focus({ preventScroll: true });
    }
  }
  // Explicit clean-success signal for the native reopen guard; Ctrl+S ignores
  // the returned boolean. Early failure `return;` paths resolve to undefined.
  return Array.isArray(modelSaveWarnings) && modelSaveWarnings.length === 0;
}

async function saveLayoutAfterModelSave(warnings) {
  if (!state.doc) {
    return;
  }
  const doc = withoutDrafts(state.doc);
  const store = await loadLayoutStore();
  if (!store) {
    const message = "布局保存模块不可用，布局未保存；请刷新页面后重试";
    state.layoutWarning = message;
    if (Array.isArray(warnings)) {
      warnings.push(issue("", message));
    }
    renderLayoutStatus();
    return;
  }
  let key = null;
  try {
    key = store.layoutKey(doc, state.positions, state.edgeStyles);
  } catch {
    key = null;
  }
  if (!layoutServerSupported) {
    const changed = key !== null && key !== state.layoutSavedKey;
    if (changed) {
      const message = "当前服务不支持布局保存，请重启服务以使用布局保存";
      state.layoutWarning = message;
      if (Array.isArray(warnings)) {
        warnings.push(issue("", message));
      }
    } else {
      state.layoutWarning = "";
    }
    renderLayoutStatus();
    return;
  }
  let warning = "";
  try {
    const result = await store.saveLayout(doc, state.positions, state.edgeStyles);
    warning = result && typeof result.warning === "string" ? result.warning : "";
  } catch (error) {
    warning = "无法保存布局: " + messageOf(error);
  }
  if (warning) {
    state.layoutWarning = warning;
    if (Array.isArray(warnings)) {
      warnings.push(issue("", warning));
    }
  } else {
    state.layoutWarning = "";
    try {
      state.layoutSavedKey = store.layoutKey(doc, state.positions, state.edgeStyles);
    } catch {
      if (key !== null) {
        state.layoutSavedKey = key;
      }
    }
  }
  renderLayoutStatus();
}

function renderLayoutStatus() {
  const el = els.layoutStatus;
  if (!el) {
    return;
  }
  const warning = typeof state.layoutWarning === "string" ? state.layoutWarning : "";
  let dirty = false;
  if (!warning && state.doc && layoutStoreApi && state.layoutSavedKey
      && typeof layoutStoreApi.layoutKey === "function") {
    const layoutGesture = state.wireDrag || state.pointerDrag || state.panDrag
      || state.marqueeDrag || state.paletteDrag;
    if (!layoutGesture) {
      try {
        const key = layoutStoreApi.layoutKey(
          withoutDrafts(state.doc), state.positions, state.edgeStyles,
        );
        dirty = key !== state.layoutSavedKey;
      } catch {
        dirty = false;
      }
    }
  }
  if (warning) {
    el.hidden = false;
    el.dataset.state = "warning";
    el.textContent = "布局警告";
    el.title = warning;
  } else if (dirty) {
    el.hidden = false;
    el.dataset.state = "unsaved";
    el.textContent = "布局未保存";
    el.title = "布局已改变，保存模型时会一并保存布局";
  } else {
    el.hidden = true;
    el.dataset.state = "";
    el.textContent = "";
    el.title = "";
  }
}

/**
 * Toggle the document's own `solve` switch: the checkbox edits the document,
 * never UI-private state (spec: 顶部一个解方程开关). The local document changes
 * first, the whole document is PUT without drafts, and a rejected reply
 * restores the snapshot and repaints the checkbox from the restored document.
 * R9's busy state blocks the toggle while another mutation is in flight.
 */
async function toggleSolve() {
  if (!state.doc || documentBusy()) {
    renderSolveToggle();
    return;
  }
  // A locked bound-instance view only offers version actions; solve is a scope edit.
  if (editBlocked()) {
    renderSolveToggle();
    return;
  }
  const undoBefore = undoSnapshot();
  const undoEpoch = state.history.epoch;
  const undoPath = [...state.path];
  const enabled = els.solveToggle.checked;
  const previous = snapshotLocal();
  const draft = cloneDoc(state.doc);
  if (enabled) {
    draft.solve = true;
  } else {
    delete draft.solve;
  }
  state.doc = draft;
  state.docVersion += 1;
  const solveVersion = state.docVersion;
  renderErrors([]);
  render();
  try {
    const payload = await putModel(() => withoutDrafts(state.doc), "solve");
    if (!accepted(payload)) {
      failSolveToggle(previous, solveVersion, payloadErrors(payload, "无法切换 solve"));
      return;
    }
    adoptShapes(payload);
    if (state.docVersion === solveVersion) {
      state.doc = withDrafts(payload.doc, state.doc);
      state.docVersion += 1;
    }
    renderErrors([]);
    render();
    recordUndo("切换解方程", undoBefore, undoPath, undoEpoch);
  } catch (error) {
    failSolveToggle(previous, solveVersion, [
      issue("", `无法切换 solve: ${messageOf(error)}`),
    ]);
  }
}

/**
 * Undo an optimistic solve toggle only while no newer edit landed; the
 * repaint reads the checkbox back from whichever document won.
 */
function failSolveToggle(previous, solveVersion, errors) {
  renderErrors(errors);
  if (state.docVersion === solveVersion) {
    state.doc = restoreLocal(previous, state.doc);
    state.docVersion += 1;
  }
  render();
}

// --- rendering ------------------------------------------------------------

/** Repaint the whole shell from the current document and scope path. */
function render() {
  pruneExpandedSubgraphs();
  renderBreadcrumb();
  renderInspector();
  redrawGraph();
  renderArrangeButton();
  renderBusy();
  renderLayoutStatus();
  renderZoomControls();
  renderVersionPanel();
  renderPortSummary();
  renderPortStageHint();
  renderOuterVariableSelect();
}

/**
 * Repaint only the graph; field edits and PUT replies use this on success.
 *
 * Selection is not geometry: when the layout, labels and shapes are unchanged
 * (the common click-between-items case) only the selected classes are flipped,
 * so routing a large graph is never repeated for a mere selection.
 */
function redrawGraph() {
  // A repaint owns the truth from the committed state.positions: restore the
  // preview's attributes and cancel its frame/quiet timer before rebuilding so
  // a stale preview can never write over the new DOM.
  cancelNudgePreview();
  if (pruneExpandedSubgraphs()) {
    renderSubgraphActions();
  }
  reconcileSelection();
  const base = state.doc
    ? layoutScope(state.doc, state.path, currentScopeShapes(), boundaryHints(state.bindings, state.path))
    : null;
  const positioned = base ? applyPositions(base, state.positions, state.path) : null;
  // Expanded cards change the drawn boxes only for this repaint. The preview
  // layout (including local avoidance) is never written back to positions,
  // drag start data, undo or the saved layout.
  const layout = positioned ? previewLayout(positioned, previewOptions()) : null;
  lastScopeLayout = layout ? { path: [...state.path], layout } : null;
  const signature = currentGraphSignature(layout);
  if (signature !== graphCache.signature) {
    drawGraph(layout);
    graphCache.signature = signature;
  } else {
    applyGraphSelection();
  }
  // Overlay layers read the freshly drawn SVG: both the cached selection-only
  // path and a full redraw must refresh them, without calling render() again.
  if (flowLens) flowLens.render();
  if (graphNav) graphNav.render();
  if (canvasMenu) canvasMenu.render();
}

/**
 * Everything a repaint depends on apart from selection: layout, displayed
 * shapes, pinned flags and the ordered port tables. Port order and duplicate
 * bindings matter because each declared entry draws its own port circle and
 * decides where a wire lands.
 */
function currentGraphSignature(layout) {
  if (!layout) {
    return "none";
  }
  const visible = state.doc ? visibleVariables(state.doc, state.path) : {};
  const shapes = {};
  const pinned = [];
  for (const variable of layout.variables) {
    shapes[variable.name] = displayedShape(variable, visible[variable.name]);
    if (isPinned(visible[variable.name])) {
      pinned.push(variable.name);
    }
  }
  let nodes = {};
  try {
    nodes = state.doc ? getScope(state.doc, state.path).modules : {};
  } catch {
    nodes = {};
  }
  let portState = "";
  try {
    portState = state.doc
      ? collectPortIssues(state.doc, (op) => catalogEntry(op))
        .map((item) => item.key + ":" + item.plan.issues.length).join(",")
      : "";
  } catch {
    portState = "";
  }
  return graphSignature({
    path: state.path,
    layout,
    shapes,
    pinned,
    ports: orderedPorts(layout, nodes),
  }) + "|" + markerSignature() + "|ports:" + portState;
}

/** Move the selected outline to the current selection without redrawing. */
function applyGraphSelection() {
  for (const group of svg.querySelectorAll(".node, .variable")) {
    group.classList.toggle("selected", isSelected(group.dataset.kind, group.dataset.name));
  }
  orderGraphLayers();
}

/** The drawn group for one current-scope item, or null. */
function findGraphGroup(item) {
  if (!item || typeof item !== "object") {
    return null;
  }
  return [...svg.querySelectorAll(".node, .variable")].find((group) => (
    group.dataset.kind === item.kind && group.dataset.name === item.name
  )) || null;
}

/** Remember items as raised: later selections pick from the top, then persist. */
function rememberFront(items) {
  const picked = normalizeSelection(items);
  if (picked.length === 0) {
    return;
  }
  const keys = picked.map((item) => selectionKey(item));
  const rest = state.front.filter((key) => !keys.includes(key));
  state.front = [...rest, ...keys];
}

/**
 * Paint order for overlapping marks without rebuilding any group: the base
 * nodes-first-then-variables order stays, then remembered placed/moved items
 * are raised, then the current selection sits on top (selection order).
 */
function orderGraphLayers() {
  const layers = [...svg.children].filter((element) => (
    element.classList.contains("node") || element.classList.contains("variable")
  ));
  if (layers.length === 0) {
    return;
  }
  const byKey = new Map();
  for (const group of layers) {
    byKey.set(selectionKey({
      kind: group.dataset.kind,
      path: state.path,
      name: group.dataset.name,
    }), group);
  }
  const raised = [];
  const seen = new Set();
  const push = (group) => {
    if (group && !seen.has(group)) {
      seen.add(group);
      raised.push(group);
    }
  };
  for (const key of state.front) {
    push(byKey.get(key));
  }
  for (const item of state.selection) {
    push(byKey.get(selectionKey(item)));
  }
  for (const group of raised) {
    svg.append(group);
  }
}

/**
 * Whether the shell holds work the saved file does not: an accepted PUT since
 * the last save, a local-only draft node (R6/R7), a typed field edit that has
 * not reached the server yet, or a PUT still in flight (R9).
 */
function isDirty() {
  return state.dirty
    || state.drafts.size > 0
    || state.portStage !== null
    || state.editBase !== null
    || state.putInFlight > 0
    || state.varSaving
    || state.metaSaving;
}

function formatSavedAt(date) {
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

/** Paint the unsaved/saved marker and enable #save from the current state. */
function renderHeader() {
  els.save.disabled = !state.doc || state.saving || state.aiApplying || state.catalogRefreshing === true;
  if (els.refreshCatalog) {
    els.refreshCatalog.disabled = !state.doc || state.catalogRefreshing === true;
  }
  if (state.saving) {
    els.dirty.hidden = false;
    els.dirty.dataset.state = "saving";
    els.dirty.textContent = "正在保存…";
    els.dirty.title = "正在写入模型文件";
    return;
  }
  if (isDirty()) {
    const drafts = state.drafts.size;
    const waitingPorts = Boolean(state.portStage);
    els.dirty.hidden = false;
    els.dirty.dataset.state = "unsaved";
    els.dirty.textContent = waitingPorts
      ? "未保存 · 端口待补齐"
      : drafts > 0 ? `未保存 · ${drafts} 个草稿` : "未保存";
    els.dirty.title = waitingPorts
      ? "端口暂存仅在本地，补齐或取消前不会写入模型文件"
      : drafts > 0
        ? "草稿节点只存在于本地，连线提升后才能写入文件"
        : "有修改尚未写入模型文件";
    return;
  }
  if (state.savedAt !== null) {
    els.dirty.hidden = false;
    els.dirty.dataset.state = "saved";
    els.dirty.textContent = `Saved at ${formatSavedAt(state.savedAt)}`;
    els.dirty.title = "模型已写入文件";
    return;
  }
  els.dirty.hidden = true;
  els.dirty.dataset.state = "";
  els.dirty.textContent = "";
  els.dirty.title = "";
}

/** Whether a document mutation is pending or in flight (R9). */
function documentBusy() {
  return state.putInFlight > 0
    || state.aiApplying
    || state.catalogRefreshing === true
    || state.fieldTimer !== null
    || state.editBase !== null
    || state.varSaving
    || state.metaSaving
    || state.saving
    || state.portStage !== null;
}

/**
 * The binding whose locked instance scope contains the current drilled-in
 * view. At the root or inside an ordinary (unbound) subgraph this is null.
 */
function isLockedView() {
  return enclosingBinding(state.bindings, state.path);
}

/**
 * Edits are blocked while a mutation is busy OR the current view is inside a
 * locked bound instance. Version-panel actions (copy/detach/upgrade) and save
 * deliberately use documentBusy() only, so a locked view still offers them.
 */
function editBlocked() {
  return documentBusy() || Boolean(isLockedView());
}

/**
 * Version markers that affect the canvas badge, upgrade hint and port labels
 * but not the derived layout geometry. Appended to the graph cache signature so
 * binding/portOrder/lock changes always repaint even when boxes are unchanged.
 */
function markerSignature() {
  const lock = isLockedView();
  const parts = ["lock:" + (lock ? lock.instanceId : "0")];
  for (const binding of state.bindings || []) {
    if (!binding || !samePath(binding.path || [], state.path)) {
      continue;
    }
    let status = "bound";
    try {
      status = resolveBinding(binding, libraryModules()).status;
    } catch {
      status = "bound";
    }
    const order = Array.isArray(binding.portOrder)
      ? binding.portOrder.map((p) => p.portId + ":" + (p.name || "")).join(",")
      : "";
    parts.push([
      binding.instanceId, binding.version, binding.definitionDigest, status, order,
    ].join("|"));
  }
  return parts.join(";");
}

function busyMessage() {
  if (state.catalogRefreshing === true) {
    return "正在刷新算子与组合模块…";
  }
  if (state.aiRestoring) {
    return "AI 正在恢复插入历史…";
  }
  if (state.aiApplying) {
    return "AI 正在应用修改…";
  }
  if (state.saving) {
    return "正在保存模型…";
  }
  if (state.metaSaving) {
    return "正在保存属性描述与参数…";
  }
  if (state.varSaving) {
    return "正在应用变量…";
  }
  if (state.putKind === "port-stage") {
    return "正在提交端口修改…";
  }
  if (state.portStage) {
    return "端口待补齐：请完成端口修改，或按 Esc 取消暂存";
  }
  if (state.putKind === "wire") {
    return "正在连线…";
  }
  if (state.putKind === "delete") {
    return "正在删除节点…";
  }
  if (state.putKind === "subgraph") {
    return "正在新建子图…";
  }
  if (state.putKind === "group") {
    return "正在由选区建子图…";
  }
  if (state.putKind === "port") {
    return "正在移除端口…";
  }
  if (state.putKind === "solve") {
    return "正在切换 solve…";
  }
  if (state.putKind === "publish") {
    return "正在发布组合模块…";
  }
  if (state.putKind === "insert") {
    return "正在插入组合模块…";
  }
  if (state.putKind === "release") {
    return "正在释放子图…";
  }
  if (state.putKind === "field" || state.editBase !== null) {
    return "正在保存模块参数…";
  }
  return "正在同步修改…";
}

/**
 * Paint the busy hint and disable every control that would start a second
 * document mutation while one is pending (R9). Same-path field edits stay
 * enabled: the field retry/revert state machine owns that path.
 */
function renderBusy() {
  const busy = documentBusy();
  // While an AI apply owns the mutation chain, the metadata editor is the one
  // text surface not disabled by the field/name controls: make it inert so a
  // keystroke cannot create local text that the adoption repaint would wipe.
  if (els.metaEditorSlot) {
    els.metaEditorSlot.inert = state.aiApplying === true || state.catalogRefreshing === true;
  }
  // A refresh clears the embedded instance editor when it succeeds; freeze its
  // clean inputs now so text typed in flight cannot be wiped by that adoption.
  if (els.embeddedPanel) {
    els.embeddedPanel.inert = state.catalogRefreshing === true;
  }
  // The shared #busy slot also shows the last refresh feedback once idle; a
  // non-refresh busy state takes precedence and clears that stale notice.
  if (busy && state.catalogRefreshing !== true) {
    state.refreshNotice = "";
    state.refreshNoticeKind = "";
  }
  const notice = typeof state.refreshNotice === "string" ? state.refreshNotice : "";
  els.busy.hidden = !busy && notice === "";
  if (busy) {
    els.busy.textContent = busyMessage();
    els.busy.dataset.state = "";
    els.busy.title = "";
    els.busy.style.color = "";
  } else if (notice !== "") {
    els.busy.textContent = notice.length > 28 ? notice.slice(0, 27) + "…" : notice;
    els.busy.title = notice;
    els.busy.dataset.state = typeof state.refreshNoticeKind === "string" ? state.refreshNoticeKind : "";
    els.busy.style.color = state.refreshNoticeKind === "error" ? "var(--danger)" : "";
  } else {
    els.busy.textContent = "";
    els.busy.dataset.state = "";
    els.busy.title = "";
    els.busy.style.color = "";
  }
  // A busy chain cannot honour a jump yet; the pointer says "wait" instead of
  // pretending the error entry is inert.
  els.errorList.dataset.busy = busy ? "true" : "false";
  const selected = selectedModule();
  const target = state.fieldTarget;
  const sameTarget = Boolean(
    target && selected
    && samePath(target.path, state.path) && target.name === selected.name,
  );
  const blockFields = state.saving
    || state.varSaving
    || state.aiApplying === true
    || state.catalogRefreshing === true
    || (state.putKind !== null && state.putKind !== "field")
    || (state.editBase !== null && !sameTarget)
    || Boolean(isLockedView());
  for (const input of els.fieldList.querySelectorAll("[data-field]")) {
    input.disabled = blockFields;
    input.title = blockFields
      ? (isLockedView() ? "锁定视图只读，不能修改模块参数" : "正在保存或同步修改，稍后再编辑")
      : "";
  }
  renderModuleControls();
  renderVariableControls();
  renderHeader();
  renderUndo();
  renderSolveToggle();
  renderArrangeButton();
  renderSubgraphActions();
  if (!busy && state.pendingJump !== null) {
    // No jump from inside a paint: let this render finish, then replay it.
    window.setTimeout(flushPendingJump, 0);
  }
  renderPalette();
  renderZoomControls();
  renderPortStageHint();
  if (canvasMenu) canvasMenu.render();
}

/** Bind #solve-toggle to the document's own `solve` switch, never to UI state. */
function renderSolveToggle() {
  const hasDoc = Boolean(state.doc);
  els.solveToggle.checked = hasDoc && state.doc.solve === true;
  els.solveToggle.disabled = !hasDoc || editBlocked();
  els.solveToggle.title = !hasDoc
    ? "模型尚未加载"
    : isLockedView()
      ? "锁定视图只读，不能切换 solve"
      : editBlocked()
        ? busyMessage()
        : "打开后，声明与推导的差交给 z3 当方程解";
}

function renderVariableControls() {
  const selected = selectedVariable();
  const editable = selected !== null && isLocalVariable(selected.name);
  const busy = editBlocked();
  const blockedReason = !state.doc
    ? "模型尚未加载"
    : isLockedView()
      ? "锁定视图只读，不能修改变量"
      : busy
        ? busyMessage()
        : "";
  els.varApply.disabled = state.varSaving || busy || !editable;
  els.addVar.disabled = !state.doc || busy;
  els.newVarName.disabled = !state.doc || busy;
  els.varDtype.disabled = !editable || busy;
  els.varShape.disabled = !editable || busy;
  els.varRename.disabled = !editable || busy;
  els.varNewName.disabled = !editable || busy;
  els.varDtype.title = editable ? blockedReason : "这是外层作用域的变量，只能在外层修改";
  els.varShape.title = editable ? blockedReason : "这是外层作用域的变量，只能在外层修改";
  els.varRename.title = blockedReason;
  els.varApply.title = blockedReason;
}

/**
 * Repaint the scope breadcrumb as one button per ancestor. The scope path is
 * UI-only state: the document itself never stores where the user is looking.
 */
function renderBreadcrumb() {
  const parts = ["top", ...state.path];
  const children = [];
  for (const [depth, part] of parts.entries()) {
    if (depth > 0) {
      const separator = document.createElement("span");
      separator.className = "breadcrumb-sep";
      separator.textContent = "\u203a";
      separator.setAttribute("aria-hidden", "true");
      children.push(separator);
    }
    const step = document.createElement("button");
    step.type = "button";
    step.className = "breadcrumb-step";
    step.textContent = part;
    if (depth === parts.length - 1) {
      step.setAttribute("aria-current", "page");
    }
    step.addEventListener("click", () => goToDepth(depth));
    children.push(step);
  }
  els.breadcrumb.replaceChildren(...children);
}

// --- scope navigation -----------------------------------------------------

/** The scope named by the current path, or null when the path is stale. */
function currentScope() {
  if (!state.doc) {
    return null;
  }
  try {
    return getScope(state.doc, state.path);
  } catch {
    return null;
  }
}

/** Whether a visible variable is declared here rather than inherited. */
function isLocalVariable(name) {
  if (!state.doc) {
    return false;
  }
  try {
    return declaresVariable(state.doc, state.path, name);
  } catch {
    return false;
  }
}

/** Enter the subgraph node named by a box in the current scope. */
function enterSubgraph(name) {
  // Scope navigation is locked while a confirmed release is in flight; the
  // accepted reply must still land on the scope that planned it.
  if (state.releasePending) {
    return;
  }
  dismissSubgraphPortHint();
  if (canvasMenu) canvasMenu.close();
  if (graphNav) graphNav.close();
  if (alignment) alignment.clear();
  wireHints.clear();
  const scope = currentScope();
  if (scope === null || !Object.hasOwn(scope.modules, name)) {
    return;
  }
  if (!isSubgraph(scope.modules[name])) {
    return;
  }
  state.path = [...state.path, name];
  state.frame = null;
  state.view = { ...state.view, panX: 0, panY: 0 };
  els.canvas.scrollLeft = 0;
  els.canvas.scrollTop = 0;
  setSelection(emptySelection(), "scope");
}

/** Leave the current scope for its parent; the root scope stays put. */
function exitScope() {
  if (state.releasePending) {
    return;
  }
  dismissSubgraphPortHint();
  if (canvasMenu) canvasMenu.close();
  if (graphNav) graphNav.close();
  if (alignment) alignment.clear();
  wireHints.clear();
  if (state.path.length === 0) {
    return;
  }
  state.path = state.path.slice(0, -1);
  state.frame = null;
  state.view = { ...state.view, panX: 0, panY: 0 };
  els.canvas.scrollLeft = 0;
  els.canvas.scrollTop = 0;
  setSelection(emptySelection(), "scope");
}

/** Jump to a breadcrumb depth (0 is the root scope). */
function goToDepth(depth) {
  if (state.releasePending) {
    return;
  }
  dismissSubgraphPortHint();
  if (canvasMenu) canvasMenu.close();
  if (graphNav) graphNav.close();
  if (alignment) alignment.clear();
  wireHints.clear();
  if (!Number.isInteger(depth) || depth < 0 || depth >= state.path.length) {
    return;
  }
  state.path = state.path.slice(0, depth);
  state.frame = null;
  state.view = { ...state.view, panX: 0, panY: 0 };
  els.canvas.scrollLeft = 0;
  els.canvas.scrollTop = 0;
  setSelection(emptySelection(), "scope");
}

/** Whether a key event started inside a text-entry or form control. */
function isFormControl(target) {
  if (!(target instanceof Element)) {
    return false;
  }
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT"
    || target.isContentEditable;
}

/** Hold Space and left-drag to pan; text controls, buttons and dialogs keep Space. */
function onSpaceKeydown(event) {
  if (event.code !== "Space" || spacePanBlocked(event.target)) {
    return;
  }
  if (state.spaceHeld) {
    return;
  }
  event.preventDefault();
  state.spaceHeld = true;
  els.canvas.classList.add("pan-ready");
}

function spacePanBlocked(target) {
  if (anyDialogOpen()) {
    return true;
  }
  if (isFormControl(target)) {
    return true;
  }
  return target instanceof Element
    && target.closest("button, a, dialog") !== null;
}

function clearSpaceHeld() {
  state.spaceHeld = false;
  els.canvas.classList.remove("pan-ready");
}

function onSpaceKeyup(event) {
  if (event.code !== "Space") {
    return;
  }
  clearSpaceHeld();
}

function onSpaceBlur() {
  clearSpaceHeld();
}

/**
 * Global shortcuts. Native dialogs own their keys; an active pointer drag
 * only listens to Escape (cancel); form controls keep Ctrl/Cmd+C/V to the
 * browser. Non-form Ctrl/Cmd+C/V operate on the in-page clipboard, Ctrl/Cmd+S
 * saves even while typing, Escape first cancels a marquee, then clears the
 * selection when not busy, then leaves the scope; Delete routes a single selection
 * to the legacy delete flows and a multi selection to the atomic batch delete.
 */
function onGlobalKeydown(event) {
  // Mid-gesture text-undo guard: an active drag owns the pointer. Swallow the
  // browser Ctrl/Cmd+Z in a non-editing area so native text undo cannot steal
  // focus back into a field (e.g. the palette search) and strand the gesture;
  // do not run app undo or move focus here. Form controls and IME keep their
  // native text operations, and the Escape cancellation blocks stay untouched.
  const undoChord = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey
    && typeof event.key === "string" && event.key.toLowerCase() === "z";
  const gestureActive = Boolean(
    state.wireDrag || state.pointerDrag || state.panDrag
      || state.marqueeDrag || state.paletteDrag || edgeActive(),
  );
  const gestureRedoChord = (event.ctrlKey || event.metaKey) && !event.altKey
    && typeof event.key === "string"
    && ((event.shiftKey && event.key.toLowerCase() === "z")
      || (!event.shiftKey && event.key.toLowerCase() === "y"));
  if ((undoChord || gestureRedoChord) && gestureActive && !isFormControl(event.target)
      && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    return;
  }
  if (handleRefreshKey(event)) {
    return;
  }
  if (event.defaultPrevented || state.wireDrag) {
    return;
  }
  // The native modals own Escape, Delete and Ctrl+S while one is open.
  if (opDialogOpen() || publishDialogOpen() || insertDialogOpen() || upgradeDialogOpen()
      || operatorDialogOpen() || subgraphCopyDialogOpen() || releaseDialogOpen()) {
    return;
  }
  if (event.key === "Escape" && dismissCanvasOverlays(event)) {
    return;
  }
  // Floating overlays close first; then edge-ui gets next look at Escape/Delete
  // to cancel a handle drag, close its menu, or clear its selection. It guards
  // text fields and IME and returns false with no edge state, so app gestures
  // and shortcuts keep their existing behavior otherwise.
  if (!isFormControl(event.target) && !event.isComposing && event.keyCode !== 229) {
    if (edgeEditor && typeof edgeEditor.keydown === "function" && edgeEditor.keydown(event)) {
      event.preventDefault();
      return;
    }
  }
  if (state.paletteDrag) {
    if (event.key === "Escape") {
      event.preventDefault();
      cancelPaletteDrag();
    }
    return;
  }
  if (state.pointerDrag) {
    if (event.key === "Escape") {
      event.preventDefault();
      cancelPointerDrag();
    }
    return;
  }
  if (state.panDrag) {
    // A middle/Space pan owns the gesture: Esc cancels and restores the start
    // view, and graph shortcuts (save, delete, paste, ...) stay suppressed
    // until the pan ends. It must not fall through to scope exit or selection.
    if (event.key === "Escape") {
      event.preventDefault();
      cancelPanDrag("esc");
    }
    return;
  }
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey
      && event.key.toLowerCase() === "s") {
    event.preventDefault();
    if (!event.repeat) {
      saveModel();
    }
    return;
  }
  const command = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey;
  const keyName = typeof event.key === "string" ? event.key.toLowerCase() : "";
  const redoShiftZ = (event.ctrlKey || event.metaKey) && !event.altKey
    && event.shiftKey && keyName === "z";
  const redoY = command && keyName === "y";
  if (command && (keyName === "c" || keyName === "v")) {
    if (isFormControl(event.target)) {
      return;
    }
    const run = keyName === "c" ? copySelectionKey : pasteClipboardAt;
    if (editBlocked()) {
      if (!event.repeat) {
        run();
      }
      return;
    }
    event.preventDefault();
    if (!event.repeat) {
      run();
    }
    return;
  }
  // Redo: Ctrl/Cmd+Shift+Z or Ctrl/Cmd+Y. Reached only after every modal/
  // gesture early return; form controls keep native text redo, and IME
  // composition, auto-repeat and active canvas gestures never trigger it.
  if (redoShiftZ || redoY) {
    if (isFormControl(event.target)) {
      return;
    }
    if (event.isComposing || event.keyCode === 229 || event.repeat) {
      return;
    }
    if (state.marqueeDrag || state.wireDrag || state.pointerDrag
        || state.panDrag || state.paletteDrag) {
      return;
    }
    event.preventDefault();
    redoHistory();
    return;
  }
  // Undo: Ctrl/Cmd+Z. Reached only after every modal/gesture early return
  // above (dialogs, wire/pointer/pan/palette drag). Inputs, textareas and
  // contentEditable keep native text undo; IME composition, auto-repeat,
  // Shift+Z (redo) and active canvas gestures never trigger graph undo.
  if (command && keyName === "z") {
    if (isFormControl(event.target)) {
      return;
    }
    if (event.isComposing || event.keyCode === 229 || event.repeat) {
      return;
    }
    if (state.marqueeDrag || state.wireDrag || state.pointerDrag
        || state.panDrag || state.paletteDrag) {
      return;
    }
    event.preventDefault();
    undoHistory();
    return;
  }
  if (event.key === "Escape") {
    if (state.releasePending) {
      // Escape must not leave the scope or close the panel while the accepted
      // release reply is still on its way back to this same scope.
      event.preventDefault();
      return;
    }
    if (state.portStage) {
      // Escape first cancels the unfinished local port transition and
      // restores the previous ports, wires and edge styles.
      event.preventDefault();
      cancelPortStage("escape");
      return;
    }
    if (state.marqueeDrag) {
      event.preventDefault();
      cancelMarqueeDrag();
      return;
    }
    if (state.selection.length > 0) {
      // R13: never drop a selection while its field edit is still pending.
      if (documentBusy()) {
        return;
      }
      event.preventDefault();
      setSelection([], "escape");
      return;
    }
    if (state.detailsOpen) {
      // A manually opened overview closes first; the next Esc leaves scope.
      event.preventDefault();
      setDetailsOpen(false);
      return;
    }
    if (state.path.length > 0) {
      event.preventDefault();
      exitScope();
      return;
    }
    return;
  }
  if (event.key !== "Delete" || event.repeat || event.isComposing || event.keyCode === 229
      || isFormControl(event.target)) {
    return;
  }
  event.preventDefault();
  deleteSelected();
}

/**
 * Delete the selected item through the document's own delete rules. Deleting
 * a leaf operator is never blocked by its readers: its output variables stay
 * declared and every connection is kept. A variable that any port still wires
 * surfaces a located error instead of a bad PUT.
 */
function deleteSelected() {
  if (state.wireDrag || state.pointerDrag || state.marqueeDrag
      || state.panDrag || state.paletteDrag) {
    return;
  }
  if (editBlocked()) {
    renderErrors([issue("", isLockedView() ? "锁定视图只读，不能删除" : busyMessage())]);
    return;
  }
  if (state.selection.length > 1) {
    return deleteSelectedBatch();
  }
  if (selectedNode() !== null) {
    deleteSelectedModule();
    return;
  }
  if (selectedVariable() !== null) {
    deleteSelectedVariable();
  }
}

/**
 * Atomic multi-select delete: removeSelection on a private clone with one save and
 * one undo. All-draft selections delete locally; real/mixed selections use a
 * non-optimistic PUT that commits only after acceptance, leaving doc, drafts and
 * selection untouched on failure. Single-select routing stays in deleteSelected.
 */
async function deleteSelectedBatch() {
  if (editBlocked() || !state.doc || state.selection.length === 0) {
    return;
  }
  const scopePath = [...state.path];
  const rawSelection = Array.isArray(state.selection) ? state.selection : [];
  const items = normalizeSelection(rawSelection);
  // No layer/kind subset filter: a malformed or duplicate selection changes length
  // and is rejected, while a valid cross-layer item reaches removeSelection, whose
  // whole-batch precheck refuses the other layer atomically.
  if (items.length < 2 || items.length !== rawSelection.length) {
    return;
  }
  const capturedKeys = new Set(items.map(selectionKey));
  // Flush a pending field edit, then re-validate edit state, scope and the exact
  // selection set; any change aborts the batch instead of deleting a stale set.
  const flushed = await flushFieldEdits();
  if (!flushed || !state.doc || editBlocked()) {
    return;
  }
  const current = normalizeSelection(state.selection);
  const currentKeys = new Set(current.map(selectionKey));
  const sameSelection = current.length === items.length
    && capturedKeys.size === currentKeys.size
    && [...capturedKeys].every((key) => currentKeys.has(key));
  if (!sameSelection || !samePath(state.path, scopePath)) {
    return;
  }
  const moduleItems = items.filter((item) => item.kind !== "variable");
  const variableItems = items.filter((item) => item.kind === "variable");
  const undoBefore = undoSnapshot();
  const undoEpoch = state.history.epoch;
  const undoPath = [...state.path];
  const deleteVersion = state.docVersion;
  let candidate;
  try {
    candidate = cloneDoc(state.doc);
    removeSelection(candidate, state.path, items);
  } catch (error) {
    renderErrors([issue("", messageOf(error))]);
    return;
  }
  // Variables are never local drafts; an all-module draft batch is local-only.
  const allDrafts = variableItems.length === 0
    && moduleItems.length > 0
    && moduleItems.every((item) => isDraft(item.path, item.name));
  state.editBase = null;
  renderErrors([]);
  // Draft subtree and origin-hint cleanup belongs to module/subgraph items only,
  // so deleting a same-named variable never prunes a same-named module drafts or
  // hints; variable positions are kind-scoped by forgetPositionsForDelete.
  const pruneDeletedItemState = () => {
    for (const item of moduleItems) {
      const deletedPath = [...item.path, item.name];
      state.drafts = withoutDraftSubtree(state.drafts, deletedPath);
      pruneOriginHints(state.originHints, deletedPath);
      forgetPositionsForDelete(item.path, item.name, item.kind);
    }
    for (const item of variableItems) {
      forgetPositionsForDelete(item.path, item.name, "variable");
    }
  };
  if (allDrafts) {
    state.doc = candidate;
    pruneDeletedItemState();
    state.edgeStyles = pruneEdgeStyles(state.edgeStyles, state.doc);
    setSelection(emptySelection(), "delete");
    recordUndo("删除选中项", undoBefore, undoPath, undoEpoch);
    return;
  }
  // Non-optimistic save: build the PUT body from the clone and commit local state
  // only after acceptance, so a rejected PUT or thrown error needs no rollback.
  let payload;
  try {
    payload = await putModel(() => withoutDrafts(candidate, state.drafts), "delete");
  } catch (error) {
    renderErrors([issue("", `无法删除选中项: ${messageOf(error)}`)]);
    return;
  }
  if (!accepted(payload)) {
    renderErrors(payloadErrors(payload, "无法删除选中项"));
    return;
  }
  // A newer document or history boundary may have landed during the PUT; never
  // overwrite it. The serialized put chain makes this rare, but guard before adopt.
  if (state.docVersion !== deleteVersion || state.history.epoch !== undoEpoch) {
    return;
  }
  adoptShapes(payload);
  pruneDeletedItemState();
  // Re-merge surviving local drafts, including any added during the wait, from the
  // latest local doc; deleted draft keys were already dropped from state.drafts.
  state.doc = withDrafts(payload.doc, state.doc);
  state.docVersion += 1;
  state.edgeStyles = pruneEdgeStyles(state.edgeStyles, state.doc);
  // The non-optimistic PUT leaves scope navigation open: the current path may
  // now be inside a subgraph this batch deletes (or deeper, via a jump). Return
  // to the scope that planned the delete before repainting there; another still
  // valid scope keeps its path, frame, view and new selection.
  const deletedSubgraphPaths = moduleItems
    .filter((item) => item.kind === "subgraph")
    .map((item) => [...item.path, item.name]);
  const inDeletedScope = deletedSubgraphPaths.some((deletedPath) => (
    state.path.length >= deletedPath.length
    && deletedPath.every((segment, index) => state.path[index] === segment)
  ));
  if (inDeletedScope) {
    state.path = [...scopePath];
    state.frame = null;
    state.view = { ...state.view, panX: 0, panY: 0 };
    els.canvas.scrollLeft = 0;
    els.canvas.scrollTop = 0;
  }
  if (inDeletedScope || samePath(state.path, scopePath)) {
    setSelection(emptySelection(), "delete");
  } else {
    // Still a live scope: adopt the document there without touching the new
    // path, frame, view or selection.
    render();
  }
  recordUndo("删除选中项", undoBefore, undoPath, undoEpoch);
}

// --- selection and inspector ---------------------------------------------

/**
 * Shared internal selection transition: normalize, remember paint order and
 * notify the hook. It deliberately never calls `render()`: `reconcileSelection`
 * runs inside a repaint (the public path there would recurse), and rollback
 * callers restore all other state before their single explicit repaint.
 */
function applySelectionState(items, source) {
  const previous = state.selection;
  const next = normalizeSelection(items);
  state.selection = next;
  rememberFront(next);
  onSelectionChanged(previous, next, source);
  return { previous, next };
}

/** Move focus out of a panel that is about to become hidden. */
function moveFocusOutOfInspector() {
  const active = document.activeElement;
  if (active instanceof Node && els.inspector.contains(active)) {
    els.detailsToggle.focus();
  }
}

/** Keep the toolbar toggle, the aside and its accessible state in step. */
function syncDetailsChrome() {
  const open = state.detailsOpen === true;
  els.inspector.hidden = !open;
  els.inspector.setAttribute("aria-hidden", open ? "false" : "true");
  els.detailsToggle.setAttribute("aria-controls", "inspector");
  els.detailsToggle.setAttribute("aria-expanded", open ? "true" : "false");
  els.detailsToggle.title = open ? "收起详情面板" : "打开详情面板";
  els.shell.classList.toggle("palette-open", state.paletteOpen);
}

/**
 * Scroll just enough to keep the current selection inside the visible canvas
 * after the details panel opens. Never centers on a switch and never runs
 * while a drag owns the pointer, so marks that were on screen do not jump.
 */
function revealSelectionIfClipped() {
  if (!state.doc || state.selection.length === 0) {
    return false;
  }
  if (state.pointerDrag || state.marqueeDrag || state.paletteDrag || state.wireDrag) {
    return false;
  }
  const canvasBox = els.canvas.getBoundingClientRect();
  if (!(canvasBox.width > 0) || !(canvasBox.height > 0)) {
    return false;
  }
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const item of state.selection) {
    const group = [...svg.querySelectorAll(".node, .variable")].find((element) => (
      element.dataset.kind === item.kind && element.dataset.name === item.name
    ));
    if (!group) {
      continue;
    }
    const box = group.getBoundingClientRect();
    if (box.width === 0 && box.height === 0) {
      continue;
    }
    left = Math.min(left, box.left);
    top = Math.min(top, box.top);
    right = Math.max(right, box.right);
    bottom = Math.max(bottom, box.bottom);
  }
  if (!Number.isFinite(left) || !Number.isFinite(top)) {
    return false;
  }
  const margin = 12;
  const visibleWidth = canvasBox.width - margin * 2;
  const visibleHeight = canvasBox.height - margin * 2;
  let dx = 0;
  let dy = 0;
  if (right - left <= visibleWidth) {
    if (right > canvasBox.right - margin) {
      dx = right - (canvasBox.right - margin);
    } else if (left < canvasBox.left + margin) {
      dx = -(canvasBox.left + margin - left);
    }
  }
  if (bottom - top <= visibleHeight) {
    if (bottom > canvasBox.bottom - margin) {
      dy = bottom - (canvasBox.bottom - margin);
    } else if (top < canvasBox.top + margin) {
      dy = -(canvasBox.top + margin - top);
    }
  }
  if (dx === 0 && dy === 0) {
    return false;
  }
  els.canvas.scrollLeft += dx;
  els.canvas.scrollTop += dy;
  return true;
}

/**
 * Open or close the details panel without changing the selection or calling
 * the full shell repaint. Closing moves focus back to the toolbar toggle when
 * it was inside the panel; opening never steals focus or recenters the canvas.
 */
function setDetailsOpen(open) {
  const next = open === true;
  const hadFocus = document.activeElement instanceof Node
    && els.inspector.contains(document.activeElement);
  state.detailsOpen = next;
  els.inspector.hidden = !next;
  els.inspector.setAttribute("aria-hidden", next ? "false" : "true");
  els.detailsToggle.setAttribute("aria-expanded", next ? "true" : "false");
  els.detailsToggle.setAttribute("aria-controls", "inspector");
  els.detailsToggle.title = next ? "收起详情面板" : "打开详情面板";
  renderInspector();
  renderOuterVariableSelect();
  if (next) {
    revealSelectionIfClipped();
  } else if (hadFocus) {
    els.detailsToggle.focus();
  }
}

/** Toolbar and panel-header toggle; never changes which items are selected. */
function toggleDetails() {
  setDetailsOpen(!state.detailsOpen);
}

/** The single user-facing selection write path: transition, then repaint. */
function setSelection(items, source = "click") {
  const { next } = applySelectionState(items, source);
  // A normal node/variable selection, marquee or blank click dismisses a selected
  // edge. edge-ui own clearItems bypasses setSelection (it calls applySelectionState
  // directly with source "edge-items"), so this never recurses into clearItems and
  // never clears the edge just clicked.
  if (source !== "edge-items" && edgeEditor && typeof edgeEditor.clear === "function") {
    edgeEditor.clear();
  }
  render();
  revealSelectionIfClipped();
  return next;
}

/**
 * Selection change hook. Any non-empty selection opens the details panel and
 * an empty selection closes it; explicit open/close never travels through
 * here. A single module picked by a marquee opens the grouping disclosure so
 * the old "marquee one module, name and group it" path stays one step shorter.
 */
function onSelectionChanged(previous, next, source) {
  void previous;
  const wasOpen = state.detailsOpen;
  state.detailsOpen = detailsOpenForSelection(next);
  if (source === "drag" && !wasOpen) {
    // A drag preview selecting its unselected node must not take over a
    // closed details panel; pointerup opens it for the selected item.
    state.detailsOpen = false;
  }
  if (next.length === 0 && source === "scope" && isLockedView()) {
    // Entering (or navigating inside) a bound read-only scope opens the version
    // protection context; blank click, Escape or the close button may hide it.
    state.detailsOpen = true;
  }
  state.fieldRenderKey = null;
  state.groupDetailsOpen = next.length > 1
    || (source === "marquee" && next.length === 1 && next[0] && next[0].kind === "module");
  if (state.groupDetailsOpen && next.some((item) => item.kind === "module")
      && els.subgraphName.value.trim() === "") {
    // Multi-select grouping can start immediately with the next automatic name;
    // single-module grouping stays explicit (the user names it, e.g. ScaleBlock).
    els.subgraphName.value = nextSubgraphName();
  }
  els.varNewName.value = "";
  if (wasOpen && !state.detailsOpen) {
    moveFocusOutOfInspector();
  }
}

/** Drop selection items that no longer exist in the current scope or kind. */
function reconcileSelection() {
  if (!state.doc) {
    if (state.selection.length > 0) {
      applySelectionState([], "reconcile");
    }
    return;
  }
  const pruned = pruneSelection(state.selection, state.doc, state.path, state.drafts);
  if (pruned.length !== state.selection.length) {
    applySelectionState(pruned, "reconcile");
  }
}

function selectVariable(name, event) {
  if (state.releasePending) {
    return;
  }
  if (!state.doc) {
    return;
  }
  if (!Object.hasOwn(visibleVariables(state.doc, state.path), name)) {
    return;
  }
  const item = { kind: "variable", path: [...state.path], name };
  const next = event && (event.ctrlKey || event.metaKey)
    ? toggleSelection(state.selection, item)
    : singleSelection(item);
  setSelection(next, "click");
}

/** Click a module box: select it and show its catalog fields. */
function selectModule(name, event) {
  if (state.releasePending) {
    return;
  }
  if (!state.doc) {
    return;
  }
  let scope;
  try {
    scope = getScope(state.doc, state.path);
  } catch {
    return;
  }
  const node = scope.modules[name];
  if (!node || isSubgraph(node)) {
    return;
  }
  const item = { kind: "module", path: [...state.path], name };
  const next = event && (event.ctrlKey || event.metaKey)
    ? toggleSelection(state.selection, item)
    : singleSelection(item);
  if (itemInSelection(next, item)) {
    setPendingOp(typeof node.op === "string" ? node.op : "");
  }
  setSelection(next, "click");
}

/** Click a subgraph box: select it so Delete / #remove-node can remove it. */
function selectSubgraph(name, event) {
  if (state.releasePending) {
    return;
  }
  if (!state.doc) {
    return;
  }
  let scope;
  try {
    scope = getScope(state.doc, state.path);
  } catch {
    return;
  }
  const node = scope.modules[name];
  if (!node || !isSubgraph(node)) {
    return;
  }
  const item = { kind: "subgraph", path: [...state.path], name };
  const next = event && (event.ctrlKey || event.metaKey)
    ? toggleSelection(state.selection, item)
    : singleSelection(item);
  setSelection(next, "click");
}

function selectedVariable() {
  const item = soleSelection(state.selection, "variable");
  if (!item || !state.doc) {
    return null;
  }
  if (!samePath(item.path, state.path)) {
    return null;
  }
  const body = visibleVariables(state.doc, state.path)[item.name];
  return body === undefined ? null : { name: item.name, body };
}

/** The selected leaf module in the current scope, or null. */
function selectedModule() {
  const item = soleSelection(state.selection, "module");
  if (!item || !state.doc) {
    return null;
  }
  if (!samePath(item.path, state.path)) {
    return null;
  }
  let scope;
  try {
    scope = getScope(state.doc, state.path);
  } catch {
    return null;
  }
  if (!Object.hasOwn(scope.modules, item.name)) {
    return null;
  }
  const node = scope.modules[item.name];
  if (!node || isSubgraph(node)) {
    return null;
  }
  return { name: item.name, node };
}

/** The selected subgraph box in the current scope, or null. */
function selectedSubgraph() {
  const item = soleSelection(state.selection, "subgraph");
  if (!item || !state.doc) {
    return null;
  }
  if (!samePath(item.path, state.path)) {
    return null;
  }
  let scope;
  try {
    scope = getScope(state.doc, state.path);
  } catch {
    return null;
  }
  if (!Object.hasOwn(scope.modules, item.name)) {
    return null;
  }
  const node = scope.modules[item.name];
  if (!node || !isSubgraph(node)) {
    return null;
  }
  return { name: item.name, node, path: [...state.path] };
}

/** The selected node, leaf module or subgraph box, as one delete target. */
function selectedNode() {
  const module = selectedModule();
  if (module !== null) {
    return { kind: "module", ...module };
  }
  const subgraph = selectedSubgraph();
  if (subgraph !== null) {
    return { kind: "subgraph", ...subgraph };
  }
  return null;
}

function samePath(left, right) {
  return Array.isArray(left) && Array.isArray(right)
    && left.length === right.length
    && left.every((segment, index) => segment === right[index]);
}

/** Per-scope shape tables for nested preview scopes, with the legacy root fallback. */
function previewScopeTables() {
  const tables = state.scopeShapes && typeof state.scopeShapes === "object"
    ? { ...state.scopeShapes }
    : {};
  if (state.path.length === 0 && !Object.hasOwn(tables, "")) {
    tables[""] = state.shapes || {};
  }
  return tables;
}

/** Read-only options for the pure preview layout. */
function previewOptions() {
  return {
    doc: state.doc,
    path: state.path,
    positions: state.positions,
    bindings: state.bindings,
    scopeShapes: previewScopeTables(),
    expanded: state.expandedSubgraphs instanceof Set ? state.expandedSubgraphs : new Set(),
  };
}

/** Manual layout before ephemeral previews: what drag, align and save persist. */
function positionedLayout() {
  if (!state.doc) {
    return null;
  }
  const base = layoutScope(
    state.doc,
    state.path,
    currentScopeShapes(),
    boundaryHints(state.bindings, state.path),
  );
  return applyPositions(base, state.positions, state.path);
}

/** The automatic layout with this page's manual positions and previews applied. */
function effectiveLayout(doc = state.doc) {
  if (!doc) {
    return null;
  }
  const base = layoutScope(
    doc,
    state.path,
    currentScopeShapes(),
    boundaryHints(state.bindings, state.path),
  );
  const positioned = applyPositions(base, state.positions, state.path);
  return previewLayout(positioned, { ...previewOptions(), doc });
}

/**
 * Scroll just enough to bring one subgraph group into view after an expansion
 * or collapse. The existing world-to-screen position and pan/zoom are kept:
 * only the canvas scroll changes, and an oversized card shows its top.
 */
function revealGraphGroupIfClipped(group) {
  if (!group || typeof group.getBoundingClientRect !== "function") {
    return false;
  }
  if (state.pointerDrag || state.marqueeDrag || state.paletteDrag || state.wireDrag) {
    return false;
  }
  const canvasBox = els.canvas.getBoundingClientRect();
  if (!(canvasBox.width > 0) || !(canvasBox.height > 0)) {
    return false;
  }
  const box = group.getBoundingClientRect();
  if (box.width === 0 && box.height === 0) {
    return false;
  }
  const margin = 12;
  const visibleWidth = canvasBox.width - margin * 2;
  const visibleHeight = canvasBox.height - margin * 2;
  let dx = 0;
  let dy = 0;
  if (box.width <= visibleWidth) {
    if (box.right > canvasBox.right - margin) {
      dx = box.right - (canvasBox.right - margin);
    } else if (box.left < canvasBox.left + margin) {
      dx = -(canvasBox.left + margin - box.left);
    }
  } else if (box.left < canvasBox.left + margin || box.left > canvasBox.right - margin) {
    dx = box.left - (canvasBox.left + margin);
  }
  if (box.height <= visibleHeight) {
    if (box.bottom > canvasBox.bottom - margin) {
      dy = box.bottom - (canvasBox.bottom - margin);
    } else if (box.top < canvasBox.top + margin) {
      dy = -(canvasBox.top + margin - box.top);
    }
  } else if (box.top < canvasBox.top + margin || box.top > canvasBox.bottom - margin) {
    dy = box.top - (canvasBox.top + margin);
  }
  if (dx === 0 && dy === 0) {
    return false;
  }
  els.canvas.scrollLeft += dx;
  els.canvas.scrollTop += dy;
  return true;
}

/**
 * Refocus the freshly drawn toggle of the same subgraph after a keyboard
 * preview toggle. The whole SVG is rebuilt, so the activated toggle is gone;
 * the replacement is found by name inside the unchanged scope. preventScroll
 * keeps the canvas scroll position from jumping.
 */
function restoreSubgraphToggleFocus(scopePath, name) {
  if (!samePath(scopePath, state.path) || typeof name !== "string" || !name) {
    return false;
  }
  const group = [...svg.querySelectorAll(".node.subgraph")]
    .find((element) => element.dataset.name === name);
  const toggle = group ? group.querySelector(".sg-toggle") : null;
  if (!toggle || typeof toggle.focus !== "function") {
    return false;
  }
  toggle.focus({ preventScroll: true });
  return document.activeElement === toggle;
}

/**
 * Keep only expanded keys that still name a live subgraph scope in `doc`; a
 * full path whose ancestor disappeared is stale too. Valid expansions and the
 * input Set are preserved by identity, so a repaint without document changes
 * neither allocates nor walks the graph: only the expanded keys' ancestor
 * segments are checked.
 */
function liveExpandedSubgraphs(doc, expanded) {
  if (!(expanded instanceof Set) || expanded.size === 0 || !doc) {
    return expanded;
  }
  const live = new Set();
  let changed = false;
  for (const key of expanded) {
    let fullPath;
    try {
      fullPath = JSON.parse(key);
    } catch {
      fullPath = null;
    }
    let scope = doc;
    let valid = Array.isArray(fullPath) && fullPath.length > 0;
    if (valid) {
      for (const segment of fullPath) {
        if (typeof segment !== "string" || !scope || typeof scope !== "object"
            || !scope.modules || !Object.hasOwn(scope.modules, segment)) {
          valid = false;
          break;
        }
        const node = scope.modules[segment];
        if (!isSubgraph(node)) {
          valid = false;
          break;
        }
        scope = node;
      }
    }
    if (valid) {
      live.add(key);
    } else {
      changed = true;
    }
  }
  return changed ? live : expanded;
}

/** Drop stale expanded paths from page-only state; true when it changed. */
function pruneExpandedSubgraphs() {
  const live = liveExpandedSubgraphs(state.doc, state.expandedSubgraphs);
  if (live === state.expandedSubgraphs) {
    return false;
  }
  state.expandedSubgraphs = live;
  return true;
}

/**
 * Toggle one preview path in page-only state. This is a view action: it only
 * repaints the graph, refreshes the details action label and reveals the card;
 * it never renders the whole shell, asks the server, touches positions or
 * records history. `mode` is "toggle", "all" (recursive) or "close".
 */
function setPreviewExpanded(fullPath, mode, restoreFocus = false) {
  if (!state.doc) {
    return false;
  }
  const current = state.expandedSubgraphs instanceof Set ? state.expandedSubgraphs : new Set();
  const next = computePreviewExpanded(current, state.doc, fullPath, mode);
  if (next.size === current.size && [...next].every((key) => current.has(key))) {
    return false;
  }
  state.expandedSubgraphs = next;
  redrawGraph();
  const target = Array.isArray(fullPath) ? fullPath : [];
  const name = target.length ? target[target.length - 1] : "";
  const scopePath = target.slice(0, -1);
  if (name && samePath(scopePath, state.path)) {
    const group = [...svg.querySelectorAll(".node.subgraph")].find((el) => el.dataset.name === name);
    if (group) {
      revealGraphGroupIfClipped(group);
    }
    if (restoreFocus) {
      restoreSubgraphToggleFocus(scopePath, name);
    }
  }
  renderSubgraphActions();
  return true;
}

/** Validate a preview-only target and change the expanded set for this view. */
function requestSubgraphPreview(name, mode, restoreFocus = false) {
  if (!state.doc || typeof name !== "string" || !name) {
    return false;
  }
  if (anyDialogOpen() || canvasGestureActive() || paletteBodyPress || state.releasePending) {
    return false;
  }
  if (documentBusy()) {
    notify(busyMessage());
    return false;
  }
  const scope = currentScope();
  if (!scope || !Object.hasOwn(scope.modules || {}, name) || !isSubgraph(scope.modules[name])) {
    return false;
  }
  return setPreviewExpanded([...state.path, name], mode, restoreFocus);
}

/** The Chinese reason this subgraph cannot be released, or "". */
function releaseReasonFor(name) {
  if (!state.doc || typeof name !== "string" || !name) {
    return "";
  }
  try {
    return releaseBlockReason(state.doc, state.path, name, {
      bindings: state.bindings,
      drafts: state.drafts,
    });
  } catch (error) {
    return messageOf(error);
  }
}

/** The start-layout entry for one selection item, or null. */
function layoutEntryFor(layout, item) {
  if (!layout || !item || typeof item !== "object") {
    return null;
  }
  if (item.kind === "variable") {
    return (layout.variables || []).find((variable) => variable.name === item.name) || null;
  }
  return (layout.modules || []).find((module) => (
    module.name === item.name && module.kind === item.kind
  )) || null;
}

/**
 * Pin every item currently visible in this scope at its effective position.
 * Copy/paste and insertion add nodes without asking existing nodes to reflow:
 * their current (manual or automatic) coordinates become independent-layout
 * overrides before the document grows. The overlay keeps source nodes in place.
 */
function pinCurrentScopePositions() {
  const pinned = new Map(state.positions);
  // Only the manual/automatic coordinates are pinned; ephemeral preview
  // avoidance must never become a stored position.
  const layout = positionedLayout();
  if (!layout) {
    return pinned;
  }
  for (const module of layout.modules || []) {
    pinned.set(positionKey(state.path, module.kind, module.name), { x: module.x, y: module.y });
  }
  for (const variable of layout.variables || []) {
    pinned.set(positionKey(state.path, "variable", variable.name), { x: variable.x, y: variable.y });
  }
  return pinned;
}

/**
 * Paint the on-demand details panel for one mode: closed, the create/import
 * overview, one variable/module/subgraph, or a multi-selection summary. The
 * existing forms are only shown or hidden (never duplicated); group creation
 * reuses one #subgraph-create block that moves between the overview form and
 * the selection disclosure so #group-selection/#subgraph-name keep one id.
 */
function renderInspector() {
  renderScopeCounts();
  const mode = panelMode(state.detailsOpen, state.selection);
  syncDetailsChrome();
  renderMetaEditor();
  const lockedContext = mode === "overview" && Boolean(isLockedView());
  if (els.detailsTitle) {
    els.detailsTitle.textContent = lockedContext ? "锁定视图" : panelTitle(mode, state.selection);
  }
  if (mode === "closed") {
    return;
  }
  const variable = soleSelection(state.selection, "variable") ? selectedVariable() : null;
  const module = soleSelection(state.selection, "module") ? selectedModule() : null;
  const subgraph = soleSelection(state.selection, "subgraph") ? selectedSubgraph() : null;
  const info = groupSelectionInfo(state.selection, state.doc, state.path, state.drafts);
  const showSelection = mode === "multi";
  const showSingleGroup = mode === "module" && info.count > 0;
  els.selectionPanel.hidden = !showSelection;
  els.selectionSummary.hidden = mode !== "multi";
  els.groupDetails.hidden = !(showSelection || showSingleGroup);
  els.singleGroupSlot.hidden = !showSingleGroup;
  if (showSelection) {
    if (!els.selectionPanel.contains(els.groupDetails)) {
      els.selectionPanel.append(els.groupDetails);
    }
    if (!els.groupSlot.contains(els.subgraphCreate)) {
      els.groupSlot.append(els.subgraphCreate);
    }
    els.groupDetails.open = Boolean(state.groupDetailsOpen);
  } else if (showSingleGroup) {
    if (!els.singleGroupSlot.contains(els.groupDetails)) {
      els.singleGroupSlot.append(els.groupDetails);
    }
    if (!els.groupSlot.contains(els.subgraphCreate)) {
      els.groupSlot.append(els.subgraphCreate);
    }
    els.groupDetails.open = Boolean(state.groupDetailsOpen);
  } else if (mode === "overview") {
    if (!els.subgraphForm.contains(els.subgraphCreate)) {
      els.subgraphForm.append(els.subgraphCreate);
    }
  }
  // Variables: overview shows only create; a single variable shows only edit.
  const showOverviewCreate = mode === "overview" && !lockedContext;
  const hasVariable = mode === "variable" && variable !== null;
  els.variablesGroup.hidden = !(showOverviewCreate || hasVariable);
  els.variableCreate.hidden = !showOverviewCreate;
  if (hasVariable) {
    els.varName.value = variable.name;
    els.varDtype.value = typeof variable.body.dtype === "string" ? variable.body.dtype : "";
    els.varShape.value = formatShape(variable.body.shape);
    const local = isLocalVariable(variable.name);
    els.varHint.hidden = local;
    els.varHint.textContent = local ? "" : "这是外层作用域的变量，只能在外层修改";
    els.variableForm.hidden = false;
  } else {
    els.variableForm.hidden = true;
    els.varHint.hidden = true;
    els.varHint.textContent = "";
  }
  // Nodes: overview shows create + registration; a single module adds fields
  // and deletion. Multi/variable/subgraph hide the node group entirely.
  const hasModule = mode === "module" && module !== null;
  els.nodesGroup.hidden = !(showOverviewCreate || hasModule);
  els.nodeDelete.hidden = mode !== "module";
  els.fieldList.hidden = mode !== "module";
  renderModuleForm();
  // Scope: overview creates a subgraph with the shared input; a single
  // subgraph shows its publish entry and version panel instead.
  els.scopeGroup.hidden = !(showOverviewCreate || mode === "subgraph");
  els.subgraphForm.hidden = !showOverviewCreate;
  if (showOverviewCreate) {
    els.subgraphCreate.hidden = false;
    els.addSubgraph.hidden = false;
    els.groupSelection.hidden = true;
  } else if (showSelection || showSingleGroup) {
    els.subgraphCreate.hidden = false;
    els.addSubgraph.hidden = true;
    els.groupSelection.hidden = false;
  } else {
    els.subgraphCreate.hidden = true;
  }
  els.publishSubgraph.hidden = !(mode === "subgraph" && subgraph !== null);
  renderGroupControls();
  renderSubgraphActions();
  renderVariableControls();
  renderModuleControls();
  renderVersionPanel();
  renderOuterVariableSelect();
}

/** Small counts beside the inspector group headings (visible variables / nodes). */
function renderScopeCounts() {
  let scope = null;
  try {
    scope = state.doc ? getScope(state.doc, state.path) : null;
  } catch {
    scope = null;
  }
  if (els.varCount) {
    els.varCount.textContent = scope ? String(Object.keys(visibleVariables(state.doc, state.path)).length) : "";
  }
  if (els.nodeCount) {
    els.nodeCount.textContent = scope ? String(Object.keys(scope.modules).length) : "";
  }
}

/**
 * Rebuild the module panel only when the selected module/catalog pair changes.
 * A cached key keeps the current inputs (and the caret) intact across busy,
 * palette and focus-free repaints; leaving the module resets the create form.
 */
function renderModuleForm() {
  const mode = panelMode(state.detailsOpen, state.selection);
  const selected = mode === "module" ? selectedModule() : null;
  const key = selected
    ? JSON.stringify([state.path, selected.name, selected.node.op, catalogEntry(selected.node.op) || null])
    : JSON.stringify([state.path, "create"]);
  if (state.fieldRenderKey === key) {
    renderModuleControls();
    return;
  }
  state.fieldRenderKey = key;
  els.nodeName.dataset.scope = JSON.stringify(state.path);
  if (selected) {
    els.nodeName.value = selected.name;
    els.nodeName.dataset.autoName = selected.name;
    const fields = catalogFields(selected.node.op);
    if (fields.length === 0) {
      const known = catalogEntry(selected.node.op) !== null;
      els.fieldList.replaceChildren(
        fieldHint(known ? "该算子没有参数" : "未知算子，没有可编辑字段"),
      );
    } else {
      els.fieldList.replaceChildren(
        ...fields.map((field) => fieldRow(selected.node, field)),
      );
    }
  } else {
    els.nodeName.value = "";
    delete els.nodeName.dataset.autoName;
    els.fieldList.replaceChildren(
      fieldHint("点击模块框编辑参数，双击子图框进入"),
    );
  }
  renderModuleControls();
}

/** Enable create/delete controls from the current document and selection. */
function renderModuleControls() {
  const hasDoc = Boolean(state.doc);
  const selected = selectedNode();
  const multiSelected = state.selection.length > 1;
  const noOps = state.ops.length === 0;
  const busy = editBlocked();
  const locked = isLockedView();
  const blockedReason = !hasDoc
    ? "模型尚未加载"
    : locked
      ? "锁定视图只读"
      : busy
        ? busyMessage()
        : "";
  const addReason = !hasDoc
    ? "模型尚未加载"
    : locked
      ? "锁定视图只读，不能添加节点"
      : busy
        ? busyMessage()
        : "";
  const deleteReason = !hasDoc
    ? "模型尚未加载"
    : locked
      ? "锁定视图只读，不能删除节点"
      : busy
        ? busyMessage()
        : "";
  const pickReason = locked
    ? "锁定视图只读，不能操作节点"
    : !hasDoc
      ? "模型尚未加载"
      : busy
        ? busyMessage()
        : "";
  const opReason = locked
    ? "锁定视图只读，不能修改节点算子"
    : !hasDoc
      ? "模型尚未加载"
      : busy
        ? busyMessage()
        : noOps
          ? "没有可用算子"
          : "";
  const nameReason = locked
    ? "锁定视图只读，不能修改节点名称"
    : !hasDoc
      ? "模型尚未加载"
      : busy
        ? busyMessage()
        : "";
  els.opPicker.disabled = noOps || busy;
  els.nodeOp.disabled = noOps || busy;
  els.nodeName.disabled = !hasDoc || busy;
  els.addNode.disabled = !hasDoc || busy;
  els.nodeCreate.disabled = !hasDoc || busy;
  els.removeNode.disabled = multiSelected ? busy : (!selected || busy);
  els.nodeDelete.disabled = !selected || busy;
  els.addSubgraph.disabled = !hasDoc || busy;
  els.subgraphName.disabled = !hasDoc || busy;
  els.addNode.title = addReason || "用所选算子添加一个新节点";
  els.nodeCreate.title = addReason || "添加节点（本地草稿，接线后提升）";
  els.removeNode.title = deleteReason
    || (multiSelected
      ? `删除选中项（${state.selection.length}）`
      : selected ? "删除选中的节点或子图" : "先单选一个节点或子图");
  els.nodeDelete.title = deleteReason || (selected ? "删除选中的节点或子图" : "先单选一个节点或子图");
  els.opPicker.title = pickReason
    || (noOps ? "没有可用算子" : "配合「添加节点」选择要创建的算子");
  els.nodeOp.title = opReason || "选择要添加或编辑的节点算子";
  els.nodeName.title = nameReason || "新节点名称；选中节点时显示其名称";
  els.addSubgraph.title = locked ? "锁定视图只读，不能新建子图" : blockedReason || "新建一个空白子图并进入（名称留空自动命名）";
  els.subgraphName.title = locked ? "锁定视图只读，不能输入子图名称" : blockedReason || "输入子图名称；新建空白子图时可留空自动命名";
  renderPortSummary();
  renderGroupControls();
}

function fieldHint(text) {
  const hint = document.createElement("span");
  hint.className = "field-hint";
  hint.textContent = text;
  return hint;
}

/** One catalog field as a labelled input carrying `data-field`. */
function isParamReferenceValue(value) {
  return isPlainObject(value) && Object.keys(value).length === 1
    && metaOwn(value, "$param") && typeof value.$param === "string"
    && value.$param.trim() !== "";
}

function fieldRow(node, field) {
  const type = fieldType(field);
  const label = document.createElement("label");
  label.className = type === "bool" ? "field field-bool" : "field";
  const caption = document.createElement("span");
  caption.className = "field-label";
  caption.textContent = field.required ? `${field.name} *` : field.name;
  const input = document.createElement("input");
  input.dataset.field = field.name;
  input.dataset.type = type;
  input.autocomplete = "off";
  input.spellcheck = false;
  const value = currentFieldValue(node, field);
  if (isParamReferenceValue(value)) {
    // A saved parameter reference such as axis={"$param":"axisParam"} is
    // read-only here: rendering and editing any sibling field never turns it
    // into a string or a materialised literal. Only the explicit restore
    // button replaces it with a literal default.
    const holder = document.createElement("div");
    holder.className = "field field-reference";
    const refCaption = document.createElement("span");
    refCaption.className = "field-label";
    refCaption.textContent = field.name + " · 参数引用";
    const refInput = document.createElement("input");
    refInput.type = "text";
    refInput.dataset.field = field.name;
    refInput.dataset.type = "reference";
    refInput.dataset.refParam = value.$param;
    refInput.readOnly = true;
    refInput.value = "引用上级参数：" + value.$param;
    refInput.title = "当前为参数引用，编辑其他字段不会改写它";
    refInput.autocomplete = "off";
    refInput.spellcheck = false;
    const restore = document.createElement("button");
    restore.type = "button";
    restore.className = "field-reference-restore";
    restore.dataset.fieldRestore = field.name;
    restore.textContent = "改为字面量";
    restore.title = "把 " + field.name + " 的参数引用替换为可编辑的字面值";
    holder.append(refCaption, refInput, restore, fieldHint("引用参数 " + value.$param + " 时不会被表单改写；点击按钮才恢复字面值"));
    return holder;
  }
  if (type === "bool") {
    input.type = "checkbox";
    input.checked = Boolean(value);
    label.append(input, caption);
  } else {
    input.type = type === "int" || type === "float" ? "number" : "text";
    if (type === "int") {
      input.step = "1";
    } else if (type === "float") {
      input.step = "any";
    } else if (type === "json") {
      input.placeholder = "JSON";
    }
    input.value = formatFieldValue(value, type);
    label.append(caption, input);
  }
  return label;
}

function fieldType(field) {
  return ["int", "float", "bool", "str", "json"].includes(field.type)
    ? field.type
    : "json";
}

function currentFieldValue(node, field) {
  if (Object.hasOwn(node, field.name)) {
    return node[field.name];
  }
  return catalogFieldDefault(field);
}

function formatFieldValue(value, type) {
  if (value === null || value === undefined) {
    return "";
  }
  if (type === "json") {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

/** Mark/clear the SVG while an exact background route is still pending. */
function setRoutingPending(pending) {
  if (pending) {
    svg.setAttribute("data-routing-pending", "true");
  } else {
    svg.removeAttribute("data-routing-pending");
  }
}

/**
 * Exact routes may replace the edge layer only when no nudge preview or
 * pointer/wire/marquee/pan/palette/edge-drag gesture owns the DOM. A held
 * pointer on an edge handle (edge-gesturing before the drag threshold) also
 * counts, even though edgeEditor.active() is still false there.
 */
function routeApplyBlocked() {
  if (routePointerDown) {
    return true;
  }
  if (nudgeScheduler && nudgeScheduler.isActive()) {
    return true;
  }
  if (canvasGestureActive()) {
    return true;
  }
  return svg.classList.contains("edge-gesturing");
}

/**
 * Backfill only the edge layer from the current exact plan: remove previous
 * paths, hits, arrows and handles, then let edgeEditor.draw rebuild them
 * (selection, custom styles and waypoint handles included). Frame and overlays
 * refresh from the new edge bounds; node/variable DOM is untouched.
 */
function applyExactRoutes(routes, payload) {
  for (const element of svg.querySelectorAll(".edge, .edge-hit, .edge-arrow, .edge-handles")) {
    element.remove();
  }
  edgeEditor.draw(routes, svg.firstChild);
  frameGraph(payload.layout);
  if (flowLens) flowLens.render();
  if (graphNav) graphNav.render();
  if (canvasMenu) canvasMenu.render();
  lastExactRoutes = routes;
  lastExactPathKey = payload.pathKey;
}

function drawGraph(layout) {
  if (routeSettlement) {
    routeSettlement.cancel();
  }
  svg.replaceChildren();
  svg.classList.remove("wiring", "net-nudging");
  if (!layout) {
    edgeEditor.resetView();
    lastExactRoutes = [];
    lastExactPathKey = null;
    svg.setAttribute("width", "0");
    svg.setAttribute("height", "0");
    svg.removeAttribute("viewBox");
    return;
  }
  let nodes = {};
  try {
    nodes = state.doc ? getScope(state.doc, state.path).modules : {};
  } catch {
    nodes = {};
  }
  const visible = state.doc ? visibleVariables(state.doc, state.path) : {};
  // Boxes and labels are appended first: edge routing measures their real
  // bounds, then inserts the wires underneath so endpoints paint over them.
  for (const module of layout.modules) {
    svg.append(moduleNode(module, nodes[module.name]));
  }
  for (const variable of layout.variables) {
    svg.append(variableNode(variable, visible[variable.name]));
  }
  const anchor = svg.firstChild;
  const textBoxes = [...svg.querySelectorAll(".node-name, .node-op, .node-eyebrow, .variable-name, .variable-shape")]
    .map((label) => {
      const box = label.getBBox();
      const group = label.closest(".node, .variable");
      return {
        x: box.x,
        y: box.y,
        w: box.width,
        h: box.height,
        cls: label.getAttribute("class"),
        owner: group ? group.dataset.name : "",
      };
    });
  // Large scopes paint cheap chip-to-port wires right away and let a worker
  // compute the exact obstacle-aware plan; the same edge layer is backfilled
  // when it arrives. Small scopes keep the original synchronous flow.
  const pathKey = JSON.stringify(state.path);
  const previousRoutes = pathKey === lastExactPathKey ? lastExactRoutes : [];
  const planned = planCanvasRoutes(layout, nodes, textBoxes, previousRoutes, Boolean(routeSettlement));
  if (planned.background) {
    edgeEditor.draw(planned.routes, anchor, { quick: true });
    frameGraph(layout);
    orderGraphLayers();
    routeSettlement.start({ layout, nodes, textBoxes, pathKey });
    return;
  }
  const routes = planned.routes;
  lastExactRoutes = routes;
  lastExactPathKey = pathKey;
  edgeEditor.draw(routes, anchor);
  frameGraph(layout);
  orderGraphLayers();
}

/** Effective CSS content box of the scroll canvas: client size minus the
 *  12px padding on each side (CANVAS_GUTTER), read at call time. */
function effectiveViewport() {
  return {
    width: Math.max(1, els.canvas.clientWidth - CANVAS_GUTTER),
    height: Math.max(1, els.canvas.clientHeight - CANVAS_GUTTER),
  };
}

/** Write the current frame plus page-only view (zoom/pan) to the SVG. The
 *  viewBox world window is always at least viewport/zoom, so below 100% the
 *  SVG still covers the visible canvas instead of shrinking to a small box. */
function setFrameView(frame) {
  const viewport = effectiveViewport();
  const box = viewBoxFor(frame, state.view, viewport);
  const size = viewSize(frame, state.view, viewport);
  svg.setAttribute("viewBox", `${box.x} ${box.y} ${box.w} ${box.h}`);
  svg.setAttribute("width", String(size.width));
  svg.setAttribute("height", String(size.height));
  viewChanged();
}

/** Reposition view-dependent overlays after zoom, pan, scroll or resize. */
function viewChanged() {
  if (edgeEditor && typeof edgeEditor.viewChanged === "function") {
    edgeEditor.viewChanged();
  }
  if (flowLens && typeof flowLens.viewChanged === "function") {
    flowLens.viewChanged();
  }
  if (graphNav && typeof graphNav.viewChanged === "function") {
    graphNav.viewChanged();
  }
}

/** Re-apply the current view after a zoom, pan or frame change and refresh
 *  the zoom controls. Does not rebuild graph marks. */
function applyView() {
  if (!state.frame) {
    return;
  }
  setFrameView(state.frame);
  renderZoomControls();
}

/**
 * Keep anchorWorld under the fixed client point after a view or frame change.
 * The viewBox math already preserves the anchor local offset; this corrects
 * the SVG element on-screen shift from scrollbar show/hide, scroll clamping
 * and frame expansion. Scroll is corrected first; any residual the scroll
 * range cannot absorb at an edge is taken up by pan so the anchor stays put.
 */
function settleViewAnchor(anchorWorld, clientX, clientY) {
  if (!anchorWorld || !Number.isFinite(anchorWorld.x) || !Number.isFinite(anchorWorld.y)
      || !Number.isFinite(clientX) || !Number.isFinite(clientY) || !state.frame) {
    return;
  }
  const matrix = svg.getScreenCTM();
  if (!matrix) {
    return;
  }
  const after = new DOMPoint(anchorWorld.x, anchorWorld.y).matrixTransform(matrix);
  const errX = after.x - clientX;
  const errY = after.y - clientY;
  if (Math.abs(errX) < 0.5 && Math.abs(errY) < 0.5) {
    return;
  }
  const zoom = Number.isFinite(state.view.zoom) && state.view.zoom > 0 ? state.view.zoom : 1;
  const maxScrollX = Math.max(0, els.canvas.scrollWidth - els.canvas.clientWidth);
  const maxScrollY = Math.max(0, els.canvas.scrollHeight - els.canvas.clientHeight);
  const oldScrollX = els.canvas.scrollLeft;
  const oldScrollY = els.canvas.scrollTop;
  const nextScrollX = Math.max(0, Math.min(maxScrollX, oldScrollX + errX));
  const nextScrollY = Math.max(0, Math.min(maxScrollY, oldScrollY + errY));
  els.canvas.scrollLeft = nextScrollX;
  els.canvas.scrollTop = nextScrollY;
  const residualX = errX - (nextScrollX - oldScrollX);
  const residualY = errY - (nextScrollY - oldScrollY);
  if (Math.abs(residualX) > 0.5 || Math.abs(residualY) > 0.5) {
    state.view = {
      ...state.view,
      panX: state.view.panX + residualX / zoom,
      panY: state.view.panY + residualY / zoom,
    };
    setFrameView(state.frame);
  }
}

/**
 * Apply `stableFrame` to the SVG. A left/top expansion is compensated in the
 * canvas scroll so already-drawn items and the mark under the pointer do not
 * jump; helpers below also call this during a drag without rebuilding marks.
 * When an anchor (world point plus its client position) is supplied, residual
 * drift after the expansion and scroll correction is settled through the same
 * CTM path used by wheel zoom.
 */
function applyFrame(previous, content, anchor = null) {
  const viewport = effectiveViewport();
  const result = stableFrame(previous, content, viewport, GRAPH_PADDING);
  const frame = result.frame;
  state.frame = { x: frame.x, y: frame.y, w: frame.w, h: frame.h };
  setFrameView(state.frame);
  if (result.shiftX !== 0 || result.shiftY !== 0) {
    const matrix = svg.getScreenCTM();
    const scaleX = matrix && Number.isFinite(matrix.a) && matrix.a !== 0 ? matrix.a : 1;
    const scaleY = matrix && Number.isFinite(matrix.d) && matrix.d !== 0 ? matrix.d : 1;
    els.canvas.scrollLeft += result.shiftX * scaleX;
    els.canvas.scrollTop += result.shiftY * scaleY;
  }
  if (anchor) {
    settleViewAnchor(anchor.world, anchor.clientX, anchor.clientY);
  }
  return result;
}

/** Current drawn content bounds, in world units, including edges and labels. */
function graphContentBox() {
  let all = null;
  try {
    all = unionBBox(svg.querySelectorAll(
      ".node-box, .chip, .node-name, .node-op, .node-eyebrow, .variable-name, .variable-shape, .edge, .edge-arrow",
    ));
  } catch {
    all = null;
  }
  return all
    ? { left: all.x, top: all.y, right: all.x + all.width, bottom: all.y + all.height }
    : null;
}

/**
 * Frame the SVG around the drawn marks with the stable page frame: the first
 * frame is at least the visible canvas and centers the content; afterwards it
 * only expands outward.
 */
function frameGraph(layout) {
  void layout;
  applyFrame(state.frame, graphContentBox());
}

/**
 * Bounding box of the given marks. Computed explicitly from the boxes, labels
 * and wires so selection halos, hidden "+" hotspots and the like never shift
 * the frame or make a fitting graph scroll.
 */
function unionBBox(elements) {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const mark of elements) {
    const box = mark.getBBox();
    if (box.width === 0 && box.height === 0) {
      continue;
    }
    left = Math.min(left, box.x);
    top = Math.min(top, box.y);
    right = Math.max(right, box.x + box.width);
    bottom = Math.max(bottom, box.y + box.height);
  }
  if (!Number.isFinite(left)) {
    return null;
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function moduleNode(module, node) {
  const isSubgraph = module.kind === "subgraph";
  const op = module.op || "?";
  const label = isSubgraph ? module.name : `${module.name} · ${op}`;
  const classes = ["node", module.kind];
  if (isSelected(module.kind, module.name)) {
    classes.push("selected");
  }
  const boundBinding = isSubgraph ? bindingAt(state.bindings, state.path, module.name) : null;
  const boundResolve = boundBinding ? resolveBinding(boundBinding, libraryModules()) : null;
  const isOutdated = Boolean(boundResolve && boundResolve.status === "outdated");
  let portPlanNow = null;
  if (!isSubgraph && node && state.doc) {
    try {
      portPlanNow = portPlan(state.doc, state.path, module.name, catalogEntry(node.op));
    } catch {
      portPlanNow = null;
    }
  }
  if (portPlanNow && portPlanNow.issues.length > 0) {
    classes.push(portPlanNow.blocked ? "port-blocked" : "port-pending");
  }
  const group = svgEl("g", {
    class: classes.join(" "),
    "data-kind": module.kind,
    "data-name": module.name,
    "data-note-kind": isSubgraph ? "subgraph" : "module",
    "data-note-name": module.name,
    "data-note-path": JSON.stringify(state.path),
    "data-bound": boundBinding ? "true" : null,
    "data-instance": boundBinding ? boundBinding.instanceId : null,
    "data-port-pending": portPlanNow && portPlanNow.pending ? "true" : null,
    "data-port-blocked": portPlanNow && portPlanNow.blocked ? "true" : null,
  });
  const title = svgEl("title");
  title.textContent = isSubgraph ? `${module.name}（子图，单击选中，双击进入）` : label;
  group.addEventListener("click", (event) => {
    if (state.ignoreClick) {
      return;
    }
    if (isSubgraph) {
      selectSubgraph(module.name, event);
    } else {
      selectModule(module.name, event);
    }
  });
  group.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || isPointerDragExcluded(event.target)) {
      return;
    }
    startItemDrag(event, { kind: module.kind, path: [...state.path], name: module.name });
  });
  if (isSubgraph) {
    group.addEventListener("dblclick", () => enterSubgraph(module.name));
  }
  const radius = isSubgraph ? 14 : 11;
  const centerX = round(module.x + module.w / 2);
  // Port-driven boxes can be taller than 64/68; keep the two-line name block
  // centred so one/two-port nodes land on exactly the accepted pixels.
  const midY = module.y + module.h / 2;
  group.append(title);
  // Selection halo paints first, only when the node is selected or marquee-
  // highlighted (CSS toggles it), so it never changes the resting frame.
  group.append(svgEl("rect", {
    class: "node-halo",
    x: round(module.x - 4),
    y: round(module.y - 4),
    width: round(module.w + 8),
    height: round(module.h + 8),
    rx: radius + 4,
    ry: radius + 4,
  }));
  group.append(svgEl("rect", {
    class: "node-box",
    x: module.x,
    y: module.y,
    width: module.w,
    height: module.h,
    rx: radius,
    ry: radius,
  }));
  if (isSubgraph) {
    const eyebrowText = boundBinding ? bindingBadge(boundBinding) : "子图";
    group.append(
      svgText(eyebrowText, {
        class: "node-eyebrow" + (boundBinding ? " node-eyebrow-bound" : ""),
        x: centerX,
        y: round(midY - 9),
        "text-anchor": "middle",
        "data-subgraph-kind": "子图",
      }),
      svgText(module.name, {
        class: "node-name",
        x: centerX,
        y: round(midY + 10),
        "text-anchor": "middle",
      }),
    );
    if (isOutdated && boundResolve && boundResolve.latestVersion) {
      const hint = svgText("↑ v" + boundResolve.latestVersion, {
        class: "node-upgrade-hint",
        x: round(module.x + module.w - 2),
        y: round(module.y - 7),
        "text-anchor": "end",
        "data-upgrade": boundBinding.instanceId || module.name,
        role: "button",
        tabindex: "-1",
      });
      hint.addEventListener("click", (event) => {
        event.stopPropagation();
        selectSubgraph(module.name);
        openUpgradeDialog(boundBinding);
      });
      group.append(hint);
    }
    // Read-only preview affordances are mounted for every subgraph (whether or
    // not the current layout carries a preview) before the boundary ports.
    // The toggle stops its own pointer/double-click events; this handler only
    // changes the expanded view for this node.
    appendSubgraphView(group, module, {
      onToggle: (event) => {
        if (event && typeof event.stopPropagation === "function") {
          event.stopPropagation();
        }
        const fromKeyboard = Boolean(event && event.type === "keydown");
        requestSubgraphPreview(module.name, "toggle", fromKeyboard);
      },
    });
    for (const hotspot of subgraphPorts(module)) {
      group.append(hotspot);
    }
    return group;
  }
  // Two-level module: the name leads, the operator sits in a quiet mono pill.
  const opWidth = Math.min(module.w - 24, Math.max(24, op.length * 6.3 + 16));
  group.append(
    svgText(module.name, {
      class: "node-name",
      x: centerX,
      y: round(midY - 5),
      "text-anchor": "middle",
    }),
    svgEl("rect", {
      class: "node-op-chip",
      x: round(centerX - opWidth / 2),
      y: round(midY + 3),
      width: round(opWidth),
      height: 17,
      rx: 5,
      ry: 5,
    }),
    svgText(op, {
      class: "node-op",
      x: centerX,
      y: round(midY + 14.6),
      "text-anchor": "middle",
    }),
  );
  if (node) {
    for (const hotspot of portHotspots(module, node)) {
      group.append(hotspot);
    }
  }
  return group;
}

function variableNode(variable, body) {
  const center = variableCenter(variable);
  const shape = displayedShape(variable, body);
  const labels = chipLabels(variable.name, shape, variable.w);
  const pinned = isPinned(body);
  const classes = ["variable"];
  if (isSelected("variable", variable.name)) {
    classes.push("selected");
  }
  if (pinned) {
    classes.push("pinned");
  }
  // Full name and shape stay available even when the visible chip has to
  // ellipsize: the native <title> is the tooltip and aria-label is the
  // accessible name of the whole clickable chip.
  const accessibleLabel = pinned
    ? `${variable.name} · ${shape}（固定）`
    : `${variable.name} · ${shape}`;
  const group = svgEl("g", {
    class: classes.join(" "),
    role: "img",
    "aria-label": accessibleLabel,
    "data-kind": "variable",
    "data-name": variable.name,
    "data-note-kind": "variable",
    "data-note-name": variable.name,
    "data-note-path": JSON.stringify(state.path),
    "data-pinned": pinned ? "true" : null,
  });
  group.addEventListener("click", (event) => {
    if (state.ignoreClick) {
      return;
    }
    selectVariable(variable.name, event);
  });
  group.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) {
      return;
    }
    const handle = event.target.closest("[data-wire-handle]");
    if (handle) {
      const side = handle.dataset.wireHandle;
      const origin = {
        x: side === "left" ? variable.x : variable.x + variable.w,
        y: center.y,
      };
      startWireDrag(variable.name, origin, event);
      return;
    }
    // A body press always starts an item drag: plain move vs Ctrl/Cmd copy is
    // decided inside the drag once the movement threshold is crossed. The
    // body never starts a wire; only the explicit sockets do.
    startItemDrag(event, { kind: "variable", path: [...state.path], name: variable.name });
  });
  const title = svgEl("title");
  title.textContent = accessibleLabel;
  // The whole pill is the hit area: click selects, drag starts a wire.
  group.append(
    title,
    svgEl("rect", {
      class: "chip-halo",
      x: round(variable.x - 3.5),
      y: round(variable.y - 3.5),
      width: round(variable.w + 7),
      height: round(variable.h + 7),
      rx: 18.5,
      ry: 18.5,
    }),
    svgEl("rect", {
      class: "chip",
      x: variable.x,
      y: variable.y,
      width: variable.w,
      height: variable.h,
      rx: 15,
      ry: 15,
    }),
    svgEl("circle", {
      class: "chip-dot",
      cx: round(variable.x + 13.5),
      cy: round(center.y),
      r: 2.5,
    }),
    svgText(labels.name, {
      class: "variable-name",
      x: round(variable.x + 23),
      y: round(center.y + 4.3),
    }),
  );
  if (labels.shape !== "") {
    group.append(svgText(labels.shape, {
      class: "variable-shape",
      x: round(variable.x + 23 + labels.nameWidth + 7),
      y: round(center.y + 3.8),
    }));
  }
  // Persistent wire sockets at the two chip-edge midpoints. They paint above
  // the chip; only the transparent hit circle receives pointer events. The
  // group pointerdown above delegates a socket press to a wire drag.
  const handleSides = [["left", variable.x], ["right", variable.x + variable.w]];
  for (const [side, handleX] of handleSides) {
    const socket = svgEl("g", {
      class: "wire-handle",
      "data-wire-handle": side,
    });
    const socketTitle = svgEl("title");
    socketTitle.textContent = side === "left"
      ? "从左侧连接点拖到模块端口连线（输入、输出或 + 均可）"
      : "从右侧连接点拖到模块端口连线（输入、输出或 + 均可）";
    socket.append(
      socketTitle,
      svgEl("circle", {
        class: "wire-handle-hit",
        cx: round(handleX),
        cy: round(center.y),
        r: WIRE_HANDLE_HIT_RADIUS,
      }),
      svgEl("circle", {
        class: "wire-handle-ring",
        cx: round(handleX),
        cy: round(center.y),
        r: WIRE_HANDLE_RADIUS,
      }),
      svgEl("circle", {
        class: "wire-handle-core",
        cx: round(handleX),
        cy: round(center.y),
        r: WIRE_HANDLE_CORE_RADIUS,
      }),
    );
    group.append(socket);
  }
  return group;
}

/**
 * Port hotspots for one leaf module: one circle per declared port, plus a
 * dashed "+" circle per side that appends a new port. The append circle is
 * how a fresh draft (empty ports) starts getting wired.
 */
function portHotspots(module, node) {
  const hotspots = [];
  const inputs = Array.isArray(node.inputs) ? node.inputs : [];
  const outputs = Array.isArray(node.outputs) ? node.outputs : [];
  for (const [index, name] of inputs.entries()) {
    hotspots.push(portHotspot(module, module.x, portY(module, index, inputs.length), "inputs", index, name));
  }
  for (const [index, name] of outputs.entries()) {
    hotspots.push(portHotspot(module, module.x + module.w, portY(module, index, outputs.length), "outputs", index, name));
  }
  let plan = null;
  if (state.doc) {
    try {
      plan = portPlan(state.doc, state.path, module.name, catalogEntry(node.op));
    } catch {
      plan = null;
    }
  }
  const inputReason = plan && plan.inputs.appendAllowed === false ? plan.inputs.appendReason : "";
  const outputReason = plan && plan.outputs.appendAllowed === false ? plan.outputs.appendReason : "";
  hotspots.push(portAppend(module, module.x, appendY(module, inputs.length), "inputs", inputs.length, inputReason));
  hotspots.push(portAppend(module, module.x + module.w, appendY(module, outputs.length), "outputs", outputs.length, outputReason));
  return hotspots;
}

function portHotspot(module, x, y, kind, index, name) {
  const title = svgEl("title");
  title.textContent = `${kind === "inputs" ? "输入" : "输出"} ${index + 1}: ${name}（右键打开菜单，选择移除连接）`;
  if (kind === "outputs") title.textContent += "，可拖到变量或另一个算子的输入口";
  // The transparent hit circle is twice the visual port: easy to grab without
  // making the resting graph look heavy. The visual circle and halo paint below
  // it and never take pointer events.
  const hit = svgEl("circle", {
    class: "port-hit",
    cx: round(x),
    cy: round(y),
    r: PORT_HIT_RADIUS,
    "data-port-module": module.name,
    "data-port-kind": kind,
    "data-port-index": index,
    "data-port-append": "false",
  });
  hit.append(title);
  if (kind === "outputs") bindOutputDrag(hit, module.name, index, name, x, y);
  hit.addEventListener("click", (event) => {
    event.stopPropagation();
    if (state.ignorePortClick) {
      return;
    }
    connectSelectedVariable({ module: module.name, kind, index });
  });
  hit.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    event.stopPropagation();
    const port = { module: module.name, kind, index };
    if (isLockedView()) {
      renderErrors([issue("", "当前为锁定的版本视图，端口只读，不能移除；如需修改请使用「编辑副本」。")]);
      return;
    }
    if (canvasMenu && typeof canvasMenu.openPort === "function") {
      canvasMenu.openPort(event, port);
    }
  });
  const group = svgEl("g", { class: "port-group", "data-port-kind": kind });
  group.append(
    svgEl("circle", { class: "port-halo", cx: round(x), cy: round(y), r: PORT_HALO_RADIUS }),
    svgEl("circle", {
      class: "port",
      cx: round(x),
      cy: round(y),
      r: PORT_RADIUS,
      "data-port-module": module.name,
      "data-port-kind": kind,
      "data-port-index": index,
      "data-port-append": "false",
    }),
    hit,
  );
  return group;
}

function portAppend(module, x, y, kind, index, reason = "") {
  const title = svgEl("title");
  title.textContent = reason
    ? `追加${kind === "inputs" ? "输入" : "输出"}端口（当前不可：${reason}）`
    : `追加${kind === "inputs" ? "输入" : "输出"}端口`;
  if (!reason && kind === "outputs") title.textContent += "：拖到变量，或拖到另一算子的输入口自动创建变量";
  const hit = svgEl("circle", {
    class: "port-hit",
    cx: round(x),
    cy: round(y),
    r: PORT_HIT_RADIUS,
    "data-port-module": module.name,
    "data-port-kind": kind,
    "data-port-index": index,
    "data-port-append": "true",
    "data-port-limited": reason ? "true" : null,
    "data-append-reason": reason || null,
  });
  hit.append(title);
  if (kind === "outputs") bindOutputDrag(hit, module.name, index, null, x, y, reason);
  hit.addEventListener("click", (event) => {
    event.stopPropagation();
    if (state.ignorePortClick) {
      return;
    }
    connectSelectedVariable({ module: module.name, kind, index });
  });
  const group = svgEl("g", { class: "port-group port-group-add", "data-port-kind": kind });
  group.append(
    svgEl("circle", {
      class: "port port-add",
      cx: round(x),
      cy: round(y),
      r: PORT_ADD_RADIUS,
      "data-port-module": module.name,
      "data-port-kind": kind,
      "data-port-index": index,
      "data-port-append": "true",
    }),
    svgText("+", {
      class: "port-plus",
      x: round(x),
      y: round(y + 3.5),
      "text-anchor": "middle",
    }),
    hit,
  );
  return group;
}

/**
 * Read-only derived boundary ports of one subgraph: one circle per input on
 * the left and per output on the right. These are display marks only: they
 * have no click, context-menu or drag listeners and CSS makes them
 * pointer-transparent, so events fall through to the subgraph box.
 */
function subgraphPorts(module) {
  const hotspots = [];
  const inputs = Array.isArray(module.inputs) ? module.inputs : [];
  const outputs = Array.isArray(module.outputs) ? module.outputs : [];
  for (const [index, name] of inputs.entries()) {
    hotspots.push(subgraphPort(module, module.x, portY(module, index, inputs.length), "inputs", index, name));
  }
  for (const [index, name] of outputs.entries()) {
    hotspots.push(subgraphPort(module, module.x + module.w, portY(module, index, outputs.length), "outputs", index, name));
  }
  return hotspots;
}

function subgraphPort(module, x, y, kind, index, name) {
  const labels = kind === "inputs" ? module.inputLabels : module.outputLabels;
  const label = Array.isArray(labels) && labels[index] ? labels[index] : name;
  const circle = svgEl("circle", {
    class: "subgraph-port",
    cx: round(x),
    cy: round(y),
    r: SUBGRAPH_PORT_RADIUS,
    "data-port-module": module.name,
    "data-port-kind": kind,
    "data-port-index": index,
    "data-port-append": "false",
    "data-port-derived": "true",
    "data-port-label": label,
    "aria-label": (kind === "inputs" ? "输入 " : "输出 ") + label,
  });
  const title = svgEl("title");
  title.textContent = `边界${kind === "inputs" ? "输入" : "输出"} ${label}（只读，双击子图进入）`;
  circle.append(title);
  return circle;
}

/**
 * Right-click on a read-only derived subgraph boundary dot. The dots are
 * pointer-transparent (CSS pointer-events:none) and carry no listeners, so the
 * contextmenu event falls through to the svg; here we hit-test the painted
 * circles in screen coordinates (zoom/scroll/transform aware, including the
 * outer half that sticks out of the module box). Blank canvas and other
 * targets are left untouched so the default menu and existing gestures survive.
 */
const DERIVED_PORT_HIT_PAD = 7;

function hitDerivedSubgraphPort(clientX, clientY) {
  if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) {
    return null;
  }
  let best = null;
  let bestDistance = Infinity;
  for (const circle of svg.querySelectorAll(".subgraph-port")) {
    const rect = circle.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      continue;
    }
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    const grabRadius = Math.max(rect.width, rect.height) / 2 + DERIVED_PORT_HIT_PAD;
    const distance = Math.hypot(clientX - centerX, clientY - centerY);
    if (distance <= grabRadius && distance < bestDistance) {
      bestDistance = distance;
      best = {
        name: circle.getAttribute("data-port-module") || "",
        kind: circle.getAttribute("data-port-kind") || "inputs",
        index: Number(circle.getAttribute("data-port-index")),
        label: circle.getAttribute("data-port-label") || "",
      };
    }
  }
  return best;
}

function onGraphContextMenu(event) {
  if (event.defaultPrevented) {
    return;
  }
  const target = event.target instanceof Element ? event.target : null;
  // Editable port hotspots own their own context menu and stop propagation;
  // the append "+" circle and variable wire sockets keep their default menu.
  if (target && target.closest(".port-hit, .port-add, .wire-handle-hit")) {
    return;
  }
  const hit = hitDerivedSubgraphPort(event.clientX, event.clientY);
  if (!hit || !hit.name) {
    return;
  }
  // The read-only boundary dot owns this right-click: drop any stale edge and
  // node selection so a following Delete/edge action cannot target the old one.
  if (edgeEditor && typeof edgeEditor.clear === "function") edgeEditor.clear();
  if (state.selection.length) applySelectionState([], "contextmenu");
  // Only swallow the browser menu for an actual derived boundary dot.
  event.preventDefault();
  event.stopPropagation();
  showSubgraphPortHint(hit);
}

function dismissSubgraphPortHint() {
  if (subgraphPortHintEl) {
    subgraphPortHintEl.remove();
    subgraphPortHintEl = null;
  }
  if (els.errors && els.errors.children.length === 0) {
    els.errorList.hidden = true;
  }
}

function showSubgraphPortHint(hit) {
  dismissSubgraphPortHint();
  const scopePath = [...state.path];
  const li = document.createElement("li");
  li.className = "error error-locatable subgraph-boundary-hint";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "error-jump";
  button.setAttribute("data-subgraph-enter", hit.name);
  button.setAttribute("data-scope-path", JSON.stringify(scopePath));
  const message = document.createElement("span");
  message.className = "error-message";
  const direction = hit.kind === "inputs" ? "输入" : "输出";
  // At the root isLockedView() is null, but a bound subgraph node is itself a
  // locked instance: entering it is view-only unless the user edits a copy.
  const locked = isLockedView() || Boolean(bindingAt(state.bindings, state.path, hit.name));
  let text;
  if (locked) {
    text = `子图边界的${direction}端口由内部连线决定，不能直接删除或改接。该子图是锁定的版本实例，进入后只能查看；如需修改请使用「编辑副本」。`;
  } else {
    text = `子图边界的${direction}端口由内部连线决定，不能直接删除或改接。要调整，请进入子图修改内部连线。`;
  }
  message.textContent = text;
  const action = document.createElement("span");
  action.className = "error-action";
  action.textContent = "进入子图 →";
  button.append(message, action);
  li.append(button);
  els.errors.append(li);
  els.errorList.hidden = false;
  subgraphPortHintEl = li;
}

function onSubgraphHintClick(event) {
  const btn = event.target instanceof Element
    ? event.target.closest("[data-subgraph-enter]")
    : null;
  if (!btn || !els.errorList.contains(btn)) {
    return;
  }
  const name = btn.getAttribute("data-subgraph-enter") || "";
  let scopePath = [];
  try {
    const parsed = JSON.parse(btn.getAttribute("data-scope-path") || "[]");
    if (Array.isArray(parsed)) {
      scopePath = parsed;
    }
  } catch {
    scopePath = [];
  }
  dismissSubgraphPortHint();
  // The button is valid only for the exact layer where the dot was right
  // clicked and a subgraph that still exists there; never navigate across a
  // stale layer or into a target that is no longer a subgraph.
  if (!state.doc || !samePath(state.path, scopePath)) {
    return;
  }
  const scope = currentScope();
  const node = scope && Object.hasOwn(scope.modules, name) ? scope.modules[name] : null;
  if (!node || !isSubgraph(node)) {
    return;
  }
  enterSubgraph(name);
}

/**
 * Click-to-connect: the selected variable becomes the source, the clicked
 * hotspot the target. A click without a selected variable only explains the
 * gesture instead of guessing a source.
 */
function connectSelectedVariable(target) {
  const source = selectedVariable();
  if (!source) {
    renderErrors([issue("", "先点击一个变量，再点击端口完成连线；也可以从算子右侧输出拖到变量或另一个算子的输入")]);
    return;
  }
  wireVariable(source.name, target);
}

/** Map viewport client coordinates into SVG world units (scroll/scale aware). */
function canvasPointFromClient(clientX, clientY) {
  if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) {
    return null;
  }
  const matrix = svg.getScreenCTM();
  if (!matrix) {
    return null;
  }
  try {
    const point = new DOMPoint(clientX, clientY).matrixTransform(matrix.inverse());
    return Number.isFinite(point.x) && Number.isFinite(point.y)
      ? { x: point.x, y: point.y }
      : null;
  } catch {
    return null;
  }
}

/** Whether the pointer is inside the canvas content area (not its scrollbars). */
function insideCanvasClient(clientX, clientY) {
  if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) {
    return false;
  }
  const box = els.canvas.getBoundingClientRect();
  return clientX >= box.left && clientY >= box.top
    && clientX < box.left + els.canvas.clientWidth
    && clientY < box.top + els.canvas.clientHeight;
}

/**
 * The nearest clear world point around the currently visible canvas centre.
 * Existing laid-out nodes/variables, with their ports and wire-handle hit
 * areas, are the obstacles; the new node is placed there without moving any
 * existing item. Explicit drag/drop points never come through here.
 */
function defaultDropPoint() {
  const box = els.canvas.getBoundingClientRect();
  const clientX = box.left + els.canvas.clientWidth / 2;
  const clientY = box.top + els.canvas.clientHeight / 2;
  const center = canvasPointFromClient(clientX, clientY) ?? { x: 0, y: 0 };
  const layout = positionedLayout();
  if (!layout) {
    return center;
  }
  const zoom = Number.isFinite(state.view.zoom) && state.view.zoom > 0 ? state.view.zoom : 1;
  return findDefaultDropPoint({
    center,
    layout,
    target: defaultDropTarget(layout),
    maxDistance: placementSearchDistance(
      els.canvas.clientWidth,
      els.canvas.clientHeight,
      zoom,
    ),
  });
}

/** submitOperatorDialog has already inserted the draft before it asks for a point. */
function defaultDropTarget(layout) {
  if (!operatorDialogOpen() || !els.operatorName) {
    return null;
  }
  const name = els.operatorName.value.trim();
  return (layout.modules || []).find((entry) => (
    entry.name === name && entry.kind !== "subgraph"
  )) || null;
}

/** Map a pointer event into SVG user units, falling back to raw client values. */
function svgPoint(event) {
  return canvasPointFromClient(event.clientX, event.clientY)
    ?? { x: event.clientX, y: event.clientY };
}

/** True while any pointer/wire/marquee/palette/pan gesture owns the canvas. */
function canvasGestureActive() {
  // Includes an active edge-ui drag for wheel/zoom/pan locking. The blocked
  // flag passed to edge-ui uses edgeOtherGesturesActive() without edgeActive(),
  // so the editor never blocks its own gesture.
  return Boolean(
    state.pointerDrag
    || state.wireDrag
    || state.marqueeDrag
    || state.paletteDrag
    || state.panDrag
    || edgeActive(),
  );
}

/** Refresh the zoom label and button enabled state from the current view. */
function renderZoomControls() {
  if (!els.zoomReset) {
    return;
  }
  els.zoomReset.textContent = zoomPercent(state.view);
  const zoom = Number.isFinite(state.view.zoom) ? state.view.zoom : 1;
  els.zoomOut.disabled = zoom <= ZOOM_MIN + 1e-9;
  els.zoomIn.disabled = zoom >= ZOOM_MAX - 1e-9;
  els.zoomFit.disabled = !state.frame;
}

/** Zoom by factor about a client point, keeping the world anchor under it. */
function zoomAtClient(clientX, clientY, factor) {
  if (canvasGestureActive() || state.releasePending || !state.frame) {
    return;
  }
  const anchor = canvasPointFromClient(clientX, clientY);
  const viewport = effectiveViewport();
  state.view = zoomAt(
    state.view,
    factor,
    anchor ?? { x: 0, y: 0 },
    state.frame,
    viewport,
  );
  applyView();
  settleViewAnchor(anchor, clientX, clientY);
}

/** Wheel zooms without a modifier gate. The canvas owns wheel: preventDefault
 *  first so native scroll cannot desync an in-progress drag, then ignore zoom
 *  while a gesture is active. Panels outside #canvas keep their own scrolling
 *  because this listener is attached to #canvas only. */
function onCanvasWheel(event) {
  if (!state.frame) {
    return;
  }
  event.preventDefault();
  if (canvasGestureActive() || state.releasePending) {
    return;
  }
  const factor = Math.exp(-event.deltaY * 0.0015);
  zoomAtClient(event.clientX, event.clientY, factor);
}

/** Reset zoom/pan to 100% and scroll back to the top-left. */
function resetZoom() {
  if (canvasGestureActive() || state.releasePending) {
    return;
  }
  state.view = resetView();
  els.canvas.scrollLeft = 0;
  els.canvas.scrollTop = 0;
  applyView();
}

/**
 * Narrow screens float the palette and details as absolute drawers over the
 * canvas. Fit-to-content targets the visible canvas, so dismiss an open
 * floating drawer and sync its state before fitting. Wide inline panels stay
 * in normal flow (never absolute) and are left open and untouched.
 */
function dismissOverlayDrawersForFit() {
  if (els.palette
      && state.paletteOpen === true
      && getComputedStyle(els.palette).position === "absolute") {
    togglePalette();
  }
  if (els.inspector
      && !els.inspector.hidden
      && getComputedStyle(els.inspector).position === "absolute") {
    setDetailsOpen(false);
  }
}

/** Fit the drawn content into the visible canvas with padding, centered and capped. */
function fitZoom() {
  if (canvasGestureActive() || state.releasePending || !state.frame) {
    return;
  }
  dismissOverlayDrawersForFit();
  const viewport = effectiveViewport();
  state.view = fitView(graphContentBox(), state.frame, viewport);
  els.canvas.scrollLeft = 0;
  els.canvas.scrollTop = 0;
  applyView();
}

/**
 * Place an existing item so its box lands at `point` (world units). `center`
 * puts the box centre on the point; `topLeft` puts its top-left corner there.
 * Returns the written top-left or null when the item is not in this scope.
 */
function placeItemAt(item, point, anchor = "center") {
  if (!state.doc || !item || !point) {
    return null;
  }
  const path = Array.isArray(item.path) ? item.path : state.path;
  if (!samePath(path, state.path)) {
    return null;
  }
  const entry = layoutEntryFor(effectiveLayout(), item);
  if (!entry) {
    return null;
  }
  const mode = anchor === "topLeft" ? "topLeft" : "center";
  const left = mode === "center" ? point.x - entry.w / 2 : point.x;
  const top = mode === "center" ? point.y - entry.h / 2 : point.y;
  const next = new Map(state.positions);
  // Pin the items already drawn before the caller's document growth, so the
  // new placement never makes an existing node or variable jump.
  const pinLayout = positionedLayout();
  if (pinLayout) {
    for (const module of pinLayout.modules || []) {
      next.set(positionKey(state.path, module.kind, module.name), { x: module.x, y: module.y });
    }
    for (const variable of pinLayout.variables || []) {
      next.set(positionKey(state.path, "variable", variable.name), { x: variable.x, y: variable.y });
    }
  }
  next.set(positionKey(state.path, item.kind, item.name), { x: left, y: top });
  state.positions = next;
  return { x: left, y: top };
}

/** Select one item and bring its box into the middle of the visible canvas. */
function selectAndLocate(item, source = "action") {
  setSelection([item], source);
  // Placement must land at the pointer/drop point: never center an item that
  // is already completely visible; only nudge the scroll when the details
  // panel or a viewport edge hides part of it.
  revealSelectionIfClipped();
  return true;
}

function bindOutputDrag(hit, module, index, name, x, y, appendReason = "") {
  const output = { module, index, kind: "outputs", append: name === null, appendReason };
  hit.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    startWireDrag(name, { x, y, output }, event);
  });
}

/** Start dragging a wire from a variable socket or an output hotspot. */
function startWireDrag(name, origin, event) {
  state.ignoreClick = false;
  if (state.panDrag || state.pointerDrag || state.marqueeDrag || state.wireDrag
      || !state.doc || (editBlocked() && !portStageAllowsWireDrag())) {
    return;
  }
  const point = svgPoint(event);
  const line = svgEl("line", {
    class: "drag-edge",
    x1: round(origin.x),
    y1: round(origin.y),
    x2: round(point.x),
    y2: round(point.y),
  });
  svg.append(line);
  svg.classList.add("wiring");
  state.wireDrag = {
    name, line, output: origin.output, pointerId: event.pointerId,
    doc: state.doc, path: [...state.path],
  };
  window.addEventListener("pointermove", onWireDragMove);
  window.addEventListener("pointerup", onWireDragEnd);
  window.addEventListener("pointercancel", onWireDragCancel);
  window.addEventListener("blur", onWireDragCancel);
  window.addEventListener("keydown", onWireDragKey);
}

function onWireDragMove(event) {
  if (!state.wireDrag || event.pointerId !== state.wireDrag.pointerId) {
    return;
  }
  const point = svgPoint(event);
  state.wireDrag.line.setAttribute("x2", String(round(point.x)));
  state.wireDrag.line.setAttribute("y2", String(round(point.y)));
  wireHints.show({
    edge: null,
    side: "new",
    variable: state.wireDrag.name,
    output: state.wireDrag.output,
    clientX: event.clientX,
    clientY: event.clientY,
  });
}

/** Hit-test the release, not the pointerdown target retained by touch capture. */
function onWireDragEnd(event) {
  const drag = state.wireDrag;
  if (!drag || event.pointerId !== drag.pointerId) return;
  const target = wireHints.targetFromPoint(event.clientX, event.clientY);
  cancelWireDrag();
  if (drag.doc !== state.doc || !samePath(drag.path, state.path)) return;
  const output = drag.output;
  const port = target.kind === "port"
    ? { module: target.module, kind: target.portKind, index: target.index, append: target.append }
    : null;
  // A press and release on the same output is still a click-to-connect.
  if (output && port && port.kind === "outputs" && port.module === output.module
      && port.index === output.index) {
    state.ignorePortClick = false;
    return;
  }
  if (!port && !(output && target.kind === "variable")) return;
  state.ignorePortClick = true;
  if (!output) return wireVariable(drag.name, port);
  if (!port) return wireVariable(target.name, output);
  if (port.kind !== "inputs" || port.module === output.module) {
    renderErrors([issue("", "请从输出端口拖到变量或另一个算子的输入端口")]);
    return;
  }
  // An existing output is a fan-out, never a transfer of its writer.
  return wireVariable(drag.name, port, output.append ? output : null);
}

function onWireDragKey(event) {
  if (event.key === "Escape") {
    cancelWireDrag();
  }
}

function onWireDragCancel(event) {
  if (event.pointerId != null && event.pointerId !== state.wireDrag?.pointerId) return;
  cancelWireDrag();
}

function cancelWireDrag() {
  wireHints.clear();
  if (state.wireDrag) {
    // A cancelled touch can still click the captured output after pointerup.
    if (state.wireDrag.output) state.ignorePortClick = true;
    state.wireDrag.line.remove();
    state.wireDrag = null;
  }
  svg.classList.remove("wiring");
  window.removeEventListener("pointermove", onWireDragMove);
  window.removeEventListener("pointerup", onWireDragEnd);
  window.removeEventListener("pointercancel", onWireDragCancel);
  window.removeEventListener("blur", onWireDragCancel);
  window.removeEventListener("keydown", onWireDragKey);
}

/** Capture-phase canvas press: middle button or Space+left starts a pan. */
function startPan(event) {
  if (state.releasePending) {
    return;
  }
  // A fresh press with no active pan disarms a stale Esc-release gate left by
  // an aborted-then-held pan, so the click of this new press is never swallowed.
  // The Esc release itself is pointerup+click, not a new press, so the gate
  // stays armed long enough to swallow that one trailing click.
  if (!state.panDrag) {
    state.panSuppressClick = false;
    state.ignoreClick = false;
    if (!state.wireDrag) state.ignorePortClick = false;
  }
  const middleButton = event.button === 1;
  const spaceLeftButton = state.spaceHeld && event.button === 0;
  if (!middleButton && !spaceLeftButton) {
    return;
  }
  if (canvasGestureActive()) {
    return;
  }
  if (!insideCanvasClient(event.clientX, event.clientY)) {
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  const pan = {
    pointerId: event.pointerId,
    startView: { ...state.view },
    startClientX: event.clientX,
    startClientY: event.clientY,
  };
  state.panDrag = pan;
  state.ignoreClick = true;
  state.panSuppressClick = true;
  els.canvas.classList.add("panning");
  window.addEventListener("pointermove", onPanMove);
  window.addEventListener("pointerup", onPanEnd);
  window.addEventListener("pointercancel", onPanCancel);
  window.addEventListener("blur", onPanCancel);
}

function onPanMove(event) {
  const pan = state.panDrag;
  if (!pan) {
    return;
  }
  const dx = event.clientX - pan.startClientX;
  const dy = event.clientY - pan.startClientY;
  state.view = panBy(pan.startView, dx, dy);
  applyView();
}

function onPanEnd() {
  const pan = state.panDrag;
  if (!pan) {
    return;
  }
  window.removeEventListener("pointermove", onPanMove);
  window.removeEventListener("pointerup", onPanEnd);
  window.removeEventListener("pointercancel", onPanCancel);
  window.removeEventListener("blur", onPanCancel);
  state.panDrag = null;
  els.canvas.classList.remove("panning");
  // The release after a middle or Space pan is followed by click/auxclick;
  // swallow it so panning never selects, clears selection or sticks Space.
  state.panSuppressClick = true;
  state.ignoreClick = true;
  window.setTimeout(() => {
    state.panSuppressClick = false;
    state.ignoreClick = false;
  }, 0);
}

function onPanCancel() {
  // pointercancel and window blur abort the gesture with no trailing click.
  cancelPanDrag("abort");
}

function cancelPanDrag(reason) {
  const pan = state.panDrag;
  window.removeEventListener("pointermove", onPanMove);
  window.removeEventListener("pointerup", onPanEnd);
  window.removeEventListener("pointercancel", onPanCancel);
  window.removeEventListener("blur", onPanCancel);
  state.panDrag = null;
  els.canvas.classList.remove("panning");
  if (pan) {
    // Esc/pointercancel/blur aborts the pan: restore the view from the start.
    state.view = pan.startView;
    applyView();
  }
  if (reason === "esc") {
    // Esc can arrive while the pointer button is still held. The view is
    // restored, but releasing the button fires a compatibility click/auxclick:
    // keep the capture gate ARMED for that one trailing click. It is disarmed
    // by onPanClickCapture after swallowing it, or by a fresh press / abort /
    // blur, so a later genuine click is never eaten.
    state.panSuppressClick = true;
    state.ignoreClick = true;
  } else {
    // pointercancel/blur: the pointer sequence is gone with no trailing
    // click; release both gates immediately.
    state.panSuppressClick = false;
    state.ignoreClick = false;
  }
}

/**
 * A brand-new press anywhere, including a toolbar control outside #canvas,
 * retires a stale post-pan click gate. The trailing click of an aborted pan
 * release has no new pointerdown (it belongs to the original press), so it
 * stays armed and is still swallowed by onPanClickCapture; this only frees
 * presses after that gesture fully ended, so the next real click is never eaten.
 */
function onGlobalPointerDown() {
  routePointerDown = true;
  if (!state.panDrag && (state.panSuppressClick || state.ignoreClick)) {
    state.panSuppressClick = false;
    state.ignoreClick = false;
  }
  // Keep the preview for accurate hit-testing during a click/drag, but pause
  // the quiet exact repaint so it cannot rebuild the SVG mid-gesture. A
  // click/drag repaints from state.positions; pointerup re-arms the timer
  // when no repaint consumed the preview.
  if (nudgeScheduler && nudgeScheduler.isActive()) {
    nudgeScheduler.hold();
  }
}

/** Re-arm the quiet exact repaint after a pointer gesture that did not repaint. */
function onGlobalPointerUp() {
  routePointerDown = false;
  if (nudgeScheduler && nudgeScheduler.isActive()) {
    nudgeScheduler.settleSoon();
  }
}

/** Capture click/auxclick right after a pan so the release never selects. */
function onPanClickCapture(event) {
  if (!state.panSuppressClick) {
    return;
  }
  state.panSuppressClick = false;
  // The swallowed release click ends the pan gesture; release the group click
  // gate too so the next genuine press/click is not suppressed.
  state.ignoreClick = false;
  event.preventDefault();
  event.stopPropagation();
  if (typeof event.stopImmediatePropagation === "function") {
    event.stopImmediatePropagation();
  }
}


// --- marquee selection and grouping --------------------------------------

/** Draft module names of the current scope, read from the local draft set. */
function currentScopeDraftNames() {
  const names = [];
  for (const key of state.drafts) {
    let segments;
    try {
      segments = JSON.parse(key);
    } catch {
      continue;
    }
    if (!Array.isArray(segments) || segments.length === 0) {
      continue;
    }
    if (samePath(segments.slice(0, -1), state.path)) {
      names.push(segments[segments.length - 1]);
    }
  }
  return names;
}

/**
 * Selection summary, groupable counts and the one group button, derived from
 * the unified selection. The button needs at least one groupable module, a
 * non-empty name, and an unlocked idle document; its title explains any
 * refusal. The same controls serve multi-select and single-module grouping.
 */
function renderGroupControls() {
  const info = groupSelectionInfo(state.selection, state.doc, state.path, state.drafts);
  const draftHint = info.draftNames.length > 0 ? info.hint : "";
  const summary = panelSummary(state.selection, draftHint);
  els.selectionSummary.textContent = summary.text;
  els.groupCount.hidden = info.count === 0;
  els.groupCount.textContent = info.count === 0
    ? ""
    : info.names.length > 0
      ? `可成组 ${info.names.length} 个模块`
      : `已选 ${info.count} 个模块`;
  els.groupHint.hidden = !info.hint;
  els.groupHint.textContent = info.hint;
  const named = els.subgraphName.value.trim() !== "";
  els.groupSelection.disabled = !state.doc || editBlocked()
    || info.names.length === 0 || !named;
  els.groupSelection.title = !state.doc
    ? "模型尚未加载"
    : editBlocked()
      ? (isLockedView() ? "锁定视图只读，不能建子图" : busyMessage())
      : info.names.length === 0
        ? (info.hint || "先选择当前作用域的普通模块")
        : !named
          ? "先填写子图名称"
          : "把选中的模块收进一个新子图（位置随布局单独保存）";
}

/**
 * Details actions for the selected subgraph, beside #publish-subgraph. The
 * selected-subgraph form is hidden, so these stay direct children of the
 * scope group. Cached HTML without the new buttons is a safe no-op.
 */
function renderSubgraphActions() {
  const selected = selectedSubgraph();
  const name = selected ? selected.name : "";
  const visible = Boolean(name);
  // Only an in-flight document mutation disables these controls here.
  // Dialog and gesture ownership are transient and are checked by the
  // actions themselves; painting them here can leave the buttons disabled
  // after a modal closes without another repaint.
  const viewBlocked = documentBusy();
  const viewReason = busyMessage();
  const key = name ? JSON.stringify([...state.path, name]) : "";
  const expanded = visible && state.expandedSubgraphs instanceof Set && state.expandedSubgraphs.has(key);
  if (els.toggleSubgraph) {
    els.toggleSubgraph.hidden = !visible;
    els.toggleSubgraph.disabled = !visible || viewBlocked;
    els.toggleSubgraph.textContent = expanded ? "收起子图" : "展开子图";
    els.toggleSubgraph.title = !visible
      ? "先选中一个子图"
      : viewBlocked
        ? viewReason
        : expanded
          ? "原地收起此子图的只读预览（不改模型、布局或历史）"
          : "原地展开此子图的只读预览（不改模型、布局或历史）";
    els.toggleSubgraph.setAttribute("aria-expanded", expanded ? "true" : "false");
  }
  if (els.releaseSubgraph) {
    els.releaseSubgraph.hidden = !visible;
    const reason = visible ? releaseReasonFor(name) : "";
    els.releaseSubgraph.disabled = !visible || viewBlocked || Boolean(reason);
    els.releaseSubgraph.textContent = "释放到上一级";
    els.releaseSubgraph.title = !visible
      ? "先选中一个子图"
      : viewBlocked
        ? viewReason
        : reason
          ? reason
          : "只解除这一层：移出内部模块与私有变量，保留嵌套子图";
  }
}

function onToggleSubgraphButton() {
  const selected = selectedSubgraph();
  if (!selected) {
    return false;
  }
  return requestSubgraphPreview(selected.name, "toggle");
}

function onReleaseSubgraphButton() {
  const selected = selectedSubgraph();
  if (!selected) {
    return false;
  }
  releaseSubgraph(selected.name);
  return true;
}

/**
* Group the marquee selection into a new subgraph. Validation and boundary
 * inference run locally first; only an accepted candidate is sent as one
 * whole-document PUT. The candidate is never adopted before the server
 * accepts it, so a rejected or failed PUT leaves the document, selection,
 * typed name and dirty state exactly as they were.
 */
async function groupSelection() {
  if (!state.doc || documentBusy()) {
    return;
  }
  // Locked bound-instance view: grouping is an edit; version actions stay available.
  if (editBlocked()) {
    return;
  }
  const path = [...state.path];
  const undoBefore = undoSnapshot();
  const undoEpoch = state.history.epoch;
  const info = groupSelectionInfo(state.selection, state.doc, path, state.drafts);
  const names = [...info.names];
  if (names.length === 0) {
    renderGroupControls();
    return;
  }
  const name = els.subgraphName.value.trim() || nextSubgraphName();
  const drafts = currentScopeDraftNames();
  // Pin the new subgraph at the old group's effective centre only when the
  // grouped modules actually carried manual page positions; untouched automatic
  // grouping keeps its existing automatic layout behaviour.
  const manualGroup = names.some((moduleName) => (
    state.positions.has(positionKey(path, "module", moduleName))
  ));
  const groupLayout = manualGroup ? positionedLayout() : null;
  let next;
  try {
    next = groupModulesIntoSubgraph(state.doc, path, names, name, drafts);
  } catch (error) {
    renderErrors([issue("", messageOf(error))]);
    return;
  }
  const version = state.docVersion;
  try {
    const payload = await putModel(() => withoutDrafts(next), "group");
    if (!accepted(payload)) {
      renderErrors(payloadErrors(payload, "无法由选区建子图"));
      return;
    }
    adoptShapes(payload);
    if (state.docVersion === version) {
      state.doc = withDrafts(payload.doc, state.doc);
      state.docVersion += 1;
      // Grouping removes the swallowed modules and moves private variables into
      // the new subgraph. Drop parent-scope position records for every item that
      // no longer exists there so same-named re-creations start clean and do not
      // inherit stale coordinates.
      let parentScope = null;
      try {
        parentScope = getScope(state.doc, path);
      } catch {
        parentScope = null;
      }
      let nextPositions = parentScope
        ? pruneScopePositions(state.positions, path, parentScope)
        : new Map(state.positions);
      nextPositions.delete(positionKey(path, "subgraph", name));
      if (manualGroup) {
        const groupedLayout = layoutScope(
          state.doc, path, currentScopeShapes(), boundaryHints(state.bindings, path),
        );
        const targetEntry = (groupedLayout.modules || []).find((module) => (
          module.kind === "subgraph" && module.name === name
        ));
        const centered = groupCenterPosition(groupLayout, names, targetEntry);
        if (centered) {
          nextPositions.set(positionKey(path, "subgraph", name), centered);
        }
      }
      state.positions = nextPositions;
    }
    els.subgraphName.value = "";
    renderErrors([]);
    if (samePath(state.path, path)) {
      setSelection([{ kind: "subgraph", path: [...path], name }], "action");
    } else {
      render();
    }
    recordUndo("选区成组", undoBefore, path, undoEpoch);
  } catch (error) {
    renderErrors([issue("", "无法由选区建子图: " + messageOf(error))]);
  }
}

/**
 * Release one ordinary subgraph level into its parent scope. Planning and
 * placement are pure; the confirmation is shown first, then both are rebuilt
 * from the still-current page state and one whole-document PUT commits the
 * result. Cancellation, stale state, rejection or failure changes neither the
 * graph, selection, previews, layout nor history.
 */
async function releaseSubgraph(name) {
  const target = typeof name === "string" ? name : "";
  if (!state.doc || !target) {
    return false;
  }
  if (state.releasePending || anyDialogOpen() || canvasGestureActive() || paletteBodyPress) {
    return false;
  }
  if (documentBusy()) {
    renderErrors([issue("", busyMessage())]);
    return false;
  }
  const path = [...state.path];
  const undoBefore = undoSnapshot();
  const undoEpoch = state.history.epoch;
  const version = state.docVersion;
  const blockedReason = releaseReasonFor(target);
  if (blockedReason) {
    renderErrors([issue("", blockedReason)]);
    return false;
  }
  let plan = null;
  try {
    plan = planReleaseSubgraph(state.doc, path, target, { bindings: state.bindings, drafts: state.drafts });
  } catch (error) {
    renderErrors([issue("", "无法释放子图: " + messageOf(error))]);
    return false;
  }
  let confirmed = false;
  try {
    confirmed = await confirmRelease({ name: target, plan });
  } catch {
    confirmed = false;
  }
  if (!confirmed) return false;
  // A save or concurrent mutation may have started while the dialog was open.
  if (documentBusy()) {
    renderErrors([issue("", busyMessage())]);
    return false;
  }
  // The dialog is modal but the document can still be replaced by a load or a
  // concurrent boundary. Reject stale state before building anything again.
  if (!state.doc || !samePath(state.path, path)
      || state.docVersion !== version || state.history.epoch !== undoEpoch) {
    renderErrors([issue("", "子图状态已变化，请重新选择后再释放")]);
    return false;
  }
  if (anyDialogOpen() || canvasGestureActive() || paletteBodyPress) {
    return false;
  }
  const nextReason = releaseReasonFor(target);
  if (nextReason) {
    renderErrors([issue("", nextReason)]);
    return false;
  }
  let placement = null;
  let migratedOriginHints = null;
  try {
    plan = planReleaseSubgraph(state.doc, path, target, { bindings: state.bindings, drafts: state.drafts });
    placement = releasePlacement(plan, {
      doc: state.doc,
      path,
      name: target,
      positions: state.positions,
      edgeStyles: state.edgeStyles,
      bindings: state.bindings,
      scopeShapes: previewScopeTables(),
    });
    // Compute the hint migration before the PUT. Only an accepted reply that
    // is still current adopts this fresh Map; cancel, rejection, throw or a
    // stale reply leaves state.originHints untouched. The existing undo
    // snapshot captures the before/after Maps, so undo/redo need no new path.
    migratedOriginHints = releaseOriginHints(plan, {
      path,
      name: target,
      originHints: state.originHints,
    });
  } catch (error) {
    renderErrors([issue("", "无法释放子图: " + messageOf(error))]);
    return false;
  }
  // Lock scope navigation for the whole PUT flight: a double-click, breadcrumb,
  // Esc or canvas navigation must not change state.path, docVersion or epoch
  // and make this function drop a server-accepted reply. Clearing happens in
  // finally after adoption (or after a failure left everything untouched).
  state.releasePending = true;
  try {
    // Explicit drafts keep the copy contract intact and strip only local draft
    // nodes before the one release PUT. The reply is merged over the local doc.
    const payload = await putModel(() => withoutDrafts(plan.doc, state.drafts), "release");
    if (!accepted(payload)) {
      renderErrors(payloadErrors(payload, "无法释放子图"));
      return false;
    }
    if (!samePath(state.path, path) || state.docVersion !== version
        || state.history.epoch !== undoEpoch) {
      renderErrors([issue("", "释放期间状态已变化，本次释放未应用，请刷新后重试")]);
      return false;
    }
    adoptShapes(payload);
    // The reply is the server document; unrelated local drafts stay merged in
    // exactly as before. No draft under the released subtree can reach here.
    state.doc = withDrafts(payload.doc, state.doc);
    state.docVersion += 1;
    state.positions = new Map(placement.positions);
    state.edgeStyles = new Map(placement.edgeStyles);
    state.originHints = new Map(migratedOriginHints);
    // The released shell and every expansion key below it disappear with the
    // preview; nested keys never remain as stale full paths.
    state.expandedSubgraphs = computePreviewExpanded(
      state.expandedSubgraphs, state.doc, [...path, target], "close",
    );
    renderErrors([]);
    renderLayoutStatus();
    setSelection(normalizeSelection(plan.items), "action");
    recordUndo("释放子图", undoBefore, path, undoEpoch);
    return true;
  } catch (error) {
    renderErrors([issue("", "无法释放子图: " + messageOf(error))]);
    return false;
  } finally {
    state.releasePending = false;
    renderSubgraphActions();
  }
}

/** Whether a pointer target is blank canvas, not a node, mark or wire. */
function isBlankCanvasTarget(target) {
  return target instanceof Element
    && els.canvas.contains(target)
    && target.closest(".node, .variable, .port, .port-hit, .subgraph-port, .edge, .edge-arrow, .edge-hit, [data-edge-handle], .edge-toolbar, .edge-menu, .edge-net-trunks, .edge-net-issues, .edge-net-badge, .edge-net-branches, .edge-net-conflicts") === null;
}

/** Normalize two SVG points into an axis-aligned rectangle. */
function normalizedRect(start, end) {
  return {
    x: Math.min(start.x, end.x),
    y: Math.min(start.y, end.y),
    w: Math.abs(end.x - start.x),
    h: Math.abs(end.y - start.y),
  };
}

/**
 * Blank-canvas pointerdown: a press only becomes a marquee once it moves past
 * MARQUEE_THRESHOLD, so a plain click stays a click. Node, variable, port and
 * wire presses keep their own gestures; a busy mutation or wire drag wins.
 */
function startMarquee(event) {
  if (event.button !== 0 || event.defaultPrevented) {
    return;
  }
  if (!state.doc || state.wireDrag || state.pointerDrag || state.marqueeDrag || state.panDrag
      || state.releasePending) {
    return;
  }
  // A locked read-only scope still allows a plain blank click to close its
  // details context; a blank drag there must not marquee-select or edit.
  if (documentBusy() || (editBlocked() && !isLockedView())) {
    return;
  }
  if (!isBlankCanvasTarget(event.target)) {
    return;
  }
  if (!insideCanvasClient(event.clientX, event.clientY)) {
    return;
  }
  state.ignoreClick = false;
  const start = svgPoint(event);
  state.marqueeDrag = {
    startClient: { x: event.clientX, y: event.clientY },
    start,
    current: { x: start.x, y: start.y },
    active: false,
    rect: null,
    threshold: MARQUEE_THRESHOLD,
    locked: Boolean(isLockedView()),
  };
  window.addEventListener("pointermove", onMarqueeMove);
  window.addEventListener("pointerup", onMarqueeEnd);
  window.addEventListener("pointercancel", onMarqueeCancel);
  window.addEventListener("blur", onMarqueeCancel);
}

function updateMarqueeRect(drag) {
  if (!drag.rect) {
    return;
  }
  const rect = normalizedRect(drag.start, drag.current);
  drag.rect.setAttribute("x", String(round(rect.x)));
  drag.rect.setAttribute("y", String(round(rect.y)));
  drag.rect.setAttribute("width", String(round(rect.w)));
  drag.rect.setAttribute("height", String(round(rect.h)));
}

function onMarqueeMove(event) {
  const drag = state.marqueeDrag;
  if (!drag) {
    return;
  }
  if (!drag.active) {
    const dx = event.clientX - drag.startClient.x;
    const dy = event.clientY - drag.startClient.y;
    if (Math.hypot(dx, dy) <= (drag.threshold ?? MARQUEE_THRESHOLD)) {
      return;
    }
    drag.active = true;
    if (drag.locked) {
      return;
    }
    setSelection(emptySelection(), "marquee");
    drag.rect = svgEl("rect", { class: "marquee", x: 0, y: 0, width: 0, height: 0 });
    svg.append(drag.rect);
  }
  drag.current = svgPoint(event);
  updateMarqueeRect(drag);
}

function onMarqueeEnd(event) {
  const drag = state.marqueeDrag;
  if (!drag) {
    return;
  }
  detachMarqueeListeners();
  state.marqueeDrag = null;
  if (drag.rect) {
    drag.rect.remove();
  }
  if (!drag.active) {
    // A press that never moved is a plain blank click; a busy mutation is
    // never interrupted by it.
    if (event.type === "pointerup" && !documentBusy() && isBlankCanvasTarget(event.target)) {
      setSelection([], "blank");
    }
    return;
  }
  if (drag.locked) {
    return;
  }
  if (!state.doc) {
    setSelection([], "marquee");
    return;
  }
  drag.current = svgPoint(event);
  const rect = normalizedRect(drag.start, drag.current);
  let layout = null;
  try {
    layout = effectiveLayout();
  } catch {
    layout = null;
  }
  if (!layout) {
    setSelection([], "marquee");
    return;
  }
  setSelection(itemsInRect(layout, rect, state.path), "marquee");
}

function onMarqueeCancel() {
  cancelMarqueeDrag();
}

function detachMarqueeListeners() {
  window.removeEventListener("pointermove", onMarqueeMove);
  window.removeEventListener("pointerup", onMarqueeEnd);
  window.removeEventListener("pointercancel", onMarqueeCancel);
  window.removeEventListener("blur", onMarqueeCancel);
}

/** Cancel an in-progress marquee; an already active drag also clears its selection. */
function cancelMarqueeDrag() {
  const drag = state.marqueeDrag;
  detachMarqueeListeners();
  if (!drag) {
    return;
  }
  state.marqueeDrag = null;
  if (drag.rect) {
    drag.rect.remove();
  }
}

// --- view-only arrange ----------------------------------------------------

/** Whether any manual position belongs to the current scope. */
function hasScopePositions(positions) {
  if (!(positions instanceof Map)) {
    return false;
  }
  for (const key of positions.keys()) {
    let segments;
    try {
      segments = JSON.parse(key);
    } catch {
      continue;
    }
    if (!Array.isArray(segments) || segments.length < 2) {
      continue;
    }
    const kind = segments[segments.length - 2];
    if (kind !== "module" && kind !== "subgraph" && kind !== "variable") {
      continue;
    }
    if (samePath(segments.slice(0, -2), state.path)) {
      return true;
    }
  }
  return false;
}

/** Chinese reason shown on #arrange while a save/write is in flight. */
function arrangeBusyReason() {
  return state.saving
    ? "正在保存模型，暂时不能自动整理"
    : "正在同步修改，暂时不能自动整理";
}

/** Enable #arrange only when this scope has manual offsets and nothing is busy. */
function renderArrangeButton() {
  if (!els.arrange) {
    return;
  }
  const busy = documentBusy();
  const canArrange = Boolean(state.doc) && hasScopePositions(state.positions);
  els.arrange.disabled = !canArrange || busy;
  els.arrange.title = !state.doc
    ? "模型尚未加载"
    : busy
      ? arrangeBusyReason()
      : canArrange
        ? "清除当前作用域的手动位置，恢复自动整理（不保存到模型）"
        : "当前作用域没有手动位置，无需整理";
}

/**
 * Clear only this scope's manual positions and reset the frame. This is a
 * view-only action: no document change, no PUT, selection kept, and a locked
 * read-only view still allows arranging (only busy blocks it).
 */
function arrangeScope() {
  if (!state.doc || state.pointerDrag) {
    return;
  }
  if (documentBusy()) {
    renderErrors([issue("", arrangeBusyReason())]);
    renderArrangeButton();
    return;
  }
  // editBlocked() adds the locked-view guard for edits; arranging is not an
  // edit, so only its non-lock part may stop us here.
  if (editBlocked() && !isLockedView()) {
    return;
  }
  const undoBefore = undoSnapshot();
  const undoEpoch = state.history.epoch;
  const undoPath = [...state.path];
  state.positions = clearScopePositions(state.positions, state.path);
  state.frame = null;
  render();
  els.canvas.scrollLeft = 0;
  els.canvas.scrollTop = 0;
  recordUndo("自动整理", undoBefore, undoPath, undoEpoch);
}

// --- pointer gestures: move and Ctrl/Cmd copy -----------------------------

/** Port hotspots, derived subgraph ports and upgrade hints keep their own clicks. */
function isPointerDragExcluded(target) {
  return target instanceof Element && target.closest(
    ".port-group, .port, .port-hit, .port-add, .node-upgrade-hint, .subgraph-port, .sg-toggle",
  ) !== null;
}

/** Record a node / Ctrl-variable press; it becomes a drag only past the threshold. */
function startItemDrag(event, item) {
  state.ignoreClick = false;
  if (!state.doc || state.wireDrag || state.pointerDrag || state.marqueeDrag || state.panDrag) {
    return;
  }
  const startPoint = canvasPointFromClient(event.clientX, event.clientY);
  if (!startPoint || !item || typeof item.name !== "string") {
    return;
  }
  state.pointerDrag = {
    kind: null,
    active: false,
    copy: Boolean(event.ctrlKey || event.metaKey),
    item: { kind: item.kind, path: [...state.path], name: item.name },
    undoBefore: undoSnapshot(),
    undoEpoch: state.history.epoch,
    startClient: { x: event.clientX, y: event.clientY },
    startPoint,
    currentPoint: startPoint,
    startPositions: new Map(state.positions),
    startSelection: normalizeSelection(state.selection),
    startDetailsOpen: state.detailsOpen === true,
    selectionChanged: false,
    startLayout: null,
    items: [],
    ghost: null,
  };
  window.addEventListener("pointermove", onPointerDragMove);
  window.addEventListener("pointerup", onPointerDragEnd);
  window.addEventListener("pointercancel", onPointerDragCancel);
  window.addEventListener("blur", onPointerDragCancel);
}

/**
 * The press crossed the 5px threshold. Blocked edits get a visible Chinese
 * reason; otherwise a plain drag selects (when needed) and moves the whole
 * selection, while Ctrl/Cmd starts a copy ghost without touching the document.
 */
function startPointerDrag(event, drag) {
  if (editBlocked()) {
    renderErrors([issue("", isLockedView() ? "锁定视图只读，不能移动或复制节点" : busyMessage())]);
    cancelPointerDrag();
    return false;
  }
  if (!state.doc) {
    cancelPointerDrag();
    return false;
  }
  // A pending arrow preview paints transforms relative to the pre-nudge DOM.
  // Settle it from state.positions before reading the layout/content box, or
  // previewMovedGroups would overwrite the nudge transform from another
  // origin and the dragged node would jump.
  finishNudgePreview();
  drag.copy = Boolean(drag.copy || event.ctrlKey || event.metaKey);
  drag.startLayout = effectiveLayout();
  // Visual maths (ghost, guides, content box) and mouse-moved landing use the
  // previewed positions; copies still write their destination from the raw layout.
  drag.writeLayout = positionedLayout();
  if (!drag.startLayout) {
    cancelPointerDrag();
    return false;
  }
  drag.startPoint = canvasPointFromClient(drag.startClient.x, drag.startClient.y) || drag.startPoint;
  drag.currentPoint = drag.startPoint;
  drag.startContent = graphContentBox();
  drag.startFrame = state.frame ? { ...state.frame } : null;
  drag.startScroll = { left: els.canvas.scrollLeft, top: els.canvas.scrollTop };
  if (drag.copy) {
    drag.items = itemInSelection(state.selection, drag.item)
      ? normalizeSelection(state.selection)
      : singleSelection(drag.item);
    return startCopyGesture(drag, event);
  }
  if (!itemInSelection(state.selection, drag.item)) {
    drag.selectionChanged = true;
    // Select for the preview, but keep an originally closed details panel
    // closed until pointerup so its 304px never clips the dragged node mid-drag.
    setSelection([drag.item], "drag");
  }
  drag.kind = "move";
  drag.items = normalizeSelection(state.selection);
  rememberFront(drag.items);
  orderGraphLayers();
  svg.classList.add("moving");
  return true;
}

/** Start the copy shadow: the plan/PUT only happen on pointerup. */
function startCopyGesture(drag, event) {
  void event;
  if (editBlocked()) {
    renderErrors([issue("", isLockedView() ? "锁定视图只读，不能复制节点" : busyMessage())]);
    cancelPointerDrag();
    return false;
  }
  drag.kind = "copy";
  if (!Array.isArray(drag.items) || drag.items.length === 0) {
    cancelPointerDrag();
    return false;
  }
  const ghost = copyDragGhost(drag);
  if (!ghost) {
    cancelPointerDrag();
    return false;
  }
  drag.ghost = ghost;
  svg.classList.add("copying");
  return true;
}

/** Build the translucent outlines that follow the pointer during a copy drag. */
function copyDragGhost(drag) {
  if (!drag || !drag.startLayout) {
    return null;
  }
  const ghost = svgEl("g", { class: "drag-ghost", "aria-hidden": "true" });
  for (const item of drag.items || []) {
    const entry = layoutEntryFor(drag.startLayout, item);
    if (!entry) {
      continue;
    }
    const radius = item.kind === "variable" ? 15 : item.kind === "subgraph" ? 14 : 11;
    ghost.append(svgEl("rect", {
      class: "drag-ghost-box",
      x: round(entry.x),
      y: round(entry.y),
      width: round(entry.w),
      height: round(entry.h),
      rx: radius,
      ry: radius,
    }));
    ghost.append(svgText(item.name, {
      class: "drag-ghost-label",
      x: round(entry.x + entry.w / 2),
      y: round(entry.y + entry.h / 2 + 4),
      "text-anchor": "middle",
    }));
  }
  if (ghost.childElementCount === 0) {
    return null;
  }
  svg.append(ghost);
  return ghost;
}

/** Translate the dragged groups in place; never rebuild the SVG between pointerdown/up. */
function previewMovedGroups(drag, dx, dy) {
  for (const item of drag.items || []) {
    const group = findGraphGroup(item);
    if (group) {
      group.setAttribute("transform", `translate(${round(dx)} ${round(dy)})`);
    }
  }
}

/** Remove the temporary move preview transform from the dragged groups. */
function clearMovedPreview(drag) {
  for (const item of drag.items || []) {
    const group = findGraphGroup(item);
    if (group) {
      group.removeAttribute("transform");
    }
  }
}

/**
 * Start layout a mouse move commits from: the visible preview positions, so a
 * box that an expanded card pushed aside lands where the pointer dropped it
 * (visible start + delta). Ordinary drags match the raw layout; keyboard nudges
 * and copy drags never call this and keep using the raw layout.
 */
function moveCommitLayout(drag) {
  return drag.startLayout || drag.writeLayout;
}

/** Approximate content bounds with the dragged boxes moved by dx/dy. */
function movedContentBox(drag, dx, dy) {
  const start = drag.startContent;
  let box = start ? { ...start } : null;
  for (const item of drag.items || []) {
    const entry = layoutEntryFor(drag.startLayout, item);
    if (!entry) {
      continue;
    }
    const left = entry.x + dx;
    const top = entry.y + dy;
    const right = left + entry.w;
    const bottom = top + entry.h;
    if (!box) {
      box = { left, top, right, bottom };
    } else {
      box.left = Math.min(box.left, left);
      box.top = Math.min(box.top, top);
      box.right = Math.max(box.right, right);
      box.bottom = Math.max(box.bottom, bottom);
    }
  }
  return box;
}

/** Move the ghost or recompute the selection's manual positions on every move. */
function syncPointerDrag(event, providedPoint) {
  const drag = state.pointerDrag;
  if (!drag || !drag.active) {
    return;
  }
  const point = providedPoint ?? canvasPointFromClient(event.clientX, event.clientY);
  if (point) {
    drag.currentPoint = point;
  }
  let dx = drag.currentPoint.x - drag.startPoint.x;
  let dy = drag.currentPoint.y - drag.startPoint.y;
  if (drag.kind === "move" && alignment) {
    // Smart guides only apply to moves; Ctrl/Cmd copy drags stay raw.
    const snapped = alignment.snap({
      layout: drag.startLayout,
      items: drag.items,
      dx,
      dy,
      altKey: Boolean(event && event.altKey),
    });
    if (snapped && Number.isFinite(snapped.dx) && Number.isFinite(snapped.dy)) {
      dx = snapped.dx;
      dy = snapped.dy;
    }
  }
  if (drag.kind === "copy") {
    if (drag.ghost) {
      drag.ghost.setAttribute("transform", `translate(${round(dx)} ${round(dy)})`);
    }
    return;
  }
  if (drag.kind === "move") {
    state.positions = withMovedItems(
      drag.startPositions,
      state.path,
      drag.items,
      moveCommitLayout(drag),
      dx,
      dy,
    );
    previewMovedGroups(drag, dx, dy);
    applyFrame(state.frame, movedContentBox(drag, dx, dy), {
      world: drag.currentPoint,
      clientX: event.clientX,
      clientY: event.clientY,
    });
  }
}

function onPointerDragMove(event) {
  const drag = state.pointerDrag;
  if (!drag) {
    return;
  }
  if (!drag.active) {
    const dx = event.clientX - drag.startClient.x;
    const dy = event.clientY - drag.startClient.y;
    if (Math.hypot(dx, dy) <= POINTER_DRAG_THRESHOLD) {
      return;
    }
    drag.active = true;
    if (!startPointerDrag(event, drag)) {
      return;
    }
  }
  const movePoint = canvasPointFromClient(event.clientX, event.clientY);
  syncPointerDrag(event, movePoint);
}

function onPointerDragEnd(event) {
  const drag = state.pointerDrag;
  if (!drag) {
    return;
  }
  detachPointerListeners();
  state.pointerDrag = null;
  if (drag.ghost) {
    drag.ghost.remove();
  }
  svg.classList.remove("moving", "copying");
  if (!drag.active) {
    // A press that never moved is an ordinary click; let the click handler decide.
    if (alignment) alignment.clear();
    return;
  }
  state.ignoreClick = true;
  const point = canvasPointFromClient(event.clientX, event.clientY) || drag.currentPoint;
  if (drag.kind === "copy") {
    if (alignment) alignment.clear();
    finishCopyDrag(drag, point);
    return;
  }
  if (drag.kind === "move" && point) {
    drag.currentPoint = point;
    let dx = point.x - drag.startPoint.x;
    let dy = point.y - drag.startPoint.y;
    if (alignment) {
      const snapped = alignment.snap({
        layout: drag.startLayout,
        items: drag.items,
        dx,
        dy,
        altKey: Boolean(event && event.altKey),
      });
      if (snapped && Number.isFinite(snapped.dx) && Number.isFinite(snapped.dy)) {
        dx = snapped.dx;
        dy = snapped.dy;
      }
    }
    state.positions = withMovedItems(
      drag.startPositions,
      state.path,
      drag.items,
      moveCommitLayout(drag),
      dx,
      dy,
    );
    if (alignment) alignment.clear();
    clearMovedPreview(drag);
    render();
    // Opening the previously closed panel (and its busy area) waits until the
    // preview is gone; reveal then scrolls minimally if the node is clipped.
    if (drag.selectionChanged && !state.detailsOpen && state.selection.length > 0) {
      setDetailsOpen(true);
    } else {
      revealSelectionIfClipped();
    }
    recordUndo("移动", drag.undoBefore, drag.item.path, drag.undoEpoch);
  }
}

function onPointerDragCancel() {
  cancelPointerDrag();
}

function detachPointerListeners() {
  window.removeEventListener("pointermove", onPointerDragMove);
  window.removeEventListener("pointerup", onPointerDragEnd);
  window.removeEventListener("pointercancel", onPointerDragCancel);
  window.removeEventListener("blur", onPointerDragCancel);
}

/** Abort a pending or active drag: restore start positions and write nothing. */
function cancelPointerDrag() {
  if (alignment) alignment.clear();
  const drag = state.pointerDrag;
  detachPointerListeners();
  state.pointerDrag = null;
  svg.classList.remove("moving", "copying");
  if (!drag) {
    return;
  }
  if (drag.ghost) {
    drag.ghost.remove();
  }
  state.ignoreClick = true;
  if (drag.active) {
    state.positions = new Map(drag.startPositions);
    clearMovedPreview(drag);
    if (drag.kind === "move" && drag.startFrame) {
      state.frame = { ...drag.startFrame };
      setFrameView(state.frame);
      if (drag.startScroll) {
        els.canvas.scrollLeft = drag.startScroll.left;
        els.canvas.scrollTop = drag.startScroll.top;
      }
    }
    if (drag.selectionChanged) {
      applySelectionState(drag.startSelection, "restore");
      state.detailsOpen = drag.startDetailsOpen === true;
    }
    render();
  }
}

/** Compute the copy plan on pointerup and apply it at the real world drop delta. */
async function finishCopyDrag(drag, point) {
  const dx = point ? point.x - drag.startPoint.x : 0;
  const dy = point ? point.y - drag.startPoint.y : 0;
  const items = normalizeSelection(drag.items);
  const plan = buildCopyPlan(items);
  if (!plan.ok) {
    renderErrors(appIssues(plan, "无法复制选中项"));
    return;
  }
  const positions = copyDestinationPositions(items, plan, dx, dy, drag.writeLayout || drag.startLayout);
  const result = await applyCopyPlan(plan, positions);
  if (result.ok) {
    renderErrors([]);
  }
}

// --- in-page clipboard actions and copy plans -----------------------------

/** Turn pure-module issues into the shell's located `{path, message}` errors. */
function appIssues(result, fallback) {
  const raw = result && Array.isArray(result.issues) ? result.issues : [];
  if (raw.length === 0) {
    return [issue("", fallback)];
  }
  return raw.map((entry) => issue(
    entry && typeof entry.path === "string" ? entry.path : "",
    entry && typeof entry.message === "string" ? entry.message : fallback,
  ));
}

/** Ctrl/Cmd+C: snapshot the current selection into the page-only clipboard. */
function copySelectionKey() {
  if (!state.doc || state.pointerDrag) {
    return { ok: false, issues: [issue("", "当前状态不能复制")] };
  }
  if (editBlocked()) {
    const errors = [issue("", isLockedView() ? "锁定视图只读，不能复制" : "正在同步修改，暂时不能复制")];
    renderErrors(errors);
    return { ok: false, issues: errors };
  }
  if (state.selection.length === 0) {
    const errors = [issue("", "没有可复制的选中项")];
    renderErrors(errors);
    return { ok: false, issues: errors };
  }
  const result = captureClipboard(
    state.doc,
    state.path,
    normalizeSelection(state.selection),
    state.drafts,
    state.bindings,
    currentScopeShapes(),
  );
  if (!result.ok) {
    const errors = appIssues(result, "无法复制选中项");
    renderErrors(errors);
    return { ok: false, issues: errors };
  }
  state.clipboard = { snapshot: result.clipboard, step: 0 };
  renderErrors([]);
  return { ok: true, issues: [] };
}

/** Ctrl/Cmd+V plan from the stored snapshot (the original items may be gone). */
function pasteFromClipboardPlan(names = {}) {
  if (!state.doc || !state.clipboard || !state.clipboard.snapshot) {
    return {
      ok: false,
      issues: [{ code: "copy-empty", message: "页面剪贴板为空：先选中项目并按 Ctrl+C 复制" }],
    };
  }
  return pasteClipboard(state.doc, state.path, state.clipboard.snapshot, state.drafts, names);
}

/** Capture the current selection and immediately plan a paste from that snapshot. */
function buildCopyPlan(items, names = {}) {
  if (!state.doc) {
    return { ok: false, issues: [{ code: "copy-invalid", message: "模型尚未加载，不能复制" }] };
  }
  const selected = normalizeSelection(items);
  const captured = captureClipboard(state.doc, state.path, selected, state.drafts, state.bindings, currentScopeShapes());
  if (!captured.ok) {
    return captured;
  }
  return pasteClipboard(state.doc, state.path, captured.clipboard, state.drafts, names);
}

/**
 * New-item absolute positions: match the source selection to the plan's new
 * selection in order, take each source's current (override-applied) start
 * position and add `dx`/`dy`. Missing sources (for example a deleted original
 * during clipboard paste) stay on the automatic layout.
 */
function copyDestinationPositions(sourceItems, plan, dx, dy, baseLayout = null) {
  let next = new Map(state.positions);
  if (!plan || !plan.ok) {
    return next;
  }
  const layout = baseLayout || positionedLayout();
  if (!layout) {
    return next;
  }
  const sources = normalizeSelection(sourceItems);
  const targets = Array.isArray(plan.selection) ? plan.selection : [];
  const count = Math.min(sources.length, targets.length);
  const placed = new Set();
  for (let index = 0; index < count; index += 1) {
    const target = targets[index];
    const entry = layoutEntryFor(layout, sources[index]);
    if (!target || !entry || typeof target.name !== "string") {
      continue;
    }
    const key = positionKey(state.path, target.kind, target.name);
    next.set(key, {
      x: entry.x + dx,
      y: entry.y + dy,
    });
    placed.add(key);
  }
  // Implicitly copied output variables (and any other new variable declared
  // by this plan) follow the same world delta from their source variable's
  // effective position. Shared inputs and old variables are not in the map,
  // and targets placed above are skipped so nothing moves twice.
  next = offsetVariablePositions(
    next, state.path, layout, plan.variableMap, dx, dy, placed,
  );
  return next;
}

/** Ctrl/Cmd+V: paste the stored snapshot with a 24px cascade per success. */
function pasteClipboardAt(names = {}) {
  if (!state.doc || state.pointerDrag) {
    return Promise.resolve({ ok: false, issues: [issue("", "当前状态不能粘贴")] });
  }
  if (editBlocked()) {
    const errors = [issue("", isLockedView() ? "锁定视图只读，不能粘贴" : "正在同步修改，暂时不能粘贴")];
    renderErrors(errors);
    return Promise.resolve({ ok: false, issues: errors });
  }
  const clipboard = state.clipboard;
  if (!clipboard || !clipboard.snapshot) {
    const errors = [issue("", "页面剪贴板为空：先选中项目并按 Ctrl+C 复制")];
    renderErrors(errors);
    return Promise.resolve({ ok: false, issues: errors });
  }
  const sourceItems = clipboard.snapshot.selection.map((item) => ({
    kind: item.kind,
    path: [...state.path],
    name: item.name,
  }));
  const plan = pasteFromClipboardPlan(names);
  if (!plan.ok) {
    const errors = appIssues(plan, "无法粘贴");
    renderErrors(errors);
    return Promise.resolve({ ok: false, issues: errors });
  }
  const nextStep = clipboard.step + 1;
  const offset = 24 * nextStep;
  const positions = copyDestinationPositions(sourceItems, plan, offset, offset);
  return applyCopyPlan(plan, positions).then((result) => {
    if (result.ok) {
      clipboard.step = nextStep;
      if (state.clipboard === clipboard) {
        state.clipboard.step = nextStep;
      }
    }
    return result;
  });
}

/**
 * Apply a copy plan as one transaction. A server-needed plan sends exactly one
 * whole-document PUT (drafts stripped) and adopts the reply plus local draft
 * copies, origins, positions and the new selection; a draft-only plan adopts
 * locally without a PUT or dirty marker. Any rejection, throw or stale reply
 * restores doc, drafts, docVersion, positions, originHints and selection.
 */
async function applyCopyPlan(plan, positions = new Map(), label = "复制或粘贴") {
  if (!plan || plan.ok !== true) {
    const issues = appIssues(plan, "无法复制选中项");
    renderErrors(issues);
    return { ok: false, issues };
  }
  if (editBlocked() || state.pointerDrag) {
    const issues = [issue("", isLockedView() ? "锁定视图只读，不能复制或粘贴" : "正在同步修改，暂时不能复制或粘贴")];
    renderErrors(issues);
    return { ok: false, issues };
  }
  const undoBefore = undoSnapshot();
  const undoEpoch = state.history.epoch;
  const undoPath = [...state.path];
  const previous = {
    doc: state.doc,
    drafts: new Set(state.drafts),
    docVersion: state.docVersion,
    positions: new Map(state.positions),
    originHints: new Map(state.originHints),
    selection: normalizeSelection(state.selection),
  };
  // Snapshot existing coordinates before the document grows, so adding the
  // copies never makes existing nodes (or a user-placed source) jump.
  const pinnedPositions = pinCurrentScopePositions();
  const restore = (issues) => {
    state.doc = previous.doc;
    state.drafts = new Set(previous.drafts);
    state.docVersion = previous.docVersion;
    state.positions = new Map(previous.positions);
    state.originHints = new Map(previous.originHints);
    applySelectionState(previous.selection, "restore");
    renderErrors(issues);
    render();
  };
  const version = state.docVersion;
  try {
    let payload = null;
    if (plan.needsPut) {
      payload = await putModel(() => withoutDrafts(plan.doc, plan.drafts), "copy");
      if (!accepted(payload)) {
        const issues = payloadErrors(payload, "无法复制选中项");
        restore(issues);
        return { ok: false, issues };
      }
      if (state.docVersion !== version) {
        const issues = [issue("", "复制期间文档已被其他操作修改，本次复制已取消")];
        restore(issues);
        return { ok: false, payload, issues };
      }
      adoptShapes(payload);
      state.drafts = new Set(plan.drafts);
      state.doc = withDrafts(payload.doc, plan.doc);
      state.docVersion += 1;
    } else {
      state.drafts = new Set(plan.drafts);
      state.doc = plan.doc;
    }
    for (const origin of plan.origins || []) {
      const hint = originHintFrom(origin, libraryModules(), origin.moduleName || origin.name || "来源模块");
      if (hint) {
        state.originHints.set(originKey(origin.path || [], origin.name), hint);
      }
    }
    const merged = new Map(state.positions);
    for (const [key, value] of pinnedPositions) {
      merged.set(key, value);
    }
    for (const [key, value] of positions instanceof Map ? positions : []) {
      merged.set(key, value);
    }
    state.positions = merged;
    setSelection(plan.selection, "action");
    renderErrors([]);
    recordUndo(label, undoBefore, undoPath, undoEpoch);
    return { ok: true, payload, issues: [] };
  } catch (error) {
    const issues = [issue("", `无法复制选中项: ${messageOf(error)}`)];
    restore(issues);
    return { ok: false, issues };
  }
}

// --- editing --------------------------------------------------------------

/** Copy the document so a rejected edit never mutates the displayed state. */
function cloneDoc(doc) {
  return JSON.parse(JSON.stringify(doc));
}

function draftKey(path, name) {
  return JSON.stringify([...path, name]);
}

function isDraft(path, name) {
  return state.drafts.has(draftKey(path, name));
}

/** Drop the manual positions owned by a deleted item and its nested scopes. */
function forgetPositionsForDelete(path, name, kind) {
  state.positions = prunePositionsForDelete(state.positions, path, name, kind);
}

function draftRefsFrom(keys) {
  return [...keys].map((key) => {
    const segments = JSON.parse(key);
    return { path: segments.slice(0, -1), name: segments[segments.length - 1] };
  });
}

/** A snapshot of the local document and the draft set at one moment (R7). */
function snapshotLocal() {
  return { doc: cloneDoc(state.doc), drafts: new Set(state.drafts) };
}

/** Put the current draft modules back into a server document (R7 re-merge). */
function withDrafts(doc, local) {
  return withModules(doc, local, draftRefsFrom(state.drafts));
}

/**
 * Restore non-draft content from a snapshot while keeping the current local
 * drafts, including drafts created or removed after the snapshot was taken.
 */
function restoreLocal(snapshot, local) {
  const base = withoutModules(snapshot.doc, draftRefsFrom(snapshot.drafts));
  return withModules(base, local, draftRefsFrom(state.drafts));
}

/** The PUT body: the local document without draft nodes (R7). */
function withoutDrafts(doc, drafts = state.drafts) {
  return withoutModules(doc, draftRefsFrom(drafts));
}

/** Whether the server accepted a PUT reply and returned a document. */
function accepted(payload) {
  return Boolean(payload && payload.ok === true && payload.doc);
}

/**
 * Send one whole-document PUT. Requests run one after another so two replies
 * can never cross (R9), and the body is built inside the chain from the state
 * current at send time, never from a body snapshot taken earlier.
 */
function putModel(makeBody, kind) {
  if (state.catalogRefreshing === true) {
    return Promise.resolve({ ok: false, errors: [issue("", "正在刷新算子与组合模块，请稍候")] });
  }
  if (state.portStage && !(kind === "port-stage" && state.portStageSubmitting)) {
    return Promise.resolve({ ok: false, errors: [issue("", portStageBlockedMessage())] });
  }
  const run = state.putChain.then(async () => {
    state.putInFlight += 1;
    state.putKind = kind;
    renderBusy();
    try {
      const payload = await fetchJson("/api/model", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(makeBody()),
      });
      if (accepted(payload)) {
        markServerChanged();
      }
      return payload;
    } finally {
      state.putInFlight -= 1;
      if (state.putInFlight === 0) {
        state.putKind = null;
      }
      renderBusy();
    }
  });
  state.putChain = run.then(() => undefined, () => undefined);
  return run;
}

/**
 * Serialised JSON POST for versioned subgraph actions. Shares the mutation
 * chain and in-flight/kind state with putModel so document mutations never
 * cross, and always sends the bounded JSON body plus the request header.
 */
function postAction(url, body, kind) {
  if (state.catalogRefreshing === true) {
    return Promise.resolve({ ok: false, errors: [issue("", "正在刷新算子与组合模块，请稍候")] });
  }
  if (state.portStage) {
    return Promise.resolve({ ok: false, errors: [issue("", portStageBlockedMessage())] });
  }
  const run = state.putChain.then(async () => {
    state.putInFlight += 1;
    state.putKind = kind;
    renderBusy();
    try {
      return await fetchJson(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-VariAI-Request": "1" },
        body: JSON.stringify(body || {}),
      });
    } finally {
      state.putInFlight -= 1;
      if (state.putInFlight === 0) {
        state.putKind = null;
      }
      renderBusy();
    }
  });
  state.putChain = run.then(() => undefined, () => undefined);
  return run;
}

// --- bounded undo -----------------------------------------------------------

/** Whole-graph snapshot of the undo-relevant page state (never selection/view). */
function undoSnapshot() {
  return captureSnapshot({
    doc: state.doc,
    drafts: state.drafts,
    positions: state.positions,
    originHints: state.originHints,
    bindings: state.bindings,
    edgeStyles: state.edgeStyles,
  });
}

/**
 * Record one completed mutation as a single undo step. `before` is the snapshot
 * taken before the first state change; `startEpoch` drops the push when a hard
 * boundary reset happened while an async mutation was in flight. No net change
 * or a changed epoch pushes nothing. When `coalesce` is supplied (a held-key
 * nudge burst), the step joins only an adjacent entry with the identical
 * coalesce identity; elapsed time is deliberately never part of the test.
 */
function recordUndo(label, before, path, startEpoch, coalesce = null) {
  if (!before || !state.doc) {
    return;
  }
  const epoch = state.history.epoch;
  if (startEpoch !== undefined && startEpoch !== epoch) {
    renderUndo();
    return;
  }
  const after = undoSnapshot();
  if (sameSnapshot(before, after)) {
    return;
  }
  // A normal step passes the scope path array. An AI step may rename or delete
  // the scope it was recorded in, so it passes { beforePath, afterPath }: undo
  // returns to beforePath and redo lands on afterPath, each live in its own doc.
  const paths = path && typeof path === "object" && !Array.isArray(path) ? path : null;
  const entryPath = paths
    ? (Array.isArray(paths.beforePath) ? [...paths.beforePath] : [...state.path])
    : (Array.isArray(path) ? path : [...state.path]);
  const entry = {
    epoch,
    path: entryPath,
    label: label || "修改",
    before,
    after,
  };
  if (paths) {
    if (Array.isArray(paths.beforePath)) entry.beforePath = [...paths.beforePath];
    if (Array.isArray(paths.afterPath)) entry.afterPath = [...paths.afterPath];
  }
  if (coalesce && typeof coalesce === "object") {
    entry.coalesce = coalesce;
    // Zero window: continuity comes from the hold token, never from elapsed
    // time, so two quick independent presses can never merge into one step.
    state.history = pushUndoCoalesced(state.history, entry, { windowMs: 0 });
  } else {
    state.history = pushUndo(state.history, entry);
  }
  renderUndo();
}

/**
 * Record a local draft field edit. Rapid adjacent edits to the same
 * scope/module/field coalesce into one undo step via the pure history helper;
 * the synchronous local document write and later draft promotion are unchanged.
 */
function recordDraftFieldUndo(field, moduleName, before, path, startEpoch) {
  if (!before || !state.doc) {
    return;
  }
  const epoch = state.history.epoch;
  if (startEpoch !== undefined && startEpoch !== epoch) {
    renderUndo();
    return;
  }
  const after = undoSnapshot();
  const entryPath = Array.isArray(path) ? path : [...state.path];
  const entry = {
    epoch,
    path: entryPath,
    label: "编辑草稿参数",
    before,
    after,
    coalesce: { kind: "draft-field", path: entryPath, name: moduleName, field },
    at: Date.now(),
  };
  state.history = pushUndoCoalesced(state.history, entry, { windowMs: FIELD_DEBOUNCE_MS });
  renderUndo();
}

/** Hard external boundary: drop every undo step and bump the epoch. */
function resetUndo() {
  clearArrowHold();
  state.history = resetHistory(state.history);
  renderUndo();
}

/** Sync the undo button with the stack, busy/locked state and top label. */
function renderUndo() {
  const busy = documentBusy();
  const locked = Boolean(isLockedView());
  const button = els.undo;
  const stage = Boolean(state.portStage);
  const undoBusy = busy && !stage;
  if (button) {
    const top = topUndo(state.history);
    button.disabled = !state.doc || undoBusy || locked || !(stage || top);
    const label = stage ? "取消端口暂存" : (top && top.label ? top.label : "");
    const text = label ? `撤销：${label}（Ctrl+Z）` : "撤销（Ctrl+Z）";
    button.title = text;
    button.setAttribute("aria-label", text);
    button.setAttribute("aria-keyshortcuts", "Control+Z");
  }
  const redo = topRedo(state.history);
  if (els.redo) {
    els.redo.disabled = !state.doc || undoBusy || locked || stage || !redo;
    const label = redo && redo.label ? redo.label : "";
    const text = stage
      ? "重做：请先完成或取消端口暂存"
      : label ? `重做：${label}（Ctrl+Shift+Z）` : "重做（Ctrl+Shift+Z）";
    els.redo.title = text;
    els.redo.setAttribute("aria-label", text);
    els.redo.setAttribute("aria-keyshortcuts", "Control+Shift+Z Control+Y");
  }
}

// --- AI live canvas integration --------------------------------------------

/** Convert a keyed layout Map to the plain object sent in an AI snapshot. */
function aiMapToPlain(map) {
  const out = {};
  if (!(map instanceof Map)) {
    return out;
  }
  for (const [key, value] of map) {
    out[key] = cloneDoc(value);
  }
  return out;
}

/** Inverse of aiMapToPlain for the full layout replacement an AI step sends. */
function aiPlainToMap(value) {
  const map = new Map();
  if (value instanceof Map) {
    for (const [key, entry] of value) {
      map.set(key, cloneDoc(entry));
    }
    return map;
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const key of Object.keys(value)) {
      map.set(key, cloneDoc(value[key]));
    }
  }
  return map;
}

/** Whether `path` is `prefix` or a descendant of it. */
function aiPrefixPath(path, prefix) {
  return Array.isArray(path) && Array.isArray(prefix)
    && path.length >= prefix.length
    && prefix.every((segment, index) => path[index] === segment);
}

/** Apply renamed/moved nodes' old->new full paths to a scope path. */
function aiMapPath(path, renames) {
  const source = Array.isArray(path) ? path : [];
  const list = renames && Array.isArray(renames.paths) ? renames.paths : [];
  let best = null;
  for (const rename of list) {
    if (!rename || !Array.isArray(rename.from) || !Array.isArray(rename.to)) {
      continue;
    }
    if (rename.from.length > source.length || !aiPrefixPath(source, rename.from)) {
      continue;
    }
    if (best === null || rename.from.length > best.from.length) {
      best = rename;
    }
  }
  if (best === null) {
    return [...source];
  }
  return [...best.to, ...source.slice(best.from.length)];
}

/** Closest live scope at or above `path` in `doc` (the root as last resort). */
function aiNearestLivePath(doc, path) {
  const source = Array.isArray(path) ? path : [];
  for (let depth = source.length; depth >= 0; depth -= 1) {
    const candidate = source.slice(0, depth);
    try {
      getScope(doc, candidate);
      return candidate;
    } catch {
      /* climb to the closest surviving ancestor */
    }
  }
  return [];
}

/** New variable name when the selected chip follows a renamed declaration. */
function aiRenamedVariableName(doc, itemPath, name, renames) {
  const variables = renames && Array.isArray(renames.variables) ? renames.variables : [];
  for (const entry of variables) {
    if (!entry || entry.name !== name || typeof entry.to !== "string" || entry.to === "") {
      continue;
    }
    const scope = aiMapPath(Array.isArray(entry.scope) ? entry.scope : [], renames);
    if (!aiPrefixPath(itemPath, scope)) {
      continue;
    }
    // A local declaration is the selection's own scope; an inherited rename is
    // followed only while no closer local declaration shadows the new name.
    if (!samePath(itemPath, scope) && declaresVariable(doc, itemPath, entry.to)) {
      continue;
    }
    return entry.to;
  }
  return null;
}

function aiSameSelection(left, right) {
  const keys = (items) => normalizeSelection(items).map(selectionKey).join("|");
  return keys(left) === keys(right);
}

/** Text-entry control (input/textarea/contenteditable) that can hold a draft. */
function aiTextEntryControl(element) {
  if (!element || element === document.body) return false;
  if (element.isContentEditable === true) return true;
  const tag = typeof element.tagName === "string" ? element.tagName.toUpperCase() : "";
  if (tag === "TEXTAREA") return true;
  if (tag !== "INPUT") return false;
  const type = typeof element.type === "string" ? element.type.toLowerCase() : "text";
  return !["button", "submit", "reset", "checkbox", "radio", "file", "image", "range", "color", "hidden"].includes(type);
}

/** Whether a control is actually shown (so a stale hidden value cannot block AI). */
function aiControlVisible(control) {
  if (!control || control.hidden === true || control.disabled === true) return false;
  if (typeof control.offsetParent !== "undefined") return control.offsetParent !== null;
  return true;
}

/**
 * The active metadata form owns an uncommitted valid or invalid draft. Unlike
 * aiControlVisible this ignores offsetParent: collapsing the inspector hides
 * the slot from layout while renderMetaEditor can still rebuild it. Only the
 * form rendered for the current selection counts, so an empty or stale form
 * never blocks.
 */
function metaDraftPending() {
  const slot = els.metaEditorSlot;
  if (!slot || slot.hidden === true) return false;
  const target = metaSelectedTarget();
  if (!target) return false;
  const signature = metaEditorSignature(target);
  if (signature === null || state.metaRenderKey !== signature) return false;
  const metaApply = document.getElementById("meta-editor-apply");
  if (metaApply && metaApply.disabled === false) return true;
  const metaStatus = document.getElementById("meta-editor-status");
  return Boolean(metaStatus && metaStatus.hidden !== true
    && metaStatus.dataset && metaStatus.dataset.tone === "warn");
}

/**
 * A module name typed into the selected module's field is a pending rename.
 * Collapsing the details panel hides the field from aiControlVisible, while
 * refresh clears fieldRenderKey and would rebuild it from the committed name.
 * Scope, baseline auto name and the current module all have to agree, so an
 * empty selection or a stale form from another module/path never blocks.
 */
function nodeRenamePending(field = document.getElementById("node-name")) {
  if (!field || field.disabled === true || typeof field.value !== "string") return false;
  const selected = selectedModule();
  if (!selected || field.value === selected.name) return false;
  if (state.fieldRenderKey === null) return false;
  const data = field.dataset || {};
  if (data.scope !== JSON.stringify(state.path)) return false;
  return data.autoName === undefined || data.autoName === selected.name;
}

/**
 * Local text a render could wipe: a focused text entry (name, shape, search,
 * description...) or a visible inspector input not yet committed to the doc.
 * Refresh passes refreshSafe: it repaints the palette without changing the
 * search value and readonly fields hold no draft, while AI writes keep the
 * strict rule and every other focused entry still blocks both.
 */
function aiUncommittedInput(refreshSafe = false) {
  if (typeof document === "undefined" || !document) return false;
  const active = document.activeElement;
  if (active && active !== document.body && aiTextEntryControl(active)) {
    const safeForRefresh = refreshSafe
      && (active.readOnly === true || active.id === "palette-search");
    if (!safeForRefresh) return true;
  }
  if (typeof document.getElementById !== "function") return false;
  const nodeName = document.getElementById("node-name");
  if (nodeName && typeof nodeName.value === "string") {
    if (refreshSafe && nodeRenamePending(nodeName)) return true;
    if (aiControlVisible(nodeName)) {
      const selected = selectedModule();
      if (nodeName.value !== (selected ? selected.name : "")) return true;
    }
  }
  const dtype = document.getElementById("var-dtype");
  const shape = document.getElementById("var-shape");
  if ((aiControlVisible(dtype) || aiControlVisible(shape))) {
    const variable = selectedVariable();
    if (variable) {
      const committedDtype = typeof variable.body.dtype === "string" ? variable.body.dtype : "";
      if (aiControlVisible(dtype) && dtype.value.trim() !== committedDtype) return true;
      if (aiControlVisible(shape) && shape.value !== formatShape(variable.body.shape)) return true;
    }
  }
  for (const id of ["var-new-name", "new-var-name"]) {
    const control = document.getElementById(id);
    if (control && aiControlVisible(control)
        && typeof control.value === "string" && control.value !== "") return true;
  }
  const subgraphName = document.getElementById("subgraph-name");
  if (subgraphName && aiControlVisible(subgraphName)
      && typeof subgraphName.value === "string"
      && subgraphName.value.trim() !== ""
      && subgraphName.value.trim() !== nextSubgraphName()) return true;
  const slot = typeof els !== "undefined" ? els.metaEditorSlot : null;
  if (slot) {
    if (metaDraftPending()) return true;
  } else {
    // Minimal page shells without the slot keep the direct control checks.
    const metaApply = document.getElementById("meta-editor-apply");
    if (metaApply && metaApply.disabled === false && aiControlVisible(metaApply)) return true;
    // An invalid metadata draft disables Apply while still owning typed text;
    // its visible warn status must block adoption over the draft.
    const metaStatus = document.getElementById("meta-editor-status");
    if (metaStatus && metaStatus.hidden !== true
        && metaStatus.dataset && metaStatus.dataset.tone === "warn") return true;
  }
  return false;
}

/** Pending human work that must settle before an AI write or refresh may proceed. */
function aiPendingState(refreshSafe = false) {
  const reasons = [];
  if (!state.doc) reasons.push("loading");
  if (state.drafts.size > 0) reasons.push("drafts");
  if (state.editBase !== null || state.fieldTimer !== null || state.fieldSaving) reasons.push("field");
  if (state.portStage !== null) reasons.push("portStage");
  if (anyDialogOpen()) reasons.push("dialog");
  if (state.pendingDrop !== null) reasons.push("pendingDrop");
  if (canvasGestureActive() || paletteBodyPress) reasons.push("gesture");
  if (state.releasePending) reasons.push("release");
  if (state.nudge || state.arrowHold || (nudgeScheduler && nudgeScheduler.isActive())) reasons.push("nudge");
  if (state.putInFlight > 0 || state.varSaving || state.metaSaving || state.saving) reasons.push("saving");
  if (state.catalogRefreshing === true) reasons.push("refreshing");
  const uncommitted = refreshSafe ? aiUncommittedInput(true) : aiUncommittedInput();
  if (uncommitted) reasons.push("input");
  return reasons.length > 0 ? { reasons } : null;
}

/** Snapshot read by the AI live controller for snapshot replies and revision. */
function aiCanvasSnapshot() {
  return {
    doc: state.doc ? withoutDrafts(state.doc) : null,
    shapes: cloneDoc(state.shapes || {}),
    scope_shapes: cloneDoc(state.scopeShapes || {}),
    bindings: cloneDoc(state.bindings || []),
    layout: {
      positions: aiMapToPlain(state.positions),
      edgeStyles: aiMapToPlain(state.edgeStyles),
    },
    drafts: [...state.drafts].filter((key) => typeof key === "string").sort(),
    epoch: state.history.epoch,
    // The controller's own exclusive apply must not report itself busy; an
    // insert restore is not its own work and stays busy. Human edits still make
    // documentBusy true and every other request sees that.
    busy: (documentBusy() && (!state.aiApplying || state.aiRestoring)) || !state.doc,
    pending: aiPendingState(),
    dirty: isDirty(),
  };
}

/** Why an AI edit/insert must be refused right now, or "" when idle. */
function aiWriteBlockReason() {
  if (!state.doc) return "模型尚未加载";
  if (state.releasePending) return "正在释放子图，请稍候";
  if (documentBusy() && (!state.aiApplying || state.aiRestoring)) return busyMessage();
  if (isLockedView()) return "锁定视图只读，不能应用 AI 修改";
  const pending = aiPendingState();
  if (pending) {
    return pending.reasons.includes("input")
      ? "输入框里还有未提交的内容，请先应用或清空后再让 AI 修改"
      : "画布上有未完成的编辑或操作，请先完成或取消";
  }
  return "";
}

/** Busy gate shared by the AI controller and the snapshot's busy field. */
function aiCanWrite() {
  const reason = aiWriteBlockReason();
  if (!reason) return { ok: true };
  return { ok: false, status: "busy", errors: [issue("", reason)] };
}

/**
 * Run one AI apply inside the editor's serialized mutation chain. The flag is
 * set synchronously (so human input is blocked from this instant), `tx.undo`
 * is captured just before the work starts, and the flag always clears.
 */
function aiExclusive(work) {
  if (state.aiApplying) {
    return Promise.resolve({
      ok: false, status: "busy", errors: [issue("", "AI 正在应用修改，请稍候")],
    });
  }
  if (state.catalogRefreshing === true) {
    return Promise.resolve({
      ok: false, status: "busy", errors: [issue("", "正在刷新算子与组合模块，请稍候")],
    });
  }
  state.aiApplying = true;
  renderBusy();
  const run = state.putChain.then(async () => {
    try {
      const undo = {
        before: undoSnapshot(),
        epoch: state.history.epoch,
        path: [...state.path],
      };
      return await work({ undo });
    } finally {
      state.aiApplying = false;
      renderBusy();
    }
  });
  state.putChain = run.then(() => undefined, () => undefined);
  return run;
}

/** Adopt a committed AI payload + full layout replacement into the canvas. */
function aiAdoptPayload(payload, layout) {
  adoptShapes(payload);
  state.doc = withDrafts(payload.doc, state.doc);
  if (layout && typeof layout === "object") {
    state.positions = aiPlainToMap(layout.positions);
    state.edgeStyles = aiPlainToMap(layout.edgeStyles);
  }
  // Edge routing, the graph cache and the module-field form are derived; no
  // view, selection or frame is touched here so the camera stays exactly where
  // the user left it. Clearing fieldRenderKey refreshes unchanged-selection
  // fields from the newly adopted document instead of keeping stale inputs.
  graphCache.signature = null;
  state.fieldRenderKey = null;
  state.metaRenderKey = null;
  state.docVersion += 1;
  markServerChanged();
}

/** Follow one path through the ordered structural moves of an AI plan. */
function aiApplyMovePath(path, moves) {
  let current = Array.isArray(path) ? [...path] : [];
  for (const step of Array.isArray(moves) ? moves : []) {
    if (!step || step.op !== "move" || !Array.isArray(step.from) || !Array.isArray(step.to)) {
      continue;
    }
    if (aiPrefixPath(current, step.from)) {
      current = [...step.to, ...current.slice(step.from.length)];
    }
  }
  return current;
}

/** Map one selected item through move/variable steps; null when it disappears. */
function aiApplyMoveItem(item, moves) {
  const isVariable = item.kind === "variable";
  let path = Array.isArray(item.path) ? [...item.path] : [];
  let name = item.name;
  let full = isVariable ? null : [...path, name];
  for (const step of Array.isArray(moves) ? moves : []) {
    if (!step) {
      continue;
    }
    if (step.op === "move" && Array.isArray(step.from) && Array.isArray(step.to)) {
      if (isVariable) {
        if (aiPrefixPath(path, step.from)) {
          path = [...step.to, ...path.slice(step.from.length)];
        }
      } else if (aiPrefixPath(full, step.from)) {
        full = [...step.to, ...full.slice(step.from.length)];
      }
      continue;
    }
    if (!isVariable || step.op !== "variable" || typeof step.name !== "string") {
      continue;
    }
    if (step.name !== name || !aiPrefixPath(path, step.scope)) {
      continue;
    }
    // A closer local declaration of the new name keeps the selection unchanged;
    // a same-name item outside the moved scope was never this declaration. The
    // step path can be mid-plan (later moves renamed it again), so a missing
    // scope simply cannot shadow.
    if (!samePath(path, step.scope)) {
      let shadowed = false;
      try {
        shadowed = declaresVariable(state.doc, path, step.to);
      } catch {
        shadowed = false;
      }
      if (shadowed) {
        continue;
      }
    }
    name = step.to;
  }
  if (isVariable) {
    return { ...item, path, name };
  }
  if (full.length === 0) {
    return null;
  }
  return { ...item, path: full.slice(0, -1), name: full[full.length - 1] };
}

/**
 * Keep navigation where the user left it after an AI step: follow renames and
 * the ordered structural moves of grouping/releasing on the current path and
 * still-valid selection, fall back to the closest live ancestor when that scope
 * disappeared, and prune dead selection items. View, frame and unrelated
 * scopes are never reset.
 */
function aiConvergeAfterAi(renames) {
  const moves = renames && Array.isArray(renames.moves) ? renames.moves : null;
  state.path = aiNearestLivePath(state.doc, moves
    ? aiApplyMovePath(state.path, moves)
    : aiMapPath(state.path, renames));
  const mapped = [];
  for (const item of Array.isArray(state.selection) ? state.selection : []) {
    if (!item || typeof item !== "object" || typeof item.name !== "string") {
      continue;
    }
    if (moves) {
      const next = aiApplyMoveItem(item, moves);
      if (next) {
        mapped.push(next);
      }
      continue;
    }
    const oldPath = Array.isArray(item.path) ? [...item.path] : [];
    let path = aiMapPath(oldPath, renames);
    let name = item.name;
    if (item.kind === "variable") {
      const renamed = aiRenamedVariableName(state.doc, path, item.name, renames);
      if (renamed !== null) name = renamed;
    } else {
      const full = [...oldPath, item.name];
      const list = renames && Array.isArray(renames.paths) ? renames.paths : [];
      for (const entry of list) {
        if (!entry || !Array.isArray(entry.from) || !samePath(entry.from, full)
            || !Array.isArray(entry.to) || entry.to.length === 0) {
          continue;
        }
        path = [...entry.to.slice(0, -1)];
        name = entry.to[entry.to.length - 1];
        break;
      }
    }
    mapped.push({ ...item, path, name });
  }
  const next = pruneSelection(mapped, state.doc, state.path, state.drafts);
  if (!aiSameSelection(state.selection, next)) {
    applySelectionState(next, "ai");
  }
}

/** Adopt an AI edit commit: doc/shapes/bindings + full layout + one undo step. */
function aiApplyEdit(input) {
  const change = input && typeof input === "object" ? input : {};
  // A binding-changing commit returns the same opaque native handle as an
  // insert: the before/after document and binding snapshots live only in the
  // native host, so append one trusted AI history step (opaque handle + both
  // page layout halves) instead of page snapshots. Rename/delete of the scope
  // the step was recorded in is carried through beforePath/afterPath.
  if (typeof change.handle === "string" && change.handle !== "") {
    const undo = change.undo && typeof change.undo === "object" ? change.undo : null;
    const beforePath = undo && Array.isArray(undo.path) ? [...undo.path] : [...state.path];
    const applied = aiApplyTrusted(change, "AI 编辑", { beforePath });
    if (applied.ok) {
      applied.path = [...state.path];
    }
    return applied;
  }
  if (!change.payload || typeof change.payload !== "object" || !change.payload.doc) {
    return { ok: false, status: "rejected", errors: [issue("", "AI 编辑缺少候选文档")] };
  }
  const undo = change.undo && typeof change.undo === "object" ? change.undo : null;
  const beforePath = undo && Array.isArray(undo.path) ? [...undo.path] : [...state.path];
  aiAdoptPayload(change.payload, change.layout);
  aiConvergeAfterAi(change.renames);
  const afterPath = [...state.path];
  if (undo) {
    recordUndo("AI 编辑", undo.before, { beforePath, afterPath }, undo.epoch);
  }
  renderErrors([]);
  render();
  return { ok: true, path: afterPath };
}

/**
 * Adopt a trusted-handle AI commit (insert or binding-changing edit): capture
 * both page layout halves, adopt the payload + layout, converge navigation,
 * then append one history entry holding only the opaque handle and the two
 * layouts. Prior history is kept; the redo stack clears like any new edit.
 * `paths` (edit only) records the recorded scope and the converged post-step
 * scope so undo/redo can navigate across a rename or a deleted scope.
 */
function aiApplyTrusted(input, label, paths) {
  const change = input && typeof input === "object" ? input : {};
  if (!change.payload || typeof change.payload !== "object" || !change.payload.doc) {
    return { ok: false, status: "rejected", errors: [issue("", label + "缺少候选文档")] };
  }
  const handle = typeof change.handle === "string" ? change.handle : "";
  if (!handle) {
    return { ok: false, status: "rejected", errors: [issue("", label + "缺少可信句柄")] };
  }
  const undo = change.undo && typeof change.undo === "object" ? change.undo : null;
  const beforeLayout = captureLayoutSnapshot(state);
  aiAdoptPayload(change.payload, change.layout);
  aiConvergeAfterAi(change.renames);
  const afterLayout = captureLayoutSnapshot(state);
  const entry = {
    epoch: undo ? undo.epoch : state.history.epoch,
    kind: "ai-insert",
    label,
    path: undo && Array.isArray(undo.path) ? [...undo.path] : [...state.path],
    handle,
    beforeLayout,
    afterLayout,
  };
  if (paths) {
    entry.beforePath = Array.isArray(paths.beforePath) ? [...paths.beforePath] : entry.path;
    entry.afterPath = [...state.path];
  }
  state.history = pushUndo(state.history, entry);
  renderUndo();
  renderErrors([]);
  render();
  return { ok: true, entry };
}

/** Adopt an AI insert commit and append its trusted native-history step. */
function aiApplyInsert(input) {
  return aiApplyTrusted(input, "AI 插入", null);
}

function aiRestoreErrorMessage(result, fallback) {
  const errors = result && Array.isArray(result.errors) ? result.errors : [];
  const first = errors.find((item) => item && typeof item.message === "string" && item.message);
  return first ? first.message : fallback;
}

/**
 * Undo/redo an AI insert entry through the native trusted snapshot. The page
 * only sends the opaque handle and adopts the returned payload + stored layout
 * half; a rejected/stale/expired handle retires the entry without touching the
 * canvas. Works whether or not the live toggle is still enabled.
 */
async function restoreAiInsert(direction) {
  const entry = direction === "undo" ? topUndo(state.history) : topRedo(state.history);
  if (!isAiInsertEntry(entry)) {
    return false;
  }
  const undoWord = direction === "undo" ? "撤销" : "重做";
  const label = typeof entry.label === "string" && entry.label ? entry.label : "AI 插入";
  const fallback = "无法" + undoWord + " " + label;
  if (entry.epoch !== state.history.epoch) {
    renderErrors([issue("", "历史已因外部操作重置，无法" + undoWord + "旧操作")]);
    return true;
  }
  if (!aiLive || typeof aiLive.restore !== "function") {
    renderErrors([issue("", fallback + "：AI 实时协作不可用")]);
    return true;
  }
  const stillTop = () => (
    (direction === "undo" ? topUndo(state.history) : topRedo(state.history)) === entry
  );
  // The whole restore (request, wait, adoption, history move) runs inside the
  // same exclusive chain as an AI apply, so human edits, a second undo/redo,
  // Ctrl+S and AI polling all see busy until it settles. The stack top and
  // epoch are re-checked after every await before anything is adopted/removed.
  state.aiRestoring = true;
  try {
    const outcome = await aiExclusive(async () => {
      if (!stillTop() || entry.epoch !== state.history.epoch) {
        return true;
      }
      let result;
      try {
        result = await aiLive.restore(entry.handle, direction, state.history.epoch);
      } catch (error) {
        renderErrors([issue("", fallback + ": " + messageOf(error))]);
        renderUndo();
        return true;
      }
      // A hard boundary or another history mutation may have landed while the
      // native snapshot was in flight: never adopt over it and never move a
      // different top entry. (aiExclusive makes this defensive only.)
      if (!stillTop() || entry.epoch !== state.history.epoch) {
        return true;
      }
      if (!result || result.ok !== true) {
        renderErrors([issue("", aiRestoreErrorMessage(result, fallback))]);
        const status = result && typeof result.status === "string" ? result.status : "";
        if (status !== "busy") {
          // An unknown/stale handle can never become valid again; retire the entry
          // without changing the document so a later undo cannot replay it.
          state.history = direction === "undo"
            ? popUndo(state.history)
            : popRedo(state.history);
        }
        renderUndo();
        return true;
      }
      const payload = result.payload;
      if (!payload || typeof payload !== "object" || !payload.doc) {
        renderErrors([issue("", fallback + "：回包缺少文档")]);
        return true;
      }
      const layout = restoreLayoutSnapshot(
        direction === "undo" ? entry.beforeLayout : entry.afterLayout,
      );
      aiAdoptPayload(payload, layout);
      // A trusted edit may have renamed or deleted the scope it was recorded
      // in: land on the recorded side's scope, then prune dead selection.
      const destination = direction === "undo" ? entry.beforePath : entry.afterPath;
      if (Array.isArray(destination)) {
        state.path = aiNearestLivePath(state.doc, destination);
      }
      aiConvergeAfterAi(null);
      if (direction === "undo") {
        state.history = pushRedo(popUndo(state.history), entry);
      } else {
        state.history = moveRedoToUndo(state.history, entry);
      }
      state.history = rebaseTopAfter(state.history, undoSnapshot());
      if (edgeEditor && typeof edgeEditor.clear === "function") {
        edgeEditor.clear();
      }
      renderErrors([]);
      render();
      renderUndo();
      return true;
    });
    return outcome === false ? false : true;
  } catch (error) {
    renderErrors([issue("", fallback + ": " + messageOf(error))]);
    renderUndo();
    return true;
  } finally {
    state.aiRestoring = false;
  }
}

/**
 * Undo the top step. Validates first (busy/locked/stale/missing/epoch); a
 * rejected validation changes nothing. Pure local/draft steps restore without
 * a PUT; real document and draft-promotion steps send one whole-document PUT
 * through the serialized chain. The entry is popped only after a local restore
 * or an accepted, adopted reply. This never writes the save file and never
 * restores bindings from a snapshot.
 */
async function undoHistory() {
  if (!state.doc) {
    return;
  }
  clearArrowHold();
  if (state.portStage) {
    cancelPortStage("undo");
    return;
  }
  // Entry-level guard for active gestures and modals; the key handler guards too.
  if (anyDialogOpen() || state.wireDrag || state.pointerDrag
      || state.marqueeDrag || state.panDrag || state.paletteDrag || edgeActive()) {
    return;
  }
  // AI insert entries hold only an opaque native handle and both layouts; the
  // native trusted snapshot validates the current side and restores the other.
  // Ordinary steps (including AI edits) keep using the page snapshot path.
  if (isAiInsertEntry(topUndo(state.history))) {
    if (state.releasePending) {
      renderErrors([issue("", "正在释放子图，请稍候…")]);
      return;
    }
    if (documentBusy() || isLockedView()) {
      renderErrors([issue("", isLockedView() ? "锁定视图只读，不能撤销" : busyMessage())]);
      return;
    }
    await restoreAiInsert("undo");
    return;
  }
  const current = undoSnapshot();
  const result = validateUndo(state.history, current, {
    busy: documentBusy(),
    locked: Boolean(isLockedView()),
  });
  if (!result.ok) {
    if (result.code !== "empty") {
      const message = result.code === "blocked"
        ? (isLockedView() ? "锁定视图只读，不能撤销" : busyMessage())
        : (result.message || "无法撤销");
      renderErrors([issue("", message)]);
    }
    return;
  }
  const { entry, target, needsPut } = result;
  const restored = restoreSnapshot(target);
  let externalBinding = false;
  try {
    if (needsPut) {
      const payload = await putModel(() => serverDocOf(target), "undo");
      if (!accepted(payload)) {
        renderErrors(payloadErrors(payload, "撤销失败"));
        renderUndo();
        return;
      }
      adoptShapes(payload);
      state.doc = withModules(payload.doc, target.doc, draftRefsFrom(target.drafts));
      state.drafts = new Set(target.drafts);
      // A reply binding fingerprint that no longer matches the target is an
      // external boundary: adopt the server result and clear the old stack in
      // the shared success tail below.
      const replyKey = captureSnapshot({
        doc: state.doc,
        drafts: state.drafts,
        positions: state.positions,
        originHints: state.originHints,
        bindings: state.bindings,
      }).bindingsKey;
      externalBinding = replyKey !== target.bindingsKey;
    } else {
      state.doc = restored.doc;
      state.drafts = restored.drafts;
    }
    // Shared success tail: restore page state, bump the version once, then
    // either clear the stack (external binding boundary) or pop the undone step.
    state.positions = restored.positions;
    state.originHints = restored.originHints;
    state.edgeStyles = restored.edgeStyles instanceof Map ? restored.edgeStyles : new Map();
    // Style-only undo changes edgeStyles but not the graph signature; force a
    // route repaint so the SVG path data reverts instead of staying cached.
    graphCache.signature = null;
    state.docVersion += 1;
    if (externalBinding) {
      resetUndo();
    } else {
      state.history = pushRedo(popUndo(state.history), entry);
      state.history = rebaseTopAfter(state.history, undoSnapshot());
    }
    const undoDestination = Array.isArray(entry.beforePath) ? entry.beforePath : entry.path;
    if (Array.isArray(undoDestination)) {
      state.path = [...undoDestination];
    }
    applySelectionState([], "undo");
    if (edgeEditor && typeof edgeEditor.clear === "function") edgeEditor.clear();
    renderErrors([]);
    render();
    renderUndo();
  } catch (error) {
    renderErrors([issue("", `撤销失败: ${messageOf(error)}`)]);
    renderUndo();
  }
}

async function redoHistory() {
  if (!state.doc) {
    return;
  }
  clearArrowHold();
  if (state.portStage) {
    renderErrors([issue("", "端口待补齐：请先完成补齐，或按 Esc / Ctrl+Z 取消暂存后再重做。")]);
    renderUndo();
    return;
  }
  // Entry-level guard for active gestures and modals; the key handler guards too.
  if (anyDialogOpen() || state.wireDrag || state.pointerDrag
      || state.marqueeDrag || state.panDrag || state.paletteDrag || edgeActive()) {
    return;
  }
  if (isAiInsertEntry(topRedo(state.history))) {
    if (state.releasePending) {
      renderErrors([issue("", "正在释放子图，请稍候…")]);
      return;
    }
    if (documentBusy() || isLockedView()) {
      renderErrors([issue("", isLockedView() ? "锁定视图只读，不能重做" : busyMessage())]);
      return;
    }
    await restoreAiInsert("redo");
    return;
  }
  const current = undoSnapshot();
  const result = validateRedo(state.history, current, {
    busy: documentBusy(),
    locked: Boolean(isLockedView()),
  });
  if (!result.ok) {
    if (result.code !== "empty") {
      const message = result.code === "blocked"
        ? (isLockedView() ? "锁定视图只读，不能重做" : busyMessage())
        : (result.message || "无法重做");
      renderErrors([issue("", message)]);
    }
    return;
  }
  const { entry, target, needsPut } = result;
  const restored = restoreSnapshot(target);
  let externalBinding = false;
  try {
    if (needsPut) {
      const payload = await putModel(() => serverDocOf(target), "redo");
      if (!accepted(payload)) {
        renderErrors(payloadErrors(payload, "重做失败"));
        renderUndo();
        return;
      }
      adoptShapes(payload);
      state.doc = withModules(payload.doc, target.doc, draftRefsFrom(target.drafts));
      state.drafts = new Set(target.drafts);
      const replyKey = captureSnapshot({
        doc: state.doc,
        drafts: state.drafts,
        positions: state.positions,
        originHints: state.originHints,
        bindings: state.bindings,
      }).bindingsKey;
      externalBinding = replyKey !== target.bindingsKey;
    } else {
      state.doc = restored.doc;
      state.drafts = restored.drafts;
    }
    state.positions = restored.positions;
    state.originHints = restored.originHints;
    state.edgeStyles = restored.edgeStyles instanceof Map ? restored.edgeStyles : new Map();
    graphCache.signature = null;
    state.docVersion += 1;
    if (externalBinding) {
      resetUndo();
    } else {
      state.history = moveRedoToUndo(state.history, entry);
      state.history = rebaseTopAfter(state.history, undoSnapshot());
    }
    const redoDestination = Array.isArray(entry.afterPath) ? entry.afterPath : entry.path;
    if (Array.isArray(redoDestination)) {
      state.path = [...redoDestination];
    }
    applySelectionState([], "redo");
    if (edgeEditor && typeof edgeEditor.clear === "function") edgeEditor.clear();
    renderErrors([]);
    render();
    renderUndo();
  } catch (error) {
    renderErrors([issue("", `重做失败: ${messageOf(error)}`)]);
    renderUndo();
  }
}

/**
 * Drop any materialised null factory field (R8) so the server applies the
 * class's real factory default instead of validating a null this editor
 * invented. Returns true when anything changed so the caller can retry once.
 */
function omitFactoryNulls(doc) {
  let changed = false;
  const visit = (scope) => {
    for (const node of Object.values(scope.modules)) {
      if (isSubgraph(node)) {
        visit(node);
        continue;
      }
      for (const field of catalogFields(node.op)) {
        if (!isFactoryField(field)) {
          continue;
        }
        if (!Object.hasOwn(node, field.name) || node[field.name] !== null) {
          continue;
        }
        delete node[field.name];
        changed = true;
      }
    }
  };
  visit(doc);
  return changed;
}

/** Read one generated field input as the value the document stores. */
function readFieldValue(input, type) {
  const field = input.dataset.field;
  if (type === "bool") {
    return Boolean(input.checked);
  }
  const text = input.value;
  if (type === "int" || type === "float") {
    const trimmed = text.trim();
    if (trimmed === "") {
      return null;
    }
    const number = Number(trimmed);
    if (!Number.isFinite(number)) {
      throw new Error(`字段 "${field}" 不是有效数字`);
    }
    if (type === "int" && !Number.isInteger(number)) {
      throw new Error(`字段 "${field}" 必须是整数`);
    }
    return number;
  }
  if (type === "json") {
    const trimmed = text.trim();
    if (trimmed === "") {
      return null;
    }
    try {
      return JSON.parse(trimmed);
    } catch {
      throw new Error(`字段 "${field}" 不是合法 JSON`);
    }
  }
  return text;
}

function cancelFieldTimer() {
  if (state.fieldTimer !== null) {
    clearTimeout(state.fieldTimer);
    state.fieldTimer = null;
  }
}

function scheduleFieldFlush() {
  cancelFieldTimer();
  state.fieldTimer = setTimeout(() => {
    state.fieldTimer = null;
    flushFieldEdits();
  }, FIELD_DEBOUNCE_MS);
}

/**
 * Push accumulated field edits: clone the local document (without drafts),
 * send it, and adopt the server reply. A rejected edit restores the document
 * from before the edit burst, while the typed input stays put so it can be
 * corrected. If a newer edit landed while a PUT was in flight, that edit is
 * kept and retried; a persistently bad document eventually reverts to base.
 */
async function flushFieldEdits() {
  cancelFieldTimer();
  if (!state.doc || state.editBase === null) {
    return true;
  }
  if (state.fieldSaving) {
    state.fieldQueued = true;
    return state.fieldPromise;
  }
  state.fieldSaving = true;
  state.fieldQueued = false;
  const task = (async () => {
    let ok = true;
    try {
      while (state.editBase !== null) {
        cancelFieldTimer();
        state.fieldQueued = false;
        const outcome = await pushFieldEdit();
        if (outcome === "adopted") {
          ok = true;
          break;
        }
        if (outcome === "reverted") {
          ok = false;
          break;
        }
        // "stale" or "retry": a newer edit landed while the PUT was in
        // flight, so send the newer local document next. The newer edit's
        // value is never dropped by the older reply.
        ok = outcome === "stale";
        if (!state.fieldPending) {
          break;
        }
      }
    } finally {
      state.fieldSaving = false;
      state.fieldPromise = null;
      state.fieldQueued = false;
      renderBusy();
    }
    return ok;
  })();
  state.fieldPromise = task;
  return task;
}

async function pushFieldEdit() {
  const version = state.docVersion;
  const base = {
    doc: cloneDoc(state.editBase.doc),
    drafts: new Set(state.editBase.drafts),
  };
  state.fieldPending = false;
  let payload;
  try {
    payload = await putModel(() => withoutDrafts(state.doc), "field");
  } catch (error) {
    return failFieldEdit(version, base, [issue("", `无法更新模型: ${messageOf(error)}`)]);
  }
  if (!accepted(payload)) {
    // R8: factory defaults arrive as null; if the server rejects one, retry
    // once after dropping them so the server applies its own default.
    const needsFallback = omitFactoryNulls(withoutDrafts(state.doc));
    if (needsFallback) {
      try {
        const retry = await putModel(() => {
          const fallback = withoutDrafts(state.doc);
          omitFactoryNulls(fallback);
          return fallback;
        }, "field");
        if (accepted(retry)) {
          return adoptFieldPayload(retry, version);
        }
        payload = retry;
      } catch (error) {
        return failFieldEdit(version, base, [issue("", `无法更新模型: ${messageOf(error)}`)]);
      }
    }
    return failFieldEdit(version, base, payloadErrors(payload, "无法更新模型"));
  }
  return adoptFieldPayload(payload, version);
}

/** The accepted wire document plus current drafts: rollback base for newer edits. */
function acceptedBase(payload) {
  return { doc: withDrafts(payload.doc, state.doc), drafts: new Set(state.drafts) };
}

function adoptFieldPayload(payload, version) {
  adoptShapes(payload);
  if (state.docVersion === version) {
    // No newer server-relevant edit exists: adopt the canonical non-draft
    // document and re-merge the current drafts (R7). Draft-only local
    // changes do not bump docVersion, so they survive this adoption.
    state.doc = withDrafts(payload.doc, state.doc);
    state.docVersion += 1;
    state.editBase = null;
    state.fieldTarget = null;
    refreshFieldInputs();
    renderErrors([]);
    redrawGraph();
    renderBusy();
    if (state.fieldUndoBefore) {
      recordUndo("编辑模块参数", state.fieldUndoBefore, state.fieldUndoPath, state.fieldUndoEpoch);
      state.fieldUndoBefore = null;
    }
    return "adopted";
  }
  // A newer edit is pending. Keep the newer local document and make the
  // accepted wire document (plus current drafts) the rollback base for the
  // retry; a persistently bad document eventually reverts to this base.
  state.editBase = acceptedBase(payload);
  renderErrors([]);
  redrawGraph();
  renderBusy();
  return "stale";
}

function failFieldEdit(version, base, errors) {
  renderErrors(errors);
  if (state.docVersion === version) {
    state.doc = restoreLocal(base, state.doc);
    state.docVersion += 1;
    state.editBase = null;
    state.fieldTarget = null;
    redrawGraph();
    renderBusy();
    return "reverted";
  }
  // A newer edit landed while this PUT was in flight: keep the pre-burst base
  // and retry the newer local document; a persistently bad document fails
  // that retry with state.docVersion === version and reverts to base then.
  renderBusy();
  return "retry";
}

/** Refresh non-focused field inputs from the adopted document. */
function refreshFieldInputs() {
  const selected = selectedModule();
  if (!selected) {
    return;
  }
  const fields = new Map(catalogFields(selected.node.op).map((field) => [field.name, field]));
  for (const input of els.fieldList.querySelectorAll("[data-field]")) {
    if (input === document.activeElement) {
      continue;
    }
    const field = fields.get(input.dataset.field);
    if (!field) {
      continue;
    }
    if (input.dataset.type === "reference") {
      continue;
    }
    const type = fieldType(field);
    const value = currentFieldValue(selected.node, field);
    if (type === "bool") {
      input.checked = Boolean(value);
    } else {
      input.value = formatFieldValue(value, type);
    }
  }
}

/**
 * Commit one already-parsed catalog field value: seed missing catalog fields,
 * apply to a clone, and either keep a draft edit local or debounce one PUT.
 * Returns true when the value was committed to state.
 */
function commitModuleFieldValue(selected, fieldName, value) {
  const fields = catalogFields(selected.node.op);
  let draft;
  try {
    draft = cloneDoc(state.doc);
    seedModuleFields(draft, state.path, selected.name, fields, fieldName);
    setModuleField(draft, state.path, selected.name, fieldName, value);
  } catch (error) {
    renderErrors([issue("", messageOf(error))]);
    return false;
  }
  if (isDraft(state.path, selected.name)) {
    // R7: edits to a local draft stay local until Task 9 promotes it.
    const undoBefore = undoSnapshot();
    const undoEpoch = state.history.epoch;
    const undoPath = [...state.path];
    state.doc = draft;
    renderErrors([]);
    recordDraftFieldUndo(fieldName, selected.name, undoBefore, undoPath, undoEpoch);
    return true;
  }
  if (state.editBase === null) {
    state.editBase = snapshotLocal();
    state.fieldTarget = { path: [...state.path], name: selected.name };
    state.fieldUndoBefore = undoSnapshot();
    state.fieldUndoEpoch = state.history.epoch;
    state.fieldUndoPath = [...state.path];
  }
  state.doc = draft;
  state.docVersion += 1;
  state.fieldPending = true;
  renderErrors([]);
  scheduleFieldFlush();
  renderBusy();
  return true;
}

function fieldEditAllowed(selected) {
  if (fieldMutationBlocked(selected)) {
    if (isLockedView()) {
      renderErrors([issue("", "锁定视图只读，不能修改模块参数")]);
    }
    renderBusy();
    return false;
  }
  return true;
}

/** One field input: seed missing catalog fields, apply, and debounce a PUT. */
function applyFieldInput(event) {
  const input = event.target;
  if (!(input instanceof HTMLElement) || !input.dataset || !input.dataset.field) {
    return;
  }
  if (input.dataset.type === "reference") {
    // A parameter reference is shown read-only and never rewritten by the
    // ordinary edit event; the explicit restore button changes it instead.
    return;
  }
  const selected = selectedModule();
  if (!selected || !state.doc) {
    return;
  }
  if (!fieldEditAllowed(selected)) {
    return;
  }
  const fieldName = input.dataset.field;
  const type = input.dataset.type || "text";
  let value;
  try {
    value = readFieldValue(input, type);
  } catch (error) {
    renderErrors([issue("", messageOf(error))]);
    return;
  }
  // Keep the original draft/field-PUT state machine inline: the static
  // contract asserts this function owns recordDraftFieldUndo and the seed.
  const fields = catalogFields(selected.node.op);
  let draft;
  try {
    draft = cloneDoc(state.doc);
    seedModuleFields(draft, state.path, selected.name, fields, fieldName);
    setModuleField(draft, state.path, selected.name, fieldName, value);
  } catch (error) {
    renderErrors([issue("", messageOf(error))]);
    return;
  }
  if (isDraft(state.path, selected.name)) {
    // R7: edits to a local draft stay local until Task 9 promotes it.
    const undoBefore = undoSnapshot();
    const undoEpoch = state.history.epoch;
    const undoPath = [...state.path];
    state.doc = draft;
    renderErrors([]);
    recordDraftFieldUndo(fieldName, selected.name, undoBefore, undoPath, undoEpoch);
    return;
  }
  if (state.editBase === null) {
    state.editBase = snapshotLocal();
    state.fieldTarget = { path: [...state.path], name: selected.name };
    state.fieldUndoBefore = undoSnapshot();
    state.fieldUndoEpoch = state.history.epoch;
    state.fieldUndoPath = [...state.path];
  }
  state.doc = draft;
  state.docVersion += 1;
  state.fieldPending = true;
  renderErrors([]);
  scheduleFieldFlush();
  renderBusy();
}

/**
 * Explicitly turn a parameter-reference field into an editable literal. The
 * reference is never touched until this button is pressed; when the catalog
 * reports a null default (optional int axis), the literal starts at a safe
 * type-appropriate empty value instead of materialising null.
 */
function restoreFieldReference(button) {
  const fieldName = button && button.dataset ? button.dataset.fieldRestore : "";
  const selected = selectedModule();
  if (!fieldName || !selected || !state.doc) {
    return;
  }
  if (!fieldEditAllowed(selected)) {
    return;
  }
  const field = catalogFields(selected.node.op).find((entry) => entry.name === fieldName);
  if (!field) {
    return;
  }
  const type = fieldType(field);
  let literal = catalogFieldDefault(field);
  if (literal === null || literal === undefined) {
    literal = emptyFieldValue(type);
  }
  const committed = commitModuleFieldValue(selected, fieldName, literal);
  if (committed) {
    // The row type changed from a read-only reference to a literal input, so
    // rebuild the cached field list once (this button is not a typing event).
    state.fieldRenderKey = null;
    render();
  }
}

/**
 * R9: a field edit may continue only on the module that owns the pending
 * field edit; every other document mutation waits for it to finish.
 */
function fieldMutationBlocked(selected) {
  if (isLockedView()) {
    return true;
  }
  if (state.saving) {
    return true;
  }
  if (state.varSaving) {
    return true;
  }
  if (state.putKind !== null && state.putKind !== "field") {
    return true;
  }
  if (state.editBase !== null) {
    const target = state.fieldTarget;
    return !target
      || !samePath(target.path, state.path)
      || target.name !== selected.name;
  }
  return false;
}

/**
 * Add a node from catalog defaults. A fresh node has empty ports, which the
 * server's built-in arity checks reject until wiring exists, so the node is a
 * local draft (R6/R7): it stays out of PUT payloads and appears immediately.
 */
// --- metadata: descriptions and parameter values ---------------------------

function metaOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

/** Shared schema validators own type/range/name rules; errors become thrown text. */
function metaSchemaErrors(result, fallback) {
  const messages = (Array.isArray(result && result.errors) ? result.errors : [])
    .map((entry) => (typeof entry === "string" ? entry : entry && entry.message))
    .filter((text) => typeof text === "string" && text !== "");
  return messages.length > 0 ? messages.join("；") : fallback;
}

function metaCheckDescription(raw) {
  if (raw === null) {
    throw new Error("描述必须是字符串");
  }
  const problem = descriptionIssue(raw);
  if (problem !== null) {
    throw new Error(problem);
  }
  return raw;
}

/** Normalise the shared parameter form's error list into app issues. */
function normalizeFormIssues(errors) {
  return (Array.isArray(errors) ? errors : [])
    .map((entry) => {
      if (typeof entry === "string") {
        return issue("", entry);
      }
      if (!entry || typeof entry !== "object") {
        return null;
      }
      const path = typeof entry.path === "string" && entry.path !== ""
        ? entry.path
        : (typeof entry.name === "string" && entry.name !== "" ? "params." + entry.name : "");
      const message = typeof entry.message === "string" ? entry.message : String(entry);
      return issue(path, message);
    })
    .filter((entry) => entry !== null && entry.message !== "");
}

/**
 * Reference declarations for a new node/subgraph inserted into the current
 * scope: only a nested subgraph's paramDefs are a valid direct parent source.
 * The root scope is not a subgraph, so callers pass null to disable references.
 */
function paramFormOuterDefs() {
  if (!state.doc || state.path.length === 0) {
    return null;
  }
  let scope = null;
  try {
    scope = currentScope();
  } catch {
    scope = null;
  }
  if (!scope || !isPlainObject(scope.paramDefs) || Object.keys(scope.paramDefs).length === 0) {
    return null;
  }
  return scope.paramDefs;
}

/** Disable a shared form's controls while its preview/register request runs. */
function setContainerControlsBusy(container, busy) {
  if (!container || typeof container.querySelectorAll !== "function") {
    return;
  }
  for (const control of container.querySelectorAll("input, textarea, select, button")) {
    if (busy) {
      if (!control.disabled) {
        control.dataset.busyWasEnabled = "1";
        control.disabled = true;
      }
    } else if (control.dataset.busyWasEnabled === "1") {
      control.disabled = false;
      delete control.dataset.busyWasEnabled;
    }
  }
}

/** The single selected editable item in the current scope, or null. */
function metaSelectedTarget() {
  if (!state.doc) {
    return null;
  }
  const variable = soleSelection(state.selection, "variable") ? selectedVariable() : null;
  if (variable !== null && variable !== undefined) {
    return { kind: "variable", name: variable.name, path: [...state.path], node: variable.body };
  }
  const module = soleSelection(state.selection, "module") ? selectedModule() : null;
  if (module !== null && module !== undefined) {
    return { kind: "module", name: module.name, path: [...state.path], node: module.node };
  }
  const subgraph = soleSelection(state.selection, "subgraph") ? selectedSubgraph() : null;
  if (subgraph !== null && subgraph !== undefined) {
    return { kind: "subgraph", name: subgraph.name, path: [...state.path], node: subgraph.node };
  }
  return null;
}

function metaTargetKey(target) {
  return target ? JSON.stringify([target.kind, ...target.path, target.name]) : "";
}

function metaBindingFor(target) {
  if (!target || target.kind !== "subgraph") {
    return null;
  }
  return bindingAt(state.bindings, target.path, target.name) || null;
}

/** Stable read-only context for the metadata editor (no DOM is touched here). */
function metaEditorContext() {
  const target = metaSelectedTarget();
  const base = {
    container: els.metaEditorSlot,
    doc: state.doc,
    ops: state.ops,
    path: [...state.path],
    locked: Boolean(isLockedView()),
    instanceOnly: false,
  };
  if (!target) {
    return { ...base, kind: "none", name: "", node: null };
  }
  const binding = metaBindingFor(target);
  return {
    ...base,
    kind: target.kind,
    name: target.name,
    node: target.node,
    path: [...target.path],
    instanceOnly: Boolean(binding),
  };
}

/**
 * A content key for the metadata panel. It hashes only what the editor shows
 * (the selected body's metadata/axis, the matching catalog entry and the
 * direct-parent declarations), never the whole document version. A save,
 * field edit or selection-only repaint therefore leaves the editor's inputs and
 * any pending text in place, while an accepted metadata edit, undo/redo or
 * registration changes this key and refreshes the panel.
 */
function metaEditorSignature(target) {
  if (!target) {
    return "none";
  }
  const node = target.node || {};
  const entry = target.kind === "module" ? catalogEntry(node.op) : null;
  let scopeDefs = null;
  if (target.path.length > 0 && state.doc) {
    try {
      const scope = getScope(state.doc, target.path);
      if (scope && isPlainObject(scope.paramDefs)) {
        scopeDefs = scope.paramDefs;
      }
    } catch {
      scopeDefs = null;
    }
  }
  const pick = (value) => (value === undefined ? null : value);
  try {
    return JSON.stringify([
      target.kind,
      target.path,
      target.name,
      Boolean(isLockedView()),
      Boolean(metaBindingFor(target)),
      pick(node.description),
      target.kind === "variable" ? pick(node.dtype) : null,
      target.kind === "variable" ? pick(node.shape) : null,
      pick(node.params),
      pick(node.paramDefs),
      pick(node.axis),
      target.kind === "module" ? String(node.op || "") : "",
      entry ? [entry.op, pick(entry.description), pick(entry.paramDefs), pick(entry.fields)] : null,
      scopeDefs,
    ]);
  } catch {
    return null;
  }
}

/**
 * Paint the metadata panel for the current single selection. The render key
 * is content-based, so save/field/selection-only repaints do not rebuild
 * inputs while an accepted metadata edit, undo/redo or registration refreshes them.
 * Descriptions never enter the graph signature: changing only a description
 * hits the cached graph and never re-routes.
 */
function renderMetaEditor() {
  const slot = els.metaEditorSlot;
  if (!slot || !metaEditor || typeof metaEditor.render !== "function") {
    return;
  }
  const target = metaSelectedTarget();
  const active = Boolean(target);
  slot.hidden = !active;
  const key = metaEditorSignature(target);
  if (state.metaRenderKey === key) {
    return;
  }
  const context = metaEditorContext();
  try {
    metaEditor.render(context);
    state.metaRenderKey = key;
  } catch (error) {
    state.metaRenderKey = null;
    renderErrors([issue("", "无法显示属性面板: " + messageOf(error))]);
  }
}
/** Validate and sanitise the incremental patch returned by the metadata editor. */
function metaValidateAxisPatch(clean, refDefs) {
  if (!metaOwn(clean, "axis") || clean.axis === undefined) {
    return;
  }
  const rawAxis = clean.axis;
  if (isPlainObject(rawAxis)) {
    if (Object.keys(rawAxis).length !== 1 || !metaOwn(rawAxis, "$param")) {
      throw new Error("axis 参数引用必须恰好是 {\"$param\": 参数名}");
    }
    const axisCheck = validateAxisControl({ mode: "ref", ref: rawAxis.$param }, refDefs);
    if (!axisCheck.ok) {
      throw new Error(axisCheck.error);
    }
    clean.axis = { $param: rawAxis.$param };
    return;
  }
  if (typeof rawAxis !== "number" || !Number.isSafeInteger(rawAxis)) {
    throw new Error("axis 必须是安全整数或 {\"$param\": 参数名} 引用");
  }
}

function metaCleanPatch(patch, target, instanceOnly) {
  if (!isPlainObject(patch)) {
    throw new Error("属性修改必须是对象");
  }
  const allowed = target.kind === "variable"
    ? ["description"]
    : target.kind === "module"
      ? ["description", "params", "axis"]
      : instanceOnly
        ? ["description", "params"]
        : ["description", "params", "paramDefs"];
  const allowedSet = new Set(allowed);
  const clean = {};
  for (const key of Object.keys(patch)) {
    if (!allowedSet.has(key)) {
      if (target.kind === "variable") {
        throw new Error("变量只支持修改描述，不支持属性 \"" + key + "\"");
      }
      if (instanceOnly) {
        throw new Error("绑定实例只允许修改描述和实例参数，不能修改 \"" + key + "\"");
      }
      throw new Error("不支持的属性 \"" + key + "\"");
    }
    const raw = patch[key];
    if (raw === undefined) {
      clean[key] = undefined;
      continue;
    }
    if (key === "description") {
      clean.description = metaCheckDescription(raw);
      continue;
    }
    if (key === "axis") {
      // axis is an integer, a {"$param": name} reference, or undefined to
      // unset it; it is validated below by the shared axis control helper.
      clean.axis = raw;
      continue;
    }
    if (!isPlainObject(raw)) {
      throw new Error((key === "params" ? "实例参数" : "参数定义") + "必须是对象");
    }
    const entries = {};
    for (const name of Object.keys(raw)) {
      if (raw[name] === undefined) {
        continue;
      }
      entries[name] = raw[name];
    }
    clean[key] = entries;
  }
  if (target.kind === "variable") {
    return clean;
  }
  let scope;
  try {
    scope = getScope(state.doc, target.path);
  } catch (error) {
    throw new Error(messageOf(error));
  }
  // References in a node's params resolve against the direct parent
  // subgraph's declarations (the scope that owns the selected node). The root
  // scope is not a subgraph, so no references are allowed there.
  const refDefs = target.path.length > 0 && scope && isPlainObject(scope.paramDefs)
    ? scope.paramDefs
    : {};
  const hasParams = metaOwn(clean, "params");
  const values = hasParams
    ? (clean.params === undefined ? {} : clean.params)
    : (isPlainObject(target.node.params) ? target.node.params : {});
  if (target.kind === "module") {
    const hasParamsPatch = metaOwn(clean, "params");
    if (!hasParamsPatch && isDraft(target.path, target.name)) {
      // A local draft may be configured before it is valid: a description-
      // or axis-only edit must not be blocked by yet-unfilled parameters.
      metaValidateAxisPatch(clean, refDefs);
      return clean;
    }
    const entry = catalogEntry(target.node.op);
    const rawDefs = entry && isPlainObject(entry.paramDefs) ? entry.paramDefs : {};
    const defsResult = validateSchemaDefs(rawDefs);
    if (!defsResult.ok) {
      throw new Error(metaSchemaErrors(defsResult, "算子参数定义不合法"));
    }
    const checked = validateSchemaParams(defsResult.defs, values, { refDefs });
    if (!checked.ok) {
      throw new Error(metaSchemaErrors(checked, "实例参数不合法"));
    }
    metaValidateAxisPatch(clean, refDefs);
    return clean;
  }
  const hasDefs = metaOwn(clean, "paramDefs");
  const rawDefs = hasDefs
    ? (clean.paramDefs === undefined ? {} : clean.paramDefs)
    : (isPlainObject(target.node.paramDefs) ? target.node.paramDefs : {});
  const defsResult = validateSchemaDefs(rawDefs);
  if (!defsResult.ok) {
    throw new Error(metaSchemaErrors(defsResult, "参数定义不合法"));
  }
  const checked = validateSchemaParams(defsResult.defs, values, { refDefs });
  if (!checked.ok) {
    throw new Error(metaSchemaErrors(checked, "实例参数不合法"));
  }
  return clean;
}

/** Apply already-validated incremental metadata to one cloned document. */
function metaMergeIntoDoc(doc, target, clean) {
  const scope = getScope(doc, target.path);
  let body;
  if (target.kind === "variable") {
    body = scope.variables[target.name];
    if (!body || typeof body !== "object") {
      throw new Error("变量 \"" + target.name + "\" 不存在");
    }
  } else {
    body = scope.modules[target.name];
    if (!body || typeof body !== "object") {
      throw new Error("节点 \"" + target.name + "\" 不存在");
    }
  }
  for (const key of Object.keys(clean)) {
    const value = clean[key];
    if (value === undefined) {
      if (metaOwn(body, key)) {
        delete body[key];
      }
    } else {
      Object.defineProperty(body, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return doc;
}

/**
 * The metadata editor's onApply. Mirrors the variable-edit flow: validate the
 * whole patch before state changes, wait for any pending field burst, refuse
 * while a save/lock/release is active, PUT the whole non-draft document through
 * the serialized chain, adopt the reply, and record one undo step. A local
 * draft module keeps its metadata edit local until promotion. Errors reject so
 * the editor keeps the user's input; they are also listed in the app errors.
 */
async function applyMetaPatch(patch) {
  if (!state.doc) {
    throw new Error("模型尚未加载");
  }
  if (state.releasePending) {
    throw new Error("正在释放子图，请稍候…");
  }
  if (isLockedView()) {
    throw new Error("锁定视图只读，不能修改属性描述或参数");
  }
  const requested = metaSelectedTarget();
  if (!requested) {
    throw new Error("没有选中的可编辑项");
  }
  if (requested.kind === "variable" && !isLocalVariable(requested.name)) {
    throw new Error("这是外层作用域的变量，只能在外层修改");
  }
  if (state.editBase !== null || state.fieldTimer !== null) {
    const flushed = await flushFieldEdits();
    if (!flushed || !state.doc) {
      throw new Error("当前字段修改尚未通过校验，请先修正后再编辑属性");
    }
  }
  if (state.releasePending || isLockedView()) {
    throw new Error("当前视图只读或正在切换，不能修改属性");
  }
  if (state.saving) {
    throw new Error("正在保存模型，请稍候…");
  }
  if (state.portStage && !portStageAllowsMeta(requested)) {
    throw new Error(portStageBlockedMessage());
  }
  if (documentBusy() && !portStageAllowsMeta(requested)) {
    throw new Error(busyMessage());
  }
  const target = metaSelectedTarget();
  if (!target || metaTargetKey(target) !== metaTargetKey(requested)) {
    throw new Error("当前选择已变化，请重新编辑属性");
  }
  if (target.kind === "variable" && !isLocalVariable(target.name)) {
    throw new Error("这是外层作用域的变量，只能在外层修改");
  }
  const instanceOnly = Boolean(metaBindingFor(target));
  let clean;
  try {
    clean = metaCleanPatch(patch, target, instanceOnly);
  } catch (error) {
    throw new Error(messageOf(error));
  }
  if (Object.keys(clean).length === 0) {
    return undefined;
  }
  const undoBefore = undoSnapshot();
  const undoEpoch = state.history.epoch;
  const undoPath = [...target.path];
  let local;
  try {
    local = metaMergeIntoDoc(cloneDoc(state.doc), target, clean);
  } catch (error) {
    throw new Error(messageOf(error));
  }
  if (target.kind === "module" && isDraft(target.path, target.name)) {
    // R7: edits to a local draft stay local until wiring promotes it.
    state.doc = local;
    state.metaRevision += 1;
    renderErrors([]);
    render();
    recordUndo("编辑属性", undoBefore, undoPath, undoEpoch);
    return undefined;
  }
  // Dynamic custom ports: a parameter change may alter the expected output
  // count of this leaf or of leaves inside a subgraph. Keep such a change
  // local as one port stage until the missing/extra output ports are supplied,
  // so no invalid document is PUT or saved. A blocked target (for example an
  // output-count parameter outside 1..64) is rejected before any state change.
  const localPortIssues = portIssuesNow(local);
  const blockedPort = localPortIssues.find((item) => item.plan.blocked);
  if (blockedPort) {
    const message = `${portScopeLabel(blockedPort.path, blockedPort.name)}：${blockedPort.plan.message}`;
    renderErrors([issue("", message)]);
    throw new Error(message);
  }
  if (localPortIssues.length > 0) {
    const originKey = JSON.stringify([...target.path, target.name]);
    const issueKeys = localPortIssues.map((item) => item.key);
    state.doc = local;
    state.docVersion += 1;
    state.metaRevision += 1;
    if (!state.portStage) {
      beginPortStage({
        undoBefore,
        undoPath,
        undoEpoch,
        label: "修改实例参数并补齐端口",
        target: { path: [...target.path], name: target.name },
      });
    }
    for (const key of [originKey, ...issueKeys]) {
      state.portStage.involved.add(key);
    }
    graphCache.signature = null;
    render();
    renderErrors([]);
    renderBusy();
    return undefined;
  }
  if (state.portStage) {
    // This parameter edit completed the staged transition: one whole-document
    // PUT commits the parameter and port changes together as one undo step.
    state.doc = local;
    state.docVersion += 1;
    state.metaRevision += 1;
    graphCache.signature = null;
    render();
    const committed = await commitPortStage("meta");
    if (!committed) {
      throw new Error("端口修改尚未通过服务端校验，请查看错误信息");
    }
    return undefined;
  }
  state.metaSaving = true;
  renderErrors([]);
  renderBusy();
  let reported = false;
  try {
    const payload = await putModel(() => {
      const body = withoutDrafts(state.doc);
      return metaMergeIntoDoc(body, target, clean);
    }, "meta");
    if (!accepted(payload)) {
      const errors = payloadErrors(payload, "无法更新属性");
      renderErrors(errors);
      reported = true;
      const message = errors.map((entry) => entry.message).filter(Boolean).join("；");
      throw new Error(message || "无法更新属性");
    }
    adoptShapes(payload);
    state.doc = withDrafts(payload.doc, state.doc);
    state.docVersion += 1;
    state.metaRevision += 1;
    state.metaSaving = false;
    render();
    recordUndo("编辑属性", undoBefore, undoPath, undoEpoch);
    return undefined;
  } catch (error) {
    if (!reported) {
      const message = messageOf(error);
      renderErrors([issue("", message.startsWith("无法") ? message : "无法更新属性: " + message)]);
    }
    throw error instanceof Error ? error : new Error(messageOf(error));
  } finally {
    state.metaSaving = false;
    renderBusy();
  }
}


async function createNode() {
  if (!state.doc || editBlocked()) {
    return;
  }
  const flushed = await flushFieldEdits();
  if (!flushed || !state.doc) {
    return;
  }
  const name = els.nodeName.value.trim();
  const op = els.nodeOp.value || state.pendingOp;
  // A blank name or the name shown for the selected module is not a new
  // name: open the existing operator dialog so its unique candidate, fields
  // and params can be confirmed. Only a name typed in this scope is explicit.
  const scopeKey = JSON.stringify(state.path);
  const autoName = name !== "" && els.nodeName.dataset.autoName === name;
  const carriedOver = els.nodeName.dataset.scope !== scopeKey;
  if (name === "" || autoName || carriedOver) {
    const dialogOp = op || (state.ops[0] ? state.ops[0].op : "");
    if (dialogOp !== op) {
      setPendingOp(dialogOp);
    }
    openOperatorDialog(dialogOp, null);
    return;
  }
  const undoBefore = undoSnapshot();
  const undoEpoch = state.history.epoch;
  const undoPath = [...state.path];
  let draft;
  try {
    draft = cloneDoc(state.doc);
    addModule(draft, state.path, name, op, [], [], catalogDefaults(op));
  } catch (error) {
    renderErrors([issue("", messageOf(error))]);
    return;
  }
  // Adding a draft must not move the nodes already on the canvas.
  const pinnedPositions = pinCurrentScopePositions();
  state.editBase = null;
  state.doc = draft;
  state.drafts.add(draftKey(state.path, name));
  const merged = new Map(state.positions);
  for (const [key, value] of pinnedPositions) {
    merged.set(key, value);
  }
  state.positions = merged;
  setPendingOp(op);
  renderErrors([]);
  setSelection([{ kind: "module", path: [...state.path], name }], "action");
  recordUndo("新建节点", undoBefore, undoPath, undoEpoch);
}

/** A subgraph name unused in the current scope: subgraph, subgraph2, ... */
function nextSubgraphName() {
  const scope = currentScope();
  if (scope === null) {
    return "subgraph";
  }
  let index = 1;
  let name = "subgraph";
  while (Object.hasOwn(scope.modules, name)) {
    index += 1;
    name = "subgraph" + index;
  }
  return name;
}

let subgraphNameEnterPending = false;

/**
 * Enter on the shared #subgraph-name follows the action that is actually
 * visible: the no-selection overview creates a blank subgraph; single-module
 * and multi selection run #group-selection when it is enabled; every other
 * mode or disabled button is inert. IME composition, held repeats and a busy
 * or already-pending request never fire a request; preventDefault stops the
 * implicit form submit without blocking the IME commit.
 */
function onSubgraphNameKeydown(event) {
  if (event.key !== "Enter" || event.isComposing || event.keyCode === 229
      || event.which === 229 || event.repeat) {
    return;
  }
  event.preventDefault();
  const action = subgraphNameEnterAction({
    mode: panelMode(state.detailsOpen, state.selection),
    key: event.key,
    composing: event.isComposing === true,
    keyCode: event.keyCode || 0,
    repeat: event.repeat === true,
    addDisabled: els.addSubgraph.disabled,
    groupDisabled: els.groupSelection.disabled,
    busy: documentBusy() || subgraphNameEnterPending,
  });
  if (action === "none" || subgraphNameEnterPending) {
    return;
  }
  subgraphNameEnterPending = true;
  const pending = action === "group" ? groupSelection() : addSubgraphFromForm(event);
  Promise.resolve(pending).finally(() => {
    subgraphNameEnterPending = false;
  });
}

/**
 * Create an empty subgraph and enter it. An empty subgraph is a valid
 * document, so unlike a draft node it goes through the normal whole-document
 * PUT and only enters the new scope after the server accepted it.
 */
async function addSubgraphFromForm(event) {
  if (event) {
    event.preventDefault();
  }
  if (!state.doc || editBlocked()) {
    return;
  }
  const path = [...state.path];
  const undoBefore = undoSnapshot();
  const undoEpoch = state.history.epoch;
  const name = els.subgraphName.value.trim() || nextSubgraphName();
  try {
    addSubgraph(cloneDoc(state.doc), path, name);
  } catch (error) {
    renderErrors([issue("", messageOf(error))]);
    return;
  }
  const version = state.docVersion;
  const pinnedPositions = pinCurrentScopePositions();
  try {
    const payload = await putModel(() => {
      const body = withoutDrafts(state.doc);
      addSubgraph(body, path, name);
      return body;
    }, "subgraph");
    if (!accepted(payload)) {
      renderErrors(payloadErrors(payload, "无法新建子图"));
      return;
    }
    adoptShapes(payload);
    if (state.docVersion === version) {
      state.doc = withDrafts(payload.doc, state.doc);
      state.docVersion += 1;
    }
    const merged = new Map(state.positions);
    for (const [key, value] of pinnedPositions) {
      merged.set(key, value);
    }
    state.positions = merged;
    recordUndo("新建子图", undoBefore, path, undoEpoch);
    els.subgraphName.value = "";
    els.subgraphName.blur();
    // Enter the new scope unless the user navigated away while saving.
    if (samePath(state.path, path)) {
      const scope = currentScope();
      if (scope !== null && isSubgraph(scope.modules[name])) {
        state.path = [...path, name];
        state.frame = null;
        renderErrors([]);
        setSelection(emptySelection(), "scope");
        return;
      }
    }
    renderErrors([]);
    render();
  } catch (error) {
    renderErrors([issue("", "无法新建子图: " + messageOf(error))]);
  }
}

/**
 * Delete the selected module or subgraph box. Deleting a leaf removes only
 * the operator: the output variable declarations and every downstream
 * connection are kept, readers included. Draft nodes are removed locally only
 * (R7); a real module or subgraph is deleted optimistically, with the PUT body
 * stripped of drafts. A rejected PUT restores the old document only when no
 * newer edit landed.
 */
async function deleteSelectedModule() {
  const initial = selectedNode();
  if (!initial || !state.doc || editBlocked()) {
    return;
  }
  const flushed = await flushFieldEdits();
  if (!flushed || !state.doc) {
    return;
  }
  const selected = selectedNode();
  if (
    !selected
    || selected.name !== initial.name
    || selected.kind !== initial.kind
  ) {
    return;
  }
  const undoBefore = undoSnapshot();
  const undoEpoch = state.history.epoch;
  const undoPath = [...state.path];
  const deletedPath = [...state.path, selected.name];
  const previous = snapshotLocal();
  const previousVersion = state.docVersion;
  const previousPositions = new Map(state.positions);
  let removedDrafts = new Set();
  let draft;
  try {
    draft = cloneDoc(previous.doc);
    removeModule(draft, state.path, selected.name);
    removedDrafts = draftKeysInSubtree(state.drafts, deletedPath);
  } catch (error) {
    renderErrors([issue("", messageOf(error))]);
    return;
  }
  state.editBase = null;
  renderErrors([]);
  if (isDraft(state.path, selected.name)) {
    state.drafts = withoutDraftSubtree(state.drafts, deletedPath);
    pruneOriginHints(state.originHints, deletedPath);
    forgetPositionsForDelete(state.path, selected.name, selected.kind);
    state.doc = draft;
    state.edgeStyles = pruneEdgeStyles(state.edgeStyles, state.doc);
    setSelection(emptySelection(), "delete");
    recordUndo("删除草稿", undoBefore, undoPath, undoEpoch);
    return;
  }
  state.doc = draft;
  state.docVersion = previousVersion + 1;
  state.drafts = withoutDraftSubtree(state.drafts, deletedPath);
  forgetPositionsForDelete(state.path, selected.name, selected.kind);
  setSelection(emptySelection(), "delete");
  const deleteVersion = state.docVersion;
  try {
    const payload = await putModel(() => withoutDrafts(state.doc), "delete");
    if (!accepted(payload)) {
      restoreAfterFailedDelete(
        previous, selected, deleteVersion, previousPositions, removedDrafts,
      );
      renderErrors(payloadErrors(payload, "无法删除节点"));
      return;
    }
    adoptShapes(payload);
    pruneOriginHints(state.originHints, deletedPath);
    if (state.docVersion === deleteVersion) {
      state.doc = withDrafts(payload.doc, state.doc);
      state.docVersion += 1;
    }
    state.edgeStyles = pruneEdgeStyles(state.edgeStyles, state.doc);
    render();
    recordUndo("删除节点", undoBefore, undoPath, undoEpoch);
  } catch (error) {
    restoreAfterFailedDelete(
      previous, selected, deleteVersion, previousPositions, removedDrafts,
    );
    renderErrors([issue("", `无法删除节点: ${messageOf(error)}`)]);
  }
}

/**
 * Undo an optimistic delete only when no newer server-relevant edit landed
 * while the PUT was in flight; otherwise keep the newer state and selection.
 * Drafts created during the flight are preserved, and subtree drafts removed
 * optimistically with the delete are restored from the snapshot.
 */
function restoreAfterFailedDelete(
  previous, selected, deleteVersion, previousPositions = null, removedDrafts = new Set(),
) {
  if (state.docVersion !== deleteVersion) {
    return;
  }
  const restored = restoreLocalAfterFailedDelete(
    previous, state.doc, state.drafts, removedDrafts,
  );
  state.doc = restored.doc;
  state.drafts = restored.drafts;
  state.docVersion += 1;
  if (previousPositions instanceof Map) {
    state.positions = new Map(previousPositions);
  }
  if (state.selection.length === 0) {
    setSelection([{
      kind: selected.kind,
      path: [...state.path],
      name: selected.name,
    }], "restore");
    return;
  }
  render();
}

/**
 * Delete the selected variable. The doc helper refuses a variable that any
 * port still wires, so the rule violation is shown as an error instead of a
 * bad PUT; an accepted delete follows the same optimistic PUT/rollback flow
 * as a module delete.
 */
async function deleteSelectedVariable() {
  const initial = selectedVariable();
  if (!initial || !state.doc || editBlocked()) {
    return;
  }
  if (!isLocalVariable(initial.name)) {
    renderErrors([issue("", "外层变量只能在外层作用域修改")]);
    return;
  }
  const flushed = await flushFieldEdits();
  if (!flushed || !state.doc) {
    return;
  }
  const selected = selectedVariable();
  if (!selected || selected.name !== initial.name) {
    return;
  }
  const undoBefore = undoSnapshot();
  const undoEpoch = state.history.epoch;
  const undoPath = [...state.path];
  const previous = snapshotLocal();
  const previousVersion = state.docVersion;
  const previousPositions = new Map(state.positions);
  let draft;
  try {
    draft = cloneDoc(previous.doc);
    removeVariable(draft, state.path, selected.name);
  } catch (error) {
    renderErrors([issue("", messageOf(error))]);
    return;
  }
  state.editBase = null;
  state.doc = draft;
  state.docVersion = previousVersion + 1;
  forgetPositionsForDelete(state.path, selected.name, "variable");
  renderErrors([]);
  setSelection(emptySelection(), "delete");
  const deleteVersion = state.docVersion;
  try {
    const payload = await putModel(() => withoutDrafts(state.doc), "delete");
    if (!accepted(payload)) {
      restoreAfterFailedVariableDelete(previous, selected, deleteVersion, previousPositions);
      renderErrors(payloadErrors(payload, "无法删除变量"));
      return;
    }
    adoptShapes(payload);
    if (state.docVersion === deleteVersion) {
      state.doc = withDrafts(payload.doc, state.doc);
      state.docVersion += 1;
    }
    render();
    recordUndo("删除变量", undoBefore, undoPath, undoEpoch);
  } catch (error) {
    restoreAfterFailedVariableDelete(previous, selected, deleteVersion, previousPositions);
    renderErrors([issue("", `无法删除变量: ${messageOf(error)}`)]);
  }
}

function restoreAfterFailedVariableDelete(previous, selected, deleteVersion, previousPositions = null) {
  if (state.docVersion !== deleteVersion) {
    return;
  }
  state.doc = restoreLocal(previous, state.doc);
  state.docVersion += 1;
  if (previousPositions instanceof Map) {
    state.positions = new Map(previousPositions);
  }
  if (state.selection.length === 0) {
    setSelection([{ kind: "variable", path: [...state.path], name: selected.name }], "restore");
    return;
  }
  render();
}

/**
 * Apply the variable form. R9: a variable edit starts only when no other
 * document mutation is pending, and while its PUT is in flight
 * `state.varSaving` keeps every cross-path control and field input blocked.
 */
async function applyVariableEdit(event) {
  event.preventDefault();
  if (editBlocked()) {
    return;
  }
  const selected = selectedVariable();
  if (!selected) {
    return;
  }
  if (!isLocalVariable(selected.name)) {
    renderErrors([issue("", "外层变量只能在外层作用域修改")]);
    return;
  }
  const patch = {
    dtype: els.varDtype.value.trim(),
    shape: parseShapeInput(els.varShape.value),
  };
  try {
    const check = withoutDrafts(state.doc);
    setVariable(check, state.path, selected.name, patch);
  } catch (error) {
    renderErrors([issue("", messageOf(error))]);
    return;
  }
  const undoBefore = undoSnapshot();
  const undoEpoch = state.history.epoch;
  const undoPath = [...state.path];
  state.varSaving = true;
  renderErrors([]);
  renderBusy();
  try {
    const payload = await putModel(() => {
      const body = withoutDrafts(state.doc);
      setVariable(body, state.path, selected.name, patch);
      return body;
    }, "variable");
    if (!accepted(payload)) {
      renderErrors(payloadErrors(payload, "无法更新模型"));
      return;
    }
    adoptShapes(payload);
    state.doc = withDrafts(payload.doc, state.doc);
    state.docVersion += 1;
    render();
    recordUndo("修改变量", undoBefore, undoPath, undoEpoch);
  } catch (error) {
    renderErrors([issue("", `无法更新模型: ${messageOf(error)}`)]);
  } finally {
    state.varSaving = false;
    renderBusy();
  }
}

/** Create a normal, unpinned v2 variable in the same clone as both edits. */
function appendWireOutput(draft, output, target) {
  const { modules } = getScope(draft, state.path);
  const source = modules[output.module];
  const sink = modules[target.module];
  const visible = visibleVariables(draft, state.path);
  const occupied = [...Object.keys(visible), ...Object.keys(modules)];
  const name = nextNodeName(`${output.module.slice(0, 48)}_out`, occupied);
  const neighbours = [source.outputs[0], source.inputs[0], sink.inputs[target.index], sink.inputs[0], sink.outputs[0]];
  const neighbour = neighbours.find(v => v && visible[v]?.dtype);
  const dtype = neighbour ? visible[neighbour].dtype : "float32";
  addVariable(draft, state.path, name, { dtype });
  setPort(draft, state.path, output.module, "outputs", output.index, name);
  return name;
}

/** A new output can fill a draft on either side, but never promote unrelated drafts. */
function wireDraftReady(draft, name) {
  const node = getScope(draft, state.path).modules[name];
  const plan = portPlanAt(draft, state.path, name);
  if (plan?.constrained) return plan.ready;
  const limits = builtinLimits(node);
  // Imported operators without metadata can be sources or sinks. Only the
  // server knows their arity; do not impose a one-input/one-output minimum.
  return !limits || (node.inputs.length >= limits.inputs.min && node.outputs.length >= limits.outputs.min);
}

/** One edit, including both ports when starting from an unbound output. */
async function wireVariable(variableName, target, output = null) {
  if (!state.doc) {
    renderBusy();
    return;
  }
  // A staged port transition may continue only on the modules it owns; every
  // other mutation stays blocked until it is completed or cancelled.
  const changes = output ? [output, target] : [target];
  const continuing = state.portStage !== null
    && changes.every(port => portStageAllowsModule(state.path, port.module));
  if (editBlocked() && !continuing) {
    if (state.portStage) {
      renderErrors([issue("", portStageBlockedMessage())]);
    }
    renderBusy();
    return;
  }
  const { modules } = getScope(state.doc, state.path);
  for (const port of changes) {
    const node = modules[port.module];
    const count = node?.[port.kind]?.length;
    if (port.append && port.index !== count) {
      renderErrors([issue("", "端口已变化，请重新连线")]);
      return;
    }
    if (port.index !== count) continue;
    const side = portPlanAt(state.doc, state.path, port.module)?.[port.kind];
    const max = builtinLimits(node)?.[port.kind]?.max;
    if (side?.appendAllowed === false || (max != null && count >= max)) {
      const label = port.kind === "outputs" ? "输出" : "输入";
      renderErrors([issue("", side?.appendReason || `${port.module} 的${label}端口已满`)]);
      return;
    }
  }
  const previousVariable = modules[target.module]?.[target.kind]?.[target.index];
  if (!output && previousVariable === variableName) return;
  const existingStage = state.portStage;
  const undoBefore = existingStage ? existingStage.undoBefore : undoSnapshot();
  const undoEpoch = existingStage ? existingStage.undoEpoch : state.history.epoch;
  const undoPath = existingStage ? existingStage.undoPath : [...state.path];
  const previous = snapshotLocal();
  const previousStyles = state.edgeStyles;
  let draft;
  let nextStyles;
  try {
    draft = cloneDoc(state.doc);
    if (output) variableName = appendWireOutput(draft, output, target);
    setPort(draft, state.path, target.module, target.kind, target.index, variableName);
    nextStyles = wireEdgeStyles(previousStyles, state.path, target, previousVariable, variableName);
  } catch (error) {
    renderErrors([issue("", messageOf(error))]);
    return;
  }
  state.doc = draft;
  state.edgeStyles = nextStyles;
  renderErrors([]);
  const afterPlan = portPlanAt(state.doc, state.path, target.module);
  if (!output && isDraft(state.path, target.module)) {
    // R7: draft-targeted wiring stays local. A still-incomplete new-mode
    // draft (for example one side of a matchInputs pair) is kept as a draft
    // without sending an invalid PUT.
    if (afterPlan && afterPlan.issues.length > 0) {
      renderErrors([issue("", `${portScopeLabel(state.path, target.module)}：${afterPlan.message}（草稿仅本地保留，补齐后自动提交）`)]);
      render();
      renderBusy();
      recordUndo("连线", undoBefore, undoPath, undoEpoch);
      return;
    }
    render();
    await promoteDraft(target.module);
    recordUndo("连线", undoBefore, undoPath, undoEpoch);
    return;
  }
  // Direct wiring may touch two drafts. Include just the newly complete ones in
  // the same PUT as any formal ports; unfinished operators stay on the canvas.
  const promote = output ? changes.filter(p => isDraft(state.path, p.module)
    && wireDraftReady(draft, p.module)) : [];
  const draftPair = output && changes.every(p => isDraft(state.path, p.module));
  if (draftPair && !promote.length) {
    render();
    recordUndo("连线", undoBefore, undoPath, undoEpoch);
    return;
  }
  const remainingDrafts = new Set(state.drafts);
  for (const port of promote) remainingDrafts.delete(draftKey(state.path, port.module));
  state.docVersion += 1;
  if (!output && afterPlan && afterPlan.blocked) {
    state.doc = restoreLocal(previous, state.doc);
    state.edgeStyles = previousStyles;
    state.docVersion += 1;
    renderErrors([issue("", afterPlan.message)]);
    render();
    return;
  }
  const remainingAfterWire = portIssuesNow(state.doc);
  if (remainingAfterWire.some((item) => item.plan.blocked)) {
    state.doc = previous.doc;
    state.edgeStyles = previousStyles;
    state.docVersion += 1;
    renderErrors([issue("", portIssuesDetail(remainingAfterWire))]);
    render();
    return;
  }
  if (promote.length && (existingStage || remainingAfterWire.length)) {
    // Both continuing and finishing a staged edit submit via state.drafts.
    // Cancelling the stage restores the original draft keys from undoBefore.
    state.drafts = remainingDrafts;
    omitFactoryNulls(state.doc);
  }
  if (remainingAfterWire.length > 0) {
    // Half of a coupled pair, or one of several leaves driven by a parent
    // parameter: keep the local document and styles, but do not PUT an
    // invalid graph. The banner tells which module still needs which side;
    // only the action that makes every count agree sends the single PUT.
    beginPortStage({
      undoBefore,
      undoPath,
      undoEpoch,
      label: existingStage ? existingStage.label : "追加端口",
      target: { path: [...state.path], name: target.module },
    });
    render();
    renderErrors([]);
    renderBusy();
    return;
  }
  if (existingStage) {
    // Every staged module agrees now: one whole-document PUT commits the
    // transition (and records a single undo step for the whole repair).
    render();
    await commitPortStage("wire");
    return;
  }
  const wireVersion = state.docVersion;
  render();
  try {
    const payload = await putModel(() => {
      const body = withoutDrafts(state.doc, remainingDrafts);
      if (promote.length) omitFactoryNulls(body);
      return body;
    }, "wire");
    if (!accepted(payload)) {
      // Match single-draft promotion: two local drafts can still be missing
      // required ports unknown to the catalog. Keep both ends editable.
      if (draftPair && state.docVersion === wireVersion) {
        renderErrors(payloadErrors(payload, "草稿尚未通过校验，请补齐端口"));
        recordUndo("连线", undoBefore, undoPath, undoEpoch);
        return;
      }
      if (state.docVersion === wireVersion) {
        state.edgeStyles = previousStyles;
      }
      restoreAfterFailedWire(previous, wireVersion, payloadErrors(payload, "无法连线"), Boolean(output));
      return;
    }
    adoptShapes(payload);
    if (state.docVersion === wireVersion) {
      state.drafts = remainingDrafts;
      state.doc = withDrafts(payload.doc, state.doc);
      state.docVersion += 1;
    }
    render();
    recordUndo("连线", undoBefore, undoPath, undoEpoch);
  } catch (error) {
    if (state.docVersion === wireVersion) {
      state.edgeStyles = previousStyles;
    }
    restoreAfterFailedWire(previous, wireVersion, [issue("", `无法连线: ${messageOf(error)}`)], Boolean(output));
  }
}

function restoreAfterFailedWire(previous, failedVersion, errors, restoreBothEnds = false) {
  renderErrors(errors);
  if (state.docVersion === failedVersion) {
    state.doc = restoreBothEnds ? previous.doc : restoreLocal(previous, state.doc);
    state.docVersion += 1;
    render();
  }
}

/**
 * A rejected port removal keeps the port and its wire because the local
 * snapshot is restored. Append one actionable rewire sentence to each located
 * validation error without replacing its reason, path or jump target. Network
 * or exception failures do not go through this helper, so they are never
 * described as a port-count or validation limit.
 */
function withPortRewireHint(errors) {
  const hint = "连接已保留。要改接，请从新变量的蓝色圆点拖到原端口。";
  return (Array.isArray(errors) ? errors : []).map((error) => {
    if (!error || typeof error.message !== "string" || error.message.includes("连接已保留")) {
      return error;
    }
    return { ...error, message: `${error.message} ${hint}` };
  });
}

/**
 * Right-click one existing port circle to remove that port. A local draft
 * keeps the change local and re-promotes (R7); a real module goes through the
 * same serialized PUT path as wiring, reverting to the snapshot if the server
 * rejects the shorter port list (for example an op that requires two inputs).
 */
async function removePortAt(target) {
  const continuing = state.doc !== null && state.portStage !== null
    && portStageAllowsModule(state.path, target.module);
  if (!state.doc || (editBlocked() && !continuing)) {
    // A locked bound instance is read-only: say why instead of silently
    // returning. A genuinely busy mutation chain keeps the in-flight status.
    if (state.doc && isLockedView() && !documentBusy()) {
      renderErrors([issue("", "当前为锁定的版本视图，端口只读，不能移除；如需修改请使用「编辑副本」。")]);
    } else if (state.portStage) {
      renderErrors([issue("", portStageBlockedMessage())]);
    } else {
      renderBusy();
    }
    return;
  }
  const beforePlan = portPlanAt(state.doc, state.path, target.module);
  if (beforePlan) {
    const side = target.kind === "outputs" ? beforePlan.outputs : beforePlan.inputs;
    if (side && side.removeAllowed === false) {
      // Below a minimum, inside a fixed count or fixed by a parameter: keep
      // the port, its wire and its styles untouched and explain the reason.
      renderErrors([issue("", side.removeReason || "不能移除该端口")]);
      return;
    }
  }
  const existingStage = state.portStage;
  const undoBefore = existingStage ? existingStage.undoBefore : undoSnapshot();
  const undoEpoch = existingStage ? existingStage.undoEpoch : state.history.epoch;
  const undoPath = existingStage ? existingStage.undoPath : [...state.path];
  const previous = snapshotLocal();
  const previousStyles = state.edgeStyles;
  let draft;
  let nextStyles;
  try {
    draft = cloneDoc(state.doc);
    removePort(draft, state.path, target.module, target.kind, target.index);
    nextStyles = removePortStyles(previousStyles, state.path, target);
  } catch (error) {
    const message = messageOf(error);
    // Right-click removes one port only. Keep the reader reason and spell out
    // that deleting the whole operator is a separate action which keeps the
    // variable and downstream connections; only then add the rewire step for
    // removing this output port specifically.
    const readerHint = target.kind === "outputs" && /仍被模块|读取/.test(message)
      ? " 右键仅移除端口。要删除整个算子，请单击算子框后按 Delete 或点『删除节点』，变量和下游连接会保留。若要保留算子而只移除该输出端口，请先改接读取它的输入端口。"
      : "";
    renderErrors([issue("", message + readerHint)]);
    return;
  }
  state.doc = draft;
  state.edgeStyles = nextStyles;
  state.docVersion += 1;
  renderErrors([]);
  const afterPlan = portPlanAt(state.doc, state.path, target.module);
  if (isDraft(state.path, target.module)) {
    // R7: draft-targeted edits stay local. Still-incomplete new-mode counts
    // stay a draft without a rejected PUT; they promote once complete.
    if (afterPlan && afterPlan.issues.length > 0) {
      renderErrors([issue("", `${portScopeLabel(state.path, target.module)}：${afterPlan.message}（草稿仅本地保留，补齐后自动提交）`)]);
      render();
      renderBusy();
      recordUndo("移除端口", undoBefore, undoPath, undoEpoch);
      return;
    }
    render();
    await promoteDraft(target.module);
    state.edgeStyles = pruneEdgeStyles(state.edgeStyles, state.doc);
    recordUndo("移除端口", undoBefore, undoPath, undoEpoch);
    return;
  }
  if (afterPlan && afterPlan.blocked) {
    state.doc = restoreLocal(previous, state.doc);
    state.edgeStyles = previousStyles;
    state.docVersion += 1;
    renderErrors([issue("", afterPlan.message)]);
    render();
    return;
  }
  const remainingAfterRemove = portIssuesNow(state.doc);
  if (remainingAfterRemove.some((item) => item.plan.blocked)) {
    state.doc = restoreLocal(previous, state.doc);
    state.edgeStyles = previousStyles;
    state.docVersion += 1;
    renderErrors([issue("", portIssuesDetail(remainingAfterRemove))]);
    render();
    return;
  }
  if (remainingAfterRemove.length > 0) {
    // Removing one side of a coupled pair (or an extra output after lowering
    // the count parameter): keep the local edit staged until every module
    // agrees, then commit once through the shared request chain.
    beginPortStage({
      undoBefore,
      undoPath,
      undoEpoch,
      label: existingStage ? existingStage.label : "移除端口",
      target: { path: [...state.path], name: target.module },
    });
    render();
    renderErrors([]);
    renderBusy();
    return;
  }
  if (existingStage) {
    render();
    await commitPortStage("port");
    return;
  }
  const removeVersion = state.docVersion;
  render();
  try {
    const payload = await putModel(() => withoutDrafts(state.doc), "port");
    if (!accepted(payload)) {
      if (state.docVersion === removeVersion) {
        state.edgeStyles = previousStyles;
      }
      restoreAfterFailedWire(previous, removeVersion, withPortRewireHint(payloadErrors(payload, "无法移除端口")));
      return;
    }
    adoptShapes(payload);
    if (state.docVersion === removeVersion) {
      state.doc = withDrafts(payload.doc, state.doc);
      state.docVersion += 1;
    }
    render();
    state.edgeStyles = pruneEdgeStyles(state.edgeStyles, state.doc);
    recordUndo("移除端口", undoBefore, undoPath, undoEpoch);
  } catch (error) {
    if (state.docVersion === removeVersion) {
      state.edgeStyles = previousStyles;
    }
    restoreAfterFailedWire(previous, removeVersion, [
      issue("", `无法移除端口: ${messageOf(error)}`),
    ]);
  }
}

/**
 * Promote a local draft node once wiring has made it valid: send it together
 * with the server document (other drafts excluded, R8 factory-null fallback
 * applied), and drop its draft key only after the server accepted it. A
 * rejected PUT means it is still invalid, so the wiring stays local-only.
 */
async function promoteDraft(name) {
  const path = [...state.path];
  const key = draftKey(path, name);
  if (!state.drafts.has(key)) {
    return;
  }
  const body = () => {
    const wire = withoutOtherDrafts(state.doc, path, name);
    omitFactoryNulls(wire);
    return wire;
  };
  try {
    const payload = await putModel(body, "wire");
    if (!accepted(payload)) {
      // Still invalid (for example not enough ports yet): keep it local.
      renderErrors(payloadErrors(payload, "草稿节点尚未通过校验"));
      renderBusy();
      return;
    }
    adoptShapes(payload);
    const remaining = new Set(state.drafts);
    remaining.delete(key);
    state.doc = withModules(payload.doc, state.doc, draftRefsFrom(remaining));
    state.drafts.delete(key);
    state.docVersion += 1;
    renderErrors([]);
    render();
  } catch (error) {
    renderErrors([issue("", `无法提升草稿节点: ${messageOf(error)}`)]);
    renderBusy();
  }
}

/** A PUT body that includes only the draft being promoted, not its siblings. */
function withoutOtherDrafts(doc, path, name) {
  const keep = draftKey(path, name);
  const keys = new Set([...state.drafts].filter((key) => key !== keep));
  return withoutModules(doc, draftRefsFrom(keys));
}

/** Create a variable with the default dtype and PUT it like any other edit. */
async function addVariableFromForm(event) {
  if (event) {
    event.preventDefault();
  }
  if (!state.doc || editBlocked()) {
    return;
  }
  const undoBefore = undoSnapshot();
  const undoEpoch = state.history.epoch;
  const undoPath = [...state.path];
  const name = els.newVarName.value.trim();
  let draft;
  try {
    draft = cloneDoc(state.doc);
    addVariable(draft, state.path, name, { dtype: "float32" });
  } catch (error) {
    renderErrors([issue("", messageOf(error))]);
    return;
  }
  const previous = snapshotLocal();
  const previousSelection = snapshotSelection();
  state.doc = draft;
  state.docVersion += 1;
  els.newVarName.value = "";
  renderErrors([]);
  setSelection([{ kind: "variable", path: [...state.path], name }], "action");
  const undoOk = await pushVariableChange(previous, previousSelection, state.docVersion, "无法新建变量");
  if (undoOk) {
    recordUndo("新建变量", undoBefore, undoPath, undoEpoch);
  }
}

/** Rename the selected variable (declaration plus visible port references). */
async function renameSelectedVariable(event) {
  if (event) {
    event.preventDefault();
  }
  if (!state.doc || editBlocked()) {
    return;
  }
  const selected = selectedVariable();
  if (!selected) {
    return;
  }
  if (!isLocalVariable(selected.name)) {
    renderErrors([issue("", "外层变量只能在外层作用域修改")]);
    return;
  }
  const undoBefore = undoSnapshot();
  const undoEpoch = state.history.epoch;
  const undoPath = [...state.path];
  const newName = els.varNewName.value.trim();
  let draft;
  try {
    draft = cloneDoc(state.doc);
    renameVariable(draft, state.path, selected.name, newName);
  } catch (error) {
    renderErrors([issue("", messageOf(error))]);
    return;
  }
  const previous = snapshotLocal();
  const previousSelection = snapshotSelection();
  const previousPositions = new Map(state.positions);
  const oldPositionKey = positionKey(state.path, "variable", selected.name);
  if (state.positions.has(oldPositionKey)) {
    const nextPositions = new Map(state.positions);
    const point = nextPositions.get(oldPositionKey);
    nextPositions.delete(oldPositionKey);
    nextPositions.set(positionKey(state.path, "variable", newName), point);
    state.positions = nextPositions;
  }
  state.doc = draft;
  state.docVersion += 1;
  els.varNewName.value = "";
  renderErrors([]);
  setSelection([{ kind: "variable", path: [...state.path], name: newName }], "action");
  const undoOk = await pushVariableChange(previous, previousSelection, state.docVersion, "无法重命名变量", previousPositions);
  if (undoOk) {
    recordUndo("重命名变量", undoBefore, undoPath, undoEpoch);
  }
}

/** Send the local variable declaration change and adopt or revert the reply. */
async function pushVariableChange(previous, previousSelection, version, fallback, previousPositions = null) {
  try {
    const payload = await putModel(() => withoutDrafts(state.doc), "variable");
    if (!accepted(payload)) {
      failVariableChange(previous, previousSelection, version, payloadErrors(payload, fallback), previousPositions);
      return false;
    }
    adoptShapes(payload);
    if (state.docVersion === version) {
      state.doc = withDrafts(payload.doc, state.doc);
      state.docVersion += 1;
    }
    render();
    return true;
  } catch (error) {
    failVariableChange(previous, previousSelection, version, [
      issue("", `${fallback}: ${messageOf(error)}`),
    ], previousPositions);
    return false;
  }
}

function failVariableChange(previous, previousSelection, version, errors, previousPositions = null) {
  renderErrors(errors);
  if (state.docVersion === version) {
    state.doc = restoreLocal(previous, state.doc);
    state.docVersion += 1;
    if (previousPositions instanceof Map) {
      state.positions = new Map(previousPositions);
    }
    setSelection(previousSelection, "restore");
  }
}

function snapshotSelection() {
  return normalizeSelection(state.selection);
}

// --- helpers --------------------------------------------------------------

function isSelected(kind, name) {
  return itemInSelection(state.selection, { kind, path: state.path, name });
}

/** Shape text for one variable: the server-derived shape first, then the pin. */
function displayedShape(variable, body) {
  // Scope shapes only: a nested variable that shadows a root name must never
  // borrow the root shape, so the root table is not a fallback below the root.
  const fromServer = currentScopeShapes()[variable.name];
  const shape = Array.isArray(fromServer)
    ? fromServer
    : (body && Array.isArray(body.shape) ? body.shape : variable.shape);
  return formatShape(shape) || "?";
}

/** The server's per-scope shape table for the scope currently shown. */
function currentScopeShapes() {
  const key = state.path.join("/");
  if (Object.hasOwn(state.scopeShapes, key)) {
    return state.scopeShapes[key];
  }
  // A legacy reply without scope tables still serves the root scope.
  return state.path.length === 0 ? state.shapes : {};
}

/** A non-empty shape declaration is a pin; unpinned inputs keep an empty []. */
function isPinned(body) {
  return Boolean(body && Array.isArray(body.shape) && body.shape.length > 0);
}

/** Keep only a plain name -> shape table from an API reply. */
function shapeTable(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

/** Keep only plain `scope path -> name -> shape` tables from an API reply. */
function scopeTable(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const table = {};
  for (const [key, shapes] of Object.entries(value)) {
    if (shapes && typeof shapes === "object" && !Array.isArray(shapes)) {
      table[key] = shapes;
    }
  }
  return table;
}

/** Adopt versioned-subgraph bindings and index warnings from a model payload. */
function adoptSubgraphs(payload) {
  if (!payload || !payload.subgraphs || typeof payload.subgraphs !== "object") {
    return [];
  }
  state.bindings = Array.isArray(payload.subgraphs.bindings) ? payload.subgraphs.bindings : [];
  return Array.isArray(payload.subgraphs.warnings) ? payload.subgraphs.warnings : [];
}

/** Adopt both shape views from an accepted reply: root-only and per-scope. */
function adoptShapes(payload) {
  state.shapes = shapeTable(payload.shapes);
  state.scopeShapes = scopeTable(payload.scope_shapes);
  adoptSubgraphs(payload);
}

/** Adopt a model payload returned by an applied insert/upgrade action. */
function adoptApplied(payload) {
  const pinnedPositions = pinCurrentScopePositions();
  adoptShapes(payload);
  state.doc = withDrafts(payload.doc, state.doc);
  state.docVersion += 1;
  const merged = new Map(state.positions);
  for (const [key, value] of pinnedPositions) {
    merged.set(key, value);
  }
  state.positions = merged;
  markServerChanged();
  renderErrors([]);
  render();
}

/** One drawable edge path from a list of line/cubic segments. */
function edgeEl(route) {
  return svgEl("path", {
    class: "edge",
    d: edgePathData(route.segments),
    "data-edge-module": route.module.name,
    "data-edge-kind": route.side,
    "data-edge-index": route.index,
    "data-edge-port": route.variable.name,
    "data-edge-from": route.fromVariable ? "variable" : "module",
  });
}

/** One open chevron on the port lead; routed edges keep their own path untouched. */
function arrowEl(route, arrow) {
  const [wing, tip, otherWing] = arrow.points;
  return svgEl("path", {
    class: "edge-arrow",
    d: `M ${round(wing.x)} ${round(wing.y)} L ${round(tip.x)} ${round(tip.y)} L ${round(otherWing.x)} ${round(otherWing.y)}`,
    "data-arrow-module": route.module.name,
    "data-arrow-kind": route.side,
    "data-arrow-index": route.index,
    "data-arrow-port": route.variable.name,
  });
}

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value !== null && value !== undefined) {
      node.setAttribute(name, String(value));
    }
  }
  return node;
}

function svgText(text, attrs) {
  const node = svgEl("text", attrs);
  node.textContent = text;
  return node;
}

function round(value) {
  return Math.round(value * 10) / 10;
}

// --- versioned subgraph library, publish and insert (Task 5) -------------

const publishUI = { busy: false, ctx: null };
let publishPreviewTimer = null;
const insertUI = { busy: false, ctx: null, paramForm: null };
let insertPreviewTimer = null;
const embeddedUI = { busy: false, ctx: null };
let embeddedPreviewTimer = null;

function publishDialogOpen() {
  return Boolean(els.publishDialog && els.publishDialog.open);
}

function insertDialogOpen() {
  return Boolean(els.insertDialog && els.insertDialog.open);
}

function libraryModules() {
  const lib = state.library;
  return lib && lib.available !== false && Array.isArray(lib.modules) ? lib.modules : [];
}

function showDialogErrors(ul, errors) {
  ul.replaceChildren();
  for (const error of errors || []) {
    const li = document.createElement("li");
    li.className = "error";
    const path = error && typeof error.path === "string" ? error.path : "";
    const message = error && typeof error.message === "string" ? error.message : "操作失败";
    if (path) {
      const location = document.createElement("span");
      location.className = "error-path";
      location.textContent = path;
      li.append(location);
    }
    const text = document.createElement("span");
    text.className = "error-message";
    text.textContent = message;
    li.append(text);
    ul.append(li);
  }
}

function clearPublishErrors() {
  els.publishErrors.replaceChildren();
}

function showPublishErrors(errors) {
  showDialogErrors(els.publishErrors, errors);
}

function clearInsertErrors() {
  els.insertErrors.replaceChildren();
}

function showInsertErrors(errors) {
  showDialogErrors(els.insertErrors, errors);
}

function renderPublishButton() {
  if (!els.publishSubgraph) {
    return;
  }
  const picked = soleSelection(state.selection, "subgraph");
  const selected = picked && samePath(picked.path, state.path) ? selectedSubgraph() : null;
  const available = Boolean(state.library && state.library.available !== false);
  const busy = documentBusy();
  const hasDrafts = state.drafts.size > 0;
  const locked = selected
    ? isSubgraphLocked(state.bindings, selected.path, selected.name)
    : null;
  const lockedView = Boolean(isLockedView());
  const blocked = editBlocked();
  const canPublish = Boolean(selected && available && !blocked && !hasDrafts && !locked);
  els.publishSubgraph.disabled = !canPublish;
  els.publishSubgraph.title = !selected
    ? "先单选一个普通子图"
    : lockedView
      ? "锁定视图只读，不能发布组合模块"
      : busy
        ? busyMessage()
        : hasDrafts
          ? "当前有未连线草稿，先完成连线再发布"
          : locked
            ? "绑定实例受保护，请先编辑副本或解除关联"
            : !available
              ? "组合模块库不可用"
              : "把选中的普通子图保存为组合模块版本";
}

// --- component palette and drop dialogs (Task 3) ---------------------------

// Shape ops this page registered (or learned from the server). Used only to
// fill in origins when an older server response omits them; never persisted.
const knownShapeOps = new Set();
const operatorUI = { busy: false, ctx: null };
const subgraphCopyUI = { busy: false, ctx: null };
let paletteBodyPress = null;
let paletteReturnFocus = null;

/** The palette item or group toggle represented by one focused element. */
function paletteFocusTargetOf(element) {
  if (!(element instanceof Element) || !els.palette || !els.palette.contains(element)) {
    return null;
  }
  const versionsToggle = element.closest(".palette-versions-toggle");
  if (versionsToggle instanceof HTMLElement) {
    const section = versionsToggle.closest("[data-palette-group]");
    return {
      key: null,
      group: section instanceof HTMLElement ? section.dataset.paletteGroup : null,
      versionToggle: versionsToggle.dataset.moduleId || null,
    };
  }
  const item = element.closest(".palette-item");
  if (item instanceof HTMLElement) {
    const section = item.closest("[data-palette-group]");
    return {
      key: typeof item.dataset.key === "string" && item.dataset.key !== "" ? item.dataset.key : null,
      group: section instanceof HTMLElement ? section.dataset.paletteGroup : null,
    };
  }
  const toggle = element.closest(".palette-group-toggle");
  if (toggle instanceof HTMLElement) {
    const section = toggle.closest("[data-palette-group]");
    return {
      key: null,
      group: section instanceof HTMLElement ? section.dataset.paletteGroup : null,
    };
  }
  return null;
}

function paletteFocusElement(target) {
  if (!target || !els.palette) {
    return null;
  }
  if (target.versionToggle) {
    const toggle = [...els.palette.querySelectorAll(".palette-versions-toggle")]
      .find((entry) => entry instanceof HTMLElement && entry.dataset.moduleId === target.versionToggle);
    if (toggle instanceof HTMLElement) {
      return toggle;
    }
  }
  if (target.key !== null) {
    const item = [...els.palette.querySelectorAll(".palette-item")].find((entry) => (
      entry instanceof HTMLElement && entry.dataset.key === target.key
    ));
    if (item instanceof HTMLElement) {
      return item;
    }
  }
  if (target.group) {
    const toggles = {
      builtin: els.builtinToggle,
      shape: els.shapeToggle,
      subgraphs: els.subgraphToggle,
      library: els.libraryToggle,
    };
    const toggle = toggles[target.group];
    if (toggle instanceof HTMLElement) {
      return toggle;
    }
  }
  return null;
}

/**
 * Return focus to a palette target only when focus was lost to body/null:
 * never steal from a dialog, another control or a newer action. preventScroll
 * keeps the list position stable, and the fallback toggle is not a form
 * control, so Ctrl+C/V and Delete keep working after a palette rebuild.
 */
function restorePaletteFocus(target) {
  if (!target || anyDialogOpen()) {
    return false;
  }
  const active = document.activeElement;
  if (active !== null && active !== document.body && active.isConnected) {
    return false;
  }
  const element = paletteFocusElement(target);
  if (!(element instanceof HTMLElement) || !element.isConnected) {
    return false;
  }
  element.focus({ preventScroll: true });
  return document.activeElement === element;
}

/** Remember the palette source of a component dialog so cancel/confirm return there. */
function rememberPaletteReturnFocus(item) {
  const activeTarget = paletteFocusTargetOf(document.activeElement);
  const key = item && typeof item.key === "string" && item.key !== "" ? item.key : null;
  if (activeTarget && (key === null || activeTarget.key === key)) {
    paletteReturnFocus = activeTarget;
    return;
  }
  paletteReturnFocus = key === null ? null : { key, group: null };
}

function restorePaletteReturnFocus() {
  const target = paletteReturnFocus;
  paletteReturnFocus = null;
  if (!target) {
    return false;
  }
  if (restorePaletteFocus(target)) {
    return true;
  }
  // Native dialog focus restoration can run just after the close event; retry
  // once on the next task, still only when focus has nowhere else to be.
  window.setTimeout(() => { restorePaletteFocus(target); }, 0);
  return false;
}

function rememberKnownShapeOps(ops) {
  knownShapeOps.clear();
  for (const entry of ops || []) {
    if (entry && entry.origin === "shape" && typeof entry.op === "string") {
      knownShapeOps.add(entry.op);
    }
  }
}

/** Shallow copies of catalog entries with a read-only origin for the palette. */
function annotateOpOrigins(ops) {
  return (Array.isArray(ops) ? ops : []).map((entry) => {
    if (!entry || typeof entry.op !== "string") {
      return entry;
    }
    if (entry.origin === "shape" || entry.origin === "module") {
      return entry;
    }
    return { ...entry, origin: knownShapeOps.has(entry.op) ? "shape" : "module" };
  });
}

/** Module names occupied in the current scope, including local draft nodes. */
function currentOccupiedModuleNames() {
  const occupied = new Set();
  const scope = currentScope();
  if (scope && scope.modules) {
    for (const name of Object.keys(scope.modules)) {
      occupied.add(name);
    }
  }
  for (const name of currentScopeDraftNames()) {
    occupied.add(name);
  }
  return occupied;
}

function setPaletteStatus(text) {
  const message = typeof text === "string" ? text : "";
  els.paletteStatus.textContent = message;
  els.paletteStatus.hidden = message === "";
}

/** Drop a status message once no visible item still carries that reason. */
function clearStalePaletteStatus(view) {
  if (!els.paletteStatus || els.paletteStatus.hidden) {
    return;
  }
  const text = els.paletteStatus.textContent;
  if (text === "") {
    return;
  }
  const active = view.groups.some((group) => group.items.some((item) => (
    item.disabled && item.reason === text
  )));
  if (!active) {
    setPaletteStatus("");
  }
}

function paletteViewState() {
  return paletteView({
    ops: state.ops,
    scope: currentScope(),
    path: state.path,
    bindings: state.bindings,
    library: state.library,
    draftsCount: state.drafts.size,
    busy: documentBusy(),
    locked: Boolean(isLockedView()),
    query: state.paletteQuery,
  });
}

function paletteDragGhost(item) {
  if (!item) {
    return null;
  }
  const ghost = document.createElement("div");
  ghost.className = "palette-ghost";
  ghost.setAttribute("aria-hidden", "true");
  ghost.textContent = item.label;
  return ghost;
}

function paletteMoveGhost(clientX, clientY) {
  const drag = state.paletteDrag;
  if (!drag || !drag.ghost) {
    return;
  }
  drag.ghost.style.transform = `translate(${Math.round(clientX + 12)}px, ${Math.round(clientY + 12)}px)`;
}

/** Whether a palette entry may start a drag right now; explains refusals. */
function paletteDragAllowed(item) {
  if (state.paletteDrag) {
    return false;
  }
  if (!item) {
    return false;
  }
  if (item.disabled) {
    setPaletteStatus(item.reason);
    return false;
  }
  if (state.pendingDrop || anyDialogOpen() || state.pointerDrag || state.marqueeDrag || state.wireDrag) {
    return false;
  }
  if (editBlocked()) {
    setPaletteStatus(isLockedView() ? "锁定视图只读，不能添加组件" : "正在同步修改，稍后再添加");
    return false;
  }
  if (!state.doc) {
    setPaletteStatus("模型尚未加载，稍后再添加");
    return false;
  }
  return true;
}

function detachPaletteDragListeners() {
  window.removeEventListener("pointermove", onPaletteDragMove);
  window.removeEventListener("pointerup", onPaletteDragEnd);
  window.removeEventListener("pointercancel", onPaletteDragCancel);
  window.removeEventListener("blur", onPaletteDragCancel);
  window.removeEventListener("keydown", onPaletteDragKey);
}

function detachPaletteBodyListeners() {
  window.removeEventListener("pointermove", onPaletteBodyMove);
  window.removeEventListener("pointerup", onPaletteBodyEnd);
  window.removeEventListener("pointercancel", onPaletteBodyCancel);
  window.removeEventListener("blur", onPaletteBodyCancel);
}

/** Tear down the drag without opening or writing anything. */
function finishPaletteDrag() {
  const drag = state.paletteDrag;
  detachPaletteDragListeners();
  detachPaletteBodyListeners();
  paletteBodyPress = null;
  state.paletteDrag = null;
  document.body.classList.remove("palette-dragging");
  if (drag && drag.ghost) {
    drag.ghost.remove();
  }
  els.canvas.classList.remove("drop-ready");
}

/** Swallow the one compatibility click a drag's pointer press may synthesise.
 * It stays armed until that click arrives, a fresh pointerdown starts, or a
 * keyboard activation (detail 0) opens an entry; a timer must not disarm it. */
function suppressPaletteClick() {
  state.paletteSuppressClick = true;
}

function onPaletteDragMove(event) {
  if (!state.paletteDrag) {
    return;
  }
  paletteMoveGhost(event.clientX, event.clientY);
  els.canvas.classList.toggle("drop-ready", insideCanvasClient(event.clientX, event.clientY));
}

function onPaletteDragKey(event) {
  if (event.key === "Escape") {
    event.preventDefault();
    cancelPaletteDrag();
  }
}

/** Drop: only inside the canvas content does the dialog open at the world point. */
function onPaletteDragEnd(event) {
  const drag = state.paletteDrag;
  if (!drag) {
    return;
  }
  const item = drag.item;
  const point = insideCanvasClient(event.clientX, event.clientY)
    ? canvasPointFromClient(event.clientX, event.clientY)
    : null;
  finishPaletteDrag();
  suppressPaletteClick();
  if (point) {
    openComponentDialog(item, point);
  }
}

function onPaletteDragCancel() {
  if (!state.paletteDrag) {
    return;
  }
  finishPaletteDrag();
  suppressPaletteClick();
}

function cancelPaletteDrag() {
  if (state.paletteDrag || paletteBodyPress) {
    finishPaletteDrag();
    suppressPaletteClick();
  }
}

/** Start a palette drag for one entry; ignores duplicates and blocked states. */
function startPaletteDrag(event, item) {
  if (state.paletteDrag) {
    return false;
  }
  if (!paletteDragAllowed(item)) {
    return false;
  }
  setPaletteStatus("");
  detachPaletteBodyListeners();
  paletteBodyPress = null;
  const ghost = paletteDragGhost(item);
  if (!ghost) {
    return false;
  }
  document.body.append(ghost);
  state.paletteDrag = {
    item,
    ghost,
    pointerId: event ? event.pointerId : null,
    startX: event ? event.clientX : 0,
    startY: event ? event.clientY : 0,
  };
  document.body.classList.add("palette-dragging");
  paletteMoveGhost(event ? event.clientX : 0, event ? event.clientY : 0);
  if (event) {
    els.canvas.classList.toggle("drop-ready", insideCanvasClient(event.clientX, event.clientY));
  }
  window.addEventListener("pointermove", onPaletteDragMove);
  window.addEventListener("pointerup", onPaletteDragEnd);
  window.addEventListener("pointercancel", onPaletteDragCancel);
  window.addEventListener("blur", onPaletteDragCancel);
  window.addEventListener("keydown", onPaletteDragKey);
  return true;
}

/** A mouse/pen press on the row body becomes a drag only after 5px. */
function beginPaletteBodyDrag(event, item) {
  if (!paletteDragAllowed(item)) {
    return;
  }
  paletteBodyPress = {
    item,
    startX: event.clientX,
    startY: event.clientY,
    pointerId: event.pointerId,
  };
  window.addEventListener("pointermove", onPaletteBodyMove);
  window.addEventListener("pointerup", onPaletteBodyEnd);
  window.addEventListener("pointercancel", onPaletteBodyCancel);
  window.addEventListener("blur", onPaletteBodyCancel);
}

function onPaletteBodyMove(event) {
  const press = paletteBodyPress;
  if (!press) {
    return;
  }
  if (Math.hypot(event.clientX - press.startX, event.clientY - press.startY) <= POINTER_DRAG_THRESHOLD) {
    return;
  }
  const item = press.item;
  detachPaletteBodyListeners();
  paletteBodyPress = null;
  if (event.cancelable) {
    event.preventDefault();
  }
  startPaletteDrag(event, item);
  if (state.paletteDrag) {
    onPaletteDragMove(event);
  }
}

function onPaletteBodyEnd() {
  detachPaletteBodyListeners();
  paletteBodyPress = null;
}

function onPaletteBodyCancel() {
  detachPaletteBodyListeners();
  paletteBodyPress = null;
}

/** The dedicated grip starts dragging immediately and keeps touch scrolling safe. */
function onPaletteGripPointerDown(event, item) {
  if (event.button !== 0) {
    return;
  }
  // A brand-new press retires any stale drag-click suppression.
  state.paletteSuppressClick = false;
  event.stopPropagation();
  if (!paletteDragAllowed(item)) {
    return;
  }
  // preventDefault stops the native focus, so focus the owning entry now:
  // after Esc + Enter its keyboard activation must still open the dialog.
  const owner = event.currentTarget instanceof Element
    ? event.currentTarget.closest(".palette-item")
    : null;
  if (owner instanceof HTMLElement) {
    owner.focus({ preventScroll: true });
  }
  event.preventDefault();
  startPaletteDrag(event, item);
}

/** Whole-row presses (mouse/pen) start a drag past the threshold; touch scrolls. */
function onPaletteItemPointerDown(event, item) {
  if (event.button !== 0) {
    return;
  }
  // A brand-new press retires any stale drag-click suppression.
  state.paletteSuppressClick = false;
  if (event.target instanceof Element && event.target.closest(".palette-grip")) {
    return;
  }
  if (state.paletteDrag || paletteBodyPress) {
    return;
  }
  if (item.disabled) {
    return;
  }
  if (event.pointerType === "touch") {
    // Touch scrolls the list; only its grip has touch-action: none for drags.
    return;
  }
  // Keep the entry focused so Esc then Enter can immediately open it again,
  // even while a compatibility click from the release is still pending.
  if (event.currentTarget instanceof HTMLElement) {
    event.currentTarget.focus({ preventScroll: true });
  }
  beginPaletteBodyDrag(event, item);
}

function onPaletteItemClick(event, item) {
  // Consume only the pointer click a drag may synthesise, however late it
  // arrives (even after Esc and a long hold). Keyboard activation reports
  // detail === 0, is never that compatibility click, and opens immediately.
  if (state.paletteSuppressClick && event.detail > 0) {
    state.paletteSuppressClick = false;
    event.preventDefault();
    return;
  }
  state.paletteSuppressClick = false;
  if (event.target instanceof Element && event.target.closest(".palette-grip")) {
    return;
  }
  if (state.paletteDrag) {
    event.preventDefault();
    return;
  }
  if (item.disabled) {
    event.preventDefault();
    setPaletteStatus(item.reason);
    return;
  }
  setPaletteStatus("");
  openComponentDialog(item, defaultDropPoint());
}

/** One palette entry: full-row click/keyboard, full-row mouse drag, and a grip. */
function paletteItemElement(item) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "palette-item";
  button.dataset.key = item.key;
  button.dataset.kind = item.kind;
  if (item.kind === "operator") {
    button.dataset.op = item.op;
    button.dataset.origin = item.origin;
  } else if (item.kind === "subgraph-copy") {
    button.dataset.source = item.source;
  } else if (item.kind === "library-insert") {
    button.dataset.moduleId = item.moduleId;
    button.dataset.version = String(item.version);
  }
  const grip = document.createElement("span");
  grip.className = "palette-grip";
  grip.setAttribute("aria-hidden", "true");
  grip.title = "拖到画布";
  grip.textContent = "⋮⋮";
  const body = document.createElement("span");
  body.className = "palette-item-body";
  const label = document.createElement("span");
  label.className = "palette-item-label";
  label.textContent = item.label;
  body.append(label);
  let meta = "";
  if (item.kind === "operator") {
    meta = item.origin === "shape" ? "形状算子" : "内置算子";
  } else if (item.kind === "subgraph-copy") {
    meta = "子图";
  } else if (item.kind === "library-insert" && item.category) {
    meta = item.category;
  }
  if (meta) {
    const tag = document.createElement("span");
    tag.className = "palette-item-meta";
    tag.textContent = meta;
    body.append(tag);
  }
  if (item.disabled) {
    button.classList.add("is-disabled");
    button.setAttribute("aria-disabled", "true");
    button.title = item.reason;
    const reason = document.createElement("span");
    reason.className = "palette-item-reason";
    reason.textContent = item.reason;
    body.append(reason);
  } else {
    button.title = "点击添加到画布中心，或拖到画布落点";
  }
  button.append(grip, body);
  button.addEventListener("click", (event) => onPaletteItemClick(event, item));
  button.addEventListener("pointerdown", (event) => onPaletteItemPointerDown(event, item));
  grip.addEventListener("pointerdown", (event) => onPaletteGripPointerDown(event, item));
  return button;
}

/** Group flat library items by moduleId; paletteView already sorts versions descending. */
function paletteLibraryEntries(items) {
  const groups = new Map();
  for (const item of items) {
    let group = groups.get(item.moduleId);
    if (!group) {
      group = { moduleId: item.moduleId, main: item, history: [] };
      groups.set(item.moduleId, group);
    } else {
      group.history.push(item);
    }
  }
  return [...groups.values()];
}

/** Fold or unfold one module's older versions (expansion is per moduleId). */
function togglePaletteVersions(moduleId) {
  if (state.paletteVersionExpanded.has(moduleId)) {
    state.paletteVersionExpanded.delete(moduleId);
  } else {
    state.paletteVersionExpanded.add(moduleId);
  }
  renderPaletteResults();
}

/** Sibling button that expands history without inserting or starting a drag. */
function paletteVersionToggleElement(entry, expanded) {
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "palette-versions-toggle";
  toggle.dataset.moduleId = entry.moduleId;
  const label = (expanded ? "收起 " : "展开 ") + entry.main.moduleName + " 的历史版本（" + entry.history.length + " 个）";
  toggle.setAttribute("aria-expanded", expanded ? "true" : "false");
  toggle.setAttribute("aria-label", label);
  toggle.title = label;
  toggle.addEventListener("click", (event) => onPaletteVersionsToggle(event, entry.moduleId));
  return toggle;
}

/** Toggle a version group; the click never inserts and never starts a drag. */
function onPaletteVersionsToggle(event, moduleId) {
  event.preventDefault();
  event.stopPropagation();
  togglePaletteVersions(moduleId);
}

/** Non-search library rows: latest-only main rows plus expanded history rows. */
function paletteLibraryRowElements(items) {
  return paletteLibraryEntries(items).flatMap((entry) => {
    if (entry.history.length === 0) {
      return [paletteItemElement(entry.main)];
    }
    const expanded = state.paletteVersionExpanded.has(entry.moduleId);
    const wrapper = document.createElement("div");
    wrapper.className = "palette-version-main";
    wrapper.append(paletteItemElement(entry.main), paletteVersionToggleElement(entry, expanded));
    if (!expanded) {
      return [wrapper];
    }
    return [wrapper, ...entry.history.map((item) => {
      const row = paletteItemElement(item);
      row.classList.add("palette-version-history");
      return row;
    })];
  });
}

/** Repaint only the four lists/empty states; never the search input or focus. */
function renderPaletteResults() {
  if (!els.palette) {
    return;
  }
  // Keyed focus capture: replacing the list buttons drops focus to body. Keep
  // the affected item/toggle key so a rebuilt list can restore it with
  // preventScroll, without touching the search value or stealing new focus.
  const focusTarget = paletteFocusTargetOf(document.activeElement);
  const view = paletteViewState();
  const searching = view.query !== "";
  const entries = [
    { id: "builtin", list: els.builtinOpList, toggle: els.builtinToggle },
    { id: "shape", list: els.shapeOpList, toggle: els.shapeToggle },
    { id: "subgraphs", list: els.paletteSubgraphList, toggle: els.subgraphToggle },
    { id: "library", list: els.paletteLibraryList, toggle: els.libraryToggle },
  ];
  const byId = new Map(view.groups.map((group) => [group.id, group]));
  for (const entry of entries) {
    const group = byId.get(entry.id);
    if (!group || !entry.list || !entry.toggle) {
      continue;
    }
    // While a search is active, matching groups start open and the headers
    // collapse the filtered results through search-only flags. Clearing the
    // query restores the untouched pre-search collapse state.
    const expanded = searching
      ? group.items.length > 0 && !state.paletteSearchCollapsed[group.id]
      : !state.paletteCollapsed[group.id];
    entry.toggle.setAttribute("aria-expanded", expanded ? "true" : "false");
    entry.list.hidden = !expanded;
    if (group.items.length === 0) {
      const empty = document.createElement("p");
      empty.className = "palette-group-empty";
      empty.textContent = group.emptyText;
      if (group.id === "library") {
        const warning = state.library && state.library.warning;
        if (warning && typeof warning.message === "string") {
          empty.title = "组合模块库不可用：" + warning.message;
        }
      }
      entry.list.replaceChildren(empty);
      continue;
    }
    const rows = group.id === "library" && !searching
      ? paletteLibraryRowElements(group.items)
      : group.items.map(paletteItemElement);
    entry.list.replaceChildren(...rows);
  }
  const query = state.paletteQuery.trim();
  els.paletteEmpty.hidden = !view.empty;
  els.paletteEmpty.textContent = view.empty
    ? (searching ? `没有匹配“${query}”的组件` : "暂无可添加的组件")
    : "";
  els.paletteClear.hidden = state.paletteQuery === "";
  clearStalePaletteStatus(view);
  if (focusTarget) {
    restorePaletteFocus(focusTarget);
  }
}

function renderPalette() {
  if (!els.palette) {
    return;
  }
  els.palette.hidden = !state.paletteOpen;
  els.paletteToggle.setAttribute("aria-expanded", state.paletteOpen ? "true" : "false");
  if (els.shell) {
    els.shell.classList.toggle("palette-open", state.paletteOpen);
  }
  renderPaletteResults();
  // The palette owns the library entry now, so keep the publish entry in sync
  // from here as well (selection, library availability, drafts and busy).
  renderPublishButton();
}

/** Show/hide only the palette container: no canvas repaint and no focus change. */
function togglePalette() {
  state.paletteOpen = !state.paletteOpen;
  els.palette.hidden = !state.paletteOpen;
  els.paletteToggle.setAttribute("aria-expanded", state.paletteOpen ? "true" : "false");
  if (els.shell) {
    els.shell.classList.toggle("palette-open", state.paletteOpen);
  }
}

function resetPaletteSearchCollapsed() {
  state.paletteSearchCollapsed = { builtin: false, shape: false, subgraphs: false, library: false };
}

function onPaletteSearchInput() {
  state.paletteQuery = els.paletteSearch.value;
  if (state.paletteQuery.trim() === "") {
    resetPaletteSearchCollapsed();
  }
  renderPaletteResults();
}

function onPaletteSearchKeydown(event) {
  if (event.key !== "Escape" || els.paletteSearch.value === "") {
    return;
  }
  event.preventDefault();
  clearPaletteSearch();
}

function clearPaletteSearch() {
  state.paletteQuery = "";
  els.paletteSearch.value = "";
  resetPaletteSearchCollapsed();
  renderPaletteResults();
}

function togglePaletteGroup(group) {
  if (!Object.hasOwn(state.paletteCollapsed, group)) {
    return;
  }
  if (state.paletteQuery.trim() !== "") {
    // Search mode: collapse or reopen only the current filtered results. The
    // pre-search flags stay untouched so clearing the query restores them.
    const view = paletteViewState();
    const current = view.groups.find((entry) => entry.id === group);
    if (!current || current.items.length === 0) {
      setPaletteStatus("该分组在当前搜索下没有可折叠的结果");
      return;
    }
    state.paletteSearchCollapsed[group] = !state.paletteSearchCollapsed[group];
  } else {
    state.paletteCollapsed[group] = !state.paletteCollapsed[group];
  }
  renderPaletteResults();
}

function clearPendingDrop() {
  state.pendingDrop = null;
}

function releaseDialogOpen() {
  return Boolean(els.releaseDialog && els.releaseDialog.open === true);
}

function anyDialogOpen() {
  return opDialogOpen() || publishDialogOpen() || insertDialogOpen() || upgradeDialogOpen()
    || operatorDialogOpen() || subgraphCopyDialogOpen() || releaseDialogOpen();
}

/**
 * The single entry from a palette click/drop into its confirm dialog. Any
 * open modal or a pending drop refuses; a successful open records exactly one
 * pending world point, cleared when the dialog cancels or commits.
 */
function openComponentDialog(item, point) {
  if (!item || !point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    return false;
  }
  if (opDialogOpen() || publishDialogOpen() || insertDialogOpen() || upgradeDialogOpen()
      || operatorDialogOpen() || subgraphCopyDialogOpen() || releaseDialogOpen()
      || state.pendingDrop || state.paletteDrag) {
    setPaletteStatus("请先完成当前弹窗或拖动");
    return false;
  }
  if (state.pointerDrag || state.marqueeDrag || state.wireDrag) {
    return false;
  }
  if (item.disabled) {
    setPaletteStatus(item.reason);
    return false;
  }
  if (editBlocked()) {
    setPaletteStatus(isLockedView() ? "锁定视图只读，不能添加组件" : "正在同步修改，稍后再添加");
    return false;
  }
  if (!state.doc) {
    setPaletteStatus("模型尚未加载，稍后再添加");
    return false;
  }
  setPaletteStatus("");
  rememberPaletteReturnFocus(item);
  state.pendingDrop = { item, point: { x: point.x, y: point.y }, token: Symbol() };
  let opened = false;
  if (item.kind === "operator") {
    opened = openOperatorDialog(item.op, state.pendingDrop.point);
  } else if (item.kind === "subgraph-blank" || item.kind === "subgraph-copy") {
    opened = openSubgraphCopyDialog(item.source || null, state.pendingDrop.point);
  } else if (item.kind === "library-insert") {
    opened = openInsertDialog(item.moduleId, String(item.version), state.pendingDrop.point);
  }
  if (!opened) {
    state.pendingDrop = null;
    paletteReturnFocus = null;
  }
  return opened;
}

// --- operator drop dialog ---------------------------------------------------

function operatorDialogOpen() {
  return Boolean(els.operatorDialog && els.operatorDialog.open);
}

function clearOperatorErrors() {
  els.operatorErrors.replaceChildren();
}

function showOperatorErrors(errors) {
  showDialogErrors(els.operatorErrors, errors);
}

function closeOperatorDialog(force) {
  if (!operatorDialogOpen()) {
    return;
  }
  if (!force && operatorUI.busy) {
    return;
  }
  clearPendingDrop();
  resetOperatorParamForm();
  els.operatorDialog.close();
}

/** Destroy the add-operator parameter form and clear its stable slot. */
function resetOperatorParamForm() {
  if (operatorUI.paramForm && typeof operatorUI.paramForm.destroy === "function") {
    try {
      operatorUI.paramForm.destroy();
    } catch {
      // A disposed form must never keep the dialog from closing.
    }
  }
  operatorUI.paramForm = null;
  if (els.operatorParamsSlot) {
    els.operatorParamsSlot.hidden = true;
    els.operatorParamsSlot.replaceChildren();
  }
}

/** A short catalog-type hint under each operator field, e.g. 整数 · 可留空. */
function operatorFieldHint(field) {
  const type = fieldType(field);
  const label = type === "int" ? "整数"
    : type === "float" ? "小数"
      : type === "bool" ? "布尔"
        : type === "str" ? "文本"
          : "JSON";
  return field && field.required === true ? label : label + " · 可留空";
}

function openOperatorDialog(op, point) {
  if (anyDialogOpen()) {
    setPaletteStatus("请先完成当前弹窗");
    return false;
  }
  if (!state.doc) {
    setPaletteStatus("模型尚未加载，稍后再添加");
    return false;
  }
  if (editBlocked()) {
    setPaletteStatus(isLockedView() ? "锁定视图只读，不能添加组件" : "正在同步修改，稍后再添加");
    return false;
  }
  const entry = catalogEntry(op);
  if (!entry) {
    setPaletteStatus("算子不存在或尚未加载");
    return false;
  }
  const fields = catalogFields(op);
  const pending = state.pendingDrop;
  operatorUI.ctx = {
    op,
    point: point || null,
    token: pending ? pending.token : null,
    fields,
  };
  operatorUI.busy = false;
  clearOperatorErrors();
  els.operatorDialogTitle.textContent = "添加算子 · " + op;
  els.operatorOpName.textContent = op;
  els.operatorName.value = nextNodeName(op, currentOccupiedModuleNames());
  const defaults = catalogDefaults(op);
  const rows = fields.map((field) => fieldRow(defaults, field));
  for (let index = 0; index < rows.length; index += 1) {
    const field = fields[index];
    if (fieldType(field) === "bool") {
      continue;
    }
    rows[index].append(fieldHint(operatorFieldHint(field)));
  }
  if (rows.length === 0) {
    const hint = document.createElement("p");
    hint.className = "field-hint";
    hint.textContent = "此算子没有可配置字段。";
    els.operatorFields.replaceChildren(hint);
  } else {
    els.operatorFields.replaceChildren(...rows);
  }
  // Parameterised shape ops expose no ordinary catalog fields for params.
  // Render the shared value form so required-without-default values can be
  // filled before the draft is created instead of blocking on a missing field.
  resetOperatorParamForm();
  const paramDefs = entry && isPlainObject(entry.paramDefs) ? entry.paramDefs : {};
  if (els.operatorParamsSlot && Object.keys(paramDefs).length > 0) {
    try {
      operatorUI.paramForm = createParamValuesForm({
        container: els.operatorParamsSlot,
        defs: paramDefs,
        values: {},
        outerDefs: paramFormOuterDefs(),
        description: "",
        showDescription: false,
      });
      operatorUI.paramForm.render();
      els.operatorParamsSlot.hidden = false;
    } catch (error) {
      resetOperatorParamForm();
      showOperatorErrors([issue("", "无法显示算子参数表单: " + messageOf(error))]);
    }
  }
  els.operatorDialog.showModal();
  els.operatorName.focus();
  els.operatorName.select();
  return true;
}

/** Read the generated inputs as raw strings (bool as a real boolean). */
function collectOperatorRawFields() {
  const raw = {};
  for (const input of els.operatorFields.querySelectorAll("input[data-field]")) {
    const type = fieldType({ type: input.dataset.type || "json" });
    let value = input.value;
    try {
      const parsed = readFieldValue(input, type);
      if (type === "bool") {
        value = Boolean(parsed);
      }
    } catch {
      // operatorFieldValues reports the same located issue for this field.
    }
    raw[input.dataset.field] = value;
  }
  return raw;
}

function submitOperatorDialog(event) {
  if (event) {
    event.preventDefault();
  }
  const ctx = operatorUI.ctx;
  if (!ctx || !operatorDialogOpen() || operatorUI.busy) {
    return;
  }
  clearOperatorErrors();
  if (!state.doc) {
    showOperatorErrors([issue("", "模型尚未加载，不能添加组件")]);
    return;
  }
  if (editBlocked()) {
    showOperatorErrors([issue("", isLockedView() ? "锁定视图只读，不能添加组件" : "正在同步修改，稍后再添加")]);
    return;
  }
  const name = els.operatorName.value.trim();
  if (name === "") {
    showOperatorErrors([issue("name", "名称必填")]);
    return;
  }
  if (currentOccupiedModuleNames().has(name)) {
    showOperatorErrors([issue("name", `名称 "${name}" 已被占用，请换一个名称`)]);
    return;
  }
  const result = operatorFieldValues(ctx.fields, collectOperatorRawFields());
  if (!result.ok) {
    showOperatorErrors(result.issues.map((entry) => issue(entry.field, entry.message)));
    return;
  }
  let params = {};
  if (operatorUI.paramForm) {
    let read = null;
    try {
      read = operatorUI.paramForm.read();
    } catch (error) {
      showOperatorErrors([issue("", messageOf(error))]);
      return;
    }
    if (!read || read.valid === false) {
      const issues = normalizeFormIssues(read && read.errors);
      showOperatorErrors(issues.length > 0
        ? issues
        : [issue("", "实例参数不合法或缺少必填参数")]);
      return;
    }
    params = isPlainObject(read.params) ? read.params : {};
  }
  const undoBefore = undoSnapshot();
  const undoEpoch = state.history.epoch;
  const undoPath = [...state.path];
  const draft = cloneDoc(state.doc);
  try {
    addModule(draft, state.path, name, ctx.op, [], [], result.values);
    if (Object.keys(params).length > 0) {
      const added = getScope(draft, state.path).modules[name];
      Object.defineProperty(added, "params", {
        value: params,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  } catch (error) {
    showOperatorErrors([issue("", messageOf(error))]);
    return;
  }
  const path = [...state.path];
  const item = { kind: "module", path, name };
  state.editBase = null;
  state.doc = draft;
  state.drafts.add(draftKey(path, name));
  const point = ctx.point || defaultDropPoint();
  placeItemAt(item, point, "center");
  clearPendingDrop();
  closeOperatorDialog(true);
  renderErrors([]);
  selectAndLocate(item);
  recordUndo("新建节点", undoBefore, undoPath, undoEpoch);
}

// --- ordinary subgraph drop dialog ------------------------------------------

function subgraphCopyDialogOpen() {
  return Boolean(els.subgraphCopyDialog && els.subgraphCopyDialog.open);
}

function clearSubgraphCopyErrors() {
  els.subgraphCopyErrors.replaceChildren();
}

function showSubgraphCopyErrors(errors) {
  showDialogErrors(els.subgraphCopyErrors, errors);
}

function closeSubgraphCopyDialog(force) {
  if (!subgraphCopyDialogOpen()) {
    return;
  }
  if (!force && subgraphCopyUI.busy) {
    return;
  }
  clearPendingDrop();
  els.subgraphCopyDialog.close();
}

/** Pure preview of the names a copy would create; it never writes any state. */
function refreshSubgraphCopySummary() {
  const ctx = subgraphCopyUI.ctx;
  if (!ctx) {
    return;
  }
  if (!ctx.source || !els.subgraphCopyContent.checked) {
    els.subgraphCopySummary.textContent = "仅创建空白子图";
    return;
  }
  const name = els.subgraphCopyName.value.trim();
  const plan = buildCopyPlan([{ kind: "subgraph", name: ctx.source }], { modules: { [ctx.source]: name } });
  if (!plan.ok) {
    const first = Array.isArray(plan.issues) && plan.issues.length ? plan.issues[0] : null;
    els.subgraphCopySummary.textContent = "无法复制：" + (first && first.message ? first.message : "请检查名称");
    return;
  }
  const created = plan.created && Array.isArray(plan.created.variables) ? plan.created.variables : [];
  els.subgraphCopySummary.textContent = "输出变量将新建：" + (created.length ? created.join("、") : "无");
}

function setSubgraphCopyBusy(busy) {
  subgraphCopyUI.busy = busy;
  els.subgraphCopyName.disabled = busy;
  els.subgraphCopyCancel.disabled = busy;
  els.subgraphCopyClose.disabled = busy;
  els.subgraphCopySubmit.disabled = busy;
  const ctx = subgraphCopyUI.ctx;
  els.subgraphCopyContent.disabled = busy || !ctx || !ctx.source;
}

function openSubgraphCopyDialog(source, point) {
  if (anyDialogOpen()) {
    setPaletteStatus("请先完成当前弹窗");
    return false;
  }
  if (!state.doc) {
    setPaletteStatus("模型尚未加载，稍后再添加");
    return false;
  }
  if (editBlocked()) {
    setPaletteStatus(isLockedView() ? "锁定视图只读，不能添加组件" : "正在同步修改，稍后再添加");
    return false;
  }
  const hasSource = typeof source === "string" && source !== "";
  if (hasSource) {
    const scope = currentScope();
    if (scope === null || !Object.hasOwn(scope.modules, source) || !isSubgraph(scope.modules[source])) {
      setPaletteStatus("该子图已不存在，请刷新列表");
      return false;
    }
  }
  const pending = state.pendingDrop;
  subgraphCopyUI.ctx = {
    source: hasSource ? source : null,
    point: point || null,
    token: pending ? pending.token : null,
  };
  subgraphCopyUI.busy = false;
  clearSubgraphCopyErrors();
  els.subgraphCopyTitle.textContent = hasSource ? "复制子图" : "新建空白子图";
  els.subgraphCopyContent.closest(".field-bool").hidden = !hasSource;
  els.subgraphCopyContent.checked = hasSource;
  els.subgraphCopyContent.disabled = !hasSource;
  els.subgraphCopyName.value = hasSource
    ? copyName(source, currentOccupiedModuleNames())
    : nextSubgraphName();
  els.subgraphCopyName.disabled = false;
  els.subgraphCopySubmit.disabled = false;
  els.subgraphCopyCancel.disabled = false;
  els.subgraphCopyClose.disabled = false;
  refreshSubgraphCopySummary();
  els.subgraphCopyDialog.showModal();
  els.subgraphCopyName.focus();
  els.subgraphCopyName.select();
  return true;
}

async function submitSubgraphCopy(event) {
  if (event) {
    event.preventDefault();
  }
  const ctx = subgraphCopyUI.ctx;
  if (!ctx || subgraphCopyUI.busy || !subgraphCopyDialogOpen()) {
    return;
  }
  clearSubgraphCopyErrors();
  if (!state.doc) {
    showSubgraphCopyErrors([issue("", "模型尚未加载，不能添加组件")]);
    return;
  }
  if (editBlocked()) {
    showSubgraphCopyErrors([issue("", isLockedView() ? "锁定视图只读，不能添加组件" : "正在同步修改，稍后再添加")]);
    return;
  }
  const name = els.subgraphCopyName.value.trim();
  if (name === "") {
    showSubgraphCopyErrors([issue("name", "名称必填")]);
    return;
  }
  const occupied = new Set(currentScope() && currentScope().modules ? Object.keys(currentScope().modules) : []);
  for (const draftName of currentScopeDraftNames()) {
    occupied.add(draftName);
  }
  if (occupied.has(name)) {
    showSubgraphCopyErrors([issue("name", `名称 "${name}" 已被占用，请换一个名称`)]);
    return;
  }
  const source = ctx.source;
  const copy = Boolean(source) && els.subgraphCopyContent.checked;
  const path = [...state.path];
  const point = ctx.point || defaultDropPoint();
  if (!copy) {
    // Unchecked copy (or the blank entry) creates an empty subgraph via one PUT.
    try {
      addSubgraph(cloneDoc(state.doc), state.path, name);
    } catch (error) {
      showSubgraphCopyErrors([issue("", messageOf(error))]);
      return;
    }
    subgraphCopyUI.busy = true;
    setSubgraphCopyBusy(true);
    const version = state.docVersion;
    let payload = null;
    let failure = null;
    try {
      payload = await putModel(() => {
        const body = withoutDrafts(state.doc);
        addSubgraph(body, path, name);
        return body;
      }, "subgraph");
    } catch (error) {
      failure = [issue("", "无法新建子图: " + messageOf(error))];
    }
    subgraphCopyUI.busy = false;
    setSubgraphCopyBusy(false);
    if (failure) {
      showSubgraphCopyErrors(failure);
      return;
    }
    if (!accepted(payload)) {
      showSubgraphCopyErrors(payloadErrors(payload, "无法新建子图"));
      return;
    }
    const undoBefore = undoSnapshot();
    const undoEpoch = state.history.epoch;
    adoptShapes(payload);
    if (state.docVersion === version) {
      state.doc = withDrafts(payload.doc, state.doc);
      state.docVersion += 1;
    }
    const item = { kind: "subgraph", path, name };
    placeItemAt(item, point, "center");
    clearPendingDrop();
    closeSubgraphCopyDialog(true);
    renderErrors([]);
    selectAndLocate(item);
    recordUndo("新建空白子图", undoBefore, path, undoEpoch);
    return;
  }

  // Content copy: one plan, one PUT (through applyCopyPlan), placed at the drop.
  const plan = buildCopyPlan([{ kind: "subgraph", name: source }], { modules: { [source]: name } });
  if (!plan.ok) {
    showSubgraphCopyErrors(appIssues(plan, "无法复制子图"));
    return;
  }
  const nextLayout = layoutScope(plan.doc, path);
  const entry = (nextLayout.modules || []).find((module) => module.kind === "subgraph" && module.name === name);
  if (!entry) {
    showSubgraphCopyErrors([issue("", "无法计算新子图的落点，请重试")]);
    return;
  }
  const targetLeft = point.x - entry.w / 2;
  const targetTop = point.y - entry.h / 2;
  let positions = new Map([[
    positionKey(path, "subgraph", name),
    { x: targetLeft, y: targetTop },
  ]]);
  // The new subgraph root lands at the drop centre: shift its derived output
  // variables by the same source-root -> target-root world delta so the
  // copied graph keeps its geometry relative to the moved root.
  const sourceLayout = positionedLayout();
  const sourceRoot = layoutEntryFor(sourceLayout, { kind: "subgraph", name: source });
  if (sourceRoot) {
    positions = offsetVariablePositions(
      positions, path, sourceLayout, plan.variableMap,
      targetLeft - sourceRoot.x, targetTop - sourceRoot.y,
    );
  }
  subgraphCopyUI.busy = true;
  setSubgraphCopyBusy(true);
  const result = await applyCopyPlan(plan, positions);
  subgraphCopyUI.busy = false;
  setSubgraphCopyBusy(false);
  if (!result || result.ok !== true) {
    showSubgraphCopyErrors(result && Array.isArray(result.issues) ? result.issues : [issue("", "无法复制子图")]);
    return;
  }
  const item = { kind: "subgraph", path, name };
  clearPendingDrop();
  closeSubgraphCopyDialog(true);
  renderErrors([]);
  selectAndLocate(item);
}


function cancelPublishPreview() {
  if (publishPreviewTimer !== null) {
    clearTimeout(publishPreviewTimer);
    publishPreviewTimer = null;
  }
}

/** Debounced preview after an embed toggle, so the port table tracks it. */
function schedulePublishPreview() {
  cancelPublishPreview();
  publishPreviewTimer = setTimeout(() => {
    publishPreviewTimer = null;
    if (!publishDialogOpen() || !publishUI.ctx) {
      return;
    }
    if (publishUI.busy) {
      schedulePublishPreview();
      return;
    }
    requestPublishPreview();
  }, 280);
}

function markPublishDirty() {
  const ctx = publishUI.ctx;
  if (!ctx) {
    return;
  }
  ctx.dirty = true;
  ctx.token = null;
  els.publishSubmit.disabled = true;
}

/**
 * Selecting another publish target must not carry stale metadata, options,
 * inheritance or a token across identities. Refill name/category from the
 * library record by moduleId, restore the saved new-module draft when going
 * back, clear every old inherit choice and rebuild row options for the new
 * target. The user re-previews before the submit can become enabled again.
 */
function onPublishTargetChange() {
  const ctx = publishUI.ctx;
  if (!ctx || publishUI.busy) {
    return;
  }
  cancelPublishPreview();
  const nextTarget = els.publishTarget.value || "";
  if ((ctx.targetId || "") === nextTarget) {
    return;
  }
  const transition = switchPublishTarget({
    targetId: ctx.targetId || "",
    name: els.publishName.value,
    category: els.publishCategory.value,
    rows: ctx.rows,
    newDraft: ctx.newDraft,
  }, libraryModules(), nextTarget, ctx.name);
  ctx.targetId = transition.targetId;
  ctx.newDraft = transition.newDraft;
  ctx.rows = transition.rows;
  ctx.token = transition.token;
  ctx.body = transition.body;
  ctx.preview = transition.preview;
  ctx.canApply = transition.canApply;
  ctx.dirty = transition.dirty;
  els.publishName.value = transition.name;
  els.publishCategory.value = transition.category;
  renderPublishRows(ctx.rows);
  renderPublishDiff(null);
  clearPublishErrors();
  syncPublishSubmit();
}

function syncPublishSubmit() {
  const ctx = publishUI.ctx;
  const can = !publishUI.busy && Boolean(ctx && ctx.token && ctx.canApply === true && !ctx.dirty);
  els.publishSubmit.disabled = !can;
}

function syncPublishEmbeddedControls() {
  const ctx = publishUI.ctx;
  if (!ctx || !els.publishRows) {
    return;
  }
  for (const rowEl of els.publishRows.querySelectorAll(".subgraph-port-row")) {
    const key = rowEl.getAttribute("data-key");
    const row = ctx.rows.find((candidate) => candidate && candidate.key === key);
    if (!row) {
      continue;
    }
    const inherit = rowEl.querySelector("select.row-control");
    if (inherit) {
      inherit.disabled = publishUI.busy || (row.direction !== "output" && row.embedded === true);
    }
  }
}

function setPublishBusy(busy) {
  publishUI.busy = busy;
  for (const el of [els.publishName, els.publishCategory, els.publishTarget, els.publishPreview, els.publishCancel, els.publishClose]) {
    if (el) {
      el.disabled = busy;
    }
  }
  for (const control of els.publishRows.querySelectorAll("input,select,button")) {
    control.disabled = busy;
  }
  if (busy) {
    els.publishSubmit.disabled = true;
  } else {
    syncPublishSubmit();
  }
  syncPublishEmbeddedControls();
}

function movePublishRow(index, delta) {
  const ctx = publishUI.ctx;
  if (!ctx || !Array.isArray(ctx.rows)) {
    return;
  }
  const rows = ctx.rows;
  const row = rows[index];
  if (!row) {
    return;
  }
  const sameDir = rows.map((r, i) => (r && r.direction === row.direction ? i : -1)).filter((i) => i >= 0);
  const posInDir = sameDir.indexOf(index);
  const targetPos = posInDir + delta;
  if (posInDir < 0 || targetPos < 0 || targetPos >= sameDir.length) {
    return; // already at the same-direction boundary: no wrap, no move
  }
  const swapIndex = sameDir[targetPos];
  const tmp = rows[index];
  rows[index] = rows[swapIndex];
  rows[swapIndex] = tmp;
  // The request order changed: drop the stale preview token and repaint.
  markPublishDirty();
  renderPublishRows(rows);
}

function renderPublishRows(rows) {
  const container = els.publishRows;
  container.replaceChildren();
  const list = Array.isArray(rows) ? rows : [];
  list.forEach((row, index) => {
    const el = document.createElement("div");
    el.className = "subgraph-row subgraph-port-row";
    el.setAttribute("data-direction", row.direction === "output" ? "output" : "input");
    el.setAttribute("data-key", row.key);

    const sameDir = list
      .map((r, i) => (r && r.direction === row.direction ? i : -1))
      .filter((i) => i >= 0);
    const isFirst = index === sameDir[0];
    const isLast = index === sameDir[sameDir.length - 1];
    const dirLabel = row.direction === "output" ? "输出" : "输入";
    const isInput = row.direction !== "output";
    const embedded = isInput && row.embedded === true;
    el.classList.toggle("is-embedded", embedded);

    const head = document.createElement("div");
    head.className = "row-head";

    const upBtn = document.createElement("button");
    upBtn.type = "button";
    upBtn.className = "row-order row-up";
    upBtn.textContent = "↑";
    upBtn.setAttribute("aria-label", dirLabel + " " + row.key + " 上移");
    upBtn.disabled = isFirst || publishUI.busy;
    upBtn.addEventListener("click", () => movePublishRow(index, -1));

    const downBtn = document.createElement("button");
    downBtn.type = "button";
    downBtn.className = "row-order row-down";
    downBtn.textContent = "↓";
    downBtn.setAttribute("aria-label", dirLabel + " " + row.key + " 下移");
    downBtn.disabled = isLast || publishUI.busy;
    downBtn.addEventListener("click", () => movePublishRow(index, 1));

    const dir = document.createElement("span");
    dir.className = "row-dir";
    dir.textContent = dirLabel;
    const title = document.createElement("span");
    title.className = "row-title";
    title.textContent = row.key;
    head.append(upBtn, downBtn, dir, title);

    let inheritSelect = null;
    if (isInput) {
      const toggle = document.createElement("label");
      toggle.className = "row-embedded-toggle";
      toggle.title = "内嵌为组合模块内部变量：不作为对外输入端口，插入实例时可分别设置 dtype 和 shape";
      const check = document.createElement("input");
      check.type = "checkbox";
      check.className = "row-embedded-check";
      check.checked = embedded;
      check.setAttribute("aria-label", "内嵌输入 " + row.key);
      const labelText = document.createElement("span");
      labelText.textContent = "内嵌";
      toggle.append(check, labelText);
      check.addEventListener("change", () => {
        const ctx = publishUI.ctx;
        if (!ctx) {
          return;
        }
        row.embedded = check.checked;
        el.classList.toggle("is-embedded", row.embedded);
        if (inheritSelect) {
          inheritSelect.disabled = row.embedded || publishUI.busy;
        }
        markPublishDirty();
        schedulePublishPreview();
      });
      head.append(toggle);
    }
    el.append(head);

    const nameInput = document.createElement("input");
    nameInput.className = "row-control";
    nameInput.value = row.name;
    nameInput.setAttribute("aria-label", dirLabel + " " + row.key + " 显示名");
    nameInput.addEventListener("input", () => {
      row.name = nameInput.value;
      markPublishDirty();
    });
    el.append(nameInput);

    if (Array.isArray(row.options) && row.options.length) {
      const inherit = document.createElement("select");
      inheritSelect = inherit;
      inherit.className = "row-control";
      inherit.disabled = embedded || publishUI.busy;
      inherit.add(new Option("新建端口（不继承）", ""));
      for (const opt of row.options) {
        inherit.add(new Option("继承 " + opt.name, opt.portId));
      }
      inherit.value = row.inherit || "";
      inherit.addEventListener("change", () => {
        row.inherit = inherit.value;
        markPublishDirty();
      });
      el.append(inherit);
    }

    container.append(el);
  });
}

function renderPublishDiff(preview, request) {
  const el = els.publishDiff;
  const parts = [];
  if (preview) {
    if (preview.duplicate) {
      parts.push("内容与已有版本 v" + (preview.existingVersion != null ? preview.existingVersion : "") + " 相同，将幂等返回该版本，不新增版本。");
    } else if (preview.nextVersion) {
      const tail = preview.existingVersion ? "（当前最新 v" + preview.existingVersion + "）" : "（首个版本）";
      parts.push("将发布为 v" + preview.nextVersion + tail + "。");
    }
    const embeddedNote = embeddedPublishNote(preview, request);
    if (embeddedNote) {
      parts.push(embeddedNote);
    }
    const warning = publishMetadataWarning(preview, request);
    if (warning) {
      parts.push(warning);
    }
  }
  el.textContent = parts.join(" ");
  el.hidden = parts.length === 0;
}

function publishRequestBody() {
  const ctx = publishUI.ctx;
  const targetId = els.publishTarget.value;
  const body = {
    path: ctx.path,
    name: ctx.name,
    moduleName: els.publishName.value.trim(),
    category: els.publishCategory.value.trim(),
    target: { moduleId: targetId || null },
  };
  if (ctx.rows.length > 0) {
    const request = publishPortsRequest(ctx.rows);
    body.ports = request.ports;
    body.portMap = request.portMap;
    if (request.embeddedInputs.length > 0) {
      body.embeddedInputs = request.embeddedInputs;
    }
  }
  return body;
}

async function requestPublishPreview() {
  const ctx = publishUI.ctx;
  if (!ctx || !publishDialogOpen() || publishUI.busy) {
    return;
  }
  cancelPublishPreview();
  const seq = ++ctx.seq;
  setPublishBusy(true);
  clearPublishErrors();
  const body = publishRequestBody();
  let payload = null;
  let failure = null;
  try {
    payload = await postAction("/api/subgraphs/publish/preview", body, "publish");
  } catch (error) {
    failure = [issue("", "无法预览发布: " + messageOf(error))];
  }
  setPublishBusy(false);
  if (seq !== ctx.seq || !publishDialogOpen()) {
    return;
  }
  if (failure) {
    showPublishErrors(failure);
    ctx.token = null;
    ctx.canApply = false;
    syncPublishSubmit();
    return;
  }
  if (!payload || payload.ok !== true) {
    showPublishErrors(payloadErrors(payload, "无法预览发布"));
    ctx.token = null;
    ctx.canApply = false;
    syncPublishSubmit();
    return;
  }
  const preview = payload.preview || {};
  // The preview omits candidates selected as embedded inputs; merging keeps
  // the full input list (so boxes can be unchecked), the chosen order/names
  // and any inheritance that still exists on the target.
  const rows = mergePublishRows(ctx.rows, preview.candidates || [], preview.previousPorts || null);
  ctx.rows = rows;
  ctx.body = body;
  ctx.preview = preview;
  ctx.token = preview.token || null;
  ctx.canApply = preview.canApply === true;
  ctx.dirty = false;
  renderPublishRows(rows);
  renderPublishDiff(preview, body);
  const previewErrors = Array.isArray(preview.errors) ? preview.errors : [];
  if (preview.canApply === false || previewErrors.length) {
    showPublishErrors(previewErrors.length ? previewErrors : [issue("", "当前子图无法发布")]);
  } else {
    clearPublishErrors();
  }
  syncPublishSubmit();
}

function openPublishDialog() {
  if (anyDialogOpen() || state.paletteDrag || state.pendingDrop || state.releasePending) {
    return;
  }
  const selected = selectedSubgraph();
  if (!selected || !state.doc || editBlocked() || state.drafts.size > 0) {
    return;
  }
  if (isSubgraphLocked(state.bindings, selected.path, selected.name)) {
    return;
  }
  if (!state.library || state.library.available === false) {
    return;
  }
  const { path, name } = selected;
  cancelPublishPreview();
  publishUI.ctx = {
    path: [...path], name, token: null, body: null, canApply: false,
    dirty: false, rows: [], seq: 0,
    targetId: "", newDraft: { name, category: "" }, preview: null,
  };
  els.publishName.value = name;
  els.publishCategory.value = "";
  const target = els.publishTarget;
  const hint = state.originHints.get(originKey(path, name));
  const targetOptions = publishTargetOptions(hint, libraryModules());
  target.replaceChildren(...targetOptions.map((option) => new Option(option.label, option.value)));
  target.value = "";
  els.publishDiff.hidden = true;
  els.publishDiff.textContent = "";
  clearPublishErrors();
  els.publishSubmit.disabled = true;
  els.publishDialog.showModal();
  requestPublishPreview();
}

function closePublishDialog(force) {
  if (!publishDialogOpen()) {
    return;
  }
  if (!force && publishUI.busy) {
    return;
  }
  cancelPublishPreview();
  els.publishDialog.close();
}

async function submitPublish(event) {
  if (event) {
    event.preventDefault();
  }
  const ctx = publishUI.ctx;
  if (!ctx || publishUI.busy || !ctx.token || ctx.dirty || ctx.canApply !== true) {
    return;
  }
  publishUI.busy = true;
  setPublishBusy(true);
  clearPublishErrors();
  const body = { ...ctx.body, expected: ctx.token };
  let payload = null;
  let failure = null;
  try {
    payload = await postAction("/api/subgraphs/publish", body, "publish");
  } catch (error) {
    failure = [issue("", "发布失败: " + messageOf(error))];
  }
  publishUI.busy = false;
  setPublishBusy(false);
  if (failure) {
    showPublishErrors(failure);
    return;
  }
  if (!payload || payload.ok !== true) {
    showPublishErrors(payloadErrors(payload, "发布失败"));
    ctx.token = null;
    ctx.dirty = true;
    syncPublishSubmit();
    return;
  }
  if (payload.library && Array.isArray(payload.library.modules)) {
    state.library = { available: true, modules: payload.library.modules, warning: null };
    renderPalette();
  }
  state.originHints.delete(originKey(ctx.path, ctx.name));
  closePublishDialog(true);
  resetUndo();
  renderErrors([]);
}

function markInsertDirty() {
  const ctx = insertUI.ctx;
  if (!ctx) {
    return;
  }
  ctx.dirty = true;
  ctx.token = null;
  ctx.canApply = false;
  // Any in-flight preview was for the previous text: make its reply stale so
  // typing in the embedded fields never lets an old token win.
  ctx.seq += 1;
  syncInsertSubmit();
}

function syncInsertSubmit() {
  const ctx = insertUI.ctx;
  const can = !insertUI.busy && Boolean(ctx && ctx.token && ctx.canApply === true && !ctx.dirty);
  els.insertSubmit.disabled = !can;
}

function setInsertBusy(busy) {
  insertUI.busy = busy;
  for (const el of [els.insertName, els.insertPreview, els.insertCancel, els.insertClose]) {
    if (el) {
      el.disabled = busy;
    }
  }
  for (const control of els.insertRows.querySelectorAll("input,select,button")) {
    control.disabled = busy;
  }
  setContainerControlsBusy(els.insertParamsSlot, busy);
  if (busy) {
    els.insertSubmit.disabled = true;
  } else {
    syncInsertSubmit();
  }
}

function renderInsertRows(rows, visible) {
  const container = els.insertRows;
  container.replaceChildren();
  const names = Object.keys(visible || {}).sort();
  for (const row of rows) {
    const el = document.createElement("div");
    el.className = "subgraph-row";
    el.setAttribute("data-port", row.name || row.portId);

    const head = document.createElement("div");
    head.className = "row-head";
    const dir = document.createElement("span");
    dir.className = "row-dir";
    dir.textContent = row.direction === "output" ? "输出" : "输入";
    const title = document.createElement("span");
    title.className = "row-title";
    title.textContent = row.name;
    head.append(dir, title);
    el.append(head);

    if (row.direction === "input") {
      const select = document.createElement("select");
      select.className = "row-control";
      select.add(new Option("未绑定（请选择变量）", ""));
      for (const n of names) {
        select.add(new Option(n, n));
      }
      select.value = row.binding && row.binding.name ? row.binding.name : "";
      select.addEventListener("change", () => {
        row.binding = select.value ? { name: select.value } : null;
        markInsertDirty();
        scheduleInsertPreview();
      });
      el.append(select);
    } else {
      const input = document.createElement("input");
      input.className = "row-control";
      input.value = row.binding && row.binding.name ? row.binding.name : "";
      input.setAttribute("aria-label", "输出 " + row.name + " 的新变量名");
      input.addEventListener("input", () => {
        const value = input.value.trim();
        row.binding = value ? { name: value, create: true } : null;
        markInsertDirty();
        scheduleInsertPreview();
      });
      el.append(input);
    }

    container.append(el);
  }
}

/** Read the insert dialog's embedded rows relative to the version defaults. */
function readInsertEmbedded() {
  const ctx = insertUI.ctx;
  if (!ctx || !Array.isArray(ctx.embeddedRows) || ctx.embeddedRows.length === 0) {
    return { ok: true, values: {}, errors: [], hasChanges: false };
  }
  return embeddedRequestValues(ctx.embeddedRows, {
    baseline: ctx.embeddedDefaults || {},
    defaults: ctx.embeddedDefaults || {},
  });
}

/** Show the insert dialog's embedded-variable editor (hidden when none). */
function renderInsertEmbedded(rows) {
  if (!els.insertEmbedded || !els.insertEmbeddedRows) {
    return;
  }
  const ctx = insertUI.ctx;
  if (ctx) {
    ctx.embeddedElements = new Map();
  }
  els.insertEmbeddedRows.replaceChildren();
  const list = Array.isArray(rows) ? rows : [];
  els.insertEmbedded.hidden = list.length === 0;
  if (!ctx || list.length === 0) {
    return;
  }
  for (const row of list) {
    const refs = buildEmbeddedRow(row, {
      onInput: () => {
        if (insertUI.ctx !== ctx || insertUI.busy) {
          return;
        }
        markInsertDirty();
        applyEmbeddedRowHints(ctx.embeddedElements, list, null, true);
        scheduleInsertPreview();
      },
      onEnter: () => {
        if (insertUI.ctx !== ctx || insertUI.busy) {
          return;
        }
        if (insertPreviewTimer !== null) {
          clearTimeout(insertPreviewTimer);
          insertPreviewTimer = null;
        }
        requestInsertPreview();
      },
    });
    els.insertEmbeddedRows.append(refs.root);
    ctx.embeddedElements.set(row.key, refs);
  }
  applyEmbeddedRowHints(ctx.embeddedElements, list, null, false);
}

/** Clear the insert dialog's embedded editor when the dialog closes. */
function clearInsertEmbedded() {
  if (els.insertEmbedded) {
    els.insertEmbedded.hidden = true;
  }
  if (els.insertEmbeddedRows) {
    els.insertEmbeddedRows.replaceChildren();
  }
}

/** Disable the embedded editor only while the insert apply itself is in flight. */
function setInsertEmbeddedDisabled(disabled) {
  if (!els.insertEmbeddedRows) {
    return;
  }
  for (const control of els.insertEmbeddedRows.querySelectorAll("input,button")) {
    control.disabled = Boolean(disabled);
  }
  if (!disabled) {
    const ctx = insertUI.ctx;
    for (const row of ctx && Array.isArray(ctx.embeddedRows) ? ctx.embeddedRows : []) {
      const refs = ctx.embeddedElements && ctx.embeddedElements.get(row.key);
      if (refs) {
        refs.reset.disabled = !row.hasDefault;
      }
    }
  }
}

/** Update inferred-shape hints after an insert preview; never rebuild inputs. */
function refreshInsertEmbeddedHints(ctx, preview, instanceName) {
  if (!ctx || !ctx.embeddedElements || !Array.isArray(ctx.embeddedRows) || ctx.embeddedRows.length === 0) {
    return;
  }
  const hints = embeddedShapeHints(preview, ctx.embeddedRows, {
    path: ctx.path, name: instanceName,
  });
  applyEmbeddedRowHints(ctx.embeddedElements, ctx.embeddedRows, hints, false);
}

/** Destroy the insert dialog's shared parameter form and clear its slot. */
function resetInsertParamForm() {
  if (insertUI.paramForm && typeof insertUI.paramForm.destroy === "function") {
    try {
      insertUI.paramForm.destroy();
    } catch {
      // Disposal is best-effort; the slot below is always cleared.
    }
  }
  insertUI.paramForm = null;
  if (els.insertParamsSlot) {
    els.insertParamsSlot.hidden = true;
    els.insertParamsSlot.replaceChildren();
  }
}

/** Read the insert parameter/description form; empty values stay omitted. */
function readInsertParams() {
  if (!insertUI.paramForm) {
    return { ok: true, params: {}, description: "" };
  }
  let read = null;
  try {
    read = insertUI.paramForm.read();
  } catch (error) {
    return { ok: false, errors: [issue("", messageOf(error))] };
  }
  const errors = normalizeFormIssues(read && read.errors);
  if (!read || read.valid === false) {
    return {
      ok: false,
      errors: errors.length > 0 ? errors : [issue("", "实例参数不合法或缺少必填参数")],
    };
  }
  return {
    ok: true,
    params: isPlainObject(read.params) ? read.params : {},
    description: typeof read.description === "string" ? read.description : "",
  };
}

function insertRequestBody(parameters, embeddedValues = null) {
  const ctx = insertUI.ctx;
  const bindings = {};
  for (const row of ctx.rows) {
    if (row.binding && row.binding.name) {
      bindings[row.portId] = row.binding;
    }
  }
  const body = {
    path: ctx.path,
    moduleId: ctx.moduleId,
    version: ctx.version,
    name: els.insertName.value.trim(),
    bindings,
  };
  // Explicit values only: omitted `params` lets definitions' defaults apply
  // and omitted `description` inherits the definition's description instead of
  // writing a copied custom value onto every new instance.
  if (parameters && Object.keys(parameters.params).length > 0) {
    body.params = parameters.params;
  }
  if (parameters && parameters.description !== "") {
    body.description = parameters.description;
  }
  if (embeddedValues && Object.keys(embeddedValues).length > 0) {
    body.embeddedValues = embeddedValues;
  }
  return body;
}

function scheduleInsertPreview() {
  if (insertPreviewTimer !== null) {
    clearTimeout(insertPreviewTimer);
  }
  insertPreviewTimer = setTimeout(() => {
    insertPreviewTimer = null;
    if (!insertUI.ctx || !insertDialogOpen()) {
      return;
    }
    if (insertUI.busy) {
      // A preview/apply is in flight: keep the request until it settles so
      // text typed meanwhile is still validated.
      scheduleInsertPreview();
      return;
    }
    requestInsertPreview();
  }, 350);
}

async function requestInsertPreview() {
  const ctx = insertUI.ctx;
  if (!ctx || !insertDialogOpen() || insertUI.busy) {
    return;
  }
  if (insertPreviewTimer !== null) {
    clearTimeout(insertPreviewTimer);
    insertPreviewTimer = null;
  }
  const seq = ++ctx.seq;
  const parameters = readInsertParams();
  if (!parameters.ok) {
    clearInsertErrors();
    showInsertErrors(parameters.errors);
    ctx.token = null;
    ctx.canApply = false;
    ctx.body = null;
    syncInsertSubmit();
    return;
  }
  const embedded = readInsertEmbedded();
  if (!embedded.ok) {
    clearInsertErrors();
    showInsertErrors(embedded.errors);
    ctx.token = null;
    ctx.canApply = false;
    ctx.body = null;
    syncInsertSubmit();
    return;
  }
  setInsertBusy(true);
  clearInsertErrors();
  const body = insertRequestBody(parameters, embedded.values);
  let payload = null;
  let failure = null;
  try {
    payload = await postAction("/api/subgraphs/insert/preview", body, "insert");
  } catch (error) {
    failure = [issue("", "无法预览插入: " + messageOf(error))];
  }
  setInsertBusy(false);
  if (seq !== ctx.seq || !insertDialogOpen()) {
    return;
  }
  if (failure) {
    showInsertErrors(failure);
    ctx.token = null;
    ctx.canApply = false;
    syncInsertSubmit();
    return;
  }
  if (!payload || payload.ok !== true) {
    showInsertErrors(payloadErrors(payload, "无法预览插入"));
    ctx.token = null;
    ctx.canApply = false;
    syncInsertSubmit();
    return;
  }
  const preview = payload.preview || {};
  ctx.body = body;
  ctx.token = preview.token || null;
  ctx.canApply = preview.canApply === true;
  ctx.dirty = false;
  refreshInsertEmbeddedHints(ctx, preview, els.insertName.value.trim());
  const previewErrors = Array.isArray(preview.errors) ? preview.errors : [];
  if (preview.canApply === false || previewErrors.length) {
    showInsertErrors(previewErrors.length ? previewErrors : [issue("", "当前绑定无法插入")]);
  } else {
    clearInsertErrors();
  }
  syncInsertSubmit();
}

function openInsertDialog(moduleId, version, drop = null) {
  if (anyDialogOpen() || state.paletteDrag) {
    setPaletteStatus("请先完成当前弹窗或拖动");
    return false;
  }
  const modules = libraryModules();
  const moduleIdValue = typeof moduleId === "string" ? moduleId : "";
  const mod = modules.find((m) => m.moduleId === moduleIdValue);
  if (!mod || !state.doc) {
    setPaletteStatus("组合模块已不可用，请刷新后重试");
    return false;
  }
  if (editBlocked()) {
    setPaletteStatus(isLockedView() ? "锁定视图只读，不能添加组件" : "正在同步修改，稍后再添加");
    return false;
  }
  if (state.drafts.size > 0) {
    setPaletteStatus("当前有未连线草稿，先完成连线再插入组合模块");
    return false;
  }
  if (enclosingBinding(state.bindings, state.path)) {
    setPaletteStatus("锁定视图只读，不能添加组件");
    return false;
  }
  const versions = Array.isArray(mod.versions) ? mod.versions : [];
  const selectedVersion = version === null || version === undefined ? "" : String(version);
  let versionRecord = null;
  let resolvedVersion = null;
  if (selectedVersion !== "") {
    resolvedVersion = Number(selectedVersion);
    versionRecord = versions.find((v) => String(v.version) === selectedVersion) || null;
  } else {
    versionRecord = versions.length ? versions[versions.length - 1] : null;
    resolvedVersion = versionRecord ? versionRecord.version : null;
  }
  if (!versionRecord) {
    setPaletteStatus("所选版本已不可用，请刷新后重试");
    return false;
  }

  const path = [...state.path];
  const scope = currentScope();
  const scopeModules = scope && scope.modules ? scope.modules : {};
  const visible = visibleVariables(state.doc, state.path);
  const usedNames = new Set([...Object.keys(visible || {}), ...Object.keys(scopeModules)]);
  const instanceName = nextInstanceName(Object.keys(scopeModules), mod.name);

  const rows = [];
  const iface = versionRecord.interface || { inputs: [], outputs: [] };
  for (const port of iface.inputs || []) {
    const preselect = Object.hasOwn(visible || {}, port.name) ? port.name : "";
    rows.push({
      portId: port.portId, direction: "input", name: port.name,
      dtype: port.dtype, shape: port.shape,
      binding: preselect ? { name: preselect } : null,
    });
  }
  for (const port of iface.outputs || []) {
    let varName = port.name;
    let counter = 2;
    while (usedNames.has(varName)) {
      varName = port.name + "_" + counter;
      counter += 1;
    }
    usedNames.add(varName);
    rows.push({
      portId: port.portId, direction: "output", name: port.name,
      dtype: port.dtype, shape: port.shape,
      binding: { name: varName, create: true },
    });
  }

  insertUI.ctx = {
    path, moduleId: moduleIdValue, version: resolvedVersion, token: null, body: null,
    canApply: false, dirty: false, seq: 0, rows, drop: null,
    embeddedDefaults: {}, embeddedRows: [], embeddedElements: new Map(),
  };
  insertUI.ctx.drop = drop;
  els.insertModule.textContent = mod.name;
  els.insertVersion.textContent = "v" + resolvedVersion;
  els.insertName.value = instanceName;
  renderInsertRows(rows, visible);
  resetInsertParamForm();
  // GET /api/library keeps version records byte-compatible with the library
  // file. Derived metadata for each version lives in module.versionMeta.
  const versionMeta = Array.isArray(mod.versionMeta)
    ? mod.versionMeta.find((entry) => entry && String(entry.version) === String(resolvedVersion)) || null
    : null;
  const embeddedDefaultsMap = embeddedDefaults(versionRecord, versionMeta);
  const embeddedRows = embeddedRowsForInsert(versionRecord, versionMeta);
  insertUI.ctx.embeddedDefaults = embeddedDefaultsMap;
  insertUI.ctx.embeddedRows = embeddedRows;
  renderInsertEmbedded(embeddedRows);
  const paramDefs = isPlainObject(versionMeta && versionMeta.paramDefs)
    ? versionMeta.paramDefs
    : (isPlainObject(versionRecord.paramDefs) ? versionRecord.paramDefs : {});
  const definitionDescription = versionMeta && typeof versionMeta.description === "string"
    ? versionMeta.description
    : (typeof versionRecord.description === "string" ? versionRecord.description : "");
  const hasDefinitionDescription = definitionDescription !== "";
  if (els.insertParamsSlot && (Object.keys(paramDefs).length > 0 || hasDefinitionDescription)) {
    els.insertParamsSlot.hidden = false;
    try {
      insertUI.paramForm = createParamValuesForm({
        container: els.insertParamsSlot,
        defs: paramDefs,
        values: {},
        outerDefs: paramFormOuterDefs(),
        description: "",
        showDescription: true,
        onChange: () => {
          if (!insertUI.ctx || insertUI.busy) {
            return;
          }
          markInsertDirty();
          scheduleInsertPreview();
        },
      });
      insertUI.paramForm.render();
    } catch (error) {
      resetInsertParamForm();
      showInsertErrors([issue("", "无法显示实例参数表单: " + messageOf(error))]);
    }
  }
  clearInsertErrors();
  els.insertSubmit.disabled = true;
  els.insertDialog.showModal();
  requestInsertPreview();
  return true;
}

function closeInsertDialog(force) {
  if (!insertDialogOpen()) {
    return;
  }
  if (!force && insertUI.busy) {
    return;
  }
  if (insertPreviewTimer !== null) {
    clearTimeout(insertPreviewTimer);
    insertPreviewTimer = null;
  }
  clearPendingDrop();
  resetInsertParamForm();
  els.insertDialog.close();
}

async function submitInsert(event) {
  if (event) {
    event.preventDefault();
  }
  const ctx = insertUI.ctx;
  if (!ctx || insertUI.busy || !ctx.token || ctx.dirty || ctx.canApply !== true) {
    return;
  }
  insertUI.busy = true;
  setInsertBusy(true);
  setInsertEmbeddedDisabled(true);
  clearInsertErrors();
  const body = { ...ctx.body, expected: ctx.token };
  let payload = null;
  let failure = null;
  try {
    payload = await postAction("/api/subgraphs/insert", body, "insert");
  } catch (error) {
    failure = [issue("", "插入失败: " + messageOf(error))];
  }
  insertUI.busy = false;
  setInsertBusy(false);
  setInsertEmbeddedDisabled(false);
  if (failure) {
    showInsertErrors(failure);
    return;
  }
  if (!payload || payload.ok !== true) {
    showInsertErrors(payloadErrors(payload, "插入失败"));
    ctx.token = null;
    ctx.dirty = true;
    syncInsertSubmit();
    return;
  }
  const applied = payload.applied || {};
  const drop = ctx.drop;
  const dropPath = [...(ctx.path || state.path)];
  adoptApplied(payload);
  resetUndo();
  if (drop && applied.name) {
    placeItemAt({ kind: "subgraph", path: dropPath, name: applied.name }, drop, "center");
  }
  clearPendingDrop();
  closeInsertDialog(true);
  if (applied.name) {
    selectAndLocate({ kind: "subgraph", path: dropPath, name: applied.name });
  }
}

// --- startup --------------------------------------------------------------

// --- version panel, locked actions, upgrade dialog, outer variable (Task 6) ---

const upgradeUI = { busy: false, ctx: null };
let upgradePreviewTimer = null;

function cancelUpgradePreview() {
  if (upgradePreviewTimer !== null) {
    clearTimeout(upgradePreviewTimer);
    upgradePreviewTimer = null;
  }
}

/** Higher versions of this binding's own module, oldest first (latest last). */
function upgradeTargetVersions(binding, modules) {
  if (!binding) return [];
  const module = (modules || []).find((entry) => entry && entry.moduleId === binding.moduleId);
  const versions = module && Array.isArray(module.versions) ? module.versions : [];
  const current = Number.isInteger(binding.version) ? binding.version : -Infinity;
  return versions
    .filter((record) => record && Number.isInteger(record.version) && record.version > current)
    .slice()
    .sort((left, right) => left.version - right.version);
}

/** Diff the pinned snapshot against the preview target, never against latest. */
function upgradeStructureDiff(preview, binding, modules) {
  if (!binding) return null;
  const version = preview && preview.toVersion;
  const module = (modules || []).find((entry) => entry && entry.moduleId === binding.moduleId);
  const versions = module && Array.isArray(module.versions) ? module.versions : [];
  const target = Number.isInteger(version)
    ? versions.find((record) => record && record.version === version)
    : null;
  const resolved = resolveBinding(binding, modules);
  if (!resolved.pinned || !target || !resolved.pinned.snapshot || !target.snapshot) return null;
  return structureDiff(resolved.pinned.snapshot, target.snapshot);
}

/** Existing visible output names are reused; only a new name is created. */
function upgradeOutputBinding(name, visibleNames) {
  const value = typeof name === "string" ? name.trim() : "";
  if (!value) return null;
  const visible = visibleNames && typeof visibleNames === "object" ? visibleNames : {};
  return { name: value, create: !Object.prototype.hasOwnProperty.call(visible, value) };
}

/**
 * Explicit draft for matching old variables: same direction and unique name,
 * visible and not already occupied by another port draft or kept binding.
 * It never copies removed port ids and never mutates the input draft.
 */
function upgradeReuseBindings(binding, preview, visibleNames, currentBindings) {
  const bindings = Object.assign({}, currentBindings || {});
  const visible = visibleNames && typeof visibleNames === "object" ? visibleNames : {};
  const used = new Set();
  const ports = Array.isArray(preview && preview.ports) ? preview.ports : [];
  for (const port of ports) {
    if (port && port.binding && typeof port.binding.name === "string") used.add(port.binding.name);
  }
  for (const spec of Object.values(bindings)) {
    if (spec && typeof spec.name === "string") used.add(spec.name);
  }
  const oldOrder = binding && Array.isArray(binding.portOrder) ? binding.portOrder : [];
  const oldPorts = binding && binding.ports && typeof binding.ports === "object" ? binding.ports : {};
  const byName = new Map();
  for (const old of oldOrder) {
    if (!old || (old.direction !== "input" && old.direction !== "output")) continue;
    if (typeof old.name !== "string" || !old.name) continue;
    const variable = oldPorts[old.portId];
    if (typeof variable !== "string" || !variable) continue;
    const key = old.direction + "\u0000" + old.name;
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(variable);
  }
  let added = 0;
  for (const port of ports) {
    if (!port || port.status !== "new" || port.needsBinding !== true) continue;
    if (port.direction !== "input" && port.direction !== "output") continue;
    if (Object.prototype.hasOwnProperty.call(bindings, port.portId)) continue;
    if (typeof port.name !== "string" || !port.name) continue;
    const matches = byName.get(port.direction + "\u0000" + port.name);
    if (!matches || matches.length !== 1) continue;
    const variable = matches[0];
    if (!Object.prototype.hasOwnProperty.call(visible, variable) || used.has(variable)) continue;
    bindings[port.portId] = port.direction === "output"
      ? { name: variable, create: false }
      : { name: variable };
    used.add(variable);
    added += 1;
  }
  return { bindings, added };
}

function currentVersionBinding() {
  const lock = isLockedView();
  const selected = selectedSubgraph();
  return lock || (selected ? bindingAt(state.bindings, selected.path, selected.name) : null);
}

function renderVersionPanel() {
  renderEmbeddedPanel();
  if (!els.versionPanel) return;
  const binding = currentVersionBinding();
  if (!binding) {
    els.versionPanel.hidden = true;
    return;
  }
  els.versionPanel.hidden = false;
  const resolved = resolveBinding(binding, libraryModules());
  const lockedMode = Boolean(isLockedView());
  const busy = documentBusy();
  els.versionName.textContent = bindingBadge(binding);
  if (resolved.status === "outdated" && resolved.latestVersion) {
    els.versionStatus.textContent = "可升级到 v" + resolved.latestVersion;
  } else if (resolved.status === "source-missing") {
    els.versionStatus.textContent = "来源缺失";
  } else {
    els.versionStatus.textContent = "已是最新";
  }
  const category = resolved.category ? "（" + resolved.category + "）" : "";
  els.versionSource.textContent = "来源：" + resolved.displayName + category + " · 钉住 v" + binding.version;
  const ports = binding.ports || {};
  const order = Array.isArray(binding.portOrder) ? binding.portOrder : [];
  const lines = order.map((p) => {
    const variable = ports[p.portId];
    return (p.name || p.portId) + " ← " + (typeof variable === "string" ? variable : "?");
  });
  if (lines.length) {
    els.versionBoundary.hidden = false;
    els.versionBoundary.textContent = lines.join("　");
  } else {
    els.versionBoundary.hidden = true;
    els.versionBoundary.textContent = "";
  }
  const deps = resolved.dependencies || [];
  if (deps.length) {
    els.versionDeps.hidden = false;
    els.versionDeps.textContent = "依赖：" + deps.map((d) => d.moduleId + " v" + d.version).join("，");
  } else {
    els.versionDeps.hidden = true;
    els.versionDeps.textContent = "";
  }
  // Copy/detach exist only in the locked read-only view; upgrade only when outdated.
  // They are NOT disabled by the lock itself: they are the sanctioned locked-view
  // actions and stay clickable, gated only by the global busy state.
  els.versionCopy.hidden = !lockedMode;
  els.versionDetach.hidden = !lockedMode;
  els.versionCopy.disabled = busy;
  els.versionDetach.disabled = busy;
  const outdated = resolved.status === "outdated";
  els.versionUpgrade.hidden = !outdated;
  els.versionUpgrade.disabled = !outdated || busy;
}

async function editCopy() {
  const binding = currentVersionBinding();
  if (!binding || documentBusy()) return;
  const body = { path: binding.path || [], name: binding.name, instanceId: binding.instanceId, version: binding.version };
  let payload = null;
  let failure = null;
  try {
    payload = await postAction("/api/subgraphs/edit-copy", body, "copy");
  } catch (error) {
    failure = [issue("", "创建副本失败: " + messageOf(error))];
  }
  if (failure) { renderErrors(failure); return; }
  if (!payload || payload.ok !== true) {
    renderErrors(payloadErrors(payload, "创建副本失败"));
    return;
  }
  const copy = payload.copy || {};
  adoptApplied(payload);
  resetUndo();
  const copyHint = originHintFrom(copy.origin, libraryModules(), binding.moduleName);
  if (copyHint) {
    state.originHints.set(originKey(copy.path || [], copy.name), copyHint);
  }
  renderErrors([]);
  if (copy.name) {
    state.path = [...(copy.path || []), copy.name];
    state.frame = null;
    setSelection(emptySelection(), "scope");
  } else {
    setSelection(emptySelection(), "action");
  }
}

async function detachBinding() {
  const binding = currentVersionBinding();
  if (!binding || documentBusy()) return;
  const body = { path: binding.path || [], name: binding.name, instanceId: binding.instanceId, version: binding.version };
  let payload = null;
  let failure = null;
  try {
    payload = await postAction("/api/subgraphs/detach", body, "detach");
  } catch (error) {
    failure = [issue("", "解除关联失败: " + messageOf(error))];
  }
  if (failure) { renderErrors(failure); return; }
  if (!payload || payload.ok !== true) {
    renderErrors(payloadErrors(payload, "解除关联失败"));
    return;
  }
  adoptApplied(payload);
  resetUndo();
  const origin = payload.detached && payload.detached.origin;
  const originHint = originHintFrom(origin, libraryModules(), binding.moduleName);
  if (originHint) {
    state.originHints.set(originKey(binding.path || [], binding.name), originHint);
  }
  // Stay on the current path: the node is now an ordinary, editable subgraph.
  renderErrors([]);
  render();
}

function upgradeDialogOpen() {
  return Boolean(els.upgradeDialog && els.upgradeDialog.open);
}

function clearUpgradeErrors() { els.upgradeErrors.replaceChildren(); }
function showUpgradeErrors(errors) { showDialogErrors(els.upgradeErrors, errors); }

function setUpgradeBusy(busy) {
  upgradeUI.busy = busy;
  for (const el of [els.upgradePreview, els.upgradeCancel, els.upgradeClose, els.upgradeTarget, els.upgradeReuse]) {
    if (el) el.disabled = busy;
  }
  for (const control of els.upgradeRows ? els.upgradeRows.querySelectorAll("input,select,button") : []) {
    control.disabled = busy;
  }
  if (busy) {
    els.upgradeSubmit.disabled = true;
    if (els.upgradeReuse) els.upgradeReuse.disabled = true;
  } else {
    syncUpgradeSubmit();
  }
}

function markUpgradeDirty() {
  const ctx = upgradeUI.ctx;
  if (!ctx) return;
  ctx.dirty = true;
  ctx.token = null;
  ctx.preview = null;
  syncUpgradeSubmit();
}

function syncUpgradeSubmit() {
  const ctx = upgradeUI.ctx;
  const can = !upgradeUI.busy && Boolean(ctx && ctx.token && ctx.canApply === true && !ctx.dirty);
  els.upgradeSubmit.disabled = !can;
  if (els.upgradeReuse) {
    let canReuse = false;
    if (!upgradeUI.busy && ctx && ctx.preview && ctx.preview.toVersion === ctx.targetVersion) {
      const visible = state.doc ? visibleVariables(state.doc, ctx.path) : {};
      canReuse = upgradeReuseBindings(ctx.binding, ctx.preview, visible, ctx.bindings).added > 0;
    }
    els.upgradeReuse.disabled = !canReuse;
    els.upgradeReuse.title = canReuse
      ? "把同方向且名称唯一的旧变量填入草稿；仍需重新预览并确认"
      : "没有可复用的同名绑定：需同方向、唯一名称、可见且未被其它端口占用";
  }
}

function scheduleUpgradePreview() {
  cancelUpgradePreview();
  upgradePreviewTimer = setTimeout(() => {
    upgradePreviewTimer = null;
    if (!upgradeDialogOpen() || !upgradeUI.ctx) return;
    if (upgradeUI.busy) {
      scheduleUpgradePreview();
      return;
    }
    requestUpgradePreview();
  }, 350);
}

function closeUpgradeDialog(force) {
  if (!upgradeDialogOpen()) return;
  if (!force && upgradeUI.busy) return;
  cancelUpgradePreview();
  els.upgradeDialog.close();
}

function renderUpgradeTargets(binding, selected) {
  const target = els.upgradeTarget;
  if (!target) return;
  const options = upgradeTargetVersions(binding, libraryModules());
  const latest = options.length ? options[options.length - 1].version : null;
  target.replaceChildren(...options.map((record) => {
    const option = document.createElement("option");
    option.value = String(record.version);
    option.textContent = "v" + record.version + (record.version === latest ? "（最新）" : "");
    return option;
  }));
  target.value = selected === null || selected === undefined ? "" : String(selected);
  target.disabled = false;
}

function onUpgradeTargetChange() {
  const ctx = upgradeUI.ctx;
  const select = els.upgradeTarget;
  if (!ctx || !select) return;
  const currentText = ctx.targetVersion === null || ctx.targetVersion === undefined ? "" : String(ctx.targetVersion);
  if (upgradeUI.busy) {
    select.value = currentText;
    return;
  }
  const next = Number(select.value);
  if (!Number.isInteger(next) || next === ctx.targetVersion) return;
  const allowed = upgradeTargetVersions(ctx.binding, libraryModules());
  if (!allowed.some((record) => record.version === next)) {
    select.value = currentText;
    return;
  }
  ctx.targetVersion = next;
  ctx.bindings = {};
  ctx.token = null;
  ctx.canApply = false;
  ctx.dirty = false;
  ctx.ports = [];
  ctx.body = null;
  ctx.preview = null;
  ctx.seq += 1;
  cancelUpgradePreview();
  clearUpgradeErrors();
  els.upgradeDiff.hidden = true;
  els.upgradeDiff.textContent = "";
  els.upgradeImpacts.hidden = true;
  els.upgradeImpacts.textContent = "";
  els.upgradeRows.replaceChildren();
  select.value = String(next);
  syncUpgradeSubmit();
  requestUpgradePreview();
}

function applyUpgradeReuse() {
  const ctx = upgradeUI.ctx;
  if (!ctx || upgradeUI.busy || !upgradeDialogOpen() || !ctx.preview) return false;
  if (ctx.preview.toVersion !== ctx.targetVersion) return false;
  const visible = state.doc ? visibleVariables(state.doc, ctx.path) : {};
  const result = upgradeReuseBindings(ctx.binding, ctx.preview, visible, ctx.bindings);
  if (result.added === 0) return false;
  ctx.bindings = result.bindings;
  markUpgradeDirty();
  requestUpgradePreview();
  return true;
}

function openUpgradeDialog(binding) {
  if (anyDialogOpen() || state.releasePending) return;
  const b = binding || currentVersionBinding();
  if (!b) return;
  cancelUpgradePreview();
  const options = upgradeTargetVersions(b, libraryModules());
  const targetVersion = options.length ? options[options.length - 1].version : null;
  upgradeUI.ctx = {
    binding: b, path: [...(b.path || [])], name: b.name, targetVersion,
    token: null, canApply: false, dirty: false, seq: 0,
    ports: [], bindings: {}, body: null, preview: null,
  };
  clearUpgradeErrors();
  els.upgradeDiff.hidden = true;
  els.upgradeDiff.textContent = "";
  els.upgradeImpacts.hidden = true;
  els.upgradeImpacts.textContent = "";
  els.upgradeRows.replaceChildren();
  els.upgradeSubmit.disabled = true;
  if (els.upgradeReuse) els.upgradeReuse.disabled = true;
  renderUpgradeTargets(b, targetVersion);
  els.upgradeDialog.showModal();
  requestUpgradePreview();
}

function collectOpPaths(snapshot) {
  const leaves = [];
  const seen = new Set();
  const walk = (value, path) => {
    if (!value || typeof value !== "object") return;
    if (typeof value.op === "string" && Array.isArray(value.inputs)) {
      const key = path + "|" + value.op + "|" + value.inputs.join(",") + "|" + (value.outputs || []).join(",");
      if (!seen.has(key)) {
        seen.add(key);
        leaves.push({ path: path || "(root)", op: value.op, inputs: [...value.inputs], outputs: [...(value.outputs || [])] });
      }
      return;
    }
    if (Array.isArray(value)) { value.forEach((v) => walk(v, path)); return; }
    for (const [k, v] of Object.entries(value)) {
      if (k === "snapshot" || k === "interface" || k === "dependencies" || k === "ops" || k === "portOrder" || k === "ports") continue;
      const nextPath = (k === "modules" || k === "body" || k === "variables") ? path : (path ? path + "." + k : k);
      walk(v, nextPath);
    }
  };
  walk(snapshot, "");
  return leaves;
}

function structureDiff(oldSnap, newSnap) {
  const oldLeaves = collectOpPaths(oldSnap);
  const newLeaves = collectOpPaths(newSnap);
  const oldMap = new Map(oldLeaves.map((l) => [l.path, l]));
  const newMap = new Map(newLeaves.map((l) => [l.path, l]));
  const added = [];
  const removed = [];
  const changed = [];
  for (const [p, l] of newMap) {
    if (!oldMap.has(p)) {
      added.push(p + "（" + l.op + "）");
    } else {
      const o = oldMap.get(p);
      if (o.op !== l.op || o.inputs.join(",") !== l.inputs.join(",") || o.outputs.join(",") !== l.outputs.join(",")) {
        changed.push(p + "：" + o.inputs.join("/") + " → " + l.inputs.join("/"));
      }
    }
  }
  for (const [p, l] of oldMap) {
    if (!newMap.has(p)) removed.push(p + "（" + l.op + "）");
  }
  return { added, removed, changed };
}

function portDisplayName(p) { return p.name || p.oldName || p.portId || "端口"; }

function renderUpgradeDiff(preview, binding) {
  const diff = preview.diff || {};
  const parts = [];
  const added = Array.isArray(diff.added) ? diff.added : [];
  const removed = Array.isArray(diff.removed) ? diff.removed : [];
  const renamed = Array.isArray(diff.renamed) ? diff.renamed : [];
  const reordered = diff.reordered === true;
  if (added.length) parts.push("新增端口：" + added.map(portDisplayName).join("、"));
  if (removed.length) parts.push("移除端口：" + removed.map(portDisplayName).join("、"));
  if (renamed.length) {
    parts.push("改名：" + renamed.map((r) => (r.from || "?") + " → " + (r.to || "?")).join("、"));
  }
  if (reordered) parts.push("端口显示次序有调整");
  let struct = null;
  try {
    struct = upgradeStructureDiff(preview, binding, libraryModules());
  } catch { struct = null; }
  if (struct) {
    if (struct.added.length) parts.push("内部新增节点：" + struct.added.join("；"));
    if (struct.removed.length) parts.push("内部删除节点：" + struct.removed.join("；"));
    if (struct.changed.length) parts.push("内部结构修改：" + struct.changed.join("；"));
  }
  for (const note of embeddedUpgradeNotes(preview)) {
    parts.push(note);
  }
  if (!parts.length) parts.push("接口与内部结构无实质变化（可能仅显示名、次序或版本元数据）。");
  els.upgradeDiff.hidden = false;
  els.upgradeDiff.textContent = parts.join("\n");

  const impacts = [];
  const outputImpacts = Array.isArray(preview.outputImpacts) ? preview.outputImpacts : [];
  if (outputImpacts.length) {
    impacts.push("读者影响：" + outputImpacts.map((x) => {
      const readers = Array.isArray(x.readers)
        ? x.readers.map((r) => (r && r.path) || "").filter(Boolean).join("、")
        : "";
      return (x.variable || x.name || "输出") + (readers ? " 仍被外部读取：" + readers : " 仍有外部读者");
    }).join("；"));
  }
  const ports = Array.isArray(preview.ports) ? preview.ports : [];
  const boundName = (p) => (p && p.binding && typeof p.binding.name === "string") ? p.binding.name : "";
  const statusZh = { kept: "保留", new: "新增", removed: "移除" };
  const kept = ports.filter((p) => p.status === "kept" && boundName(p));
  const need = ports.filter((p) => p.status !== "removed" && p.status !== "kept" && (p.needsBinding || !boundName(p)));
  if (kept.length) {
    impacts.push("保持绑定端口：" + kept.map((p) => portDisplayName(p) + " → " + boundName(p)).join("、"));
  }
  if (need.length) {
    impacts.push("需绑定端口：" + need.map((p) => portDisplayName(p) + "（" + (statusZh[p.status] || "待绑定") + "）").join("、"));
  }
  els.upgradeImpacts.hidden = impacts.length === 0;
  els.upgradeImpacts.textContent = impacts.join("\n");
}

function renderUpgradeRows(preview, names) {
  const container = els.upgradeRows;
  container.replaceChildren();
  const ports = Array.isArray(preview.ports) ? preview.ports : [];
  const visible = Array.isArray(names) ? names : [];
  for (const p of ports) {
    const row = document.createElement("div");
    row.className = "subgraph-row upgrade-port-row";
    row.setAttribute("data-port", p.name || p.portId);
    const head = document.createElement("div");
    head.className = "row-head";
    const dir = document.createElement("span");
    dir.className = "row-dir";
    dir.textContent = p.direction === "output" ? "输出" : "输入";
    const title = document.createElement("span");
    title.className = "row-title";
    title.textContent = portDisplayName(p) + (p.status ? "（" + ({ kept: "保留", new: "新增", removed: "移除" }[p.status] || p.status) + "）" : "");
    head.append(dir, title);
    row.append(head);

    const boundName = (p.binding && typeof p.binding.name === "string") ? p.binding.name : "";
    const isKept = p.status === "kept" && Boolean(boundName);
    const isRemoved = p.status === "removed";
    if (isRemoved) {
      const removed = document.createElement("span");
      removed.className = "row-kept";
      removed.textContent = "已移除" + (p.direction === "output" && boundName ? "（原输出 " + boundName + "）" : "");
      row.append(removed);
    } else if (p.direction === "input") {
      if (isKept) {
        const span = document.createElement("span");
        span.className = "row-kept";
        span.textContent = "保留绑定：" + boundName;
        row.append(span);
      } else {
        const sel = document.createElement("select");
        sel.className = "row-control";
        sel.add(new Option("未绑定（请选择变量）", ""));
        for (const n of visible) sel.add(new Option(n, n));
        sel.value = boundName;
        sel.addEventListener("change", () => {
          const ctx = upgradeUI.ctx;
          if (!ctx || upgradeUI.busy) return;
          if (sel.value) ctx.bindings[p.portId] = { name: sel.value };
          else delete ctx.bindings[p.portId];
          markUpgradeDirty();
          scheduleUpgradePreview();
        });
        row.append(sel);
      }
    } else if (!isKept) {
      const inp = document.createElement("input");
      inp.className = "row-control";
      inp.value = boundName;
      inp.placeholder = "新输出变量名或已有变量";
      inp.addEventListener("input", () => {
        const ctx = upgradeUI.ctx;
        if (!ctx || upgradeUI.busy) return;
        const visible = state.doc ? visibleVariables(state.doc, ctx.path) : {};
        const spec = upgradeOutputBinding(inp.value, visible);
        if (spec) ctx.bindings[p.portId] = spec;
        else delete ctx.bindings[p.portId];
        markUpgradeDirty();
        scheduleUpgradePreview();
      });
      row.append(inp);
    } else {
      const span = document.createElement("span");
      span.className = "row-kept";
      span.textContent = "保留输出：" + boundName;
      row.append(span);
    }
    container.append(row);
  }
}

async function requestUpgradePreview() {
  const ctx = upgradeUI.ctx;
  if (!ctx || !upgradeDialogOpen() || upgradeUI.busy) return;
  cancelUpgradePreview();
  const seq = ++ctx.seq;
  const targetVersion = ctx.targetVersion;
  setUpgradeBusy(true);
  clearUpgradeErrors();
  const body = { path: ctx.path, name: ctx.name, version: targetVersion, bindings: ctx.bindings || {} };
  let payload = null;
  let failure = null;
  try {
    payload = await postAction("/api/subgraphs/upgrade/preview", body, "upgrade");
  } catch (error) {
    failure = [issue("", "无法预览升级: " + messageOf(error))];
  }
  if (seq !== ctx.seq || upgradeUI.ctx !== ctx || !upgradeDialogOpen() || ctx.targetVersion !== targetVersion) return;
  setUpgradeBusy(false);
  if (failure) {
    showUpgradeErrors(failure);
    ctx.token = null; ctx.canApply = false; ctx.preview = null; syncUpgradeSubmit();
    return;
  }
  if (!payload || payload.ok !== true) {
    showUpgradeErrors(payloadErrors(payload, "无法预览升级"));
    ctx.token = null; ctx.canApply = false; ctx.preview = null; syncUpgradeSubmit();
    return;
  }
  const preview = payload.preview || {};
  if (preview.toVersion !== undefined && preview.toVersion !== targetVersion) {
    showUpgradeErrors([issue("", "预览目标版本与所选版本不一致，请重新预览")]);
    ctx.token = null; ctx.canApply = false; ctx.preview = null; syncUpgradeSubmit();
    return;
  }
  ctx.body = body;
  ctx.preview = preview;
  ctx.token = preview.token || null;
  ctx.canApply = preview.canApply === true;
  ctx.dirty = false;
  ctx.ports = Array.isArray(preview.ports) ? preview.ports : [];
  const visible = state.doc ? visibleVariables(state.doc, ctx.path) : {};
  const names = Object.keys(visible || {}).sort();
  renderUpgradeDiff(preview, ctx.binding);
  renderUpgradeRows(preview, names);
  const errs = Array.isArray(preview.errors) ? preview.errors : [];
  if (preview.canApply === false || errs.length) {
    showUpgradeErrors(errs.length ? errs : [issue("", "当前绑定无法升级")]);
  } else {
    clearUpgradeErrors();
  }
  syncUpgradeSubmit();
}

async function submitUpgrade() {
  const ctx = upgradeUI.ctx;
  if (!ctx || upgradeUI.busy || !ctx.token || ctx.dirty || ctx.canApply !== true) return;
  upgradeUI.busy = true;
  setUpgradeBusy(true);
  clearUpgradeErrors();
  const base = ctx.body || { path: ctx.path, name: ctx.name, version: ctx.targetVersion, bindings: ctx.bindings || {} };
  const body = Object.assign({}, base, { expected: ctx.token });
  let payload = null;
  let failure = null;
  try {
    payload = await postAction("/api/subgraphs/upgrade", body, "upgrade");
  } catch (error) {
    failure = [issue("", "升级失败: " + messageOf(error))];
  }
  upgradeUI.busy = false;
  setUpgradeBusy(false);
  if (failure) { showUpgradeErrors(failure); return; }
  if (!payload || payload.ok !== true) {
    showUpgradeErrors(payloadErrors(payload, "升级失败"));
    ctx.token = null;
    ctx.preview = null;
    ctx.dirty = true;
    syncUpgradeSubmit();
    return;
  }
  adoptApplied(payload);
  resetUndo();
  closeUpgradeDialog(true);
  renderErrors([]);
  render();
}

// --- embedded input variables: shared editor, hints and instance panel ---

function embeddedDefaultText(row) {
  if (!row.hasDefault) {
    return "来源缺失，没有可恢复的库默认";
  }
  const shape = row.defaultShapeText
    ? "，shape=" + row.defaultShapeText
    : "，shape 未写（按原生规则）";
  return "默认 dtype=" + row.defaultDtype + shape;
}

function embeddedHintText(row, shapeHint, stale = false) {
  const base = embeddedDefaultText(row);
  if (stale) {
    return base + "；已修改，待重新校验";
  }
  if (shapeHint === undefined) {
    return base;
  }
  if (Array.isArray(shapeHint)) {
    return base + "；推断形状 " + embeddedShapeText(shapeHint);
  }
  return base + "；推断形状未知";
}

/** Update only the hint paragraphs, never the inputs the user is typing in. */
function applyEmbeddedRowHints(elements, rows, hints, stale = false) {
  if (!elements) {
    return;
  }
  for (const row of rows || []) {
    const refs = elements.get(row.key);
    if (!refs) {
      continue;
    }
    if (stale) {
      refs.hint.textContent = embeddedHintText(row, undefined, true);
      continue;
    }
    if (hints === null) {
      refs.hint.textContent = embeddedHintText(row, undefined, false);
      continue;
    }
    const shapeHint = hints && Object.hasOwn(hints, row.key) ? hints[row.key] : null;
    refs.hint.textContent = embeddedHintText(row, shapeHint, false);
  }
}

/** One embeddable variable row shared by the insert dialog and the panel. */
function buildEmbeddedRow(row, handlers = {}) {
  const root = document.createElement("div");
  root.className = "subgraph-row embedded-row";
  root.setAttribute("data-key", row.key);

  const head = document.createElement("div");
  head.className = "row-head";
  const badge = document.createElement("span");
  badge.className = "row-dir";
  badge.textContent = "内嵌";
  const title = document.createElement("span");
  title.className = "row-title";
  title.textContent = row.key;
  title.title = row.key;
  const reset = document.createElement("button");
  reset.type = "button";
  reset.className = "row-reset";
  reset.textContent = "恢复默认";
  reset.setAttribute("aria-label", "恢复 " + row.key + " 的库默认");
  reset.disabled = !row.hasDefault;
  reset.title = row.hasDefault ? "恢复该变量在图库版本中的默认 dtype 与 shape" : "来源缺失，没有可用的库默认";
  head.append(badge, title, reset);
  root.append(head);

  const fields = document.createElement("div");
  fields.className = "embedded-fields";
  const dtypeWrap = document.createElement("label");
  dtypeWrap.className = "embedded-field";
  const dtypeLabel = document.createElement("span");
  dtypeLabel.textContent = "dtype";
  const dtypeInput = document.createElement("input");
  dtypeInput.type = "text";
  dtypeInput.className = "row-control embedded-dtype";
  dtypeInput.autocomplete = "off";
  dtypeInput.spellcheck = false;
  dtypeInput.value = row.dtype;
  dtypeInput.placeholder = "例如 float32";
  dtypeInput.setAttribute("aria-label", "内嵌变量 " + row.key + " 的 dtype");
  dtypeWrap.append(dtypeLabel, dtypeInput);

  const shapeWrap = document.createElement("label");
  shapeWrap.className = "embedded-field";
  const shapeLabel = document.createElement("span");
  shapeLabel.textContent = "shape";
  const shapeInput = document.createElement("input");
  shapeInput.type = "text";
  shapeInput.className = "row-control embedded-shape";
  shapeInput.autocomplete = "off";
  shapeInput.spellcheck = false;
  shapeInput.value = row.shapeText;
  shapeInput.placeholder = "留空按原生规则";
  shapeInput.setAttribute("aria-label", "内嵌变量 " + row.key + " 的 shape");
  shapeWrap.append(shapeLabel, shapeInput);
  fields.append(dtypeWrap, shapeWrap);
  root.append(fields);

  const hint = document.createElement("p");
  hint.className = "field-hint embedded-row-hint";
  root.append(hint);

  const readInput = () => {
    row.dtype = dtypeInput.value;
    row.shapeText = shapeInput.value;
    if (typeof handlers.onInput === "function") {
      handlers.onInput(row);
    }
  };
  dtypeInput.addEventListener("input", readInput);
  shapeInput.addEventListener("input", readInput);
  const onEnter = (event) => {
    if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229
        && typeof handlers.onEnter === "function") {
      event.preventDefault();
      handlers.onEnter(row);
    }
  };
  dtypeInput.addEventListener("keydown", onEnter);
  shapeInput.addEventListener("keydown", onEnter);
  reset.addEventListener("click", () => {
    if (!row.hasDefault) {
      return;
    }
    row.dtype = row.defaultDtype;
    row.shapeText = row.defaultShapeText;
    dtypeInput.value = row.dtype;
    shapeInput.value = row.shapeText;
    if (typeof handlers.onInput === "function") {
      handlers.onInput(row);
    }
  });
  return { root, hint, dtypeInput, shapeInput, reset };
}

function clearEmbeddedPanel() {
  if (embeddedPreviewTimer !== null) {
    clearTimeout(embeddedPreviewTimer);
    embeddedPreviewTimer = null;
  }
  embeddedUI.busy = false;
  embeddedUI.ctx = null;
  if (els.embeddedPanel) {
    els.embeddedPanel.hidden = true;
  }
  if (els.embeddedRows) {
    els.embeddedRows.replaceChildren();
  }
  if (els.embeddedErrors) {
    els.embeddedErrors.replaceChildren();
  }
  if (els.embeddedCount) {
    els.embeddedCount.textContent = "";
  }
  if (els.embeddedHint) {
    els.embeddedHint.hidden = true;
    els.embeddedHint.textContent = "";
    els.embeddedHint.classList.remove("is-error");
  }
  if (els.embeddedPreview) {
    els.embeddedPreview.disabled = true;
  }
  if (els.embeddedApply) {
    els.embeddedApply.disabled = true;
  }
}

function showEmbeddedErrors(errors) {
  if (els.embeddedErrors) {
    showDialogErrors(els.embeddedErrors, errors);
  }
}

function setEmbeddedHint(text, isError = false) {
  if (!els.embeddedHint) {
    return;
  }
  const value = typeof text === "string" ? text : "";
  if (value === "") {
    els.embeddedHint.hidden = true;
    els.embeddedHint.textContent = "";
    els.embeddedHint.classList.remove("is-error");
    return;
  }
  els.embeddedHint.hidden = false;
  els.embeddedHint.textContent = value;
  els.embeddedHint.classList.toggle("is-error", Boolean(isError));
}

function cancelEmbeddedPreview() {
  if (embeddedPreviewTimer !== null) {
    clearTimeout(embeddedPreviewTimer);
    embeddedPreviewTimer = null;
  }
}

function scheduleEmbeddedPreview() {
  cancelEmbeddedPreview();
  embeddedPreviewTimer = setTimeout(() => {
    embeddedPreviewTimer = null;
    if (!embeddedUI.ctx || embeddedUI.busy) {
      return;
    }
    requestEmbeddedPreview();
  }, 450);
}

function embeddedPendingValues(ctx) {
  return embeddedRequestValues(ctx.rows, {
    baseline: ctx.current, defaults: ctx.defaults, restoreWithNull: true,
  });
}

function embeddedHasPending(ctx) {
  if (!ctx) {
    return false;
  }
  const prepared = embeddedPendingValues(ctx);
  // Invalid text still needs a clickable action so local/server errors can be shown.
  return prepared.ok ? prepared.hasChanges : true;
}

function syncEmbeddedActions() {
  if (!els.embeddedPreview || !els.embeddedApply) {
    return;
  }
  const ctx = embeddedUI.ctx;
  if (!ctx) {
    els.embeddedPreview.disabled = true;
    els.embeddedApply.disabled = true;
    return;
  }
  const busy = embeddedUI.busy || ctx.inFlight !== 0;
  const pending = embeddedHasPending(ctx);
  els.embeddedPreview.disabled = busy || !pending;
  els.embeddedApply.disabled = busy || !pending;
}

function markEmbeddedDirty() {
  const ctx = embeddedUI.ctx;
  if (!ctx) {
    return;
  }
  ctx.dirty = true;
  ctx.token = null;
  ctx.canApply = false;
  ctx.seq += 1;
  syncEmbeddedActions();
}

function setEmbeddedBusy(busy) {
  embeddedUI.busy = busy;
  const ctx = embeddedUI.ctx;
  if (ctx) {
    for (const row of ctx.rows) {
      const refs = ctx.elements.get(row.key);
      if (!refs) {
        continue;
      }
      refs.dtypeInput.disabled = busy;
      refs.shapeInput.disabled = busy;
      refs.reset.disabled = busy || !row.hasDefault;
    }
  }
  if (busy) {
    if (els.embeddedPreview) {
      els.embeddedPreview.disabled = true;
    }
    if (els.embeddedApply) {
      els.embeddedApply.disabled = true;
    }
  } else {
    syncEmbeddedActions();
  }
}

/**
 * Rebuild the instance embedded editor only when the selected binding or the
 * accepted document version changes. A cached context keeps the user's
 * in-progress text, caret and DOM intact across ordinary repaints.
 */
function renderEmbeddedPanel() {
  if (!els.embeddedPanel) {
    return;
  }
  const selected = selectedSubgraph();
  const binding = selected ? bindingAt(state.bindings, selected.path, selected.name) : null;
  if (!binding || isLockedView() || !selected || !selected.node || !state.doc) {
    clearEmbeddedPanel();
    return;
  }
  const modules = libraryModules();
  const resolved = resolveBinding(binding, modules);
  const moduleRecord = modules.find((m) => m && m.moduleId === binding.moduleId) || null;
  const versionMeta = moduleRecord && Array.isArray(moduleRecord.versionMeta)
    ? moduleRecord.versionMeta.find((entry) => entry && String(entry.version) === String(binding.version)) || null
    : null;
  const defaults = embeddedDefaults(resolved.pinned || {}, versionMeta);
  const rows = embeddedRowsForInstance(resolved.pinned || {}, selected.node, versionMeta);
  if (rows.length === 0) {
    clearEmbeddedPanel();
    return;
  }
  const identity = embeddedBindingKey(binding);
  const existing = embeddedUI.ctx;
  if (existing && existing.identity === identity && existing.docVersion === state.docVersion) {
    els.embeddedPanel.hidden = false;
    return;
  }
  cancelEmbeddedPreview();
  embeddedUI.busy = false;
  const ctx = {
    identity,
    docVersion: state.docVersion,
    path: [...(binding.path || [])],
    name: binding.name,
    instanceId: binding.instanceId,
    rows,
    defaults,
    current: embeddedFromNode(selected.node),
    elements: new Map(),
    token: null,
    body: null,
    canApply: false,
    dirty: false,
    seq: 0,
    inFlight: 0,
    preview: null,
  };
  embeddedUI.ctx = ctx;
  els.embeddedPanel.hidden = false;
  els.embeddedCount.textContent = String(rows.length);
  els.embeddedRows.replaceChildren();
  for (const row of rows) {
    const refs = buildEmbeddedRow(row, {
      onInput: () => {
        if (embeddedUI.busy || embeddedUI.ctx !== ctx) {
          return;
        }
        markEmbeddedDirty();
        applyEmbeddedRowHints(ctx.elements, ctx.rows, null, true);
        scheduleEmbeddedPreview();
      },
      onEnter: () => {
        if (embeddedUI.busy || embeddedUI.ctx !== ctx) {
          return;
        }
        cancelEmbeddedPreview();
        onEmbeddedApply();
      },
    });
    els.embeddedRows.append(refs.root);
    ctx.elements.set(row.key, refs);
  }
  showEmbeddedErrors([]);
  setEmbeddedHint("", false);
  const hints = embeddedShapeHints({ scope_shapes: state.scopeShapes }, rows, {
    scopePath: [...ctx.path, ctx.name],
  });
  applyEmbeddedRowHints(ctx.elements, rows, hints, false);
  syncEmbeddedActions();
}

/** Validate and apply; returns true only after an accepted model adoption. */
async function requestEmbeddedPreview() {
  const ctx = embeddedUI.ctx;
  if (!ctx || embeddedUI.busy) {
    return false;
  }
  const prepared = embeddedPendingValues(ctx);
  if (!prepared.ok) {
    ctx.token = null;
    ctx.canApply = false;
    ctx.dirty = false;
    showEmbeddedErrors(prepared.errors);
    setEmbeddedHint("请先修正下列问题，再校验或应用。", true);
    syncEmbeddedActions();
    return false;
  }
  if (!prepared.hasChanges) {
    ctx.token = null;
    ctx.canApply = false;
    ctx.dirty = false;
    showEmbeddedErrors([]);
    setEmbeddedHint("没有需要应用的修改。", false);
    syncEmbeddedActions();
    return false;
  }
  const seq = ++ctx.seq;
  ctx.inFlight = seq;
  showEmbeddedErrors([]);
  setEmbeddedHint("正在校验…", false);
  syncEmbeddedActions();
  const body = {
    path: [...ctx.path], name: ctx.name, instanceId: ctx.instanceId,
    embeddedValues: prepared.values,
  };
  let payload = null;
  let failure = null;
  try {
    payload = await postAction("/api/subgraphs/embedded/preview", body, "embedded");
  } catch (error) {
    failure = [issue("", "无法校验内嵌变量: " + messageOf(error))];
  }
  if (ctx.inFlight === seq) {
    ctx.inFlight = 0;
  }
  if (seq !== ctx.seq || embeddedUI.ctx !== ctx) {
    syncEmbeddedActions();
    return false;
  }
  if (failure) {
    ctx.token = null;
    ctx.canApply = false;
    ctx.dirty = true;
    showEmbeddedErrors(failure);
    setEmbeddedHint("校验失败，请查看错误信息后重试。", true);
    syncEmbeddedActions();
    return false;
  }
  if (!payload || payload.ok !== true) {
    ctx.token = null;
    ctx.canApply = false;
    ctx.dirty = true;
    showEmbeddedErrors(payloadErrors(payload, "无法校验内嵌变量"));
    setEmbeddedHint("校验未通过，请修正后重试。", true);
    syncEmbeddedActions();
    return false;
  }
  const preview = payload.preview || {};
  const previewErrors = Array.isArray(preview.errors) ? preview.errors : [];
  ctx.body = body;
  ctx.preview = preview;
  ctx.token = preview.token || null;
  ctx.canApply = preview.canApply === true && previewErrors.length === 0 && Boolean(preview.token);
  ctx.dirty = false;
  const hints = embeddedShapeHints(preview, ctx.rows, { path: ctx.path, name: ctx.name });
  applyEmbeddedRowHints(ctx.elements, ctx.rows, hints, false);
  if (previewErrors.length || preview.canApply === false) {
    showEmbeddedErrors(previewErrors.length ? previewErrors : [issue("", "当前内嵌变量无法应用")]);
    setEmbeddedHint("校验未通过，请修正后重试。", true);
  } else {
    showEmbeddedErrors([]);
    setEmbeddedHint("校验通过，可以应用修改。", false);
  }
  syncEmbeddedActions();
  return ctx.canApply === true;
}

async function submitEmbedded() {
  const ctx = embeddedUI.ctx;
  if (!ctx || embeddedUI.busy || !ctx.token || ctx.dirty || ctx.canApply !== true) {
    return false;
  }
  embeddedUI.busy = true;
  cancelEmbeddedPreview();
  setEmbeddedBusy(true);
  showEmbeddedErrors([]);
  setEmbeddedHint("正在应用修改…", false);
  const body = { ...(ctx.body || {}), expected: ctx.token };
  let payload = null;
  let failure = null;
  try {
    payload = await postAction("/api/subgraphs/embedded", body, "embedded");
  } catch (error) {
    failure = [issue("", "应用内嵌变量失败: " + messageOf(error))];
  }
  embeddedUI.busy = false;
  setEmbeddedBusy(false);
  if (failure) {
    if (embeddedUI.ctx === ctx) {
      ctx.token = null;
      ctx.canApply = false;
      ctx.dirty = true;
      showEmbeddedErrors(failure);
      setEmbeddedHint("未能确认结果，请先核对当前实例，再重新校验或刷新模型。", true);
      syncEmbeddedActions();
    } else {
      renderErrors(failure);
    }
    return false;
  }
  if (!payload || payload.ok !== true) {
    const errors = payloadErrors(payload, "应用内嵌变量失败");
    if (embeddedUI.ctx === ctx) {
      ctx.token = null;
      ctx.canApply = false;
      ctx.dirty = true;
      showEmbeddedErrors(errors);
      setEmbeddedHint("应用失败，模型未被修改；请重新校验后重试。", true);
      syncEmbeddedActions();
    } else {
      renderErrors(errors);
    }
    return false;
  }
  // The apply is committed on the server: adopt even if the user has changed
  // selection while it was in flight, or the refreshed model would be missed.
  const current = embeddedUI.ctx;
  if (current === ctx || (current && current.identity === ctx.identity)) {
    embeddedUI.ctx = null;
  }
  embeddedUI.busy = false;
  adoptApplied(payload);
  resetUndo();
  renderErrors([]);
  return true;
}

function onEmbeddedPreviewClick() {
  if (embeddedUI.busy || !embeddedUI.ctx) {
    return;
  }
  cancelEmbeddedPreview();
  requestEmbeddedPreview();
}

async function onEmbeddedApply() {
  if (embeddedUI.busy) {
    return;
  }
  const ctx = embeddedUI.ctx;
  if (!ctx) {
    return;
  }
  cancelEmbeddedPreview();
  if (!ctx.token || ctx.dirty || ctx.canApply !== true) {
    const valid = await requestEmbeddedPreview();
    if (!valid || embeddedUI.ctx !== ctx || !ctx.token || ctx.canApply !== true) {
      return;
    }
  }
  await submitEmbedded();
}

function renderOuterVariableSelect() {
  if (!els.outerVariableWrap) return;
  const locked = isLockedView();
  const inNested = state.detailsOpen === true
    && Boolean(state.doc) && state.path.length > 0 && !locked;
  if (!inNested) {
    els.outerVariableWrap.hidden = true;
    return;
  }
  let outerNames = [];
  try {
    const scope = getScope(state.doc, state.path);
    const own = new Set(Object.keys((scope && scope.variables) || {}));
    const visible = visibleVariables(state.doc, state.path);
    outerNames = Object.keys(visible || {}).filter((n) => !own.has(n)).sort();
  } catch {
    outerNames = [];
  }
  if (!outerNames.length) {
    els.outerVariableWrap.hidden = true;
    return;
  }
  els.outerVariableWrap.hidden = false;
  const previous = els.outerVariable.value;
  els.outerVariable.replaceChildren(new Option("选择外层变量…", ""));
  for (const n of outerNames) els.outerVariable.add(new Option(n, n));
  els.outerVariable.value = outerNames.includes(previous) ? previous : "";
  els.outerVariable.disabled = documentBusy();
  if (els.outerVariableHint) {
    els.outerVariableHint.hidden = true;
    els.outerVariableHint.textContent = "";
  }
}

function onOuterVariableChange() {
  const name = els.outerVariable.value;
  if (!name) return;
  selectVariable(name);
  if (els.outerVariableHint) {
    els.outerVariableHint.hidden = false;
    els.outerVariableHint.textContent = "已选择外层变量 " + name + "，点击子图内目标端口完成连线；Esc 取消选择。";
  }
  els.outerVariable.value = "";
}

// --- four-stage canvas tools: shared context and action entry ------------

/**
 * Read-only snapshot for the canvas tool factories. Layout comes from the last
 * painted effective layout rather than recomputing layoutScope on every move.
 */
function context() {
  const layout = state.previewRawLayout
    ? positionedLayout()
    : (lastScopeLayout && samePath(lastScopeLayout.path, state.path)
      ? lastScopeLayout.layout
      : null);
  const selectedEdge = edgeEditor && typeof edgeEditor.selected === "function"
    ? edgeEditor.selected()
    : null;
  return {
    doc: state.doc,
    path: state.path,
    layout: layout,
    selection: state.selection,
    positions: state.positions,
    edgeStyles: state.edgeStyles,
    drafts: state.drafts,
    bindings: state.bindings,
    shapes: currentScopeShapes(),
    expandedSubgraphs: state.expandedSubgraphs,
    releaseReason: (name) => releaseReasonFor(name),
    view: state.view,
    selectedEdge: selectedEdge,
    // The canvas port menu stays reachable while a local port stage waits so
    // the user can right-click a staged module to finish removing a paired
    // port. Actual mutations still go through the stage allow-list/gates.
    busy: documentBusy() && !state.portStage,
    locked: Boolean(isLockedView()),
    blocked: Boolean(canvasGestureActive() || paletteBodyPress || anyDialogOpen() || state.releasePending),
    canPaste: Boolean(state.clipboard && state.clipboard.snapshot),
  };
}

/** Map a client point into world coordinates for the canvas tools. */
function point(clientX, clientY) {
  return canvasPointFromClient(clientX, clientY) ?? { x: clientX, y: clientY };
}

/**
 * Read-only context for the hover note layer. Shapes are the same per-scope
 * tables the canvas already adopted; the note layer computes a note lazily on
 * hover and never triggers a layout or inference pass.
 */
function notesContext() {
  return {
    doc: state.doc,
    path: [...state.path],
    ops: state.ops,
    shapes: state.shapes || {},
    scopeShapes: state.scopeShapes || {},
  };
}

/** Show a Chinese notice through the existing error/status list. */
function notify(message) {
  renderErrors([issue("", typeof message === "string" ? message : String(message))]);
}

function graphSearchPanelOpen() {
  const panel = document.getElementById("graph-search-panel");
  return Boolean(panel && !panel.hidden);
}

/** Close floating overlays first; return true when the key closed one. */
function dismissCanvasOverlays(event) {
  let closed = false;
  if (canvasMenu && canvasMenu.close()) {
    closed = true;
  }
  if (graphNav && graphSearchPanelOpen()) {
    graphNav.close();
    closed = true;
  }
  if (alignment) {
    alignment.clear();
  }
  if (closed && event && typeof event.preventDefault === "function") {
    event.preventDefault();
  }
  return closed;
}

/**
 * Locate an item across scope layers: resolve the actual declaration kind and
 * owning scope, switch layers when needed, select it, and center its box.
 */
function locateCanvasItem(item) {
  if (state.releasePending) {
    return false;
  }
  if (!state.doc || !item || typeof item !== "object" || typeof item.name !== "string" || !item.name) {
    return false;
  }
  if (anyDialogOpen() || canvasGestureActive() || paletteBodyPress) {
    return false;
  }
  let targetPath = Array.isArray(item.path) ? [...item.path] : [...state.path];
  let targetKind = "module";
  if (item.kind === "variable") {
    targetKind = "variable";
    let scope;
    let visible;
    try {
      scope = getScope(state.doc, targetPath);
      visible = visibleVariables(state.doc, targetPath);
    } catch {
      return false;
    }
    if (!scope || !visible || !Object.hasOwn(visible, item.name)) {
      return false;
    }
  } else {
    let scope;
    try {
      scope = getScope(state.doc, targetPath);
    } catch {
      return false;
    }
    if (!scope || !scope.modules || !Object.hasOwn(scope.modules, item.name)) {
      return false;
    }
    targetKind = isSubgraph(scope.modules[item.name]) ? "subgraph" : "module";
  }
  const resolved = { kind: targetKind, path: [...targetPath], name: item.name };
  const scopeChanged = !samePath(state.path, targetPath);
  if (scopeChanged) {
    state.path = [...targetPath];
    state.frame = null;
    state.view = { ...state.view, panX: 0, panY: 0 };
    els.canvas.scrollLeft = 0;
    els.canvas.scrollTop = 0;
    // A layer change is a real repaint, never a cached selection flip.
    graphCache.signature = null;
  }
  if (canvasMenu) canvasMenu.close();
  if (alignment) alignment.clear();
  wireHints.clear();
  setSelection([resolved], "action");
  if (!state.detailsOpen) {
    setDetailsOpen(true);
  }
  const layout = lastScopeLayout && samePath(lastScopeLayout.path, state.path)
    ? lastScopeLayout.layout
    : effectiveLayout();
  const entry = layoutEntryFor(layout, resolved);
  if (!entry) {
    return true;
  }
  const rect = els.canvas.getBoundingClientRect();
  const clientX = rect.left + els.canvas.clientWidth / 2;
  const clientY = rect.top + els.canvas.clientHeight / 2;
  settleViewAnchor({ x: entry.x + entry.w / 2, y: entry.y + entry.h / 2 }, clientX, clientY);
  viewChanged();
  return true;
}

/** Normalize a port descriptor arriving from a menu or the API. */
function normalizeCanvasPort(data) {
  if (!data || typeof data !== "object" || typeof data.module !== "string" || !data.module) {
    return null;
  }
  const index = Number(data.index);
  if (!Number.isInteger(index) || index < 0) {
    return null;
  }
  return {
    module: data.module,
    kind: data.kind === "outputs" ? "outputs" : "inputs",
    index,
  };
}

/** Shared narrow action dispatcher for the canvas tool modules. */
function act(action, data) {
  if (typeof action !== "string" || !action) {
    return false;
  }
  // A confirmed release owns the in-flight update; every canvas action waits
  // until its reply has been adopted (or the failure has settled).
  const blocked = anyDialogOpen() || canvasGestureActive() || paletteBodyPress || state.releasePending;
  switch (action) {
    case "select": {
      if (blocked) {
        return false;
      }
      if (!data) {
        setSelection([], "action");
        return true;
      }
      if (typeof data !== "object" || typeof data.kind !== "string" || typeof data.name !== "string") {
        return false;
      }
      const item = {
        kind: data.kind,
        path: Array.isArray(data.path) ? [...data.path] : [...state.path],
        name: data.name,
      };
      setSelection([item], "action");
      return true;
    }
    case "locate":
      return locateCanvasItem(data);
    case "enter": {
      if (blocked) {
        return false;
      }
      const name = typeof data === "string" ? data : (data && typeof data.name === "string" ? data.name : "");
      const scope = currentScope();
      if (!name || !scope || !Object.hasOwn(scope.modules, name) || !isSubgraph(scope.modules[name])) {
        return false;
      }
      enterSubgraph(name);
      return true;
    }
    case "center": {
      if (!state.doc || !state.frame || blocked) {
        return false;
      }
      const x = Number(data && data.x);
      const y = Number(data && data.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        return false;
      }
      const rect = els.canvas.getBoundingClientRect();
      const clientX = rect.left + els.canvas.clientWidth / 2;
      const clientY = rect.top + els.canvas.clientHeight / 2;
      settleViewAnchor({ x, y }, clientX, clientY);
      viewChanged();
      return true;
    }
    case "fit":
      if (blocked) {
        return false;
      }
      fitZoom();
      return true;
    case "zoom-reset":
      if (blocked) {
        return false;
      }
      resetZoom();
      return true;
    case "arrange":
      if (blocked) {
        return false;
      }
      arrangeScope();
      return true;
    case "copy":
      if (blocked) {
        return false;
      }
      return copySelectionKey();
    case "paste":
      if (blocked) {
        return false;
      }
      return pasteClipboardAt();
    case "delete":
      if (blocked) {
        return false;
      }
      deleteSelected();
      return true;
    case "group":
      if (blocked) {
        return false;
      }
      groupSelection();
      return true;
    case "details":
      if (blocked) {
        return false;
      }
      setDetailsOpen(true);
      if (metaEditor && typeof metaEditor.focus === "function") {
        try {
          metaEditor.focus();
        } catch {
          // Focusing the property panel is best-effort; it must not fail the action.
        }
      }
      return true;
    case "undo":
      return undoHistory();
    case "redo":
      return redoHistory();
    case "connect": {
      if (blocked) {
        return false;
      }
      const port = normalizeCanvasPort(data);
      if (!port || !state.doc) {
        return false;
      }
      connectSelectedVariable(port);
      return true;
    }
    case "remove-port": {
      if (blocked) {
        return false;
      }
      const port = normalizeCanvasPort(data);
      if (!port || !state.doc) {
        return false;
      }
      return removePortAt(port);
    }
    case "toggle-subgraph":
    case "expand-subtree":
    case "release-subgraph": {
      if (blocked) {
        return false;
      }
      const name = typeof data === "string" ? data : (data && typeof data.name === "string" ? data.name : "");
      if (!name) {
        return false;
      }
      if (action === "release-subgraph") {
        releaseSubgraph(name);
        return true;
      }
      if (documentBusy()) {
        notify(busyMessage());
        return false;
      }
      const previewMode = action === "expand-subtree" ? "all" : "toggle";
      return requestSubgraphPreview(name, previewMode);
    }
    case "align": {
      if (!state.doc || !alignment) {
        return false;
      }
      if (blocked) {
        notify("当前有手势或弹窗进行中，请稍候");
        return false;
      }
      if (documentBusy()) {
        notify(busyMessage());
        return false;
      }
      if (isLockedView()) {
        notify("锁定视图只读，不能对齐或移动");
        return false;
      }
      const mode = typeof data === "string" ? data : "";
      // Align/distribute are edits: compute from raw coordinates so a preview
      // avoidance push is never persisted. The visible preview is repainted.
      let nextPositions = null;
      state.previewRawLayout = true;
      try {
        nextPositions = alignment.arrange(mode);
      } finally {
        state.previewRawLayout = false;
      }
      if (!(nextPositions instanceof Map)) {
        return false;
      }
      const before = undoSnapshot();
      const epoch = state.history.epoch;
      const path = [...state.path];
      state.positions = nextPositions;
      alignment.clear();
      render();
      recordUndo("对齐", before, path, epoch);
      return true;
    }
    case "trace":
      if (blocked) {
        return false;
      }
      return flowLens ? flowLens.toggle() : false;
    case "search":
      if (blocked || !graphNav) {
        return false;
      }
      if (canvasMenu) {
        canvasMenu.close();
      }
      if (alignment) {
        alignment.clear();
      }
      graphNav.search();
      return true;
    case "minimap":
      if (blocked || !graphNav) {
        return false;
      }
      if (canvasMenu) {
        canvasMenu.close();
      }
      return graphNav.toggleMap();
    default:
      return false;
  }
}

/**
 * Drop an in-flight arrow preview without repainting. Callers are about to
 * rebuild the graph from the committed state.positions (render/redraw/save),
 * so restoring the preview attributes first leaves no stale transforms on the
 * replacement DOM and cancels any pending frame or quiet timer.
 */
function cancelNudgePreview() {
  state.nudge = null;
  if (nudgeScheduler && nudgeScheduler.isActive()) {
    nudgeScheduler.abort();
  }
}

/**
 * Converge an in-flight arrow preview now: restore the preview attributes,
 * cancel its frame/quiet timer, then invoke the scheduler's one exact repaint.
 */
function finishNudgePreview() {
  if (nudgeScheduler && nudgeScheduler.isActive()) {
    nudgeScheduler.finish();
  }
  state.nudge = null;
}

/**
 * One exact repaint after a held-arrow preview settles, without a full
 * render(): render() re-runs renderInspector(), which rewrites pending form
 * text (variable name/shape, node fields) that the nudge never touched.
 * Refresh only what the committed position change affects: the graph and
 * its frame plus the position-dependent arrange/layout and undo chrome.
 */
function settleNudgePreview() {
  state.nudge = null;
  redrawGraph();
  renderUndo();
  renderArrangeButton();
  renderLayoutStatus();
}

/**
 * World bounds of the selected groups at the start of a nudge preview,
 * cached once from the marks that own the frame (the same marks as
 * graphContentBox, so halos/hotspots still never shift the frame). Per-frame
 * expansion only translates this box; it never re-runs layout or scans the
 * SVG.
 */
function nudgeSelectionBounds(selection) {
  if (!Array.isArray(selection) || selection.length === 0) {
    return null;
  }
  const wanted = new Set();
  for (const item of selection) {
    if (item && typeof item.kind === "string" && typeof item.name === "string") {
      wanted.add(item.kind + String.fromCharCode(0) + item.name);
    }
  }
  if (wanted.size === 0) {
    return null;
  }
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  let groups = [];
  try {
    groups = svg.querySelectorAll(".node, .variable");
  } catch {
    groups = [];
  }
  for (const group of groups) {
    const key = group.dataset.kind + String.fromCharCode(0) + group.dataset.name;
    if (!wanted.has(key)) {
      continue;
    }
    let box = null;
    try {
      box = unionBBox(group.querySelectorAll(
        ".node-box, .chip, .node-name, .node-op, .node-eyebrow, .variable-name, .variable-shape",
      ));
    } catch {
      box = null;
    }
    if (!box) {
      try {
        box = group.getBBox();
      } catch {
        box = null;
      }
    }
    if (!box) {
      continue;
    }
    left = Math.min(left, box.x);
    top = Math.min(top, box.y);
    right = Math.max(right, box.x + box.width);
    bottom = Math.max(bottom, box.y + box.height);
  }
  return Number.isFinite(left) ? { left, top, right, bottom } : null;
}

/**
 * Grow the frame to keep the translated selection inside its padding. `box`
 * is cached at preview start, so one frame costs arithmetic plus at most one
 * applyFrame(); layout and the exact graph are never recomputed here.
 */
function expandNudgeFrame(box, dx, dy) {
  const frame = state.frame;
  if (!box || !frame || !Number.isFinite(dx) || !Number.isFinite(dy)) {
    return false;
  }
  const left = box.left + dx;
  const top = box.top + dy;
  const right = box.right + dx;
  const bottom = box.bottom + dy;
  if (left - GRAPH_PADDING >= frame.x && top - GRAPH_PADDING >= frame.y
      && right + GRAPH_PADDING <= frame.x + frame.w
      && bottom + GRAPH_PADDING <= frame.y + frame.h) {
    return false;
  }
  applyFrame(frame, { left, top, right, bottom });
  return true;
}

/**
 * Preview wrapper: move the DOM groups/edges as before, then grow the frame
 * for the translated selection when needed so text and boxes never clip while
 * a held key travels past the SVG edge.
 */
function createFrameAwareNudgePreview(selection) {
  const preview = createNudgePreview(svg, selection);
  const bounds = nudgeSelectionBounds(selection);
  return {
    move(dx, dy) {
      svg.classList.toggle("net-nudging", dx !== 0 || dy !== 0);
      preview.move(dx, dy);
      expandNudgeFrame(bounds, dx, dy);
    },
    reset() {
      preview.reset();
      svg.classList.remove("net-nudging");
    },
  };
}

/**
 * Drop the active held-arrow burst identity. The next keydown (a fresh press,
 * or a repeat after focus loss, undo or release) then starts a new undo step
 * instead of extending a stale one. There is no pending transaction to flush.
 */
function clearArrowHold() {
  state.arrowHold = null;
}

/**
 * Arrow-key nudge: world steps of 1 or 10, only while the canvas owns focus.
 * One continuous hold (the first non-repeat keydown plus its same-key repeats)
 * coalesces into one "移动" step. Each first keydown gets a fresh hold token,
 * so separate presses stay separate steps even within the same tick.
 *
 * The first keydown of a preview computes the move once through alignment and
 * caches its anchors; repeats only translate those cached positions. The DOM
 * moves through the frame-coalesced preview and the exact render is deferred to
 * the scheduler's short quiet timer after keyup (never on every keydown).
 */
function onCanvasArrowKey(event) {
  if (!event) {
    return;
  }
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) {
    clearArrowHold();
    // A gesture owns the canvas: keep the preview (still showing the committed
    // positions) and never rebuild the SVG mid-drag. Global shortcuts whose
    // handler already repainted have already deactivated the scheduler.
    if (!canvasGestureActive()) {
      finishNudgePreview();
    }
    return;
  }
  if (event.ctrlKey || event.metaKey || event.altKey) {
    clearArrowHold();
    finishNudgePreview();
    return;
  }
  const delta = {
    ArrowLeft: [-1, 0],
    ArrowRight: [1, 0],
    ArrowUp: [0, -1],
    ArrowDown: [0, 1],
  }[event.key];
  if (!delta) {
    clearArrowHold();
    finishNudgePreview();
    return;
  }
  if (!state.doc || anyDialogOpen()) {
    clearArrowHold();
    finishNudgePreview();
    return;
  }
  if (isFormControl(event.target)) {
    clearArrowHold();
    finishNudgePreview();
    return;
  }
  if (event.target instanceof Element
      && event.target.closest("button, a, summary, dialog, [role='menuitem'], [role='combobox'], [contenteditable='true']")) {
    clearArrowHold();
    finishNudgePreview();
    return;
  }
  const active = document.activeElement;
  if (active && active !== document.body && active !== document.documentElement && !els.canvas.contains(active)) {
    clearArrowHold();
    finishNudgePreview();
    return;
  }
  if (state.selection.length === 0 || canvasGestureActive() || paletteBodyPress) {
    clearArrowHold();
    if (!canvasGestureActive()) {
      finishNudgePreview();
    }
    return;
  }
  if (documentBusy()) {
    clearArrowHold();
    finishNudgePreview();
    notify(busyMessage());
    return;
  }
  if (isLockedView()) {
    clearArrowHold();
    finishNudgePreview();
    notify("锁定视图只读，不能移动");
    return;
  }
  if (!alignment) {
    clearArrowHold();
    finishNudgePreview();
    return;
  }
  const step = event.shiftKey ? 10 : 1;
  const dx = delta[0] * step;
  const dy = delta[1] * step;
  const before = undoSnapshot();
  const epoch = state.history.epoch;
  const path = [...state.path];
  const selection = state.selection.map((item) => selectionKey(item)).sort();
  const continuingHold = event.repeat === true && Boolean(state.arrowHold)
    && state.arrowHold.key === event.key
    && state.arrowHold.shiftKey === (event.shiftKey === true);
  const hold = continuingHold ? state.arrowHold : {
    token: ++state.arrowHoldSeq,
    key: event.key,
    shiftKey: event.shiftKey === true,
  };
  state.arrowHold = hold;

  // Reuse the preview baseline only while the scope, selection, history epoch
  // and document version still describe the same painted graph. Any other
  // change converges the old preview exactly before starting a new baseline.
  const planKey = JSON.stringify([path, selection, epoch, state.docVersion]);
  let plan = state.nudge;
  if (plan && (!nudgeScheduler || !nudgeScheduler.isActive() || plan.key !== planKey)) {
    finishNudgePreview();
    plan = null;
    state.nudge = null;
  }
  let nextPositions = null;
  let exactOnly = false;
  if (!plan) {
    // One layout read per preview (never per repeat): alignment.nudge seeds
    // the selected anchors from the freshly cached starting positions.
    state.previewRawLayout = true;
    try {
      nextPositions = alignment.nudge(dx, dy);
    } finally {
      state.previewRawLayout = false;
    }
    if (!(nextPositions instanceof Map)) {
      clearArrowHold();
      finishNudgePreview();
      return;
    }
    if (nudgeScheduler && nudgeScheduler.begin(state.selection)) {
      plan = {
        key: planKey,
        base: new Map(state.positions),
        anchors: nudgeAnchors(state.positions, nextPositions, dx, dy),
        dx,
        dy,
      };
      state.nudge = plan;
      alignment.clear();
    } else {
      // No preview available (unexpected): keep the old exact path so a move is
      // never silently dropped.
      exactOnly = true;
      alignment.clear();
    }
  } else {
    plan.dx += dx;
    plan.dy += dy;
    nextPositions = translateNudgePositions(plan.base, plan.anchors, plan.dx, plan.dy);
  }
  state.positions = nextPositions;
  if (exactOnly) {
    render();
  } else if (nudgeScheduler && plan) {
    nudgeScheduler.move(plan.dx, plan.dy);
  }
  recordUndo("移动", before, path, epoch, {
    kind: "arrow-hold",
    hold: hold.token,
    key: event.key,
    step,
    path,
    selection,
  });
  event.preventDefault();
}

/**
 * Releasing the held arrow key ends its coalescing identity and arms the
 * scheduler's short quiet timer. It never repaints the graph synchronously;
 * the exact render happens only after a quiet period with no further keydown,
 * pointer gesture or interruption.
 */
function onCanvasArrowKeyUp(event) {
  if (!event || !state.arrowHold || event.key !== state.arrowHold.key) {
    return;
  }
  clearArrowHold();
  if (nudgeScheduler && nudgeScheduler.isActive()) {
    nudgeScheduler.settleSoon();
  }
}

/** Global search shortcut: let inputs, modals and active gestures keep native keys. */
function onCanvasSearchShortcut(event) {
  if (!event || event.defaultPrevented || event.isComposing || event.keyCode === 229) {
    return;
  }
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) {
    return;
  }
  const keyName = typeof event.key === "string" ? event.key.toLowerCase() : "";
  if (keyName !== "f") {
    return;
  }
  if (isFormControl(event.target)) {
    return;
  }
  if (anyDialogOpen() || canvasGestureActive() || paletteBodyPress || state.releasePending) {
    return;
  }
  if (event.target instanceof Element && event.target.closest("dialog[open]")) {
    return;
  }
  if (!state.doc) {
    return;
  }
  event.preventDefault();
  if (canvasMenu) {
    canvasMenu.close();
  }
  if (alignment) {
    alignment.clear();
  }
  if (graphNav) {
    graphNav.search();
  }
}

// Construct the canvas tools after every helper and const they read exists.
alignment = createAlignment(api);
// Arrow-key previews: one cached index per preview, frame-coalesced moves, and
// a single exact graph repaint only after the quiet period succeeds. State,
// undo and preview anchors are owned by onCanvasArrowKey; the narrow settle
// repaint (never a full render) owns the final paint.
nudgeScheduler = createNudgeScheduler({
  createPreview: (selection) => createFrameAwareNudgePreview(selection),
  delayMs: NUDGE_SETTLE_MS,
  requestFrame: (callback) => requestAnimationFrame(callback),
  cancelFrame: (id) => cancelAnimationFrame(id),
  onSettle: settleNudgePreview,
});
routeSettlement = createRouteSettlement({
  request: createRouteRequest(),
  planExact: planEdgeRoutes,
  isBlocked: routeApplyBlocked,
  onApply: applyExactRoutes,
  onPendingChange: setRoutingPending,
  retryMs: 32,
});
flowLens = createFlowLens(api);
graphNav = createGraphNav(api);
canvasMenu = createCanvasMenu(api);

els.versionCopy.addEventListener("click", editCopy);
els.versionDetach.addEventListener("click", detachBinding);
els.versionUpgrade.addEventListener("click", () => openUpgradeDialog(currentVersionBinding()));
if (els.upgradeTarget) els.upgradeTarget.addEventListener("change", onUpgradeTargetChange);
if (els.upgradeReuse) els.upgradeReuse.addEventListener("click", applyUpgradeReuse);
els.upgradePreview.addEventListener("click", requestUpgradePreview);
els.upgradeSubmit.addEventListener("click", submitUpgrade);
els.upgradeCancel.addEventListener("click", () => closeUpgradeDialog());
els.upgradeClose.addEventListener("click", () => closeUpgradeDialog(true));
els.upgradeDialog.addEventListener("cancel", (event) => { if (upgradeUI.busy) event.preventDefault(); });
els.upgradeDialog.addEventListener("close", () => { cancelUpgradePreview(); upgradeUI.ctx = null; setUpgradeBusy(false); });
els.outerVariable.addEventListener("change", onOuterVariableChange);

els.variableForm.addEventListener("submit", applyVariableEdit);
els.moduleForm.addEventListener("submit", (event) => event.preventDefault());
els.variableCreate.addEventListener("submit", (event) => event.preventDefault());
els.addVar.addEventListener("click", addVariableFromForm);
els.varRename.addEventListener("click", renameSelectedVariable);
els.newVarName.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    addVariableFromForm(event);
  }
});
els.varNewName.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    renameSelectedVariable(event);
  }
});
els.subgraphForm.addEventListener("submit", (event) => event.preventDefault());
els.addSubgraph.addEventListener("click", addSubgraphFromForm);
els.groupSelection.addEventListener("click", groupSelection);
els.detailsToggle.addEventListener("click", toggleDetails);
els.detailsClose.addEventListener("click", () => setDetailsOpen(false));
els.subgraphName.addEventListener("input", renderGroupControls);
els.groupDetails.addEventListener("toggle", () => {
  state.groupDetailsOpen = els.groupDetails.open;
});
els.subgraphName.addEventListener("keydown", onSubgraphNameKeydown);
els.nodeCreate.addEventListener("click", createNode);
els.addNode.addEventListener("click", createNode);
els.nodeDelete.addEventListener("click", deleteSelectedModule);
els.removeNode.addEventListener("click", deleteSelected);
els.opPicker.addEventListener("change", () => setPendingOp(els.opPicker.value));
els.nodeOp.addEventListener("change", () => setPendingOp(els.nodeOp.value));
els.nodeName.addEventListener("input", () => {
  delete els.nodeName.dataset.autoName;
  els.nodeName.dataset.scope = JSON.stringify(state.path);
});
els.fieldList.addEventListener("input", applyFieldInput);
els.fieldList.addEventListener("click", (event) => {
  const target = event.target instanceof Element
    ? event.target.closest("[data-field-restore]")
    : null;
  if (target && els.fieldList.contains(target)) {
    event.preventDefault();
    restoreFieldReference(target);
  }
});
els.save.addEventListener("click", saveModel);
if (catalogRefreshAvailable()) {
  els.refreshCatalog.hidden = false;
  els.refreshCatalog.addEventListener("click", onRefreshClick);
}
els.undo.addEventListener("click", undoHistory);
if (els.redo) {
  els.redo.addEventListener("click", redoHistory);
}
if (els.traceToggle) {
  els.traceToggle.addEventListener("click", () => {
    if (flowLens) flowLens.toggle();
  });
}
if (els.graphSearch) {
  els.graphSearch.addEventListener("click", () => {
    if (state.releasePending) {
      return;
    }
    if (canvasMenu) canvasMenu.close();
    if (alignment) alignment.clear();
    if (graphNav) graphNav.search();
  });
}
if (els.minimapToggle) {
  els.minimapToggle.addEventListener("click", () => {
    if (state.releasePending) {
      return;
    }
    if (canvasMenu) canvasMenu.close();
    if (graphNav) graphNav.toggleMap();
  });
}
els.solveToggle.addEventListener("change", toggleSolve);
els.opRegisterOpen.addEventListener("click", openOpDialog);
els.opExamples.addEventListener("click", (event) => {
  const target = event.target instanceof Element
    ? event.target.closest("[data-example]")
    : null;
  if (target && els.opExamples.contains(target)) {
    applyOpExample(target.dataset.example);
  }
});
els.opCases.addEventListener("click", (event) => {
  const target = event.target instanceof Element
    ? event.target.closest(".op-case-remove")
    : null;
  if (target && els.opCases.contains(target) && !target.disabled) {
    removeOpCase(target);
  }
});
els.opAddCase.addEventListener("click", () => addOpCase(""));
els.opPreview.addEventListener("click", previewShapeOp);
els.opForm.addEventListener("submit", registerShapeOp);
els.opCancel.addEventListener("click", () => {
  if (!opDialog.busy) {
    closeOpDialog();
  }
});
els.opClose.addEventListener("click", () => {
  if (!opDialog.busy) {
    closeOpDialog();
  }
});
els.opDialog.addEventListener("cancel", (event) => {
  if (opDialog.busy) {
    event.preventDefault();
  }
});
els.opDialog.addEventListener("close", () => {
  resetOpDialogTransient();
  els.opRegisterOpen.focus();
});
els.opErrors.addEventListener("click", (event) => {
  const target = event.target instanceof Element
    ? event.target.closest("[data-op-line]")
    : null;
  if (target && els.opErrors.contains(target)) {
    locateOpLine(Number(target.dataset.opLine));
  }
});
els.errorList.addEventListener("click", (event) => {
  const jump = event.target instanceof Element
    ? event.target.closest("[data-path]")
    : null;
  if (!jump || !els.errorList.contains(jump)) {
    return;
  }
  jumpToError(jump.dataset.path);
});
els.errorList.addEventListener("click", onSubgraphHintClick);
window.addEventListener("keydown", onGlobalKeydown);
window.addEventListener("keydown", onSpaceKeydown);
window.addEventListener("keydown", onCanvasArrowKey);
window.addEventListener("keyup", onCanvasArrowKeyUp);
window.addEventListener("keydown", onCanvasSearchShortcut);
window.addEventListener("keyup", onSpaceKeyup);
window.addEventListener("blur", onSpaceBlur);
window.addEventListener("pointerdown", onGlobalPointerDown, true);
window.addEventListener("pointerup", onGlobalPointerUp, true);
window.addEventListener("pointercancel", onGlobalPointerUp, true);
window.addEventListener("click", onPanClickCapture, true);
window.addEventListener("auxclick", onPanClickCapture, true);
els.canvas.addEventListener("wheel", onCanvasWheel, { passive: false });
els.canvas.addEventListener("scroll", viewChanged, { passive: true });
svg.addEventListener("contextmenu", onGraphContextMenu, true);
els.canvas.addEventListener("pointerdown", startPan, true);
els.canvas.addEventListener("pointerdown", startMarquee);
els.zoomOut.addEventListener("click", () => {
  const rect = els.canvas.getBoundingClientRect();
  zoomAtClient(rect.left + els.canvas.clientWidth / 2, rect.top + els.canvas.clientHeight / 2, 1 / ZOOM_STEP);
});
els.zoomIn.addEventListener("click", () => {
  const rect = els.canvas.getBoundingClientRect();
  zoomAtClient(rect.left + els.canvas.clientWidth / 2, rect.top + els.canvas.clientHeight / 2, ZOOM_STEP);
});
els.zoomReset.addEventListener("click", resetZoom);
els.zoomFit.addEventListener("click", fitZoom);
els.arrange.addEventListener("click", arrangeScope);
renderOpPicker();
renderHeader();
renderPalette();
els.paletteToggle.addEventListener("click", togglePalette);
els.paletteSearch.addEventListener("input", onPaletteSearchInput);
els.paletteSearch.addEventListener("keydown", onPaletteSearchKeydown);
els.paletteClear.addEventListener("click", () => {
  clearPaletteSearch();
  els.paletteSearch.focus();
});
els.builtinToggle.addEventListener("click", () => togglePaletteGroup("builtin"));
els.shapeToggle.addEventListener("click", () => togglePaletteGroup("shape"));
els.subgraphToggle.addEventListener("click", () => togglePaletteGroup("subgraphs"));
els.libraryToggle.addEventListener("click", () => togglePaletteGroup("library"));
els.operatorForm.addEventListener("submit", submitOperatorDialog);
els.operatorCancel.addEventListener("click", () => closeOperatorDialog());
els.operatorClose.addEventListener("click", () => closeOperatorDialog());
els.operatorDialog.addEventListener("cancel", (event) => {
  if (operatorUI.busy) {
    event.preventDefault();
  } else {
    clearPendingDrop();
  }
});
els.operatorDialog.addEventListener("close", () => {
  operatorUI.ctx = null;
  operatorUI.busy = false;
  resetOperatorParamForm();
  clearOperatorErrors();
  clearPendingDrop();
  restorePaletteReturnFocus();
});
els.subgraphCopyForm.addEventListener("submit", submitSubgraphCopy);
els.subgraphCopyName.addEventListener("input", refreshSubgraphCopySummary);
els.subgraphCopyContent.addEventListener("change", refreshSubgraphCopySummary);
els.subgraphCopyCancel.addEventListener("click", () => closeSubgraphCopyDialog());
els.subgraphCopyClose.addEventListener("click", () => closeSubgraphCopyDialog());
els.subgraphCopyDialog.addEventListener("cancel", (event) => {
  if (subgraphCopyUI.busy) {
    event.preventDefault();
  } else {
    clearPendingDrop();
  }
});
els.subgraphCopyDialog.addEventListener("close", () => {
  subgraphCopyUI.ctx = null;
  subgraphCopyUI.busy = false;
  clearSubgraphCopyErrors();
  clearPendingDrop();
  restorePaletteReturnFocus();
});
els.publishSubgraph.addEventListener("click", openPublishDialog);
// Cached HTML predating the subgraph detail actions omits these buttons;
// every read and listener below is guarded so the editor still boots.
if (els.toggleSubgraph) {
  els.toggleSubgraph.addEventListener("click", onToggleSubgraphButton);
}
if (els.releaseSubgraph) {
  els.releaseSubgraph.addEventListener("click", onReleaseSubgraphButton);
}
els.publishPreview.addEventListener("click", requestPublishPreview);
els.publishTarget.addEventListener("change", onPublishTargetChange);
els.publishForm.addEventListener("submit", submitPublish);
els.publishForm.addEventListener("input", markPublishDirty);
els.publishForm.addEventListener("change", markPublishDirty);
els.publishCancel.addEventListener("click", () => closePublishDialog());
els.publishClose.addEventListener("click", () => closePublishDialog());
els.publishDialog.addEventListener("cancel", (event) => { if (publishUI.busy) event.preventDefault(); });
els.publishDialog.addEventListener("close", () => { cancelPublishPreview(); publishUI.ctx = null; setPublishBusy(false); els.publishSubgraph.focus(); });
els.insertPreview.addEventListener("click", requestInsertPreview);
if (els.embeddedPreview) {
  els.embeddedPreview.addEventListener("click", onEmbeddedPreviewClick);
}
if (els.embeddedApply) {
  els.embeddedApply.addEventListener("click", onEmbeddedApply);
}
els.insertForm.addEventListener("submit", submitInsert);
els.insertName.addEventListener("input", () => { markInsertDirty(); scheduleInsertPreview(); });
els.insertCancel.addEventListener("click", () => closeInsertDialog());
els.insertClose.addEventListener("click", () => closeInsertDialog());
els.insertDialog.addEventListener("cancel", (event) => {
  if (insertUI.busy) {
    event.preventDefault();
  } else {
    clearPendingDrop();
  }
});
els.insertDialog.addEventListener("close", () => {
  insertUI.ctx = null;
  insertUI.busy = false;
  setInsertBusy(false);
  resetInsertParamForm();
  clearInsertEmbedded();
  clearInsertErrors();
  clearPendingDrop();
  restorePaletteReturnFocus();
});

window.addEventListener("resize", viewChanged);
window.addEventListener("blur", () => {
  if (alignment) alignment.clear();
  routePointerDown = false;
  clearArrowHold();
  // A held arrow will not deliver keyup once the window loses focus; settle
  // the preview from state.positions instead of leaving it mid-flight.
  finishNudgePreview();
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    routePointerDown = false;
    clearArrowHold();
    finishNudgePreview();
  }
});
if (typeof ResizeObserver === "function") {
  const canvasResizeObserver = new ResizeObserver(() => viewChanged());
  canvasResizeObserver.observe(els.canvas);
}

// Hover notes are a read-only, delegated layer over the stable canvas; they
// never rebuild marks, mutate the document or take part in undo/save state.
if (typeof installNoteTips === "function") {
  installNoteTips({ root: els.canvas, getContext: notesContext });
}

// AI live collaboration: the controller owns polling/prepare/commit/routes, the
// canvas supplies read/adopt/history hooks. It starts only after the initial
// load; without the native menu item the controller never polls or requests.
const aiLive = createAiLive({
  snapshot: aiCanvasSnapshot,
  canWrite: aiCanWrite,
  exclusive: aiExclusive,
  applyEdit: aiApplyEdit,
  applyInsert: aiApplyInsert,
  hasNativeMenu: () => Boolean(document.getElementById("vai-ai-live")),
  // Cheap readiness probe for the 400ms empty poll: no snapshot copies, no
  // layout/probe/DOM reads. aiApplying also covers an in-flight restore.
  ready: () => Boolean(state.doc) && !state.aiApplying && !state.catalogRefreshing,
  // An idle AI-live next hint with refreshNeeded reloads only the catalog and
  // inference; the controller awaits this callback inside its single flight.
  refreshCatalog: () => refreshCatalog(true),
});

window.addEventListener("pagehide", () => {
  if (aiLive && typeof aiLive.stop === "function") {
    aiLive.stop();
  }
});

load().catch((error) => {
  renderErrors([issue("", `页面初始化失败: ${messageOf(error)}`)]);
}).finally(() => {
  if (aiLive && typeof aiLive.start === "function") {
    aiLive.start();
  }
});
